package dev.anywherelabs.uikit

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.CornerBasedShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import android.graphics.BlurMaskFilter
import android.graphics.RuntimeShader
import android.os.Build
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.BlurEffect
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.ShaderBrush
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TileMode
import androidx.compose.ui.graphics.addOutline
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.layer.CompositingStrategy
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import com.kyant.backdrop.Backdrop
import com.kyant.backdrop.backdrops.LayerBackdrop
import com.kyant.backdrop.drawBackdrop
import com.kyant.backdrop.effects.blur
import com.kyant.backdrop.effects.vibrancy
import kotlinx.coroutines.flow.first
import kotlin.math.abs

/**
 * Calibrated Gaussian blur radius (px, at default/full frost) matching iOS 27.2 Liquid Glass PSF.
 * Kept for internal callers and unit verification; runtime glass uses [IOSLiquidGlass.blurRadiusPx].
 */
internal fun glassBlurRadius(width: Float, height: Float, density: androidx.compose.ui.unit.Density): Float =
    IOSLiquidGlass.blurRadiusPx(width, height, density, dark = false, frost = 1f, isSheet = false)

/**
 * Content standing on a glass surface: glass inside it renders on top of that surface (Kyant `exportedBackdrop`)
 * instead of sampling the thread beneath and ignoring the surface. Pass the same [backdrop] to `glass(exportTo =)`.
 * When glass is off (no thread backdrop) nothing changes.
 */
@Composable
fun OnGlass(backdrop: LayerBackdrop, content: @Composable () -> Unit) {
    if (LocalWebBackdrop.current == null) content()
    else CompositionLocalProvider(LocalWebBackdrop provides backdrop, LocalNestedGlass provides true, content = content)
}

/** True inside [OnGlass]: buttons there stand on another glass and use the nested-button surface (iOS-measured). */
val LocalNestedGlass = staticCompositionLocalOf { false }

/** The 「模糊程度」 setting, 0 (clear: refraction, hardly any blur) … 1 (most frosted). See `GlassSettings.frost`. */
val LocalGlassFrost = androidx.compose.runtime.compositionLocalOf { 0.5f }

/** The 「柔和边缘效果」 setting controlling progressive blur & eased fade on `TopEdge` / `BottomEdge`. */
val LocalGlassSoftEdge = androidx.compose.runtime.compositionLocalOf { true }

/** The effective glass mode (setting × API level × power saver), provided once at the root. */
val LocalGlassMode = staticCompositionLocalOf { GlassMode.Off }

enum class GlassKind {
    /** `.glassEffect(.regular)`. */
    Regular,
    /** `.buttonStyle(.glass)` capsule, usually on another glass surface (the approval dock): a lighter step. */
    Button,
    /** `.glassProminent` tinted with the primary control colour (black in light mode). */
    Prominent,
    /** Sheets and menus: more opaque. */
    Sheet,
}

/**
 * The thread recorded for glass over it (Kyant `layerBackdrop` on the WebView host, the WebView drawing into its own
 * hardware layer). Null when glass is off: then nothing is recorded.
 */
val LocalWebBackdrop = staticCompositionLocalOf<Backdrop?> { null }

/** How many sheets/menus/dialogs are on screen; SidebarDrawer pauses hidden spinners while above zero. */
class OverlayCount { var value by mutableIntStateOf(0) }
val LocalOverlayCount = staticCompositionLocalOf<OverlayCount?> { null }

/** How many translucent Liquid Glass overlays (alerts, context menus, toasts, image viewer) need root backdrop capture. */
class GlassOverlayCount { var value by mutableIntStateOf(0) }
val LocalGlassOverlayCount = staticCompositionLocalOf<GlassOverlayCount?> { null }

/**
 * Stable mutable freeze state updated by `SidebarDrawer` during compact drawer slides without triggering
 * tree-wide recompositions. While [frozen] is true, downsampled `TopEdge`, `BottomEdge`, and Liquid Glass
 * surfaces reuse their already-recorded VRAM `GraphicsLayer` textures (0 GPU blur passes per slide frame!).
 */
class BackdropFreezeState {
    var frozen by mutableStateOf(false)
    /** Incremented once when the phone drawer starts opening from closed so freshly revealed sidebar records 1 fresh frame. */
    var openEpoch by mutableIntStateOf(0)
    /** True while a sidebar list is scrolling or drilling between panes (runs at 120Hz); when idle, throttles spinner redraws. */
    var sidebarScrolling: Boolean = false
}

val LocalBackdropFreeze = staticCompositionLocalOf<BackdropFreezeState?> { null }

/**
 * Mutable transition state holder provided via [LocalTransitionMotion] (`staticCompositionLocalOf`)
 * so heavy leaf views (such as on-demand WebViews inside sheets or pushed subpages) can defer cold
 * initialization until the enclosing slide-in spring settles — without recomposing the sheet or
 * navigation container itself when [animating] toggles.
 */
@Stable
class TransitionMotionState(
    initialAnimating: Boolean = false,
    private val parent: TransitionMotionState? = null,
) {
    var ownAnimating by mutableStateOf(initialAnimating)
    val animating: Boolean get() = ownAnimating || (parent?.animating == true)

    /**
     * Suspends until this transition (and any enclosing parent transition such as `ModalSheet` +
     * `SheetNavigationStack`) settles. Call after launching async network/RPC work in parallel so
     * Compose state writes never trigger mid-slide recompositions during the final spring frames.
     */
    suspend fun awaitSettled() {
        if (!animating) return
        snapshotFlow { !animating }.first { it }
    }
}

val LocalTransitionMotion = staticCompositionLocalOf<TransitionMotionState?> { null }

/** Isolates `LocalSpinnersActive` updates inside a tiny restartable scope so sliding containers never recompose. */
@Composable
internal fun SpinnersActiveScope(
    activeProvider: () -> Boolean,
    content: @Composable () -> Unit,
) {
    val latestProvider by rememberUpdatedState(activeProvider)
    val parentActive = LocalSpinnersActive.current
    val active by remember(parentActive) { derivedStateOf { parentActive && latestProvider() } }
    CompositionLocalProvider(LocalSpinnersActive provides active, content = content)
}

/** True inside the phone `Sidebar` pane so its frozen backdrop refreshes once on each new drawer reveal (`openEpoch`). */
val LocalIsSidebarBackdropScope = staticCompositionLocalOf { false }

/** Call from an opaque sheet while it is composed (shown or animating out). */
@Composable
fun RegisterOverlay() {
    val count = LocalOverlayCount.current ?: return
    androidx.compose.runtime.DisposableEffect(count) { count.value++; onDispose { count.value-- } }
}

/**
 * Call from a translucent Liquid Glass overlay so `Root` records `rootOverlayBackdrop` on demand.
 * Pass `modal = false` for non-blocking floating banners (e.g. [GlassToastHost]) so they enable
 * live glass refraction without incrementing modal [OverlayCount] or pausing workspace spinners.
 */
@Composable
fun RegisterGlassOverlay(modal: Boolean = true) {
    if (modal) RegisterOverlay()
    val glassCount = LocalGlassOverlayCount.current ?: return
    androidx.compose.runtime.DisposableEffect(glassCount) { glassCount.value++; onDispose { glassCount.value-- } }
}

/**
 * `AAFrostedGlass`: the one glass look on Android. Translucent **only where it really blurs**:
 *  - over the thread with glass on: Kyant backdrop (blur + vibrancy, and lens refraction on Android 13+);
 *  - over recorded native content (sidebar, `LocalFrostedSource`) with glass on: a RenderEffect blur of it;
 *  - everywhere else (glass off, power saver, Android < 12, high contrast / no animations, nothing to blur): an
 *    opaque solid colour. The highlight stroke and the shadow stay in every case, so shapes and sizes never change.
 * Text colours on glass are chosen for the worst case (tools/contrast.py).
 */
