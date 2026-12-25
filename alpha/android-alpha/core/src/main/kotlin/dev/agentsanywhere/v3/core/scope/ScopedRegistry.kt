package dev.agentsanywhere.v3.core.scope

import kotlinx.coroutines.CoroutineDispatcher
import java.lang.ref.WeakReference

/**
 * Manages a single replaceable child [Scope] (and optional launched coroutine) under a parent [Scope].
 *
 * Lock-ordering discipline: [lock] is NEVER held while calling [Scope.fork], [Scope.launch],
 * [Scope.disposeAsync], or [Scope.onAbort], preventing AB-BA deadlocks with `Scope.lock`.
 */
public class ScopedTaskSlot {
    private val lock = Any()
    private var activeScope: Scope? = null

    /** Returns the currently installed child scope iff it is still live (`!isDisposed`). */
    public val currentScope: Scope?
        get() {
            val candidate = synchronized(lock) { activeScope }
            return candidate?.takeIf { !it.isDisposed }
        }

    /** `true` when this slot holds a live (non-disposed) child scope. */
    public val isActive: Boolean
        get() = currentScope != null

    /**
     * Atomically disposes any prior child scope and installs a fresh child scope forked under [parent].
     * When [parent] is already disposed, returns `null` unless [fallbackToRoot] is `true` (in which case
     * an independent root scope is installed and remains owned by this slot for later [clear]).
     */
    public fun replaceScope(
        parent: Scope,
        name: String,
        dispatcher: CoroutineDispatcher? = null,
        fallbackToRoot: Boolean = false,
    ): Scope? {
        val previous = synchronized(lock) {
            val old = activeScope
            activeScope = null
            old
        }
        previous?.disposeAsync()

        val created: Scope = if (!parent.isDisposed) {
            try {
                if (dispatcher != null) parent.fork(name, dispatcher) else parent.fork(name)
            } catch (_: ScopeDisposedException) {
                if (fallbackToRoot) {
                    if (dispatcher != null) Scope.root(name, dispatcher = dispatcher) else Scope.root(name)
                } else {
                    return null
                }
            }
        } else if (fallbackToRoot) {
            if (dispatcher != null) Scope.root(name, dispatcher = dispatcher) else Scope.root(name)
        } else {
            return null
        }

        val keep = synchronized(lock) {
            if (activeScope == null && !created.isDisposed) {
                activeScope = created
                true
            } else {
                false
            }
        }
        if (!keep) {
            created.disposeAsync()
            return null
        }

        val selfRef = WeakReference(this)
        val createdRef = WeakReference(created)
        created.onAbort {
            val self = selfRef.get() ?: return@onAbort
            val target = createdRef.get() ?: return@onAbort
            self.dropReferenceIfMatching(target)
        }
        return created
    }

    /**
     * Disposes any prior child scope, forks a fresh child under [parent], and launches [operation]
     * inside it. When [operation] completes, the child scope is disposed and detached from [parent]
     * without affecting any newer replacement scope.
     */
    public fun replace(
        parent: Scope,
        name: String,
        dispatcher: CoroutineDispatcher? = null,
        operation: suspend (Scope) -> Unit,
    ): Scope? {
        val next = replaceScope(parent = parent, name = name, dispatcher = dispatcher, fallbackToRoot = false)
            ?: return null
        val selfRef = WeakReference(this)
        try {
            if (dispatcher != null) {
                next.launch(dispatcher) {
                    try {
                        operation(next)
                    } finally {
                        selfRef.get()?.finishIfMatching(next)
                    }
                }
            } else {
                next.launch {
                    try {
                        operation(next)
                    } finally {
                        selfRef.get()?.finishIfMatching(next)
                    }
                }
            }
        } catch (_: ScopeDisposedException) {
            finishIfMatching(next)
            return null
        }
        return next
    }

    /**
     * Synchronously marks [scope] finished if it is still the active scope in this slot
     * (flipping [isActive] to `false` immediately on the caller's thread/dispatcher before outer
     * coroutine teardown) without affecting any newer replacement scope.
     */
    public fun finish(scope: Scope) {
        finishIfMatching(scope)
    }

    /** Synchronously cancels and disposes the currently installed child scope (if any). */
    public fun clear() {
        val previous = synchronized(lock) {
            val old = activeScope
            activeScope = null
            old
        }
        previous?.disposeAsync()
    }

    private fun dropReferenceIfMatching(scope: Scope) {
        synchronized(lock) {
            if (activeScope === scope) {
                activeScope = null
            }
        }
    }

    private fun finishIfMatching(scope: Scope) {
        val shouldDispose = synchronized(lock) {
            if (activeScope === scope) {
                activeScope = null
                true
            } else {
                false
            }
        }
        if (shouldDispose) {
            scope.disposeAsync()
        }
    }
}

/**
 * Manages a keyed collection of child [Scope]s (such as per-device watchers, LAN peers, or terminal
 * streams) with atomic replacement, single-key disposal, set pruning, and automatic parent cascade cleanup.
 *
 * Lock-ordering discipline: [lock] is NEVER held while calling [Scope.fork], [Scope.launch],
 * [Scope.disposeAsync], or [Scope.onAbort], preventing AB-BA deadlocks with `Scope.lock`.
 */
public class ScopedKeyedRegistry<Key : Any> {
    private val lock = Any()
    private val scopes = HashMap<Key, Scope>()

    /** All keys currently holding a live (non-disposed) child scope. */
    public val activeKeys: Set<Key>
        get() {
            val snapshot = synchronized(lock) { scopes.entries.map { it.key to it.value } }
            return snapshot.mapNotNullTo(LinkedHashSet()) { (key, scope) ->
                if (scope.isDisposed) null else key
            }
        }

