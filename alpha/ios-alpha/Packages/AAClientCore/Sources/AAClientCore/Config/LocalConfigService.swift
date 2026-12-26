// Canonical Cordis-Lite Layer 4 domain service (`LocalConfigService`) owning all non-sensitive
// client local configuration with:
// - Synchronous boot hydration + O(1) memory reads + ordered async write-back + dispose flush
// - Versioned, transactional, forward-compatible schema migration pipeline (`ConfigMigration` +
//   `__config.schema_version` + one-shot Device->Account claim markers `__config.claimed.*`)
// - Cordis lexical Scope shadowing via immutable views (`forAccount` + `scoped` + `clearScoped`)
// - Sensitive-key & reserved `__config.*` meta-key guards
//
// 1:1 mirror of Android `:core/config/LocalConfigService.kt`.

import Foundation

/// Unified local configuration service mounted on `appScope` at `DomainKeys.localConfig`.
public final class LocalConfigService: LocalConfigDomain, @unchecked Sendable {
    public static let deviceNamespace = "device"
    public static let accountNamespacePrefix = "account:"
    public static let schemaVersionKey = "__config.schema_version"
    public static let claimedLegacyPrefix = "__config.claimed."

    public static func accountNamespace(_ accountID: String) -> String {
        "\(accountNamespacePrefix)\(accountID)"
    }

    static func normalizePrefixSegment(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    }

    static func qualifiedScopedKey(prefix: String?, keyID: String) -> String {
        guard let prefix, !prefix.isEmpty else { return keyID }
        return "\(prefix).\(keyID)"
    }

    private enum PendingOp: Sendable {
        case set(namespace: String, key: String, value: KvValue)
        case remove(namespace: String, key: String)

        var namespace: String {
            switch self {
            case .set(let ns, _, _), .remove(let ns, _): return ns
            }
        }

        var key: String {
            switch self {
            case .set(_, let k, _), .remove(_, let k): return k
            }
        }
    }

    private actor FlushSerializer {
        func run(_ work: @Sendable () async -> Void) async { await work() }
    }

    private let storage: any KvStorageService
    private weak var appScope: Scope?
    private let deviceMigrations: [ConfigMigration]
    private let accountMigrations: [ConfigMigration]
    private let onError: (@Sendable (any Error, String) -> Void)?

    private let lock = NSLock()
    private let watcherRegistry: LocalConfigWatcherRegistry
    private var deviceCache: [String: KvValue] = [:]
    private var accountCaches: [String: [String: KvValue]] = [:]
    private var hydratedAccounts: Set<String> = []
    private var pendingOps: [PendingOp] = []
    private var accountBindingGen: UInt64 = 0
    private var hydrated: Bool = false
    private var syncHydrateUnsupported: Bool = false
    private var activeAccountID: String?
    private var accountAbortDisposable: Disposable?
    private var drainTask: Task<Void, Never>?
    private let flushSerializer = FlushSerializer()

    public init(
        storage: any KvStorageService,
        appScope: Scope? = nil,
        migrations: [ConfigMigration] = [],
        onError: (@Sendable (any Error, String) -> Void)? = nil
    ) {
        self.storage = storage
        self.appScope = appScope
        self.deviceMigrations = migrations
            .filter { $0.scope == .device }
            .sorted { ($0.fromVersion, $0.toVersion) < ($1.fromVersion, $1.toVersion) }
        self.accountMigrations = migrations
            .filter { $0.scope == .account }
            .sorted { ($0.fromVersion, $0.toVersion) < ($1.fromVersion, $1.toVersion) }
        self.onError = onError
        self.watcherRegistry = LocalConfigWatcherRegistry(lock: lock, onError: onError)

        if let appScope {
            _ = appScope.effect { [weak self] in await self?.flush() }
        }
    }

    public var currentAccountID: String? { lock.withLock { activeAccountID } }
    public var scopePrefix: String? { nil }
    public var isDisposed: Bool { appScope?.isDisposed == true }

    public func schemaVersion(for scope: ConfigScope) -> Int {
        schemaVersionInternal(for: scope, boundAccountID: nil)
    }

