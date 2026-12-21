package dev.agentsanywhere.v3.debug

import android.graphics.Bitmap
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.design.AATheme
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassMode
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.GlassSlider
import dev.anywherelabs.uikit.GlassToolbarAction
import dev.anywherelabs.uikit.GlassToolbarGroup
import dev.anywherelabs.uikit.LocalGlassFrost
import dev.anywherelabs.uikit.LocalGlassMode
import dev.anywherelabs.uikit.LocalWebBackdrop
import dev.anywherelabs.uikit.OnGlass
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.pressable
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Debug-only 1:1 optical calibration stage mirroring the iOS 27.2 `GlassProbe` 900x600pt layout
 * with identical 6x6dp corner fiducials so Python compares iOS vs Android pixel-by-pixel across
 * every calibration plate, color scheme, and frost/tintAmount level.
 */
@Composable
fun GlassLabScreen(plate: String, dark: Boolean, frost: Float) {
    if (plate == "text_scroll") {
        TextScrollAcceptanceStage(initialDark = dark, initialFrost = frost)
        return
    }
    AATheme(dark) {
        val backdrop = rememberLayerBackdrop()
        CompositionLocalProvider(
            LocalGlassMode provides GlassMode.Blur,
            LocalGlassFrost provides frost,
            LocalWebBackdrop provides backdrop,
        ) {
            val surround = if (dark) Color(0xFF141417) else Color(0xFFE5E5EB)
            Box(
                Modifier
                    .fillMaxSize()
                    .background(surround),
                contentAlignment = Alignment.Center,
            ) {
                Box(Modifier.size(900.dp, 600.dp)) {
                    // Backdrop layer (recorded for all glass widgets on stage)
                    Box(Modifier.fillMaxSize().layerBackdrop(backdrop)) {
                        when (plate) {
                            "plate1_solids" -> Plate1Backdrop()
                            "plate1b_large" -> Plate1bBackdrop()
                            "plate2_blur" -> Plate2Backdrop()
                            "plate3_refraction" -> Plate3Backdrop()
                            "plate4_adaptive" -> Plate4Backdrop()
                            "plate5_chat" -> Plate5Backdrop(dark)
                            else -> Plate1Backdrop()
                        }
                    }

                    // Foreground glass widgets at EXACT same (x, y, w, h) dp coordinates as iOS 27.2 GlassProbe!
                    when (plate) {
                        "plate1_solids" -> Plate1Glass()
                        "plate1b_large" -> Plate1bGlass()
                        "plate2_blur" -> Plate2Glass()
                        "plate3_refraction" -> Plate3Glass()
                        "plate4_adaptive" -> Plate4Glass()
                        "plate5_chat" -> Plate5Glass()
                        else -> Plate1Glass()
                    }

                    // 4 crisp 6x6dp corner fiducials: TL=#FF00FF, TR=#00FFFF, BL=#FFFF00, BR=#00FF00
                    Box(Modifier.offset(0.dp, 0.dp).size(6.dp).background(Color(0xFFFF00FF)))
                    Box(Modifier.offset(894.dp, 0.dp).size(6.dp).background(Color(0xFF00FFFF)))
                    Box(Modifier.offset(0.dp, 594.dp).size(6.dp).background(Color(0xFFFFFF00)))
                    Box(Modifier.offset(894.dp, 594.dp).size(6.dp).background(Color(0xFF00FF00)))
                }
            }
        }
    }
}

// MARK: - Plate 1: 5 Solid Neutral Bands (#00, #40, #80, #C0, #FF)
@Composable
private fun Plate1Backdrop() {
    val grays = listOf(Color(0xFF000000), Color(0xFF404040), Color(0xFF808080), Color(0xFFC0C0C0), Color(0xFFFFFFFF))
    Row(Modifier.fillMaxSize()) {
        for (g in grays) {
            Box(Modifier.width(180.dp).fillMaxHeight().background(g))
        }
    }
}

