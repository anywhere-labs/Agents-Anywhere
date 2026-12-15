package dev.agentsanywhere.v3.design

import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.layout.layout
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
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
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.withStyle
import android.content.Context
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineHeightStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.agentsanywhere.v3.R

/** The AA design system on Compose foundation (no Material): tokens from v3poc/design/tokens.json, iOS look. */
val LocalAAColors = staticCompositionLocalOf { AALightColors }
val LocalDark = staticCompositionLocalOf { false }
val LocalContentColor = staticCompositionLocalOf { Color.Black }
/** Set to `false` inside offscreen / sliding drawers to pause all Lucide `Loader2` rings without recomposing subtrees. */
val LocalSpinnersActive = compositionLocalOf { true }

/**
 * Unified `MiSans VF` (Version 4.009, unmodified official Xiaomi variable font covering both Latin
 * and Simplified/Traditional CJK + `tnum` tabular numerals) loaded ONCE from `assets/fonts/MiSansVF.ttf`
 * (also served directly to WebView via `WebViewAssetLoader` at `/fonts/MiSansVF.ttf` — zero duplicate
 * APK footprint).
 *
 * MiSans VF uses a non-standard `wght` axis (`150..700`, Regular = `330`, Medium = `380`,
 * Demibold = `450`, Semibold = `520`, Bold = `630`). We pre-resolve four distinct native `Typeface`
 * instances calibrated against iOS `PingFang SC` + `SF Pro` optical weights:
 * - `400` -> `'wght' 345`
 * - `500` -> `'wght' 410`
 * - `600` -> `'wght' 500`
 * - `700` -> `'wght' 610`
 */
@Volatile
var AAUiFontFamily: FontFamily = FontFamily.Default
    private set

@Volatile
private var AAFamiliesByWeight: Map<Int, FontFamily> = emptyMap()

fun resolveUiFontFamily(weight: Int): FontFamily {
    val map = AAFamiliesByWeight
    if (map.isEmpty()) return AAUiFontFamily
    val bucket = when {
        weight <= 450 -> 400
        weight <= 550 -> 500
        weight <= 650 -> 600
        else -> 700
    }
    return map[bucket] ?: AAUiFontFamily
}

fun initUiFonts(context: Context) {
    if (AAUiFontFamily !== FontFamily.Default) return
    val am = context.applicationContext.assets
    runCatching {
        // Build one dedicated Typeface per weight bucket so Skia/Minikin binds the exact calibrated
        // `wght` axis value without synthetic bolding while keeping system sans-serif fallback
        // (emojis, Korean, rare symbols) at the matching semantic weight.
        fun buildBucket(semanticWeight: Int, miSansAxisWeight: Int): FontFamily {
            val font = android.graphics.fonts.Font.Builder(am, "fonts/MiSansVF.ttf")
                .setWeight(semanticWeight)
                .setSlant(android.graphics.fonts.FontStyle.FONT_SLANT_UPRIGHT)
                .setFontVariationSettings("'wght' $miSansAxisWeight")
                .build()
            val family = android.graphics.fonts.FontFamily.Builder(font).build()
            val base = android.graphics.Typeface.CustomFallbackBuilder(family)
                .setSystemFallback("sans-serif")
                .build()
            return FontFamily(android.graphics.Typeface.create(base, semanticWeight, false))
        }

        val byWeight = mapOf(
            400 to buildBucket(android.graphics.fonts.FontStyle.FONT_WEIGHT_NORMAL, 345),
            500 to buildBucket(android.graphics.fonts.FontStyle.FONT_WEIGHT_MEDIUM, 410),
            600 to buildBucket(android.graphics.fonts.FontStyle.FONT_WEIGHT_SEMI_BOLD, 500),
            700 to buildBucket(android.graphics.fonts.FontStyle.FONT_WEIGHT_BOLD, 610),
        )
        AAFamiliesByWeight = byWeight
        AAUiFontFamily = byWeight.getValue(400)
    }.onFailure {
        runCatching {
            AAUiFontFamily = FontFamily(
                Font(path = "fonts/MiSansVF.ttf", assetManager = am, weight = FontWeight.Normal, variationSettings = FontVariation.Settings(FontVariation.weight(345))),
                Font(path = "fonts/MiSansVF.ttf", assetManager = am, weight = FontWeight.Medium, variationSettings = FontVariation.Settings(FontVariation.weight(410))),
                Font(path = "fonts/MiSansVF.ttf", assetManager = am, weight = FontWeight.SemiBold, variationSettings = FontVariation.Settings(FontVariation.weight(500))),
                Font(path = "fonts/MiSansVF.ttf", assetManager = am, weight = FontWeight.Bold, variationSettings = FontVariation.Settings(FontVariation.weight(610))),
            )
        }
    }
}

