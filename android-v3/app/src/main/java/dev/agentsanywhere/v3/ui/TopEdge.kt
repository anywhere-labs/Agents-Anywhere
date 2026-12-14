package dev.agentsanywhere.v3.ui

import com.kyant.backdrop.effects.blur
import com.kyant.backdrop.effects.runtimeShaderEffect
import com.kyant.backdrop.drawBackdrop
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.draw.drawWithContent
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import com.kyant.backdrop.backdrops.layerBackdrop
import androidx.compose.runtime.CompositionLocalProvider
import android.os.Build
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AAMotion
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCapsule
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassToolbarGroup
import dev.agentsanywhere.v3.design.GlassToolbarAction
import dev.agentsanywhere.v3.design.GlassMode
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.MenuItem
import dev.agentsanywhere.v3.design.MenuRequest
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.iosSpring
import dev.agentsanywhere.v3.design.pressable
import kotlinx.coroutines.delay

/**
 * Progressive top-edge blur + Web-aligned continuous ease-out scrim spanning the ENTIRE height
 * from the bottom of the fade band (`y = start`, 0%) evenly up to the very top edge of the
 * screen (`y = 0`, 100%) — including through the status bar with NO flat opaque slab:
 * - Blur (Android 13+ AGSL separable variable Gaussian): continuous `pow(x, 1.85)` curve
 *   (`x = 1 - y / h`) starting at `0px` (zero slope = zero seam) at the bottom and growing
 *   smoothly and evenly all the way up to `maxRadius` (`~20–26dp`, `σ ≈ 6.7–8.7dp`) at `y = 0`.
 * - Scrim: 24-stop pure ease-out `(1 - t)^power` reaching `100%` right at the top pixel (`t = 0`)
 *   while distributing translucency evenly across status bar, toolbar, and lower skirt (`power = 1.95`
 *   with blur, `1.75` without blur), eliminating both dead opaque shelves and OLED Mach banding.
 */
@Composable
fun TopEdge(
    start: androidx.compose.ui.unit.Dp,
    exportTo: com.kyant.backdrop.backdrops.LayerBackdrop? = null,
    tintColor: Color = AA.colors.toolbarEdgeTint,
) {
    ProgressiveEdge(height = start, fromBottom = false, tintColor = tintColor, exportTo = exportTo)
}

/** Progressive bottom-edge mirror of [TopEdge] for floating bottom bars (e.g. Sidebar bottom Liquid Glass controls). */
@Composable
fun BottomEdge(
    height: androidx.compose.ui.unit.Dp,
    exportTo: com.kyant.backdrop.backdrops.LayerBackdrop? = null,
    tintColor: Color = AA.colors.toolbarEdgeTint,
) {
    ProgressiveEdge(height = height, fromBottom = true, tintColor = tintColor, exportTo = exportTo)
}

@Composable
private fun ProgressiveEdge(
    height: androidx.compose.ui.unit.Dp,
    fromBottom: Boolean,
    tintColor: Color,
    exportTo: com.kyant.backdrop.backdrops.LayerBackdrop?,
) {
    val softEdge = dev.agentsanywhere.v3.design.LocalGlassSoftEdge.current
    val web = LocalWebBackdrop.current
    if (!softEdge) {
        if (web != null && exportTo != null) {
            // Keep exporting the crisp unblurred backdrop so floating Liquid Glass buttons on top
            // (`OnGlass(topBarBackdrop)` / `OnGlass(bottomBarBackdrop)`) still refract live content.
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(height)
                    .drawBackdrop(
                        web,
                        shape = { androidx.compose.ui.graphics.RectangleShape },
                        effects = {},
                        highlight = null,
                        shadow = null,
                        exportedBackdrop = exportTo,
                    ),
            )
        }
        return
    }
    if (web == null) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(height)
                .background(webEasedScrimRamp(tintColor, maxAlpha = 0.90f, power = 1.95f, fromBottom = fromBottom)),
        )
        return
    }
    val frost = dev.agentsanywhere.v3.design.LocalGlassFrost.current
    // Gaussian kernel uses `exp(-k^2 * 4.5)` -> sigma = radius / 3.
    // `~20.2dp` at default frost (up to `26dp`) gives `σ ≈ 6.7–8.7dp` at the outer edge, tapering smoothly to `0`.
    val maxRadius = 26.dp * (0.55f + 0.45f * frost)
    val scrim = webEasedScrimRamp(tintColor, maxAlpha = 0.88f, power = 2.15f, fromBottom = fromBottom)
    val dirFlag = if (fromBottom) 1f else 0f
    Box(Modifier.fillMaxWidth().height(height)) {
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            Box(Modifier.fillMaxSize().drawBackdrop(web, shape = { androidx.compose.ui.graphics.RectangleShape }, effects = {
                val w = size.width; val h = size.height; val r = maxRadius.toPx()
                runtimeShaderEffect("aa-vblur-h", VARIABLE_BLUR, "content") {
                    setFloatUniform("size", w, h)
                    setFloatUniform("maxRadius", r)
                    setFloatUniform("dir", 1f, 0f)
                    setFloatUniform("fromBottom", dirFlag)
                }
                runtimeShaderEffect("aa-vblur-v", VARIABLE_BLUR, "content") {
                    setFloatUniform("size", w, h)
                    setFloatUniform("maxRadius", r)
                    setFloatUniform("dir", 0f, 1f)
                    setFloatUniform("fromBottom", dirFlag)
                }
            }, highlight = null, shadow = null, exportedBackdrop = exportTo,
                onDrawSurface = { drawRect(scrim) }))
        } else {
            // Android 12 fallback: cumulative smoothstep blur layers anchored flush to the outer edge.
            listOf(maxRadius * 0.28f to 1.0f, maxRadius * 0.56f to 0.74f, maxRadius to 0.52f).forEach { (radius, reach) ->
                Box(
                    Modifier.fillMaxSize()
                        .graphicsLayer { compositingStrategy = androidx.compose.ui.graphics.CompositingStrategy.Offscreen }
                        .drawWithContent {
                            drawContent()
                            drawRect(quinticMaskRamp(Color.Black, reach, fromBottom), blendMode = androidx.compose.ui.graphics.BlendMode.DstIn)
                        }
                        .drawBackdrop(web, shape = { androidx.compose.ui.graphics.RectangleShape }, effects = { blur(radius.toPx()) },
                            highlight = null, shadow = null),
                )
            }
            Box(Modifier.fillMaxSize().background(scrim))
        }
    }
}

