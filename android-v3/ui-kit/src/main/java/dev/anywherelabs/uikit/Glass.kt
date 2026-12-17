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
import androidx.compose.runtime.getValue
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
import android.os.Build
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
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

/** Native content that frosted glass may blur (the sidebar list); the thread goes through `LocalWebBackdrop`. */
class FrostedSource {
    internal var layer: GraphicsLayer? = null
    internal var origin = Offset.Zero
    /** Bumped on every recording so the glass over it redraws (one frame later). */
    internal var version by mutableIntStateOf(0)
}

val LocalFrostedSource = staticCompositionLocalOf<FrostedSource?> { null }

/** Records this content (a native, non-WebView area) so `aaFrostedGlass` over it can blur it. */
@Composable
fun Modifier.frostedSource(source: FrostedSource?): Modifier {
    if (source == null) return this
    val glassOn = LocalGlassMode.current == GlassMode.Blur && Build.VERSION.SDK_INT >= 31
    val overlayCovering = (LocalOverlayCount.current?.value ?: 0) > 0
    if (!glassOn || overlayCovering) return this
    val layer = rememberGraphicsLayer()
    val lastRecordNs = remember { LongArray(1) }
    source.layer = layer
    return this
        .onGloballyPositioned { source.origin = it.positionInRoot() }
        .drawWithContent {
            val now = System.nanoTime()
            // Throttle full-list GraphicsLayer capture & RenderEffect invalidation (~15fps) so 60fps
            // spinners inside the sidebar never saturate RenderThread or trigger an infinite draw loop.
            if (lastRecordNs[0] == 0L || now - lastRecordNs[0] >= 66_000_000L) {
                lastRecordNs[0] = now
                layer.record { this@drawWithContent.drawContent() }
                drawLayer(layer)
                source.version++
            } else {
                this@drawWithContent.drawContent()
            }
        }
}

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

/** True inside the phone `Sidebar` pane so its frozen backdrop refreshes once on each new drawer reveal (`openEpoch`). */
val LocalIsSidebarBackdropScope = staticCompositionLocalOf { false }

/** Call from an opaque sheet while it is composed (shown or animating out). */
@Composable
fun RegisterOverlay() {
    val count = LocalOverlayCount.current ?: return
    androidx.compose.runtime.DisposableEffect(count) { count.value++; onDispose { count.value-- } }
}