@Composable
fun AATheme(dark: Boolean, content: @Composable () -> Unit) {
    val context = LocalContext.current
    if (AAUiFontFamily === FontFamily.Default) {
        initUiFonts(context)
    }
    val colors = if (dark) AADarkColors else AALightColors
    // Disable Android 12+ vertical font-stretch OverscrollEffect across Compose scroll containers
    // so Sidebar, Settings, and Sheets never vertically deform text under Liquid Glass or fight
    // Sheet top drag-to-dismiss.
    CompositionLocalProvider(
        LocalAAColors provides colors,
        LocalDark provides dark,
        LocalContentColor provides colors.label,
        LocalOverscrollFactory provides null,
        content = content,
    )
}

object AA {
    val colors: AAColors @Composable get() = LocalAAColors.current
}

// ── Text ────────────────────────────────────────────────────────────────────────────────────────────────────────

// iOS asks for `.weight(.medium)` but CoreText renders this variable font at its heaviest instance: the wordmark's ink
// coverage matches wght 700 exactly (347.9 vs 347.9; 500 would be 283.6). iOS is the reference, so Android uses 700.
val Caveat = FontFamily(Font(R.font.caveat, FontWeight.Bold, variationSettings = FontVariation.Settings(FontVariation.weight(700))))

fun AAFont.style(
    weight: Int? = null,
    mono: Boolean = false,
    color: Color = Color.Unspecified,
    tabularNums: Boolean = false,
): TextStyle {
    val effectiveWeight = weight ?: this.weight
    return TextStyle(
        fontSize = size.sp,
        lineHeight = lineHeight.sp,
        fontWeight = FontWeight(effectiveWeight),
        fontFamily = if (mono) FontFamily.Monospace else resolveUiFontFamily(effectiveWeight),
        fontFeatureSettings = if (tabularNums && !mono) "'tnum'" else null,
        color = color,
        platformStyle = PlatformTextStyle(includeFontPadding = false),
        lineHeightStyle = LineHeightStyle(LineHeightStyle.Alignment.Center, LineHeightStyle.Trim.None),
    )
}

/** `Text` in iOS terms: a Dynamic Type style (size, line height, weight), system font, content colour by default. */
@Composable
fun AAText(
    text: String,
    modifier: Modifier = Modifier,
    font: AAFont = AAFonts.body,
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
    val lines = remember { IntArray(1) }
    BasicText(
        text = text,
        modifier = modifier.singleLineNaturalHeight(font, lines, top),
        style = font.style(weight, mono, color, tabularNums).copy(textAlign = align ?: TextAlign.Unspecified, letterSpacing = letterSpacing),
        maxLines = maxLines,
        overflow = TextOverflow.Ellipsis,
        onTextLayout = { lines[0] = it.lineCount },
    )
}

/**
 * SwiftUI sizes a one-line `Text` by the SF font's own ascent + descent (≈ 1.19 × size), whatever script it shows.
 * Android grows a line to the fallback CJK font's taller metrics (Noto Sans CJK ≈ 1.45 × size) even with a fixed
 * line height, which made every Chinese row a few dp taller than on iOS. A one-line text therefore reports the SF
 * height and is centred in it (the glyphs may overhang by a pixel or two, as they do on iOS).
 */
