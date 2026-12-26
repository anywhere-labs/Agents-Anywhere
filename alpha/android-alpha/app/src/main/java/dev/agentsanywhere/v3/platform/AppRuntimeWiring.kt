package dev.agentsanywhere.v3.platform

import dev.agentsanywhere.v3.AppShellAssembly
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.services.AppRuntimeService
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.NetworkRecoveryPolicy
import dev.agentsanywhere.v3.core.services.bindAppRuntimeTransitions
import dev.agentsanywhere.v3.core.sync.refreshAllDeviceProjects
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

/**
 * Production Android shell bridge wiring Layer 2 [AppRuntimeService] lifecycle and connectivity
 * signals onto [AppShellAssembly] with zero direct OS `ConnectivityManager` or
 * `ProcessLifecycleOwner` coupling in `App.kt` / `AppShellAssembly.kt`.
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
 * behalf of [AppShellAssembly], consuming [AppRuntimeService] and [ClockService].
 */
internal class AppRuntimeController(
    private val assembly: AppShellAssembly,
) {
    private var backgroundedAtMs: Long? = null
    @Volatile private var hasEnteredBackground: Boolean = false

    fun onForeground() {
        assembly.conversation.isAppForegrounded = true
        assembly.settings.publishPushRuntimeSnapshot()
        assembly.keepAliveCoordinator.onForegroundReset()
        if (assembly.workspace.debugDemoActive) return
        assembly.telemetry.onForeground()
        assembly.appUpdateCoordinator.resumePendingApkInstallIfPermitted(assembly.webPool.currentActivityOrApp)
        if (hasEnteredBackground) {
            assembly.appUpdateCoordinator.maybeRunPeriodicUpdateCheckOnForeground()
        }
        if (!assembly.workspace.canEnterWorkspace) return
        // Match iOS `handleForegroundWake`: only recover connections when returning from background,
        // never cancel the initial cold-start handshake that `onAuthStateChanged` just launched.
        if (!hasEnteredBackground) {
            assembly.keepAliveCoordinator.evaluateBackgroundKeepAlive()
            return
        }
        hasEnteredBackground = false
        val awayDurationMs = backgroundedAtMs?.let {
            (assembly.kernel.peripherals.clock.nowMs() - it).coerceAtLeast(0L)
        } ?: 0L
        backgroundedAtMs = null
        // Surface Reconnecting / Syncing feedback IMMEDIATELY before the 4s tunnel health check starts.
        assembly.conversationRuntime.prepareForForegroundResume(awayDurationMs)
        assembly.keepAliveCoordinator.evaluateBackgroundKeepAlive()
        if (assembly.workspace.isSignedInCloud) {
            assembly.workspace.syncAccountProfile(force = false)
            assembly.settings.syncPushPreferencesFromServer(force = false)
        }
        launchOn(assembly.kernel.accountScope) {
            recoverConnections(forceWatcherRestart = true, awayDurationMs = awayDurationMs)
        }
    }

    fun onNetworkAvailable() {
        if (!assembly.conversation.isAppForegrounded || assembly.workspace.debugDemoActive || !assembly.workspace.canEnterWorkspace) {
            return
        }
        launchOn(assembly.kernel.accountScope) {
            recoverConnections(forceWatcherRestart = true, awayDurationMs = 0L)
        }
    }

    fun onBackground() {
        assembly.conversation.isAppForegrounded = false
        assembly.settings.publishPushRuntimeSnapshot()
        hasEnteredBackground = true
        backgroundedAtMs = assembly.kernel.peripherals.clock.nowMs()
        if (assembly.workspace.debugDemoActive) return
        assembly.telemetry.onBackground()
        // Always stop low-priority device settings/projects watchers in background.
        assembly.kernel.workspaceSyncEngine.stopDeviceSettingsWatchersOnly()

        // If on-demand Foreground Service is active (running Agent, pending approval, or open remote terminal),
        // keep active conversation watch, terminal duplex stream, and session status streams alive so the
        // Live Update stays real-time and automatically steps down 60s after work finishes.
        if (assembly.keepAliveCoordinator.shouldKeepSocketsAliveInBackground()) {
            assembly.keepAliveCoordinator.cancelBackgroundIdleClose()
            return
        }

        // Otherwise stop sidebar session watchers immediately and release idle sockets after the 30s grace window
        // (keeps brief photo-picker / Custom Tabs / notification shade hops instantaneous).
        assembly.kernel.workspaceSyncEngine.stopAllWatchLoopsForBackground()
        assembly.keepAliveCoordinator.scheduleBackgroundIdleClose()
    }

    private suspend fun recoverConnections(forceWatcherRestart: Boolean, awayDurationMs: Long) {
        val (alive, pruned) = coroutineScope {
            val controlTask = async {
                if (assembly.workspace.isSignedInCloud) assembly.kernel.control.checkConnection(4_000L) else true
            }
            val tunnelsTask = async { assembly.kernel.tunnels.checkAllConnections(4_000L) }
            controlTask.await() to tunnelsTask.await()
        }
        if (assembly.workspace.isSignedInCloud &&
            (!alive || !assembly.kernel.workspaceSyncEngine.isControlWatchActive || assembly.workspace.devicesError != null)
        ) {
            assembly.kernel.workspaceSyncEngine.startControlPlaneSync()
        } else {
            if (assembly.workspace.isSignedInCloud && pruned.isNotEmpty()) {
                assembly.kernel.appScope.coroutineScope.launch { assembly.workspace.refreshAllSessions() }
            }
            assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = forceWatcherRestart || pruned.isNotEmpty())
            assembly.kernel.workspaceSyncEngine.refreshAllDeviceProjects()
        }
        // Re-probe any offline/pruned direct LAN peers and refresh jump host peer lists.
        for (peer in assembly.workspace.lanDirectPeers) {
            val runtime = assembly.workspace.lanRuntimeById[peer.peerDeviceId]
            if (peer.peerDeviceId in pruned || runtime == null || runtime.status != LanPeerConnectionStatus.ONLINE) {
                assembly.workspace.connectLanDirectPeer(peer.peerDeviceId, forceRefresh = peer.peerDeviceId in pruned)
            } else {
                assembly.kernel.appScope.coroutineScope.launch {
                    assembly.lanUiActions.refreshLanJumpPeers(peer.peerDeviceId)
                }
            }
        }
        val current = assembly.navigation.destination
        if (current is PrimaryDestination.Conversation) {
            assembly.conversationRuntime.handleConnectivityRecovery(
                deviceId = current.deviceId,
                sessionId = current.sessionId,
                deviceTunnelPruned = current.deviceId in pruned,
                awayDurationMs = awayDurationMs,
            )
        }
        assembly.workspace.connectivityEpoch += 1
        assembly.keepAliveCoordinator.evaluateBackgroundKeepAlive()
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit) {
        if (scope.isDisposed) return
        try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            // Scope disposed concurrently; ignore safely.
        }
    }
}