    func schemaVersionInternal(for scope: ConfigScope, boundAccountID: String?) -> Int {
        ensureHydratedSyncIfNeeded()
        return lock.withLock {
            switch scope {
            case .device:
                return Int(deviceCache[Self.schemaVersionKey]?.asInt64 ?? 0)
            case .account:
                guard let aid = boundAccountID ?? activeAccountID else { return 0 }
                return Int(accountCaches[aid]?[Self.schemaVersionKey]?.asInt64 ?? 0)
            case .scoped:
                if let aid = boundAccountID ?? activeAccountID {
                    return Int(accountCaches[aid]?[Self.schemaVersionKey]?.asInt64 ?? 0)
                }
                return Int(deviceCache[Self.schemaVersionKey]?.asInt64 ?? 0)
            }
        }
    }

    public func hydrateSync() {
        guard let loaded = storage.loadAllSync(namespace: Self.deviceNamespace) else {
            // Purely asynchronous storage driver (e.g. ArkData / DataStore): NEVER mark hydrated,
            // run migrations, or advance `__config.schema_version` on an empty pre-load snapshot.
            lock.withLock { syncHydrateUnsupported = true }
            return
        }
        var errors: [(any Error, String)] = []
        var needsDrain = false
        let accountsToRefresh: [String] = lock.withLock {
            mergeLoaded(loaded, into: &deviceCache)
            replayPendingOpsLocked(namespace: Self.deviceNamespace, into: &deviceCache)
            hydrated = true
            syncHydrateUnsupported = false
            if runMigrationsLocked(scope: .device, namespace: Self.deviceNamespace, accountID: nil, errors: &errors) {
                needsDrain = true
            }
            var ids = Set(accountCaches.keys)
            if let aid = activeAccountID { ids.insert(aid) }
            return Array(ids)
        }
        for aid in accountsToRefresh {
            let ns = Self.accountNamespace(aid)
            guard let loadedAccount = storage.loadAllSync(namespace: ns) else { continue }
            lock.withLock {
                var map = accountCaches[aid] ?? [:]
                mergeLoaded(loadedAccount, into: &map)
                replayPendingOpsLocked(namespace: ns, into: &map)
                accountCaches[aid] = map
                hydratedAccounts.insert(aid)
                if runMigrationsLocked(scope: .account, namespace: ns, accountID: aid, errors: &errors) {
                    needsDrain = true
                }
            }
        }
        reportErrors(errors)
        if needsDrain { scheduleDrain() }
    }

    public func hydrate() async {
        let loaded = await storage.loadAll(namespace: Self.deviceNamespace)
        var errors: [(any Error, String)] = []
        var needsFlush = false
        let accountsToRefresh: [String] = lock.withLock {
            mergeLoaded(loaded, into: &deviceCache)
            replayPendingOpsLocked(namespace: Self.deviceNamespace, into: &deviceCache)
            hydrated = true
            syncHydrateUnsupported = false
            if runMigrationsLocked(scope: .device, namespace: Self.deviceNamespace, accountID: nil, errors: &errors) {
                needsFlush = true
            }
            var ids = Set(accountCaches.keys)
            if let aid = activeAccountID { ids.insert(aid) }
            return Array(ids)
        }
        for aid in accountsToRefresh {
            let ns = Self.accountNamespace(aid)
            let loadedAccount = await storage.loadAll(namespace: ns)
            lock.withLock {
                var map = accountCaches[aid] ?? [:]
                mergeLoaded(loadedAccount, into: &map)
                replayPendingOpsLocked(namespace: ns, into: &map)
                accountCaches[aid] = map
                hydratedAccounts.insert(aid)
                if runMigrationsLocked(scope: .account, namespace: ns, accountID: aid, errors: &errors) {
                    needsFlush = true
                }
            }
        }
        reportErrors(errors)
        if needsFlush { await flush() }
    }

    public func hydrateAccount(_ accountID: String) async {
        let trimmed = accountID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let deviceHydrated = lock.withLock { hydrated }
        if !deviceHydrated {
            await hydrate()
        }
        let ns = Self.accountNamespace(trimmed)
        let loadedAccount = await storage.loadAll(namespace: ns)
        var errors: [(any Error, String)] = []
        var needsFlush = false
        lock.withLock {
            var map = accountCaches[trimmed] ?? [:]
            mergeLoaded(loadedAccount, into: &map)
            replayPendingOpsLocked(namespace: ns, into: &map)
            accountCaches[trimmed] = map
            hydratedAccounts.insert(trimmed)
            if runMigrationsLocked(scope: .account, namespace: ns, accountID: trimmed, errors: &errors) {
                needsFlush = true
            }
        }
        reportErrors(errors)
        if needsFlush { await flush() }
    }