@Composable
private fun Plate1Glass() {
    val capsule = RoundedCornerShape(50)
    val panel = continuousRect(24.dp)
    for (i in 0 until 5) {
        val cx = i * 180f + 90f
        Box(Modifier.offset((cx - 22f).dp, 26.dp).size(44.dp).glass(CircleShape))
        Box(Modifier.offset((cx - 48f).dp, 100.dp).size(96.dp, 44.dp).glass(capsule))
        Box(Modifier.offset((cx - 60f).dp, 184.dp).size(120.dp).glass(CircleShape))
        Box(Modifier.offset((cx - 70f).dp, 350.dp).size(140.dp).glass(panel))
        // Row 5 (y=524): 44x44 circle at frost=0 (clear reference)
        CompositionLocalProvider(LocalGlassFrost provides 0f) {
            Box(Modifier.offset((cx - 22f).dp, 524.dp).size(44.dp).glass(CircleShape))
        }
    }
}

// MARK: - Plate 1b: Wide Composer (340x48), Panel (320x148) + Nested Glass Buttons on #00, #80, #FF
@Composable
private fun Plate1bBackdrop() {
    Column(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxWidth().height(200.dp).background(Color.Black))
        Box(Modifier.fillMaxWidth().height(200.dp).background(Color(0xFF808080)))
        Box(Modifier.fillMaxWidth().height(200.dp).background(Color.White))
    }
}

