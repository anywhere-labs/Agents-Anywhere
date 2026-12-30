package dev.agentsanywhere.v3

import dev.agentsanywhere.v3.i18n.l10n

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.util.Base64
import dev.agentsanywhere.v3.core.aap.AapFormField
import dev.agentsanywhere.v3.core.aap.AapFormFieldInput
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import java.io.ByteArrayOutputStream

internal data class DebugDemoExtraPatch(
    val overlay: ActiveNativeOverlay? = null,
    val interactions: List<AapInteraction>? = null,
)

/**
 * Debug-only extra demo screen fixtures for AVD visual verification (`BuildConfig.DEBUG` gated).
 * Kept out of [AppShellAssembly] to keep the process assembly root minimal.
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
                    title = l10n("连接 GitHub 账号以继续"),
                    summary = l10n("将在浏览器中打开授权页面，完成后返回此页面确认即可继续执行。"),
                    actions = listOf(
                        AapInteractionAction(
                            id = "oauth_open",
                            kind = "open_url",
                            label = l10n("打开 GitHub 授权页面"),
                            url = "https://github.com/login/oauth/authorize?client_id=demo",
                            confirmLabel = l10n("我已完成授权"),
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
                    title = l10n("提供构建凭据"),
                    summary = l10n("请填写部署所需的密钥，输入内容将自动隐藏保护。"),
                    actions = listOf(
                        AapInteractionAction(
                            id = "submit_secret",
                            kind = "form",
                            label = l10n("提交凭据"),
                            submitLabel = l10n("发送回答"),
                            fields = listOf(
                                AapFormField(
                                    id = "deploy_token",
                                    label = l10n("访问密钥"),
                                    required = true,
                                    input = AapFormFieldInput(
                                        type = "text",
                                        placeholder = l10n("输入访问密钥…"),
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
