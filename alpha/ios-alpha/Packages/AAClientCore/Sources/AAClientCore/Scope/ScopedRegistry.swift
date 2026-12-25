// Reusable pure-Swift hierarchical scope lifecycle containers (zero UIKit dependency):
// - `ScopedTaskSlot`: manages a single replaceable child `Scope` (optional attached async task).
// - `ScopedKeyedRegistry<Key>`: manages keyed child `Scope`s (e.g. per-device watchers, LAN peers)
//   with atomic replacement, pruning, and automatic parent-disposal cleanup.
//
// Lock-ordering discipline: `self.lock` is NEVER held while calling `Scope.fork`, `Scope.launch`,
// `Scope.disposeAsync`, or `Scope.onAbort`, making deadlock with `Scope.lock` impossible.

import Foundation

/// Manages a single replaceable child `Scope` (and optional launched async task) under a parent `Scope`.
public final class ScopedTaskSlot: @unchecked Sendable {
    private let lock = NSLock()
    private var activeScope: Scope?

    public init() {}

    /// Returns the currently installed child scope if it is still live (`!isDisposed`).
    public var currentScope: Scope? {
        let candidate = lock.withLock { activeScope }
        guard let candidate, !candidate.isDisposed else { return nil }
        return candidate
    }

    /// `true` when this slot holds a live (non-disposed) child scope.
    public var isActive: Bool {
        currentScope != nil
    }

    /// Atomically disposes any prior child scope and installs a fresh child scope forked under `parent`.
    /// When `parent` is already disposed, returns `nil` unless `fallbackToRoot` is `true` (in which case
    /// an independent root scope is installed and remains owned by this slot for later `clear()`).
    @discardableResult
    public func replaceScope(
        under parent: Scope,
        name: String,
        fallbackToRoot: Bool = false
    ) -> Scope? {
        let previous = lock.withLock { () -> Scope? in
            let old = activeScope
            activeScope = nil
            return old
        }
        previous?.disposeAsync()

        let created: Scope
        if !parent.isDisposed, let forked = try? parent.fork(name) {
            created = forked
        } else if fallbackToRoot {
            created = Scope.root(name)
        } else {
            return nil
        }

        let keep: Bool = lock.withLock {
            if activeScope == nil && !created.isDisposed {
                activeScope = created
                return true
            }
            return false
        }
        guard keep else {
            created.disposeAsync()
            return nil
        }

        created.onAbort { [weak self, weak created] in
            guard let self, let created else { return }
            self.dropReferenceIfMatching(created)
        }
        return created
    }

    /// Disposes any prior child scope, forks a fresh child under `parent`, and launches `operation`
    /// inside that child scope. When `operation` finishes naturally, the child scope is disposed and
    /// detached from `parent` without touching any newer replacement scope.
    @discardableResult
    public func replace(
        under parent: Scope,
        name: String,
        operation: @escaping @Sendable (Scope) async -> Void
    ) -> Scope? {
        guard let next = replaceScope(under: parent, name: name, fallbackToRoot: false) else {
            return nil
        }
        do {
            try next.launch { [weak self] in
                await operation(next)
                self?.finishIfMatching(next)
            }
        } catch {
            finishIfMatching(next)
            return nil
        }
        return next
    }

    /// Synchronously marks `scope` finished if it is still the active scope in this slot
    /// (flipping `isActive` to `false` immediately on the caller's actor before outer task exit)
    /// without affecting any newer replacement scope.
    public func finish(_ scope: Scope) {
        finishIfMatching(scope)
    }

    /// Synchronously cancels and disposes the currently installed child scope (if any).
    public func clear() {
        let previous = lock.withLock { () -> Scope? in
            let old = activeScope
            activeScope = nil
            return old
        }
        previous?.disposeAsync()
    }

    private func dropReferenceIfMatching(_ scope: Scope) {
        lock.withLock {
            if activeScope === scope {
                activeScope = nil
            }
        }
    }

    private func finishIfMatching(_ scope: Scope) {
        let shouldDispose: Bool = lock.withLock {
            if activeScope === scope {
                activeScope = nil
                return true
            }
            return false
        }
        if shouldDispose {
            scope.disposeAsync()
        }
    }
}

