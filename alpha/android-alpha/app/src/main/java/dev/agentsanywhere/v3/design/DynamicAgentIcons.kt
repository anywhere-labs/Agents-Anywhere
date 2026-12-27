package dev.agentsanywhere.v3.design

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.graphics.vector.group
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.services.AgentMarkData

/**
 * Compiles validated dynamic third-party plugin [AgentMarkData] payloads into cached monochrome
 * Compose [ImageVector]s (supporting `d`, `evenOdd`, `stroke`, `opacity`, and arbitrary `viewBox`
 * origins) without touching the frozen `AAIcons.kt` ceiling.
 */
object DynamicAgentIcons {
    private const val MAX_CACHE_ENTRIES = 128
    private val lock = Any()
    private val cache = object : LinkedHashMap<String, ImageVector>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, ImageVector>?): Boolean =
            size > MAX_CACHE_ENTRIES
    }

    fun resolveImageVector(mark: AgentMarkData, cacheKey: String? = null): ImageVector? {
        val key = cacheKey?.takeIf { it.isNotEmpty() }
            ?: "${mark.viewBox}|${mark.shapes.joinToString(";") { "${it.d}:${it.evenOdd}:${it.stroke}:${it.opacity}" }}"
        synchronized(lock) {
            cache[key]?.let { return it }
        }
        val compiled = compile(mark) ?: return null
        synchronized(lock) {
            cache[key] = compiled
        }
        return compiled
    }

    private fun compile(mark: AgentMarkData): ImageVector? = runCatching {
        if (mark.viewBoxWidth <= 0f || mark.viewBoxHeight <= 0f || mark.shapes.isEmpty()) return null
        val side = maxOf(mark.viewBoxWidth, mark.viewBoxHeight)
        val builder = ImageVector.Builder(
            name = "DynamicAgentMark",
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = side,
            viewportHeight = side,
        )
        builder.group(
            translationX = (side - mark.viewBoxWidth) * 0.5f - mark.viewBoxX,
            translationY = (side - mark.viewBoxHeight) * 0.5f - mark.viewBoxY,
        ) {
            for (shape in mark.shapes) {
                val nodes = PathParser().parsePathString(shape.d).toNodes()
                if (nodes.isEmpty()) continue
                val strokeWidth = shape.stroke
                if (strokeWidth != null) {
                    addPath(
                        pathData = nodes,
                        pathFillType = if (shape.evenOdd) PathFillType.EvenOdd else PathFillType.NonZero,
                        fill = null,
                        stroke = SolidColor(Color.Black),
                        strokeAlpha = shape.opacity,
                        strokeLineWidth = strokeWidth,
                        strokeLineCap = StrokeCap.Round,
                        strokeLineJoin = StrokeJoin.Round,
                    )
                } else {
                    addPath(
                        pathData = nodes,
                        pathFillType = if (shape.evenOdd) PathFillType.EvenOdd else PathFillType.NonZero,
                        fill = SolidColor(Color.Black),
                        fillAlpha = shape.opacity,
                    )
                }
            }
        }
        builder.build()
    }.getOrNull()

    internal fun clearCacheForTests() {
        synchronized(lock) {
            cache.clear()
        }
    }
}
