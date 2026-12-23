package dev.agentsanywhere.v3.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RadialGradient
import android.graphics.Shader
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.anywherelabs.uikit.BottomEdge
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassMode
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.GlassSlider
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.LocalGlassFrost
import dev.anywherelabs.uikit.LocalGlassMode
import dev.anywherelabs.uikit.LocalGlassSoftEdge
import dev.anywherelabs.uikit.LocalWebBackdrop
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.TopEdge
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.isolatedRubberBandOverscroll
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.rememberSoftEdgeBackdrop
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

/**
 * Process-wide cache for the two procedural 720×428 showcase bitmaps so entering/re-entering
 * `设置 › 通用 › 液态玻璃` or Onboarding never paints CPU gradients on the UI thread.
 */
internal object LiquidGlassArtworkCache {
    @Volatile
    var dusk: ImageBitmap? = null
        private set

    @Volatile
    var morning: ImageBitmap? = null
        private set

    private val lock = Any()

    fun getOrRenderDusk(): ImageBitmap = dusk ?: synchronized(lock) {
        dusk ?: renderDuskCoastBitmap().also { dusk = it }
    }

    fun getOrRenderMorning(): ImageBitmap = morning ?: synchronized(lock) {
        morning ?: renderMorningMistBitmap().also { morning = it }
    }

    suspend fun warmUp() {
        if (dusk != null && morning != null) return
        withContext(Dispatchers.Default) {
            getOrRenderDusk()
            getOrRenderMorning()
        }
    }
}

/**
 * Full-bleed Liquid Glass showcase stage shared by Onboarding and `设置 › 通用 › 液态玻璃`:
 * - Center scrollable canvas renders pure editorial text & imagery with `:ui-kit`
 *   [isolatedRubberBandOverscroll] so both top and bottom boundaries bounce smoothly (even inside
 *   `ModalSheet`) while live-refracting through glass controls.
 * - Top & bottom chrome sit over real progressive [TopEdge] / [BottomEdge] soft scroll edges.
 * - Floating Liquid Glass Composer row (`[+]` + `询问 Agents` capsule) hovers directly over raw
 *   scrolling content above the bottom controls.
 */
