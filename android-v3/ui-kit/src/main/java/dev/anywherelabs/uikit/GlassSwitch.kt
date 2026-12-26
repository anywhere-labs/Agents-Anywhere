package dev.anywherelabs.uikit

import android.graphics.RenderEffect as PlatformRenderEffect
import android.graphics.RuntimeShader
import android.os.Build
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.addOutline
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.toggleableState
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt

private val TrackWidth = UIKitMetrics.switchTrackWidth
private val TrackHeight = UIKitMetrics.switchTrackHeight
private val ThumbWidth = UIKitMetrics.switchThumbWidth
private val ThumbHeight = UIKitMetrics.switchThumbHeight
private val ThumbInset = UIKitMetrics.switchThumbInset
/** While held, the thumb grows uniformly to this scale and turns into a clear refractive glass lens over the track. */
private const val HeldScale = UIKitMetrics.switchHeldScale
private val ThumbSpring = UIKitMotion.switchThumb

/** Exact iOS `UISwitch` monochrome OFF track fills (aligned with `ios-v3/AppDelegate.swift` & `web-v3/ui/switch.tsx`). */
private val SwitchOffTrackDark = Color(0xFF39393D)
private val SwitchOffTrackLight = Color(0xFFD6D6DB)

/**
 * 1:1 Android counterpart to `ios-v3`'s monochrome Liquid Glass `UISwitch` (zero `kyant:backdrop` dependency):
 * - At rest (`held <= 0.02f`): **0 offscreen FBOs** — crisp monochrome capsule + analytical drop shadow.
 * - While held/dragged (API 33+, `GlassMode.Blur`): native Compose `GraphicsLayer` captures the 63×28dp
 *   track and refracts it through `SWITCH_LENS_AGSL` with subtle chromatic dispersion and specular edge.
 */
