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

    private struct WeakScopeBox {
        weak var scope: Scope?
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
    private var loadedAccounts: Set<String> = []
    private var migratedAccounts: Set<String> = []
    private var liveAccountScopes: [String: [WeakScopeBox]] = [:]
    private var pendingOps: [LocalConfigPendingOp] = []
    private var accountBindingGen: UInt64 = 0
    private var deviceLoaded: Bool = false
    private var deviceMigrated: Bool = false
    private var syncHydrateUnsupported: Bool = false
    private var activeAccountID: String?
    private var accountAbortDisposable: Disposable?
    private var drainTask: Task<Void, Never>?
    private let flushSerializer = LocalConfigFlushSerializer()

    /// Non-throwing convenience initializer when no schema migrations are supplied.
    public convenience init(
        storage: any KvStorageService,
        appScope: Scope? = nil,
        onError: (@Sendable (any Error, String) -> Void)? = nil
    ) {
        try! self.init(storage: storage, appScope: appScope, migrations: [], onError: onError)
    }

    /// Designated initializer validating contiguous migration chains per scope (`fromVersion -> toVersion`).
    public init(
        storage: any KvStorageService,
        appScope: Scope? = nil,
        migrations: [ConfigMigration],
        onError: (@Sendable (any Error, String) -> Void)? = nil
    ) throws {
        let validated = try ConfigMigrationValidator.validateAll(migrations)
        self.storage = storage
        self.appScope = appScope
        self.deviceMigrations = validated.device
        self.accountMigrations = validated.account
        self.onError = onError
        self.watcherRegistry = LocalConfigWatcherRegistry(lock: lock, onError: onError)

        if let appScope {
            _ = appScope.effect { [weak self] in try? await self?.flush() }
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
            // Purely asynchronous storage driver (e.g. ArkData / DataStore): NEVER mark loaded/migrated,
            // run migrations, or advance `__config.schema_version` on an empty pre-load snapshot.
            lock.withLock { syncHydrateUnsupported = true }
            return
        }
        var errors: [(any Error, String)] = []
        var needsDrain = false
        let accountsToRefresh: [String] = lock.withLock {
            mergeLoaded(loaded, into: &deviceCache)
            LocalConfigFlushHelper.replayPendingOps(pendingOps, namespace: Self.deviceNamespace, into: &deviceCache)
            deviceLoaded = true
            syncHydrateUnsupported = false
            if !deviceMigrated {
                let res = runMigrationsLocked(scope: .device, namespace: Self.deviceNamespace, accountID: nil, errors: &errors)
                if res.mutated { needsDrain = true }
                if res.completed { deviceMigrated = true }
            }
            return collectActiveAccountsForHydrateLocked()
        }
        for aid in accountsToRefresh {
            let ns = Self.accountNamespace(aid)
            guard let loadedAccount = storage.loadAllSync(namespace: ns) else { continue }
            lock.withLock {
                var map = accountCaches[aid] ?? [:]
                mergeLoaded(loadedAccount, into: &map)
                LocalConfigFlushHelper.replayPendingOps(pendingOps, namespace: ns, into: &map)
                accountCaches[aid] = map
                loadedAccounts.insert(aid)
                if !migratedAccounts.contains(aid) && canAccountRunMigrationLocked(aid) {
                    let res = runMigrationsLocked(scope: .account, namespace: ns, accountID: aid, errors: &errors)
                    if res.mutated { needsDrain = true }
                    if res.completed { migratedAccounts.insert(aid) }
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
            LocalConfigFlushHelper.replayPendingOps(pendingOps, namespace: Self.deviceNamespace, into: &deviceCache)
            deviceLoaded = true
            syncHydrateUnsupported = false
            if !deviceMigrated {
                let res = runMigrationsLocked(scope: .device, namespace: Self.deviceNamespace, accountID: nil, errors: &errors)
                if res.mutated { needsFlush = true }
                if res.completed { deviceMigrated = true }
            }
            return collectActiveAccountsForHydrateLocked()
        }
        for aid in accountsToRefresh {
            let ns = Self.accountNamespace(aid)
            let loadedAccount = await storage.loadAll(namespace: ns)
            lock.withLock {
                var map = accountCaches[aid] ?? [:]
                mergeLoaded(loadedAccount, into: &map)
                LocalConfigFlushHelper.replayPendingOps(pendingOps, namespace: ns, into: &map)
                accountCaches[aid] = map
                loadedAccounts.insert(aid)
                if !migratedAccounts.contains(aid) && canAccountRunMigrationLocked(aid) {
                    let res = runMigrationsLocked(scope: .account, namespace: ns, accountID: aid, errors: &errors)
                    if res.mutated { needsFlush = true }
                    if res.completed { migratedAccounts.insert(aid) }
                }
            }
        }
        reportErrors(errors)
        if needsFlush { try? await flush() }
    }

    public func hydrateAccount(_ accountID: String) async {
        let trimmed = accountID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let needsDeviceHydrate = lock.withLock { !deviceLoaded || !deviceMigrated }
        if needsDeviceHydrate {
            await hydrate()
        }
        let ns = Self.accountNamespace(trimmed)
        let loadedAccount = await storage.loadAll(namespace: ns)
        var errors: [(any Error, String)] = []
        var needsFlush = false
        lock.withLock {
            var map = accountCaches[trimmed] ?? [:]
            mergeLoaded(loadedAccount, into: &map)
            LocalConfigFlushHelper.replayPendingOps(pendingOps, namespace: ns, into: &map)
            accountCaches[trimmed] = map
            loadedAccounts.insert(trimmed)
            if !migratedAccounts.contains(trimmed) && canAccountRunMigrationLocked(trimmed) {
                let res = runMigrationsLocked(scope: .account, namespace: ns, accountID: trimmed, errors: &errors)
                if res.mutated { needsFlush = true }
                if res.completed { migratedAccounts.insert(trimmed) }
            }
        }
        reportErrors(errors)
        if needsFlush { try? await flush() }
    }

    /// Throwing variant enforcing the sensitive-key & reserved-meta-key guards (used by tests).
    public func getValidated<T>(_ key: ConfigKey<T>) throws -> T {
        try ConfigKeySecurity.assertSafeKeyID(key.id)
        return get(key)
    }

    /// Throwing variant enforcing the sensitive-key & reserved-meta-key guards (used by tests).
    public func setValidated<T>(_ key: ConfigKey<T>, _ value: T) throws {
        try ConfigKeySecurity.assertSafeKeyID(key.id)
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
        ensureDeviceLoadedAndRetryMigrationIfNeeded()

        let view = ScopedLocalConfigView(root: self, boundScope: accountScope, boundAccountID: trimmed, prefix: nil)
        if accountScope.isDisposed { return view }

        trackLiveAccountScope(accountID: trimmed, accountScope: accountScope)
        ensureAccountHydratedAndMigrated(trimmed)
        _ = try? accountScope.provide(DomainKeys.localConfig, view)
        _ = accountScope.effect { [weak self] in try? await self?.flush() }
        return view
    }

    @discardableResult
    public func bindAccountScope(accountID: String, accountScope: Scope) -> any LocalConfigDomain {
        let trimmed = accountID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ScopedLocalConfigView(root: self, boundScope: accountScope, boundAccountID: nil, prefix: nil)
        }
        ensureDeviceLoadedAndRetryMigrationIfNeeded()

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
            try ConfigKeySecurity.assertSafeKeyID(key.id)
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

    public func flush() async throws {
        _ = try await flushInternal()
    }

    private func flushInternal() async throws -> Bool {
        try await flushSerializer.run { [self] in
            try await LocalConfigFlushHelper.executeFlush(
                storage: self.storage,
                drainBatch: { [self] in
                    self.lock.withLock {
                        guard !self.pendingOps.isEmpty else { return [] }
                        let copy = self.pendingOps
                        self.pendingOps.removeAll(keepingCapacity: true)
                        return copy
                    }
                },
                requeue: { [self] ops in
                    self.lock.withLock {
                        LocalConfigFlushHelper.requeueFailedOps(ops, into: &self.pendingOps)
                    }
                },
                onError: self.onError
            )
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
            try ConfigKeySecurity.assertSafeKeyID(key.id)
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
                        LocalConfigFlushHelper.enqueue(.set(namespace: Self.deviceNamespace, key: key.id, value: encoded), into: &pendingOps)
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
                        let fromAccount = targetMap[legacyKey]
                        let claimMarkerKey = "\(Self.claimedLegacyPrefix)\(legacyKey)"
                        let fromDevice: KvValue? = (fromAccount == nil && deviceCache[claimMarkerKey]?.asBool != true)
                            ? deviceCache[legacyKey]
                            : nil
                        guard let decoded = (fromAccount ?? fromDevice).flatMap(key.decodeRaw) else { continue }
                        if let encoded = key.encode(decoded) {
                            targetMap[key.id] = encoded
                            accountCaches[accountID] = targetMap
                            LocalConfigFlushHelper.enqueue(.set(namespace: ns, key: key.id, value: encoded), into: &pendingOps)
                            if fromDevice != nil {
                                let markerVal = KvValue.bool(true)
                                deviceCache[claimMarkerKey] = markerVal
                                LocalConfigFlushHelper.enqueue(.set(namespace: Self.deviceNamespace, key: claimMarkerKey, value: markerVal), into: &pendingOps)
                            }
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
                        LocalConfigFlushHelper.enqueue(.set(namespace: ns, key: key.id, value: encoded), into: &pendingOps)
                        if fromDevice != nil {
                            let markerVal = KvValue.bool(true)
                            deviceCache[claimMarkerKey] = markerVal
                            LocalConfigFlushHelper.enqueue(.set(namespace: Self.deviceNamespace, key: claimMarkerKey, value: markerVal), into: &pendingOps)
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
                        LocalConfigFlushHelper.enqueue(.set(namespace: ns, key: physicalKey, value: encoded), into: &pendingOps)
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
            try ConfigKeySecurity.assertSafeKeyID(key.id)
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
                LocalConfigFlushHelper.enqueue(.set(namespace: ns, key: physicalKey, value: encoded), into: &pendingOps)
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
            try ConfigKeySecurity.assertSafeKeyID(key.id)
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
                LocalConfigFlushHelper.enqueue(.remove(namespace: Self.deviceNamespace, key: key.id), into: &pendingOps)
                var hadLegacy = false
                for legacyKey in key.legacyKeys where deviceCache.removeValue(forKey: legacyKey) != nil {
                    hadLegacy = true
                    LocalConfigFlushHelper.enqueue(.remove(namespace: Self.deviceNamespace, key: legacyKey), into: &pendingOps)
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
                LocalConfigFlushHelper.enqueue(.remove(namespace: ns, key: key.id), into: &pendingOps)
                var hadLegacy = false
                for legacyKey in key.legacyKeys where map.removeValue(forKey: legacyKey) != nil {
                    hadLegacy = true
                    LocalConfigFlushHelper.enqueue(.remove(namespace: ns, key: legacyKey), into: &pendingOps)
                }
                if let dynamicKeys = key.dynamicLegacyKeys?(accountID) {
                    for dynamicKey in dynamicKeys {
                        if map.removeValue(forKey: dynamicKey) != nil {
                            hadLegacy = true
                            LocalConfigFlushHelper.enqueue(.remove(namespace: ns, key: dynamicKey), into: &pendingOps)
                        }
                        if deviceCache.removeValue(forKey: dynamicKey) != nil {
                            hadLegacy = true
                            LocalConfigFlushHelper.enqueue(.remove(namespace: Self.deviceNamespace, key: dynamicKey), into: &pendingOps)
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
                LocalConfigFlushHelper.enqueue(.remove(namespace: ns, key: physicalKey), into: &pendingOps)
                var hadLegacy = false
                for legacyKey in key.legacyKeys where removeScopedPartitionLocked(boundAccountID: boundAccountID, key: legacyKey) {
                    hadLegacy = true
                    LocalConfigFlushHelper.enqueue(.remove(namespace: ns, key: legacyKey), into: &pendingOps)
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
                LocalConfigFlushHelper.enqueue(.remove(namespace: ns, key: k), into: &pendingOps)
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

    private func trackLiveAccountScope(accountID: String, accountScope: Scope) {
        lock.withLock {
            guard !accountScope.isDisposed else { return }
            var list = liveAccountScopes[accountID] ?? []
            list.removeAll { $0.scope == nil || $0.scope?.isDisposed == true }
            if !list.contains(where: { $0.scope === accountScope }) {
                list.append(WeakScopeBox(scope: accountScope))
            }
            liveAccountScopes[accountID] = list
        }
        _ = accountScope.onAbort { [weak self, weak accountScope] in
            guard let self else { return }
            self.lock.withLock {
                guard var list = self.liveAccountScopes[accountID] else { return }
                list.removeAll { $0.scope == nil || $0.scope === accountScope || $0.scope?.isDisposed == true }
                if list.isEmpty {
                    self.liveAccountScopes.removeValue(forKey: accountID)
                } else {
                    self.liveAccountScopes[accountID] = list
                }
            }
        }
    }

    private func collectActiveAccountsForHydrateLocked() -> [String] {
        var ordered: [String] = []
        var seen = Set<String>()
        if let aid = activeAccountID, seen.insert(aid).inserted {
            ordered.append(aid)
        }
        for aid in liveAccountScopes.keys.sorted() {
            var list = liveAccountScopes[aid] ?? []
            list.removeAll { $0.scope == nil || $0.scope?.isDisposed == true }
            if list.isEmpty {
                liveAccountScopes.removeValue(forKey: aid)
            } else {
                liveAccountScopes[aid] = list
                if seen.insert(aid).inserted {
                    ordered.append(aid)
                }
            }
        }
        return ordered
    }

    private func canAccountRunMigrationLocked(_ accountID: String) -> Bool {
        if activeAccountID == accountID { return true }
        if var list = liveAccountScopes[accountID] {
            list.removeAll { $0.scope == nil || $0.scope?.isDisposed == true }
            if list.isEmpty {
                liveAccountScopes.removeValue(forKey: accountID)
            } else {
                liveAccountScopes[accountID] = list
                return true
            }
        }
        if activeAccountID != nil { return false }
        for list in liveAccountScopes.values {
            if list.contains(where: { $0.scope != nil && $0.scope?.isDisposed == false }) {
                return false
            }
        }
        return true
    }

    private func ensureDeviceLoadedAndRetryMigrationIfNeeded() {
        let (loaded, migrated, unsupported) = lock.withLock {
            (deviceLoaded, deviceMigrated, syncHydrateUnsupported)
        }
        if !loaded {
            if !unsupported { hydrateSync() }
            return
        }
        if !migrated {
            var errors: [(any Error, String)] = []
            var needsDrain = false
            lock.withLock {
                if deviceLoaded && !deviceMigrated {
                    let res = runMigrationsLocked(scope: .device, namespace: Self.deviceNamespace, accountID: nil, errors: &errors)
                    if res.mutated { needsDrain = true }
                    if res.completed { deviceMigrated = true }
                }
            }
            reportErrors(errors)
            if needsDrain { scheduleDrain() }
        }
    }

    private func ensureAccountHydratedAndMigrated(_ accountID: String) {
        let (alreadyLoaded, alreadyMigrated) = lock.withLock {
            (loadedAccounts.contains(accountID), migratedAccounts.contains(accountID))
        }
        if alreadyLoaded && alreadyMigrated { return }

        let ns = Self.accountNamespace(accountID)
        let loaded: [String: KvValue]? = alreadyLoaded ? [:] : storage.loadAllSync(namespace: ns)
        guard let loaded else {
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
            if !alreadyLoaded {
                mergeLoaded(loaded, into: &map)
                LocalConfigFlushHelper.replayPendingOps(pendingOps, namespace: ns, into: &map)
                accountCaches[accountID] = map
                loadedAccounts.insert(accountID)
            }
            if !migratedAccounts.contains(accountID) && canAccountRunMigrationLocked(accountID) {
                let res = runMigrationsLocked(scope: .account, namespace: ns, accountID: accountID, errors: &errors)
                if res.mutated { needsDrain = true }
                if res.completed { migratedAccounts.insert(accountID) }
            }
        }
        reportErrors(errors)
        if needsDrain { scheduleDrain() }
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
    ) -> LocalConfigMigrationRunResult {
        let applicable: [ConfigMigration] = switch scope {
        case .device: deviceMigrations
        case .account: accountMigrations
        case .scoped: []
        }
        switch scope {
        case .device:
            var target = deviceCache
            let res = LocalConfigFlushHelper.runMigrationsLocked(
                applicable: applicable,
                scope: scope,
                namespace: namespace,
                accountID: nil,
                targetMap: &target,
                deviceCache: &deviceCache,
                pendingOps: &pendingOps,
                errors: &errors
            )
            if res.mutated { deviceCache = target }
            return res
        case .account:
            guard let aid = accountID else {
                return LocalConfigMigrationRunResult(mutated: false, completed: true)
            }
            var target = accountCaches[aid] ?? [:]
            let res = LocalConfigFlushHelper.runMigrationsLocked(
                applicable: applicable,
                scope: scope,
                namespace: namespace,
                accountID: aid,
                targetMap: &target,
                deviceCache: &deviceCache,
                pendingOps: &pendingOps,
                errors: &errors
            )
            if res.mutated { accountCaches[aid] = target }
            return res
        case .scoped:
            return LocalConfigMigrationRunResult(mutated: false, completed: true)
        }
    }

    private func reportErrors(_ errors: [(any Error, String)]) {
        guard let onError else { return }
        for (err, ctx) in errors { onError(err, ctx) }
    }

    private func ensureHydratedSyncIfNeeded() {
        let shouldAttempt = lock.withLock { !deviceLoaded && !syncHydrateUnsupported }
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

    private func scheduleDrain() {
        guard let scope = appScope, !scope.isDisposed else { return }
        lock.withLock {
            if drainTask != nil { return }
            drainTask = try? scope.launch { [weak self] in
                guard let self else { return }
                let hadFailures: Bool
                do {
                    hadFailures = try await self.flushInternal()
                } catch is CancellationError {
                    self.lock.withLock { self.drainTask = nil }
                    return
                } catch {
                    hadFailures = true
                }
                let hasMore: Bool = self.lock.withLock {
                    self.drainTask = nil
                    return !hadFailures && !self.pendingOps.isEmpty
                }
                if hasMore { self.scheduleDrain() }
            }
        }
    }

    private func mergeLoaded(_ loaded: [String: KvValue], into target: inout [String: KvValue]) {
        for (k, v) in loaded where target[k] == nil { target[k] = v }
    }
}
