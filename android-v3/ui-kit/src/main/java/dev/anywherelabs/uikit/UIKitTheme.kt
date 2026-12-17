package dev.anywherelabs.uikit

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.LocalOverscrollFactory
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.State
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.GraphicsLayerScope
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import android.provider.Settings
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Resolves a CSS-like semantic font weight (400..700) to the host app's calibrated [FontFamily]. */
fun interface UiFontFamilyResolver {
    fun resolve(weight: Int): FontFamily
}

val LocalUIKitColors = staticCompositionLocalOf { UIKitLightColors }
val LocalDark = staticCompositionLocalOf { false }
val LocalContentColor = staticCompositionLocalOf { Color.Black }

/** Set to `false` inside offscreen / sliding drawers to pause all spinners without recomposing subtrees. */
val LocalSpinnersActive = compositionLocalOf { true }

/**
 * When `true`, large positional flights (navigation push/pop slides, modal sheet travel)
 * fall back to a short crossfade ([UIKitMotion.reducedMotionFadeMs]). Defaults to reading
 * Android's `Settings.Global.ANIMATOR_DURATION_SCALE == 0f` and can be overridden via [UIKitTheme].
 */
val LocalReducedMotion = compositionLocalOf { false }

@Composable
internal fun rememberSystemReducedMotion(): Boolean {
    val context = LocalContext.current
    return remember(context) {
        runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
}

/** Injectable font resolver so host apps can supply custom variable fonts (e.g. MiSans VF) without coupling `:ui-kit`. */
val LocalUiFontFamilyResolver = staticCompositionLocalOf {
    UiFontFamilyResolver { FontFamily.Default }
}

/**
 * Global fallback resolver for non-Composable `UIKitFont.style(...)` calls outside composition.
 * Host apps can set this once during `Application.onCreate` alongside providing [LocalUiFontFamilyResolver].
 */
@Volatile
var DefaultUiFontFamilyResolver: UiFontFamilyResolver = UiFontFamilyResolver { FontFamily.Default }

object UIKit {
    val colors: UIKitColors @Composable get() = LocalUIKitColors.current
}

/**
 * Root theme provider for iOS 26 UIKit-on-Compose surfaces (zero Material dependency).
 * Disables Android 12+ vertical font-stretch overscroll across Compose scroll containers so
 * sidebars, sheets, and grouped lists never warp typography under Liquid Glass.
 */
@Composable
fun UIKitTheme(
    dark: Boolean,
    colors: UIKitColors = if (dark) UIKitDarkColors else UIKitLightColors,
    fontResolver: UiFontFamilyResolver? = null,
    symbolResolver: SymbolResolver? = null,
    strings: UIKitStrings? = null,
    reducedMotion: Boolean? = null,
    /** Enables iOS-style rubber-band overscroll across Compose lists (automatically disabled under Reduced Motion). */
    rubberBandOverscroll: Boolean = false,
    content: @Composable () -> Unit,
) {
    val inheritedFontResolver = LocalUiFontFamilyResolver.current
    val inheritedSymbolResolver = LocalSymbolResolver.current
    val inheritedStrings = LocalUIKitStrings.current
    val systemReducedMotion = rememberSystemReducedMotion()
    val effectiveReducedMotion = reducedMotion ?: systemReducedMotion
    val overscrollFactory = rememberUIKitRubberBandOverscrollFactory(
        enabled = rubberBandOverscroll && !effectiveReducedMotion,
    )
    CompositionLocalProvider(
        LocalUIKitColors provides colors,
        LocalDark provides dark,
        LocalContentColor provides colors.label,
        LocalOverscrollFactory provides overscrollFactory,
        LocalReducedMotion provides effectiveReducedMotion,
        LocalUiFontFamilyResolver provides (fontResolver ?: inheritedFontResolver),
        LocalSymbolResolver provides (symbolResolver ?: inheritedSymbolResolver),
        LocalUIKitStrings provides (strings ?: inheritedStrings),
        content = content,
    )
}

// ── Text ────────────────────────────────────────────────────────────────────────────────────────────────────────

fun UIKitFont.style(
    weight: Int? = null,
    mono: Boolean = false,
    color: Color = Color.Unspecified,
    tabularNums: Boolean = false,
    fontResolver: UiFontFamilyResolver = DefaultUiFontFamilyResolver,
): TextStyle {
    val effectiveWeight = weight ?: this.weight
    return TextStyle(
        fontSize = size.sp,
        lineHeight = lineHeight.sp,
        fontWeight = FontWeight(effectiveWeight),
        fontFamily = if (mono) FontFamily.Monospace else fontResolver.resolve(effectiveWeight),
        fontFeatureSettings = if (tabularNums && !mono) "'tnum'" else null,
        color = color,
        platformStyle = PlatformTextStyle(includeFontPadding = false),
        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
    )
}

/** SwiftUI `Text` equivalent: Dynamic Type style (size, line height, weight) with SF-calibrated single-line metrics. */
@Composable
fun UIKitText(
    text: String,
    modifier: Modifier = Modifier,
    font: UIKitFont = UIKitFonts.body,
    color: Color = LocalContentColor.current,
    weight: Int? = null,
    mono: Boolean = false,
    tabularNums: Boolean = false,
    maxLines: Int = Int.MAX_VALUE,
    align: TextAlign? = null,
    letterSpacing: TextUnit = TextUnit.Unspecified,
    /** Inside a taller frame (a minimum height), sit at the top instead of the centre (`alignment: .topLeading`). */
    top: Boolean = false,
) {
    val fontResolver = LocalUiFontFamilyResolver.current
    val lines = remember { IntArray(1) }
    BasicText(
        text = text,
        modifier = modifier.singleLineNaturalHeight(font, lines, top),
        style = font.style(weight, mono, color, tabularNums, fontResolver).copy(
            textAlign = align ?: TextAlign.Unspecified,
            letterSpacing = letterSpacing,
        ),
        maxLines = maxLines,
        overflow = TextOverflow.Ellipsis,
        onTextLayout = { lines[0] = it.lineCount },
    )
}

/**
 * SwiftUI sizes a one-line `Text` by the SF font's own ascent + descent (≈ 1.19 × size), whatever script it shows.
 * Android grows a line to the fallback CJK font's taller metrics even with a fixed line height; clamping single-line
 * natural height keeps Chinese/Latin rows pixel-aligned with iOS.
 */
private fun Modifier.singleLineNaturalHeight(font: UIKitFont, lines: IntArray, top: Boolean): Modifier = layout { measurable, constraints ->
    val placeable = measurable.measure(constraints.copy(minHeight = 0, maxHeight = Constraints.Infinity))
    val natural = (font.size * SF_LINE_HEIGHT).sp.roundToPx()
    val height = constraints.constrainHeight(if (lines[0] == 1) minOf(natural, placeable.height) else placeable.height)
    layout(placeable.width, height) {
        val box = if (lines[0] == 1) minOf(natural, placeable.height) else placeable.height
        placeable.place(0, if (top) (box - placeable.height) / 2 else (height - placeable.height) / 2)
    }
}

/** SF Pro's (ascender + descender) / unitsPerEm. */
private const val SF_LINE_HEIGHT = 1.193f

// ── Symbols, Spinner, Hairline ──────────────────────────────────────────────────────────────────────────────────

/**
 * Resolves a symbol by SF Symbol or Lucide asset name through [LocalSymbolResolver], falling back to
 * [UIKitBuiltinIcons] so core chrome (X, BackChevron, ChevronRight, ChevronDown, Check, ShieldAlert)
 * renders even in standalone apps with no host icon pack.
 */
@Composable
fun UIKitSymbol(
    name: String,
    modifier: Modifier = Modifier,
    size: Dp = UIKitMetrics.iconDefault,
    tint: Color = LocalContentColor.current,
) {
    val resolver = LocalSymbolResolver.current
    val vector = resolver?.resolve(name) ?: UIKitBuiltinIcons.getOrNull(name)
    if (vector != null) {
        Image(vector, contentDescription = null, modifier = modifier.size(size), colorFilter = ColorFilter.tint(tint))
    } else {
        Box(modifier.size(size))
    }
}

/**
 * Thin-arc Lucide `Loader2` spinner rotated purely on GPU via `graphicsLayer`.
 * Pauses automatically when [active] or [LocalSpinnersActive] is `false`.
 */
@Composable
fun UIKitSpinner(
    size: Dp = UIKitMetrics.spinner,
    color: Color = UIKit.colors.secondaryLabel,
    active: Boolean = true,
) {
    val running = active && LocalSpinnersActive.current
    val angleState = if (running) {
        val transition = rememberInfiniteTransition(label = "uikitSpinner")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(tween(durationMillis = 900, easing = LinearEasing), RepeatMode.Restart),
            label = "angle",
        )
    } else {
        null
    }
    Canvas(
        Modifier
            .size(size)
            .graphicsLayer { rotationZ = angleState?.value ?: 0f },
    ) {
        val stroke = (this.size.minDimension * 0.115f).coerceIn(1.4.dp.toPx(), 2.4.dp.toPx())
        val inset = stroke / 2f
        val diameter = (this.size.minDimension - stroke).coerceAtLeast(1f)
        drawArc(
            color = color.copy(alpha = color.alpha * 0.18f),
            startAngle = 0f,
            sweepAngle = 360f,
            useCenter = false,
            topLeft = Offset(inset, inset),
            size = Size(diameter, diameter),
            style = Stroke(width = stroke, cap = StrokeCap.Round),
        )
        drawArc(
            color = color,
            startAngle = -90f,
            sweepAngle = 270f,
            useCenter = false,
            topLeft = Offset(inset, inset),
            size = Size(diameter, diameter),
            style = Stroke(width = stroke, cap = StrokeCap.Round),
        )
    }
}

