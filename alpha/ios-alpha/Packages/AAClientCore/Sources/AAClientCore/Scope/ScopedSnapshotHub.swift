// Reusable Layer 1 lock-ordered, zero-TOCTOU `Scope`-bound snapshot/event fan-out hub.
//
// 1:1 symmetric with Android `:core/scope/ScopedSnapshotHub.kt`.
//
// Guarantees:
// - Strict acyclic lock order: `entry.serialLock -> entry.stateLock -> hub.lock`.
// - Per-entry `serialLock` (`NSRecursiveLock`) serializes concurrent `emit()` deliveries so
//   `deliveringThreadToken` cannot be clobbered while a callback re-entrantly triggers disposal.
// - Optional monotonic `revisionOf` guard drops stale or duplicate revisions inside `serialLock`
//   so every subscriber observes strictly increasing revisions even under concurrent emitters.
// - Zero callbacks execute after `scope.dispose()` returns (`scope.onAbort` synchronous deactivation
//   + `scope.effect { awaitDrain() }` in-flight delivery drain).

import Foundation

public final class ScopedSnapshotHub<T: Sendable>: @unchecked Sendable {
    private final class Entry: @unchecked Sendable {
        let id: UInt64
        let scope: Scope
        let callback: @Sendable (T) -> Void
        var active: Bool = true
        var detachAbort: Disposable?
        var detachEffect: Disposable?

        private let serialLock = NSRecursiveLock()
        private let stateLock = NSLock()
        private var deactivated: Bool = false
        private var inFlightCount: Int = 0
        private var deliveringThreadToken: UInt = 0
        private var lastDeliveredRevision: UInt64?
        private var drainWaiters: [CheckedContinuation<Void, Never>] = []

        init(id: UInt64, scope: Scope, callback: @escaping @Sendable (T) -> Void) {
            self.id = id
            self.scope = scope
            self.callback = callback
        }

        private static func currentThreadToken() -> UInt {
            UInt(bitPattern: pthread_self())
        }

        func deliver(_ value: T, isHubOpen: () -> Bool, revisionOf: (@Sendable (T) -> UInt64)?) {
            serialLock.lock()
            defer { serialLock.unlock() }
            let token = Self.currentThreadToken()
            let rev = revisionOf?(value)
            let shouldRun: Bool = stateLock.withLock {
                guard !deactivated, !scope.isDisposed, isHubOpen() else { return false }
                if let rev, let last = lastDeliveredRevision, rev <= last {
                    return false
                }
                if let rev {
                    lastDeliveredRevision = rev
                }
                inFlightCount += 1
                deliveringThreadToken = token
                return true
            }
            guard shouldRun else { return }
            defer {
                let waiters: [CheckedContinuation<Void, Never>] = stateLock.withLock {
                    inFlightCount -= 1
                    if inFlightCount == 0 {
                        deliveringThreadToken = 0
                        guard !drainWaiters.isEmpty else { return [] }
                        let copy = drainWaiters
                        drainWaiters.removeAll(keepingCapacity: false)
                        return copy
                    }
                    return []
                }
                for cont in waiters { cont.resume() }
            }
            callback(value)
        }

        func deactivate() {
            stateLock.withLock { deactivated = true }
        }

        private func registerDrainWaiterIfNeeded(_ cont: CheckedContinuation<Void, Never>) -> Bool {
            let token = Self.currentThreadToken()
            return stateLock.withLock {
                deactivated = true
                if inFlightCount == 0 || deliveringThreadToken == token {
                    return true
                }
                drainWaiters.append(cont)
                return false
            }
        }

        func awaitDrain() async {
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                if registerDrainWaiterIfNeeded(cont) {
                    cont.resume()
                }
            }
        }
    }

    private let revisionOf: (@Sendable (T) -> UInt64)?
    private let lock = NSLock()
    private var nextID: UInt64 = 1
    private var closed = false
    private var entries: [UInt64: Entry] = [:]

    public init(revisionOf: (@Sendable (T) -> UInt64)? = nil) {
        self.revisionOf = revisionOf
    }

    public var activeCount: Int { lock.withLock { entries.count } }
    private func isOpen() -> Bool { lock.withLock { !closed } }

    @discardableResult
    public func watch(
        scope: Scope,
        initialValue: T? = nil,
        callback: @escaping @Sendable (T) -> Void
    ) -> Disposable {
        if scope.isDisposed { return {} }
        let entry: Entry? = lock.withLock {
            guard !closed && !scope.isDisposed else { return nil }
            let id = nextID
            nextID &+= 1
            let created = Entry(id: id, scope: scope, callback: callback)
            entries[id] = created
            return created
        }
        guard let entry else { return {} }

        let abortHandle = scope.onAbort { [weak self, entry] in
            if let self {
                self.lock.withLock {
                    if entry.active {
                        entry.active = false
                        entry.detachAbort = nil
                        self.entries.removeValue(forKey: entry.id)
                    }
                }
            }
            entry.deactivate()
        }
        let effectHandle = scope.effect { [weak self, entry] in
            if let self {
                self.lock.withLock {
                    if entry.active {
                        entry.active = false
                        self.entries.removeValue(forKey: entry.id)
                    }
                    entry.detachEffect = nil
                }
            }
            await entry.awaitDrain()
        }
        let disposedEarly: Bool = lock.withLock {
            if !closed && entry.active && !scope.isDisposed {
                entry.detachAbort = abortHandle
                entry.detachEffect = effectHandle
                return false
            } else {
                entry.active = false
                entries.removeValue(forKey: entry.id)
                return true
            }
        }
        if disposedEarly {
            entry.deactivate()
            abortHandle()
            effectHandle()
            return {}
        }
        if let initialValue { entry.deliver(initialValue, isHubOpen: isOpen, revisionOf: revisionOf) }
        return { [weak self, entry] in
            var detaches: (Disposable?, Disposable?) = (nil, nil)
            if let self {
                detaches = self.lock.withLock {
                    guard entry.active else { return (nil, nil) }
                    entry.active = false
                    let dAbort = entry.detachAbort
                    let dEffect = entry.detachEffect
                    entry.detachAbort = nil
                    entry.detachEffect = nil
                    self.entries.removeValue(forKey: entry.id)
                    return (dAbort, dEffect)
                }
            }
            entry.deactivate()
            detaches.0?()
            detaches.1?()
        }
    }

    public func emit(_ value: T) {
        let targets: [Entry] = lock.withLock {
            closed ? [] : entries.values.filter { $0.active && !$0.scope.isDisposed }
        }
        for entry in targets { entry.deliver(value, isHubOpen: isOpen, revisionOf: revisionOf) }
    }

    public func close() {
        let (list, handles): ([Entry], [Disposable]) = lock.withLock {
            if closed { return ([], []) }
            closed = true
            let copy = Array(entries.values)
            var hs: [Disposable] = []
            hs.reserveCapacity(copy.count * 2)
            for e in copy {
                e.active = false
                if let d = e.detachAbort { hs.append(d) }
                if let d = e.detachEffect { hs.append(d) }
                e.detachAbort = nil
                e.detachEffect = nil
            }
            entries.removeAll()
            return (copy, hs)
        }
        list.forEach { $0.deactivate() }
        handles.forEach { $0() }
    }
}
