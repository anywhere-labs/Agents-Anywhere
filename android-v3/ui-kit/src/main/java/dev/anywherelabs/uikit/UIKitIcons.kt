package dev.anywherelabs.uikit

import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.dp

/**
 * Host-injectable icon resolver so `:ui-kit` stays decoupled from application icon registries.
 * Built-in core chrome vectors are always available as fallback even without a host resolver.
 */
fun interface SymbolResolver {
    fun resolve(name: String): ImageVector?
}

val LocalSymbolResolver = staticCompositionLocalOf<SymbolResolver?> { null }

/** Minimal standalone chrome vectors built into `:ui-kit` (close, back, chevrons, check, search, share, alert shield). */
internal object UIKitBuiltinIcons {
    private val cache = mutableMapOf<String, ImageVector>()

    fun getOrNull(name: String): ImageVector? {
        val canonical = when (name) {
            "xmark" -> "X"
            "chevron.left" -> "BackChevron"
            "chevron.right" -> "ChevronRight"
            "chevron.down" -> "ChevronDown"
            "checkmark" -> "Check"
            "magnifyingglass" -> "Search"
            "square.and.arrow.up", "Share" -> "Share"
            else -> name
        }
        cache[canonical]?.let { return it }
        val built = when (canonical) {
            "X" -> strokeIcon("X", 2f, "M18 6 6 18", "m6 6 12 12")
            "BackChevron" -> strokeIcon("BackChevron", 2.25f, "M14.6 4.8 L7.4 12.0 L14.6 19.2")
            "ChevronRight" -> strokeIcon("ChevronRight", 2f, "m9 18 6-6-6-6")
            "ChevronDown" -> strokeIcon("ChevronDown", 2f, "m6 9 6 6 6-6")
            "Check" -> strokeIcon("Check", 2f, "M20 6 9 17l-5-5")
            "Search" -> strokeIcon(
                "Search",
                2f,
                "M11 3a8 8 0 1 0 0 16 8 8 0 0 0 0-16z",
                "m21 21-4.3-4.3",
            )
            "Share" -> strokeIcon(
                "Share",
                2f,
                "M12 3v12",
                "m8 7 4-4 4 4",
                "M4 13v6a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6",
            )
            "ShieldAlert" -> strokeIcon(
                "ShieldAlert",
                2f,
                "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
                "M12 8v4",
                "M12 16h.01",
            )
            else -> null
        } ?: return null
        cache[canonical] = built
        return built
    }

    private fun strokeIcon(name: String, strokeWidth: Float, vararg paths: String): ImageVector {
        val builder = ImageVector.Builder(
            name = name,
            defaultWidth = 24.dp,
            defaultHeight = 24.dp,
            viewportWidth = 24f,
            viewportHeight = 24f,
        )
        for (d in paths) {
            builder.addPath(
                pathData = PathParser().parsePathString(d).toNodes(),
                stroke = SolidColor(Color.Black),
                strokeLineWidth = strokeWidth,
                strokeLineCap = StrokeCap.Round,
                strokeLineJoin = StrokeJoin.Round,
            )
        }
        return builder.build()
    }
}
