package dev.agentsanywhere.v3.push

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import dev.agentsanywhere.v3.core.push.NotificationIconSpec
import dev.agentsanywhere.v3.design.AAIcons
import dev.agentsanywhere.v3.design.drawInto

/**
 * Rasterizes the Web/Desktop/iOS-identical notification icon (`#18181b` rounded tile + Agent mark
 * + bottom-right 8-color semantic device dot, or `>_` fallback for encrypted devices) into a
 * 128×128 ARGB_8888 [Bitmap] for Android notifications & Live Updates.
 */
object NotificationIconBitmapRenderer {
    private const val SIZE_PX = 128
    private const val TILE_BG = 0xFF18181B.toInt()
    private const val MARK_FG = 0xFFF4F4F5.toInt()

    fun render(spec: NotificationIconSpec): Bitmap {
        val bmp = Bitmap.createBitmap(SIZE_PX, SIZE_PX, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val s = SIZE_PX.toFloat()

        // 1. Dark squircle-like rounded background tile
        val tilePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = TILE_BG }
        val tileRect = RectF(4f, 4f, s - 4f, s - 4f)
        canvas.drawRoundRect(tileRect, s * 0.24f, s * 0.24f, tilePaint)

        // Subtle inner rim for dark notification shades
        val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 2f
            color = Color.argb(38, 255, 255, 255)
        }
        canvas.drawRoundRect(tileRect, s * 0.24f, s * 0.24f, strokePaint)

        // 2. Center Agent glyph (strictly `>_` fallback when agent is null / encrypted device)
        val glyph = resolveGlyph(spec)
        val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = MARK_FG
            textAlign = Paint.Align.CENTER
            textSize = if (glyph.length >= 2) s * 0.34f else s * 0.44f
            typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
        }
        val fm = textPaint.fontMetrics
        val baseline = s * 0.5f - (fm.ascent + fm.descent) / 2f
        canvas.drawText(glyph, s * 0.5f, baseline, textPaint)

        // 3. Bottom-right 8-color semantic device dot with dark halo ring
        val dotColor = spec.resolvedColor
        if (dotColor != null) {
            val dotRadius = s * 0.145f
            val cx = s - dotRadius - 8f
            val cy = s - dotRadius - 8f
            val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = TILE_BG }
            canvas.drawCircle(cx, cy, dotRadius + 4.5f, ringPaint)
            val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = dotColor.argb }
            canvas.drawCircle(cx, cy, dotRadius, fillPaint)
        }

        return bmp
    }

    private fun resolveGlyph(spec: NotificationIconSpec): String {
        if (spec.isOrches) return "OR"
        val raw = spec.agent?.trim()?.lowercase().orEmpty()
        return when {
            raw.contains("claude") -> "C"
            raw.contains("codex") || raw.contains("openai") -> "CX"
            raw.contains("deepseek") || raw == "dsh" -> "DS"
            raw.contains("gemini") || raw.contains("antigravity") -> "G"
            raw.contains("cursor") -> "CU"
            raw.contains("copilot") -> "CP"
            raw.contains("qwen") -> "QW"
            raw.contains("kimi") -> "KM"
            raw.contains("codebuddy") || raw == "cbc" -> "CB"
            raw.contains("workbuddy") || raw == "wb" -> "WB"
            raw.isNotEmpty() -> raw.take(2).uppercase()
            else -> ">_"
        }
    }

    /**
     * Live Update / 流体云 icon: the Agent's real logo (the same mark as the app header) in white
     * on the dark tile, without the device dot — the device is named in the text instead.
     * Falls back to [render]'s letter glyph for Agents without a logo.
     */
    fun renderAgentLogo(spec: NotificationIconSpec): Bitmap {
        val agent = spec.agent?.trim().orEmpty()
        if (agent.isEmpty() || spec.isOrches) return render(spec.copy(deviceColor = null, deviceId = null))
        val bmp = Bitmap.createBitmap(SIZE_PX, SIZE_PX, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val s = SIZE_PX.toFloat()
        val tileRect = RectF(4f, 4f, s - 4f, s - 4f)
        canvas.drawRoundRect(tileRect, s * 0.24f, s * 0.24f, Paint(Paint.ANTI_ALIAS_FLAG).apply { color = TILE_BG })
        val inset = s * 0.24f
        val drawn = AAIcons.drawInto(
            dev.agentsanywhere.v3.design.resolveAgentIconName(agent),
            canvas,
            RectF(inset, inset, s - inset, s - inset),
            MARK_FG,
        )
        return if (drawn) bmp else render(spec.copy(deviceColor = null, deviceId = null))
    }
}