    /// Throwing variant enforcing the sensitive-key & reserved-meta-key guards (used by tests).
    public func getValidated<T>(_ key: ConfigKey<T>) throws -> T {
        try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
        return get(key)
    }

    /// Throwing variant enforcing the sensitive-key & reserved-meta-key guards (used by tests).
    public func setValidated<T>(_ key: ConfigKey<T>, _ value: T) throws {
        try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
        set(key, value)
    }

    public func get<T>(_ key: ConfigKey<T>) -> T {
        getInternal(key, boundAccountID: nil, prefix: nil, viewScope: nil)
    }

    public func set<T>(_ key: ConfigKey<T>, _ value: T) {
        setInternal(key, value, boundAccountID: nil, prefix: nil, viewScope: nil)
    }

    public func remove<T>(_ key: ConfigKey<T>) {
        removeInternal(key, boundAccountID: nil, prefix: nil, viewScope: nil)
    }

    @discardableResult
    public func forAccount(accountID: String, accountScope: Scope) -> any LocalConfigDomain {
        let trimmed = accountID.trimmingCharacters(in: .whitespacesAndNewlines)
        precondition(!trimmed.isEmpty, "accountID must not be blank")
        ensureHydratedSyncIfNeeded()

        let view = ScopedLocalConfigView(root: self, boundScope: accountScope, boundAccountID: trimmed, prefix: nil)
        if accountScope.isDisposed { return view }

        ensureAccountHydratedAndMigrated(trimmed)
        _ = try? accountScope.provide(DomainKeys.localConfig, view)
        _ = accountScope.effect { [weak self] in await self?.flush() }
        return view
    }

    @discardableResult
    public func bindAccountScope(accountID: String, accountScope: Scope) -> any LocalConfigDomain {
        let trimmed = accountID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ScopedLocalConfigView(root: self, boundScope: accountScope, boundAccountID: nil, prefix: nil)
        }
        ensureHydratedSyncIfNeeded()

        if accountScope.isDisposed {
            unbindAccountScope()
            return ScopedLocalConfigView(root: self, boundScope: accountScope, boundAccountID: trimmed, prefix: nil)
        }

        let view = forAccount(accountID: trimmed, accountScope: accountScope)
        let (prevAbort, gen, rootAccountWatchers): (Disposable?, UInt64, [(ConfigWatcherEntry, Set<String>)]) = lock.withLock {
            accountBindingGen &+= 1
            let nextGen = accountBindingGen
            let oldAbort = accountAbortDisposable
            accountAbortDisposable = nil
            activeAccountID = trimmed
            return (oldAbort, nextGen, watcherRegistry.collectRootAccountWatchersLocked())
        }
        prevAbort?()

        let abortDisposable = accountScope.onAbort { [weak self] in
            self?.unbindIfMatchingGeneration(gen)
        }
        var shouldDisposeEarly = false
        lock.withLock {
            if accountBindingGen == gen && activeAccountID == trimmed {
                accountAbortDisposable = abortDisposable
            } else {
                shouldDisposeEarly = true
            }
        }
        if shouldDisposeEarly { abortDisposable() }

