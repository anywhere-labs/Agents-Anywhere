package dev.agentsanywhere.v3.design

import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.core.graphics.PathParser

/**
 * Draws icon [name] (e.g. `AgentClaudeCode`) in [color], fitted into [bounds] of [canvas]
 * keeping its aspect ratio. For bitmaps outside Compose (notification icons). Returns `false`
 * when there is no such icon.
 */
fun AAIcons.drawInto(name: String, canvas: Canvas, bounds: RectF, color: Int): Boolean {
    val spec = specs[name] ?: return false
    val scale = minOf(bounds.width() / spec.w, bounds.height() / spec.h)
    val matrix = Matrix().apply {
        setTranslate(-spec.minX, -spec.minY)
        postScale(scale, scale)
        postTranslate(
            bounds.left + (bounds.width() - spec.w * scale) / 2f,
            bounds.top + (bounds.height() - spec.h * scale) / 2f,
        )
    }
    for (p in spec.paths) {
        val path = runCatching { PathParser.createPathFromPathData(p.d) }.getOrNull() ?: continue
        path.fillType = if (p.evenOdd) Path.FillType.EVEN_ODD else Path.FillType.WINDING
        path.transform(matrix)
        val alpha = (p.alpha * 255).toInt().coerceIn(0, 255)
        if (p.fill) {
            canvas.drawPath(
                path,
                Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    this.color = color
                    this.alpha = alpha
                    style = Paint.Style.FILL
                },
            )
        }
        if (p.stroke) {
            canvas.drawPath(
                path,
                Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    this.color = color
                    this.alpha = alpha
                    style = Paint.Style.STROKE
                    strokeWidth = (p.strokeWidth ?: spec.strokeWidth) * scale
                    strokeCap = when (spec.cap) {
                        StrokeCap.Round -> Paint.Cap.ROUND
                        StrokeCap.Square -> Paint.Cap.SQUARE
                        else -> Paint.Cap.BUTT
                    }
                    strokeJoin = when (spec.join) {
                        StrokeJoin.Round -> Paint.Join.ROUND
                        StrokeJoin.Bevel -> Paint.Join.BEVEL
                        else -> Paint.Join.MITER
                    }
                },
            )
        }
    }
    return true
}
