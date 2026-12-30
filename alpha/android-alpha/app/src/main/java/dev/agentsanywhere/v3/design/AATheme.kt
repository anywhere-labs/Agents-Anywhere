package dev.agentsanywhere.v3.design

import dev.agentsanywhere.v3.i18n.l10n

import android.content.Context
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.sp
import dev.agentsanywhere.v3.R
import dev.agentsanywhere.v3.core.services.DynamicAgentMarkStore
import dev.anywherelabs.uikit.DefaultUiFontFamilyResolver
import dev.anywherelabs.uikit.LocalContentColor
import dev.anywherelabs.uikit.SymbolResolver
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitStrings
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.GlassMode
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.UIKitRoot
import dev.anywherelabs.uikit.UIKitTheme
import dev.anywherelabs.uikit.UiFontFamilyResolver
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.ui.unit.dp

/**
 * Agents Anywhere brand layer over `:ui-kit` ([UIKitTheme]):
 * - Loads calibrated `MiSans VF` font weights from `assets/fonts/MiSansVF.ttf` and injects them into `:ui-kit`.
 * - Injects [AAIcons] into `:ui-kit`'s [SymbolResolver].
 * - Provides AA-specific brand marks: [AAWordmark], [AgentIcon], and [AccountAvatar].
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

private val AAFontResolver = UiFontFamilyResolver { weight -> resolveUiFontFamily(weight) }
private val AASymbolResolver = SymbolResolver { name -> AAIcons.get(name) }

/** Agents Anywhere Chinese chrome strings injected into `:ui-kit`'s [UIKitTheme]. */
val AAUIKitStrings = UIKitStrings(
    close = l10n("关闭"),
    back = l10n("返回"),
    cancel = l10n("取消"),
    busy = l10n("处理中…"),
    searchPlaceholder = l10n("搜索"),
    clearSearch = l10n("清空搜索"),
    shareOrSave = l10n("分享或保存"),
    imageDecodeError = l10n("无法解码图片内容"),
    frostClear = l10n("透明"),
    frostMoreClear = l10n("更透明"),
    frostDefault = l10n("默认"),
    frostMoreTinted = l10n("色调更深"),
    frostTinted = l10n("色调"),
)

/** Product-specific metrics kept in `:app` instead of `:ui-kit` (agent marks, status dots, wordmark). */
object AABrandMetrics {
    val wordmarkSizeSp: Float = 24f
    val sidebarAgentIcon: Dp = 18.dp
    val sidebarUnreadDot: Dp = 8.dp
    val toolbarStatusIcon: Dp = 16.dp
    val avatarDefaultColor: Color = Color(0xFF1FA861)
}

fun initUiFonts(context: Context) {
    DefaultUiFontFamilyResolver = AAFontResolver
    if (AAUiFontFamily !== FontFamily.Default) return
    val am = context.applicationContext.assets
    runCatching {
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
fun AATheme(
    dark: Boolean,
    rubberBandOverscroll: Boolean = false,
    content: @Composable () -> Unit,
) {
    val context = LocalContext.current
    if (AAUiFontFamily === FontFamily.Default) {
        initUiFonts(context)
    }
    UIKitTheme(
        dark = dark,
        fontResolver = AAFontResolver,
        symbolResolver = AASymbolResolver,
        strings = AAUIKitStrings,
        rubberBandOverscroll = rubberBandOverscroll,
        content = content,
    )
}

@Composable
fun AARoot(
    dark: Boolean,
    glass: GlassSettings,
    overlays: (@Composable BoxScope.() -> Unit)? = null,
    content: @Composable BoxScope.() -> Unit,
) {
    val context = LocalContext.current
    if (AAUiFontFamily === FontFamily.Default) {
        initUiFonts(context)
    }
    UIKitRoot(
        dark = dark,
        glassMode = glass.mode,
        glassFrost = glass.frost,
        glassSoftEdge = glass.softEdge,
        sheetGlass = glass.sheetGlass,
        fontResolver = AAFontResolver,
        symbolResolver = AASymbolResolver,
        strings = AAUIKitStrings,
        rubberBandOverscroll = glass.overscrollBounce,
        overlays = overlays,
        content = content,
    )
}

// ── Agents Anywhere Brand Marks ────────────────────────────────────────────────────────────────────────────────

val Caveat = FontFamily(Font(R.font.caveat, FontWeight.Bold, variationSettings = FontVariation.Settings(FontVariation.weight(700))))

private val WordmarkText = buildAnnotatedString {
    fun alt(c: Char, set: String) =
        withStyle(SpanStyle(fontFeatureSettings = "'calt' 0, '$set'")) { append(c) }
    append("Age"); alt('n', "ss01"); alt('t', "ss02"); append("s A")
    alt('n', "ss01"); alt('y', "ss02"); append("w"); alt('h', "ss01"); append("e"); alt('r', "ss02"); alt('e', "ss01")
    append("\u2009")
}

@Composable
fun AAWordmark(fontSize: Float = AABrandMetrics.wordmarkSizeSp, modifier: Modifier = Modifier) {
    BasicText(
        WordmarkText,
        modifier,
        style = TextStyle(
            fontFamily = Caveat,
            fontWeight = FontWeight.Bold,
            fontSize = fontSize.sp,
            lineHeight = fontSize.sp,
            color = LocalContentColor.current,
            fontFeatureSettings = "'calt' 0",
            platformStyle = PlatformTextStyle(includeFontPadding = false),
        ),
        maxLines = 1,
        softWrap = false,
    )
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
        else -> DynamicAgentMarkStore.shared.displayName(agent) ?: agent.ifBlank { "Agent" }
    }
}

@Composable
fun AgentIcon(
    agent: String,
    size: Dp = AABrandMetrics.sidebarAgentIcon,
    tint: Color = LocalContentColor.current,
    iconHash: String? = null,
    deviceId: String? = null,
) {
    val staticName = resolveAgentIconName(agent)
    val normalizedHash = iconHash?.trim()?.takeIf { it.isNotEmpty() }
    val shouldCheckDynamic = staticName == "Bot" || normalizedHash != null
    val dynamicVector = if (shouldCheckDynamic) {
        val rev by DynamicAgentMarkStore.shared.revision.collectAsState()
        remember(agent, normalizedHash, deviceId, rev) {
            val mark = DynamicAgentMarkStore.shared.resolveMark(
                agentId = agent,
                iconHash = normalizedHash,
                deviceId = deviceId,
            )
            val loadedHash = DynamicAgentMarkStore.shared.resolveLoadedIconHash(
                agentId = agent,
                iconHash = normalizedHash,
                deviceId = deviceId,
            )
            mark?.let { DynamicAgentIcons.resolveImageVector(it, cacheKey = loadedHash) }
        }
    } else {
        null
    }
    if (dynamicVector != null) {
        Image(
            imageVector = dynamicVector,
            contentDescription = null,
            colorFilter = ColorFilter.tint(tint),
            modifier = Modifier.size(size),
        )
    } else {
        UIKitSymbol(staticName, size = size, tint = tint)
    }
}

@Composable
fun AccountAvatar(
    name: String,
    size: Dp,
    avatarUrl: String? = null,
    backgroundColor: Color = AABrandMetrics.avatarDefaultColor,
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
            UIKitText(
                name.trim().firstOrNull()?.uppercase() ?: "?",
                font = UIKitFont(maxOf(size.value * 0.38f, 14f), maxOf(size.value * 0.38f, 14f) * 1.2f, 600),
                color = textColor,
            )
        }
    }
}