@Composable
private fun Plate1bGlass() {
    val pill = continuousRect(24.dp)
    for (row in 0 until 3) {
        val y0 = row * 200f
        Box(Modifier.offset(24.dp, (y0 + 30f).dp).size(340.dp, 48.dp).glass(pill))
        CompositionLocalProvider(LocalGlassFrost provides 0f) {
            Box(Modifier.offset(24.dp, (y0 + 114f).dp).size(340.dp, 48.dp).glass(pill))
        }
        val panelExport = rememberLayerBackdrop()
        Box(
            Modifier
                .offset(396.dp, (y0 + 26f).dp)
                .size(320.dp, 148.dp)
                .glass(pill, exportTo = panelExport),
            contentAlignment = Alignment.BottomCenter,
        ) {
            OnGlass(panelExport) {
                Row(
                    Modifier.fillMaxWidth().padding(14.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    GlassButton(title = "Cancel", modifier = Modifier.weight(1f), onClick = {})
                    GlassButton(title = "Allow", prominent = true, modifier = Modifier.weight(1f), onClick = {})
                }
            }
        }
        GlassButton(
            title = "Glass",
            modifier = Modifier.offset(740.dp, (y0 + 76f).dp).width(140.dp),
            onClick = {},
        )
    }
}

// MARK: - Plate 2: Sharp Step Edges, Checkerboard & Bars
@Composable
private fun Plate2Backdrop() {
    Canvas(Modifier.fillMaxSize()) {
        val d = density
        drawRect(Color.White)
        // Left top (x=0..450, y=0..300): 16dp checkerboard
        for (row in 0 until 19) {
            for (col in 0 until 29) {
                if ((row + col) % 2 == 0) {
                    drawRect(
                        Color.Black,
                        topLeft = Offset(col * 16f * d, row * 16f * d),
                        size = Size(16f * d, 16f * d),
                    )
                }
            }
        }
        // Left bottom (x=0..450, y=300..600): step at x=225 + 2dp bars every 20dp
        drawRect(Color.Black, Offset(0f, 300f * d), Size(225f * d, 300f * d))
        drawRect(Color.White, Offset(225f * d, 300f * d), Size(225f * d, 300f * d))
        var dx = 20
        while (dx < 210) {
            drawRect(Color.White, Offset(dx * d, 300f * d), Size(2f * d, 300f * d))
            drawRect(Color.Black, Offset((225 + dx) * d, 300f * d), Size(2f * d, 300f * d))
            dx += 20
        }
        // Right half (x=450..900): pure vertical step at x=675
        drawRect(Color.Black, Offset(450f * d, 0f), Size(225f * d, 600f * d))
        drawRect(Color.White, Offset(675f * d, 0f), Size(225f * d, 600f * d))
    }
}

@Composable
private fun Plate2Glass() {
    val cap = RoundedCornerShape(50)
    val rect = continuousRect(24.dp)
    Box(Modifier.offset(36.dp, 24.dp).size(44.dp).glass(CircleShape))
    Box(Modifier.offset(116.dp, 24.dp).size(96.dp, 44.dp).glass(cap))
    Box(Modifier.offset(280.dp, 24.dp).size(120.dp).glass(CircleShape))
    Box(Modifier.offset(28.dp, 120.dp).size(240.dp, 130.dp).glass(rect))

    Box(Modifier.offset(55.dp, 332.dp).size(340.dp, 48.dp).glass(rect))
    Box(Modifier.offset(55.dp, 416.dp).size(340.dp, 150.dp).glass(rect))

    // Right half centered on x=675 step
    Box(Modifier.offset((675 - 22).dp, 22.dp).size(44.dp).glass(CircleShape))
    Box(Modifier.offset((675 - 48).dp, 88.dp).size(96.dp, 44.dp).glass(cap))
    Box(Modifier.offset((675 - 60).dp, 156.dp).size(120.dp).glass(CircleShape))
    Box(Modifier.offset((675 - 170).dp, 304.dp).size(340.dp, 48.dp).glass(rect))
    Box(Modifier.offset((675 - 170).dp, 382.dp).size(340.dp, 150.dp).glass(rect))
    CompositionLocalProvider(LocalGlassFrost provides 0f) {
        Box(Modifier.offset((675 - 90).dp, 544.dp).size(180.dp, 44.dp).glass(cap))
    }
}

// MARK: - Plate 3: 2D Coordinate Ramp + Precision 8dp/40dp Ruler Grid
@Composable
private fun Plate3Backdrop() {
    val rampBitmap = remember {
        val w = 900; val h = 300
        val pixels = IntArray(w * h)
        for (y in 0 until h) {
            val g = ((y.toFloat() / (h - 1)) * 255f + 0.5f).toInt().coerceIn(0, 255)
            for (x in 0 until w) {
                val lx = x % 450
                val r = ((lx.toFloat() / 449f) * 255f + 0.5f).toInt().coerceIn(0, 255)
                pixels[y * w + x] = (0xFF shl 24) or (r shl 16) or (g shl 8) or 128
            }
        }
        Bitmap.createBitmap(pixels, w, h, Bitmap.Config.ARGB_8888).asImageBitmap()
    }
    Column(Modifier.fillMaxSize()) {
        Image(
            bitmap = rampBitmap,
            contentDescription = null,
            contentScale = ContentScale.FillBounds,
            modifier = Modifier.size(900.dp, 300.dp),
        )
        Canvas(Modifier.size(900.dp, 300.dp)) {
            val d = density
            drawRect(Color.Black)
            var x = 0
            while (x < 900) {
                val major = (x % 40 == 0)
                drawRect(
                    if (major) Color(0xFF00FFFF) else Color.White,
                    Offset(x * d, 0f),
                    Size((if (major) 2f else 1f) * d, 300f * d),
                )
                x += 8
            }
            var y = 0
            while (y < 300) {
                val major = (y % 40 == 0)
                drawRect(
                    if (major) Color(0xFFFFFF00) else Color.White,
                    Offset(0f, y * d),
                    Size(900f * d, (if (major) 2f else 1f) * d),
                )
                y += 8
            }
        }
    }
}

@Composable
private fun Plate3Glass() {
    val cap = RoundedCornerShape(50)
    val rect = continuousRect(24.dp)
    // Top half (ramp)
    Box(Modifier.offset(48.dp, 44.dp).size(44.dp).glass(CircleShape))
    Box(Modifier.offset(140.dp, 44.dp).size(96.dp, 44.dp).glass(cap))
    Box(Modifier.offset(280.dp, 90.dp).size(120.dp).glass(CircleShape))
    Box(Modifier.offset(500.dp, 34.dp).size(340.dp, 48.dp).glass(rect))
    Box(Modifier.offset(500.dp, 114.dp).size(340.dp, 150.dp).glass(rect))
    // Bottom half (grid)
    Box(Modifier.offset(48.dp, 344.dp).size(44.dp).glass(CircleShape))
    Box(Modifier.offset(140.dp, 344.dp).size(96.dp, 44.dp).glass(cap))
    Box(Modifier.offset(280.dp, 390.dp).size(120.dp).glass(CircleShape))
    Box(Modifier.offset(500.dp, 334.dp).size(340.dp, 48.dp).glass(rect))
    Box(Modifier.offset(500.dp, 414.dp).size(340.dp, 150.dp).glass(rect))
}

// MARK: - Plate 4: Color Swatches + Adaptive Luminance Splits
@Composable
private fun Plate4Backdrop() {
    val swatches = listOf(
        Color(0xFFFF0000), Color(0xFF00FF00), Color(0xFF0000FF), Color(0xFFFFFF00),
        Color(0xFF00FFFF), Color(0xFFFF00FF), Color(0xFFD95926), Color(0xFF4073CC),
    )
    Canvas(Modifier.fillMaxSize()) {
        val d = density
        for (i in swatches.indices) {
            drawRect(swatches[i], Offset(i * 112.5f * d, 0f), Size(112.5f * d, 200f * d))
        }
        drawRect(Color.White, Offset(0f, 200f * d), Size(900f * d, 400f * d))
        drawRect(Color.Black, Offset(0f, 200f * d), Size(154f * d, 200f * d))
        drawRect(Color.Black, Offset(300f * d, 200f * d), Size(241f * d, 200f * d))
        drawRect(Color.Black, Offset(600f * d, 200f * d), Size(55f * d, 200f * d))

        drawRect(Color.Black, Offset(0f, 400f * d), Size(225f * d, 200f * d))
        drawRect(Color.Black, Offset(225f * d, 400f * d), Size(112.5f * d, 200f * d))
        drawRect(Color(0xFF808080), Offset(450f * d, 400f * d), Size(225f * d, 200f * d))
    }
}

@Composable
private fun Plate4Glass() {
    val cap = RoundedCornerShape(50)
    val rect = continuousRect(24.dp)
    for (i in 0 until 8) {
        val cx = i * 112.5f + 56.25f
        Box(Modifier.offset((cx - 22f).dp, 26.dp).size(44.dp).glass(CircleShape))
        Box(Modifier.offset((cx - 48f).dp, 110.dp).size(96.dp, 44.dp).glass(cap))
    }
    Box(Modifier.offset(24.dp, 232.dp).size(260.dp, 136.dp).glass(rect))
    Box(Modifier.offset(320.dp, 232.dp).size(260.dp, 136.dp).glass(rect))
    Box(Modifier.offset(616.dp, 232.dp).size(260.dp, 136.dp).glass(rect))

    Box(Modifier.offset(52.dp, 440.dp).size(120.dp).glass(CircleShape))
    Box(Modifier.offset(277.5.dp, 440.dp).size(120.dp).glass(CircleShape))
    Box(Modifier.offset(502.5.dp, 440.dp).size(120.dp).glass(CircleShape))
    Box(Modifier.offset(727.5.dp, 440.dp).size(120.dp).glass(CircleShape))
}

// MARK: - Plate 5: Realistic Chat Thread Ground Truth
@Composable
private fun Plate5Backdrop(dark: Boolean) {
    val bg = if (dark) Color.Black else Color.White
    val fg = if (dark) Color.White else Color(0xFF0A0A0A)
    val codeBg = if (dark) Color(0xFF1C1C1F) else Color(0xFFF2F2F7)
    val bubbleBg = if (dark) Color(0xFF29292E) else Color(0xFFEBEBF0)
    Column(
        Modifier
            .fillMaxSize()
            .background(bg)
            .padding(horizontal = 52.dp, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            Box(
                Modifier
                    .clip(continuousRect(20.dp))
                    .background(bubbleBg)
                    .padding(horizontal = 16.dp, vertical = 12.dp),
            ) {
                UIKitText("Reverse-engineer iOS 27 Liquid Glass optics and replicate it in Android AGSL.", font = UIKitFonts.callout, color = fg)
            }
        }
        UIKitText(
            "Measuring Fresnel rim speculars, bevel refraction, chromatic dispersion, and Gaussian PSF across calibration plates:",
            font = UIKitFonts.callout,
            color = fg,
        )
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(16.dp))
                .background(codeBg)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            UIKitText("half4 main(float2 coord) {", font = UIKitFonts.footnote, color = Color(0xFFAF52DE), mono = true)
            UIKitText("    float sd = sdSquircle(p, halfSize, radius);", font = UIKitFonts.footnote, color = Color(0xFF007AFF), mono = true)
            UIKitText("    float2 disp = grad * bevelProfile(-sd / rimW);", font = UIKitFonts.footnote, color = Color(0xFF34C759), mono = true)
            UIKitText("    half3 rgb = sampleDispersed(content, coord + disp);", font = UIKitFonts.footnote, color = Color(0xFFFF9500), mono = true)
            UIKitText("    return composeLiquidGlass(rgb, sd, normal, avgLuma);", font = UIKitFonts.footnote, color = Color(0xFFFF2D55), mono = true)
            UIKitText("}", font = UIKitFonts.footnote, color = Color(0xFFAF52DE), mono = true)
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            for (col in listOf(Color(0xFFFF3B30), Color(0xFFFF9500), Color(0xFF34C759), Color(0xFF007AFF), Color(0xFFAF52DE))) {
                Box(Modifier.weight(1f).height(58.dp).clip(continuousRect(10.dp)).background(col))
            }
        }
        UIKitText(
            "Floating toolbar buttons, composer capsule, and approval dock refract colored blocks, code lines, and prose along beveled rims while maintaining crisp foreground legibility.",
            font = UIKitFonts.callout,
            color = fg,
        )
    }
}