/** Call from a translucent Liquid Glass modal/menu/toast overlay so `Root` records `rootOverlayBackdrop` on demand. */
@Composable
fun RegisterGlassOverlay() {
    RegisterOverlay()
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
fun Modifier.glass(shape: Shape, kind: GlassKind = GlassKind.Regular, pressed: Float = 0f,
                   exportTo: LayerBackdrop? = null,
                   /** The size the blur radius follows, if not the drawn size (a sheet sliding off screen: its visible part). */
                   blurSize: (() -> androidx.compose.ui.geometry.Size)? = null,
                   fillOverride: Color? = null): Modifier {
    val mode = LocalGlassMode.current
    val source = LocalFrostedSource.current
    val web = LocalWebBackdrop.current
    val c = UIKit.colors
    val dark = LocalDark.current
    if (kind == GlassKind.Prominent) {
        // Prominent Liquid Glass capsule (e.g. Sidebar "新对话", primary CTAs): G2 continuous shape + calibrated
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
                if (pressed > 0f) drawOutline(shape.createOutline(size, layoutDirection, this),
                    (if (prominentIsLightFill) Color.Black else Color.White).copy(alpha = 0.18f * pressed))
            }
    }
    val on = mode == GlassMode.Blur && Build.VERSION.SDK_INT >= 31
    val webBlur = on && web != null
    val nativeBlur = on && !webBlur && source != null && kind != GlassKind.Button
    val frost = LocalGlassFrost.current
    val density = LocalDensity.current
    val radius = with(density) {
        val baseDp = if (kind == GlassKind.Sheet) 24f else 10f + 12f * frost
        baseDp.dp.toPx()
    }
    // Solid / native-blur glass: top-and-bottom specular edge that fades out at the sides.
    val stroke = Modifier.border(1.dp, Brush.verticalGradient(0f to c.glassStrokeTop, 0.3f to Color.Transparent,
        0.7f to Color.Transparent, 1f to c.glassStrokeBottom), shape)
    val solid = when (kind) {
        GlassKind.Sheet -> c.sheetBackgroundOpaque
        GlassKind.Button -> c.glassButtonTint
        else -> c.glassTintOpaque
    }
    val translucent = when {
        kind == GlassKind.Sheet -> c.sheetBackground
        dark -> Color(0xFF1E1E20).copy(alpha = 0.42f + 0.32f * frost)
        else -> Color.White.copy(alpha = 0.44f + 0.30f * frost)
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
                    blurSize = blurSize,
                )
            }
            // Exported surfaces (`Composer`, `ApprovalDock`) keep Kyant `drawBackdrop` for nested `OnGlass`
            // children, with folded 5-tap micro-soften, fused bloom, and tightened 20dp offscreen padding.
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
                if (pressed > 0f) drawRect(c.glassPressed.copy(alpha = c.glassPressed.alpha * pressed))
            },
        )
    }

    val blurLayer = if (nativeBlur) rememberGraphicsLayer() else null
    var origin by remember { mutableStateOf(Offset.Zero) }
    val isSheet = kind == GlassKind.Sheet

    // API 33+ static-canvas Liquid Glass path (inside `ModalSheet`, `NewSessionScreen` phone, etc. where
    // `LocalWebBackdrop` is null): uses the exact same analytical 1.0× AGSL polar specular rim, hairline
    // contour, Light-mode 3D inner bevel, tone base, and outer drop shadow as live `downsampledLiquidGlass`,
    // with ZERO extra FBOs so every non-prominent glass button looks 100% identical across the entire app!
    if (on && !nativeBlur && Build.VERSION.SDK_INT >= 33) {
        return this.staticLiquidGlass(
            shape = shape,
            dark = dark,
            frost = frost,
            isSheet = isSheet,
            pressed = pressed,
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
        .then(if (nativeBlur) Modifier.onGloballyPositioned { origin = it.positionInRoot() } else Modifier)
        .drawBehind {
            val clip = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawBehind)) }
            val src = source?.layer
            if (blurLayer != null && src != null) {
                @Suppress("UNUSED_VARIABLE") val v = source.version
                blurLayer.renderEffect = BlurEffect(radius, radius, TileMode.Clamp)
                val dx = source.origin.x - origin.x
                val dy = source.origin.y - origin.y
                blurLayer.record(IntSize(size.width.toInt(), size.height.toInt())) {
                    drawRect(c.background)
                    translate(dx, dy) { drawLayer(src) }
                }
                clipPath(clip) { drawLayer(blurLayer) }
            }
            clipPath(clip) {
                // A source may not have recorded its first frame yet: stay opaque until it exists.
                drawRect(if (blurLayer != null && src != null) translucent else solid)
                if (pressed > 0f) drawRect(c.glassPressed.copy(alpha = c.glassPressed.alpha * pressed))
            }
        }
        .then(stroke)
        .then(Modifier.rim(shape, dark))
}

/**
 * Zero-FBO analytical Liquid Glass renderer for API 33+ surfaces over uniform canvases (`ModalSheet` buttons,
 * sheet close/back circles, phone `NewSessionScreen`, etc.): shares the exact same `IOSLiquidGlass` base tone,
 * 1.0× `RIM_SPEC_AGSL` (`BlendMode.Screen`), 1.0× `RIM_HAIR_AGSL` (`BlendMode.Multiply` + Light inner bevel),
 * and calibrated outer drop shadow as [downsampledLiquidGlass].
 */