/// Manages a keyed collection of child `Scope`s (such as per-device watchers or LAN peer probes)
/// with atomic replacement, single-key disposal, set pruning, and automatic parent cascade cleanup.
public final class ScopedKeyedRegistry<Key: Hashable & Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var scopes: [Key: Scope] = [:]

    public init() {}

    /// All keys currently holding a live (non-disposed) child scope.
    public var activeKeys: Set<Key> {
        let snapshot = lock.withLock { Array(scopes) }
        return Set(snapshot.compactMap { key, scope in scope.isDisposed ? nil : key })
    }

    /// Number of currently live registered scopes.
    public var count: Int {
        activeKeys.count
    }

    /// Returns the live scope registered for `key`, if any.
    public func scope(for key: Key) -> Scope? {
        let candidate = lock.withLock { scopes[key] }
        guard let candidate, !candidate.isDisposed else { return nil }
        return candidate
    }

    /// Returns `true` when `key` has a live registered scope.
    public func contains(_ key: Key) -> Bool {
        scope(for: key) != nil
    }

    /// Returns the existing live scope for `key` (when it belongs to `parent`), or forks and registers
    /// a new child scope under `parent`. Returns `nil` if `parent` is already disposed.
    @discardableResult
    public func getOrCreate(
        for key: Key,
        under parent: Scope,
        name: String
    ) -> (scope: Scope, created: Bool)? {
        if let existing = lock.withLock({ scopes[key] }),
           !existing.isDisposed,
           existing.parent === parent {
            return (existing, false)
        }

        guard !parent.isDisposed, let created = try? parent.fork(name) else {
            return nil
        }

        let (winner, displaced): (Scope?, Scope?) = lock.withLock {
            if let existing = scopes[key], !existing.isDisposed, existing.parent === parent {
                return (existing, created)
            }
            guard !parent.isDisposed && !created.isDisposed else {
                return (nil, created)
            }
            let old = scopes.updateValue(created, forKey: key)
            return (created, old)
        }

        displaced?.disposeAsync()
        guard let winner else { return nil }
        if winner === created {
            created.onAbort { [weak self, weak created] in
                guard let self, let created else { return }
                self.dropEntryIfMatching(key: key, scope: created)
            }
            return (created, true)
        }
        return (winner, false)
    }

    /// Atomically disposes any prior scope for `key` and installs a fresh child scope under `parent`.
    @discardableResult
    public func replace(
        for key: Key,
        under parent: Scope,
        name: String
    ) -> Scope? {
        let previous = lock.withLock { scopes.removeValue(forKey: key) }
        previous?.disposeAsync()

        guard !parent.isDisposed, let next = try? parent.fork(name) else {
            return nil
        }

        let displaced: Scope? = lock.withLock {
            guard !parent.isDisposed && !next.isDisposed else {
                return next
            }
            return scopes.updateValue(next, forKey: key)
        }

        if displaced === next {
            next.disposeAsync()
            return nil
        }
        displaced?.disposeAsync()
        next.onAbort { [weak self, weak next] in
            guard let self, let next else { return }
            self.dropEntryIfMatching(key: key, scope: next)
        }
        return next
    }

    /// Replaces any prior scope for `key` with a fresh child under `parent` and launches `operation`
    /// inside it. Automatically removes & disposes the scope when `operation` completes naturally.
    @discardableResult
    public func launch(
        for key: Key,
        under parent: Scope,
        name: String,
        operation: @escaping @Sendable (Scope) async -> Void
    ) -> Scope? {
        guard let next = replace(for: key, under: parent, name: name) else {
            return nil
        }
        do {
            try next.launch { [weak self] in
                await operation(next)
                self?.finishIfMatching(key: key, scope: next)
            }
        } catch {
            finishIfMatching(key: key, scope: next)
            return nil
        }
        return next
    }

    /// Synchronously marks `scope` finished for `key` if it is still the registered scope
    /// (removing it and triggering `disposeAsync()`) without affecting any newer replacement scope.
    public func finish(for key: Key, scope: Scope) {
        finishIfMatching(key: key, scope: scope)
    }

    /// Disposes and removes the scope registered for `key`, if any.
    public func dispose(for key: Key) {
        let previous = lock.withLock { scopes.removeValue(forKey: key) }
        previous?.disposeAsync()
    }

    /// Disposes and removes every registered scope whose key is NOT in `retainedKeys`.
    public func prune(keeping retainedKeys: Set<Key>) {
        let removed: [Scope] = lock.withLock {
            var out: [Scope] = []
            for (key, scope) in scopes where !retainedKeys.contains(key) {
                out.append(scope)
                scopes.removeValue(forKey: key)
            }
            return out
        }
        for scope in removed {
            scope.disposeAsync()
        }
    }

    /// Disposes and removes every registered scope in this registry.
    public func disposeAll() {
        let all: [Scope] = lock.withLock {
            let values = Array(scopes.values)
            scopes.removeAll()
            return values
        }
        for scope in all {
            scope.disposeAsync()
        }
    }

    private func dropEntryIfMatching(key: Key, scope: Scope) {
        lock.withLock {
            if scopes[key] === scope {
                scopes.removeValue(forKey: key)
            }
        }
    }

    private func finishIfMatching(key: Key, scope: Scope) {
        let shouldDispose: Bool = lock.withLock {
            if scopes[key] === scope {
                scopes.removeValue(forKey: key)
                return true
            }
            return false
        }
        if shouldDispose {
            scope.disposeAsync()
        }
    }
}
