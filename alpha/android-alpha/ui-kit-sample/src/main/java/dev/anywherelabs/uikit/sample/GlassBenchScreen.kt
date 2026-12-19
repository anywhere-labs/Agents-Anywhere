package dev.anywherelabs.uikit.sample

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassKind
import dev.anywherelabs.uikit.GlassMode
import dev.anywherelabs.uikit.LocalGlassFrost
import dev.anywherelabs.uikit.LocalGlassMode
import dev.anywherelabs.uikit.LocalWebBackdrop
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass

/**
 * Repeatable, zero-WebView Liquid Glass stress & visual-parity harness for controlled A/B benchmarking.
 *
 * Modes:
 * - `"stress"`: 14 live `downsampledLiquidGlass` surfaces (circles, toolbar pills, 288x48 capsules,
 *   large sheet panel, and pressed controls) over a deterministically scrolling mixed backdrop
 *   (fine grid, CJK/Latin text, color swatches, and dark/light step boundary).
 * - `"static_stress"`: same geometry with `LocalWebBackdrop = null`, isolating `staticLiquidGlass`
 *   and `prominentLiquidGlass` full-resolution rim passes.
 * - `"plate"`: fixed calibration layout (with optional 1-pixel `shiftPx` stepping for temporal-flicker
 *   and edge-crop diffing) covering grid, text, color swatches, dark/light boundary, pressed/unpressed,
 *   static glass, and prominent glass simultaneously.
 */
@Composable
internal fun GlassBenchScreen(
    mode: String,
    dark: Boolean,
    frost: Float,
    pressed: Boolean,
    animate: Boolean,
    shiftPx: Float,
) {
    val backdrop = rememberLayerBackdrop()
    var animPx by remember { mutableFloatStateOf(shiftPx) }
    val pressedAmount = if (pressed) 1f else 0f

    LaunchedEffect(animate, shiftPx) {
        if (!animate) {
            animPx = shiftPx
            return@LaunchedEffect
        }
        var frame = 0
        while (true) {
            withFrameNanos {
                // Deterministic 2px/frame cycle over 0..240px so every A/B run renders identical content.
                animPx = ((frame * 2) % 240).toFloat()
                frame++
            }
        }
    }

    val liveBackdrop = if (mode == "static_stress") null else backdrop
    val effectivePressed = if (mode == "static_stress" && animate) {
        // Continuously vary press state across frames so HWUI re-executes staticLiquidGlass rim shaders every frame.
        (animPx % 60f) / 60f
    } else {
        pressedAmount
    }

    CompositionLocalProvider(
        LocalGlassMode provides GlassMode.Blur,
        LocalGlassFrost provides frost.coerceIn(0f, 1f),
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .background(UIKit.colors.background),
        ) {
            // Layer 1: deterministic rich backdrop (recorded only when live glass needs it)
            Box(
                Modifier
                    .fillMaxSize()
                    .let { if (liveBackdrop != null) it.layerBackdrop(backdrop) else it },
            ) {
                BenchBackdropContent(dark = dark, scrollPx = animPx)
            }

            // Layer 2: foreground glass widgets
            CompositionLocalProvider(LocalWebBackdrop provides liveBackdrop) {
                when (mode) {
                    "plate" -> BenchCalibrationPlate(dark = dark, pressed = effectivePressed)
                    else -> BenchStressSurfaceGrid(dark = dark, pressed = effectivePressed, forceStatic = mode == "static_stress")
                }
            }
        }
    }
}