@Composable
private fun Plate5Glass() {
    val c = UIKit.colors
    val cap = RoundedCornerShape(50)
    val rect = continuousRect(24.dp)
    Box(Modifier.offset(28.dp, 22.dp).size(44.dp).glass(CircleShape), contentAlignment = Alignment.Center) {
        UIKitSymbol("PanelLeft", size = 20.dp, tint = c.label)
    }
    Row(
        Modifier.offset(776.dp, 22.dp).size(96.dp, 44.dp).glass(cap),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(44.dp), contentAlignment = Alignment.Center) { UIKitSymbol("Search", size = 18.dp, tint = c.label) }
        Box(Modifier.size(44.dp), contentAlignment = Alignment.Center) { UIKitSymbol("Ellipsis", size = 18.dp, tint = c.label) }
    }
    val dockBackdrop = rememberLayerBackdrop()
    Column(
        Modifier
            .offset(280.dp, 204.dp)
            .size(340.dp, 156.dp)
            .glass(rect, exportTo = dockBackdrop)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            UIKitSymbol("SquareTerminal", size = 16.dp, tint = c.orange)
            UIKitText("Run terminal command", font = UIKitFonts.subheadline, weight = 600, color = c.label)
        }
        UIKitText("swiftc -sdk iphonesimulator GlassProbeApp.swift", font = UIKitFonts.footnote, color = c.secondaryLabel, mono = true, maxLines = 1)
        Spacer(Modifier.weight(1f))
        OnGlass(dockBackdrop) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                GlassButton(title = "Deny", modifier = Modifier.weight(1f), height = 44.dp, onClick = {})
                GlassButton(title = "Allow", prominent = true, modifier = Modifier.weight(1f), height = 44.dp, onClick = {})
            }
        }
    }
    Box(Modifier.offset(224.dp, 508.dp).size(48.dp).glass(CircleShape), contentAlignment = Alignment.Center) {
        UIKitSymbol("Plus", size = 20.dp, tint = c.label)
    }
    Row(
        Modifier
            .offset(282.dp, 508.dp)
            .size(340.dp, 48.dp)
            .glass(rect)
            .padding(horizontal = 18.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        UIKitText("Message Claude...", font = UIKitFonts.callout, color = c.secondaryLabel)
    }
}