@Composable
fun Modifier.glass(
    shape: Shape,
    kind: GlassKind = GlassKind.Regular,
    pressed: Float = 0f,
    pressPosition: Offset = Offset.Unspecified,
    exportTo: LayerBackdrop? = null,
    /** The size the blur radius follows, if not the drawn size (e.g. a sheet sliding off screen: its visible part). */
    blurSize: (() -> androidx.compose.ui.geometry.Size)? = null,
    fillOverride: Color? = null,
): Modifier {
    val mode = LocalGlassMode.current
    val web = LocalWebBackdrop.current
    val c = UIKit.colors
    val dark = LocalDark.current
    if (kind == GlassKind.Prominent) {
        // Prominent Liquid Glass capsule (e.g. primary CTAs): G2 continuous shape + calibrated
        // outer drop shadow + API 33+ analytical 1.0× AGSL optical rim matching non-prominent Liquid Glass.
        val prominentFill = fillOverride ?: c.primaryControlBackground
        val prominentIsLightFill = fillOverride == null && dark
        if (mode == GlassMode.Blur && Build.VERSION.SDK_INT >= 33) {
            return this.prominentLiquidGlass(
                shape = shape,
                fill = prominentFill,
                lightFill = prominentIsLightFill,
                dark = dark,
                pressed = pressed,
                pressPosition = pressPosition,
            )
        }
        return this
            .iosDropShadow(
                shape = shape,
                radius = if (dark) 14.dp else 12.dp,
                offsetY = 4.dp,
                color = Color.Black.copy(alpha = if (dark) 0.36f else 0.18f),
                punchOutInterior = false,
            )
            .background(prominentFill, shape)
            .border(1.dp, Brush.verticalGradient(listOf(Color.White.copy(alpha = if (prominentIsLightFill) 0.5f else 0.28f), Color.Transparent)), shape)
            // Pressed: a tint of the opposite tone, clipped to the shape (a bare drawRect filled the whole bounds,
            // which showed as a pale rectangle around the capsule once the button grows under the finger).
            .drawBehind {
                if (pressed > 0.005f) {
                    val clip = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawBehind)) }
                    clipPath(clip) {
                        drawLocalPressHighlight(
                            pressed = pressed,
                            pressPosition = pressPosition,
                            dark = dark,
                            prominentLightFill = prominentIsLightFill,
                        )
                    }
                }
            }
    }
    val on = mode == GlassMode.Blur && Build.VERSION.SDK_INT >= 31
    val webBlur = on && web != null
    val frost = LocalGlassFrost.current
    // Solid fallback glass: top-and-bottom specular edge that fades out at the sides.
    val stroke = Modifier.border(1.dp, Brush.verticalGradient(0f to c.glassStrokeTop, 0.3f to Color.Transparent,
        0.7f to Color.Transparent, 1f to c.glassStrokeBottom), shape)
    val solid = when (kind) {
        GlassKind.Sheet -> c.sheetBackgroundOpaque
        GlassKind.Button -> c.glassButtonTint
        else -> c.glassTintOpaque
    }

    if (webBlur) {
        val isSheet = kind == GlassKind.Sheet
        if (Build.VERSION.SDK_INT >= 33) {
            if (exportTo == null) {
                // API 33+ high-efficiency path (all non-exporting controls, buttons, pills, alerts & menus):
                // samples & blurs interior optics at 0.50× (1/4 pixel area!) / 0.75× with CAS reconstruction,
                // then renders razor-sharp 1.0× analytical specular & hairline rims directly on Canvas (0 extra FBOs!).
                return this.downsampledLiquidGlass(
                    web = web,
                    shape = shape,
                    dark = dark,
                    frost = frost,
                    isSheet = isSheet,
                    pressed = pressed,
                    pressPosition = pressPosition,
                    blurSize = blurSize,
                )
            }
            // Exported surfaces keep Kyant `drawBackdrop` for nested `OnGlass` children,
            // with folded 5-tap micro-soften, fused bloom, and tightened 20dp offscreen padding.
            return this.drawBackdrop(
                backdrop = web,
                shape = { shape },
                exportedBackdrop = exportTo,
                effects = {
                    IOSLiquidGlass.applyEffects(
                        scope = this,
                        dark = dark,
                        frost = frost,
                        isSheet = isSheet,
                        pressed = pressed,
                        visibleSize = blurSize?.invoke(),
                    )
                },
                highlight = null,
                shadow = { IOSLiquidGlass.outerShadow(dark, isSheet) },
                innerShadow = null,
                onDrawSurface = {},
            )
        }
        // API 31–32 fallback (no AGSL RuntimeShader): calibrated Gaussian blur + vibrancy + iOS-aligned translucent veil.
        val fallbackSurface = if (!dark) {
            val a = if (isSheet) 0.56f + 0.22f * frost else 0.40f + 0.30f * frost
            Color.White.copy(alpha = a)
        } else {
            val a = if (isSheet) 0.52f + 0.28f * frost else 0.36f + 0.34f * frost
            Color(0xFF1A1A1C).copy(alpha = a)
        }
        val fallbackLift = if (dark) Color.White.copy(alpha = 0.10f) else Color.Transparent
        return this.then(Modifier.rim(shape, dark)).drawBackdrop(
            backdrop = web,
            shape = { shape },
            exportedBackdrop = exportTo,
            effects = {
                vibrancy()
                val visible = blurSize?.invoke() ?: size
                val blurPx = IOSLiquidGlass.blurRadiusPx(visible.width, visible.height, this, dark, frost, isSheet)
                blur(blurPx)
            },
            highlight = { edgeHighlight(dark) },
            shadow = { IOSLiquidGlass.outerShadow(dark, isSheet) },
            innerShadow = if (dark) null else ({ edgeInnerShadow() }),
            onDrawSurface = {
                drawRect(fallbackSurface)
                if (fallbackLift.alpha > 0f) drawRect(fallbackLift)
                if (pressed > 0.005f) {
                    drawRect(c.glassPressed.copy(alpha = c.glassPressed.alpha * pressed.coerceIn(0f, 1f)))
                    drawLocalPressHighlight(pressed = pressed, pressPosition = pressPosition, dark = dark)
                }
            },
        )
    }

    val isSheet = kind == GlassKind.Sheet

    // API 33+ static-canvas Liquid Glass path (inside `ModalSheet` or screens where `LocalWebBackdrop` is null):
    // uses the exact same analytical 1.0× AGSL polar specular rim, hairline contour, Light-mode 3D inner bevel,
    // tone base, and outer drop shadow as live `downsampledLiquidGlass`, with ZERO extra FBOs.
    if (on && Build.VERSION.SDK_INT >= 33) {
        return this.staticLiquidGlass(
            shape = shape,
            dark = dark,
            frost = frost,
            isSheet = isSheet,
            pressed = pressed,
            pressPosition = pressPosition,
        )
    }

    val fallbackShadowRadius = if (isSheet) (if (dark) 24.dp else 22.dp) else (if (dark) 14.dp else 12.5.dp)
    val fallbackShadowOffsetY = if (isSheet) 8.dp else (if (dark) 4.5.dp else 4.dp)
    val fallbackShadowColor = Color.Black.copy(
        alpha = when {
            isSheet && dark -> 0.38f
            isSheet -> 0.17f
            dark -> 0.24f
            else -> 0.125f
        },
    )
    return this
        .iosDropShadow(
            shape = shape,
            radius = fallbackShadowRadius,
            offsetY = fallbackShadowOffsetY,
            color = fallbackShadowColor,
            punchOutInterior = true,
        )
        .drawBehind {
            val clip = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawBehind)) }
            clipPath(clip) {
                drawRect(solid)
                if (pressed > 0.005f) {
                    drawRect(c.glassPressed.copy(alpha = c.glassPressed.alpha * pressed.coerceIn(0f, 1f)))
                    drawLocalPressHighlight(pressed = pressed, pressPosition = pressPosition, dark = dark)
                }
            }
        }
        .then(stroke)
        .then(Modifier.rim(shape, dark))
}