@Composable
fun LiquidGlassShowcaseStage(
    glass: GlassSettings,
    topEdgeSafeInset: Dp,
    bottomEdgeSafeInset: Dp,
    modifier: Modifier = Modifier,
    topChrome: @Composable BoxScope.() -> Unit,
    bottomChrome: @Composable BoxScope.() -> Unit,
) {
    val c = UIKit.colors
    val density = LocalDensity.current
    val effectiveOn = glass.supported && glass.enabled && (!glass.powerSave || glass.ignorePowerSaver)
    val previewMode = if (effectiveOn) GlassMode.Blur else GlassMode.Off
    var duskImage by remember { mutableStateOf(LiquidGlassArtworkCache.dusk) }
    var morningImage by remember { mutableStateOf(LiquidGlassArtworkCache.morning) }
    LaunchedEffect(Unit) {
        if (duskImage == null || morningImage == null) {
            LiquidGlassArtworkCache.warmUp()
            duskImage = LiquidGlassArtworkCache.dusk
            morningImage = LiquidGlassArtworkCache.morning
        }
    }
    val listState = rememberLazyListState()
    val previewBackdrop = rememberLayerBackdrop()
    val activeBackdrop = if (effectiveOn) previewBackdrop else null
    val topBarBackdrop = rememberSoftEdgeBackdrop(activeBackdrop)
    val bottomBarBackdrop = rememberSoftEdgeBackdrop(activeBackdrop)

    var topChromeHeightPx by remember { mutableIntStateOf(0) }
    var bottomPanelHeightPx by remember { mutableIntStateOf(0) }
    var bottomStackHeightPx by remember { mutableIntStateOf(0) }

    val topChromeHeightDp = with(density) {
        if (topChromeHeightPx > 0) topChromeHeightPx.toDp() else 62.dp
    }
    val bottomPanelHeightDp = with(density) {
        if (bottomPanelHeightPx > 0) bottomPanelHeightPx.toDp() else 220.dp
    }
    val bottomStackHeightDp = with(density) {
        if (bottomStackHeightPx > 0) bottomStackHeightPx.toDp() else 280.dp
    }

    CompositionLocalProvider(
        LocalGlassMode provides previewMode,
        LocalGlassFrost provides glass.frost,
        LocalGlassSoftEdge provides glass.softEdge,
    ) {
        Box(modifier.fillMaxSize().background(c.background).clipToBounds()) {
            // Layer 0: Stationary backdrop stage recording the rubber-band scrolling text & images live.
            Box(
                Modifier
                    .fillMaxSize()
                    .then(if (effectiveOn) Modifier.layerBackdrop(previewBackdrop) else Modifier)
                    .background(c.background)
                    .clipToBounds(),
            ) {
                LazyColumn(
                    state = listState,
                    overscrollEffect = null,
                    modifier = Modifier
                        .fillMaxSize()
                        .isolatedRubberBandOverscroll(enabled = true),
                    contentPadding = PaddingValues(
                        start = 20.dp,
                        end = 20.dp,
                        top = topChromeHeightDp + 16.dp,
                        bottom = bottomStackHeightDp + 20.dp,
                    ),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    item(key = "intro") {
                        Column(
                            Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            UIKitText(
                                "通透与清晰之间",
                                font = UIKitFonts.headline,
                                weight = 600,
                                color = c.label,
                            )
                            UIKitText(
                                "当文字和图片从顶栏与输入框后方滑过时，液态玻璃会柔和地折射背景光影，同时保持前景按钮清晰易读。",
                                font = UIKitFonts.body,
                                color = c.label,
                            )
                        }
                    }

                    item(key = "dusk_image") {
                        val bmp = duskImage
                        val frameMod = Modifier
                            .widthIn(max = 460.dp)
                            .fillMaxWidth()
                            .aspectRatio(16f / 9.5f)
                            .clip(continuousRect(20.dp))
                        if (bmp != null) {
                            Image(
                                bitmap = bmp,
                                contentDescription = "暮色海岸光影预览图",
                                contentScale = ContentScale.Crop,
                                modifier = frameMod,
                            )
                        } else {
                            Box(
                                frameMod.background(
                                    Brush.verticalGradient(
                                        listOf(Color(0xFF0E1D3B), Color(0xFF5A5284), Color(0xFF1B2848)),
                                    ),
                                ),
                            )
                        }
                    }

                    item(key = "middle_text") {
                        Column(
                            Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitText(
                                "日常使用保持默认 50% 即可兼顾通透与辨识度。调向「透明」更轻盈通透，调向「色调」则会在明亮或色彩丰富的画面上提供更高对比度。",
                                font = UIKitFonts.body,
                                color = c.label,
                            )
                            UIKitText(
                                "文字经过按钮区域时笔画会自然柔化，边缘仍保留细腻的折射光泽，深色与浅色外观下都保持一致的阅读体验。",
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                            )
                        }
                    }

                    item(key = "morning_image") {
                        val bmp = morningImage
                        val frameMod = Modifier
                            .widthIn(max = 460.dp)
                            .fillMaxWidth()
                            .aspectRatio(16f / 9.5f)
                            .clip(continuousRect(20.dp))
                        if (bmp != null) {
                            Image(
                                bitmap = bmp,
                                contentDescription = "晨雾海湾光影预览图",
                                contentScale = ContentScale.Crop,
                                modifier = frameMod,
                            )
                        } else {
                            Box(
                                frameMod.background(
                                    Brush.verticalGradient(
                                        listOf(Color(0xFF6BA6D6), Color(0xFFCDE7F0), Color(0xFF396C82)),
                                    ),
                                ),
                            )
                        }
                    }

                    item(key = "closing_text") {
                        UIKitText(
                            "上下滑动这一页，或在顶部与底部轻拉松手体验回弹；拖动下方滑块可实时对比不同强度的视觉效果。",
                            font = UIKitFonts.subheadline,
                            color = c.secondaryLabel,
                            modifier = Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                        )
                    }
                }
            }

            // Layer 1: Top SoftEdge + Top Chrome (top bar / title floating seamlessly over scrolling content)
            CompositionLocalProvider(LocalWebBackdrop provides activeBackdrop) {
                Box(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                    val dark = LocalDark.current
                    TopEdge(
                        start = topChromeHeightDp + 34.dp,
                        safeInset = topEdgeSafeInset,
                        compositeBackdrop = topBarBackdrop,
                        tintColor = c.background,
                        visibilityAlpha = { if (topChromeHeightPx > 0) 1f else 0f },
                    )
                    // Gentle readability gradient behind multi-line top headers so light/dark subtitles stay legible over any photo
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(topChromeHeightDp + 18.dp)
                            .background(
                                Brush.verticalGradient(
                                    0.0f to c.background.copy(alpha = if (dark) 0.42f else 0.62f),
                                    0.72f to c.background.copy(alpha = if (dark) 0.24f else 0.44f),
                                    1.0f to Color.Transparent,
                                ),
                            ),
                    )
                    CompositionLocalProvider(LocalWebBackdrop provides (topBarBackdrop ?: activeBackdrop)) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .onSizeChanged { topChromeHeightPx = it.height },
                        ) {
                            topChrome()
                        }
                    }
                }
            }

            // Layer 2: Bottom SoftEdge + Floating Composer row + Bottom Controls
            CompositionLocalProvider(LocalWebBackdrop provides activeBackdrop) {
                Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth()) {
                    // Progressive soft edge strictly under the bottom controls (below the floating composer row)
                    Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth()) {
                        BottomEdge(
                            height = bottomPanelHeightDp + 44.dp,
                            safeInset = bottomEdgeSafeInset,
                            compositeBackdrop = bottomBarBackdrop,
                            tintColor = c.background,
                            visibilityAlpha = { if (bottomPanelHeightPx > 0) 1f else 0f },
                        )
                        // Gentle legibility fade strictly across the bottom control zone so slider labels stay crisp
                        Box(
                            Modifier
                                .align(Alignment.BottomCenter)
                                .fillMaxWidth()
                                .height(bottomPanelHeightDp + 22.dp)
                                .background(
                                    Brush.verticalGradient(
                                        0.0f to Color.Transparent,
                                        0.26f to c.background.copy(alpha = 0.74f),
                                        1.0f to c.background.copy(alpha = 0.94f),
                                    ),
                                ),
                        )
                    }

                    Column(
                        Modifier
                            .fillMaxWidth()
                            .onSizeChanged { bottomStackHeightPx = it.height },
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        // Floating Liquid Glass Composer input row refracting raw scrolling text & images directly
                        LiquidGlassComposerRow(
                            modifier = Modifier
                                .widthIn(max = 460.dp)
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp),
                        )

                        Spacer(Modifier.height(14.dp))

                        CompositionLocalProvider(LocalWebBackdrop provides (bottomBarBackdrop ?: activeBackdrop)) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .onSizeChanged { bottomPanelHeightPx = it.height },
                            ) {
                                bottomChrome()
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LiquidGlassComposerRow(modifier: Modifier = Modifier) {
    val c = UIKit.colors
    Row(
        modifier = modifier,
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        GlassCircleButton(
            symbol = "Plus",
            label = "添加附件",
            size = 46.dp,
            iconSize = 19.dp,
            onClick = {},
        )
        Row(
            Modifier
                .weight(1f)
                .height(46.dp)
                .glass(ContinuousCapsule)
                .padding(start = 16.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UIKitText(
                "询问 Agents",
                font = UIKitFonts.subheadline,
                color = c.secondaryLabel,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            Box(
                Modifier
                    .size(30.dp)
                    .clip(CircleShape)
                    .background(c.primaryControlBackground),
                contentAlignment = Alignment.Center,
            ) {
                UIKitSymbol("ArrowUp", size = 15.dp, tint = c.primaryControlForeground)
            }
        }
    }
}

/**
 * Minimal Apple-style intensity slider (`透明` — `默认` — `色调`), shared by Settings and Onboarding.
 */
@Composable
fun LiquidGlassIntensitySlider(
    glass: GlassSettings,
    modifier: Modifier = Modifier,
    showHeader: Boolean = true,
    showFootnote: Boolean = false,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current

    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (showHeader) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                UIKitText("强度", font = UIKitFonts.subheadline, weight = 500, color = c.label)
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    UIKitText(
                        "${(glass.frost * 100).roundToInt()}%",
                        font = UIKitFonts.subheadline,
                        color = c.secondaryLabel,
                        tabularNums = true,
                    )
                    if (!glass.isDefaultFrost) {
                        UIKitText(
                            "恢复默认",
                            font = UIKitFonts.caption,
                            weight = 500,
                            color = c.label,
                            modifier = Modifier
                                .clip(ContinuousCapsule)
                                .background(if (dark) Color.White.copy(alpha = 0.12f) else Color.Black.copy(alpha = 0.06f))
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                    glass.resetFrost()
                                }
                                .padding(horizontal = 9.dp, vertical = 3.dp),
                        )
                    }
                }
            }
        }

        GlassSlider(
            value = glass.frost,
            defaultTick = GlassSettings.DEFAULT_FROST,
            onValueChange = { glass.updateFrost(it) },
        )

        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            UIKitText("透明", font = UIKitFonts.caption2, color = c.secondaryLabel)
            UIKitText(
                "默认",
                font = UIKitFonts.caption2,
                color = if (glass.isDefaultFrost) c.label else c.secondaryLabel,
            )
            UIKitText("色调", font = UIKitFonts.caption2, color = c.secondaryLabel)
        }

        if (showFootnote) {
            UIKitText(
                "偏「透明」更通透，偏「色调」更易读。",
                font = UIKitFonts.caption,
                color = c.secondaryLabel,
                modifier = Modifier.padding(top = 4.dp),
            )
        }
    }
}

