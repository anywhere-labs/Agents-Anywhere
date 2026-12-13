package dev.agentsanywhere.v3.design

import android.os.Build
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.lerp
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
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import com.kyant.backdrop.drawBackdrop
import com.kyant.backdrop.effects.lens
import com.kyant.backdrop.effects.blur
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToInt

private val TrackWidth = AAMetrics.switchTrackWidth
private val TrackHeight = AAMetrics.switchTrackHeight
private val ThumbWidth = AAMetrics.switchThumbWidth
private val ThumbHeight = AAMetrics.switchThumbHeight
private val ThumbInset = AAMetrics.switchThumbInset
/** While held, the thumb grows uniformly to this scale and turns into a clear glass lens over the track. */
private const val HeldScale = AAMetrics.switchHeldScale
private val ThumbSpring = AAMotion.switchThumb

/** Exact iOS `UISwitch` monochrome OFF track fills (aligned with `ios-v3/AppDelegate.swift` & `web-v3/ui/switch.tsx`). */
private val SwitchOffTrackDark = Color(0xFF39393D)
private val SwitchOffTrackLight = Color(0xFFD6D6DB)

/**
 * 1:1 Android counterpart to `ios-v3`'s monochrome Liquid Glass `UISwitch` (`AppDelegate.swift:15-16`):
 * - Dark mode: `#39393D` OFF track -> `#FFFFFF` ON track, pure `#000000` capsule thumb.
 * - Light mode: `#D6D6DB` OFF track -> `#000000` ON track, pure `#FFFFFF` capsule thumb.
 * - 63×28 capsule track with 37×24 capsule thumb; holding or dragging swells the thumb into a clear
 *   Liquid Glass refraction lens over the track on Android 13+, with crisp iOS haptic ticks.
 */
@Composable
fun AASwitch(checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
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
    val lensed = Build.VERSION.SDK_INT >= 33 && LocalGlassMode.current == GlassMode.Blur
    val trackBackdrop = rememberLayerBackdrop()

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
                    scope.launch { held.animateTo(1f, AAMotion.liquidPress) }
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
                    scope.launch { held.animateTo(0f, AAMotion.liquidPress) }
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
        // Track: monochrome colour smoothly tracks the thumb; recorded so the held thumb can refract it.
        Box(
            Modifier
                .size(TrackWidth, TrackHeight)
                .then(if (lensed) Modifier.layerBackdrop(trackBackdrop) else Modifier)
                .drawBehind {
                    drawRoundRect(lerp(offTrack, onTrack, position.value), cornerRadius = CornerRadius(size.height / 2))
                },
        )
        // Thumb: placed by its centre so it grows evenly around it (and past the track) while held.
        val thumbShape = RoundedCornerShape(50)
        val thumb = Modifier.layout { measurable, _ ->
            val scale = 1f + (HeldScale - 1f) * held.value
            val w = (ThumbWidth.toPx() * scale).roundToInt()
            val h = (ThumbHeight.toPx() * scale).roundToInt()
            val placeable = measurable.measure(Constraints.fixed(w, h))
            val travel = (TrackWidth - ThumbWidth - ThumbInset * 2).toPx()
            val cx = ThumbInset.toPx() + ThumbWidth.toPx() / 2 + travel * position.value
            val cy = TrackHeight.toPx() / 2
            layout(TrackWidth.roundToPx(), TrackHeight.roundToPx()) {
                placeable.place((cx - w / 2f).roundToInt(), (cy - h / 2f).roundToInt())
            }
        }
        val thumbHighlight = com.kyant.backdrop.highlight.Highlight(
            width = 1.dp,
            blurRadius = 1.dp,
            alpha = if (dark) (0.20f + 0.30f * held.value) else 0.6f,
            style = com.kyant.backdrop.highlight.HighlightStyle.Default(angle = 90f, falloff = 2f),
        )
        val fallbackRim = if (!dark && held.value < 0.1f) {
            Modifier.border(0.5.dp, Color.Black.copy(alpha = 0.05f), thumbShape)
        } else if (dark && held.value < 0.1f) {
            Modifier.border(0.5.dp, Color.White.copy(alpha = 0.08f * (1f - position.value)), thumbShape)
        } else {
            Modifier
        }
        if (lensed) {
            Box(
                thumb.drawBackdrop(
                    backdrop = trackBackdrop,
                    shape = { thumbShape },
                    effects = {
                        val p = held.value
                        blur(0.5f)
                        if (p > 0.02f) lens(10.dp.toPx() * p, 16.dp.toPx() * p, chromaticAberration = true)
                    },
                    highlight = { thumbHighlight },
                    shadow = {
                        com.kyant.backdrop.shadow.Shadow(
                            radius = 5.dp,
                            offset = DpOffset(0.dp, 2.dp),
                            color = Color.Black.copy(alpha = if (dark) 0.28f else 0.16f),
                        )
                    },
                    // Monochrome capsule at rest (`#000` dark / `#FFF` light); clear refractive glass lens while held.
                    onDrawSurface = { drawRect(thumbFill.copy(alpha = 1f - 0.88f * held.value)) },
                ),
            )
        } else {
            Box(
                thumb
                    .shadow(
                        elevation = 3.dp,
                        shape = thumbShape,
                        ambientColor = Color.Black.copy(alpha = if (dark) 0.28f else 0.16f),
                        spotColor = Color.Black.copy(alpha = if (dark) 0.32f else 0.20f),
                    )
                    .then(fallbackRim)
                    .drawBehind {
                        drawRoundRect(
                            thumbFill.copy(alpha = 1f - 0.35f * held.value),
                            cornerRadius = CornerRadius(size.height / 2),
                        )
                    },
            )
        }
    }
}