/**
 * Zero-FBO analytical Liquid Glass renderer for API 33+ surfaces over uniform canvases (`ModalSheet` buttons,
 * sheet close/back circles, phone `NewSessionScreen`, etc.): shares the exact same `IOSLiquidGlass` base tone,
 * single-pass 1.0× `RIM_COMBINED_AGSL` (`BlendMode.SrcOver` + Light inner bevel), and calibrated outer drop
 * shadow as [downsampledLiquidGlass].
 */
/**
 * Draws a lightweight 1.0× local radial press sheen centered at the live finger contact point
 * (or the control center if unspecified). Runs strictly on the foreground Canvas inside the
 * clipped outline — ZERO offscreen FBOs and ZERO backdrop re-sampling on touch.
 */
private fun DrawScope.drawLocalPressHighlight(
    pressed: Float,
    pressPosition: Offset,
    dark: Boolean,
    prominentLightFill: Boolean = false,
) {
    val p = pressed.coerceIn(0f, 1f)
    if (p <= 0.005f || size.width <= 1f || size.height <= 1f) return
    val center = if (pressPosition.isSpecified) {
        Offset(
            x = pressPosition.x.coerceIn(0f, size.width),
            y = pressPosition.y.coerceIn(0f, size.height),
        )
    } else {
        Offset(size.width * 0.5f, size.height * 0.5f)
    }
    val radius = maxOf(size.height * 1.15f, size.width * 0.58f).coerceAtLeast(1f)
    val baseColor = if (prominentLightFill) Color.Black else Color.White
    val peakAlpha = when {
        prominentLightFill -> 0.16f * p
        dark -> 0.24f * p
        else -> 0.34f * p
    }
    val midAlpha = peakAlpha * 0.36f
    drawRect(
        brush = Brush.radialGradient(
            0.0f to baseColor.copy(alpha = peakAlpha),
            0.55f to baseColor.copy(alpha = midAlpha),
            1.0f to Color.Transparent,
            center = center,
            radius = radius,
        ),
    )
}

@androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
@Composable
private fun Modifier.staticLiquidGlass(
    shape: Shape,
    dark: Boolean,
    frost: Float,
    isSheet: Boolean,
    pressed: Float,
    pressPosition: Offset,
): Modifier {
    val baseFill = IOSLiquidGlass.staticBaseGlassColor(dark = dark, frost = frost, isSheet = isSheet)
    val shadowSpec = IOSLiquidGlass.outerShadow(dark, isSheet)
    val rimCombinedShader = remember { IOSLiquidGlass.newRimCombinedShader() }
    val rimCombinedBrush = remember(rimCombinedShader) { ShaderBrush(rimCombinedShader) }
    val lightOuterContourPaint = remember { newLightOuterContourPaint() }
    val outlineCache = remember { ShadowPathCache() }
    var lastW by remember { mutableStateOf(-1f) }
    var lastH by remember { mutableStateOf(-1f) }
    var lastDensity by remember { mutableStateOf(-1f) }
    var lastDark by remember { mutableStateOf(dark) }
    var lastPressed by remember { mutableStateOf(-1f) }
    var lastShape by remember { mutableStateOf<Shape?>(null) }
    var lastDir by remember { mutableStateOf<LayoutDirection?>(null) }

    return this
        .iosDropShadow(
            shape = shape,
            radius = shadowSpec.radius,
            offsetY = shadowSpec.offset.y,
            color = shadowSpec.color,
            punchOutInterior = true,
        )
        .drawBehind {
            val w = size.width
            val h = size.height
            if (!w.isFinite() || !h.isFinite() || w <= 1f || h <= 1f) return@drawBehind
            val clipPath = outlineCache.getOrBuild(size, shape, layoutDirection, this)
            if (
                abs(lastW - w) >= 0.25f ||
                abs(lastH - h) >= 0.25f ||
                abs(lastDensity - density) >= 0.001f ||
                lastDark != dark ||
                abs(lastPressed - pressed) >= 0.005f ||
                lastShape != shape ||
                lastDir != layoutDirection
            ) {
                val radii = IOSLiquidGlass.resolveCornerRadiiPx(shape, size, layoutDirection, this)
                IOSLiquidGlass.updateRimCombinedShader(
                    shader = rimCombinedShader,
                    size = size,
                    cornerRadiiPx = radii,
                    density = density,
                    dark = dark,
                    pressed = pressed,
                    includeLightInnerBevel = true,
                )
                lastW = w
                lastH = h
                lastDensity = density
                lastDark = dark
                lastPressed = pressed
                lastShape = shape
                lastDir = layoutDirection
            }
            if (!dark) {
                drawIntoCanvas { canvas ->
                    lightOuterContourPaint.strokeWidth = 1.15f * density
                    canvas.nativeCanvas.drawPath(clipPath.asAndroidPath(), lightOuterContourPaint)
                }
            }
            clipPath(clipPath) {
                drawRect(baseFill)
                drawLocalPressHighlight(pressed = pressed, pressPosition = pressPosition, dark = dark)
                drawRect(brush = rimCombinedBrush, blendMode = BlendMode.SrcOver)
            }
        }
}

/**
 * Prominent Liquid Glass renderer (API 33+): high-contrast primary fill clipped to the exact G2 continuous
 * [shape], finished with the same 1.0× analytical AGSL polar specular rim (`RIM_SPEC_AGSL` on dark fill in
 * Light mode) and jewel boundary contour (`RIM_HAIR_AGSL` on white fill in Dark mode) as regular Liquid Glass.
 */
@androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
@Composable
private fun Modifier.prominentLiquidGlass(
    shape: Shape,
    fill: Color,
    lightFill: Boolean,
    dark: Boolean,
    pressed: Float,
    pressPosition: Offset,
): Modifier {
    val rimSpecShader = remember { IOSLiquidGlass.newRimSpecShader() }
    val rimHairShader = remember { IOSLiquidGlass.newRimHairShader() }
    val rimSpecBrush = remember(rimSpecShader) { ShaderBrush(rimSpecShader) }
    val rimHairBrush = remember(rimHairShader) { ShaderBrush(rimHairShader) }
    val outlineCache = remember { ShadowPathCache() }
    var lastW by remember { mutableStateOf(-1f) }
    var lastH by remember { mutableStateOf(-1f) }
    var lastDensity by remember { mutableStateOf(-1f) }
    var lastLightFill by remember { mutableStateOf(lightFill) }
    var lastPressed by remember { mutableStateOf(-1f) }
    var lastShape by remember { mutableStateOf<Shape?>(null) }
    var lastDir by remember { mutableStateOf<LayoutDirection?>(null) }

    return this
        .iosDropShadow(
            shape = shape,
            radius = if (dark) 14.dp else 12.dp,
            offsetY = 4.dp,
            color = Color.Black.copy(alpha = if (dark) 0.36f else 0.18f),
            punchOutInterior = false,
        )
        .drawBehind {
            val w = size.width
            val h = size.height
            if (!w.isFinite() || !h.isFinite() || w <= 1f || h <= 1f) return@drawBehind
            val clipPath = outlineCache.getOrBuild(size, shape, layoutDirection, this)
            if (
                abs(lastW - w) >= 0.25f ||
                abs(lastH - h) >= 0.25f ||
                abs(lastDensity - density) >= 0.001f ||
                lastLightFill != lightFill ||
                abs(lastPressed - pressed) >= 0.005f ||
                lastShape != shape ||
                lastDir != layoutDirection
            ) {
                val radii = IOSLiquidGlass.resolveCornerRadiiPx(shape, size, layoutDirection, this)
                if (!lightFill) {
                    IOSLiquidGlass.updateRimSpecShader(
                        shader = rimSpecShader,
                        size = size,
                        cornerRadiiPx = radii,
                        density = density,
                        dark = true,
                        pressed = pressed,
                    )
                } else {
                    IOSLiquidGlass.updateRimHairShader(
                        shader = rimHairShader,
                        size = size,
                        cornerRadiiPx = radii,
                        density = density,
                        dark = false,
                        pressed = pressed,
                        includeLightInnerBevel = true,
                    )
                }
                lastW = w
                lastH = h
                lastDensity = density
                lastLightFill = lightFill
                lastPressed = pressed
                lastShape = shape
                lastDir = layoutDirection
            }
            clipPath(clipPath) {
                drawRect(fill)
                drawLocalPressHighlight(
                    pressed = pressed,
                    pressPosition = pressPosition,
                    dark = dark,
                    prominentLightFill = lightFill,
                )
                if (!lightFill) {
                    drawRect(brush = rimSpecBrush, blendMode = BlendMode.Screen)
                } else {
                    drawRect(brush = rimHairBrush, blendMode = BlendMode.Multiply)
                    if (pressed > 0.005f) drawRect(Color.Black.copy(alpha = 0.08f * pressed.coerceIn(0f, 1f)))
                }
            }
        }
}

/**
 * Hardware Liquid Glass renderer (API 33+):
 * - **Standard small controls** (`!isSheet && min(widthDp, heightDp) <= 68dp`, calibrated `sharedMixFull`
 *   pipeline): builds a local `1/2 -> 1/4 -> 1/8` progressive bilinear pyramid (`halfLayer` ->
 *   `quarterLayer` -> blurred `wideLayer`), bilinearly reconstructs both to `1.0×` native resolution,
 *   and executes a single full-res `FUSED_TEXT_SOFTEN_AGSL` pass that refracts only the detail edge
 *   (`12dp` width / `24dp` displacement), leaves `wide` unrefracted, runs the per-channel nonlinear
 *   text-softening mix `mix(mix(base, sharp, k), wide, t)` with zero CAS/microSoften/bloom, and applies
 *   vibrancy + piecewise-50% tone + Light inner bevel.
 * - **Sheets & large panels** (`isSheet || minDim > 68dp`): retains the calibrated `0.50×`/`0.75×`
 *   downsampled interior DAG (`buildDownsampledInteriorPlan`) until large-panel curves are finalized.
 * - Both paths finish with the analytical **1.0× native-resolution** fused specular + hairline rim
 *   (`RIM_COMBINED_AGSL`, `SrcOver`) and reuse cached VRAM layers while `LocalBackdropFreeze.frozen`.
 */
@androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
@Composable
private fun Modifier.downsampledLiquidGlass(
    web: Backdrop,
    shape: Shape,
    dark: Boolean,
    frost: Float,
    isSheet: Boolean,
    pressed: Float,
    pressPosition: Offset,
    blurSize: (() -> androidx.compose.ui.geometry.Size)?,
): Modifier {
    val freeze = LocalBackdropFreeze.current
    val inSidebar = LocalIsSidebarBackdropScope.current
    val backdropFallback = UIKit.colors.background
    val opticalLayer = rememberGraphicsLayer().apply { clip = true }
    val halfLayer = if (!isSheet) {
        rememberGraphicsLayer().apply {
            compositingStrategy = CompositingStrategy.Offscreen
            clip = true
        }
    } else {
        null
    }
    val quarterLayer = if (!isSheet) {
        rememberGraphicsLayer().apply {
            compositingStrategy = CompositingStrategy.Offscreen
            clip = true
        }
    } else {
        null
    }
    val wideLayer = if (!isSheet) {
        rememberGraphicsLayer().apply { clip = true }
    } else {
        null
    }
    val coordsHolder = remember { arrayOfNulls<LayoutCoordinates>(1) }
    var coordsReady by remember { mutableStateOf(false) }
    // Track `positionInRoot` in Snapshot State read ONLY inside `drawBehind` (Draw-phase invalidation,
    // zero recomposition!) so translating glass controls (`Composer` / `[↓ 到底部]` / `TodoDockPill`
    // sliding with IME, Composer morph, or Sheet drag) ALWAYS re-record `opticalLayer` at the live
    // screen offset instead of reusing a stale `translate(-oldX, -oldY)` baked into the RenderNode!
    var positionInRoot by remember { mutableStateOf(Offset.Unspecified) }

    val cache = remember { DownsampledGlassCache() }
    val rimCombinedShader = remember { IOSLiquidGlass.newRimCombinedShader() }
    val rimCombinedBrush = remember(rimCombinedShader) { ShaderBrush(rimCombinedShader) }
    val lightOuterContourPaint = remember { newLightOuterContourPaint() }
    val pressedTint = UIKit.colors.glassPressed
    val initialFallbackTint = UIKit.colors.glassTintOpaque

    val shadowSpec = IOSLiquidGlass.outerShadow(dark, isSheet)
    return this
        .iosDropShadow(
            shape = shape,
            radius = shadowSpec.radius,
            offsetY = shadowSpec.offset.y,
            color = shadowSpec.color,
            punchOutInterior = true,
        )
        .onGloballyPositioned { coords ->
            coordsHolder[0] = coords
            // Mirror `SoftEdge.kt`: skip per-frame Snapshot State invalidations while an enclosing
            // sheet, drawer, or navigation stack is mid-slide (`freeze?.frozen == true`) so glass
            // controls reuse their frozen VRAM pyramid at 0 GPU cost per translation frame.
            if (freeze?.frozen != true || !cache.hasRecorded) {
                val pos = coords.positionInRoot()
                if (positionInRoot != pos) positionInRoot = pos
            }
            if (!coordsReady) coordsReady = true
        }
        .drawBehind {
            @Suppress("UNUSED_VARIABLE") val ready = coordsReady
            val currentPos = positionInRoot
            val w = size.width
            val h = size.height
            if (!w.isFinite() || !h.isFinite() || w <= 1f || h <= 1f) return@drawBehind
            val coords = coordsHolder[0]
            if (coords == null || !coords.isAttached) {
                // Prevent a 1-frame transparent naked-icon flash on freshly mounted animated glass pills.
                drawOutline(shape.createOutline(size, layoutDirection, this), initialFallbackTint)
                return@drawBehind
            }

            val vis = blurSize?.invoke()
            val visW = vis?.width ?: w
            val visH = vis?.height ?: h
            val useTextSoftening = halfLayer != null &&
                quarterLayer != null &&
                wideLayer != null &&
                IOSLiquidGlass.usesTextSofteningSmallControlPath(
                    widthDp = visW / density,
                    heightDp = visH / density,
                    isSheet = isSheet,
                )

            // Exclude `pressed` from interior `RenderEffect` invalidation so touching/releasing buttons
            // never rebuilds the pyramid/blur DAG or triggers an offscreen backdrop re-record.
            val keyChanged = !cache.matches(
                w = w,
                h = h,
                visW = visW,
                visH = visH,
                density = density,
                dark = dark,
                frost = frost,
                isSheet = isSheet,
                shape = shape,
                layoutDirection = layoutDirection,
                useTextSoftening = useTextSoftening,
            )
            val missingPlan = if (useTextSoftening) cache.textSoftenPlan == null else cache.plan == null
            val pressedChanged = abs(cache.rimPressed - pressed) >= 0.005f
            if (keyChanged || missingPlan) {
                val outlinePath = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawBehind)) }
                if (useTextSoftening) {
                    val plan = IOSLiquidGlass.buildTextSofteningSmallControlPlan(
                        size = size,
                        shape = shape,
                        layoutDirection = layoutDirection,
                        density = this,
                        dark = dark,
                        frost = frost,
                        fusedShader = cache.obtainTextSofteningShader(),
                    ) ?: return@drawBehind
                    cache.update(
                        w = w,
                        h = h,
                        visW = visW,
                        visH = visH,
                        density = density,
                        dark = dark,
                        frost = frost,
                        isSheet = isSheet,
                        shape = shape,
                        layoutDirection = layoutDirection,
                        useTextSoftening = true,
                        plan = null,
                        textSoftenPlan = plan,
                        outlinePath = outlinePath,
                    )
                    wideLayer.renderEffect = plan.wideBlurEffect.asComposeRenderEffect()
                    opticalLayer.renderEffect = plan.fusedEffect.asComposeRenderEffect()
                    IOSLiquidGlass.updateRimCombinedShader(
                        shader = rimCombinedShader,
                        size = size,
                        cornerRadiiPx = plan.cornerRadiiFullPx,
                        density = density,
                        dark = dark,
                        pressed = pressed,
                        includeLightInnerBevel = false,
                    )
                } else {
                    val plan = IOSLiquidGlass.buildDownsampledInteriorPlan(
                        size = size,
                        visibleSize = vis,
                        shape = shape,
                        layoutDirection = layoutDirection,
                        density = this,
                        dark = dark,
                        frost = frost,
                        isSheet = isSheet,
                        pressed = 0f,
                        refractShader = cache.obtainRefractShader(),
                        postInteriorShader = cache.obtainPostInteriorShader(),
                    ) ?: return@drawBehind
                    cache.update(
                        w = w,
                        h = h,
                        visW = visW,
                        visH = visH,
                        density = density,
                        dark = dark,
                        frost = frost,
                        isSheet = isSheet,
                        shape = shape,
                        layoutDirection = layoutDirection,
                        useTextSoftening = false,
                        plan = plan,
                        textSoftenPlan = null,
                        outlinePath = outlinePath,
                    )
                    opticalLayer.renderEffect = plan.renderEffect.asComposeRenderEffect()
                    IOSLiquidGlass.updateRimCombinedShader(
                        shader = rimCombinedShader,
                        size = size,
                        cornerRadiiPx = plan.cornerRadiiFullPx,
                        density = density,
                        dark = dark,
                        pressed = pressed,
                        includeLightInnerBevel = false,
                    )
                }
                cache.rimPressed = pressed
                cache.hasRecorded = false
            } else if (pressedChanged) {
                val radii = cache.textSoftenPlan?.cornerRadiiFullPx ?: cache.plan?.cornerRadiiFullPx
                if (radii != null) {
                    IOSLiquidGlass.updateRimCombinedShader(
                        shader = rimCombinedShader,
                        size = size,
                        cornerRadiiPx = radii,
                        density = density,
                        dark = dark,
                        pressed = pressed,
                        includeLightInnerBevel = false,
                    )
                    cache.rimPressed = pressed
                }
            }

            val textSoftenPlan = cache.textSoftenPlan
            val legacyPlan = cache.plan
            if (textSoftenPlan == null && legacyPlan == null) return@drawBehind
            val clipPath = cache.outlinePath ?: return@drawBehind
            val isFrozen = freeze?.frozen == true
            val currentEpoch = freeze?.openEpoch ?: 0
            val needsEpochRefresh = inSidebar && cache.recordedEpoch != currentEpoch
            val needsPosRefresh = currentPos != cache.recordedPos
            val nowNs = System.nanoTime()
            val idleSidebarThrottle = inSidebar &&
                !isFrozen &&
                freeze?.sidebarScrolling != true &&
                cache.hasRecorded &&
                !needsEpochRefresh &&
                !needsPosRefresh &&
                (nowNs - cache.lastRecordNs) < 250_000_000L
            val shouldRecord = (!isFrozen && !idleSidebarThrottle) || !cache.hasRecorded || needsEpochRefresh

            if (shouldRecord) {
                if (textSoftenPlan != null && halfLayer != null && quarterLayer != null && wideLayer != null) {
                    val g = textSoftenPlan.geometry
                    // 1. Capture 1/2-res detail layer (with ~3σ surrounding context padding).
                    halfLayer.record(IntSize(g.halfW, g.halfH)) {
                        drawRect(backdropFallback)
                        scale(0.5f, 0.5f, pivot = Offset.Zero) {
                            translate(g.padFull.toFloat(), g.padFull.toFloat()) {
                                with(web) {
                                    drawBackdrop(
                                        density = this@record,
                                        coordinates = coords,
                                        layerBlock = null,
                                    )
                                }
                            }
                        }
                    }
                    // 2. Progressive 1/2 -> 1/4 -> 1/8 bilinear pyramid; wideLayer applies hardware Gaussian blur.
                    quarterLayer.record(IntSize(g.quarterW, g.quarterH)) {
                        scale(0.5f, 0.5f, pivot = Offset.Zero) {
                            drawLayer(halfLayer)
                        }
                    }
                    wideLayer.record(IntSize(g.wideW, g.wideH)) {
                        scale(0.5f, 0.5f, pivot = Offset.Zero) {
                            drawLayer(quarterLayer)
                        }
                    }
                    // 3. Pack 1/2->1.0 bilinearly reconstructed detail (top) + 1/8 wide blur (bottom) for fused AGSL.
                    opticalLayer.record(IntSize(g.opticalW, g.opticalH)) {
                        clipRect(0f, 0f, g.wOpt.toFloat(), g.hOpt.toFloat()) {
                            scale(2f, 2f, pivot = Offset.Zero) {
                                translate(-g.padHalf.toFloat(), -g.padHalf.toFloat()) {
                                    drawLayer(halfLayer)
                                }
                            }
                        }
                        clipRect(
                            0f,
                            g.wideOriginY.toFloat(),
                            g.wideSlotW.toFloat(),
                            (g.wideOriginY + g.wideSlotH).toFloat(),
                        ) {
                            translate(
                                (g.wideMargin - g.padWide).toFloat(),
                                (g.wideOriginY + g.wideMargin - g.padWide).toFloat(),
                            ) {
                                drawLayer(wideLayer)
                            }
                        }
                    }
                } else if (legacyPlan != null) {
                    val s = legacyPlan.sampleScale
                    val padS = legacyPlan.padScaledPx
                    opticalLayer.record(IntSize(legacyPlan.recWidthPx, legacyPlan.recHeightPx)) {
                        // Opaque fallback fill prevents transparent edge bleed for glass buttons near screen borders.
                        drawRect(backdropFallback)
                        translate(padS, padS) {
                            scale(s, s, pivot = Offset.Zero) {
                                with(web) {
                                    drawBackdrop(
                                        density = this@record,
                                        coordinates = coords,
                                        layerBlock = null,
                                    )
                                }
                            }
                        }
                    }
                }
                cache.hasRecorded = true
                cache.recordedEpoch = currentEpoch
                cache.recordedPos = currentPos
                cache.lastRecordNs = nowNs
            }

            if (!dark) {
                drawIntoCanvas { canvas ->
                    lightOuterContourPaint.strokeWidth = 1.15f * density
                    canvas.nativeCanvas.drawPath(clipPath.asAndroidPath(), lightOuterContourPaint)
                }
            }
            clipPath(clipPath) {
                if (textSoftenPlan != null) {
                    drawLayer(opticalLayer)
                } else if (legacyPlan != null) {
                    val invS = 1f / legacyPlan.sampleScale
                    scale(invS, invS, pivot = Offset.Zero) {
                        translate(-legacyPlan.padScaledPx, -legacyPlan.padScaledPx) {
                            drawLayer(opticalLayer)
                        }
                    }
                }
                if (pressed > 0.005f) {
                    drawRect(pressedTint.copy(alpha = pressedTint.alpha * pressed.coerceIn(0f, 1f)))
                    drawLocalPressHighlight(pressed = pressed, pressPosition = pressPosition, dark = dark)
                }
                // Single-pass analytical 1.0x native-resolution specular + hairline contour (`SrcOver`).
                drawRect(brush = rimCombinedBrush, blendMode = BlendMode.SrcOver)
            }
        }
}