/**
 * Subtle 1-physical-pixel iOS hairline divider (`0.33pt` @3x = 1px).
 * Avoids `0.5.dp` rounding up to chunky 2px lines on 420dpi Android screens.
 */
@Composable
fun UIKitHairline(
    modifier: Modifier = Modifier,
    indent: Dp = 0.dp,
    endIndent: Dp = 0.dp,
    color: Color = if (LocalDark.current) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f),
) {
    val thickness = with(LocalDensity.current) { 1f.toDp() }
    Box(
        modifier
            .then(Modifier.fillMaxWidth().padding(start = indent, end = endIndent).height(thickness))
            .background(color),
    )
}

// ── Press feedback (no ripple) ──────────────────────────────────────────────────────────────────────────────────

enum class Press { Dim, Scale, None }

/**
 * Pure press-feedback size scaling calibrated against iOS 27.2 hold measurements:
 * - Wide capsules (`240×64 dp`) grow by `~14 dp` along major axis (`→ 254×68 dp`, `~1.058×`).
 * - Circular buttons (`64×64 dp`) grow up to `+25%` steady (`→ 80×80 dp`, spring peak `~82 dp`).
 */
internal object PressFeedbackPhysics {
    fun liquidScaleFactor(
        widthPx: Float,
        heightPx: Float,
        density: Float,
        progress: Float,
    ): Float {
        if (widthPx <= 0f || heightPx <= 0f || density <= 0f) return 1f
        val maxDim = maxOf(widthPx, heightPx)
        val minDim = minOf(widthPx, heightPx).coerceAtLeast(1f)
        val aspect = maxDim / minDim
        // Smoothly interpolate grow budget from 16dp (aspect=1 circle) to 14dp (aspect>=3 capsule).
        val capsuleT = ((aspect - 1f) / 2f).coerceIn(0f, 1f)
        val growDp = UIKitMetrics.liquidPressCircleGrow.value +
            (UIKitMetrics.liquidPressGrow.value - UIKitMetrics.liquidPressCircleGrow.value) * capsuleT
        val gain = ((growDp * density) / maxDim).coerceAtMost(UIKitMetrics.liquidPressMaxScaleGain)
        return 1f + gain * progress
    }
}

