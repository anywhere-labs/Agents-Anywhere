package dev.anywherelabs.uikit

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * iOS 26 continuous slider with optional center detent tick & haptic snap.
 * Uses G2 [ContinuousCapsule] track + [iosDropShadow] thumb (zero Material shadow or `RoundedCornerShape`).
 */
@Composable
fun GlassSlider(
    value: Float,
    onValueChange: (Float) -> Unit,
    modifier: Modifier = Modifier,
    defaultTick: Float? = null,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current
    val currentOnChange by rememberUpdatedState(onValueChange)
    val clamped = value.coerceIn(0f, 1f)
    val density = LocalDensity.current
    val thumbSize = 24.dp
    val thumbPx = with(density) { thumbSize.toPx() }
    var snappedToTick by remember { mutableStateOf(false) }

    BoxWithConstraints(
        modifier = modifier.fillMaxWidth().height(32.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        val totalPx = with(density) { maxWidth.toPx() }.coerceAtLeast(thumbPx + 1f)
        val travelPx = (totalPx - thumbPx).coerceAtLeast(1f)

        fun updateFromX(x: Float) {
            val raw = ((x - thumbPx / 2f) / travelPx).coerceIn(0f, 1f)
            val tick = defaultTick
            val finalVal = if (tick != null && abs(raw - tick) < 0.028f) {
                if (!snappedToTick) {
                    snappedToTick = true
                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                }
                tick
            } else {
                snappedToTick = false
                raw
            }
            currentOnChange(finalVal)
        }

        Box(
            Modifier
                .fillMaxWidth()
                .height(32.dp)
                .pointerInput(travelPx) { detectTapGestures { updateFromX(it.x) } }
                .pointerInput(travelPx) {
                    detectHorizontalDragGestures { change, _ ->
                        change.consume()
                        updateFromX(change.position.x)
                    }
                },
            contentAlignment = Alignment.CenterStart,
        ) {
            val sliderTrack = if (dark) Color.White.copy(alpha = 0.16f) else Color.Black.copy(alpha = 0.12f)
            Box(Modifier.fillMaxWidth().height(4.dp).clip(ContinuousCapsule).background(sliderTrack))
            Box(
                Modifier
                    .fillMaxWidth(fraction = ((clamped * travelPx + thumbPx / 2f) / totalPx).coerceIn(0f, 1f))
                    .height(4.dp)
                    .clip(ContinuousCapsule)
                    .background(c.label),
            )
            if (defaultTick != null) {
                val tickX = (defaultTick.coerceIn(0f, 1f) * travelPx + thumbPx / 2f - with(density) { 1.dp.toPx() }).roundToInt()
                Box(
                    Modifier
                        .offset { IntOffset(tickX, 0) }
                        .width(2.dp)
                        .height(10.dp)
                        .clip(ContinuousCapsule)
                        .background(c.tertiaryLabel.copy(alpha = 0.65f)),
                )
            }
            val thumbOffsetX = (clamped * travelPx).roundToInt()
            val thumbStroke = if (dark) Color.White.copy(alpha = 0.25f) else Color.Black.copy(alpha = 0.12f)
            Box(
                Modifier
                    .offset { IntOffset(thumbOffsetX, 0) }
                    .size(thumbSize)
                    .iosDropShadow(
                        shape = CircleShape,
                        radius = 4.dp,
                        offsetY = 1.5.dp,
                        color = Color.Black.copy(alpha = if (dark) 0.42f else 0.18f),
                        punchOutInterior = false,
                    )
                    .clip(CircleShape)
                    .background(Color.White)
                    .border(0.5.dp, thumbStroke, CircleShape),
            )
        }
    }
}
