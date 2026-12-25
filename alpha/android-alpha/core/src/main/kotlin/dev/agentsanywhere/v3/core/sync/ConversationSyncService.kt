/*
 * Layer 4 pure Core `ConversationSyncService` implementing `ConversationSyncDomain` (zero Android
 * SDK dependencies, 0ms deterministic with `FakeClockService`).
 *
 * 1:1 mirror of iOS `AAClientCore/Sync/ConversationSyncService.swift`.
 *
 * Owns:
 * - Active conversation lifecycle scope (`accountScope -> conversation:$deviceId/$sessionId`) via
 *   `activeConversationSlot` (`ScopedTaskSlot`), automatically tearing down on switch or account rotation.
 * - `ActiveConversationHandle` exposing the 5 standard conversation child slots (`watchSlot`,
 *   `todoWatchSlot`, `syncClearSlot`, `commandsFetchSlot`, `draftSaveSlot`).
 * - `ConversationSyncStateMachine` transitions + `ClockService`-driven `scheduleSyncClear`.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.ConversationSyncDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import kotlinx.coroutines.CancellationException

public class ActiveConversationHandle(
    public val deviceId: String,
    public val sessionId: String,
    public val scope: Scope,
) {
    public val watchSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val todoWatchSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val syncClearSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val commandsFetchSlot: ScopedTaskSlot = ScopedTaskSlot()
    public val draftSaveSlot: ScopedTaskSlot = ScopedTaskSlot()

    public val isLive: Boolean
        get() = scope.isLive
}

/**
 * Cordis-Lite Layer 4 active conversation sync domain service.
 *
 * Lock-ordering discipline: internal `lock` guards ONLY `stateMachine` and `activeHandle` and is
 * NEVER held while calling `Scope` or `ScopedTaskSlot` operations.
 */
public class ConversationSyncService(
    public val appScope: Scope,
    private val accountSession: AccountSessionService,
    public val clock: ClockService,
) : ConversationSyncDomain {
    private val lock = Any()
    private val stateMachine = ConversationSyncStateMachine()
    private val activeConversationSlot = ScopedTaskSlot()
    private var activeHandle: ActiveConversationHandle? = null

    init {
        val detach = accountSession.onAccountScopeChanged {
            closeConversation()
        }
        appScope.onAbort {
            detach()
            closeConversation()
        }
    }

    public val currentConversation: ActiveConversationHandle?
        get() {
            val candidate = synchronized(lock) { activeHandle }
            return candidate?.takeIf { it.isLive }
        }

    public val currentPhase: ConversationSyncPhase
        get() = synchronized(lock) { stateMachine.phase }

    public val awaitingFreshSnapshot: Boolean
        get() = synchronized(lock) { stateMachine.awaitingFreshSnapshot }

    /**
     * Atomically disposes any previously open conversation scope, resets [ConversationSyncStateMachine]
     * to [ConversationSyncPhase.Live], and forks a fresh `conversation:$deviceId/$sessionId` scope
     * under the current `accountScope`.
     */
    public fun openConversation(deviceId: String, sessionId: String): ActiveConversationHandle? {
        val parentAccount = accountSession.currentAccountScope
        if (parentAccount == null || parentAccount.isDisposed) {
            closeConversation()
            return null
        }
        val nextScope = activeConversationSlot.replaceScope(
            parent = parentAccount,
            name = "conversation:$deviceId/$sessionId",
        ) ?: return null
        val handle = ActiveConversationHandle(
            deviceId = deviceId,
            sessionId = sessionId,
            scope = nextScope,
        )
        synchronized(lock) {
            activeHandle = handle
            stateMachine.resetToLive()
        }
        nextScope.onAbort {
            synchronized(lock) {
                if (activeHandle === handle) {
                    activeHandle = null
                }
            }
        }
        return handle
    }

    /** Atomically closes the active conversation scope and resets the sync state machine to live. */
    public fun closeConversation() {
        synchronized(lock) {
            activeHandle = null
            stateMachine.resetToLive()
        }
        activeConversationSlot.clear()
    }

    /**
     * Schedules a [ClockService]-backed delayed banner-clear callback on the active conversation's
     * `syncClearSlot`. Cancelled automatically if reconnect/sync restarts, conversation switches,
     * or `accountScope` rotates.
     */
    public fun scheduleSyncClear(
        delayMs: Long = DEFAULT_SYNC_CLEAR_DELAY_MS,
        onCleared: suspend () -> Unit,
    ): Scope? {
        val handle = currentConversation ?: return null
        return handle.syncClearSlot.replace(
            parent = handle.scope,
            name = "sync-clear:${handle.deviceId}/${handle.sessionId}",
        ) { clearScope ->
            try {
                clock.sleep(delayMs, scope = clearScope)
            } catch (_: CancellationException) {
                return@replace
            }
            if (!clearScope.isDisposed) {
                onCleared()
            }
        }
    }

    public fun beginForegroundResume(
        hasExistingSnapshot: Boolean,
        streamAlive: Boolean,
    ): ConversationSyncPhase {
        currentConversation?.syncClearSlot?.clear()
        return synchronized(lock) {
            stateMachine.beginForegroundResume(hasExistingSnapshot, streamAlive)
            stateMachine.phase
        }
    }

    public fun beginManualReconnect(hasExistingSnapshot: Boolean): ConversationSyncPhase {
        currentConversation?.syncClearSlot?.clear()
        return synchronized(lock) {
            stateMachine.beginManualReconnect(hasExistingSnapshot)
            stateMachine.phase
        }
    }

    public fun handleStreamOpened(hasExistingSnapshot: Boolean): ConversationSyncPhase =
        synchronized(lock) {
            stateMachine.handleStreamOpened(hasExistingSnapshot)
            stateMachine.phase
        }

    public fun handleSnapshotReceived(loadState: String?): Boolean =
        synchronized(lock) { stateMachine.handleSnapshotReceived(loadState) }

    public fun handleLoadStateEvent(loadState: String): Boolean =
        synchronized(lock) { stateMachine.handleLoadStateEvent(loadState) }

    public fun handleTransportDropped(deviceOnline: Boolean): ConversationSyncPhase {
        currentConversation?.syncClearSlot?.clear()
        return synchronized(lock) {
            stateMachine.handleTransportDropped(deviceOnline)
            stateMachine.phase
        }
    }

    public fun resetToLive(): ConversationSyncPhase {
        currentConversation?.syncClearSlot?.clear()
        return synchronized(lock) {
            stateMachine.resetToLive()
            stateMachine.phase
        }
    }

    public companion object {
        public const val DEFAULT_SYNC_CLEAR_DELAY_MS: Long = 50L

        public fun fromScope(appScope: Scope): ConversationSyncService = ConversationSyncService(
            appScope = appScope,
            accountSession = appScope.require(DomainKeys.accountSession),
            clock = appScope.require(PeripheralKeys.clock),
        )
    }
}