    /** Number of currently live registered scopes. */
    public val count: Int
        get() = activeKeys.size

    /** Returns the live scope registered for [key], if any. */
    public fun scope(key: Key): Scope? {
        val candidate = synchronized(lock) { scopes[key] }
        return candidate?.takeIf { !it.isDisposed }
    }

    /** Returns `true` when [key] has a live registered scope. */
    public operator fun contains(key: Key): Boolean = scope(key) != null

    /**
     * Returns the existing live scope for [key] (when it belongs to [parent]), or forks and registers
     * a new child scope under [parent]. Returns `null` if [parent] is already disposed.
     */
    public fun getOrCreate(
        key: Key,
        parent: Scope,
        name: String,
        dispatcher: CoroutineDispatcher? = null,
    ): Pair<Scope, Boolean>? {
        val existing = synchronized(lock) { scopes[key] }
        if (existing != null && !existing.isDisposed && existing.parent === parent) {
            return existing to false
        }

        if (parent.isDisposed) return null
        val created = try {
            if (dispatcher != null) parent.fork(name, dispatcher) else parent.fork(name)
        } catch (_: ScopeDisposedException) {
            return null
        }

        val (winner, displaced) = synchronized(lock) {
            val current = scopes[key]
            if (current != null && !current.isDisposed && current.parent === parent) {
                current to created
            } else if (parent.isDisposed || created.isDisposed) {
                null to created
            } else {
                val old = scopes.put(key, created)
                created to old
            }
        }

        displaced?.disposeAsync()
        if (winner == null) return null
        if (winner === created) {
            attachAutoDetach(key, created)
            return created to true
        }
        return winner to false
    }

    /** Atomically disposes any prior scope for [key] and installs a fresh child scope under [parent]. */
    public fun replace(
        key: Key,
        parent: Scope,
        name: String,
        dispatcher: CoroutineDispatcher? = null,
    ): Scope? {
        val previous = synchronized(lock) { scopes.remove(key) }
        previous?.disposeAsync()

        if (parent.isDisposed) return null
        val next = try {
            if (dispatcher != null) parent.fork(name, dispatcher) else parent.fork(name)
        } catch (_: ScopeDisposedException) {
            return null
        }

        val displaced = synchronized(lock) {
            if (parent.isDisposed || next.isDisposed) {
                next
            } else {
                scopes.put(key, next)
            }
        }

        if (displaced === next) {
            next.disposeAsync()
            return null
        }
        displaced?.disposeAsync()
        attachAutoDetach(key, next)
        return next
    }

    /**
     * Replaces any prior scope for [key] with a fresh child under [parent] and launches [operation]
     * inside it. Automatically removes & disposes the scope when [operation] completes naturally.
     */
    public fun launch(
        key: Key,
        parent: Scope,
        name: String,
        dispatcher: CoroutineDispatcher? = null,
        operation: suspend (Scope) -> Unit,
    ): Scope? {
        val next = replace(key = key, parent = parent, name = name, dispatcher = dispatcher) ?: return null
        val selfRef = WeakReference(this)
        try {
            if (dispatcher != null) {
                next.launch(dispatcher) {
                    try {
                        operation(next)
                    } finally {
                        selfRef.get()?.finishIfMatching(key, next)
                    }
                }
            } else {
                next.launch {
                    try {
                        operation(next)
                    } finally {
                        selfRef.get()?.finishIfMatching(key, next)
                    }
                }
            }
        } catch (_: ScopeDisposedException) {
            finishIfMatching(key, next)
            return null
        }
        return next
    }

    /**
     * Synchronously marks [scope] finished for [key] if it is still the registered scope
     * (removing it and calling [Scope.disposeAsync]) without affecting any newer replacement scope.
     */
    public fun finish(key: Key, scope: Scope) {
        finishIfMatching(key, scope)
    }

    /** Disposes and removes the scope registered for [key], if any. */
    public fun dispose(key: Key) {
        val previous = synchronized(lock) { scopes.remove(key) }
        previous?.disposeAsync()
    }

    /** Disposes and removes every registered scope whose key is NOT in [retainedKeys]. */
    public fun prune(retainedKeys: Set<Key>) {
        val removed = synchronized(lock) {
            val out = ArrayList<Scope>()
            val iterator = scopes.entries.iterator()
            while (iterator.hasNext()) {
                val entry = iterator.next()
                if (entry.key !in retainedKeys) {
                    out.add(entry.value)
                    iterator.remove()
                }
            }
            out
        }
        for (scope in removed) {
            scope.disposeAsync()
        }
    }

    /** Disposes and removes every registered scope in this registry. */
    public fun disposeAll() {
        val all = synchronized(lock) {
            val values = scopes.values.toList()
            scopes.clear()
            values
        }
        for (scope in all) {
            scope.disposeAsync()
        }
    }

    private fun attachAutoDetach(key: Key, scope: Scope) {
        val selfRef = WeakReference(this)
        val scopeRef = WeakReference(scope)
        scope.onAbort {
            val self = selfRef.get() ?: return@onAbort
            val target = scopeRef.get() ?: return@onAbort
            self.dropEntryIfMatching(key, target)
        }
    }

    private fun dropEntryIfMatching(key: Key, scope: Scope) {
        synchronized(lock) {
            if (scopes[key] === scope) {
                scopes.remove(key)
            }
        }
    }

    private fun finishIfMatching(key: Key, scope: Scope) {
        val shouldDispose = synchronized(lock) {
            if (scopes[key] === scope) {
                scopes.remove(key)
                true
            } else {
                false
            }
        }
        if (shouldDispose) {
            scope.disposeAsync()
        }
    }
}