@androidx.annotation.RequiresApi(Build.VERSION_CODES.TIRAMISU)
@Composable
private fun Modifier.staticLiquidGlass(
    shape: Shape,
    dark: Boolean,
    frost: Float,
    isSheet: Boolean,
    pressed: Float,
): Modifier {
    val baseFill = IOSLiquidGlass.staticBaseGlassColor(dark = dark, frost = frost, isSheet = isSheet)
    val shadowSpec = IOSLiquidGlass.outerShadow(dark, isSheet)
    val rimSpecShader = remember { IOSLiquidGlass.newRimSpecShader() }
    val rimHairShader = remember { IOSLiquidGlass.newRimHairShader() }
    val rimSpecBrush = remember(rimSpecShader) { ShaderBrush(rimSpecShader) }
    val rimHairBrush = remember(rimHairShader) { ShaderBrush(rimHairShader) }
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
                IOSLiquidGlass.updateRimSpecShader(
                    shader = rimSpecShader,
                    size = size,
                    cornerRadiiPx = radii,
                    density = density,
                    dark = dark,
                    pressed = pressed,
                )
                IOSLiquidGlass.updateRimHairShader(
                    shader = rimHairShader,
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
            clipPath(clipPath) {
                drawRect(baseFill)
                drawRect(brush = rimSpecBrush, blendMode = BlendMode.Screen)
                drawRect(brush = rimHairBrush, blendMode = BlendMode.Multiply)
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
                IOSLiquidGlass.updateRimSpecShader(
                    shader = rimSpecShader,
                    size = size,
                    cornerRadiiPx = radii,
                    density = density,
                    dark = true,
                    pressed = pressed,
                )
                IOSLiquidGlass.updateRimHairShader(
                    shader = rimHairShader,
                    size = size,
                    cornerRadiiPx = radii,
                    density = density,
                    dark = false,
                    pressed = pressed,
                    includeLightInnerBevel = true,
                )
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
                if (!lightFill) {
                    drawRect(brush = rimSpecBrush, blendMode = BlendMode.Screen)
                } else {
                    drawRect(brush = rimHairBrush, blendMode = BlendMode.Multiply)
                    if (pressed > 0f) drawRect(Color.Black.copy(alpha = 0.14f * pressed))
                }
            }
        }
}

