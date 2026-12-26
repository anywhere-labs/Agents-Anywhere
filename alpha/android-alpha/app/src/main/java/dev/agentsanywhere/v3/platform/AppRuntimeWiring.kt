package dev.agentsanywhere.v3.platform

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.AppRuntimeService
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.NetworkRecoveryPolicy
import dev.agentsanywhere.v3.core.services.bindAppRuntimeTransitions
import dev.agentsanywhere.v3.core.sync.refreshAllDeviceProjects
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

/**
 * Production Android shell bridge wiring Layer 2 [AppRuntimeService] lifecycle and connectivity
 * signals onto the application root (`AppState`) with zero direct OS `ConnectivityManager` or
 * `ProcessLifecycleOwner` coupling in `App.kt` / `AppState.kt`.
 */
internal class AppRuntimeLifecycleHost(
    val onForeground: (returnedFromBackground: Boolean) -> Unit,
    val onBackground: () -> Unit,
    val onNetworkAvailable: () -> Unit,
)

internal object AppRuntimeWiring {
    fun attach(
        appScope: Scope,
        runtime: AppRuntimeService,
        clock: ClockService,
        dispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
        host: AppRuntimeLifecycleHost,
    ): Disposable {
        (runtime as? AndroidAppRuntimeService)?.attach(appScope)
        return bindAppRuntimeTransitions(
            scope = appScope,
            runtime = runtime,
            clock = clock,
            recoveryPolicy = NetworkRecoveryPolicy.AFTER_OFFLINE_ONLY,
            networkDebounceMs = 0L,
            dispatcher = dispatcher,
            onForeground = { returnedFromBackground -> host.onForeground(returnedFromBackground) },
            onBackground = { host.onBackground() },
            onNetworkRecovered = { host.onNetworkAvailable() },
        )
    }
}

/**
 * Coordinates Android foreground resume, background suspension, and connectivity recovery on
 * behalf of [AppState], consuming [AppRuntimeService] and [ClockService].
 */
internal class AppRuntimeController(
    private val state: AppState,
) {
    private var backgroundedAtMs: Long? = null
    @Volatile private var hasEnteredBackground: Boolean = false

    fun onForeground() {
        state.isAppForegrounded = true
        state.settings.publishPushRuntimeSnapshot()
        state.keepAliveCoordinator.onForegroundReset()
        if (state.debugDemoActive) return
        state.telemetry.onForeground()
        state.appUpdateCoordinator.resumePendingApkInstallIfPermitted(state.webPool.currentActivityOrApp)
        if (hasEnteredBackground) {
            state.appUpdateCoordinator.maybeRunPeriodicUpdateCheckOnForeground()
        }
        if (!state.canEnterWorkspace) return
        // Match iOS `handleForegroundWake`: only recover connections when returning from background,
        // never cancel the initial cold-start handshake that `onAuthStateChanged` just launched.
        if (!hasEnteredBackground) {
            state.keepAliveCoordinator.evaluateBackgroundKeepAlive()
            return
        }
        hasEnteredBackground = false
        val awayDurationMs = backgroundedAtMs?.let { (state.peripheralServices.clock.nowMs() - it).coerceAtLeast(0L) } ?: 0L
        backgroundedAtMs = null
        // Surface Reconnecting / Syncing feedback IMMEDIATELY before the 4s tunnel health check starts.
        state.conversationRuntime.prepareForForegroundResume(awayDurationMs)
        state.keepAliveCoordinator.evaluateBackgroundKeepAlive()
        if (state.isSignedInCloud) {
            state.syncAccountProfile(force = false)
            state.syncPushPreferencesFromServer(force = false)
        }
        state.launchInAccountScope {
            recoverConnections(forceWatcherRestart = true, awayDurationMs = awayDurationMs)
        }
    }

    fun onNetworkAvailable() {
        if (!state.isAppForegrounded || state.debugDemoActive || !state.canEnterWorkspace) return
        state.launchInAccountScope {
            recoverConnections(forceWatcherRestart = true, awayDurationMs = 0L)
        }
    }

    fun onBackground() {
        state.isAppForegrounded = false
        state.settings.publishPushRuntimeSnapshot()
        hasEnteredBackground = true
        backgroundedAtMs = state.peripheralServices.clock.nowMs()
        if (state.debugDemoActive) return
        state.telemetry.onBackground()
        // Always stop low-priority device settings/projects watchers in background.
        state.kernel.workspaceSyncEngine.stopDeviceSettingsWatchersOnly()

        // If on-demand Foreground Service is active (running Agent, pending approval, or open remote terminal),
        // keep active conversation watch, terminal duplex stream, and session status streams alive so the
        // Live Update stays real-time and automatically steps down 60s after work finishes.
        if (state.keepAliveCoordinator.shouldKeepSocketsAliveInBackground()) {
            state.keepAliveCoordinator.cancelBackgroundIdleClose()
            return
        }

        // Otherwise stop sidebar session watchers immediately and release idle sockets after the 30s grace window
        // (keeps brief photo-picker / Custom Tabs / notification shade hops instantaneous).
        state.kernel.workspaceSyncEngine.stopAllWatchLoopsForBackground()
        state.keepAliveCoordinator.scheduleBackgroundIdleClose()
    }

    private suspend fun recoverConnections(forceWatcherRestart: Boolean, awayDurationMs: Long) {
        val (alive, pruned) = coroutineScope {
            val controlTask = async { if (state.isSignedInCloud) state.control.checkConnection(4_000L) else true }
            val tunnelsTask = async { state.tunnelPool.checkAllConnections(4_000L) }
            controlTask.await() to tunnelsTask.await()
        }
        if (state.isSignedInCloud && (!alive || !state.kernel.workspaceSyncEngine.isControlWatchActive || state.devicesError != null)) {
            state.kernel.workspaceSyncEngine.startControlPlaneSync()
        } else {
            if (state.isSignedInCloud && pruned.isNotEmpty()) {
                state.scope.launch { state.refreshAllSessions() }
            }
            state.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = forceWatcherRestart || pruned.isNotEmpty())
            state.kernel.workspaceSyncEngine.refreshAllDeviceProjects()
        }
        // Re-probe any offline/pruned direct LAN peers and refresh jump host peer lists.
        for (peer in state.lanDirectPeers) {
            val runtime = state.lanRuntimeById[peer.peerDeviceId]
            if (peer.peerDeviceId in pruned || runtime == null || runtime.status != LanPeerConnectionStatus.ONLINE) {
                state.connectLanDirectPeer(peer.peerDeviceId, forceRefresh = peer.peerDeviceId in pruned)
            } else {
                state.scope.launch { state.refreshLanJumpPeers(peer.peerDeviceId) }
            }
        }
        val current = state.destination
        if (current is PrimaryDestination.Conversation) {
            state.conversationRuntime.handleConnectivityRecovery(
                deviceId = current.deviceId,
                sessionId = current.sessionId,
                deviceTunnelPruned = current.deviceId in pruned,
                awayDurationMs = awayDurationMs,
            )
        }
        state.connectivityEpoch += 1
        state.keepAliveCoordinator.evaluateBackgroundKeepAlive()
    }
}