/** Warm twilight coast horizon study (deep indigo ridges + warm sunset glow & reflection). */
private fun renderDuskCoastBitmap(): ImageBitmap {
    val w = 720
    val h = 428
    val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)

    paint.shader = LinearGradient(
        0f, 0f, 0f, h * 0.68f,
        intArrayOf(
            0xFF0E1D3B.toInt(),
            0xFF213C6E.toInt(),
            0xFF5A5284.toInt(),
            0xFFC6705D.toInt(),
            0xFFF7B97C.toInt(),
        ),
        floatArrayOf(0f, 0.30f, 0.58f, 0.82f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, 0f, w.toFloat(), h * 0.68f, paint)

    paint.shader = RadialGradient(
        w * 0.60f, h * 0.60f, w * 0.42f,
        intArrayOf(
            0xEEFFF0CC.toInt(),
            0xAAFFBE7B.toInt(),
            0x3CE07A5F,
            0x00E07A5F,
        ),
        floatArrayOf(0f, 0.22f, 0.55f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, 0f, w.toFloat(), h * 0.72f, paint)

    val farRange = Path().apply {
        moveTo(0f, h * 0.60f)
        cubicTo(w * 0.14f, h * 0.44f, w * 0.26f, h * 0.52f, w * 0.40f, h * 0.48f)
        cubicTo(w * 0.56f, h * 0.43f, w * 0.72f, h * 0.55f, w * 0.86f, h * 0.47f)
        cubicTo(w * 0.93f, h * 0.44f, w * 0.97f, h * 0.48f, w.toFloat(), h * 0.52f)
        lineTo(w.toFloat(), h * 0.72f)
        lineTo(0f, h * 0.72f)
        close()
    }
    paint.shader = LinearGradient(
        0f, h * 0.44f, 0f, h * 0.70f,
        0xFF394673.toInt(),
        0xFF232C4D.toInt(),
        Shader.TileMode.CLAMP,
    )
    canvas.drawPath(farRange, paint)

    paint.shader = LinearGradient(
        0f, h * 0.52f, 0f, h * 0.69f,
        intArrayOf(0x00F2B68C, 0x3DF2B68C, 0x00232C4D),
        floatArrayOf(0f, 0.58f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, h * 0.52f, w.toFloat(), h * 0.69f, paint)

    val nearRange = Path().apply {
        moveTo(0f, h * 0.66f)
        cubicTo(w * 0.12f, h * 0.55f, w * 0.24f, h * 0.61f, w * 0.36f, h * 0.64f)
        cubicTo(w * 0.52f, h * 0.68f, w * 0.72f, h * 0.57f, w * 0.88f, h * 0.60f)
        cubicTo(w * 0.95f, h * 0.61f, w * 0.98f, h * 0.63f, w.toFloat(), h * 0.65f)
        lineTo(w.toFloat(), h * 0.72f)
        lineTo(0f, h * 0.72f)
        close()
    }
    paint.shader = LinearGradient(
        0f, h * 0.56f, 0f, h * 0.71f,
        0xFF1D243F.toInt(),
        0xFF111629.toInt(),
        Shader.TileMode.CLAMP,
    )
    canvas.drawPath(nearRange, paint)

    paint.shader = LinearGradient(
        0f, h * 0.67f, 0f, h.toFloat(),
        intArrayOf(
            0xFF2C3B63.toInt(),
            0xFF1B2848.toInt(),
            0xFF0E162B.toInt(),
        ),
        floatArrayOf(0f, 0.45f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, h * 0.67f, w.toFloat(), h.toFloat(), paint)

    paint.shader = RadialGradient(
        w * 0.60f, h * 0.69f, w * 0.34f,
        intArrayOf(0x9EFFC88B.toInt(), 0x3EE38262, 0x001B2848),
        floatArrayOf(0f, 0.44f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, h * 0.67f, w.toFloat(), h.toFloat(), paint)

    return bmp.asImageBitmap()
}

/** Cool bright morning mist fjord study (bright daylight sky + teal/slate ridges for bright-backdrop glass testing). */
private fun renderMorningMistBitmap(): ImageBitmap {
    val w = 720
    val h = 428
    val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG)

    paint.shader = LinearGradient(
        0f, 0f, 0f, h * 0.70f,
        intArrayOf(
            0xFF6BA6D6.toInt(),
            0xFF9ACBE8.toInt(),
            0xFFCDE7F0.toInt(),
            0xFFEBF5F3.toInt(),
        ),
        floatArrayOf(0f, 0.34f, 0.70f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, 0f, w.toFloat(), h * 0.70f, paint)

    paint.shader = RadialGradient(
        w * 0.34f, h * 0.46f, w * 0.45f,
        intArrayOf(
            0xEEFFFFFF.toInt(),
            0x88E2F4EE.toInt(),
            0x009ACBE8,
        ),
        floatArrayOf(0f, 0.36f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, 0f, w.toFloat(), h * 0.72f, paint)

    val farHills = Path().apply {
        moveTo(0f, h * 0.58f)
        cubicTo(w * 0.16f, h * 0.50f, w * 0.30f, h * 0.56f, w * 0.46f, h * 0.47f)
        cubicTo(w * 0.64f, h * 0.38f, w * 0.80f, h * 0.50f, w.toFloat(), h * 0.44f)
        lineTo(w.toFloat(), h * 0.74f)
        lineTo(0f, h * 0.74f)
        close()
    }
    paint.shader = LinearGradient(
        0f, h * 0.38f, 0f, h * 0.72f,
        0xFF6B9AB0.toInt(),
        0xFF4C7B91.toInt(),
        Shader.TileMode.CLAMP,
    )
    canvas.drawPath(farHills, paint)

    paint.shader = LinearGradient(
        0f, h * 0.52f, 0f, h * 0.72f,
        intArrayOf(0x00EFF8F6, 0x66EFF8F6, 0x004C7B91),
        floatArrayOf(0f, 0.55f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, h * 0.52f, w.toFloat(), h * 0.72f, paint)

    val nearHills = Path().apply {
        moveTo(0f, h * 0.62f)
        cubicTo(w * 0.18f, h * 0.57f, w * 0.36f, h * 0.68f, w * 0.58f, h * 0.61f)
        cubicTo(w * 0.76f, h * 0.55f, w * 0.90f, h * 0.59f, w.toFloat(), h * 0.63f)
        lineTo(w.toFloat(), h * 0.74f)
        lineTo(0f, h * 0.74f)
        close()
    }
    paint.shader = LinearGradient(
        0f, h * 0.55f, 0f, h * 0.74f,
        0xFF336073.toInt(),
        0xFF1E4454.toInt(),
        Shader.TileMode.CLAMP,
    )
    canvas.drawPath(nearHills, paint)

    paint.shader = LinearGradient(
        0f, h * 0.68f, 0f, h.toFloat(),
        intArrayOf(
            0xFF5D92A8.toInt(),
            0xFF396C82.toInt(),
            0xFF214A5E.toInt(),
        ),
        floatArrayOf(0f, 0.48f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, h * 0.68f, w.toFloat(), h.toFloat(), paint)

    paint.shader = RadialGradient(
        w * 0.34f, h * 0.70f, w * 0.38f,
        intArrayOf(0x8CEAF8F6.toInt(), 0x33A9DAE3, 0x00396C82),
        floatArrayOf(0f, 0.45f, 1f),
        Shader.TileMode.CLAMP,
    )
    canvas.drawRect(0f, h * 0.68f, w.toFloat(), h.toFloat(), paint)

    return bmp.asImageBitmap()
}