/**
 * Downsampled Liquid Glass renderer (API 33+):
 * 1. Captures & processes interior refraction, Skia hardware pyramid blur, polarity envelope, CAS edge
 *    reconstruction, soft-light bloom, vibrancy, and piecewise-50% tone at **0.50× linear scale (25% pixels!)**
 *    (or `0.75×` at ultra-clear `frost < 0.20`).
 * 2. Upsamples the cached `opticalLayer` via hardware bilinear filtering straight into the native 1.0× clipped shape.
 * 3. Renders razor-crisp **1.0× native-resolution** specular highlights (`BlendMode.Screen`) and `0.72dp`
 *    boundary hairline contours (`BlendMode.Multiply`) analytically with ZERO extra offscreen FBOs.
 * 4. Reuses the cached VRAM `opticalLayer` directly while `LocalBackdropFreeze.frozen` is true (drawer slide).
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
    blurSize: (() -> androidx.compose.ui.geometry.Size)?,
): Modifier {
    val freeze = LocalBackdropFreeze.current
    val inSidebar = LocalIsSidebarBackdropScope.current
    val backdropFallback = UIKit.colors.background
    val opticalLayer = rememberGraphicsLayer()
    val coordsHolder = remember { arrayOfNulls<LayoutCoordinates>(1) }
    var coordsReady by remember { mutableStateOf(false) }
    // Track `positionInRoot` in Snapshot State read ONLY inside `drawBehind` (Draw-phase invalidation,
    // zero recomposition!) so translating glass controls (`Composer` / `[↓ 到底部]` / `TodoDockPill`
    // sliding with IME, Composer morph, or Sheet drag) ALWAYS re-record `opticalLayer` at the live
    // screen offset instead of reusing a stale `translate(-oldX, -oldY)` baked into the RenderNode!
    var positionInRoot by remember { mutableStateOf(Offset.Unspecified) }

    val cache = remember { DownsampledGlassCache() }
    val refractShader = remember { IOSLiquidGlass.newRefractShader() }
    val postInteriorShader = remember { IOSLiquidGlass.newPostInteriorShader() }
    val rimSpecShader = remember { IOSLiquidGlass.newRimSpecShader() }
    val rimHairShader = remember { IOSLiquidGlass.newRimHairShader() }
    val rimSpecBrush = remember(rimSpecShader) { ShaderBrush(rimSpecShader) }
    val rimHairBrush = remember(rimHairShader) { ShaderBrush(rimHairShader) }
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
            val pos = coords.positionInRoot()
            if (positionInRoot != pos) positionInRoot = pos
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

            // Exclude `pressed` from interior `RenderEffect` invalidation so touching/releasing buttons
            // never rebuilds the multi-stage blur DAG or triggers an offscreen backdrop re-record.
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
            )
            val pressedChanged = abs(cache.rimPressed - pressed) >= 0.005f
            if (keyChanged || cache.plan == null) {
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
                    refractShader = refractShader,
                    postInteriorShader = postInteriorShader,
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
                    plan = plan,
                    outlinePath = Path().apply { addOutline(shape.createOutline(size, layoutDirection, this@drawBehind)) },
                )
                opticalLayer.renderEffect = plan.renderEffect.asComposeRenderEffect()
                IOSLiquidGlass.updateRimSpecShader(
                    shader = rimSpecShader,
                    size = size,
                    cornerRadiiPx = plan.cornerRadiiFullPx,
                    density = density,
                    dark = dark,
                    pressed = pressed,
                )
                IOSLiquidGlass.updateRimHairShader(
                    shader = rimHairShader,
                    size = size,
                    cornerRadiiPx = plan.cornerRadiiFullPx,
                    density = density,
                    dark = dark,
                    pressed = pressed,
                )
                cache.rimPressed = pressed
                cache.hasRecorded = false
            } else if (pressedChanged) {
                val plan = cache.plan
                if (plan != null) {
                    IOSLiquidGlass.updateRimSpecShader(
                        shader = rimSpecShader,
                        size = size,
                        cornerRadiiPx = plan.cornerRadiiFullPx,
                        density = density,
                        dark = dark,
                        pressed = pressed,
                    )
                    IOSLiquidGlass.updateRimHairShader(
                        shader = rimHairShader,
                        size = size,
                        cornerRadiiPx = plan.cornerRadiiFullPx,
                        density = density,
                        dark = dark,
                        pressed = pressed,
                    )
                    cache.rimPressed = pressed
                }
            }

            val plan = cache.plan ?: return@drawBehind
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
                val s = plan.sampleScale
                val padS = plan.padScaledPx
                opticalLayer.record(IntSize(plan.recWidthPx, plan.recHeightPx)) {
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
                cache.hasRecorded = true
                cache.recordedEpoch = currentEpoch
                cache.recordedPos = currentPos
                cache.lastRecordNs = nowNs
            }

            val invS = 1f / plan.sampleScale
            clipPath(clipPath) {
                scale(invS, invS, pivot = Offset.Zero) {
                    translate(-plan.padScaledPx, -plan.padScaledPx) {
                        drawLayer(opticalLayer)
                    }
                }
                if (pressed > 0.005f) {
                    drawRect(pressedTint.copy(alpha = pressedTint.alpha * pressed.coerceIn(0f, 1f)))
                }
                // Analytical 1.0x native-resolution specular rim (`Screen`) + jewel hairline contour (`Multiply`)!
                drawRect(brush = rimSpecBrush, blendMode = BlendMode.Screen)
                drawRect(brush = rimHairBrush, blendMode = BlendMode.Multiply)
            }
        }
}

private class DownsampledGlassCache {
    var w: Float = -1f
    var h: Float = -1f
    var visW: Float = -1f
    var visH: Float = -1f
    var density: Float = -1f
    var dark: Boolean = false
    var frost: Float = -1f
    var isSheet: Boolean = false
    var rimPressed: Float = -1f
    var shape: Shape? = null
    var layoutDirection: LayoutDirection? = null
    var plan: IOSLiquidGlass.DownsampledGlassPlan? = null
    var outlinePath: Path? = null
    var hasRecorded: Boolean = false
    var recordedEpoch: Int = -1
    var recordedPos: Offset = Offset.Unspecified
    var lastRecordNs: Long = 0L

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
    ): Boolean =
        abs(this.w - w) < 0.25f &&
            abs(this.h - h) < 0.25f &&
            abs(this.visW - visW) < 0.5f &&
            abs(this.visH - visH) < 0.5f &&
            abs(this.density - density) < 0.001f &&
            this.dark == dark &&
            abs(this.frost - frost) < 0.002f &&
            this.isSheet == isSheet &&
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
        plan: IOSLiquidGlass.DownsampledGlassPlan,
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
        this.shape = shape
        this.layoutDirection = layoutDirection
        this.plan = plan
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
        val offsetYPx = offsetY.toPx()
        val path = cache.getOrBuild(size, shape, layoutDirection, this)
        val androidPath = path.asAndroidPath()
        frameworkPaint.color = color.toArgb()
        if (abs(cache.radiusPx - radiusPx) > 0.05f) {
            cache.radiusPx = radiusPx
            frameworkPaint.maskFilter = BlurMaskFilter(radiusPx, BlurMaskFilter.Blur.NORMAL)
        }
        drawIntoCanvas { canvas ->
            val native = canvas.nativeCanvas
            native.save()
            if (punchOutInterior) {
                canvas.clipPath(path, ClipOp.Difference)
            }
            native.translate(0f, offsetYPx)
            native.drawPath(androidPath, frameworkPaint)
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
    var radiusPx: Float = -1f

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
 * Candidate `scrim` (`--es panel scrim`): text on a Kyant panel over the thread gets a soft backing of the panel's
 * own tint, as opaque as the worst case needs (contrast.py: 0.76 light / 0.73 dark), only behind the text.
 */
