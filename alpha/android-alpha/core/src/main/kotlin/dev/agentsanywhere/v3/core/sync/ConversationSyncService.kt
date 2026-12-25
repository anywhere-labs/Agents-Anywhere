/*
 * Layer 4 pure Core `ConversationSyncService` implementing `ConversationSyncDomain` (zero Android
 * SDK dependencies, 0ms deterministic with `FakeClockService`).
 *
 * 1:1 mirror of iOS `AAClientCore/Sync/ConversationSyncService.swift`.
 *
 * Owns:
 * - Multi-window / primary conversation lifecycle scopes (`accountScope -> conversation:...`) via
 *   `ScopedKeyedRegistry<String>` keyed by `windowId` (default `"primary"`), so switching sessions
 *   in one window atomically tears down only that window while multi-window / auxiliary sheets stay
 *   isolated, and rotating/disposing `accountScope` cascades teardown across ALL open windows.
 * - Per-conversation `ActiveConversationHandle` encapsulating its own `ConversationSyncStateMachine`,
 *   `ClockService`-driven `scheduleSyncClear`, `WatchBackoffController` factory, and 5 child slots
 *   (`watchSlot`, `todoWatchSlot`, `syncClearSlot`, `commandsFetchSlot`, `draftSaveSlot`).
 * - Strict parent-scope enforcement: NEVER mints an orphan `Scope.root` when `accountScope` is
 *   disposed, and ignores late callbacks on already-disposed handles deterministically.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopedKeyedRegistry
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.ConversationSyncDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import kotlinx.coroutines.CancellationException
import kotlin.random.Random

/**
 * Per-conversation authoritative lifecycle handle owned by [ConversationSyncService].
 *
 * Lock-ordering discipline: internal [lock] guards ONLY [stateMachine] and is NEVER held while
 * calling [Scope], [ScopedTaskSlot], or [ClockService] operations.
 */
public class ActiveConversationHandle(
    public val deviceId: String,
    public val sessionId: String,
    public val scope: Scope,
    public val clock: ClockService,
    public val windowId: String = ConversationSyncService.DEFAULT_WINDOW_ID,
) {
    private val lock = Any()
    private val stateMachine = ConversationSyncStateMachine()

    public val watchSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val todoWatchSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val syncClearSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val commandsFetchSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val draftSaveSlot: ScopedTaskSlot = ScopedTaskSlot()

    init {
        scope.onAbort {
            synchronized(lock) {
                stateMachine.resetToLive()
            }
        }
    }

    public val isLive: Boolean
        get() = scope.isLive

    public val currentPhase: ConversationSyncPhase
        get() = if (scope.isDisposed) {
            ConversationSyncPhase.Live
        } else {
            synchronized(lock) { stateMachine.phase }
        }

    public val awaitingFreshSnapshot: Boolean
        get() = if (scope.isDisposed) {
            false
        } else {
            synchronized(lock) { stateMachine.awaitingFreshSnapshot }
        }

    /** Creates a `ClockService`-driven watch retry backoff controller for this conversation. */
    public fun makeWatchBackoff(
        policy: WatchRetryPolicy = WatchRetryPolicy.Default,
        jitterProvider: (Long) -> Long = { maxMs ->
            if (maxMs <= 0L) 0L else Random.nextLong(0L, maxMs + 1L)
        },
    ): WatchBackoffController = WatchBackoffController(
        clock = clock,
        policy = policy,
        jitterProvider = jitterProvider,
    )

    public fun beginForegroundResume(
        hasExistingSnapshot: Boolean,
        streamAlive: Boolean,
    ): ConversationSyncPhase {
        if (scope.isDisposed) return ConversationSyncPhase.Live
        syncClearSlot.clear()
        return synchronized(lock) {
            if (scope.isDisposed) return@synchronized ConversationSyncPhase.Live
            stateMachine.beginForegroundResume(hasExistingSnapshot, streamAlive)
            stateMachine.phase
        }
    }

    public fun beginManualReconnect(hasExistingSnapshot: Boolean): ConversationSyncPhase {
        if (scope.isDisposed) return ConversationSyncPhase.Live
        syncClearSlot.clear()
        return synchronized(lock) {
            if (scope.isDisposed) return@synchronized ConversationSyncPhase.Live
            stateMachine.beginManualReconnect(hasExistingSnapshot)
            stateMachine.phase
        }
    }

    public fun handleStreamOpened(hasExistingSnapshot: Boolean): ConversationSyncPhase {
        if (scope.isDisposed) return ConversationSyncPhase.Live
        syncClearSlot.clear()
        return synchronized(lock) {
            if (scope.isDisposed) return@synchronized ConversationSyncPhase.Live
            stateMachine.handleStreamOpened(hasExistingSnapshot)
            stateMachine.phase
        }
    }

    public fun handleSnapshotReceived(loadState: String?): Boolean {
        if (scope.isDisposed) return false
        return synchronized(lock) {
            if (scope.isDisposed) return@synchronized false
            stateMachine.handleSnapshotReceived(loadState)
        }
    }

    public fun handleLoadStateEvent(loadState: String): Boolean {
        if (scope.isDisposed) return false
        return synchronized(lock) {
            if (scope.isDisposed) return@synchronized false
            stateMachine.handleLoadStateEvent(loadState)
        }
    }

    public fun handleTransportDropped(deviceOnline: Boolean): ConversationSyncPhase {
        if (scope.isDisposed) return ConversationSyncPhase.Live
        syncClearSlot.clear()
        return synchronized(lock) {
            if (scope.isDisposed) return@synchronized ConversationSyncPhase.Live
            stateMachine.handleTransportDropped(deviceOnline)
            stateMachine.phase
        }
    }

    public fun resetToLive(): ConversationSyncPhase {
        syncClearSlot.clear()
        return synchronized(lock) {
            stateMachine.resetToLive()
            stateMachine.phase
        }
    }

    /**
     * Schedules a [ClockService]-backed delayed banner-clear callback on [syncClearSlot].
     * Returns `null` when this handle is already disposed; cancelled automatically if reconnect,
     * transport drop, conversation switch, or account rotation occurs before [delayMs] elapses.
     */
    public fun scheduleSyncClear(
        delayMs: Long = ConversationSyncService.DEFAULT_SYNC_CLEAR_DELAY_MS,
        onCleared: suspend () -> Unit,
    ): Scope? {
        if (scope.isDisposed) return null
        return syncClearSlot.replace(
            parent = scope,
            name = "sync-clear:$deviceId/$sessionId",
        ) { clearScope ->
            try {
                clock.sleep(delayMs, scope = clearScope)
            } catch (_: CancellationException) {
                return@replace
            }
            if (!clearScope.isDisposed && !scope.isDisposed) {
                onCleared()
            }
        }
    }

    /** Disposes this conversation handle's scope and resets its sync state machine. */
    public fun close() {
        syncClearSlot.clear()
        synchronized(lock) {
            stateMachine.resetToLive()
        }
        scope.disposeAsync()
    }
}