/**
 * Pure Web-style continuous ease-out scrim `maxAlpha * (1 - t)^power` (matching
 * `web-v3/components/ui/progressive-blur.tsx` `buildEasedScrimGradient` without any flat top plateau):
 * reaches exact `maxAlpha` (`1.0f` = 100%) right at the top pixel (`t = 0`), distributes translucency
 * evenly across the full band (`t ∈ [0, 1]`), and eases smoothly to `0` with vanishing slope at `t = 1`.
 */
internal fun webEasedScrimRamp(
    color: Color,
    maxAlpha: Float = 1.0f,
    power: Float = 1.95f,
    fromBottom: Boolean = false,
): Brush {
    val steps = 24
    val stops = (0..steps).map { i ->
        val pos = i / steps.toFloat() // 0 = top, 1 = bottom
        val t = if (fromBottom) 1f - pos else pos
        val base = (1f - t).coerceAtLeast(0f)
        val raw = maxAlpha * java.lang.Math.pow(base.toDouble(), power.toDouble()).toFloat()
        val a = if (raw <= 0.002f) 0f else raw.coerceIn(0f, 1f)
        pos to color.copy(alpha = color.alpha * a)
    }
    return Brush.verticalGradient(*stops.toTypedArray())
}

/** Quintic smootherstep (`6u^5 - 15u^4 + 10u^3`) alpha mask for Android 12 fallback layers. */
private fun quinticMaskRamp(color: Color, reach: Float, fromBottom: Boolean = false): Brush {
    val steps = 24
    val stops = (0..steps).map { i ->
        val pos = i / steps.toFloat()
        val dist = if (fromBottom) 1f - pos else pos
        val u = (dist / reach).coerceIn(0f, 1f)
        val eased = u * u * u * (u * (u * 6f - 15f) + 10f)
        pos to color.copy(alpha = (1f - eased).coerceIn(0f, 1f))
    }
    return Brush.verticalGradient(*stops.toTypedArray())
}

/**
 * Separable variable-radius Gaussian along `dir` distributed continuously across the full height
 * `[0, size.y]`: `r(y) = maxRadius * pow(x, 1.85)` where `x` is `1 - y/h` (top) or `y/h` (bottom).
 * - At inner boundary (`x = 0`): `r = 0` and `dr/dx = 0` (C1 smooth entry, zero horizontal seam).
 * - Across the entire band up to the screen edge (including status bar): blur grows smoothly and continuously
 *   without any flat plateau, melting underlying scrolled text cleanly into ambient mist.
 */
private const val VARIABLE_BLUR = """
uniform shader content;
uniform float2 size;
uniform float maxRadius;
uniform float2 dir;
uniform float fromBottom;
half4 main(float2 p) {
    float x = fromBottom > 0.5
        ? clamp(p.y / size.y, 0.0, 1.0)
        : clamp(1.0 - p.y / size.y, 0.0, 1.0);
    if (x <= 0.002) return content.eval(p);
    float r = maxRadius * pow(x, 1.85);
    if (r < 0.4) return content.eval(p);
    half4 acc = half4(0.0);
    float total = 0.0;
    for (int i = 0; i < 25; i++) {
        float k = float(i) / 12.0 - 1.0;
        float w = exp(-k * k * 4.5);
        float2 q = clamp(p + dir * (k * r), float2(0.5), size - float2(0.5));
        acc += content.eval(q) * w;
        total += w;
    }
    return acc / total;
}
"""

