package dev.agentsanywhere.v3.debug

import dev.agentsanywhere.v3.i18n.l10n

import android.app.Application
import dev.agentsanywhere.v3.AppShellAssembly
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.buildDebugDemoExtraPatch
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.auth.AccountLifecycleStatus
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.UserView
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.SessionMerge

/**
 * Debug-only visual demo seeder (`BuildConfig.DEBUG` gated, strict no-op in Release builds).
 * Kept strictly separated from [AppShellAssembly] to keep live runtime assembly minimal.
 */
internal class DebugDemoSeeder(
    private val app: Application,
    private val assembly: AppShellAssembly,
) {
    private fun stopBackgroundTasksForDebugDemo() {
        assembly.kernel.workspaceSyncEngine.stopControlPlaneWatch()
        assembly.conversationRuntime.stopWatch(clearState = false)
        assembly.kernel.workspaceSyncEngine.cancelAllDeviceWatchers()
        assembly.kernel.lanTopology.disposeAllPeerScopes()
    }

    fun applyDebugDemoScreen(screen: String?) {
        if (!BuildConfig.DEBUG || screen.isNullOrBlank()) return
        val nav = assembly.navigation
        val ws = assembly.workspace
        val conv = assembly.conversation
        if (screen in SIGNED_OUT_SCREENS) {
            stopBackgroundTasksForDebugDemo()
            assembly.kernel.accountLifecycle.applyDebugDemoLifecycle(scopeLabel = "signed_out")
            if (screen == "lan_confirm" || screen == "lan_connected") {
                nav.pendingLanPairingUri = null
                nav.addLanFromSignIn = true
                nav.debugLanConnectInitialMode = if (screen == "lan_confirm") "confirm" else "connected"
                nav.addLanDeviceSheetOpen = true
            } else {
                nav.addLanDeviceSheetOpen = false
                nav.addLanFromSignIn = false
                nav.pendingLanPairingUri = null
                nav.debugLanConnectInitialMode = null
            }
            return
        }

        ws.debugDemoActive = true
        stopBackgroundTasksForDebugDemo()
        resetTransientOverlays()

        val demoUser = UserView(id = "usr_demo", email = "t4wefan@gmail.com", displayName = "t4wefan")
        assembly.kernel.accountLifecycle.applyDebugDemoLifecycle(
            scopeLabel = "cloud:${demoUser.id}",
            signedInOverride = AuthState.SignedIn(AppChannelConfig.current.defaultServerUrl, "cid_demo", demoUser),
        )
        val baseDemoDevices = DebugDemoFixtures.baseDevices()
        assembly.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride = AccountLifecycleStatus.SignedIn,
            cloudDevices = baseDemoDevices,
            lanDirectPeers = emptyList(),
            lanRuntimeById = emptyMap(),
            lanRelayedByHost = emptyMap(),
            cloudRelayedByHost = emptyMap(),
        )
        val demoSessions = DebugDemoFixtures.baseSessions()
        val demoMergeState = SessionMerge.applyEvent(
            SessionMerge.createState(),
            MergeEventSource.CLIENT_TUNNEL,
            MergeDeviceResult(
                "dev-mac",
                "ok",
                DeviceSessionSlicePayload(listOf("/Users/t4wefan/code/Agents-Anywhere"), demoSessions),
            ),
            emptySet(),
        )
        assembly.kernel.workspaceSyncEngine.applyDebugPreviewState(
            devicesLoaded = true,
            projectsByDevice = DebugDemoFixtures.baseProjectsByDevice(),
            mergeState = demoMergeState,
        )

        nav.destination = PrimaryDestination.Conversation("dev-mac", "claude:s1")
        conv.activeSession = DebugDemoFixtures.activeSession()
        conv.activeInteractions = emptyList()
        conv.activeQueued = emptyList()
        conv.activeSlots = emptyList()
        conv.activeTodoEntries = null
        conv.pendingRecalledDraft = null
        conv.activeSnapshotRaw = DebugDemoFixtures.activeSnapshotRaw()

        applyScreenSpecificOverlay(screen)
        assembly.bridgeCoordinator.replayCurrentRouteToMain()
    }

    /**
     * Debug-only preview hook (`--es debug_update available|downloading|verifying|ready|store`)
     * for visual verification on the emulator. Strict no-op in Release builds (`!BuildConfig.DEBUG`).
     */
    fun applyDebugUpdatePreview(mode: String?, demoScreen: String? = null) {
        if (!BuildConfig.DEBUG || mode.isNullOrBlank()) return
        val key = mode.trim().lowercase()
        if (!assembly.workspace.debugDemoActive && assembly.workspace.authState !is AuthState.SignedIn) {
            applyDebugDemoScreen("chat")
        }
        assembly.workspace.debugDemoActive = true

        val previewState = DebugDemoFixtures.buildUpdatePreviewState(app, key) ?: return
        assembly.appUpdateCoordinator.controller.resetForDebugPreview(previewState)

        val keepHostScreenVisible = demoScreen in setOf("drawer", "sidebar", "settings", "settings_about")
        assembly.navigation.updateSheetOpen = !keepHostScreenVisible
    }

    private fun resetTransientOverlays() {
        val nav = assembly.navigation
        nav.debugForceScrollToBottom = false
        nav.debugTodoExpanded = false
        nav.debugSettingsInitialAbout = false
        nav.debugSettingsInitialPage = null
        nav.debugLanConnectInitialMode = null
        nav.activeMenu = null
        nav.drawerOpen = false
        nav.settingsOpen = false
        nav.updateSheetOpen = false
        nav.deviceSettingsRequest = null
        nav.sasPairingSheet = null
        nav.addLanDeviceSheetOpen = false
        nav.addLanFromSignIn = false
        nav.pendingLanPairingUri = null
        nav.newConversationOpen = false
    }

    private fun applyScreenSpecificOverlay(screen: String) {
        val nav = assembly.navigation
        val ws = assembly.workspace
        val conv = assembly.conversation
        when (screen) {
            "drawer", "sidebar" -> nav.drawerOpen = true
            "new_session" -> nav.destination = PrimaryDestination.NewSession("dev-mac")
            "settings" -> nav.settingsOpen = true
            "settings_general" -> {
                nav.debugSettingsInitialPage = "general"
                nav.settingsOpen = true
            }
            "settings_liquid_glass" -> {
                nav.debugSettingsInitialPage = "liquid_glass"
                nav.settingsOpen = true
            }
            "settings_liquid_glass_more" -> {
                nav.debugSettingsInitialPage = "liquid_glass_more"
                nav.settingsOpen = true
            }
            "settings_subagent_detail" -> {
                nav.debugSettingsInitialPage = "subagent_detail"
                nav.settingsOpen = true
            }
            "settings_about" -> {
                nav.debugSettingsInitialAbout = true
                nav.settingsOpen = true
            }
            "device_settings" -> nav.deviceSettingsRequest = DeviceSettingsRequest("dev-mac", null)
            "device_settings_hidden" -> {
                nav.deviceSettingsRequest = DeviceSettingsRequest("dev-mac", DeviceSettingsSection.HIDDEN)
            }
            "cloud_relayed_sidebar", "cloud_relayed_device", "cloud_relayed_settings", "cloud_host_lan_settings" -> {
                applyCloudRelayedScreen(screen)
            }
            in LAN_ONLY_SCREENS -> applyLanOnlyScreen(screen)
            "e2ee_downgrade" -> {
                assembly.kernel.replaceTrustStore(DebugDemoFixtures.pairedStudioTrustStore())
                assembly.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.SignedIn,
                    cloudDevices = ws.cloudDevices.map { if (it.id == "dev-studio") it.copy(modeHint = "normal") else it },
                )
                nav.dismissedNormalFallbackIds = emptySet()
                nav.manualNormalFallbackDeviceId = null
                nav.destination = PrimaryDestination.Conversation("dev-studio", "claude:s1")
                ws.trustStoreRevision += 1
            }
            "drawer_paired_enc" -> {
                assembly.kernel.replaceTrustStore(DebugDemoFixtures.pairedStudioTrustStore())
                ws.trustStoreRevision += 1
                nav.drawerOpen = true
            }
            "e2ee_unpair" -> {
                assembly.kernel.replaceTrustStore(DebugDemoFixtures.pairedStudioTrustStore())
                ws.trustStoreRevision += 1
                nav.deviceSettingsRequest = DeviceSettingsRequest("dev-studio", null)
                nav.unpairConfirmDeviceId = "dev-studio"
            }
            "e2ee_revoked" -> {
                nav.sasPairingSheet = SasPairingUiState.Ready(
                    deviceId = "dev-studio",
                    deviceName = l10n("Mac Studio · 加密"),
                    notice = l10n("「Mac Studio · 加密」已移除本端访问权限，请重新配对后再连接。"),
                )
            }
            "sas" -> nav.sasPairingSheet = SasPairingUiState.ConfirmCode(
                deviceId = "dev-studio",
                deviceName = l10n("Mac Studio · 加密"),
                challenge = DebugDemoFixtures.sasChallenge(),
                remoteStatus = "pending",
            )
            "composer_expanded" -> {
                conv.pendingRecalledDraft = RecalledQueuedDraft(
                    text = l10n("请对比 iOS 与 Android 的展开态输入框、模型与权限胶囊以及上下文占用环"),
                    attachmentParts = listOf(
                        AapContentPart.attachment("/tmp/ios_compare.png", "image/png", "ios_compare.png", 184_000),
                    ),
                )
            }
            "queue" -> {
                nav.debugForceScrollToBottom = true
                conv.activeQueued = DebugDemoFixtures.queuedMessages()
            }
            "todo" -> {
                nav.debugForceScrollToBottom = true
                nav.debugTodoExpanded = true
                val (slots, entries) = DebugDemoFixtures.todoSlotAndEntries()
                conv.activeSlots = slots
                conv.activeTodoEntries = entries
            }
            "approval" -> {
                val (tools, interactions) = DebugDemoFixtures.genericApprovalFixture()
                conv.activeToolItems = tools
                conv.activeInteractions = interactions
            }
            "approval_claude" -> {
                val (tools, interactions) = DebugDemoFixtures.claudeApprovalFixture()
                conv.activeToolItems = tools
                conv.activeInteractions = interactions
            }
            else -> buildDebugDemoExtraPatch(screen)?.let { patch ->
                patch.overlay?.let { nav.activeOverlay = it }
                patch.interactions?.let { conv.activeInteractions = it }
            }
        }
    }

    private fun applyCloudRelayedScreen(screen: String) {
        val nav = assembly.navigation
        assembly.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride = AccountLifecycleStatus.SignedIn,
            cloudRelayedByHost = mapOf("dev-mac" to listOf(DebugDemoFixtures.cloudRelayedPeer())),
        )
        when (screen) {
            "cloud_relayed_sidebar" -> {
                nav.destination = PrimaryDestination.NewSession("lan-gpu-cloud")
                nav.drawerOpen = true
            }
            "cloud_relayed_device" -> {
                nav.destination = PrimaryDestination.Device("lan-gpu-cloud")
            }
            "cloud_relayed_settings" -> {
                nav.destination = PrimaryDestination.Device("lan-gpu-cloud")
                nav.deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-cloud", DeviceSettingsSection.LAN_CONNECTION)
            }
            "cloud_host_lan_settings" -> {
                nav.destination = PrimaryDestination.Device("dev-mac")
                nav.deviceSettingsRequest = DeviceSettingsRequest("dev-mac", DeviceSettingsSection.LAN_CONNECTION)
            }
        }
    }

    private fun applyLanOnlyScreen(screen: String) {
        val nav = assembly.navigation
        val lanFixtures = DebugDemoFixtures.lanOnlyFixtureSet()
        assembly.kernel.accountLifecycle.applyDebugDemoLifecycle(scopeLabel = "lan")
        assembly.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride = AccountLifecycleStatus.Lan,
            cloudDevices = emptyList(),
            lanDirectPeers = listOf(lanFixtures.directPeer),
            lanRuntimeById = lanFixtures.runtimeById,
            lanRelayedByHost = mapOf("lan-mac-studio" to listOf(lanFixtures.relayedPeer)),
            cloudRelayedByHost = emptyMap(),
        )
        when (screen) {
            "lan_only" -> {
                nav.destination = PrimaryDestination.NewSession("lan-mac-studio")
                nav.drawerOpen = true
            }
            "lan_add" -> {
                assembly.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.Lan,
                    lanDirectPeers = emptyList(),
                    lanRelayedByHost = emptyMap(),
                )
                nav.destination = PrimaryDestination.NewSession()
                nav.addLanFromSignIn = true
                nav.addLanDeviceSheetOpen = true
            }
            "lan_empty" -> {
                assembly.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.Lan,
                    lanDirectPeers = emptyList(),
                    lanRelayedByHost = emptyMap(),
                )
                nav.destination = PrimaryDestination.NewSession()
            }
            "lan_new_session" -> {
                nav.splitSidebarOpen = false
                nav.destination = PrimaryDestination.NewSession("lan-mac-studio")
            }
            "lan_app_settings" -> {
                nav.destination = PrimaryDestination.NewSession("lan-mac-studio")
                nav.settingsOpen = true
            }
            "lan_device_direct" -> nav.destination = PrimaryDestination.Device("lan-mac-studio")
            "lan_device_offline" -> {
                assembly.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.Lan,
                    lanRuntimeById = mapOf(
                        "lan-mac-studio" to LanPeerRuntimeState(
                            status = LanPeerConnectionStatus.OFFLINE,
                            activeEndpoint = null,
                            lastError = l10n("无法连接到 192.168.1.42:17420"),
                        ),
                    ),
                )
                nav.destination = PrimaryDestination.Device("lan-mac-studio")
            }
            "lan_device_relayed" -> nav.destination = PrimaryDestination.Device("lan-gpu-server")
            "lan_settings_direct" -> {
                nav.destination = PrimaryDestination.Device("lan-mac-studio")
                nav.deviceSettingsRequest = DeviceSettingsRequest("lan-mac-studio", DeviceSettingsSection.GENERAL)
            }
            "lan_settings_direct_root" -> {
                nav.destination = PrimaryDestination.Device("lan-mac-studio")
                nav.deviceSettingsRequest = DeviceSettingsRequest("lan-mac-studio", null)
            }
            "lan_settings_relayed" -> {
                nav.destination = PrimaryDestination.Device("lan-gpu-server")
                nav.deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.LAN_CONNECTION)
            }
            "lan_settings_relayed_general" -> {
                nav.destination = PrimaryDestination.Device("lan-gpu-server")
                nav.deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.GENERAL)
            }
        }
    }

    companion object {
        private val SIGNED_OUT_SCREENS = setOf(
            "signin",
            "onboarding",
            "onboarding_glass",
            "onboarding_complete",
            "qr",
            "qr_confirm",
            "manual",
            "privacy",
            "lan_confirm",
            "lan_connected",
        )

        private val LAN_ONLY_SCREENS = setOf(
            "lan_only",
            "lan_add",
            "lan_empty",
            "lan_new_session",
            "lan_app_settings",
            "lan_device_direct",
            "lan_device_offline",
            "lan_device_relayed",
            "lan_settings_direct",
            "lan_settings_direct_root",
            "lan_settings_relayed",
            "lan_settings_relayed_general",
        )
    }
}