        watcherRegistry.notifyAll(rootAccountWatchers)
        scheduleDrain()
        return view
    }

    public func unbindAccountScope() {
        var prevAbort: Disposable?
        var rootAccountWatchers: [(ConfigWatcherEntry, Set<String>)] = []
        lock.withLock {
            accountBindingGen &+= 1
            prevAbort = accountAbortDisposable
            accountAbortDisposable = nil
            let hadAccount = activeAccountID != nil
            activeAccountID = nil
            if hadAccount { rootAccountWatchers = watcherRegistry.collectRootAccountWatchersLocked() }
        }
        prevAbort?()
        watcherRegistry.notifyAll(rootAccountWatchers)
        scheduleDrain()
    }

    /// Throwing variant of `scoped(prefix:scope:)` enforcing sensitive/reserved-meta prefix guards.
    public func scopedValidated(prefix: String, scope: Scope) throws -> any LocalConfigDomain {
        let cleaned = Self.normalizePrefixSegment(prefix)
        precondition(!cleaned.isEmpty, "Scoped config prefix must not be blank")
        try ConfigKeySecurity.assertSafeKeyID(cleaned)
        try ConfigKeySecurity.assertSafeKeyID("\(cleaned).")
        return ScopedLocalConfigView(root: self, boundScope: scope, boundAccountID: nil, prefix: cleaned)
    }

    public func scoped(prefix: String, scope: Scope) -> any LocalConfigDomain {
        createScopedView(parentAccountID: nil, parentPrefix: nil, segment: prefix, scope: scope)
    }

    public func clearScoped() {}

    @discardableResult
    public func watch<T>(
        _ key: ConfigKey<T>,
        scope: Scope?,
        onChange: @escaping @Sendable (T) -> Void
    ) -> Disposable {
        do {
            try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
        } catch {
            reportSecurityError(error, context: "LocalConfigService.watch")
            return {}
        }
        guard let targetScope = scope ?? appScope else { return {} }
        return watchGroupInternal([key.erased], scope: targetScope, viewScope: nil, boundAccountID: nil, prefix: nil) { [weak self] _ in
            guard let self else { return }
            onChange(self.get(key))
        }
    }

    @discardableResult
    public func watchGroup(
        _ keys: [AnyConfigKey],
        scope: Scope?,
        onChange: @escaping @Sendable (Set<String>) -> Void
    ) -> Disposable {
        guard let targetScope = scope ?? appScope else { return {} }
        return watchGroupInternal(keys, scope: targetScope, viewScope: nil, boundAccountID: nil, prefix: nil, onChange: onChange)
    }

    public func flush() async {
        await flushSerializer.run { [self] in
            while true {
                let batch: [PendingOp] = self.lock.withLock {
                    guard !self.pendingOps.isEmpty else { return [] }
                    let copy = self.pendingOps
                    self.pendingOps.removeAll(keepingCapacity: true)
                    return copy
                }
                if batch.isEmpty { break }
                for op in batch {
                    switch op {
                    case .set(let ns, let key, let value):
                        await self.storage.set(namespace: ns, key: key, value: value)
                    case .remove(let ns, let key):
                        await self.storage.remove(namespace: ns, key: key)
                    }
                }
            }
            await self.storage.flush(namespace: nil)
        }
    }

    // MARK: - Internal operations shared with ScopedLocalConfigView

    func reportSecurityError(_ error: any Error, context: String) {
        onError?(error, context)
    }

    func createScopedView(
        parentAccountID: String?,
        parentPrefix: String?,
        segment: String,
        scope: Scope
    ) -> any LocalConfigDomain {
        let cleaned = Self.normalizePrefixSegment(segment)
        precondition(!cleaned.isEmpty, "Scoped config prefix must not be blank")
        let combined = (parentPrefix?.isEmpty == false) ? "\(parentPrefix!).\(cleaned)" : cleaned
        do {
            try ConfigKeySecurity.assertSafeKeyID(cleaned)
            try ConfigKeySecurity.assertSafeKeyID("\(cleaned).")
            try ConfigKeySecurity.assertSafeKeyID(combined)
            try ConfigKeySecurity.assertSafeKeyID("\(combined).")
        } catch {
            onError?(error, "LocalConfigService.scoped")
            return ScopedLocalConfigView(
                root: self,
                boundScope: scope,
                boundAccountID: parentAccountID,
                prefix: combined,
                blockedBySecurity: true
            )
        }
        return ScopedLocalConfigView(root: self, boundScope: scope, boundAccountID: parentAccountID, prefix: combined)
    }

    func getInternal<T>(
        _ key: ConfigKey<T>,
        boundAccountID: String?,
        prefix: String?,
        viewScope: Scope?
    ) -> T {
        do {
            try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
            if key.scope == .scoped {
                try ConfigKeySecurity.assertSafeKeyID(Self.qualifiedScopedKey(prefix: prefix, keyID: key.id))
            }
        } catch {
            onError?(error, "LocalConfigService.get")
            return key.defaultValue
        }
        if viewScope?.isDisposed == true && key.scope != .device { return key.defaultValue }
        ensureHydratedSyncIfNeeded()

        var needsDrain = false
        let resolved: T = lock.withLock {
            switch key.scope {
            case .device:
                if let canonicalRaw = deviceCache[key.id] {
                    return key.decodeRaw(canonicalRaw) ?? key.defaultValue
                }
                for legacyKey in key.legacyKeys {
                    guard let decoded = deviceCache[legacyKey].flatMap(key.decodeRaw) else { continue }
                    if let encoded = key.encode(decoded) {
                        deviceCache[key.id] = encoded
                        enqueueOpLocked(.set(namespace: Self.deviceNamespace, key: key.id, value: encoded))
                        needsDrain = true
                    }
                    return decoded
                }
                return key.defaultValue

            case .account:
                guard let accountID = boundAccountID ?? activeAccountID else { return key.defaultValue }
                let ns = Self.accountNamespace(accountID)
                var targetMap = accountCaches[accountID] ?? [:]
                if let canonicalRaw = targetMap[key.id] {
                    return key.decodeRaw(canonicalRaw) ?? key.defaultValue
                }
                if let dynamicKeys = key.dynamicLegacyKeys?(accountID) {
                    for legacyKey in dynamicKeys {
                        guard let decoded = (targetMap[legacyKey] ?? deviceCache[legacyKey]).flatMap(key.decodeRaw) else { continue }
                        if let encoded = key.encode(decoded) {
                            targetMap[key.id] = encoded
                            accountCaches[accountID] = targetMap
                            enqueueOpLocked(.set(namespace: ns, key: key.id, value: encoded))
                            needsDrain = true
                        }
                        return decoded
                    }
                }
                for legacyKey in key.legacyKeys {
                    let fromAccount = targetMap[legacyKey]
                    let claimMarkerKey = "\(Self.claimedLegacyPrefix)\(legacyKey)"
                    let fromDevice: KvValue? = (fromAccount == nil && deviceCache[claimMarkerKey]?.asBool != true)
                        ? deviceCache[legacyKey]
                        : nil
                    guard let decoded = (fromAccount ?? fromDevice).flatMap(key.decodeRaw) else { continue }
                    if let encoded = key.encode(decoded) {
                        targetMap[key.id] = encoded
                        accountCaches[accountID] = targetMap
                        enqueueOpLocked(.set(namespace: ns, key: key.id, value: encoded))
                        if fromDevice != nil {
                            let markerVal = KvValue.bool(true)
                            deviceCache[claimMarkerKey] = markerVal
                            enqueueOpLocked(.set(namespace: Self.deviceNamespace, key: claimMarkerKey, value: markerVal))
                        }
                        needsDrain = true
                    }
                    return decoded
                }
                return key.defaultValue

            case .scoped:
                let physicalKey = Self.qualifiedScopedKey(prefix: prefix, keyID: key.id)
                let (ns, targetMap) = readScopedPartitionLocked(boundAccountID: boundAccountID)
                if let canonicalRaw = targetMap[physicalKey] {
                    return key.decodeRaw(canonicalRaw) ?? key.defaultValue
                }
                for legacyKey in key.legacyKeys {
                    guard let decoded = (targetMap[legacyKey] ?? deviceCache[legacyKey]).flatMap(key.decodeRaw) else { continue }
                    if let encoded = key.encode(decoded) {
                        writeScopedPartitionLocked(boundAccountID: boundAccountID, key: physicalKey, value: encoded)
                        enqueueOpLocked(.set(namespace: ns, key: physicalKey, value: encoded))
                        needsDrain = true
                    }
                    return decoded
                }
                return key.defaultValue
            }
        }
        if needsDrain { scheduleDrain() }
        return resolved
    }

    func setInternal<T>(
        _ key: ConfigKey<T>,
        _ value: T,
        boundAccountID: String?,
        prefix: String?,
        viewScope: Scope?
    ) {
        do {
            try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
            if key.scope == .scoped {
                try ConfigKeySecurity.assertSafeKeyID(Self.qualifiedScopedKey(prefix: prefix, keyID: key.id))
            }
        } catch {
            onError?(error, "LocalConfigService.set")
            return
        }
        if viewScope?.isDisposed == true { return }
        ensureHydratedSyncIfNeeded()

        let normalized = key.normalize(value)
        guard let encoded = key.encode(normalized) else {
            removeInternal(key, boundAccountID: boundAccountID, prefix: prefix, viewScope: viewScope)
            return
        }

        var matching: [(ConfigWatcherEntry, Set<String>)] = []
        var didScheduleWrite = false
        lock.withLock {
            if viewScope?.isDisposed == true { return }
            let ns: String
            let physicalKey: String
            let previousEncoded: KvValue?
            switch key.scope {
            case .device:
                ns = Self.deviceNamespace
                physicalKey = key.id
                previousEncoded = deviceCache[physicalKey]
                deviceCache[physicalKey] = encoded
            case .account:
                guard let accountID = boundAccountID ?? activeAccountID else { return }
                ns = Self.accountNamespace(accountID)
                physicalKey = key.id
                var map = accountCaches[accountID] ?? [:]
                previousEncoded = map[physicalKey]
                map[physicalKey] = encoded
                accountCaches[accountID] = map
            case .scoped:
                physicalKey = Self.qualifiedScopedKey(prefix: prefix, keyID: key.id)
                let (partitionNs, partitionMap) = readScopedPartitionLocked(boundAccountID: boundAccountID)
                ns = partitionNs
                previousEncoded = partitionMap[physicalKey]
                writeScopedPartitionLocked(boundAccountID: boundAccountID, key: physicalKey, value: encoded)
            }
            let changed = previousEncoded == nil || previousEncoded.flatMap(key.decodeRaw) != normalized
            if previousEncoded != encoded {
                enqueueOpLocked(.set(namespace: ns, key: physicalKey, value: encoded))
                didScheduleWrite = true
            }
            if changed {
                matching = watcherRegistry.collectMatchingLocked(
                    namespace: ns,
                    changedPhysicalKeys: [physicalKey],
                    activeAccountID: activeAccountID
                )
            }
        }
        if didScheduleWrite { scheduleDrain() }
        watcherRegistry.notifyAll(matching)
    }

    func removeInternal<T>(
        _ key: ConfigKey<T>,
        boundAccountID: String?,
        prefix: String?,
        viewScope: Scope?
    ) {
        do {
            try ConfigKeySecurity.assertSafeKeyID(key.securityCheckID)
            if key.scope == .scoped {
                try ConfigKeySecurity.assertSafeKeyID(Self.qualifiedScopedKey(prefix: prefix, keyID: key.id))
            }
        } catch {
            onError?(error, "LocalConfigService.remove")
            return
        }
        if viewScope?.isDisposed == true { return }
        ensureHydratedSyncIfNeeded()

        var matching: [(ConfigWatcherEntry, Set<String>)] = []
        lock.withLock {
            if viewScope?.isDisposed == true { return }
            switch key.scope {
            case .device:
                let hadCanonical = deviceCache.removeValue(forKey: key.id) != nil
                enqueueOpLocked(.remove(namespace: Self.deviceNamespace, key: key.id))
                var hadLegacy = false
                for legacyKey in key.legacyKeys where deviceCache.removeValue(forKey: legacyKey) != nil {
                    hadLegacy = true
                    enqueueOpLocked(.remove(namespace: Self.deviceNamespace, key: legacyKey))
                }
                if hadCanonical || hadLegacy {
                    matching = watcherRegistry.collectMatchingLocked(
                        namespace: Self.deviceNamespace,
                        changedPhysicalKeys: [key.id],
                        activeAccountID: activeAccountID
                    )
                }

            case .account:
                guard let accountID = boundAccountID ?? activeAccountID else { return }
                let ns = Self.accountNamespace(accountID)
                var map = accountCaches[accountID] ?? [:]
                let hadCanonical = map.removeValue(forKey: key.id) != nil
                enqueueOpLocked(.remove(namespace: ns, key: key.id))
                var hadLegacy = false
                for legacyKey in key.legacyKeys where map.removeValue(forKey: legacyKey) != nil {
                    hadLegacy = true
                    enqueueOpLocked(.remove(namespace: ns, key: legacyKey))
                }
                if let dynamicKeys = key.dynamicLegacyKeys?(accountID) {
                    for dynamicKey in dynamicKeys {
                        if map.removeValue(forKey: dynamicKey) != nil {
                            hadLegacy = true
                            enqueueOpLocked(.remove(namespace: ns, key: dynamicKey))
                        }
                        if deviceCache.removeValue(forKey: dynamicKey) != nil {
                            hadLegacy = true
                            enqueueOpLocked(.remove(namespace: Self.deviceNamespace, key: dynamicKey))
                        }
                    }
                }
                accountCaches[accountID] = map
                if hadCanonical || hadLegacy {
                    matching = watcherRegistry.collectMatchingLocked(
                        namespace: ns,
                        changedPhysicalKeys: [key.id],
                        activeAccountID: activeAccountID
                    )
                }

            case .scoped:
                let physicalKey = Self.qualifiedScopedKey(prefix: prefix, keyID: key.id)
                let (ns, _) = readScopedPartitionLocked(boundAccountID: boundAccountID)
                let hadCanonical = removeScopedPartitionLocked(boundAccountID: boundAccountID, key: physicalKey)
                enqueueOpLocked(.remove(namespace: ns, key: physicalKey))
                var hadLegacy = false
                for legacyKey in key.legacyKeys where removeScopedPartitionLocked(boundAccountID: boundAccountID, key: legacyKey) {
                    hadLegacy = true
                    enqueueOpLocked(.remove(namespace: ns, key: legacyKey))
                }
                if hadCanonical || hadLegacy {
                    matching = watcherRegistry.collectMatchingLocked(
                        namespace: ns,
                        changedPhysicalKeys: [physicalKey],
                        activeAccountID: activeAccountID
                    )
                }
            }
        }
        scheduleDrain()
        watcherRegistry.notifyAll(matching)
    }

    func clearScopedInternal(boundAccountID: String?, prefix: String?, viewScope: Scope?) {
        guard let prefix, !prefix.isEmpty, viewScope?.isDisposed != true else { return }
        ensureHydratedSyncIfNeeded()

        let keyPrefix = "\(prefix)."
        var matching: [(ConfigWatcherEntry, Set<String>)] = []
        lock.withLock {
            if viewScope?.isDisposed == true { return }
            let (ns, map) = readScopedPartitionLocked(boundAccountID: boundAccountID)
            let toRemove = map.keys.filter { !$0.hasPrefix(ConfigKeySecurity.metaPrefix) && $0.hasPrefix(keyPrefix) }
            guard !toRemove.isEmpty else { return }
            for k in toRemove {
                _ = removeScopedPartitionLocked(boundAccountID: boundAccountID, key: k)
                enqueueOpLocked(.remove(namespace: ns, key: k))
            }
            matching = watcherRegistry.collectMatchingLocked(
                namespace: ns,
                changedPhysicalKeys: Set(toRemove),
                activeAccountID: activeAccountID
            )
        }
        scheduleDrain()
        watcherRegistry.notifyAll(matching)
    }

    @discardableResult
    func watchGroupInternal(
        _ keys: [AnyConfigKey],
        scope: Scope,
        viewScope: Scope?,
        boundAccountID: String?,
        prefix: String?,
        onChange: @escaping @Sendable (Set<String>) -> Void
    ) -> Disposable {
        watcherRegistry.register(
            keys: keys,
            scope: scope,
            viewScope: viewScope,
            boundAccountID: boundAccountID,
            prefix: prefix,
            onChange: onChange
        )
    }

    // MARK: - Private helpers

    private func ensureAccountHydratedAndMigrated(_ accountID: String) {
        let alreadyHydrated = lock.withLock { hydratedAccounts.contains(accountID) }
        if alreadyHydrated { return }

        let ns = Self.accountNamespace(accountID)
        guard let loaded = storage.loadAllSync(namespace: ns) else {
            // Purely asynchronous storage driver: register the account namespace so `await hydrate()`
            // or `await hydrateAccount(accountID)` loads and migrates real data without prematurely
            // advancing `__config.schema_version` on an empty pre-load snapshot.
            lock.withLock {
                if accountCaches[accountID] == nil {
                    accountCaches[accountID] = [:]
                }
            }
            return
        }
        var errors: [(any Error, String)] = []
        var needsDrain = false
        lock.withLock {
            var map = accountCaches[accountID] ?? [:]
            mergeLoaded(loaded, into: &map)
            replayPendingOpsLocked(namespace: ns, into: &map)
            accountCaches[accountID] = map
            hydratedAccounts.insert(accountID)
            if runMigrationsLocked(scope: .account, namespace: ns, accountID: accountID, errors: &errors) {
                needsDrain = true
            }
        }
        reportErrors(errors)
        if needsDrain { scheduleDrain() }
    }

    private func replayPendingOpsLocked(namespace: String, into map: inout [String: KvValue]) {
        for op in pendingOps where op.namespace == namespace {
            switch op {
            case .set(_, let key, let value): map[key] = value
            case .remove(_, let key): map.removeValue(forKey: key)
            }
        }
    }

    private func readScopedPartitionLocked(boundAccountID: String?) -> (String, [String: KvValue]) {
        if let aid = boundAccountID { return (Self.accountNamespace(aid), accountCaches[aid] ?? [:]) }
        return (Self.deviceNamespace, deviceCache)
    }

    private func writeScopedPartitionLocked(boundAccountID: String?, key: String, value: KvValue) {
        if let aid = boundAccountID {
            var map = accountCaches[aid] ?? [:]
            map[key] = value
            accountCaches[aid] = map
        } else {
            deviceCache[key] = value
        }
    }

    @discardableResult
    private func removeScopedPartitionLocked(boundAccountID: String?, key: String) -> Bool {
        if let aid = boundAccountID {
            var map = accountCaches[aid] ?? [:]
            let removed = map.removeValue(forKey: key) != nil
            accountCaches[aid] = map
            return removed
        }
        return deviceCache.removeValue(forKey: key) != nil
    }

    private func runMigrationsLocked(
        scope: ConfigScope,
        namespace: String,
        accountID: String?,
        errors: inout [(any Error, String)]
    ) -> Bool {
        let applicable: [ConfigMigration] = switch scope {
        case .device: deviceMigrations
        case .account: accountMigrations
        case .scoped: []
        }
        guard let targetVersion = applicable.map(\.toVersion).max() else { return false }

        var targetMap: [String: KvValue] = switch scope {
        case .device: deviceCache
        case .account: accountID.flatMap { accountCaches[$0] } ?? [:]
        case .scoped: [:]
        }
        var storedVersion = Int(targetMap[Self.schemaVersionKey]?.asInt64 ?? 0)
        if storedVersion >= targetVersion { return false }

        var mutated = false
        for migration in applicable {
            if storedVersion >= migration.toVersion { continue }
            let tx = MigrationTx(scope: scope, accountID: accountID, initialTarget: targetMap, initialDevice: deviceCache)
            do {
                try migration.migrate(tx)
            } catch {
                errors.append((error, "LocalConfigService.migrate(\(namespace):\(migration.fromVersion)->\(migration.toVersion))"))
                break
            }
            for (claimKey, claimVal) in tx.stagedDeviceClaims {
                deviceCache[claimKey] = claimVal
                if scope == .device { targetMap[claimKey] = claimVal }
                enqueueOpLocked(.set(namespace: Self.deviceNamespace, key: claimKey, value: claimVal))
            }
            for removedKey in tx.stagedTargetRemovals {
                targetMap.removeValue(forKey: removedKey)
                enqueueOpLocked(.remove(namespace: namespace, key: removedKey))
            }
            for (k, v) in tx.stagedTargetWrites {
                targetMap[k] = v
                enqueueOpLocked(.set(namespace: namespace, key: k, value: v))
            }
            storedVersion = migration.toVersion
            let versionVal = KvValue.int64(Int64(storedVersion))
            targetMap[Self.schemaVersionKey] = versionVal
            enqueueOpLocked(.set(namespace: namespace, key: Self.schemaVersionKey, value: versionVal))
            mutated = true
        }
        if mutated {
            switch scope {
            case .device: deviceCache = targetMap
            case .account: if let aid = accountID { accountCaches[aid] = targetMap }
            case .scoped: break
            }
        }
        return mutated
    }

    private func reportErrors(_ errors: [(any Error, String)]) {
        guard let onError else { return }
        for (err, ctx) in errors { onError(err, ctx) }
    }

    private func ensureHydratedSyncIfNeeded() {
        let shouldAttempt = lock.withLock { !hydrated && !syncHydrateUnsupported }
        if shouldAttempt { hydrateSync() }
    }

    private func unbindIfMatchingGeneration(_ expectedGen: UInt64) {
        var rootAccountWatchers: [(ConfigWatcherEntry, Set<String>)] = []
        let didUnbind: Bool = lock.withLock {
            guard accountBindingGen == expectedGen else { return false }
            accountAbortDisposable = nil
            activeAccountID = nil
            rootAccountWatchers = watcherRegistry.collectRootAccountWatchersLocked()
            return true
        }
        guard didUnbind else { return }
        watcherRegistry.notifyAll(rootAccountWatchers)
        scheduleDrain()
    }

    private func enqueueOpLocked(_ op: PendingOp) {
        pendingOps.removeAll { $0.namespace == op.namespace && $0.key == op.key }
        pendingOps.append(op)
    }

    private func scheduleDrain() {
        guard let scope = appScope, !scope.isDisposed else { return }
        lock.withLock {
            if drainTask != nil { return }
            drainTask = try? scope.launch { [weak self] in
                guard let self else { return }
                await self.flush()
                let hasMore: Bool = self.lock.withLock {
                    self.drainTask = nil
                    return !self.pendingOps.isEmpty
                }
                if hasMore { self.scheduleDrain() }
            }
        }
    }

    private func mergeLoaded(_ loaded: [String: KvValue], into target: inout [String: KvValue]) {
        for (k, v) in loaded where target[k] == nil { target[k] = v }
    }
}