private fun Modifier.singleLineNaturalHeight(font: AAFont, lines: IntArray, top: Boolean): Modifier = layout { measurable, constraints ->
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

// ── Icons ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** iOS `AppSymbol`: the same Lucide vectors, by SF Symbol name ("doc.on.doc") or asset name ("Copy"). */
@Composable
fun AASymbol(name: String, modifier: Modifier = Modifier, size: Dp = AAMetrics.iconDefault, tint: Color = LocalContentColor.current) {
    Image(AAIcons.get(name), contentDescription = null, modifier = modifier.size(size), colorFilter = ColorFilter.tint(tint))
}

/** 1:1 iOS `SessionAgentIcon` agent-id to asset-name resolver (all 23 Agent marks + `Bot` fallback). */
fun resolveAgentIconName(agent: String): String {
    val id = agent.trim().lowercase()
    val compact = id.filter { it.isLetterOrDigit() }
    return when {
        compact == "pi" || id.startsWith("pi-") -> "AgentPi"
        compact == "codex" || id.startsWith("codex") -> "AgentCodex"
        compact == "claude" || compact == "claudecode" || id.startsWith("claude") -> "AgentClaudeCode"
        compact == "dsh" || compact == "deepseek" || compact == "deepseekharness" || id.startsWith("dsh") -> "AgentDeepSeek"
        compact == "antigravity" || compact == "agy" || id.startsWith("antigravity") -> "AgentAntigravity"
        compact == "amp" -> "AgentAmp"
        compact == "auggie" -> "AgentAuggie"
        compact == "codebuddy" || compact == "codebuddycode" || compact == "cbc" || id.startsWith("codebuddy") -> "AgentCodebuddy"
        compact == "copilot" || compact == "githubcopilot" -> "AgentCopilot"
        compact == "cursor" -> "AgentCursor"
        compact == "devin" -> "AgentDevin"
        compact == "dirac" -> "AgentDirac"
        compact == "droid" || compact == "factorydroid" -> "AgentDroid"
        compact == "goose" -> "AgentGoose"
        compact == "grok" -> "AgentGrok"
        compact == "junie" -> "AgentJunie"
        compact == "kilo" || compact == "kilocode" -> "AgentKilo"
        compact == "kimi" -> "AgentKimi"
        compact == "minimax" || compact == "mcode" || id.startsWith("minimax") -> "AgentMinimax"
        compact == "omp" || compact == "ohmypi" || id.startsWith("omp") -> "AgentOmp"
        compact == "opencode" -> "AgentOpencode"
        compact == "qoder" || id.startsWith("qoder") -> "AgentQoder"
        compact == "qwen" || compact == "qwencode" -> "AgentQwen"
        compact == "vibe" || compact == "mistralvibe" -> "AgentVibe"
        compact == "vtcode" -> "AgentVtcode"
        compact == "workbuddy" || compact == "wb" || id.startsWith("workbuddy") -> "AgentWorkbuddy"
        else -> "Bot"
    }
}

/** 1:1 iOS `SessionAgentIcon.displayName(for:fallback:)` across all 23 supported agents. */
fun resolveAgentDisplayName(agent: String, fallback: String? = null): String {
    if (!fallback.isNullOrBlank()) return fallback.trim()
    return when (agent.trim().lowercase()) {
        "claude", "claude-code", "claudecode" -> "Claude Code"
        "codebuddy", "codebuddy-code", "codebuddycode", "cbc" -> "CodeBuddy"
        "codex" -> "Codex"
        "antigravity", "agy" -> "Antigravity"
        "dsh", "deepseek", "deepseek-harness", "deepseekharness" -> "DeepSeek Harness"
        "copilot" -> "GitHub Copilot"
        "cursor" -> "Cursor"
        "devin" -> "Devin"
        "droid" -> "Factory Droid"
        "goose" -> "Goose"
        "grok" -> "Grok"
        "junie" -> "Junie"
        "kilo" -> "Kilo Code"
        "kimi" -> "Kimi"
        "minimax", "mcode" -> "MiniMax"
        "omp", "oh-my-pi", "ohmypi" -> "Oh My Pi"
        "opencode" -> "OpenCode"
        "pi" -> "Pi"
        "qoder", "qodercli", "qoder-cli" -> "Qoder"
        "qwen" -> "Qwen Code"
        "amp" -> "Amp"
        "auggie" -> "Auggie"
        "dirac" -> "Dirac"
        "vibe" -> "Mistral Vibe"
        "vtcode" -> "VT Code"
        "workbuddy", "wb" -> "WorkBuddy"
        else -> agent.ifBlank { "Agent" }
    }
}

/** iOS `SessionAgentIcon`: the agent's mark (all 23 synced SVGs), or Lucide Bot. */
@Composable
fun AgentIcon(agent: String, size: Dp = AAMetrics.sidebarAgentIcon, tint: Color = LocalContentColor.current) {
    AASymbol(resolveAgentIconName(agent), size = size, tint = tint)
}

/**
 * 1:1 Android counterpart to iOS `AccountAvatarView.swift` & Web `UserAvatar`:
 * loads [avatarUrl] via [AvatarImageCache] (memory LRU + disk cache, zero `Referer` header)
 * and renders a crisp circular photo, falling back to the initial glyph while loading or on error.
 */
@Composable
fun AccountAvatar(
    name: String,
    size: Dp,
    avatarUrl: String? = null,
    backgroundColor: Color = AA.colors.avatar,
    textColor: Color = Color.White,
) {
    val context = LocalContext.current
    val normalizedUrl = avatarUrl?.trim()?.takeIf { it.isNotEmpty() }
    var loadedBitmap by remember(normalizedUrl) {
        mutableStateOf<ImageBitmap?>(AvatarImageCache.peekMemory(normalizedUrl))
    }

    LaunchedEffect(normalizedUrl) {
        if (normalizedUrl == null) {
            loadedBitmap = null
            return@LaunchedEffect
        }
        val cached = AvatarImageCache.peekMemory(normalizedUrl)
        if (cached != null) {
            loadedBitmap = cached
            return@LaunchedEffect
        }
        loadedBitmap = AvatarImageCache.load(context, normalizedUrl)
    }

    val activeBitmap = loadedBitmap ?: AvatarImageCache.peekMemory(normalizedUrl)
    Box(
        Modifier
            .size(size)
            .clip(CircleShape)
            .background(backgroundColor),
        contentAlignment = Alignment.Center,
    ) {
        if (activeBitmap != null) {
            Image(
                bitmap = activeBitmap,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            AAText(
                name.trim().firstOrNull()?.uppercase() ?: "?",
                font = AAFont(maxOf(size.value * 0.38f, 14f), maxOf(size.value * 0.38f, 14f) * 1.2f, 600),
                color = textColor,
            )
        }
    }
}

/**
 * iOS `AAWordmark`: Caveat (rendered at wght 700, see [Caveat]). Caveat picks each letter's form with contextual alternates (`calt`) that depend on
 * the letters before it. iOS shapes the whole line; Android's text engine shapes and caches word by word, so the cycle
 * restarts at "Anywhere" and every letter after its A came out different (the y most visibly). The wordmark is fixed
 * text, so `calt` is off and each letter gets the form iOS / HarfBuzz choose for the whole line:
 * `A g e n.ss01 t.ss02 s ␣ A n.ss01 y.ss02 w h.ss01 e r.ss02 e.ss01`.
 */
private val WordmarkText = androidx.compose.ui.text.buildAnnotatedString {
    fun alt(c: Char, set: String) =
        withStyle(androidx.compose.ui.text.SpanStyle(fontFeatureSettings = "'calt' 0, '$set'")) { append(c) }
    append("Age"); alt('n', "ss01"); alt('t', "ss02"); append("s A")
    alt('n', "ss01"); alt('y', "ss02"); append("w"); alt('h', "ss01"); append("e"); alt('r', "ss02"); alt('e', "ss01")
    append("\u2009")
}

@Composable
fun AAWordmark(fontSize: Float = AAFonts.wordmark.size, modifier: Modifier = Modifier) {
    BasicText(WordmarkText, modifier, style = TextStyle(fontFamily = Caveat, fontWeight = FontWeight.Bold, fontSize = fontSize.sp,
        lineHeight = fontSize.sp, color = LocalContentColor.current, fontFeatureSettings = "'calt' 0",
        platformStyle = PlatformTextStyle(includeFontPadding = false)), maxLines = 1, softWrap = false)
}

/**
 * Global Web/iOS-aligned Lucide `Loader2` thin arc spinner (`mobile-v3-lessons-and-android-playbook.md` §5.2).
 *
 * When [active] (or [LocalSpinnersActive]) is `false`, renders a static arc without creating an
 * `InfiniteTransition` so offscreen drawers or hidden badges never cause continuous GPU wakeups.
 */
@Composable
fun AASpinner(
    size: Dp = AAMetrics.spinner,
    color: Color = AA.colors.secondaryLabel,
    active: Boolean = true,
) {
    val running = active && LocalSpinnersActive.current
    val angleState = if (running) {
        val transition = rememberInfiniteTransition(label = "lucideLoader2")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = 360f,
            animationSpec = infiniteRepeatable(tween(durationMillis = 900, easing = LinearEasing), RepeatMode.Restart),
            label = "angle",
        )
    } else {
        null
    }
    // Rotate purely on GPU via `graphicsLayer` so spinning indicators trigger ZERO per-frame
    // recompositions and ZERO Canvas path re-recording!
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

// ── 1-physical-pixel iOS hairline divider ───────────────────────────────────────────────────────────────────────

/**
 * Subtle 1-physical-pixel hairline matching iOS `UITableView` / `WebAlignedList` (`0.33pt` @3x = 1px)
 * and Web v3 `--border` (`rgb(255 255 255 / 8%)` dark / `rgb(0 0 0 / 7%)` light). Avoids `0.5.dp`
 * rounding up to chunky 2px lines on 420dpi Android screens.
 */
@Composable
fun AAHairline(
    modifier: Modifier = Modifier,
    indent: Dp = 0.dp,
    endIndent: Dp = 0.dp,
    color: Color = if (LocalDark.current) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f),
) {
    val thickness = with(androidx.compose.ui.platform.LocalDensity.current) { 1f.toDp() }
    androidx.compose.foundation.layout.Box(
        modifier
            .then(Modifier.fillMaxWidth().padding(start = indent, end = endIndent).height(thickness))
            .background(color),
    )
}

// ── Press feedback (no ripple) ──────────────────────────────────────────────────────────────────────────────────

enum class Press { Dim, Scale, None }

/**
 * Watches pointer-down on `PointerEventPass.Initial` (0ms latency — bypasses Compose's 100ms
 * `TapIndicationDelay` inside scrollable/draggable parents) without consuming any event, so buttons
 * swell immediately on touch-down while taps and scrolls still arbitrate cleanly.
 */
internal fun Modifier.observeImmediatePress(
    enabled: Boolean,
    onPressedChange: (Boolean) -> Unit,
): Modifier = pointerInput(enabled) {
    if (!enabled) {
        onPressedChange(false)
        return@pointerInput
    }
    val slop = viewConfiguration.touchSlop * 1.25f
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, pass = androidx.compose.ui.input.pointer.PointerEventPass.Initial)
        onPressedChange(true)
        try {
            while (true) {
                val event = awaitPointerEvent(androidx.compose.ui.input.pointer.PointerEventPass.Initial)
                val change = event.changes.firstOrNull { it.id == down.id }
                if (change == null || !change.pressed || (change.position - down.position).getDistance() > slop) {
                    break
                }
            }
        } finally {
            onPressedChange(false)
        }
    }
}