@Composable
fun Modifier.textScrim(): Modifier {
    return this
    if (LocalGlassMode.current != GlassMode.Blur || LocalWebBackdrop.current == null || Build.VERSION.SDK_INT < 31) return this
    val c = UIKit.colors
    val dark = LocalDark.current
    val color = c.liquidPanelSurface.copy(alpha = if (dark) 0.73f else 0.76f)
    return drawBehind {
        val padX = 6.dp.toPx(); val padY = 2.dp.toPx()
        drawRoundRect(color, topLeft = Offset(-padX, -padY), size = androidx.compose.ui.geometry.Size(size.width + 2 * padX, size.height + 2 * padY),
            cornerRadius = androidx.compose.ui.geometry.CornerRadius(8.dp.toPx()))
    }
}

/**
 * Hairline contrast rim for API 31–32 / nativeBlur / solid fallback paths, darkest at the left & right curved ends.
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
    val interactionPressed by interaction.collectIsPressedAsState()
    val pressed = (immediateDown || interactionPressed) && interactive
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
                onClick = onClick,
            )
            .glass(
                shape = shape,
                kind = if (prominent) GlassKind.Prominent else GlassKind.Button,
                pressed = if (pressed) 1f else 0f,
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
    val interactionPressed by interaction.collectIsPressedAsState()
    val pressed = enabled && (immediateDown || interactionPressed)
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
                onClick = onClick,
            )
            .glass(CircleShape, pressed = if (pressed) 1f else 0f),
        contentAlignment = Alignment.Center,
    ) { UIKitSymbol(symbol, size = iconSize) }
}

/** One glass surface and press spring for adjacent toolbar actions, matching iOS 26 `ToolbarItemGroup` exact `96×44pt` (`44 + 8 + 44`) geometry. */
@Composable
fun GlassToolbarGroup(content: @Composable RowScope.(MutableInteractionSource) -> Unit) {
    val interaction = remember { MutableInteractionSource() }
    var immediateDown by remember { mutableStateOf(false) }
    val interactionPressed by interaction.collectIsPressedAsState()
    val pressed = immediateDown || interactionPressed
    val progress by animateFloatAsState(if (pressed) 1f else 0f, UIKitMotion.liquidPress, label = "toolbarGroupPress")
    Row(
        Modifier
            .height(UIKitMetrics.toolbarButtonDiameter)
            .observeImmediatePress(true) { immediateDown = it }
            .graphicsLayer { liquidScale(progress) }
            .glass(ContinuousCapsule, pressed = if (pressed) 1f else 0f),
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

