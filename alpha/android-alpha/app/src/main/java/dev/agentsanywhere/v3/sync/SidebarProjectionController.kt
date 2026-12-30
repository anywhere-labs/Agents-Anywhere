package dev.agentsanywhere.v3.sync

import dev.agentsanywhere.v3.i18n.l10n

import android.os.Looper
import dev.agentsanywhere.v3.AppShellAssembly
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
    private val assembly: AppShellAssembly,
) {
    fun attach(appScope: Scope) {
        val engine = assembly.kernel.workspaceSyncEngine
        engine.setSuspendedProvider { assembly.workspace.debugDemoActive }
        engine.setForegroundProvider { assembly.conversation.isAppForegrounded }
        engine.setKeepSessionWatchersAliveProvider {
            assembly.conversation.isAppForegrounded || LiveKeepAliveService.isActive
        }
        engine.setActiveSessionHooks(
            targetProvider = { assembly.navigation.destination.asSessionTargetKey() },
            getActiveSession = { assembly.conversation.activeSession },
            setActiveSession = { next -> runOnMain { assembly.conversation.activeSession = next } },
        )
        engine.watchEvents(appScope) { event -> runOnMain { handleEvent(event) } }
    }

    private fun handleEvent(event: WorkspaceSyncEvent) {
        when (event) {
            is WorkspaceSyncEvent.ControlDevicesEvent -> assembly.deviceTopology.applyDeviceEvent(event.event)
            is WorkspaceSyncEvent.ControlDevicesSnapshot -> assembly.deviceTopology.applyDevicesSnapshot(event.devices)
            is WorkspaceSyncEvent.DeviceModeHintFlipped -> assembly.deviceTopology.applyDeviceUpsert(event.device)
            is WorkspaceSyncEvent.SessionWatchEventReceived -> Unit
            WorkspaceSyncEvent.LiveUpdateSyncRequested -> Unit
            is WorkspaceSyncEvent.DeviceAppearanceChanged -> {
                if (event.name != null) assembly.deviceTopology.updateTrustNameHintAsync(event.deviceId, event.name)
                if (event.notifyWebViews) {
                    assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
                }
            }
            is WorkspaceSyncEvent.ActiveConversationClosed -> {
                if (assembly.navigation.destination == PrimaryDestination.Conversation(event.deviceId, event.sessionId)) {
                    assembly.navigation.destination = PrimaryDestination.NewSession()
                    assembly.conversationRuntime.stopWatch(clearState = true)
                }
            }
            is WorkspaceSyncEvent.MutationToast -> {
                val undo = event.undoAction
                assembly.navigation.showToast(
                    message = event.message,
                    tone = event.tone,
                    actionLabel = if (undo != null) l10n("撤销") else null,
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
                launchOn(assembly.kernel.accountScope) {
                    if (event.isLanDirect) assembly.lanUiActions.refreshLanJumpPeers(event.hostDeviceId)
                    else assembly.lanUiActions.refreshCloudRelayedPeers(event.hostDeviceId)
                }
            }
            is WorkspaceSyncEvent.EncryptedDeviceActivated -> {
                assembly.workspace.activatedEncryptedDevices.add(event.deviceId)
            }
        }
    }

    fun sidebarSections(
        deviceIds: List<String>,
        filterDeviceId: String = "all",
        filterAgentId: String = "all",
    ): SidebarSections = SidebarTree.buildProjects(
        deviceIds = deviceIds,
        sessions = assembly.workspace.mergedSessions,
        projectsByDevice = assembly.workspace.projectsByDevice,
        sortModeByDevice = assembly.workspace.sortModeByDevice,
        globalSortOverride = SessionSortMode.fromWire(assembly.settings.sortMode),
        filterDeviceId = filterDeviceId,
        filterAgentId = filterAgentId,
    )

    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems =
        SidebarTree.collectHiddenItemsForDevice(
            deviceId = deviceId,
            sessions = assembly.workspace.mergedSessions,
            records = assembly.workspace.projectsByDevice[deviceId].orEmpty(),
        )

    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) {
        launchOn(assembly.kernel.accountScope) {
            assembly.kernel.workspaceSyncEngine.hideProject(deviceId, projectId, cwd, name)
        }
    }

    fun restoreProject(
        deviceId: String,
        projectId: String,
        restorePinned: Boolean = false,
        lifecycle: ProjectDeviceLifecycleToken? = null,
    ) {
        launchOn(assembly.kernel.accountScope) {
            assembly.kernel.workspaceSyncEngine.restoreProject(deviceId, projectId, restorePinned, lifecycle)
        }
    }

    fun hideSession(deviceId: String, sessionId: String) {
        launchOn(assembly.kernel.accountScope) { assembly.kernel.workspaceSyncEngine.hideSession(deviceId, sessionId) }
    }

    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) {
        launchOn(assembly.kernel.accountScope) {
            assembly.kernel.workspaceSyncEngine.restoreSession(deviceId, sessionId, restorePinned)
        }
    }

    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) {
        launchOn(assembly.kernel.accountScope) {
            assembly.kernel.workspaceSyncEngine.toggleSessionPinned(deviceId, sessionId, pinned)
        }
    }

    fun renameSession(deviceId: String, sessionId: String, newTitle: String) {
        launchOn(assembly.kernel.accountScope) {
            assembly.kernel.workspaceSyncEngine.renameSession(deviceId, sessionId, newTitle)
        }
    }

    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) {
        launchOn(assembly.kernel.accountScope) {
            assembly.kernel.workspaceSyncEngine.setProjectPinned(deviceId, projectId, cwd, name, pinned)
        }
    }

    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) {
        launchOn(assembly.kernel.accountScope) {
            assembly.kernel.workspaceSyncEngine.renameProject(deviceId, projectId, cwd, currentName, newName)
        }
    }

    fun createProject(deviceId: String, cwd: String, name: String? = null) {
        launchOn(assembly.kernel.accountScope) { assembly.kernel.workspaceSyncEngine.createProject(deviceId, cwd, name) }
    }

    fun markAllSessionsRead() {
        val unreadList = assembly.workspace.visibleMergedSessions.filter { assembly.settings.isSessionUnreadVisible(it) }
        if (unreadList.isEmpty()) return
        launchOn(assembly.kernel.accountScope) { assembly.kernel.workspaceSyncEngine.markAllSessionsRead(unreadList) }
    }

    private fun runOnMain(block: () -> Unit) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) block()
        else if (!assembly.kernel.appScope.isDisposed) {
            runCatching { assembly.kernel.appScope.launch { block() } }
        }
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