private fun newLightOuterContourPaint(): android.graphics.Paint =
    android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        color = 0x18000000
        style = android.graphics.Paint.Style.STROKE
    }

internal class DownsampledGlassCache {
    var w: Float = -1f
    var h: Float = -1f
    var visW: Float = -1f
    var visH: Float = -1f
    var density: Float = -1f
    var dark: Boolean = false
    var frost: Float = -1f
    var isSheet: Boolean = false
    var useTextSoftening: Boolean = false
    var rimPressed: Float = -1f
    var shape: Shape? = null
    var layoutDirection: LayoutDirection? = null
    var plan: IOSLiquidGlass.DownsampledGlassPlan? = null
    var textSoftenPlan: IOSLiquidGlass.TextSofteningGlassPlan? = null
    var outlinePath: Path? = null
    var hasRecorded: Boolean = false
    var recordedEpoch: Int = -1
    var recordedPos: Offset = Offset.Unspecified
    var lastRecordNs: Long = 0L

    private var textSoftenShader: RuntimeShader? = null
    private var refractShader: RuntimeShader? = null
    private var postInteriorShader: RuntimeShader? = null

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
    fun obtainTextSofteningShader(): RuntimeShader =
        textSoftenShader ?: IOSLiquidGlass.newTextSofteningShader().also { textSoftenShader = it }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
    fun obtainRefractShader(): RuntimeShader =
        refractShader ?: IOSLiquidGlass.newRefractShader().also { refractShader = it }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
    fun obtainPostInteriorShader(): RuntimeShader =
        postInteriorShader ?: IOSLiquidGlass.newPostInteriorShader().also { postInteriorShader = it }

    fun matches(
        w: Float,
        h: Float,
        visW: Float,
        visH: Float,
        density: Float,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
        shape: Shape,
        layoutDirection: LayoutDirection,
        useTextSoftening: Boolean = false,
    ): Boolean =
        abs(this.w - w) < 0.25f &&
            abs(this.h - h) < 0.25f &&
            abs(this.visW - visW) < 0.5f &&
            abs(this.visH - visH) < 0.5f &&
            abs(this.density - density) < 0.001f &&
            this.dark == dark &&
            abs(this.frost - frost) < 0.002f &&
            this.isSheet == isSheet &&
            this.useTextSoftening == useTextSoftening &&
            this.shape == shape &&
            this.layoutDirection == layoutDirection

    fun update(
        w: Float,
        h: Float,
        visW: Float,
        visH: Float,
        density: Float,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
        shape: Shape,
        layoutDirection: LayoutDirection,
        useTextSoftening: Boolean,
        plan: IOSLiquidGlass.DownsampledGlassPlan?,
        textSoftenPlan: IOSLiquidGlass.TextSofteningGlassPlan?,
        outlinePath: Path,
    ) {
        this.w = w
        this.h = h
        this.visW = visW
        this.visH = visH
        this.density = density
        this.dark = dark
        this.frost = frost
        this.isSheet = isSheet
        this.useTextSoftening = useTextSoftening
        this.shape = shape
        this.layoutDirection = layoutDirection
        this.plan = plan
        this.textSoftenPlan = textSoftenPlan
        this.outlinePath = outlinePath
    }
}

/**
 * Hardware-accelerated soft outer drop shadow matching `IOSLiquidGlass.outerShadow(dark)` without
 * Android `Modifier.shadow`'s RenderNode ambient/spot alpha attenuation (~0.039× / ~0.19×).
 * Caches the outline `Path` and `BlurMaskFilter` across frames for zero per-frame allocations.
 * When [punchOutInterior] is true, clips out the widget's interior (`ClipOp.Difference`) so the shadow
 * never muddies translucent glass fills.
 */
@Composable
fun Modifier.iosDropShadow(
    shape: Shape,
    radius: Dp,
    offsetY: Dp,
    color: Color,
    punchOutInterior: Boolean = true,
): Modifier {
    if (color.alpha <= 0.001f || radius <= 0.dp) return this
    val density = LocalDensity.current
    val offsetYPx = with(density) { offsetY.toPx() }
    return iosDropShadow(
        shapeProvider = { shape },
        radius = radius,
        offsetYPxProvider = { offsetYPx },
        color = color,
        punchOutInterior = punchOutInterior,
    )
}

internal sealed interface DropShadowDrawMode {
    data class UniformRoundRect(val radiusPx: Float) : DropShadowDrawMode
    data class TopRoundedBottomFlush(val topRadiusPx: Float) : DropShadowDrawMode
    data class SplitTopBottomRoundRect(val topRadiusPx: Float, val bottomRadiusPx: Float) : DropShadowDrawMode
    data object GenericPath : DropShadowDrawMode
}

/**
 * Classifies how [iosDropShadow] should rasterize its blurred silhouette:
 * - Uniform radii (`CircleShape`, `ContinuousCapsule`, `continuousRect(r)`, tablet sheets, buttons,
 *   alerts, menus) and phone sheets (`.large` top-rounded / `.medium` split top+bottom radii) draw
 *   via `nativeCanvas.drawRoundRect`, hitting Skia's hardware analytical blurred-RRect shader
 *   (`<0.15ms` GPU, ZERO CPU `BlurMaskFilter` rasterization, ZERO full-screen texture uploads!).
 * - Because a 12–26dp Gaussian blur smears away `<0.11dp` G2 squircle shoulder deltas (`<0.5/255`),
 *   the visual silhouette is indistinguishable while keeping exact G2 clip & rim paths intact.
 */
