package dev.agentsanywhere.v3.debug

import dev.agentsanywhere.v3.i18n.l10n

import android.app.Application
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapCapabilityState
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.aap.AapUsageSummary
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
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
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.math.BigInteger

internal data class DemoLanFixtureSet(
    val directPeer: LanPeerRecord,
    val runtimeById: Map<String, LanPeerRuntimeState>,
    val relayedPeer: LanRelayedPeerEntry,
)

/**
 * Pure data builders for Debug-only AVD visual inspection (`BuildConfig.DEBUG` gated).
 * Kept isolated from production state orchestration so runtime stores stay free of demo payloads.
 */
internal object DebugDemoFixtures {
    fun baseDevices(): List<ListDevicesResponseDeviceRecord> = listOf(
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
            name = l10n("Mac Studio · 加密"),
            color = "violet",
            platform = "macos",
            connectorVersion = "3.0.0",
            modeHint = "encrypted",
            presence = "online",
            createdAt = "2026-12-01T00:00:00Z",
            lastSeenAt = "2026-12-12T15:00:00Z",
        ),
    )

    fun baseProjectsByDevice(): Map<String, List<SidebarProjectInput>> = mapOf(
        "dev-mac" to listOf(
            SidebarProjectInput(
                "p-aa",
                "/Users/t4wefan/code/Agents-Anywhere",
                "Agents-Anywhere",
                pinned = true,
                manual = true,
                updatedAt = "2026-12-12T14:00:00Z",
            ),
            SidebarProjectInput(
                "p-hidden",
                "/Users/t4wefan/code/legacy-poc",
                "legacy-poc",
                pinned = false,
                manual = true,
                archived = true,
                updatedAt = "2026-12-10T09:00:00Z",
            ),
        ),
    )

    fun baseSessions(): List<MergedSessionSummary> = listOf(
        MergedSessionSummary(
            id = "antigravity:s0",
            title = l10n("Android v3 全量图标与液态玻璃对齐"),
            agent = "antigravity",
            deviceId = "dev-mac",
            cwd = "/Users/t4wefan/code/Agents-Anywhere",
            state = "running",
            pinned = true,
            updatedAt = "2026-12-12T15:12:00Z",
        ),
        MergedSessionSummary(
            id = "claude:s1",
            title = l10n("对齐 iOS 液态玻璃输入框与排队条"),
            agent = "claude",
            deviceId = "dev-mac",
            cwd = "/Users/t4wefan/code/Agents-Anywhere",
            state = "running",
            pinned = true,
            updatedAt = "2026-12-12T15:10:00Z",
        ),
        MergedSessionSummary(
            id = "codex:s2",
            title = l10n("排查 Gradle 与 WebViewAssetLoader CSP"),
            agent = "codex",
            deviceId = "dev-mac",
            cwd = "/Users/t4wefan/code/Agents-Anywhere",
            state = "waiting",
            unread = true,
            updatedAt = "2026-12-12T14:20:00Z",
        ),
        MergedSessionSummary(
            id = "dsh:s3",
            title = l10n("临时分析 HarmonyOS Sans CJK 字体回退"),
            agent = "dsh",
            deviceId = "dev-mac",
            cwd = "/Users/t4wefan/Documents/Claude",
            state = "idle",
            updatedAt = "2026-12-12T12:00:00Z",
        ),
        MergedSessionSummary(
            id = "pi:s4",
            title = l10n("核对端到端加密 SAS 向量与隧道重试"),
            agent = "pi",
            deviceId = "dev-mac",
            cwd = "/Users/t4wefan/Documents/Claude",
            state = "idle",
            updatedAt = "2026-12-11T09:30:00Z",
        ),
        MergedSessionSummary(
            id = "codex:s-hidden",
            title = l10n("旧版原型日志分析（已隐藏）"),
            agent = "codex",
            deviceId = "dev-mac",
            cwd = "/Users/t4wefan/code/legacy-poc",
            state = "idle",
            archived = true,
            updatedAt = "2026-12-10T08:00:00Z",
        ),
    )

    fun activeSession(): AapSession = AapSession(
        id = "claude:s1",
        agent = AapAgentRef("claude", "Claude Code"),
        title = l10n("对齐 iOS 液态玻璃输入框与排队条"),
        cwd = "/Users/t4wefan/code/Agents-Anywhere",
        status = "running",
        createdAt = "2026-12-12T14:00:00Z",
        updatedAt = "2026-12-12T15:10:00Z",
        capabilities = mapOf(
            "send" to AapCapabilityState(true, true),
            "queue" to AapCapabilityState(true, true),
            "steer" to AapCapabilityState(true, true),
            "interrupt" to AapCapabilityState(true, true),
            "interact" to AapCapabilityState(true, true),
        ),
        selections = listOf(
            AapSelection(
                id = "model",
                kind = "single",
                role = "model",
                label = l10n("模型"),
                value = JsonPrimitive("claude-opus-4-6"),
                options = listOf(
                    AapSelectionOption("claude-opus-4-6", "Claude Opus 4.6"),
                    AapSelectionOption("claude-sonnet-4-6", "Claude Sonnet 4.6"),
                ),
            ),
            AapSelection(
                id = "effort",
                kind = "single",
                role = "effort",
                label = l10n("推理强度"),
                value = JsonPrimitive("high"),
                options = listOf(
                    AapSelectionOption("medium", l10n("中")),
                    AapSelectionOption("high", l10n("高")),
                ),
            ),
            AapSelection(
                id = "permission",
                kind = "single",
                role = "permission",
                label = l10n("权限模式"),
                value = JsonPrimitive("auto_edit"),
                options = listOf(
                    AapSelectionOption("ask", l10n("每次询问")),
                    AapSelectionOption("auto_edit", l10n("自动编辑")),
                    AapSelectionOption("full", l10n("完全自动")),
                ),
            ),
        ),
        usage = AapUsageSummary(contextUsedTokens = 64_000, contextLimitTokens = 200_000),
    )

    /**
     * Realistic AAP v0.1 snapshot so the real embedded Next.js Thread renders live turns
     * behind the Liquid Glass TopBar, ApprovalDock, QueuedMessageBar, and Composer.
     */
    fun activeSnapshotRaw(): JsonElement = buildJsonObject {
        put(
            "session",
            buildJsonObject {
                put("id", "claude:s1")
                put("agent", buildJsonObject { put("id", "claude"); put("title", "Claude Code") })
                put("title", l10n("对齐 iOS 液态玻璃输入框与排队条"))
                put("cwd", "/Users/t4wefan/code/Agents-Anywhere")
                put("branch", "feat/apk/android-v3-foundation")
                put("status", "running")
                put("created_at", "2026-12-12T14:00:00Z")
                put("updated_at", "2026-12-12T15:10:00Z")
                put("turn_count", 2)
            },
        )
        put("load", buildJsonObject { put("state", "ready") })
        put("epoch", "ep_demo_1")
        put("has_more", false)
        put("queued", JsonArray(emptyList()))
        put("interactions", JsonArray(emptyList()))
        put("slots", JsonArray(emptyList()))
        put(
            "turns",
            JsonArray(
                listOf(
                    buildJsonObject {
                        put("id", "turn_1")
                        put("seq", 1)
                        put("status", "completed")
                        put("started_at", "2026-12-12T14:58:00Z")
                        put("ended_at", "2026-12-12T14:59:10Z")
                        put(
                            "items",
                            JsonArray(
                                listOf(
                                    buildJsonObject {
                                        put("id", "item_u1")
                                        put("seq", 1)
                                        put("type", "user")
                                        put(
                                            "parts",
                                            JsonArray(
                                                listOf(
                                                    buildJsonObject {
                                                        put("type", "text")
                                                        put("text", l10n("请帮我把 Android v3 的液态玻璃交互、HarmonyOS Sans SC 字体和隧道防竞态机制全部对齐到最新 iOS v3。"))
                                                    },
                                                ),
                                            ),
                                        )
                                    },
                                    buildJsonObject {
                                        put("id", "item_th1")
                                        put("seq", 2)
                                        put("type", "thinking")
                                        put("text", l10n("正在核对 iOS v3 架构蓝图、WebViewAssetLoader 零 Base64 旁路与 Plan B 120Hz 输入框弹簧参数…"))
                                    },
                                    buildJsonObject {
                                        put("id", "item_t1")
                                        put("seq", 3)
                                        put("type", "tool")
                                        put("kind", "edit")
                                        put("title", l10n("编辑 android-v3/app/build.gradle.kts"))
                                        put("status", "completed")
                                        put("input", buildJsonObject { put("path", "android-v3/app/build.gradle.kts") })
                                        put("output", l10n("已配置 aapt2 ignoreAssetsPattern 保留 Next.js _next/ 静态块，并启用 HarmonyOS Sans SC 单份共享。"))
                                    },
                                    buildJsonObject {
                                        put("id", "item_m1")
                                        put("seq", 4)
                                        put("type", "message")
                                        put(
                                            "parts",
                                            JsonArray(
                                                listOf(
                                                    buildJsonObject {
                                                        put("type", "text")
                                                        put(
                                                            "text",
                                                            l10n("已完成 **Android v3** 核心链路与界面精修，与 `ios-v3` 保持高度一致：\n\n") +
                                                                l10n("- **单份鸿蒙黑体**：`HarmonyOS Sans SC` 通过本地 TTF 同时驱动 Compose 与 `WebViewAssetLoader /fonts/*`，正文与导航栏字形完全统一。\n") +
                                                                l10n("- **液态玻璃壳层**：顶栏、排队消息条与 Plan B 输入框保持一致的 `14dp` 边距、`24dp` 连续曲率圆角与临界阻尼形变动画。\n") +
                                                                l10n("- **隧道并发防竞态**：已按连接实例 ID 精确 `invalidate(ifMatching)` 并启用单飞建连，切后台再唤醒不再出现 `Client is closed`。\n\n") +
                                                                "```kotlin\n" +
                                                                "tunnelPool.withTunnel(deviceId) { tunnel ->\n" +
                                                                "    tunnel.sessions.watchSessions(summaryOnly = true)\n" +
                                                                "}\n" +
                                                                "```",
                                                        )
                                                    },
                                                ),
                                            ),
                                        )
                                    },
                                ),
                            ),
                        )
                    },
                ),
            ),
        )
    }

    fun cloudRelayedPeer(): LanRelayedPeerEntry = LanRelayedPeerEntry(
        peerDeviceId = "lan-gpu-cloud",
        name = l10n("实验室 GPU 4090"),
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

    fun lanOnlyFixtureSet(): DemoLanFixtureSet {
        val demoDirect = LanPeerRecord(
            peerDeviceId = "lan-mac-studio",
            name = l10n("Mac Studio · 办公室"),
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
            name = l10n("GPU 训练机 4090"),
            deviceColor = "blue",
            platform = "linux",
            status = LanPeerConnectionStatus.ONLINE,
            relayHostDeviceId = "lan-mac-studio",
            relayHostName = l10n("Mac Studio · 办公室"),
            relayHostOnline = true,
            activeEndpoint = "10.0.0.88:17420",
            activeEndpointKind = LanEndpointKind.LAN.wire,
        )
        return DemoLanFixtureSet(
            directPeer = demoDirect,
            runtimeById = mapOf(
                "lan-mac-studio" to LanPeerRuntimeState(
                    status = LanPeerConnectionStatus.ONLINE,
                    activeEndpoint = demoDirect.endpoints.first(),
                    latencyMs = 4L,
                    relayEnabled = true,
                ),
            ),
            relayedPeer = demoRelayed,
        )
    }

    fun pairedStudioTrustStore(): TrustStore {
        val demoTrust = TrustStore(InMemorySecureStore(), "demo")
        val pub = Base64Url.encode(ByteArray(32) { (it + 7).toByte() })
        demoTrust.save(
            DeviceTrustRecord(
                deviceId = "dev-studio",
                devicePub = pub,
                requireE2ee = true,
                deviceNameHint = l10n("Mac Studio · 加密"),
            ),
        )
        return demoTrust
    }

    fun sasChallenge(): SasPairingChallenge = SasPairingChallenge(
        pairingId = "pair-demo",
        deviceId = "dev-studio",
        devicePub = "demoPub",
        sasCode = "7K4M-9P2Q",
        fingerprint = "A3F9:1C0E:88B2:44D1",
        expiresAt = "2026-12-13T03:00:00Z",
    )

    fun queuedMessages(): List<AapQueuedMessage> = listOf(
        AapQueuedMessage(
            id = "q-1",
            parts = listOf(
                AapContentPart.text(l10n("顺便验证一下明暗模式下的鸿蒙黑体渲染与液态玻璃对比度")),
                AapContentPart.attachment("/tmp/shot.png", "image/png", "shot.png", 120_000),
            ),
            createdAt = "2026-12-12T15:11:00Z",
        ),
        AapQueuedMessage(
            id = "q-2",
            parts = listOf(AapContentPart.text(l10n("跑完 :core:test 后再构建 Debug APK"))),
            createdAt = "2026-12-12T15:11:10Z",
        ),
    )

    fun todoSlotAndEntries(): Pair<List<AapSlotSummary>, List<AapChecklistEntry>> =
        listOf(
            AapSlotSummary(
                id = "todos",
                kind = "checklist",
                role = "checklist",
                title = l10n("任务清单"),
                status = "running",
                updatedAt = "2026-12-12T15:11:00Z",
                ext = mapOf(
                    "aap/checklist_done" to JsonPrimitive(2),
                    "aap/checklist_total" to JsonPrimitive(4),
                    "aap/checklist_active" to JsonPrimitive(l10n("构建并校验 Android Debug APK")),
                ),
            ),
        ) to listOf(
            AapChecklistEntry("t1", l10n("同步最新 v3 契约并跑通 25 项核心单测"), "completed"),
            AapChecklistEntry("t2", l10n("统一 Compose 与 WebView 鸿蒙黑体"), "completed"),
            AapChecklistEntry("t3", l10n("构建并校验 Android Debug APK"), "in_progress"),
            AapChecklistEntry("t4", l10n("在模拟器实测明暗主题与交互手感"), "pending"),
        )

    fun genericApprovalFixture(): Pair<Map<String, JsonElement>, List<AapInteraction>> =
        mapOf(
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
        ) to listOf(
            AapInteraction(
                id = "int-demo-1",
                role = "approval",
                blocking = true,
                title = l10n("执行终端命令"),
                summary = l10n("运行核心单元测试与 Debug 安装包编译验证"),
                itemId = "tool-1",
                actions = listOf(
                    AapInteractionAction(id = "allow_once", label = l10n("允许一次"), kind = "button", tone = "accent"),
                    AapInteractionAction(id = "allow_always", label = l10n("本会话始终允许"), kind = "button"),
                    AapInteractionAction(id = "deny_once", label = l10n("拒绝"), kind = "button", tone = "danger"),
                ),
                createdAt = "2026-12-12T15:11:30Z",
            ),
        )

    fun claudeApprovalFixture(): Pair<Map<String, JsonElement>, List<AapInteraction>> =
        mapOf(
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
        ) to listOf(
            AapInteraction(
                id = "int-claude-1",
                role = "approval",
                blocking = true,
                title = "Bash",
                summary = l10n("检查工作区状态并运行核心单测"),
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
        )

    fun buildUpdatePreviewState(app: Application, modeKey: String): AppUpdateState? {
        val sampleNotes = l10n("""
            ### 新增与改进
            • 支持 **Android** 商店外直装应用内自动下载、完整性与签名校验及一键覆盖安装
            • 侧边栏底部新增紧凑更新状态指示，实时展示下载进度环与安装就绪提醒
            • 在 `设置 › 关于` 中支持手动检查更新、自动下载与预览版更新通道开关

            ### 问题修复
            • 修复内嵌页面操作菜单在平板分栏模式下的锚点偏移问题
        """).trimIndent()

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
            lastCheckedAtMs = System.currentTimeMillis(),
        )

        return when (modeKey) {
            "available" -> baseState.copy(
                status = AppUpdateStatus.AVAILABLE,
                autoDownload = false,
            )
            "package_unavailable" -> baseState.copy(
                status = AppUpdateStatus.PACKAGE_UNAVAILABLE,
                apkUrl = null,
                expectedSha256 = null,
            )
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
                errorMessage = l10n("下载安装包中断，请检查网络连接后重试。"),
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
            else -> null
        }
    }
}