/**
 * Independent brightness/glow channel for glass controls: rises briskly on touch-down and
 * decays slower than size recovery (~430ms vs ~165ms) on release.
 */
@Composable
fun animateGlassPressGlow(pressed: Boolean): State<Float> = animateFloatAsState(
    targetValue = if (pressed) 1f else 0f,
    animationSpec = if (pressed) UIKitMotion.liquidPressGlowAttack else UIKitMotion.liquidPressGlowRelease,
    label = "glassPressGlow",
)

/**
 * Watches pointer-down on [PointerEventPass.Initial] (0ms latency — bypasses Compose's 100ms
 * `TapIndicationDelay` inside scrollable/draggable parents) without consuming any event.
 * Optionally reports the live local touch position so glass controls can draw a finger-tracked
 * highlight without triggering backdrop resampling.
 */
internal fun Modifier.observeImmediatePress(
    enabled: Boolean,
    onPositionChange: ((Offset) -> Unit)? = null,
    onPressedChange: (Boolean) -> Unit,
): Modifier = pointerInput(enabled) {
    if (!enabled) {
        onPressedChange(false)
        return@pointerInput
    }
    val slop = viewConfiguration.touchSlop * 1.25f
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        onPositionChange?.invoke(down.position)
        onPressedChange(true)
        try {
            while (true) {
                val event = awaitPointerEvent(PointerEventPass.Initial)
                val change = event.changes.firstOrNull { it.id == down.id }
                if (change == null || !change.pressed || (change.position - down.position).getDistance() > slop) {
                    break
                }
                onPositionChange?.invoke(change.position)
            }
        } finally {
            onPressedChange(false)
        }
    }
}

