package dev.agentsanywhere.v3

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.util.Base64
import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapCapabilityState
import dev.agentsanywhere.v3.core.aap.AapFormField
import dev.agentsanywhere.v3.core.aap.AapFormFieldInput
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapUsageSummary
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream

internal data class DebugDemoExtraPatch(
    val overlay: ActiveNativeOverlay? = null,
    val interactions: List<AapInteraction>? = null,
)

/**
 * Debug-only extra demo screen fixtures for AVD visual verification (`BuildConfig.DEBUG` gated).
 * Kept out of `AppState.kt` to avoid inflating the main state class.
 */
internal fun buildDebugDemoExtraPatch(screen: String): DebugDemoExtraPatch? {
    if (!BuildConfig.DEBUG) return null
    return when (screen) {
        "image_viewer" -> DebugDemoExtraPatch(
            overlay = ActiveNativeOverlay.ImageViewer(
                title = "liquid_glass_preview.png",
                dataBase64 = buildSamplePreviewPngBase64(),
                path = null,
                deviceId = null,
            ),
        )
        "approval_oauth" -> DebugDemoExtraPatch(
            interactions = listOf(
                AapInteraction(
                    id = "int-oauth-demo",
                    role = "auth",
                    blocking = true,
                    title = "连接 GitHub 账号以继续",
                    summary = "将在浏览器中打开授权页面，完成后返回此页面确认即可继续执行。",
                    actions = listOf(
                        AapInteractionAction(
                            id = "oauth_open",
                            kind = "open_url",
                            label = "打开 GitHub 授权页面",
                            url = "https://github.com/login/oauth/authorize?client_id=demo",
                            confirmLabel = "我已完成授权",
                        ),
                        AapInteractionAction(
                            id = "cancel",
                            kind = "button",
                            label = "Cancel",
                            tone = "danger",
                        ),
                    ),
                    createdAt = "2026-12-17T08:00:00Z",
                ),
            ),
        )
        "approval_secret" -> DebugDemoExtraPatch(
            interactions = listOf(
                AapInteraction(
                    id = "int-secret-demo",
                    role = "question",
                    blocking = true,
                    title = "提供构建凭据",
                    summary = "请填写部署所需的密钥，输入内容将自动隐藏保护。",
                    actions = listOf(
                        AapInteractionAction(
                            id = "submit_secret",
                            kind = "form",
                            label = "提交凭据",
                            submitLabel = "发送回答",
                            fields = listOf(
                                AapFormField(
                                    id = "deploy_token",
                                    label = "访问密钥",
                                    required = true,
                                    input = AapFormFieldInput(
                                        type = "text",
                                        placeholder = "输入访问密钥…",
                                        secret = true,
                                    ),
                                ),
                            ),
                        ),
                        AapInteractionAction(
                            id = "decline",
                            kind = "button",
                            label = "Decline",
                            tone = "danger",
                        ),
                    ),
                    createdAt = "2026-12-17T08:00:00Z",
                ),
            ),
        )
        else -> null
    }
}

private fun buildSamplePreviewPngBase64(): String {
    val bmp = Bitmap.createBitmap(480, 320, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        shader = LinearGradient(0f, 0f, 480f, 320f, 0xFF1E1E22.toInt(), 0xFF3A3A44.toInt(), Shader.TileMode.CLAMP)
    }
    canvas.drawRect(0f, 0f, 480f, 320f, bgPaint)
    val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFECECF2.toInt() }
    canvas.drawRoundRect(56f, 64f, 424f, 256f, 28f, 28f, cardPaint)
    val barPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFF171717.toInt() }
    canvas.drawRoundRect(92f, 108f, 312f, 132f, 12f, 12f, barPaint)
    val subPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFF71717A.toInt() }
    canvas.drawRoundRect(92f, 152f, 380f, 170f, 9f, 9f, subPaint)
    canvas.drawRoundRect(92f, 184f, 260f, 202f, 9f, 9f, subPaint)
    val out = ByteArrayOutputStream()
    bmp.compress(Bitmap.CompressFormat.PNG, 95, out)
    bmp.recycle()
    return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
}

internal fun buildDefaultDemoSession(): AapSession = AapSession(
    id = "claude:s1",
    agent = AapAgentRef("claude", "Claude Code"),
    title = "对齐 iOS 液态玻璃输入框与排队条",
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
            label = "模型",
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
            label = "推理强度",
            value = JsonPrimitive("high"),
            options = listOf(
                AapSelectionOption("medium", "中"),
                AapSelectionOption("high", "高"),
            ),
        ),
        AapSelection(
            id = "permission",
            kind = "single",
            role = "permission",
            label = "权限模式",
            value = JsonPrimitive("auto_edit"),
            options = listOf(
                AapSelectionOption("ask", "每次询问"),
                AapSelectionOption("auto_edit", "自动编辑"),
                AapSelectionOption("full", "完全自动"),
            ),
        ),
    ),
    usage = AapUsageSummary(contextUsedTokens = 64_000, contextLimitTokens = 200_000),
)

internal fun buildDefaultDemoSnapshot(): JsonElement = buildJsonObject {
    put(
        "session",
        buildJsonObject {
            put("id", "claude:s1")
            put("agent", buildJsonObject { put("id", "claude"); put("title", "Claude Code") })
            put("title", "对齐 iOS 液态玻璃输入框与排队条")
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
                                                    put("text", "请帮我把 Android v3 的液态玻璃交互、HarmonyOS Sans SC 字体和隧道防竞态机制全部对齐到最新 iOS v3。")
                                                },
                                            ),
                                        ),
                                    )
                                },
                                buildJsonObject {
                                    put("id", "item_th1")
                                    put("seq", 2)
                                    put("type", "thinking")
                                    put("text", "正在核对 iOS v3 架构蓝图、WebViewAssetLoader 零 Base64 旁路与 Plan B 120Hz 输入框弹簧参数…")
                                },
                                buildJsonObject {
                                    put("id", "item_t1")
                                    put("seq", 3)
                                    put("type", "tool")
                                    put("kind", "edit")
                                    put("title", "编辑 android-v3/app/build.gradle.kts")
                                    put("status", "completed")
                                    put("input", buildJsonObject { put("path", "android-v3/app/build.gradle.kts") })
                                    put("output", "已配置 aapt2 ignoreAssetsPattern 保留 Next.js _next/ 静态块，并启用 HarmonyOS Sans SC 单份共享。")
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
                                                        "已完成 **Android v3** 核心链路与界面精修，与 `ios-v3` 保持高度一致：\n\n" +
                                                            "- **单份鸿蒙黑体**：`HarmonyOS Sans SC` 通过本地 TTF 同时驱动 Compose 与 `WebViewAssetLoader /fonts/*`，正文与导航栏字形完全统一。\n" +
                                                            "- **液态玻璃壳层**：顶栏、排队消息条与 Plan B 输入框保持一致的 `14dp` 边距、`24dp` 连续曲率圆角与临界阻尼形变动画。\n" +
                                                            "- **隧道并发防竞态**：已按连接实例 ID 精确 `invalidate(ifMatching)` 并启用单飞建连，切后台再唤醒不再出现 `Client is closed`。\n\n" +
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