private data class TextScrollSampleRow(
    val badge: String,
    val badgeColor: Color,
    val title: String,
    val subtitle: String,
    val codeTag: String? = null,
)

private val TextScrollSampleRows = listOf(
    TextScrollSampleRow("A", Color(0xFF4A78F6), "调整弹窗圆角与边缘高光", "Mobile / UI Kit / Review", "sharedMixFull"),
    TextScrollSampleRow("B", Color(0xFF47B385), "整理项目说明和使用示例", "Agents Anywhere · Android"),
    TextScrollSampleRow("C", Color(0xFFF28B44), "检查动效与滚动手感", "Android / Motion Lab", "1/2→1/4→1/8"),
    TextScrollSampleRow("D", Color(0xFFC272F2), "重新测量玻璃的清晰度", "Preview · 1080 × 2424 · 420dpi"),
    TextScrollSampleRow("A", Color(0xFF4A78F6), "修复已读后又变回未读", "pytest tests/test_session_read_state.py"),
    TextScrollSampleRow("B", Color(0xFF47B385), "对齐 iOS 27.2 液态玻璃文字柔化", "sigma wide 14.35 / 14.6dp · k = 0.10"),
    TextScrollSampleRow("C", Color(0xFFF28B44), "验证半尺寸细节图与三层宽模糊金字塔", "mix(mix(base, sharp, k), wide, t)"),
    TextScrollSampleRow("D", Color(0xFFC272F2), "排查顶部按钮组与底部输入框文字透射", "12dp bevel · 24dp refract · 0 CAS"),
)

