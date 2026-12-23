package dev.anywherelabs.uikit.sample

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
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
import dev.anywherelabs.uikit.BackdropPolicy
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.EdgeActivation
import dev.anywherelabs.uikit.EdgeSpan
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassButtonStyle
import dev.anywherelabs.uikit.GlassMode
import dev.anywherelabs.uikit.GlassRenderMetrics
import dev.anywherelabs.uikit.GlassStage
import dev.anywherelabs.uikit.GlassStyle
import dev.anywherelabs.uikit.LocalGlassFrost
import dev.anywherelabs.uikit.LocalGlassMode
import dev.anywherelabs.uikit.LocalGlassSheetEnabled
import dev.anywherelabs.uikit.LocalSurfaceState
import dev.anywherelabs.uikit.MutableSurfaceState
import dev.anywherelabs.uikit.SoftEdge
import dev.anywherelabs.uikit.SurfacePhase
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass

/**
 * Repeatable, zero-WebView Liquid Glass stress & visual-parity harness for `:ui-kit` v2 benchmarking.
 *
 * Modes:
 * - `"stress"`: 14 live glass surfaces sharing ONE [GlassStage] pyramid over a deterministically scrolling
 *   mixed backdrop (grid, CJK/Latin text, color swatches, dark/light step boundary).
 * - `"static_stress"`: same geometry in `GlassStage(BackdropPolicy.Static)` (0 FBOs, 0 Stencil).
 * - `"press_budget"`: stationary live backdrop with an interactive 0-recomposition `GlassButton` + live
 *   recomposition counter proving 0 recompositions & 0 pyramid rebuilds under continuous touch hold.
 * - `"plate"`: fixed calibration plate covering grid, text, color swatches, dark/light split,
 *   pressed/unpressed, static, subtle, and prominent glass simultaneously.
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
    // Regression harnesses for on-demand band capture edge cases:
    // - "probe_pair": static split Red/Green backdrop; tap toggles a left-side sibling glass circle
    //   and verifies the stationary right-side circle stays Green (band origin invalidation).
    // - "probe_frozen_pair": same split backdrop, enters SurfacePhase.Transitioning on step 1, mounts
    //   the left sibling mid-transition on step 2, and returns Active on step 3 (verifies frozen
    //   region expansion & band-origin alignment).
    // - "probe_soft": single SoftEdge toggling alpha 1 -> 0 -> 1 across Red -> Green backdrop flip,
    //   verifying zero-consumer recovery never samples released textures (no black strip).
    if (mode == "probe_pair" || mode == "probe_frozen_pair" || mode == "probe_soft") {
        var step by remember { mutableStateOf(0) }
        val soft = mode == "probe_soft"
        val frozenProbe = mode == "probe_frozen_pair"
        val probeSurface = remember { MutableSurfaceState() }
        CompositionLocalProvider(
            LocalSurfaceState provides probeSurface,
            LocalGlassMode provides GlassMode.Blur,
            LocalGlassFrost provides frost.coerceIn(0f, 1f),
        ) {
            GlassStage(
                modifier = Modifier.clickable {
                    step++
                    if (frozenProbe) {
                        probeSurface.ownPhase = if (step in 1..2) SurfacePhase.Transitioning else SurfacePhase.Active
                    }
                },
                backdrop = BackdropPolicy.Live,
                topEdge = if (soft) {
                    SoftEdge.Custom(
                        span = EdgeSpan.Fixed(135.dp),
                        activation = EdgeActivation.Custom { if (step % 3 == 1) 0f else 1f },
                    )
                } else {
                    SoftEdge.Disabled
                },
                floatingOverlay = {
                    if (!soft) {
                        Box(
                            Modifier
                                .align(Alignment.CenterEnd)
                                .padding(15.dp)
                                .size(85.dp)
                                .graphicsLayer()
                                .glass(CircleShape),
                        )
                        val showLeft = if (frozenProbe) step >= 2 else (step % 2 == 1)
                        if (showLeft) {
                            Box(
                                Modifier
                                    .align(Alignment.CenterStart)
                                    .padding(15.dp)
                                    .size(85.dp)
                                    .graphicsLayer()
                                    .glass(CircleShape),
                            )
                        }
                    }
                },
            ) {
                Canvas(Modifier.fillMaxSize()) {
                    if (soft) {
                        drawRect(if ((step / 3 + if (step % 3 == 0) 0 else 1) % 2 == 0) Color.Red else Color.Green)
                    } else {
                        drawRect(Color.Green)
                        drawRect(Color.Red, size = Size(size.width / 2f, size.height))
                    }
                }
            }
        }
        return
    }

    var animPx by remember { mutableFloatStateOf(shiftPx) }
    val pressAnim = remember { mutableFloatStateOf(if (pressed) 1f else 0f) }

    LaunchedEffect(animate, shiftPx, mode, pressed) {
        if (mode == "press_budget") {
            animPx = shiftPx
            if (!animate) {
                pressAnim.floatValue = if (pressed) 1f else 0f
                return@LaunchedEffect
            }
            var frame = 0
            while (true) {
                withFrameNanos {
                    // Oscillate press 0..1 continuously at display refresh rate with ZERO stage scroll.
                    pressAnim.floatValue = ((frame % 60) / 60f)
                    frame++
                }
            }
        }
        if (!animate) {
            animPx = shiftPx
            pressAnim.floatValue = if (pressed) 1f else 0f
            return@LaunchedEffect
        }
        var frame = 0
        while (true) {
            withFrameNanos {
                animPx = ((frame * 2) % 240).toFloat()
                if (mode == "static_stress") {
                    pressAnim.floatValue = (animPx % 60f) / 60f
                }
                frame++
            }
        }
    }

    val policy = if (mode == "static_stress") BackdropPolicy.Static else BackdropPolicy.Live

    CompositionLocalProvider(
        LocalGlassMode provides GlassMode.Blur,
        LocalGlassFrost provides frost.coerceIn(0f, 1f),
        LocalGlassSheetEnabled provides (mode != "static_stress"),
    ) {
        GlassStage(
            backdrop = policy,
            background = UIKit.colors.background,
            floatingOverlay = {
                when (mode) {
                    "plate" -> BenchCalibrationPlate(dark = dark, pressProvider = { pressAnim.floatValue })
                    "press_budget" -> BenchPressBudgetStage(dark = dark, pressProvider = { pressAnim.floatValue })
                    "empty_live" -> BenchEmptyLiveStage()
                    else -> BenchStressSurfaceGrid(
                        dark = dark,
                        pressProvider = { pressAnim.floatValue },
                        forceStatic = mode == "static_stress",
                    )
                }
            },
        ) {
            BenchBackdropContent(dark = dark, scrollPx = animPx)
        }
    }
}

private class RecompCountHolder(var count: Int = 0)

@Composable
private fun BenchPressBudgetStage(dark: Boolean, pressProvider: () -> Float) {
    val c = UIKit.colors
    // Plain non-state counter: mutating a Compose MutableState inside SideEffect while reading it
    // in the same scope creates an infinite self-recomposition loop!
    val recompHolder = remember { RecompCountHolder() }
    recompHolder.count++
    val recompositions = recompHolder.count

    Column(
        Modifier
            .fillMaxSize()
            .padding(horizontal = 24.dp, vertical = 96.dp),
        verticalArrangement = Arrangement.spacedBy(20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .glass(continuousRect(24.dp), GlassStyle.Regular)
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UIKitText("v2 Render Budget Verification", font = UIKitFonts.headline, color = c.label)
            UIKitText(
                "Host recompositions: $recompositions (stays 1 during continuous press)",
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
                mono = true,
            )
            BenchPipelineMetricsReadout()
        }
        Box(
            Modifier
                .size(288.dp, 54.dp)
                .glass(ContinuousCapsule, GlassStyle.Regular, pressProgress = pressProvider),
            contentAlignment = Alignment.Center,
        ) {
            UIKitText("Draw-Phase Press (0 Recompose)", font = UIKitFonts.callout, color = c.label)
        }
        GlassButton(
            title = "Hold Real GlassButton (${if (dark) "Dark" else "Light"})",
            modifier = Modifier.fillMaxWidth(),
            onClick = {},
        )
    }
}

@Composable
private fun BenchPipelineMetricsReadout() {
    val c = UIKit.colors
    var baseline by remember { mutableStateOf<dev.anywherelabs.uikit.GlassRenderMetricsSnapshot?>(null) }
    var current by remember { mutableStateOf(GlassRenderMetrics.snapshot()) }
    LaunchedEffect(Unit) {
        kotlinx.coroutines.delay(500L)
        val base = GlassRenderMetrics.snapshot()
        baseline = base
        current = base
        while (true) {
            kotlinx.coroutines.delay(400L)
            current = GlassRenderMetrics.snapshot()
        }
    }
    val base = baseline
    val text = if (base == null) {
        "Settling metrics baseline…\n "
    } else {
        val dPyr = current.pyramidRebuilds - base.pyramidRebuilds
        val dOpt = current.opticalLayerReRecords - base.opticalLayerReRecords
        "Pyramid=${current.pyramidRebuilds} (+$dPyr) · Optical=${current.opticalLayerReRecords} (+$dOpt)\n" +
            "Bands=${current.activePyramidBands} · Coverage=${current.pyramidCoveragePercent}% · Skips=${current.stageCaptureSkips}"
    }
    UIKitText(text, font = UIKitFonts.caption, color = c.secondaryLabel, mono = true)
}

@Composable
private fun BenchEmptyLiveStage() {
    val c = UIKit.colors
    // Live GlassStage with ONLY Prominent (0-FBO) controls -> automatic zero-consumer bypass!
    Column(
        Modifier
            .fillMaxSize()
            .padding(horizontal = 24.dp, vertical = 96.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        GlassButton(
            title = "Prominent Only (0 Live Consumers)",
            style = GlassButtonStyle.Prominent,
            modifier = Modifier.fillMaxWidth(),
            onClick = {},
        )
        Box(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(16.dp))
                .background(c.sheetCard)
                .padding(14.dp),
        ) {
            BenchPipelineMetricsReadout()
        }
    }
}

@Composable
private fun BenchBackdropContent(dark: Boolean, scrollPx: Float) {
    val bg = if (dark) Color(0xFF0A0A0D) else Color(0xFFFAFAFC)
    val fg = if (dark) Color(0xFFEDEDEF) else Color(0xFF14161F)
    val muted = if (dark) Color(0xFF26262C) else Color(0xFFEAEAEF)

    Box(Modifier.fillMaxSize().background(bg)) {
        Canvas(
            Modifier
                .fillMaxSize()
                .graphicsLayer { translationY = -scrollPx },
        ) {
            val d = density
            val totalH = size.height + 320f * d
            val w = size.width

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

        Column(
            Modifier
                .fillMaxSize()
                .graphicsLayer { translationY = -scrollPx }
                .padding(horizontal = 18.dp, vertical = 224.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            repeat(18) { idx ->
                UIKitText(
                    text = "液态玻璃渲染性能测试 #$idx · 1080×2424 · Liquid Glass v2",
                    font = if (idx % 3 == 0) UIKitFonts.headline else UIKitFonts.callout,
                    color = if (idx % 2 == 0) fg else Color(0xFFFF9500),
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun BenchStressSurfaceGrid(dark: Boolean, pressProvider: () -> Float, forceStatic: Boolean) {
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
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            repeat(4) { i ->
                Box(
                    Modifier
                        .size(44.dp)
                        .glass(CircleShape, pressProgress = if (forceStatic || i == 0) pressProvider else null),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitSymbol(if (i % 2 == 0) "Search" else "Check", size = 18.dp, tint = label)
                }
            }
            Row(
                Modifier
                    .size(96.dp, 44.dp)
                    .glass(ContinuousCapsule, pressProgress = pressProvider),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                UIKitSymbol("Share", size = 17.dp, tint = label)
                UIKitSymbol("ChevronDown", size = 17.dp, tint = label)
            }
        }

        repeat(4) { idx ->
            Row(
                Modifier
                    .size(288.dp, 48.dp)
                    .glass(ContinuousCapsule, pressProgress = if (forceStatic || idx == 1) pressProvider else null)
                    .padding(horizontal = 18.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                UIKitText("Capsule #${idx + 1} · ${if (dark) "Dark" else "Light"}", font = UIKitFonts.callout, color = label)
                UIKitText("Single-Pass v2", font = UIKitFonts.footnote, color = sub)
            }
        }

        Column(
            Modifier
                .size(312.dp, 136.dp)
                .glass(cardShape, style = GlassStyle.Sheet, pressProgress = if (forceStatic) pressProvider else null)
                .padding(16.dp),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            UIKitText(
                if (forceStatic) "Static Glass Stress Card" else "Live Sheet Glass Card",
                font = UIKitFonts.headline,
                color = label,
            )
            UIKitText(
                "Single shared pyramid, fused 1.0x specular + hairline rim, 0-FBO subtle nested button.",
                font = UIKitFonts.footnote,
                color = sub,
            )
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    Modifier
                        .weight(1f)
                        .height(40.dp)
                        .glass(ContinuousCapsule, style = GlassStyle.Subtle, pressProgress = pressProvider),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitText("Subtle", font = UIKitFonts.subheadline, color = label)
                }
                Box(
                    Modifier
                        .weight(1f)
                        .height(40.dp)
                        .glass(ContinuousCapsule, style = GlassStyle.Prominent, pressProgress = pressProvider),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitText("Primary", font = UIKitFonts.subheadline, color = UIKit.colors.primaryControlForeground)
                }
            }
        }

        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                Modifier
                    .weight(1f)
                    .height(52.dp)
                    .glass(cardShape),
                contentAlignment = Alignment.Center,
            ) {
                UIKitText("Continuous 24dp", font = UIKitFonts.subheadline, color = label)
            }
            Box(
                Modifier
                    .weight(1f)
                    .height(52.dp)
                    .glass(ContinuousCapsule, pressProgress = pressProvider),
                contentAlignment = Alignment.Center,
            ) {
                UIKitText("Capsule Press", font = UIKitFonts.subheadline, color = label)
            }
        }
    }
}

@Composable
private fun BenchCalibrationPlate(dark: Boolean, pressProvider: () -> Float) {
    val label = UIKit.colors.label
    val cardShape = continuousRect(24.dp)

    Column(
        Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp, vertical = 48.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(Modifier.size(44.dp).glass(CircleShape, pressProgress = pressProvider))
            Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule, pressProgress = pressProvider))
        }

        Spacer(Modifier.height(68.dp))

        Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule))
        Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule, pressProgress = { 1f }))

        Spacer(Modifier.height(26.dp))

        Box(Modifier.size(312.dp, 120.dp).glass(cardShape, style = GlassStyle.Sheet, pressProgress = pressProvider))
        Box(Modifier.size(288.dp, 48.dp).glass(ContinuousCapsule))

        Row(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(20.dp))
                .background(if (dark) Color(0xFF141416) else Color(0xFFF5F5F7))
                .padding(14.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                Modifier.weight(1f).height(46.dp).glass(ContinuousCapsule, style = GlassStyle.Subtle),
                contentAlignment = Alignment.Center,
            ) { UIKitText("Subtle Idle", font = UIKitFonts.subheadline, color = label) }
            Box(
                Modifier.weight(1f).height(46.dp).glass(ContinuousCapsule, style = GlassStyle.Subtle, pressProgress = { 1f }),
                contentAlignment = Alignment.Center,
            ) { UIKitText("Subtle Press", font = UIKitFonts.subheadline, color = label) }
            Box(
                Modifier.weight(1f).height(46.dp).glass(ContinuousCapsule, style = GlassStyle.Prominent, pressProgress = pressProvider),
                contentAlignment = Alignment.Center,
            ) { UIKitText("Prominent", font = UIKitFonts.subheadline, color = UIKit.colors.primaryControlForeground) }
        }
    }
}
