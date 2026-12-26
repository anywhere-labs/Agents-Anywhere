package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.sync.BackgroundKeepAlivePolicy
import dev.agentsanywhere.v3.core.sync.KeepAliveDecision
import dev.agentsanywhere.v3.core.sync.KeepAliveSnapshot
import dev.agentsanywhere.v3.settings.AndroidConfigKeys
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Coordinates Play-safe on-demand Foreground Service keep-alive (`dataSync` + `onTimeout`),
 * idle grace-window teardown, and background socket closure on `ioDispatcher`.
 */
internal class BackgroundKeepAliveCoordinator(
    private val state: AppState,
    private val ioDispatcher: CoroutineDispatcher,
    private val onStopAllWatchersAndStreams: () -> Unit,
) {
    private var backgroundIdleCloseJob: Job? = null
    private var keepAliveGraceStopJob: Job? = null

    fun onAccountScopeReset() {
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = null
        keepAliveGraceStopJob?.cancel()
        keepAliveGraceStopJob = null
    }

    fun onForegroundReset() {
        state.keepAliveTimedOut = false
        cancelBackgroundIdleClose()
    }

    fun cancelBackgroundIdleClose() {
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = null
    }

    fun shouldKeepSocketsAliveInBackground(): Boolean =
        BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(currentKeepAliveSnapshot())

    fun wireKeepAliveServiceCallbacks() {
        LiveKeepAliveService.notificationProvider = {
            state.liveUpdates.currentForegroundNotification(
                hasActiveTerminal = state.mainHasActiveTerminals || state.sheetHasActiveTerminals,
            )
        }
        LiveKeepAliveService.onRunningChanged = { running ->
            state.scope.launch { state.keepAliveServiceActive = running }
        }
        LiveKeepAliveService.onSystemTimeout = {
            state.scope.launch { handleKeepAliveSystemTimeout() }
        }
    }

    fun currentKeepAliveSnapshot(): KeepAliveSnapshot {
        val activeRunning = state.activeSession?.status == "running"
        val activeWaiting = state.activeInteractions.any { it.blocking || it.role.equals("question", ignoreCase = true) } ||
            state.activeSession?.status == "waiting_interaction"
        val mergedRunning = state.visibleMergedSessions.any {
            it.state == "running" && !state.isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        val mergedWaiting = state.visibleMergedSessions.any {
            (it.state == "waiting" || it.state == "waiting_interaction" ||
                it.pendingInteractions.any { p -> p.blocking || p.role.equals("question", ignoreCase = true) }) &&
                !state.isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        return KeepAliveSnapshot(
            userEnabled = state.backgroundKeepAliveEnabled,
            signedIn = !state.debugDemoActive && state.canEnterWorkspace,
            hasRunningSession = activeRunning || mergedRunning,
            hasWaitingInteraction = activeWaiting || mergedWaiting,
            hasActiveTerminal = state.mainHasActiveTerminals || state.sheetHasActiveTerminals,
            isForegrounded = state.isAppForegrounded,
            serviceCurrentlyRunning = LiveKeepAliveService.isActive,
            timedOutBySystem = state.keepAliveTimedOut,
        )
    }

    fun updateBackgroundKeepAliveEnabled(enabled: Boolean) {
        state.backgroundKeepAliveEnabled = enabled
        state.localConfigService.set(AndroidConfigKeys.backgroundKeepAliveEnabled, enabled)
        if (enabled && state.isAppForegrounded) {
            state.keepAliveTimedOut = false
        }
        evaluateBackgroundKeepAlive()
    }

    fun evaluateBackgroundKeepAlive() {
        val snapshot = currentKeepAliveSnapshot()
        when (BackgroundKeepAlivePolicy.evaluate(snapshot)) {
            KeepAliveDecision.START_OR_KEEP_FOREGROUND -> {
                keepAliveGraceStopJob?.cancel()
                keepAliveGraceStopJob = null
                cancelBackgroundIdleClose()
                if (!LiveKeepAliveService.isActive) {
                    LiveKeepAliveService.start(state.app)
                }
            }
            KeepAliveDecision.HOLD_GRACE_THEN_STOP -> {
                if (keepAliveGraceStopJob?.isActive != true) {
                    val boundAccount = state.accountScope
                    keepAliveGraceStopJob = launchOn(boundAccount) {
                        delay(BackgroundKeepAlivePolicy.IDLE_STOP_GRACE_MS)
                        if (boundAccount.isDisposed) return@launchOn
                        val recheck = currentKeepAliveSnapshot()
                        if (BackgroundKeepAlivePolicy.evaluate(recheck) != KeepAliveDecision.START_OR_KEEP_FOREGROUND) {
                            LiveKeepAliveService.stop(state.app)
                            if (state.liveUpdatesEnabled) {
                                state.syncLiveUpdateFromMerged()
                            } else {
                                state.notificationService.dismissLiveActivity()
                            }
                            if (!state.isAppForegrounded && !state.debugDemoActive) {
                                closeBackgroundSocketsNow()
                            }
                        }
                    }
                }
            }
            KeepAliveDecision.STOP_IMMEDIATELY -> {
                keepAliveGraceStopJob?.cancel()
                keepAliveGraceStopJob = null
                if (LiveKeepAliveService.isActive) {
                    LiveKeepAliveService.stop(state.app)
                    if (state.liveUpdatesEnabled && state.isAppForegrounded) {
                        state.syncLiveUpdateFromMerged()
                    } else {
                        state.scope.launch { state.notificationService.dismissLiveActivity() }
                    }
                }
                if (!state.isAppForegrounded && !state.debugDemoActive && backgroundIdleCloseJob?.isActive != true) {
                    scheduleBackgroundIdleClose()
                }
            }
        }
    }

    fun scheduleBackgroundIdleClose() {
        backgroundIdleCloseJob?.cancel()
        val boundAccount = state.accountScope
        backgroundIdleCloseJob = launchOn(boundAccount) {
            delay(BACKGROUND_IDLE_CLOSE_DELAY_MS)
            if (boundAccount.isDisposed || state.isAppForegrounded || state.debugDemoActive) return@launchOn
            if (shouldKeepSocketsAliveInBackground()) return@launchOn
            closeBackgroundSocketsNow()
        }
    }

    private fun handleKeepAliveSystemTimeout() {
        state.keepAliveTimedOut = true
        keepAliveGraceStopJob?.cancel()
        keepAliveGraceStopJob = null
        state.keepAliveServiceActive = false
        state.scope.launch { state.notificationService.dismissLiveActivity() }
        if (!state.isAppForegrounded && !state.debugDemoActive) {
            state.scope.launch { closeBackgroundSocketsNow() }
        }
    }

    private suspend fun closeBackgroundSocketsNow() {
        onStopAllWatchersAndStreams()
        val targetPool = state.tunnelPool
        withContext(ioDispatcher) {
            state.control.close()
            targetPool.closeAll()
        }
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit): Job? {
        if (scope.isDisposed) return null
        return try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    companion object {
        private const val BACKGROUND_IDLE_CLOSE_DELAY_MS = 30_000L
    }
}
