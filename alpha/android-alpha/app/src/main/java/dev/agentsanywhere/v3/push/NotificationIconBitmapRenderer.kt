package dev.agentsanywhere.v3.push

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import androidx.core.graphics.PathParser
import dev.agentsanywhere.v3.core.push.NotificationIconSpec
import dev.agentsanywhere.v3.core.services.AgentMarkData
import dev.agentsanywhere.v3.core.services.AgentMarkShapeData
import dev.agentsanywhere.v3.core.services.DynamicAgentMarkStore
import dev.agentsanywhere.v3.data.AndroidFileCacheStorageService
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.roundToInt

/**
 * Rasterizes the Web/Desktop/iOS-identical notification icon (`#18181b` rounded tile + Agent mark
 * + bottom-right 16-color semantic device dot, or `>_` fallback for encrypted devices) into a
 * 128×128 ARGB_8888 [Bitmap] for Android notifications & Live Updates.
 *
 * When a dynamic third-party plugin [AgentMarkData] is cached in [DynamicAgentMarkStore] (or on
 * disk during a cold-process push wakeup), renders its monochrome SVG vector shapes directly onto
 * the Android [Canvas] (supporting `d`, `evenOdd`, `stroke`, `opacity`, and aspect-fit centering)
 * before falling back to the monogram glyph.
 */
object NotificationIconBitmapRenderer {
    private const val SIZE_PX = 128
    private const val TILE_BG = 0xFF18181B.toInt()
    private const val MARK_FG = 0xFFF4F4F5.toInt()
    private val coldHydratedFromDisk = AtomicBoolean(false)

    fun render(spec: NotificationIconSpec, context: Context? = null): Bitmap {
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

        // 2. Center Agent vector mark (when cached) or monogram glyph (`>_` for encrypted / unknown)
        val dynamicMark = resolveDynamicMark(spec, context)
        val renderedVector = dynamicMark != null && drawVectorMark(
            canvas = canvas,
            mark = dynamicMark,
            targetRect = RectF(30f, 30f, 98f, 98f),
            fgColor = MARK_FG,
        )
        if (!renderedVector) {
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
        }

        // 3. Bottom-right semantic device dot with dark halo ring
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

    private fun resolveDynamicMark(spec: NotificationIconSpec, context: Context?): AgentMarkData? {
        if (spec.isOrches || spec.agent.isNullOrBlank()) return null
        val store = DynamicAgentMarkStore.shared
        store.resolveMark(spec.agent, deviceId = spec.deviceId)?.let { return it }
        if (context != null && coldHydratedFromDisk.compareAndSet(false, true)) {
            runCatching {
                val disk = AndroidFileCacheStorageService(context.applicationContext)
                val bytes = disk.readBytes(
                    DynamicAgentMarkStore.DEFAULT_NAMESPACE,
                    DynamicAgentMarkStore.DEFAULT_CACHE_KEY,
                )
                if (bytes != null) {
                    store.importSnapshotBytes(bytes)
                }
            }
            return store.resolveMark(spec.agent, deviceId = spec.deviceId)
        }
        return null
    }

    internal fun drawVectorMark(
        canvas: Canvas,
        mark: AgentMarkData,
        targetRect: RectF,
        fgColor: Int,
    ): Boolean {
        if (mark.viewBoxWidth <= 0f || mark.viewBoxHeight <= 0f || mark.shapes.isEmpty()) return false
        val parsed = ArrayList<Pair<AgentMarkShapeData, Path>>(mark.shapes.size)
        for (shape in mark.shapes) {
            val path = runCatching { PathParser.createPathFromPathData(shape.d) }.getOrNull() ?: continue
            path.fillType = if (shape.evenOdd) Path.FillType.EVEN_ODD else Path.FillType.WINDING
            parsed.add(shape to path)
        }
        if (parsed.isEmpty()) return false

        val scale = minOf(targetRect.width() / mark.viewBoxWidth, targetRect.height() / mark.viewBoxHeight)
        if (!scale.isFinite() || scale <= 0f) return false
        val drawW = mark.viewBoxWidth * scale
        val drawH = mark.viewBoxHeight * scale
        val dx = targetRect.left + (targetRect.width() - drawW) * 0.5f - mark.viewBoxX * scale
        val dy = targetRect.top + (targetRect.height() - drawH) * 0.5f - mark.viewBoxY * scale

        canvas.save()
        try {
            canvas.translate(dx, dy)
            canvas.scale(scale, scale)
            for ((shape, path) in parsed) {
                val alpha = (shape.opacity * 255f).roundToInt().coerceIn(0, 255)
                val sw = shape.stroke
                val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    color = fgColor
                    this.alpha = alpha
                    if (sw != null) {
                        style = Paint.Style.STROKE
                        strokeWidth = sw
                        strokeCap = Paint.Cap.ROUND
                        strokeJoin = Paint.Join.ROUND
                    } else {
                        style = Paint.Style.FILL
                    }
                }
                canvas.drawPath(path, paint)
            }
        } finally {
            canvas.restore()
        }
        return true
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
}