/**
 * iOS-style press feedback instead of Material ripples: plain buttons dim while pressed; glass grows like a pressed
 * drop of liquid (`liquidScale`), with a fast-launching spring so it swells on frame 1 even inside sheets/lists.
 */
@Composable
fun Modifier.pressable(
    feedback: Press = Press.Dim,
    enabled: Boolean = true,
    role: Role = Role.Button,
    label: String? = null,
    interaction: MutableInteractionSource = remember { MutableInteractionSource() },
    onPressedChange: ((Boolean) -> Unit)? = null,
    onClick: () -> Unit,
): Modifier {
    var immediateDown by remember { mutableStateOf(false) }
    val interactionPressed by interaction.collectIsPressedAsState()
    val activePressed = (immediateDown || interactionPressed) && enabled
    val target = if (activePressed) 1f else 0f
    val spec = when {
        feedback == Press.Scale -> AAMotion.liquidPress
        target == 1f -> spring(dampingRatio = 0.92f, stiffness = 1400f)
        else -> spring(dampingRatio = 0.85f, stiffness = 750f)
    }
    val p by animateFloatAsState(target, spec, label = "press")
    return this
        .observeImmediatePress(enabled && feedback != Press.None) { down ->
            immediateDown = down
            onPressedChange?.invoke(down)
        }
        .graphicsLayer {
            when (feedback) {
                Press.Dim -> alpha = 1f - (1f - AAMetrics.pressedOpacity) * p
                Press.Scale -> liquidScale(p)
                Press.None -> {}
            }
        }
        .clickable(interactionSource = interaction, indication = null, enabled = enabled, role = role, onClickLabel = label, onClick = onClick)
}

