package dev.agentsanywhere.v3.sync

import android.os.Looper
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.asSessionTargetKey
import dev.agentsanywhere.v3.core.merge.HiddenDeviceItems
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarSections
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.sync.ProjectDeviceLifecycleToken
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncEvent
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncSnapshot
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncUndoAction
import dev.agentsanywhere.v3.core.sync.createProject
import dev.agentsanywhere.v3.core.sync.hideProject
import dev.agentsanywhere.v3.core.sync.hideSession
import dev.agentsanywhere.v3.core.sync.markAllSessionsRead
import dev.agentsanywhere.v3.core.sync.renameProject
import dev.agentsanywhere.v3.core.sync.renameSession
import dev.agentsanywhere.v3.core.sync.restoreProject
import dev.agentsanywhere.v3.core.sync.restoreSession
import dev.agentsanywhere.v3.core.sync.setProjectPinned
import dev.agentsanywhere.v3.core.sync.toggleSessionPinned
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import kotlinx.coroutines.CoroutineScope

/**
 * Pure UI-only sidebar projection (`SidebarTree`), snapshot subscription to pure Core
 * `AppKernel.workspaceSyncEngine`, and thin UI action forwarders.
 * All watch loops, debounced cache persistence, and optimistic mutations live in `:core`.
 */
internal class SidebarProjectionController(
    private val state: AppState,
) {
    fun attach(appScope: Scope) {
        val engine = state.kernel.workspaceSyncEngine
        engine.setSuspendedProvider { state.debugDemoActive }
        engine.setForegroundProvider { state.isAppForegrounded }
        engine.setKeepSessionWatchersAliveProvider { state.isAppForegrounded || LiveKeepAliveService.isActive }
        engine.setActiveSessionHooks(
            targetProvider = { state.destination.asSessionTargetKey() },
            getActiveSession = { state.activeSession },
            setActiveSession = { next -> runOnMain { state.activeSession = next } },
        )
        state.kernel.workspaceSyncEngine.watch(appScope, emitCurrent = true) { next -> applySnapshot(next) }
        state.kernel.workspaceSyncEngine.watchEvents(appScope) { event -> runOnMain { handleEvent(event) } }
    }

    private fun applySnapshot(next: WorkspaceSyncSnapshot) {
        runOnMain {
            if (state.workspaceSyncSnapshot.revision <= next.revision) {
                state.workspaceSyncSnapshot = next
                if (next.lastError != state.lastError && next.lastError != null) {
                    state.lastError = next.lastError
                } else if (next.lastError == null && next.devicesError == null && next.devicesLoaded) {
                    state.lastError = null
                }
            }
        }
    }

    private fun handleEvent(event: WorkspaceSyncEvent) {
        when (event) {
            is WorkspaceSyncEvent.ControlDevicesEvent -> state.applyDeviceEvent(event.event)
            is WorkspaceSyncEvent.ControlDevicesSnapshot -> state.applyDevicesSnapshot(event.devices)
            is WorkspaceSyncEvent.DeviceModeHintFlipped -> state.applyDeviceUpsert(event.device)
            is WorkspaceSyncEvent.SessionWatchEventReceived ->
                state.observeWatchSessionNotification(event.deviceId, event.event)
            WorkspaceSyncEvent.LiveUpdateSyncRequested -> state.syncLiveUpdateFromMerged()
            is WorkspaceSyncEvent.DeviceAppearanceChanged -> {
                if (event.name != null) state.updateTrustNameHintAsync(event.deviceId, event.name)
                if (event.notifyWebViews) {
                    state.pushDevicesToActiveWebViews()
                    state.refreshLiveUpdatesForDeviceChange()
                }
            }
            is WorkspaceSyncEvent.ActiveConversationClosed -> {
                if (state.destination == PrimaryDestination.Conversation(event.deviceId, event.sessionId)) {
                    state.destination = PrimaryDestination.NewSession()
                    state.stopConversationWatch(clearState = true)
                }
            }
            is WorkspaceSyncEvent.MutationToast -> {
                val undo = event.undoAction
                state.showToast(
                    message = event.message,
                    tone = event.tone,
                    actionLabel = if (undo != null) "撤销" else null,
                    onAction = undo?.let { action ->
                        {
                            when (action) {
                                is WorkspaceSyncUndoAction.RestoreProject -> restoreProject(
                                    deviceId = action.deviceId,
                                    projectId = action.projectId,
                                    restorePinned = action.restorePinned,
                                    lifecycle = action.lifecycle,
                                )
                                is WorkspaceSyncUndoAction.RestoreSession -> restoreSession(
                                    deviceId = action.deviceId,
                                    sessionId = action.sessionId,
                                    restorePinned = action.restorePinned,
                                )
                            }
                        }
                    },
                )
            }
            is WorkspaceSyncEvent.RelayedPeersRefreshRequested -> {
                launchOn(state.accountScope) {
                    if (event.isLanDirect) state.refreshLanJumpPeers(event.hostDeviceId)
                    else state.refreshCloudRelayedPeers(event.hostDeviceId)
                }
            }
            is WorkspaceSyncEvent.EncryptedDeviceActivated -> {
                state.activatedEncryptedDevices.add(event.deviceId)
            }
        }
    }

    fun sidebarSections(
        deviceIds: List<String>,
        filterDeviceId: String = "all",
        filterAgentId: String = "all",
    ): SidebarSections = SidebarTree.buildProjects(
        deviceIds = deviceIds,
        sessions = state.mergedSessions,
        projectsByDevice = state.projectsByDevice,
        sortModeByDevice = state.sortModeByDevice,
        globalSortOverride = SessionSortMode.fromWire(state.sortMode),
        filterDeviceId = filterDeviceId,
        filterAgentId = filterAgentId,
    )

    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems =
        SidebarTree.collectHiddenItemsForDevice(
            deviceId = deviceId,
            sessions = state.mergedSessions,
            records = state.projectsByDevice[deviceId].orEmpty(),
        )

    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.hideProject(deviceId, projectId, cwd, name) }
    }

    fun restoreProject(
        deviceId: String,
        projectId: String,
        restorePinned: Boolean = false,
        lifecycle: ProjectDeviceLifecycleToken? = null,
    ) {
        launchOn(state.accountScope) {
            state.kernel.workspaceSyncEngine.restoreProject(deviceId, projectId, restorePinned, lifecycle)
        }
    }

    fun hideSession(deviceId: String, sessionId: String) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.hideSession(deviceId, sessionId) }
    }

    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.restoreSession(deviceId, sessionId, restorePinned) }
    }

    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.toggleSessionPinned(deviceId, sessionId, pinned) }
    }

    fun renameSession(deviceId: String, sessionId: String, newTitle: String) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.renameSession(deviceId, sessionId, newTitle) }
    }

    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.setProjectPinned(deviceId, projectId, cwd, name, pinned) }
    }

    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.renameProject(deviceId, projectId, cwd, currentName, newName) }
    }

    fun createProject(deviceId: String, cwd: String, name: String? = null) {
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.createProject(deviceId, cwd, name) }
    }

    fun markAllSessionsRead() {
        val unreadList = state.visibleMergedSessions.filter { state.isSessionUnreadVisible(it) }
        if (unreadList.isEmpty()) return
        launchOn(state.accountScope) { state.kernel.workspaceSyncEngine.markAllSessionsRead(unreadList) }
    }

    private fun runOnMain(block: () -> Unit) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) block() else state.appScope.launch { block() }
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