@Composable
private fun BenchBackdropContent(dark: Boolean, scrollPx: Float) {
    val bg = if (dark) Color(0xFF0A0A0D) else Color(0xFFFAFAFC)
    val fg = if (dark) Color(0xFFEDEDEF) else Color(0xFF14161F)
    val muted = if (dark) Color(0xFF26262C) else Color(0xFFEAEAEF)

    Box(Modifier.fillMaxSize().background(bg)) {
        // Scrolling band 1 (top): fine 8dp grid + 40dp major cyan/yellow grid
        Canvas(
            Modifier
                .fillMaxSize()
                .graphicsLayer { translationY = -scrollPx },
        ) {
            val d = density
            val totalH = size.height + 320f * d
            val w = size.width

            // Section A (0..220dp): Fine grid
            val gridEnd = 220f * d
            var x = 0f
            while (x < w) {
                val major = ((x / d).toInt() % 40 == 0)
                drawRect(
                    color = if (major) Color(0xFF00C2D1) else fg.copy(alpha = 0.55f),
                    topLeft = Offset(x, 0f),
                    size = Size((if (major) 1.5f else 0.75f) * d, gridEnd),
                )
                x += 8f * d
            }
            var y = 0f
            while (y < gridEnd) {
                val major = ((y / d).toInt() % 40 == 0)
                drawRect(
                    color = if (major) Color(0xFFE6C200) else fg.copy(alpha = 0.55f),
                    topLeft = Offset(0f, y),
                    size = Size(w, (if (major) 1.5f else 0.75f) * d),
                )
                y += 8f * d
            }

            // Section B (220..420dp): Saturated color swatches
            val swatchTop = 220f * d
            val swatchH = 200f * d
            val swatches = listOf(
                Color(0xFF076EF1),
                Color(0xFFFFA700),
                Color(0xFF2FBD8A),
                Color(0xFFFA5140),
                Color(0xFF843BD7),
                Color(0xFF00B8D9),
            )
            val sw = w / swatches.size
            swatches.forEachIndexed { idx, col ->
                drawRoundRect(
                    color = col,
                    topLeft = Offset(idx * sw + 4f * d, swatchTop + 10f * d + (idx % 3) * 14f * d),
                    size = Size(sw - 8f * d, swatchH - 42f * d),
                    cornerRadius = CornerRadius(14f * d, 14f * d),
                )
            }

            // Section C (420..620dp): Sharp dark/light vertical step boundary + 2dp bars
            val splitTop = 420f * d
            val splitH = 200f * d
            drawRect(Color.Black, Offset(0f, splitTop), Size(w * 0.5f, splitH))
            drawRect(Color.White, Offset(w * 0.5f, splitTop), Size(w * 0.5f, splitH))
            var bx = 24f * d
            while (bx < w * 0.45f) {
                drawRect(Color.White, Offset(bx, splitTop), Size(2f * d, splitH))
                drawRect(Color.Black, Offset(w * 0.5f + bx, splitTop), Size(2f * d, splitH))
                bx += 24f * d
            }

            // Section D (620..end): Repeated contrast blocks + fine stripes for lower screen
            var rowY = 620f * d
            var stripeIdx = 0
            while (rowY < totalH) {
                drawRect(
                    color = if (stripeIdx % 2 == 0) muted else bg,
                    topLeft = Offset(0f, rowY),
                    size = Size(w, 28f * d),
                )
                drawRoundRect(
                    color = swatches[stripeIdx % swatches.size].copy(alpha = 0.85f),
                    topLeft = Offset(16f * d + (stripeIdx % 4) * 68f * d, rowY + 4f * d),
                    size = Size(84f * d, 20f * d),
                    cornerRadius = CornerRadius(8f * d, 8f * d),
                )
                rowY += 32f * d
                stripeIdx++
            }
        }

        // Dense CJK + Latin + Monospace text overlay across the whole backdrop
        Column(
            Modifier
                .fillMaxSize()
                .graphicsLayer { translationY = -scrollPx }
                .padding(horizontal = 18.dp, vertical = 224.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            repeat(18) { idx ->
                UIKitText(
                    text = "液态玻璃渲染性能测试 #$idx · 1080×2424 · Liquid Glass Optics 3.14%",
                    font = if (idx % 3 == 0) UIKitFonts.headline else UIKitFonts.callout,
                    color = if (idx % 2 == 0) fg else Color(0xFFFF9500),
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun BenchStressSurfaceGrid(dark: Boolean, pressed: Float, forceStatic: Boolean) {
    val label = UIKit.colors.label
    val sub = UIKit.colors.secondaryLabel
    val cardShape = continuousRect(24.dp)

    Column(
        Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp, vertical = 56.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Row 1: 4 × 44dp toolbar circle buttons + 1 × 96×44dp toolbar group pill
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            repeat(4) { i ->
                Box(
                    Modifier
                        .size(44.dp)
                        .glass(CircleShape, pressed = if (forceStatic || i == 0) pressed else 0f),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitSymbol(if (i % 2 == 0) "Search" else "Check", size = 18.dp, tint = label)
                }
            }
            Row(
                Modifier
                    .size(96.dp, 44.dp)
                    .glass(ContinuousCapsule, pressed = pressed),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                UIKitSymbol("Share", size = 17.dp, tint = label)
                UIKitSymbol("ChevronDown", size = 17.dp, tint = label)
            }
        }

        // Rows 2..5: 4 × 288×48dp wide capsules (matching study.py 288x48dp geometry!)
        repeat(4) { idx ->
            Row(
                Modifier
                    .size(288.dp, 48.dp)
                    .glass(ContinuousCapsule, pressed = if (forceStatic || idx == 1) pressed else 0f)
                    .padding(horizontal = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                UIKitText("Capsule #${idx + 1} · ${if (dark) "Dark" else "Light"}", font = UIKitFonts.callout, color = label)
                UIKitText(if (idx == 1 && pressed > 0.5f) "Pressed" else "1.0× Rim", font = UIKitFonts.footnote, color = sub)
            }
        }

        // Row 6: Large 312×136dp modal/sheet card (exercises panelWeight=1 wide blur)
        Column(
            Modifier
                .size(312.dp, 136.dp)
                .glass(cardShape, kind = GlassKind.Sheet, pressed = if (forceStatic) pressed else 0f)
                .padding(16.dp),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            UIKitText(
                if (forceStatic) "Static Glass Stress Card" else "Live Sheet Glass Card",
                font = UIKitFonts.headline,
                color = label,
            )
            UIKitText(
                "Tests full-res specular + hairline rim, downsampled interior optics, and panel blur.",
                font = UIKitFonts.footnote,
                color = sub,
            )
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    Modifier
                        .weight(1f)
                        .height(40.dp)
                        .glass(ContinuousCapsule, kind = GlassKind.Button, pressed = pressed),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitText("Secondary", font = UIKitFonts.subheadline, color = label)
                }
                Box(
                    Modifier
                        .weight(1f)
                        .height(40.dp)
                        .glass(ContinuousCapsule, kind = GlassKind.Prominent, pressed = pressed),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitText("Primary", font = UIKitFonts.subheadline, color = UIKit.colors.primaryControlForeground)
                }
            }
        }

        // Row 7: 2 × medium pills over lower stripes
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                Modifier
                    .weight(1f)
                    .height(52.dp)
                    .glass(cardShape, pressed = 0f),
                contentAlignment = Alignment.Center,
            ) {
                UIKitText("Continuous 24dp", font = UIKitFonts.subheadline, color = label)
            }
            Box(
                Modifier
                    .weight(1f)
                    .height(52.dp)
                    .glass(ContinuousCapsule, pressed = pressed),
                contentAlignment = Alignment.Center,
            ) {
                UIKitText("Capsule Press", font = UIKitFonts.subheadline, color = label)
            }
        }
    }
}

@Composable
private fun BenchCalibrationPlate(dark: Boolean, pressed: Float) {
    val label = UIKit.colors.label
    val cardShape = continuousRect(24.dp)

    Column(
        Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp, vertical = 48.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Over Section A (fine grid): 288×48dp capsule + 44dp circle
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(Modifier.size(44.dp).glass(CircleShape, pressed = pressed))
            Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule, pressed = pressed))
        }

        Spacer(Modifier.height(68.dp))

        // Over Section B (color swatches + text): 288×48dp capsule (unpressed & pressed)
        Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule, pressed = 0f))
        Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule, pressed = 1f))

        Spacer(Modifier.height(26.dp))

        // Over Section C (black/white boundary): large 312×120dp card + 288×48dp capsule
        Box(Modifier.size(312.dp, 120.dp).glass(cardShape, kind = GlassKind.Sheet, pressed = pressed))
        Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule, pressed = 0f))

        // Static-canvas comparison row (LocalWebBackdrop = null -> exercises staticLiquidGlass + inner bevel + prominent)
        CompositionLocalProvider(LocalWebBackdrop provides null) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(20.dp))
                    .background(if (dark) Color(0xFF141416) else Color(0xFFF5F5F7))
                    .padding(14.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    Modifier.weight(1f).height(46.dp).glass(ContinuousCapsule, kind = GlassKind.Button, pressed = 0f),
                    contentAlignment = Alignment.Center,
                ) { UIKitText("Static Idle", font = UIKitFonts.subheadline, color = label) }
                Box(
                    Modifier.weight(1f).height(46.dp).glass(ContinuousCapsule, kind = GlassKind.Button, pressed = 1f),
                    contentAlignment = Alignment.Center,
                ) { UIKitText("Static Press", font = UIKitFonts.subheadline, color = label) }
                Box(
                    Modifier.weight(1f).height(46.dp).glass(ContinuousCapsule, kind = GlassKind.Prominent, pressed = pressed),
                    contentAlignment = Alignment.Center,
                ) { UIKitText("Prominent", font = UIKitFonts.subheadline, color = UIKit.colors.primaryControlForeground) }
            }
        }
    }
}
