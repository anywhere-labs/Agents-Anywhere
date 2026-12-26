// Scope-bound watcher registry backing `LocalConfigService.watch` / `watchGroup`.
//
// 1:1 mirror of Android `:core/config/LocalConfigWatchers.kt`.

import Foundation

struct WatchedConfigTarget: Sendable {
    let namespace: String?
    let physicalKey: String
    let logicalKeyID: String
    let isAccountScoped: Bool
}

final class ConfigWatcherEntry: @unchecked Sendable {
    let id: UInt64
    let targets: [WatchedConfigTarget]
    let scope: Scope
    let viewScope: Scope?
    let onChange: @Sendable (Set<String>) -> Void
    var abortDisposable: Disposable?
    var viewAbortDisposable: Disposable?

    init(
        id: UInt64,
        targets: [WatchedConfigTarget],
        scope: Scope,
        viewScope: Scope?,
        onChange: @escaping @Sendable (Set<String>) -> Void
    ) {
        self.id = id
        self.targets = targets
        self.scope = scope
        self.viewScope = viewScope
        self.onChange = onChange
    }
}

final class LocalConfigWatcherRegistry: @unchecked Sendable {
    private let lock: NSLock
    private let onError: (@Sendable (any Error, String) -> Void)?
    private var nextWatcherID: UInt64 = 1
    private var watchers: [UInt64: ConfigWatcherEntry] = [:]

    init(lock: NSLock, onError: (@Sendable (any Error, String) -> Void)?) {
        self.lock = lock
        self.onError = onError
    }

    func register(
        keys: [AnyConfigKey],
        scope: Scope,
        viewScope: Scope?,
        boundAccountID: String?,
        prefix: String?,
        onChange: @escaping @Sendable (Set<String>) -> Void
    ) -> Disposable {
        guard !keys.isEmpty, !scope.isDisposed, viewScope?.isDisposed != true else { return {} }
        var targets: [WatchedConfigTarget] = []
        targets.reserveCapacity(keys.count)
        for k in keys {
            do {
                try ConfigKeySecurity.assertSafeKeyID(k.securityCheckID)
            } catch {
                onError?(error, "LocalConfigService.watchGroup")
                return {}
            }
            switch k.scope {
            case .device:
                targets.append(WatchedConfigTarget(
                    namespace: LocalConfigService.deviceNamespace,
                    physicalKey: k.id,
                    logicalKeyID: k.id,
                    isAccountScoped: false
                ))
            case .account:
                targets.append(WatchedConfigTarget(
                    namespace: boundAccountID.map(LocalConfigService.accountNamespace),
                    physicalKey: k.id,
                    logicalKeyID: k.id,
                    isAccountScoped: true
                ))
            case .scoped:
                let physicalKey = LocalConfigService.qualifiedScopedKey(prefix: prefix, keyID: k.id)
                do {
                    try ConfigKeySecurity.assertSafeKeyID(physicalKey)
                } catch {
                    onError?(error, "LocalConfigService.watchGroup")
                    return {}
                }
                targets.append(WatchedConfigTarget(
                    namespace: boundAccountID.map(LocalConfigService.accountNamespace) ?? LocalConfigService.deviceNamespace,
                    physicalKey: physicalKey,
                    logicalKeyID: k.id,
                    isAccountScoped: boundAccountID != nil
                ))
            }
        }

        let created: (UInt64, ConfigWatcherEntry)? = lock.withLock {
            guard !scope.isDisposed, viewScope?.isDisposed != true else { return nil }
            let nextID = nextWatcherID
            nextWatcherID &+= 1
            let entry = ConfigWatcherEntry(
                id: nextID,
                targets: targets,
                scope: scope,
                viewScope: viewScope,
                onChange: onChange
            )
            watchers[nextID] = entry
            return (nextID, entry)
        }
        guard let (entryID, entry) = created else { return {} }

        let abortDisposable = scope.onAbort { [weak self] in
            self?.unregister(id: entryID, cancelAbortHooks: true)
        }
        let viewAbortDisposable: Disposable? = if let viewScope, viewScope !== scope {
            viewScope.onAbort { [weak self] in
                self?.unregister(id: entryID, cancelAbortHooks: true)
            }
        } else {
            nil
        }

        var disposedEarly = false
        lock.withLock {
            if watchers[entryID] != nil {
                entry.abortDisposable = abortDisposable
                entry.viewAbortDisposable = viewAbortDisposable
            } else {
                disposedEarly = true
            }
        }
        if disposedEarly {
            abortDisposable()
            viewAbortDisposable?()
            return {}
        }
        return { [weak self] in
            self?.unregister(id: entryID, cancelAbortHooks: true)
        }
    }

    func collectMatchingLocked(
        namespace: String,
        changedPhysicalKeys: Set<String>,
        activeAccountID: String?
    ) -> [(ConfigWatcherEntry, Set<String>)] {
        guard !watchers.isEmpty, !changedPhysicalKeys.isEmpty else { return [] }
        let activeNs = activeAccountID.map(LocalConfigService.accountNamespace)
        var result: [(ConfigWatcherEntry, Set<String>)] = []
        for entry in watchers.values {
            if entry.scope.isDisposed || entry.viewScope?.isDisposed == true { continue }
            var matched = Set<String>()
            for target in entry.targets {
                let expectedNs = target.namespace ?? activeNs
                if expectedNs == namespace && changedPhysicalKeys.contains(target.physicalKey) {
                    matched.insert(target.logicalKeyID)
                }
            }
            if !matched.isEmpty {
                result.append((entry, matched))
            }
        }
        return result
    }

    func collectRootAccountWatchersLocked() -> [(ConfigWatcherEntry, Set<String>)] {
        guard !watchers.isEmpty else { return [] }
        var result: [(ConfigWatcherEntry, Set<String>)] = []
        for entry in watchers.values {
            if entry.scope.isDisposed || entry.viewScope?.isDisposed == true { continue }
            var matched = Set<String>()
            for target in entry.targets where target.isAccountScoped && target.namespace == nil {
                matched.insert(target.logicalKeyID)
            }
            if !matched.isEmpty {
                result.append((entry, matched))
            }
        }
        return result
    }

    func notifyAll(_ matches: [(ConfigWatcherEntry, Set<String>)]) {
        for (entry, keys) in matches {
            guard !entry.scope.isDisposed, entry.viewScope?.isDisposed != true, !keys.isEmpty else { continue }
            entry.onChange(keys)
        }
    }

    private func unregister(id: UInt64, cancelAbortHooks: Bool) {
        let removed: ConfigWatcherEntry? = lock.withLock {
            watchers.removeValue(forKey: id)
        }
        if cancelAbortHooks, let removed {
            removed.abortDisposable?()
            removed.viewAbortDisposable?()
        }
    }
}