/**
 * Cordis-Lite Layer 4 active conversation sync domain service.
 *
 * Lock-ordering discipline: internal [lock] guards ONLY [handles] and is NEVER held while calling
 * [Scope] or [ScopedKeyedRegistry] operations.
 */
public class ConversationSyncService(
    public val appScope: Scope,
    private val accountSession: AccountSessionService,
    public val clock: ClockService,
) : ConversationSyncDomain {
    private val lock = Any()
    private val conversationScopes = ScopedKeyedRegistry<String>()
    private val handles = LinkedHashMap<String, ActiveConversationHandle>()

    init {
        val detach = accountSession.onAccountScopeChanged {
            closeAllConversations()
        }
        appScope.onAbort {
            detach()
            closeAllConversations()
        }
    }

    /** Primary-window active conversation handle (`windowId == DEFAULT_WINDOW_ID`). */
    public val currentConversation: ActiveConversationHandle?
        get() = conversation(DEFAULT_WINDOW_ID)

    /** Returns the live [ActiveConversationHandle] registered for [windowId], if any. */
    public fun conversation(windowId: String = DEFAULT_WINDOW_ID): ActiveConversationHandle? {
        val candidate = synchronized(lock) { handles[windowId] }
        return candidate?.takeIf { it.isLive }
    }

    /** All window IDs currently hosting a live conversation handle. */
    public val activeWindowIds: Set<String>
        get() {
            val snapshot = synchronized(lock) { handles.entries.map { it.key to it.value } }
            return snapshot.mapNotNullTo(LinkedHashSet()) { (win, handle) ->
                if (handle.isLive) win else null
            }
        }

    /** Number of currently live conversation handles across all windows. */
    public val activeConversationCount: Int
        get() = activeWindowIds.size

    public val currentPhase: ConversationSyncPhase
        get() = currentConversation?.currentPhase ?: ConversationSyncPhase.Live

    public val awaitingFreshSnapshot: Boolean
        get() = currentConversation?.awaitingFreshSnapshot ?: false

    /**
     * Atomically disposes any previously open conversation scope in [windowId] (without disturbing
     * other windows) and forks a fresh conversation scope under the current live `accountScope`.
     *
     * Returns `null` if `appScope` or `accountScope` is missing/disposed — NEVER falls back to an
     * orphan `Scope.root`.
     */
    public fun openConversation(
        deviceId: String,
        sessionId: String,
        windowId: String = DEFAULT_WINDOW_ID,
    ): ActiveConversationHandle? {
        val parentAccount = accountSession.currentAccountScope
        if (appScope.isDisposed || parentAccount == null || parentAccount.isDisposed) {
            closeConversation(windowId)
            return null
        }
        val scopeName = if (windowId == DEFAULT_WINDOW_ID) {
            "conversation:$deviceId/$sessionId"
        } else {
            "conversation:$windowId:$deviceId/$sessionId"
        }
        val nextScope = conversationScopes.replace(
            key = windowId,
            parent = parentAccount,
            name = scopeName,
        ) ?: return null

        val handle = ActiveConversationHandle(
            deviceId = deviceId,
            sessionId = sessionId,
            scope = nextScope,
            clock = clock,
            windowId = windowId,
        )
        val displaced = synchronized(lock) {
            if (nextScope.isDisposed) {
                handle
            } else {
                handles.put(windowId, handle)
            }
        }
        if (displaced === handle) {
            handle.close()
            return null
        }
        displaced?.close()

        nextScope.onAbort {
            synchronized(lock) {
                if (handles[windowId] === handle) {
                    handles.remove(windowId)
                }
            }
        }
        return handle
    }

    /**
     * Closes the conversation registered in [windowId]. When [ifMatching] is non-null, closes ONLY
     * if [ifMatching] is still the active handle for [windowId] (preventing a stale controller's
     * teardown from closing a newer conversation that already replaced [windowId]).
     */
    public fun closeConversation(
        windowId: String = DEFAULT_WINDOW_ID,
        ifMatching: ActiveConversationHandle? = null,
    ) {
        val removed = synchronized(lock) {
            val current = handles[windowId]
            if (ifMatching != null && current !== ifMatching) {
                null
            } else {
                handles.remove(windowId)
            }
        }
        if (ifMatching == null) {
            conversationScopes.dispose(windowId)
            removed?.close()
        } else if (removed != null) {
            conversationScopes.finish(windowId, removed.scope)
            removed.close()
        } else {
            // Even if already replaced in the map, guarantee the caller's stale handle is disposed.
            ifMatching.close()
        }
    }

    /** Atomically closes ALL active conversation handles across every window. */
    public fun closeAllConversations() {
        val all = synchronized(lock) {
            val copy = handles.values.toList()
            handles.clear()
            copy
        }
        conversationScopes.disposeAll()
        for (handle in all) {
            handle.close()
        }
    }

    // ── Primary-window convenience forwarding (delegates directly to `currentConversation`) ──

    public fun scheduleSyncClear(
        delayMs: Long = DEFAULT_SYNC_CLEAR_DELAY_MS,
        onCleared: suspend () -> Unit,
    ): Scope? = currentConversation?.scheduleSyncClear(delayMs = delayMs, onCleared = onCleared)

    public fun beginForegroundResume(
        hasExistingSnapshot: Boolean,
        streamAlive: Boolean,
    ): ConversationSyncPhase =
        currentConversation?.beginForegroundResume(hasExistingSnapshot, streamAlive)
            ?: ConversationSyncPhase.Live

    public fun beginManualReconnect(hasExistingSnapshot: Boolean): ConversationSyncPhase =
        currentConversation?.beginManualReconnect(hasExistingSnapshot)
            ?: ConversationSyncPhase.Live

    public fun handleStreamOpened(hasExistingSnapshot: Boolean): ConversationSyncPhase =
        currentConversation?.handleStreamOpened(hasExistingSnapshot)
            ?: ConversationSyncPhase.Live

    public fun handleSnapshotReceived(loadState: String?): Boolean =
        currentConversation?.handleSnapshotReceived(loadState) ?: false

    public fun handleLoadStateEvent(loadState: String): Boolean =
        currentConversation?.handleLoadStateEvent(loadState) ?: false

    public fun handleTransportDropped(deviceOnline: Boolean): ConversationSyncPhase =
        currentConversation?.handleTransportDropped(deviceOnline)
            ?: ConversationSyncPhase.Live

    public fun resetToLive(): ConversationSyncPhase =
        currentConversation?.resetToLive() ?: ConversationSyncPhase.Live

    public companion object {
        public const val DEFAULT_WINDOW_ID: String = "primary"
        public const val DEFAULT_SYNC_CLEAR_DELAY_MS: Long = 50L

        public fun fromScope(appScope: Scope): ConversationSyncService = ConversationSyncService(
            appScope = appScope,
            accountSession = appScope.require(DomainKeys.accountSession),
            clock = appScope.require(PeripheralKeys.clock),
        )
    }
}