internal object DropShadowGeometry {
    fun classify(
        widthPx: Float,
        heightPx: Float,
        radiiPx: FloatArray,
        blurRadiusPx: Float,
    ): DropShadowDrawMode {
        if (radiiPx.size < 4 || widthPx <= 0f || heightPx <= 0f) return DropShadowDrawMode.GenericPath
        val tl = radiiPx[0].coerceAtLeast(0f)
        val tr = radiiPx[1].coerceAtLeast(0f)
        val br = radiiPx[2].coerceAtLeast(0f)
        val bl = radiiPx[3].coerceAtLeast(0f)
        val maxR = maxOf(tl, tr, br, bl)
        val minR = minOf(tl, tr, br, bl)
        if (maxR - minR < 0.5f) {
            return DropShadowDrawMode.UniformRoundRect(maxR)
        }
        val topSymmetric = abs(tl - tr) < 0.5f
        val bottomSymmetric = abs(bl - br) < 0.5f
        if (!topSymmetric || !bottomSymmetric) return DropShadowDrawMode.GenericPath
        val topR = (tl + tr) * 0.5f
        val botR = (bl + br) * 0.5f
        if (botR < 0.5f && topR > 0.5f) {
            return DropShadowDrawMode.TopRoundedBottomFlush(topR)
        }
        val minSplitHeight = (maxOf(topR, botR) + blurRadiusPx * 2.5f) * 2f
        if (heightPx >= minSplitHeight) {
            return DropShadowDrawMode.SplitTopBottomRoundRect(topR, botR)
        }
        return if (abs(topR - botR) <= blurRadiusPx * 0.6f) {
            DropShadowDrawMode.UniformRoundRect((topR + botR) * 0.5f)
        } else {
            DropShadowDrawMode.GenericPath
        }
    }
}

/**
 * Draw-phase dynamic variant of [iosDropShadow] that reads [shapeProvider] and [offsetYPxProvider]
 * strictly inside `drawBehind` so animated outlines (e.g. phone `.medium` ↔ `.large` sheets) render
 * at 120Hz with zero per-frame recompositions.
 */
@Composable
internal fun Modifier.iosDropShadow(
    shapeProvider: () -> Shape,
    radius: Dp,
    offsetYPxProvider: () -> Float,
    color: Color,
    punchOutInterior: Boolean = true,
): Modifier {
    if (color.alpha <= 0.001f || radius <= 0.dp) return this
    val cache = remember { ShadowPathCache() }
    val frameworkPaint = remember {
        android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
            style = android.graphics.Paint.Style.FILL
        }
    }
    return this.drawBehind {
        val radiusPx = radius.toPx()
        if (!radiusPx.isFinite() || radiusPx <= 0.5f || !size.width.isFinite() || !size.height.isFinite() || size.width <= 0f || size.height <= 0f) {
            return@drawBehind
        }
        val shape = shapeProvider()
        val offsetYPx = offsetYPxProvider()
        val radii = cache.getOrResolveRadii(size, shape, layoutDirection, this)
        val drawMode = if (radii != null) {
            DropShadowGeometry.classify(size.width, size.height, radii, radiusPx)
        } else {
            DropShadowDrawMode.GenericPath
        }
        val clipOrFallbackPath = if (punchOutInterior || drawMode == DropShadowDrawMode.GenericPath) {
            cache.getOrBuild(size, shape, layoutDirection, this)
        } else {
            null
        }
        frameworkPaint.color = color.toArgb()
        if (abs(cache.radiusPx - radiusPx) > 0.05f) {
            cache.radiusPx = radiusPx
            frameworkPaint.maskFilter = BlurMaskFilter(radiusPx, BlurMaskFilter.Blur.NORMAL)
        }
        drawIntoCanvas { canvas ->
            val native = canvas.nativeCanvas
            native.save()
            if (punchOutInterior && clipOrFallbackPath != null) {
                canvas.clipPath(clipOrFallbackPath, ClipOp.Difference)
            }
            native.translate(0f, offsetYPx)
            val w = size.width
            val h = size.height
            when (drawMode) {
                is DropShadowDrawMode.UniformRoundRect -> {
                    native.drawRoundRect(0f, 0f, w, h, drawMode.radiusPx, drawMode.radiusPx, frameworkPaint)
                }
                is DropShadowDrawMode.TopRoundedBottomFlush -> {
                    val pad = radiusPx * 3f + 4f
                    val r = drawMode.topRadiusPx
                    native.clipRect(-pad, -pad, w + pad, h)
                    native.drawRoundRect(0f, 0f, w, h + r, r, r, frameworkPaint)
                }
                is DropShadowDrawMode.SplitTopBottomRoundRect -> {
                    val pad = radiusPx * 3f + 4f
                    val midY = h * 0.5f
                    native.save()
                    native.clipRect(-pad, -pad, w + pad, midY)
                    native.drawRoundRect(0f, 0f, w, h, drawMode.topRadiusPx, drawMode.topRadiusPx, frameworkPaint)
                    native.restore()
                    native.save()
                    native.clipRect(-pad, midY, w + pad, h + pad)
                    native.drawRoundRect(0f, 0f, w, h, drawMode.bottomRadiusPx, drawMode.bottomRadiusPx, frameworkPaint)
                    native.restore()
                }
                DropShadowDrawMode.GenericPath -> {
                    clipOrFallbackPath?.let { native.drawPath(it.asAndroidPath(), frameworkPaint) }
                }
            }
            native.restore()
        }
    }
}

private class ShadowPathCache {
    var w: Float = -1f
    var h: Float = -1f
    var shape: Shape? = null
    var layoutDirection: LayoutDirection? = null
    var path: Path? = null
    var radiiW: Float = -1f
    var radiiH: Float = -1f
    var radiiShape: Shape? = null
    var radiiDir: LayoutDirection? = null
    var radiiDensity: Float = -1f
    var radii: FloatArray? = null
    var radiusPx: Float = -1f

    fun getOrResolveRadii(
        size: androidx.compose.ui.geometry.Size,
        shape: Shape,
        layoutDirection: LayoutDirection,
        density: androidx.compose.ui.unit.Density,
    ): FloatArray? {
        if (abs(radiiW - size.width) < 0.25f &&
            abs(radiiH - size.height) < 0.25f &&
            radiiShape === shape &&
            radiiDir == layoutDirection &&
            abs(radiiDensity - density.density) < 0.001f
        ) {
            return radii
        }
        val resolved = if (shape == CircleShape || shape is com.kyant.shapes.RoundedRectangularShape || shape is CornerBasedShape) {
            IOSLiquidGlass.resolveCornerRadiiPx(shape, size, layoutDirection, density)
        } else {
            null
        }
        radiiW = size.width
        radiiH = size.height
        radiiShape = shape
        radiiDir = layoutDirection
        radiiDensity = density.density
        radii = resolved
        return resolved
    }

    fun getOrBuild(
        size: androidx.compose.ui.geometry.Size,
        shape: Shape,
        layoutDirection: LayoutDirection,
        density: androidx.compose.ui.unit.Density,
    ): Path {
        val existing = path
        if (existing != null && abs(w - size.width) < 0.25f && abs(h - size.height) < 0.25f && this.shape == shape && this.layoutDirection == layoutDirection) {
            return existing
        }
        val built = Path().apply { addOutline(shape.createOutline(size, layoutDirection, density)) }
        w = size.width
        h = size.height
        this.shape = shape
        this.layoutDirection = layoutDirection
        path = built
        return built
    }
}

/**
 * Hairline contrast rim for API 31–32 / solid fallback paths, darkest at the left & right curved ends.
 */
@Composable
private fun Modifier.rim(shape: Shape, @Suppress("UNUSED_PARAMETER") dark: Boolean): Modifier {
    val c = UIKit.colors
    val ends = c.glassRimEnds
    val middle = c.glassRimMiddle
    val maxCorner = with(androidx.compose.ui.platform.LocalDensity.current) { 32.dp.toPx() }
    // A hairline: `border` rounds its width up to whole pixels (2 px here, 0.76 dp), so its strength is set by alpha,
    // matched to iOS by summed darkness across the edge at equal physical size (iOS: 2 px at 3x, 214/175 at the ends
    // and 240/230 along the top over 254). The dark part covers only the rounded ends — the
    // corner radius (half the height for capsules, at most 32 dp for panels), not a share of the width — so the long
    // top and bottom edges of a wide panel stay faint, as on iOS.
    val brush = remember(ends, middle, maxCorner) {
        object : androidx.compose.ui.graphics.ShaderBrush() {
            override fun createShader(size: androidx.compose.ui.geometry.Size): androidx.compose.ui.graphics.Shader {
                val f = if (size.width > 0f) (minOf(size.height / 2f, maxCorner) / size.width).coerceIn(0.01f, 0.5f) else 0.18f
                return androidx.compose.ui.graphics.LinearGradientShader(
                    from = Offset.Zero, to = Offset(size.width, 0f),
                    colors = listOf(ends, middle, middle, ends),
                    colorStops = listOf(0f, f, 1f - f, 1f),
                )
            }
        }
    }
    return this.border(0.5.dp, brush, shape)
}