/**
 * Debug-only interactive scrollable text list with real `:ui-kit` small Liquid Glass controls
 * overlaid directly on top of crisp CJK/Latin/code text, plus live 0%..100% intensity slider
 * (default 50%) and Dark/Light switcher for hands-on AVD visual acceptance.
 */
@Composable
private fun TextScrollAcceptanceStage(initialDark: Boolean, initialFrost: Float) {
    var dark by remember(initialDark) { mutableStateOf(initialDark) }
    var frost by remember(initialFrost) {
        mutableFloatStateOf(if (initialFrost.isFinite()) initialFrost.coerceIn(0f, 1f) else GlassSettings.DEFAULT_FROST)
    }
    var glassEnabled by remember { mutableStateOf(true) }

    AATheme(dark) {
        val c = UIKit.colors
        val backdrop = rememberLayerBackdrop()
        val listState = rememberLazyListState()
        val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
        val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
        val effectiveMode = if (glassEnabled) GlassMode.Blur else GlassMode.Off
        val liveBackdrop = if (glassEnabled) backdrop else null
        val keepK = max(0.10f, 0.325f - 0.45f * frost)
        val restrictedDetail = (1f - frost) * keepK

        CompositionLocalProvider(
            LocalGlassMode provides effectiveMode,
            LocalGlassFrost provides frost,
        ) {
            Box(Modifier.fillMaxSize().background(c.background)) {
                // Full-bleed scrollable text list recorded into real `LayerBackdrop`
                LazyColumn(
                    state = listState,
                    modifier = Modifier
                        .fillMaxSize()
                        .then(if (glassEnabled) Modifier.layerBackdrop(backdrop) else Modifier)
                        .background(c.background),
                    contentPadding = PaddingValues(
                        top = statusTop + 12.dp,
                        bottom = navBottom + 196.dp,
                    ),
                ) {
                    items(count = 40) { index ->
                        val row = TextScrollSampleRows[index % TextScrollSampleRows.size]
                        Column(Modifier.fillMaxWidth()) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 18.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                Box(
                                    Modifier
                                        .size(40.dp)
                                        .clip(CircleShape)
                                        .background(row.badgeColor),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    UIKitText(row.badge, font = UIKitFonts.headline, weight = 600, color = Color.White)
                                }
                                Column(
                                    Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    UIKitText(
                                        text = row.title,
                                        font = UIKitFonts.title3,
                                        weight = 400,
                                        color = c.label,
                                        maxLines = 1,
                                    )
                                    Row(
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        UIKitText(
                                            text = row.subtitle,
                                            font = UIKitFonts.subheadline,
                                            color = c.secondaryLabel,
                                            maxLines = 1,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        row.codeTag?.let { tag ->
                                            UIKitText(
                                                text = tag,
                                                font = UIKitFonts.caption,
                                                color = c.label,
                                                mono = true,
                                                maxLines = 1,
                                                modifier = Modifier
                                                    .clip(continuousRect(6.dp))
                                                    .background(c.groupedFill)
                                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                                            )
                                        }
                                    }
                                }
                            }
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(start = 72.dp)
                                    .height(0.5.dp)
                                    .background(c.separator),
                            )
                        }
                    }
                }

                // Floating `:ui-kit` Liquid Glass controls directly over scrolling text (zero SoftEdge pre-blur)
                CompositionLocalProvider(LocalWebBackdrop provides liveBackdrop) {
                    // Top floating toolbar buttons (44dp circle + 96x44 toolbar group)
                    Row(
                        Modifier
                            .align(Alignment.TopCenter)
                            .fillMaxWidth()
                            .windowInsetsPadding(WindowInsets.statusBars)
                            .padding(horizontal = UIKitMetrics.toolbarHorizontalInset, vertical = 8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        GlassCircleButton(
                            symbol = "Sparkles",
                            label = "切换玻璃开关",
                            onClick = { glassEnabled = !glassEnabled },
                        )
                        GlassToolbarGroup { interaction ->
                            GlassToolbarAction(
                                symbol = if (dark) "Sun" else "Moon",
                                label = if (dark) "浅色模式" else "深色模式",
                                interaction = interaction,
                                onClick = { dark = !dark },
                            )
                            GlassToolbarAction(
                                symbol = "RotateCcw",
                                label = "恢复 50%",
                                interaction = interaction,
                                onClick = { frost = GlassSettings.DEFAULT_FROST },
                            )
                        }
                    }

                    // Unobstructed 300x48dp calibration glass pill floating directly over scrolling CJK text
                    Box(
                        Modifier
                            .align(Alignment.Center)
                            .offset(y = (-82).dp)
                            .size(width = 300.dp, height = 48.dp)
                            .glass(ContinuousCapsule),
                    )

                    // Real labeled GlassButton + 48dp circle floating over scrolling text (interactive press!)
                    Row(
                        Modifier
                            .align(Alignment.Center)
                            .offset(y = 26.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        GlassCircleButton(
                            symbol = "Plus",
                            label = "添加",
                            size = 48.dp,
                            iconSize = 20.dp,
                            onClick = {},
                        )
                        GlassButton(
                            title = "整理项目说明 · 液态玻璃",
                            height = 48.dp,
                            modifier = Modifier.width(240.dp),
                            onClick = {},
                        )
                    }
                }

                // Bottom control deck (outside backdrop capture): live 0%..100% intensity slider + theme switch
                Column(
                    Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp)
                        .padding(bottom = navBottom + 12.dp)
                        .clip(continuousRect(24.dp))
                        .background(c.sheetCard)
                        .border(0.5.dp, c.separator, continuousRect(24.dp))
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        UIKitText(
                            text = "液态玻璃强度 ${(frost * 100).roundToInt()}%",
                            font = UIKitFonts.subheadline,
                            weight = 600,
                            color = c.label,
                            tabularNums = true,
                        )
                        UIKitText(
                            text = "k=${"%.2f".format(keepK)} · 细节 ${"%.2f".format(restrictedDetail)}",
                            font = UIKitFonts.caption,
                            color = c.secondaryLabel,
                            mono = true,
                            tabularNums = true,
                        )
                    }
                    GlassSlider(
                        value = frost,
                        defaultTick = GlassSettings.DEFAULT_FROST,
                        onValueChange = { frost = it },
                    )
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf(0f, 0.25f, 0.50f, 0.75f, 1.0f).forEach { stop ->
                                val active = kotlin.math.abs(frost - stop) < 0.02f
                                UIKitText(
                                    text = "${(stop * 100).roundToInt()}%",
                                    font = UIKitFonts.caption,
                                    weight = if (active) 600 else 400,
                                    color = if (active) c.primaryControlForeground else c.label,
                                    tabularNums = true,
                                    modifier = Modifier
                                        .clip(ContinuousCapsule)
                                        .background(if (active) c.primaryControlBackground else c.groupedFill)
                                        .pressable(Press.Dim) { frost = stop }
                                        .padding(horizontal = 9.dp, vertical = 4.dp),
                                )
                            }
                        }
                        UIKitText(
                            text = if (dark) "切浅色" else "切深色",
                            font = UIKitFonts.caption,
                            weight = 600,
                            color = c.label,
                            modifier = Modifier
                                .clip(ContinuousCapsule)
                                .background(c.groupedFill)
                                .pressable(Press.Dim) { dark = !dark }
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                        )
                    }
                }
            }
        }
    }
}