/**
 * A visible native control over the WebView (composer card, approval dock, toolbar title) takes the touches that land
 * on it, like a UIKit view under the finger: without this, a touch on its background would fall through to the thread.
 * Compose gives a touch to the topmost node that is hit, so a pointer node here keeps it from the WebView; the
 * control's own buttons and text field (children) still get theirs first. Only the control's bounds, never margins.
 */
fun Modifier.claimTouches(): Modifier = pointerInput(Unit) {
    awaitEachGesture {
        awaitFirstDown(requireUnconsumed = false)
        do { val event = awaitPointerEvent() } while (event.changes.any { it.pressed })
    }
}


/**
 * iOS glass under a finger grows instead of shrinking: a uniform scale, no stretching. `p` may overshoot past 1 or
 * below 0 with the underdamped spring; that is the liquid feel.
 */
fun androidx.compose.ui.graphics.GraphicsLayerScope.liquidScale(p: Float) {
    if (size.width <= 0f || size.height <= 0f) return
    // Uniform, by an absolute amount on the longer side, so a wide composer swells about as much as a 44 dp circle.
    val s = 1f + (AAMetrics.liquidPressGrow.toPx() / maxOf(size.width, size.height)).coerceAtMost(0.24f) * p
    scaleX = s
    scaleY = s
}

/**
 * The same liquid press for a control that is not a button (the composer card): it watches the finger without
 * consuming it, so the text field and buttons inside still get their touches.
 */
@Composable
fun Modifier.liquidPress(enabled: Boolean = true): Modifier {
    var down by remember { mutableStateOf(false) }
    val p by animateFloatAsState(if (down && enabled) 1f else 0f, AAMotion.liquidPress, label = "liquidPress")
    return this
        .pointerInput(enabled) {
            awaitEachGesture {
                awaitFirstDown(requireUnconsumed = false, pass = androidx.compose.ui.input.pointer.PointerEventPass.Initial)
                down = true
                do { val event = awaitPointerEvent(androidx.compose.ui.input.pointer.PointerEventPass.Initial) } while (event.changes.any { it.pressed })
                down = false
            }
        }
        .graphicsLayer { liquidScale(p) }
}