/** The soft darkening just inside the edge of light-mode glass (API 31–32 fallback). */
private fun edgeInnerShadow() = com.kyant.backdrop.shadow.InnerShadow(
    radius = 6.dp,
    offset = DpOffset(0.dp, 1.dp),
    color = Color.Black.copy(alpha = 0.06f),
)

/** Kyant highlight along the top and bottom edges (API 31–32 fallback). */
internal fun edgeHighlight(dark: Boolean) = com.kyant.backdrop.highlight.Highlight(
    width = 1.dp,
    blurRadius = 1.dp,
    alpha = if (dark) 0.45f else 0.6f,
    style = com.kyant.backdrop.highlight.HighlightStyle.Default(angle = 90f, falloff = 2f),
)

/** iOS `AppGlassButton` (G2 continuous capsule, `controlSize(.large)`): regular glass or prominent. */
@Composable
fun GlassButton(
    title: String?,
    modifier: Modifier = Modifier,
    symbol: String? = null,
    prominent: Boolean = false,
    destructive: Boolean = false,
    loading: Boolean = false,
    enabled: Boolean = true,
    font: UIKitFont = UIKitFonts.body,
    height: Dp = UIKitMetrics.glassButtonHeight,
    onClick: () -> Unit,
) {
    val interactive = enabled && !loading
    val interaction = remember { MutableInteractionSource() }
    var immediateDown by remember { mutableStateOf(false) }
    var pressPosition by remember { mutableStateOf(Offset.Unspecified) }
    val interactionPressed by interaction.collectIsPressedAsState()
    val pressed = (immediateDown || interactionPressed) && interactive
    val pressGlow by animateGlassPressGlow(pressed)
    val c = UIKit.colors
    val content = when {
        prominent && destructive -> Color.White
        prominent -> c.primaryControlForeground
        destructive -> c.red
        else -> c.label
    }
    val shape = if (title == null) CircleShape else ContinuousCapsule
    val fillOverride = if (prominent && destructive) c.red else null
    Box(
        modifier
            .height(height)
            .then(if (title == null) Modifier.width(height) else Modifier)
            .pressable(
                Press.Scale,
                interactive,
                interaction = interaction,
                onPressedChange = { immediateDown = it },
                onPressPositionChange = { pressPosition = it },
                onClick = onClick,
            )
            .glass(
                shape = shape,
                kind = if (prominent) GlassKind.Prominent else GlassKind.Button,
                pressed = pressGlow,
                pressPosition = pressPosition,
                fillOverride = fillOverride,
            )
            .padding(horizontal = if (title == null) 0.dp else UIKitMetrics.glassButtonHorizontalPadding),
        contentAlignment = Alignment.Center,
    ) {
        val effectiveContent = content.copy(alpha = if (enabled) 1f else 0.4f)
        CompositionLocalProvider(LocalContentColor provides effectiveContent) {
            Row(horizontalArrangement = Arrangement.spacedBy(UIKitMetrics.glassButtonIconGap), verticalAlignment = Alignment.CenterVertically) {
                if (loading) {
                    UIKitSpinner(size = 16.dp, color = effectiveContent)
                } else {
                    symbol?.let { UIKitSymbol(it, size = if (height < 40.dp) 15.dp else 19.dp) }
                }
                title?.let { UIKitText(it, font = font, maxLines = 1) }
            }
        }
    }
}

/** The toolbar / sheet circle buttons (44 dp glass circles). */
@Composable
fun GlassCircleButton(
    symbol: String,
    label: String,
    size: Dp = UIKitMetrics.toolbarButtonDiameter,
    iconSize: Dp = UIKitMetrics.toolbarIcon,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    var immediateDown by remember { mutableStateOf(false) }
    var pressPosition by remember { mutableStateOf(Offset.Unspecified) }
    val interactionPressed by interaction.collectIsPressedAsState()
    val pressed = enabled && (immediateDown || interactionPressed)
    val pressGlow by animateGlassPressGlow(pressed)
    Box(
        modifier
            .size(size)
            .graphicsLayer { alpha = if (enabled) 1f else 0.42f }
            .pressable(
                Press.Scale,
                enabled = enabled,
                label = label,
                interaction = interaction,
                onPressedChange = { immediateDown = it },
                onPressPositionChange = { pressPosition = it },
                onClick = onClick,
            )
            .glass(CircleShape, pressed = pressGlow, pressPosition = pressPosition),
        contentAlignment = Alignment.Center,
    ) { UIKitSymbol(symbol, size = iconSize) }
}

/** One glass surface and press spring for adjacent toolbar actions, matching iOS 26 `ToolbarItemGroup` exact `96×44pt` (`44 + 8 + 44`) geometry. */
@Composable
fun GlassToolbarGroup(content: @Composable RowScope.(MutableInteractionSource) -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    var immediateDown by remember { mutableStateOf(false) }
    var pressPosition by remember { mutableStateOf(Offset.Unspecified) }
    val interactionPressed by interaction.collectIsPressedAsState()
    val pressed = immediateDown || interactionPressed
    val progress by animateFloatAsState(if (pressed) 1f else 0f, UIKitMotion.liquidPress, label = "toolbarGroupPress")
    val pressGlow by animateGlassPressGlow(pressed)
    Row(
        Modifier
            .height(UIKitMetrics.toolbarButtonDiameter)
            .observeImmediatePress(
                enabled = true,
                onPositionChange = { pressPosition = it },
            ) { immediateDown = it }
            .graphicsLayer { liquidScale(progress) }
            .glass(ContinuousCapsule, pressed = pressGlow, pressPosition = pressPosition),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) { content(interaction) }
}

/** A separate accessible hit target inside a shared glass toolbar, without its own rim or background. */
@Composable
fun GlassToolbarAction(
    symbol: String,
    label: String,
    interaction: MutableInteractionSource,
    iconSize: Dp = 19.dp,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val baseTint = LocalContentColor.current
    val tint = if (enabled) baseTint else baseTint.copy(alpha = 0.35f)
    Box(
        modifier
            .size(width = UIKitMetrics.toolbarButtonDiameter, height = UIKitMetrics.toolbarButtonDiameter)
            .let { base ->
                if (enabled) base.pressable(Press.None, label = label, interaction = interaction, onClick = onClick) else base
            },
        contentAlignment = Alignment.Center,
    ) { UIKitSymbol(symbol, size = iconSize, tint = tint) }
}

/** A glass capsule label (到底部, toasts). */
@Composable
fun GlassCapsule(modifier: Modifier = Modifier, minHeight: Dp, horizontal: Dp, vertical: Dp = 0.dp, content: @Composable () -> Unit) {
    Box(
        modifier.defaultMinSize(minHeight = minHeight).glass(ContinuousCapsule).padding(horizontal = horizontal, vertical = vertical),
        contentAlignment = Alignment.Center,
    ) { content() }
}

@Suppress("unused")
private fun Modifier.fullWidth() = fillMaxWidth()

