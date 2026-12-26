package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.AppShellAssembly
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
    private val assembly: AppShellAssembly,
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
        assembly.settings.keepAliveTimedOut = false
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
            assembly.liveUpdates.currentForegroundNotification(
                hasActiveTerminal = assembly.conversation.mainHasActiveTerminals || assembly.conversation.sheetHasActiveTerminals,
            )
        }
        LiveKeepAliveService.onRunningChanged = { running ->
            assembly.kernel.appScope.coroutineScope.launch { assembly.settings.keepAliveServiceActive = running }
        }
        LiveKeepAliveService.onSystemTimeout = {
            assembly.kernel.appScope.coroutineScope.launch { handleKeepAliveSystemTimeout() }
        }
    }

    fun currentKeepAliveSnapshot(): KeepAliveSnapshot {
        val conv = assembly.conversation
        val ws = assembly.workspace
        val st = assembly.settings
        val activeRunning = conv.activeSession?.status == "running"
        val activeWaiting = conv.activeInteractions.any { it.blocking || it.role.equals("question", ignoreCase = true) } ||
            conv.activeSession?.status == "waiting_interaction"
        val mergedRunning = ws.visibleMergedSessions.any {
            it.state == "running" && !st.isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        val mergedWaiting = ws.visibleMergedSessions.any {
            (it.state == "waiting" || it.state == "waiting_interaction" ||
                it.pendingInteractions.any { p -> p.blocking || p.role.equals("question", ignoreCase = true) }) &&
                !st.isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        return KeepAliveSnapshot(
            userEnabled = st.backgroundKeepAliveEnabled,
            signedIn = !ws.debugDemoActive && ws.canEnterWorkspace,
            hasRunningSession = activeRunning || mergedRunning,
            hasWaitingInteraction = activeWaiting || mergedWaiting,
            hasActiveTerminal = conv.mainHasActiveTerminals || conv.sheetHasActiveTerminals,
            isForegrounded = conv.isAppForegrounded,
            serviceCurrentlyRunning = LiveKeepAliveService.isActive,
            timedOutBySystem = st.keepAliveTimedOut,
        )
    }

    fun updateBackgroundKeepAliveEnabled(enabled: Boolean) {
        assembly.settings.backgroundKeepAliveEnabled = enabled
        assembly.kernel.localConfig.set(AndroidConfigKeys.backgroundKeepAliveEnabled, enabled)
        if (enabled && assembly.conversation.isAppForegrounded) {
            assembly.settings.keepAliveTimedOut = false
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
                    LiveKeepAliveService.start(assembly.app)
                }
            }
            KeepAliveDecision.HOLD_GRACE_THEN_STOP -> {
                if (keepAliveGraceStopJob?.isActive != true) {
                    val boundAccount = assembly.kernel.accountScope
                    keepAliveGraceStopJob = launchOn(boundAccount) {
                        delay(BackgroundKeepAlivePolicy.IDLE_STOP_GRACE_MS)
                        if (boundAccount.isDisposed) return@launchOn
                        val recheck = currentKeepAliveSnapshot()
                        if (BackgroundKeepAlivePolicy.evaluate(recheck) != KeepAliveDecision.START_OR_KEEP_FOREGROUND) {
                            LiveKeepAliveService.stop(assembly.app)
                            if (assembly.settings.liveUpdatesEnabled) {
                                assembly.conversation.syncLiveUpdateFromMerged()
                            } else {
                                assembly.kernel.peripherals.notification.dismissLiveActivity()
                            }
                            if (!assembly.conversation.isAppForegrounded && !assembly.workspace.debugDemoActive) {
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
                    LiveKeepAliveService.stop(assembly.app)
                    if (assembly.settings.liveUpdatesEnabled && assembly.conversation.isAppForegrounded) {
                        assembly.conversation.syncLiveUpdateFromMerged()
                    } else {
                        assembly.kernel.appScope.coroutineScope.launch {
                            assembly.kernel.peripherals.notification.dismissLiveActivity()
                        }
                    }
                }
                if (!assembly.conversation.isAppForegrounded && !assembly.workspace.debugDemoActive && backgroundIdleCloseJob?.isActive != true) {
                    scheduleBackgroundIdleClose()
                }
            }
        }
    }

    fun scheduleBackgroundIdleClose() {
        backgroundIdleCloseJob?.cancel()
        val boundAccount = assembly.kernel.accountScope
        backgroundIdleCloseJob = launchOn(boundAccount) {
            delay(BACKGROUND_IDLE_CLOSE_DELAY_MS)
            if (boundAccount.isDisposed || assembly.conversation.isAppForegrounded || assembly.workspace.debugDemoActive) return@launchOn
            if (shouldKeepSocketsAliveInBackground()) return@launchOn
            closeBackgroundSocketsNow()
        }
    }

    private fun handleKeepAliveSystemTimeout() {
        assembly.settings.keepAliveTimedOut = true
        keepAliveGraceStopJob?.cancel()
        keepAliveGraceStopJob = null
        assembly.settings.keepAliveServiceActive = false
        assembly.kernel.appScope.coroutineScope.launch {
            assembly.kernel.peripherals.notification.dismissLiveActivity()
        }
        if (!assembly.conversation.isAppForegrounded && !assembly.workspace.debugDemoActive) {
            assembly.kernel.appScope.coroutineScope.launch { closeBackgroundSocketsNow() }
        }
    }

    private suspend fun closeBackgroundSocketsNow() {
        onStopAllWatchersAndStreams()
        val targetPool = assembly.kernel.tunnels
        withContext(ioDispatcher) {
            assembly.kernel.control.close()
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