/**
 * iOS-style press feedback instead of Material ripples: plain buttons dim while pressed; glass grows like a pressed
 * drop of liquid ([liquidScale]), swelling on frame 1 even inside sheets and scrollable lists.
 */
@Composable
fun Modifier.pressable(
    feedback: Press = Press.Dim,
    enabled: Boolean = true,
    role: Role = Role.Button,
    label: String? = null,
    interaction: MutableInteractionSource = remember { MutableInteractionSource() },
    onPressedChange: ((Boolean) -> Unit)? = null,
    onPressPositionChange: ((Offset) -> Unit)? = null,
    onClick: () -> Unit,
): Modifier {
    var immediateDown by remember { mutableStateOf(false) }
    val interactionPressed by interaction.collectIsPressedAsState()
    val activePressed = (immediateDown || interactionPressed) && enabled
    val target = if (activePressed) 1f else 0f
    val spec = when {
        feedback == Press.Scale -> UIKitMotion.liquidPress
        target == 1f -> spring(dampingRatio = 0.92f, stiffness = 1400f)
        else -> spring(dampingRatio = 0.85f, stiffness = 750f)
    }
    val p by animateFloatAsState(target, spec, label = "press")
    return this
        .observeImmediatePress(
            enabled = enabled && feedback != Press.None,
            onPositionChange = onPressPositionChange,
        ) { down ->
            immediateDown = down
            onPressedChange?.invoke(down)
        }
        .graphicsLayer {
            when (feedback) {
                Press.Dim -> alpha = 1f - (1f - UIKitMetrics.pressedOpacity) * p
                Press.Scale -> liquidScale(p)
                Press.None -> {}
            }
        }
        .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = role, onClickLabel = label, onClick = onClick)
}

/**
 * Claims touches landing on a floating native control over an underlying view (such as a WebView),
 * matching UIKit hit-testing semantics so background touches never leak through while children still win.
 */
fun Modifier.claimTouches(): Modifier = pointerInput(Unit) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false)
        do { val event = awaitPointerEvent() } while (event.changes.any { it.pressed })
    }
}

/** Uniform liquid glass swell under finger pressure (aspect-calibrated for circles and capsules). */
fun GraphicsLayerScope.liquidScale(p: Float) {
    if (size.width <= 0f || size.height <= 0f) return
    val s = PressFeedbackPhysics.liquidScaleFactor(
        widthPx = size.width,
        heightPx = size.height,
        density = density,
        progress = p,
    )
    scaleX = s
    scaleY = s
}

/** Non-consuming liquid press swell for composite glass containers (e.g., an input composer card). */
@Composable
fun Modifier.liquidPress(enabled: Boolean = true): Modifier {
    var down by remember { mutableStateOf(false) }
    val p by animateFloatAsState(if (down && enabled) 1f else 0f, UIKitMotion.liquidPress, label = "liquidPress")
    return this
        .pointerInput(enabled) {
            awaitEachGesture {
                awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                down = true
                do { val event = awaitPointerEvent(PointerEventPass.Initial) } while (event.changes.any { it.pressed })
                down = false
            }
        }
        .graphicsLayer { liquidScale(p) }
}
