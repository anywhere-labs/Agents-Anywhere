package dev.agentsanywhere.v3.state

import android.app.Application
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.buildDebugDemoExtraPatch
import dev.agentsanywhere.v3.buildDefaultDemoSession
import dev.agentsanywhere.v3.buildDefaultDemoSnapshot
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.UserView
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.AppUpdateVersion
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.InstallChannel
import dev.agentsanywhere.v3.platform.AppUpdateManager
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.math.BigInteger

/**
 * Debug-only visual demo & update-preview seeder (strict no-op when `!BuildConfig.DEBUG`).
 * Isolated out of `AppState.kt` so production state orchestration stays lean and focused.
 */
@Stable
class DebugDemoCoordinator(
    private val app: Application,
    private val host: Host,
) {
    interface Host {
        val authState: AuthState
        val devices: List<ListDevicesResponseDeviceRecord>
        fun stopAllLiveWatchersForDebug()
        fun setAuthStateForDebug(next: AuthState)
        fun resetNavigationAndSheetsForDebug()
        fun setDrawerOpen(open: Boolean)
        fun setSplitSidebarOpen(open: Boolean)
        fun setSettingsOpen(open: Boolean)
        fun setDeviceSettingsRequest(request: DeviceSettingsRequest?)
        fun setDestination(destination: PrimaryDestination)
        fun setActiveOverlay(overlay: ActiveNativeOverlay?)
        fun setSasPairingSheet(state: SasPairingUiState?)
        fun applyDebugLanState(
            lanOnlyMode: Boolean? = null,
            lanDirectPeers: List<LanPeerRecord>? = null,
            lanRuntimeById: Map<String, LanPeerRuntimeState>? = null,
            lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>? = null,
            cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>? = null,
            lanRelayedPeers: List<LanRelayedPeerEntry>? = null,
            addLanDeviceSheetOpen: Boolean? = null,
            addLanFromSignIn: Boolean? = null,
            clearPendingLanPairingUri: Boolean = false,
            debugLanConnectInitialMode: String? = null,
            clearDebugLanConnectInitialMode: Boolean = false,
        )
        fun applyDebugDevices(
            cloudDevices: List<ListDevicesResponseDeviceRecord>,
            unifiedDevices: List<ListDevicesResponseDeviceRecord>? = null,
        )
        fun replaceDevicesForDebug(next: List<ListDevicesResponseDeviceRecord>)
        fun recomputeUnifiedDevices(notifyWebViews: Boolean)
        fun replaceSidebarForDebug(
            projects: Map<String, List<SidebarProjectInput>>,
            mergeState: SessionMergeState,
        )
        fun applyDebugConversationState(
            session: AapSession? = null,
            interactions: List<AapInteraction>? = null,
            queued: List<AapQueuedMessage>? = null,
            slots: List<AapSlotSummary>? = null,
            todoEntries: List<AapChecklistEntry>? = null,
            clearTodoEntries: Boolean = false,
            snapshotRaw: JsonElement? = null,
            toolItems: Map<String, JsonElement>? = null,
            recalledDraft: RecalledQueuedDraft? = null,
            clearRecalledDraft: Boolean = false,
        )
        fun replaceDebugTrustStore(trustStore: TrustStore)
        fun bumpTrustStoreRevision()
        fun resetDowngradeDialogsForDebug()
        fun setDebugUnpairConfirm(deviceId: String?)
        fun replayCurrentRouteToMain()
        fun resetAppUpdateForDebugPreview(previewState: AppUpdateState, openSheet: Boolean)
    }

    var debugDemoActive by mutableStateOf(false)
        private set
    var debugForceScrollToBottom by mutableStateOf(false)
        private set
    var debugTodoExpanded by mutableStateOf(false)
        private set
    var debugSettingsInitialAbout by mutableStateOf(false)
        private set
    var debugSettingsInitialPage by mutableStateOf<String?>(null)
        private set

    fun clearDebugDemoActive() {
        debugDemoActive = false
    }

    fun applyDebugDemoScreen(screen: String?) {
        if (!BuildConfig.DEBUG || screen.isNullOrBlank()) return
        if (screen in setOf("signin", "onboarding", "onboarding_glass", "onboarding_complete", "qr", "qr_confirm", "manual", "privacy", "lan_confirm", "lan_connected")) {
            debugDemoActive = true
            host.stopAllLiveWatchersForDebug()
            host.setAuthStateForDebug(AuthState.SignedOut)
            if (screen == "lan_confirm" || screen == "lan_connected") {
                host.applyDebugLanState(
                    lanOnlyMode = false,
                    addLanDeviceSheetOpen = true,
                    addLanFromSignIn = true,
                    clearPendingLanPairingUri = true,
                    debugLanConnectInitialMode = if (screen == "lan_confirm") "confirm" else "connected",
                )
            } else {
                host.applyDebugLanState(
                    lanOnlyMode = false,
                    addLanDeviceSheetOpen = false,
                    addLanFromSignIn = false,
                    clearPendingLanPairingUri = true,
                    clearDebugLanConnectInitialMode = true,
                )
            }
            return
        }
        debugDemoActive = true
        host.stopAllLiveWatchersForDebug()
        debugForceScrollToBottom = false
        debugTodoExpanded = false
        debugSettingsInitialAbout = false
        debugSettingsInitialPage = null
        host.resetNavigationAndSheetsForDebug()
        host.applyDebugLanState(
            addLanDeviceSheetOpen = false,
            addLanFromSignIn = false,
            clearPendingLanPairingUri = true,
            clearDebugLanConnectInitialMode = true,
        )

        val demoUser = UserView(id = "usr_demo", email = "t4wefan@gmail.com", displayName = "t4wefan")
        host.setAuthStateForDebug(AuthState.SignedIn(AppChannelConfig.current.defaultServerUrl, "cid_demo", demoUser))
        val baseDemoDevices = listOf(
            ListDevicesResponseDeviceRecord(
                id = "dev-mac",
                name = "MacBook Pro 16",
                color = "emerald",
                platform = "macos",
                connectorVersion = "3.0.0",
                modeHint = "normal",
                presence = "online",
                createdAt = "2026-12-01T00:00:00Z",
                lastSeenAt = "2026-12-12T15:00:00Z",
            ),
            ListDevicesResponseDeviceRecord(
                id = "dev-studio",
                name = "Mac Studio · 加密",
                color = "violet",
                platform = "macos",
                connectorVersion = "3.0.0",
                modeHint = "encrypted",
                presence = "online",
                createdAt = "2026-12-01T00:00:00Z",
                lastSeenAt = "2026-12-12T15:00:00Z",
            ),
        )
        host.applyDebugLanState(
            lanRelayedByHost = emptyMap(),
            cloudRelayedByHost = emptyMap(),
            lanRelayedPeers = emptyList(),
        )
        host.applyDebugDevices(cloudDevices = baseDemoDevices, unifiedDevices = baseDemoDevices)

        val demoProjects = mapOf(
            "dev-mac" to listOf(
                SidebarProjectInput("p-aa", "/Users/t4wefan/code/Agents-Anywhere", "Agents-Anywhere", pinned = true, manual = true, updatedAt = "2026-12-12T14:00:00Z"),
                SidebarProjectInput("p-hidden", "/Users/t4wefan/code/legacy-poc", "legacy-poc", pinned = false, manual = true, archived = true, updatedAt = "2026-12-10T09:00:00Z"),
            ),
        )
        val demoSessions = listOf(
            MergedSessionSummary(
                id = "antigravity:s0",
                title = "Android v3 全量图标与液态玻璃对齐",
                agent = "antigravity",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/Agents-Anywhere",
                state = "running",
                pinned = true,
                updatedAt = "2026-12-12T15:12:00Z",
            ),
            MergedSessionSummary(
                id = "claude:s1",
                title = "对齐 iOS 液态玻璃输入框与排队条",
                agent = "claude",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/Agents-Anywhere",
                state = "running",
                pinned = true,
                updatedAt = "2026-12-12T15:10:00Z",
            ),
            MergedSessionSummary(
                id = "codex:s2",
                title = "排查 Gradle 与 WebViewAssetLoader CSP",
                agent = "codex",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/Agents-Anywhere",
                state = "waiting",
                unread = true,
                updatedAt = "2026-12-12T14:20:00Z",
            ),
            MergedSessionSummary(
                id = "dsh:s3",
                title = "临时分析 HarmonyOS Sans CJK 字体回退",
                agent = "dsh",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/Documents/Claude",
                state = "idle",
                updatedAt = "2026-12-12T12:00:00Z",
            ),
            MergedSessionSummary(
                id = "pi:s4",
                title = "核对端到端加密 SAS 向量与隧道重试",
                agent = "pi",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/Documents/Claude",
                state = "idle",
                updatedAt = "2026-12-11T09:30:00Z",
            ),
            MergedSessionSummary(
                id = "codex:s-hidden",
                title = "旧版原型日志分析（已隐藏）",
                agent = "codex",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/legacy-poc",
                state = "idle",
                archived = true,
                updatedAt = "2026-12-10T08:00:00Z",
            ),
        )
        val demoMergeState = SessionMerge.applyEvent(
            SessionMerge.createState(),
            MergeEventSource.CLIENT_TUNNEL,
            MergeDeviceResult("dev-mac", "ok", DeviceSessionSlicePayload(listOf("/Users/t4wefan/code/Agents-Anywhere"), demoSessions)),
            emptySet(),
        )
        host.replaceSidebarForDebug(demoProjects, demoMergeState)

        host.setDestination(PrimaryDestination.Conversation("dev-mac", "claude:s1"))
        host.applyDebugConversationState(
            session = buildDefaultDemoSession(),
            interactions = emptyList(),
            queued = emptyList(),
            slots = emptyList(),
            clearTodoEntries = true,
            snapshotRaw = buildDefaultDemoSnapshot(),
            clearRecalledDraft = true,
        )

        when (screen) {
            "drawer", "sidebar" -> host.setDrawerOpen(true)
            "new_session" -> host.setDestination(PrimaryDestination.NewSession("dev-mac"))
            "settings" -> host.setSettingsOpen(true)
            "settings_general" -> {
                debugSettingsInitialPage = "general"
                host.setSettingsOpen(true)
            }
            "settings_liquid_glass" -> {
                debugSettingsInitialPage = "liquid_glass"
                host.setSettingsOpen(true)
            }
            "settings_liquid_glass_more" -> {
                debugSettingsInitialPage = "liquid_glass_more"
                host.setSettingsOpen(true)
            }
            "settings_subagent_detail" -> {
                debugSettingsInitialPage = "subagent_detail"
                host.setSettingsOpen(true)
            }
            "settings_about" -> {
                debugSettingsInitialAbout = true
                host.setSettingsOpen(true)
            }
            "device_settings" -> host.setDeviceSettingsRequest(DeviceSettingsRequest("dev-mac", null))
            "device_settings_hidden" -> host.setDeviceSettingsRequest(DeviceSettingsRequest("dev-mac", DeviceSettingsSection.HIDDEN))
            "cloud_relayed_sidebar", "cloud_relayed_device", "cloud_relayed_settings", "cloud_host_lan_settings" -> {
                applyCloudRelayedDemoScreen(screen)
            }
            "lan_only", "lan_add", "lan_empty", "lan_new_session", "lan_app_settings",
            "lan_device_direct", "lan_device_offline", "lan_device_relayed",
            "lan_settings_direct", "lan_settings_direct_root", "lan_settings_relayed", "lan_settings_relayed_general",
            -> {
                applyLanDemoScreen(screen)
            }
            "e2ee_downgrade" -> {
                host.replaceDebugTrustStore(buildDemoTrustStore())
                host.replaceDevicesForDebug(host.devices.map { if (it.id == "dev-studio") it.copy(modeHint = "normal") else it })
                host.setDestination(PrimaryDestination.Conversation("dev-studio", "claude:s1"))
                host.resetDowngradeDialogsForDebug()
            }
            "drawer_paired_enc" -> {
                host.replaceDebugTrustStore(buildDemoTrustStore())
                host.bumpTrustStoreRevision()
                host.setDrawerOpen(true)
            }
            "e2ee_unpair" -> {
                host.replaceDebugTrustStore(buildDemoTrustStore())
                host.setDeviceSettingsRequest(DeviceSettingsRequest("dev-studio", null))
                host.setDebugUnpairConfirm("dev-studio")
            }
            "e2ee_revoked" -> {
                host.setSasPairingSheet(
                    SasPairingUiState.Ready(
                        deviceId = "dev-studio",
                        deviceName = "Mac Studio · 加密",
                        notice = "「Mac Studio · 加密」已移除本端访问权限，请重新配对后再连接。",
                    ),
                )
            }
            "sas" -> host.setSasPairingSheet(
                SasPairingUiState.ConfirmCode(
                    deviceId = "dev-studio",
                    deviceName = "Mac Studio · 加密",
                    challenge = SasPairingChallenge(
                        pairingId = "pair-demo",
                        deviceId = "dev-studio",
                        devicePub = "demoPub",
                        sasCode = "7K4M-9P2Q",
                        fingerprint = "A3F9:1C0E:88B2:44D1",
                        expiresAt = "2026-12-13T03:00:00Z",
                    ),
                    remoteStatus = "pending",
                ),
            )
            "composer_expanded" -> {
                host.applyDebugConversationState(
                    recalledDraft = RecalledQueuedDraft(
                        text = "请对比 iOS 与 Android 的展开态输入框、模型与权限胶囊以及上下文占用环",
                        attachmentParts = listOf(
                            AapContentPart.attachment("/tmp/ios_compare.png", "image/png", "ios_compare.png", 184_000),
                        ),
                    ),
                )
            }
            "queue" -> {
                debugForceScrollToBottom = true
                host.applyDebugConversationState(
                    queued = listOf(
                        AapQueuedMessage(
                            id = "q-1",
                            parts = listOf(
                                AapContentPart.text("顺便验证一下明暗模式下的鸿蒙黑体渲染与液态玻璃对比度"),
                                AapContentPart.attachment("/tmp/shot.png", "image/png", "shot.png", 120_000),
                            ),
                            createdAt = "2026-12-12T15:11:00Z",
                        ),
                        AapQueuedMessage(
                            id = "q-2",
                            parts = listOf(AapContentPart.text("跑完 :core:test 后再构建 Debug APK")),
                            createdAt = "2026-12-12T15:11:10Z",
                        ),
                    ),
                )
            }
            "todo" -> {
                debugForceScrollToBottom = true
                debugTodoExpanded = true
                host.applyDebugConversationState(
                    slots = listOf(
                        AapSlotSummary(
                            id = "todos",
                            kind = "checklist",
                            role = "checklist",
                            title = "任务清单",
                            status = "running",
                            updatedAt = "2026-12-12T15:11:00Z",
                            ext = mapOf(
                                "aap/checklist_done" to JsonPrimitive(2),
                                "aap/checklist_total" to JsonPrimitive(4),
                                "aap/checklist_active" to JsonPrimitive("构建并校验 Android Debug APK"),
                            ),
                        ),
                    ),
                    todoEntries = listOf(
                        AapChecklistEntry("t1", "同步最新 v3 契约并跑通 25 项核心单测", "completed"),
                        AapChecklistEntry("t2", "统一 Compose 与 WebView 鸿蒙黑体", "completed"),
                        AapChecklistEntry("t3", "构建并校验 Android Debug APK", "in_progress"),
                        AapChecklistEntry("t4", "在模拟器实测明暗主题与交互手感", "pending"),
                    ),
                )
            }
            "approval" -> {
                host.applyDebugConversationState(
                    toolItems = mapOf(
                        "tool-1" to buildJsonObject {
                            put("id", "tool-1")
                            put("type", "tool")
                            put("kind", "execute")
                            put(
                                "input",
                                buildJsonObject {
                                    put("command", "./gradlew :core:test :app:assembleDebug")
                                    put("cwd", "/Users/t4wefan/code/Agents-Anywhere/android-v3")
                                },
                            )
                        },
                    ),
                    interactions = listOf(
                        AapInteraction(
                            id = "int-demo-1",
                            role = "approval",
                            blocking = true,
                            title = "执行终端命令",
                            summary = "运行核心单元测试与 Debug 安装包编译验证",
                            itemId = "tool-1",
                            actions = listOf(
                                AapInteractionAction(id = "allow_once", label = "允许一次", kind = "button", tone = "accent"),
                                AapInteractionAction(id = "allow_always", label = "本会话始终允许", kind = "button"),
                                AapInteractionAction(id = "deny_once", label = "拒绝", kind = "button", tone = "danger"),
                            ),
                            createdAt = "2026-12-12T15:11:30Z",
                        ),
                    ),
                )
            }
            "approval_claude" -> {
                host.applyDebugConversationState(
                    toolItems = mapOf(
                        "tool-claude-1" to buildJsonObject {
                            put("id", "tool-claude-1")
                            put("type", "tool")
                            put("kind", "execute")
                            put(
                                "input",
                                buildJsonObject {
                                    put("command", "git status -sb && ./gradlew :core:test")
                                    put("cwd", "/Users/t4wefan/code/Agents-Anywhere/android-v3")
                                },
                            )
                        },
                    ),
                    interactions = listOf(
                        AapInteraction(
                            id = "int-claude-1",
                            role = "approval",
                            blocking = true,
                            title = "Bash",
                            summary = "检查工作区状态并运行核心单测",
                            itemId = "tool-claude-1",
                            actions = listOf(
                                AapInteractionAction(id = "allow", label = "Allow", kind = "button", tone = "accent"),
                                AapInteractionAction(id = "always_allow", label = "Always allow Bash(git status)", kind = "button"),
                                AapInteractionAction(id = "deny", label = "Deny", kind = "button", tone = "danger"),
                                AapInteractionAction(
                                    id = "deny_feedback",
                                    label = "Deny with feedback",
                                    kind = "text_input",
                                    placeholder = "Tell Claude what to do instead",
                                    submitLabel = "Deny with feedback",
                                ),
                            ),
                            createdAt = "2026-12-16T00:00:00Z",
                        ),
                    ),
                )
            }
            else -> buildDebugDemoExtraPatch(screen)?.let { patch ->
                patch.overlay?.let { host.setActiveOverlay(it) }
                patch.interactions?.let { host.applyDebugConversationState(interactions = it) }
            }
        }
        host.replayCurrentRouteToMain()
    }

    /**
     * Debug-only preview hook (`--es debug_update available|downloading|verifying|ready|store`)
     * for visual verification on the emulator. Strict no-op in Release builds (`!BuildConfig.DEBUG`).
     */
    fun applyDebugUpdatePreview(mode: String?, demoScreen: String? = null) {
        if (!BuildConfig.DEBUG || mode.isNullOrBlank()) return
        val key = mode.trim().lowercase()
        if (!debugDemoActive && host.authState !is AuthState.SignedIn) {
            applyDebugDemoScreen("chat")
        }
        debugDemoActive = true

        val sampleNotes = """
            ### 新增与改进
            • 支持 **Android** 商店外直装应用内自动下载、完整性与签名校验及一键覆盖安装
            • 侧边栏底部新增紧凑更新状态指示，实时展示下载进度环与安装就绪提醒
            • 在 `设置 › 关于` 中支持手动检查更新、自动下载与预览版更新通道开关

            ### 问题修复
            • 修复内嵌页面操作菜单在平板分栏模式下的锚点偏移问题
        """.trimIndent()

        val parsedCur = AppUpdateVersion.parse(BuildConfig.VERSION_NAME)
        val previewVersion = when {
            parsedCur == null -> "3.0.1"
            parsedCur.prerelease.size >= 2 && parsedCur.prerelease.last().all { it.isDigit() } -> {
                val nextNum = (parsedCur.prerelease.last().toIntOrNull() ?: 1) + 1
                val nextPre = (parsedCur.prerelease.dropLast(1) + nextNum.toString()).joinToString(".")
                "${parsedCur.release.joinToString(".")}-$nextPre"
            }
            parsedCur.prerelease.isNotEmpty() -> parsedCur.release.joinToString(".")
            else -> {
                val parts = parsedCur.release.toMutableList()
                while (parts.size < 3) parts.add(BigInteger.ZERO)
                parts[parts.lastIndex] = parts.last().add(BigInteger.ONE)
                parts.joinToString(".")
            }
        }
        val previewTotalBytes = 38_400_000L
        val now = System.currentTimeMillis()
        val baseState = AppUpdateState(
            currentVersion = BuildConfig.VERSION_NAME,
            channel = InstallChannel.DIRECT_APK,
            installerPackage = null,
            storeDisplayName = null,
            latestVersion = previewVersion,
            latestTag = "v$previewVersion",
            releaseDate = "2026-12-14T09:00:00Z",
            releaseNotes = sampleNotes,
            releasePageUrl = GitHubReleaseFeed.releasePageUrl("v$previewVersion"),
            apkUrl = GitHubReleaseFeed.apkDownloadUrl("v$previewVersion", previewVersion),
            expectedSha256 = "2".repeat(64),
            allowPrerelease = true,
            autoDownload = true,
            ignoredVersion = null,
            lastCheckedAtMs = now,
        )

        val previewState = when (key) {
            "available" -> baseState.copy(status = AppUpdateStatus.AVAILABLE, autoDownload = false)
            "package_unavailable" -> baseState.copy(status = AppUpdateStatus.PACKAGE_UNAVAILABLE, apkUrl = null, expectedSha256 = null)
            "downloading" -> baseState.copy(
                status = AppUpdateStatus.DOWNLOADING,
                downloadedBytes = 24_576_000L,
                totalBytes = previewTotalBytes,
                bytesPerSecond = 4_194_304L,
            )
            "verifying" -> baseState.copy(
                status = AppUpdateStatus.VERIFYING,
                downloadedBytes = previewTotalBytes,
                totalBytes = previewTotalBytes,
            )
            "ready" -> baseState.copy(
                status = AppUpdateStatus.READY,
                downloadedApkPath = AppUpdateManager.apkFileForVersion(app, previewVersion).absolutePath,
                downloadedBytes = previewTotalBytes,
                totalBytes = previewTotalBytes,
            )
            "permission" -> baseState.copy(
                status = AppUpdateStatus.READY,
                downloadedApkPath = AppUpdateManager.apkFileForVersion(app, previewVersion).absolutePath,
                downloadedBytes = previewTotalBytes,
                totalBytes = previewTotalBytes,
                awaitingInstallPermission = true,
            )
            "error" -> baseState.copy(
                status = AppUpdateStatus.ERROR,
                errorMessage = "下载安装包中断，请检查网络连接后重试。",
            )
            "store" -> baseState.copy(
                channel = InstallChannel.APP_STORE,
                installerPackage = "com.android.vending",
                storeDisplayName = "Google Play",
                storeWebUrlTemplate = "https://play.google.com/store/apps/details?id=%s",
                status = AppUpdateStatus.AVAILABLE,
                apkUrl = null,
                expectedSha256 = null,
            )
            else -> return
        }
        val keepHostScreenVisible = demoScreen in setOf("drawer", "sidebar", "settings", "settings_about")
        host.resetAppUpdateForDebugPreview(previewState, openSheet = !keepHostScreenVisible)
    }

    private fun buildDemoTrustStore(): TrustStore {
        val demoTrust = TrustStore(InMemorySecureStore(), "demo")
        val pub = Base64Url.encode(ByteArray(32) { (it + 7).toByte() })
        demoTrust.save(
            DeviceTrustRecord(
                deviceId = "dev-studio",
                devicePub = pub,
                requireE2ee = true,
                deviceNameHint = "Mac Studio · 加密",
            ),
        )
        return demoTrust
    }

    private fun applyCloudRelayedDemoScreen(screen: String) {
        val demoCloudRelayed = LanRelayedPeerEntry(
            peerDeviceId = "lan-gpu-cloud",
            name = "实验室 GPU 4090",
            deviceColor = "sky",
            platform = "linux",
            status = LanPeerConnectionStatus.ONLINE,
            relayHostDeviceId = "dev-mac",
            relayHostName = "MacBook Pro 16",
            relayHostOnline = true,
            allowRelay = true,
            viaCloud = true,
            activeEndpoint = "192.168.1.88:17420",
            activeEndpointKind = LanEndpointKind.LAN.wire,
        )
        host.applyDebugLanState(cloudRelayedByHost = mapOf("dev-mac" to listOf(demoCloudRelayed)))
        host.recomputeUnifiedDevices(false)
        when (screen) {
            "cloud_relayed_sidebar" -> {
                host.setDestination(PrimaryDestination.NewSession("lan-gpu-cloud"))
                host.setDrawerOpen(true)
            }
            "cloud_relayed_device" -> host.setDestination(PrimaryDestination.Device("lan-gpu-cloud"))
            "cloud_relayed_settings" -> {
                host.setDestination(PrimaryDestination.Device("lan-gpu-cloud"))
                host.setDeviceSettingsRequest(DeviceSettingsRequest("lan-gpu-cloud", DeviceSettingsSection.LAN_CONNECTION))
            }
            "cloud_host_lan_settings" -> {
                host.setDestination(PrimaryDestination.Device("dev-mac"))
                host.setDeviceSettingsRequest(DeviceSettingsRequest("dev-mac", DeviceSettingsSection.LAN_CONNECTION))
            }
        }
    }

    private fun applyLanDemoScreen(screen: String) {
        val demoDirect = LanPeerRecord(
            peerDeviceId = "lan-mac-studio",
            name = "Mac Studio · 办公室",
            deviceColor = "emerald",
            platform = "darwin",
            e2ePublicKey = Base64Url.encode(ByteArray(32) { (it + 11).toByte() }),
            endpoints = listOf(
                LanEndpoint("192.168.1.42", 17420, LanEndpointKind.LAN.wire, label = "Wi-Fi (en0)"),
                LanEndpoint("100.88.1.9", 17420, LanEndpointKind.VPN.wire, label = "Tailscale (utun4)"),
            ),
            lastGoodEndpoint = "192.168.1.42:17420",
            pinnedEndpoint = null,
            addedAt = "2026-12-15T08:00:00Z",
            lastConnectedAt = "2026-12-15T12:00:00Z",
        )
        val demoRelayed = LanRelayedPeerEntry(
            peerDeviceId = "lan-gpu-server",
            name = "GPU 训练机 4090",
            deviceColor = "blue",
            platform = "linux",
            status = LanPeerConnectionStatus.ONLINE,
            relayHostDeviceId = "lan-mac-studio",
            relayHostName = "Mac Studio · 办公室",
            relayHostOnline = true,
            activeEndpoint = "10.0.0.88:17420",
            activeEndpointKind = LanEndpointKind.LAN.wire,
        )
        host.setAuthStateForDebug(AuthState.SignedOut)
        host.applyDebugDevices(cloudDevices = emptyList())
        host.applyDebugLanState(
            lanOnlyMode = true,
            lanDirectPeers = listOf(demoDirect),
            lanRuntimeById = mapOf(
                "lan-mac-studio" to LanPeerRuntimeState(
                    status = LanPeerConnectionStatus.ONLINE,
                    activeEndpoint = demoDirect.endpoints.first(),
                    latencyMs = 4L,
                    relayEnabled = true,
                ),
            ),
            lanRelayedByHost = mapOf("lan-mac-studio" to listOf(demoRelayed)),
        )
        host.recomputeUnifiedDevices(false)
        when (screen) {
            "lan_only" -> {
                host.setDestination(PrimaryDestination.NewSession("lan-mac-studio"))
                host.setDrawerOpen(true)
            }
            "lan_add" -> {
                host.applyDebugLanState(
                    lanDirectPeers = emptyList(),
                    lanRelayedByHost = emptyMap(),
                    addLanFromSignIn = true,
                    addLanDeviceSheetOpen = true,
                )
                host.recomputeUnifiedDevices(false)
                host.setDestination(PrimaryDestination.NewSession())
            }
            "lan_empty" -> {
                host.applyDebugLanState(lanDirectPeers = emptyList(), lanRelayedByHost = emptyMap())
                host.recomputeUnifiedDevices(false)
                host.setDestination(PrimaryDestination.NewSession())
            }
            "lan_new_session" -> {
                host.setSplitSidebarOpen(false)
                host.setDestination(PrimaryDestination.NewSession("lan-mac-studio"))
            }
            "lan_app_settings" -> {
                host.setDestination(PrimaryDestination.NewSession("lan-mac-studio"))
                host.setSettingsOpen(true)
            }
            "lan_device_direct" -> host.setDestination(PrimaryDestination.Device("lan-mac-studio"))
            "lan_device_offline" -> {
                host.applyDebugLanState(
                    lanRuntimeById = mapOf(
                        "lan-mac-studio" to LanPeerRuntimeState(
                            status = LanPeerConnectionStatus.OFFLINE,
                            activeEndpoint = null,
                            lastError = "无法连接到 192.168.1.42:17420",
                        ),
                    ),
                )
                host.recomputeUnifiedDevices(false)
                host.setDestination(PrimaryDestination.Device("lan-mac-studio"))
            }
            "lan_device_relayed" -> host.setDestination(PrimaryDestination.Device("lan-gpu-server"))
            "lan_settings_direct" -> {
                host.setDestination(PrimaryDestination.Device("lan-mac-studio"))
                host.setDeviceSettingsRequest(DeviceSettingsRequest("lan-mac-studio", DeviceSettingsSection.GENERAL))
            }
            "lan_settings_direct_root" -> {
                host.setDestination(PrimaryDestination.Device("lan-mac-studio"))
                host.setDeviceSettingsRequest(DeviceSettingsRequest("lan-mac-studio", null))
            }
            "lan_settings_relayed" -> {
                host.setDestination(PrimaryDestination.Device("lan-gpu-server"))
                host.setDeviceSettingsRequest(DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.LAN_CONNECTION))
            }
            "lan_settings_relayed_general" -> {
                host.setDestination(PrimaryDestination.Device("lan-gpu-server"))
                host.setDeviceSettingsRequest(DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.GENERAL))
            }
        }
    }
}