@Composable
fun GlassSwitch(checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    val dark = LocalDark.current
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    val position = remember { Animatable(if (checked) 1f else 0f) }
    val held = remember { Animatable(0f) }
    var dragging by remember { mutableStateOf(false) }
    val currentChecked by rememberUpdatedState(checked)
    val currentOnChange by rememberUpdatedState(onChange)
    LaunchedEffect(checked) { if (!dragging) position.animateTo(if (checked) 1f else 0f, ThumbSpring) }

    val offTrack = if (dark) SwitchOffTrackDark else SwitchOffTrackLight
    val onTrack = if (dark) Color.White else Color.Black
    val thumbFill = if (dark) Color.Black else Color.White
    val lensed = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && LocalGlassMode.current == GlassMode.Blur

    val trackLayer = if (lensed) rememberGraphicsLayer() else null
    val thumbLensLayer = if (lensed) rememberGraphicsLayer() else null
    val lensShader: RuntimeShader? = remember(lensed) {
        if (lensed && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            IOSLiquidGlass.newSwitchLensShader()
        } else {
            null
        }
    }

    Box(
        Modifier
            .size(TrackWidth, TrackHeight)
            .graphicsLayer { alpha = if (enabled) 1f else 0.5f }
            .semantics {
                role = Role.Switch
                toggleableState = ToggleableState(checked)
                if (enabled) onClick { onChange(!checked); true } else disabled()
            }
            .pointerInput(enabled) {
                if (!enabled) return@pointerInput
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val start = position.value
                    val travel = (TrackWidth - ThumbWidth - ThumbInset * 2).toPx()
                    val slop = viewConfiguration.touchSlop
                    scope.launch { held.animateTo(1f, UIKitMotion.liquidPress) }
                    var total = Offset.Zero
                    var moved = false
                    var yielded = false
                    var lastDragSide = start > 0.5f
                    while (true) {
                        val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                        if (!change.pressed) break
                        total += change.positionChange()
                        if (!moved) {
                            if (abs(total.y) > slop && abs(total.y) > abs(total.x)) { yielded = true; break }
                            if (abs(total.x) > slop) { moved = true; dragging = true }
                        }
                        if (moved) {
                            change.consume()
                            val next = (start + total.x / travel).coerceIn(0f, 1f)
                            val side = next > 0.5f
                            if (side != lastDragSide) {
                                lastDragSide = side
                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                            }
                            scope.launch { position.snapTo(next) }
                        }
                    }
                    scope.launch { held.animateTo(0f, UIKitMotion.liquidPress) }
                    dragging = false
                    if (yielded) return@awaitEachGesture
                    val target = if (moved) position.value > 0.5f else !currentChecked
                    scope.launch { position.animateTo(if (target) 1f else 0f, ThumbSpring) }
                    if (target != currentChecked) {
                        if (!moved) haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                        currentOnChange(target)
                    }
                }
            },
    ) {
        // Track: monochrome capsule smoothly interpolating OFF -> ON; captured into `trackLayer` ONLY while held.
        Box(
            Modifier
                .size(TrackWidth, TrackHeight)
                .drawWithContent {
                    val trackColor = lerp(offTrack, onTrack, position.value)
                    val corner = CornerRadius(size.height / 2f)
                    if (lensed && trackLayer != null && held.value > 0.02f) {
                        val tw = ceil(size.width.toDouble()).toInt().coerceAtLeast(1)
                        val th = ceil(size.height.toDouble()).toInt().coerceAtLeast(1)
                        trackLayer.record(IntSize(tw, th)) {
                            drawRoundRect(trackColor, cornerRadius = corner)
                        }
                        drawLayer(trackLayer)
                    } else {
                        drawRoundRect(trackColor, cornerRadius = corner)
                    }
                },
        )

        // Thumb: centered over track, grows smoothly around its center while held.
        val thumbShape = ContinuousCapsule
        val thumbShadowColor = Color.Black.copy(alpha = if (dark) 0.28f else 0.16f)
        Box(
            Modifier
                .layout { measurable, _ ->
                    val scale = 1f + (HeldScale - 1f) * held.value
                    val w = (ThumbWidth.toPx() * scale).roundToInt()
                    val h = (ThumbHeight.toPx() * scale).roundToInt()
                    val placeable = measurable.measure(Constraints.fixed(w, h))
                    val travel = (TrackWidth - ThumbWidth - ThumbInset * 2).toPx()
                    val cx = ThumbInset.toPx() + ThumbWidth.toPx() / 2f + travel * position.value
                    val cy = TrackHeight.toPx() / 2f
                    layout(TrackWidth.roundToPx(), TrackHeight.roundToPx()) {
                        placeable.place((cx - w / 2f).roundToInt(), (cy - h / 2f).roundToInt())
                    }
                }
                .iosDropShadow(
                    shape = thumbShape,
                    radius = 5.dp,
                    offsetY = 2.dp,
                    color = thumbShadowColor,
                    punchOutInterior = false,
                )
                .drawBehind {
                    val h = held.value
                    val corner = CornerRadius(size.height / 2f)
                    if (lensed &&
                        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                        h > 0.02f &&
                        trackLayer != null &&
                        thumbLensLayer != null &&
                        lensShader != null
                    ) {
                        val wPx = ceil(size.width.toDouble()).toInt().coerceAtLeast(1)
                        val hPx = ceil(size.height.toDouble()).toInt().coerceAtLeast(1)
                        val travel = (TrackWidth - ThumbWidth - ThumbInset * 2).toPx()
                        val cx = ThumbInset.toPx() + ThumbWidth.toPx() / 2f + travel * position.value
                        val cy = TrackHeight.toPx() / 2f
                        val thumbLeft = cx - size.width / 2f
                        val thumbTop = cy - size.height / 2f

                        lensShader.setFloatUniform("size", size.width, size.height)
                        lensShader.setFloatUniform("params", h, density, if (dark) 1f else 0f)
                        lensShader.setFloatUniform("fillColor", thumbFill.red, thumbFill.green, thumbFill.blue, 1f)
                        thumbLensLayer.renderEffect = PlatformRenderEffect
                            .createRuntimeShaderEffect(lensShader, "content")
                            .asComposeRenderEffect()
                        thumbLensLayer.record(IntSize(wPx, hPx)) {
                            translate(-thumbLeft, -thumbTop) {
                                drawLayer(trackLayer)
                            }
                        }
                        val outlinePath = Path().apply {
                            addOutline(thumbShape.createOutline(size, layoutDirection, this@drawBehind))
                        }
                        clipPath(outlinePath) {
                            drawLayer(thumbLensLayer)
                        }
                    } else {
                        // Resting 0-FBO monochrome capsule + crisp subtle rim
                        drawRoundRect(
                            thumbFill.copy(alpha = 1f - 0.35f * h),
                            cornerRadius = corner,
                        )
                        val rimColor = if (!dark && h < 0.1f) {
                            Color.Black.copy(alpha = 0.05f)
                        } else if (dark && h < 0.1f) {
                            Color.White.copy(alpha = 0.08f * (1f - position.value))
                        } else {
                            Color.Transparent
                        }
                        if (rimColor.alpha > 0.001f) {
                            drawRoundRect(
                                color = rimColor,
                                cornerRadius = corner,
                                style = Stroke(width = 0.5.dp.toPx()),
                            )
                        }
                    }
                },
        )
    }
}
