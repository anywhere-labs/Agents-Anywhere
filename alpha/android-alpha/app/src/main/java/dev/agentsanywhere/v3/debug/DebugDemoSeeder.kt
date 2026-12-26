package dev.agentsanywhere.v3.debug

import android.app.Application
import dev.agentsanywhere.v3.AppState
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
 * Extracted from `AppState.kt` to keep the main state coordinator focused on live app lifecycles.
 */
internal class DebugDemoSeeder(
    private val app: Application,
    private val state: AppState,
) {
    fun applyDebugDemoScreen(screen: String?) {
        if (!BuildConfig.DEBUG || screen.isNullOrBlank()) return
        if (screen in SIGNED_OUT_SCREENS) {
            state.stopBackgroundTasksForDebugDemo()
            state.kernel.accountLifecycle.applyDebugDemoLifecycle(scopeLabel = "signed_out")
            if (screen == "lan_confirm" || screen == "lan_connected") {
                state.pendingLanPairingUri = null
                state.addLanFromSignIn = true
                state.debugLanConnectInitialMode = if (screen == "lan_confirm") "confirm" else "connected"
                state.addLanDeviceSheetOpen = true
            } else {
                state.addLanDeviceSheetOpen = false
                state.addLanFromSignIn = false
                state.pendingLanPairingUri = null
                state.debugLanConnectInitialMode = null
            }
            return
        }

        state.debugDemoActive = true
        state.stopBackgroundTasksForDebugDemo()
        resetTransientOverlays()

        val demoUser = UserView(id = "usr_demo", email = "t4wefan@gmail.com", displayName = "t4wefan")
        state.kernel.accountLifecycle.applyDebugDemoLifecycle(
            scopeLabel = "cloud:${demoUser.id}",
            signedInOverride = AuthState.SignedIn(AppChannelConfig.current.defaultServerUrl, "cid_demo", demoUser),
        )
        val baseDemoDevices = DebugDemoFixtures.baseDevices()
        state.kernel.lanTopology.applyPreviewSnapshot(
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
        state.kernel.workspaceSyncEngine.applyDebugPreviewState(
            devicesLoaded = true,
            projectsByDevice = DebugDemoFixtures.baseProjectsByDevice(),
            mergeState = demoMergeState,
        )

        state.destination = PrimaryDestination.Conversation("dev-mac", "claude:s1")
        state.activeSession = DebugDemoFixtures.activeSession()
        state.activeInteractions = emptyList()
        state.activeQueued = emptyList()
        state.activeSlots = emptyList()
        state.activeTodoEntries = null
        state.pendingRecalledDraft = null
        state.activeSnapshotRaw = DebugDemoFixtures.activeSnapshotRaw()

        applyScreenSpecificOverlay(screen)
        state.bridgeCoordinator.replayCurrentRouteToMain()
    }

    /**
     * Debug-only preview hook (`--es debug_update available|downloading|verifying|ready|store`)
     * for visual verification on the emulator. Strict no-op in Release builds (`!BuildConfig.DEBUG`).
     */
    fun applyDebugUpdatePreview(mode: String?, demoScreen: String? = null) {
        if (!BuildConfig.DEBUG || mode.isNullOrBlank()) return
        val key = mode.trim().lowercase()
        if (!state.debugDemoActive && state.authState !is AuthState.SignedIn) {
            applyDebugDemoScreen("chat")
        }
        state.debugDemoActive = true

        val previewState = DebugDemoFixtures.buildUpdatePreviewState(app, key) ?: return
        state.appUpdateCoordinator.controller.resetForDebugPreview(previewState)

        val keepHostScreenVisible = demoScreen in setOf("drawer", "sidebar", "settings", "settings_about")
        state.updateSheetOpen = !keepHostScreenVisible
    }

    private fun resetTransientOverlays() {
        state.debugForceScrollToBottom = false
        state.debugTodoExpanded = false
        state.debugSettingsInitialAbout = false
        state.debugSettingsInitialPage = null
        state.debugLanConnectInitialMode = null
        state.activeMenu = null
        state.drawerOpen = false
        state.settingsOpen = false
        state.updateSheetOpen = false
        state.deviceSettingsRequest = null
        state.sasPairingSheet = null
        state.addLanDeviceSheetOpen = false
        state.addLanFromSignIn = false
        state.pendingLanPairingUri = null
        state.newConversationOpen = false
    }

    private fun applyScreenSpecificOverlay(screen: String) {
        when (screen) {
            "drawer", "sidebar" -> state.drawerOpen = true
            "new_session" -> state.destination = PrimaryDestination.NewSession("dev-mac")
            "settings" -> state.settingsOpen = true
            "settings_general" -> {
                state.debugSettingsInitialPage = "general"
                state.settingsOpen = true
            }
            "settings_liquid_glass" -> {
                state.debugSettingsInitialPage = "liquid_glass"
                state.settingsOpen = true
            }
            "settings_liquid_glass_more" -> {
                state.debugSettingsInitialPage = "liquid_glass_more"
                state.settingsOpen = true
            }
            "settings_subagent_detail" -> {
                state.debugSettingsInitialPage = "subagent_detail"
                state.settingsOpen = true
            }
            "settings_about" -> {
                state.debugSettingsInitialAbout = true
                state.settingsOpen = true
            }
            "device_settings" -> state.deviceSettingsRequest = DeviceSettingsRequest("dev-mac", null)
            "device_settings_hidden" -> {
                state.deviceSettingsRequest = DeviceSettingsRequest("dev-mac", DeviceSettingsSection.HIDDEN)
            }
            "cloud_relayed_sidebar", "cloud_relayed_device", "cloud_relayed_settings", "cloud_host_lan_settings" -> {
                applyCloudRelayedScreen(screen)
            }
            in LAN_ONLY_SCREENS -> applyLanOnlyScreen(screen)
            "e2ee_downgrade" -> {
                state.trustStore = DebugDemoFixtures.pairedStudioTrustStore()
                state.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.SignedIn,
                    cloudDevices = state.cloudDevices.map { if (it.id == "dev-studio") it.copy(modeHint = "normal") else it },
                )
                state.dismissedNormalFallbackIds = emptySet()
                state.manualNormalFallbackDeviceId = null
                state.destination = PrimaryDestination.Conversation("dev-studio", "claude:s1")
                state.trustStoreRevision += 1
            }
            "drawer_paired_enc" -> {
                state.trustStore = DebugDemoFixtures.pairedStudioTrustStore()
                state.trustStoreRevision += 1
                state.drawerOpen = true
            }
            "e2ee_unpair" -> {
                state.trustStore = DebugDemoFixtures.pairedStudioTrustStore()
                state.trustStoreRevision += 1
                state.deviceSettingsRequest = DeviceSettingsRequest("dev-studio", null)
                state.unpairConfirmDeviceId = "dev-studio"
            }
            "e2ee_revoked" -> {
                state.sasPairingSheet = SasPairingUiState.Ready(
                    deviceId = "dev-studio",
                    deviceName = "Mac Studio · 加密",
                    notice = "「Mac Studio · 加密」已移除本端访问权限，请重新配对后再连接。",
                )
            }
            "sas" -> state.sasPairingSheet = SasPairingUiState.ConfirmCode(
                deviceId = "dev-studio",
                deviceName = "Mac Studio · 加密",
                challenge = DebugDemoFixtures.sasChallenge(),
                remoteStatus = "pending",
            )
            "composer_expanded" -> {
                state.pendingRecalledDraft = RecalledQueuedDraft(
                    text = "请对比 iOS 与 Android 的展开态输入框、模型与权限胶囊以及上下文占用环",
                    attachmentParts = listOf(
                        AapContentPart.attachment("/tmp/ios_compare.png", "image/png", "ios_compare.png", 184_000),
                    ),
                )
            }
            "queue" -> {
                state.debugForceScrollToBottom = true
                state.activeQueued = DebugDemoFixtures.queuedMessages()
            }
            "todo" -> {
                state.debugForceScrollToBottom = true
                state.debugTodoExpanded = true
                val (slots, entries) = DebugDemoFixtures.todoSlotAndEntries()
                state.activeSlots = slots
                state.activeTodoEntries = entries
            }
            "approval" -> {
                val (tools, interactions) = DebugDemoFixtures.genericApprovalFixture()
                state.activeToolItems = tools
                state.activeInteractions = interactions
            }
            "approval_claude" -> {
                val (tools, interactions) = DebugDemoFixtures.claudeApprovalFixture()
                state.activeToolItems = tools
                state.activeInteractions = interactions
            }
            else -> buildDebugDemoExtraPatch(screen)?.let { patch ->
                patch.overlay?.let { state.activeOverlay = it }
                patch.interactions?.let { state.activeInteractions = it }
            }
        }
    }

    private fun applyCloudRelayedScreen(screen: String) {
        state.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride = AccountLifecycleStatus.SignedIn,
            cloudRelayedByHost = mapOf("dev-mac" to listOf(DebugDemoFixtures.cloudRelayedPeer())),
        )
        when (screen) {
            "cloud_relayed_sidebar" -> {
                state.destination = PrimaryDestination.NewSession("lan-gpu-cloud")
                state.drawerOpen = true
            }
            "cloud_relayed_device" -> {
                state.destination = PrimaryDestination.Device("lan-gpu-cloud")
            }
            "cloud_relayed_settings" -> {
                state.destination = PrimaryDestination.Device("lan-gpu-cloud")
                state.deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-cloud", DeviceSettingsSection.LAN_CONNECTION)
            }
            "cloud_host_lan_settings" -> {
                state.destination = PrimaryDestination.Device("dev-mac")
                state.deviceSettingsRequest = DeviceSettingsRequest("dev-mac", DeviceSettingsSection.LAN_CONNECTION)
            }
        }
    }

    private fun applyLanOnlyScreen(screen: String) {
        val lanFixtures = DebugDemoFixtures.lanOnlyFixtureSet()
        state.kernel.accountLifecycle.applyDebugDemoLifecycle(scopeLabel = "lan")
        state.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride = AccountLifecycleStatus.Lan,
            cloudDevices = emptyList(),
            lanDirectPeers = listOf(lanFixtures.directPeer),
            lanRuntimeById = lanFixtures.runtimeById,
            lanRelayedByHost = mapOf("lan-mac-studio" to listOf(lanFixtures.relayedPeer)),
            cloudRelayedByHost = emptyMap(),
        )
        when (screen) {
            "lan_only" -> {
                state.destination = PrimaryDestination.NewSession("lan-mac-studio")
                state.drawerOpen = true
            }
            "lan_add" -> {
                state.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.Lan,
                    lanDirectPeers = emptyList(),
                    lanRelayedByHost = emptyMap(),
                )
                state.destination = PrimaryDestination.NewSession()
                state.addLanFromSignIn = true
                state.addLanDeviceSheetOpen = true
            }
            "lan_empty" -> {
                state.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.Lan,
                    lanDirectPeers = emptyList(),
                    lanRelayedByHost = emptyMap(),
                )
                state.destination = PrimaryDestination.NewSession()
            }
            "lan_new_session" -> {
                state.splitSidebarOpen = false
                state.destination = PrimaryDestination.NewSession("lan-mac-studio")
            }
            "lan_app_settings" -> {
                state.destination = PrimaryDestination.NewSession("lan-mac-studio")
                state.settingsOpen = true
            }
            "lan_device_direct" -> state.destination = PrimaryDestination.Device("lan-mac-studio")
            "lan_device_offline" -> {
                state.kernel.lanTopology.applyPreviewSnapshot(
                    modeOverride = AccountLifecycleStatus.Lan,
                    lanRuntimeById = mapOf(
                        "lan-mac-studio" to LanPeerRuntimeState(
                            status = LanPeerConnectionStatus.OFFLINE,
                            activeEndpoint = null,
                            lastError = "无法连接到 192.168.1.42:17420",
                        ),
                    ),
                )
                state.destination = PrimaryDestination.Device("lan-mac-studio")
            }
            "lan_device_relayed" -> state.destination = PrimaryDestination.Device("lan-gpu-server")
            "lan_settings_direct" -> {
                state.destination = PrimaryDestination.Device("lan-mac-studio")
                state.deviceSettingsRequest = DeviceSettingsRequest("lan-mac-studio", DeviceSettingsSection.GENERAL)
            }
            "lan_settings_direct_root" -> {
                state.destination = PrimaryDestination.Device("lan-mac-studio")
                state.deviceSettingsRequest = DeviceSettingsRequest("lan-mac-studio", null)
            }
            "lan_settings_relayed" -> {
                state.destination = PrimaryDestination.Device("lan-gpu-server")
                state.deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.LAN_CONNECTION)
            }
            "lan_settings_relayed_general" -> {
                state.destination = PrimaryDestination.Device("lan-gpu-server")
                state.deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.GENERAL)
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
