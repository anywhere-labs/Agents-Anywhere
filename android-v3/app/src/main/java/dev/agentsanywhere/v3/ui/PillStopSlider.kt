package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.iosDropShadow
import kotlin.math.roundToInt

/**
 * Shared tactile concentric pill-in-pill discrete stop slider (1:1 geometry with Web v3
 * `EffortSlider` / `TurnRangeSlider` and iOS `PillStopSlider`).
 */
@Composable
fun PillStopSlider(
    stopCount: Int,
    selectedIndex: Int,
    disabled: Boolean = false,
    leadingLabel: String? = null,
    trailingLabel: String? = null,
    onScrubIndex: ((Int) -> Unit)? = null,
    onCommitIndex: (Int) -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current

    val trackHeight = 26.dp
    val thumbHeight = 22.dp
    val thumbWidth = 30.dp
    val inset = (trackHeight - thumbHeight) / 2
    val edge = thumbWidth / 2 + inset

    val lastIndex = (stopCount - 1).coerceAtLeast(0)
    val committedIndex = selectedIndex.coerceIn(0, lastIndex)
    var dragIndex by remember(stopCount, selectedIndex) { mutableStateOf<Int?>(null) }
    val activeIndex = (dragIndex ?: committedIndex).coerceIn(0, lastIndex)
    val interactive = !disabled && stopCount >= 2

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        BoxWithConstraints(
            Modifier
                .fillMaxWidth()
                .height(trackHeight)
                .alpha(if (interactive) 1f else 0.45f),
        ) {
            val totalWidthPx = with(density) { maxWidth.toPx() }.coerceAtLeast(1f)
            val edgePx = with(density) { edge.toPx() }
            val usablePx = (totalWidthPx - edgePx * 2f).coerceAtLeast(1f)
            val ratio = if (lastIndex == 0) 1f else activeIndex.toFloat() / lastIndex.toFloat()
            val fillWidthDp = with(density) { (edgePx * 2f + ratio * usablePx).toDp() }
            val thumbLeftPx = (edgePx + ratio * usablePx - with(density) { (thumbWidth / 2).toPx() }).roundToInt()

            fun nearestIndex(xPx: Float): Int {
                if (lastIndex == 0) return 0
                val norm = ((xPx - edgePx) / usablePx).coerceIn(0f, 1f)
                return (norm * lastIndex).roundToInt().coerceIn(0, lastIndex)
            }

            Box(
                Modifier
                    .fillMaxWidth()
                    .height(trackHeight)
                    .pointerInput(stopCount, interactive, committedIndex) {
                        if (!interactive) return@pointerInput
                        detectTapGestures { pos ->
                            val idx = nearestIndex(pos.x)
                            if (idx != committedIndex) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                            onScrubIndex?.invoke(idx)
                            onCommitIndex(idx)
                        }
                    }
                    .pointerInput(stopCount, interactive, committedIndex) {
                        if (!interactive) return@pointerInput
                        detectHorizontalDragGestures(
                            onDragEnd = {
                                val finalIdx = dragIndex ?: committedIndex
                                dragIndex = null
                                if (finalIdx != committedIndex) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                }
                                onCommitIndex(finalIdx)
                            },
                            onDragCancel = { dragIndex = null },
                        ) { change, _ ->
                            change.consume()
                            val next = nearestIndex(change.position.x)
                            val prev = dragIndex ?: committedIndex
                            if (next != prev) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onScrubIndex?.invoke(next)
                            }
                            dragIndex = next
                        }
                    },
            ) {
                // Full track
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(trackHeight)
                        .clip(ContinuousCapsule)
                        .background(c.groupedFill),
                )
                // Active filled track from left edge to thumb
                Box(
                    Modifier
                        .width(fillWidthDp)
                        .height(trackHeight)
                        .clip(ContinuousCapsule)
                        .background(c.label),
                )
                // 1:1 stepped stop dots
                if (stopCount >= 2) {
                    for (idx in 0 until stopCount) {
                        val stopRatio = idx.toFloat() / lastIndex.toFloat()
                        val stopLeftPx = (edgePx + stopRatio * usablePx - with(density) { 2.dp.toPx() }).roundToInt()
                        Box(
                            Modifier
                                .align(Alignment.CenterStart)
                                .offset { IntOffset(stopLeftPx, 0) }
                                .size(4.dp)
                                .clip(CircleShape)
                                .background(
                                    if (idx <= activeIndex) c.background.copy(alpha = 0.45f)
                                    else c.label.copy(alpha = 0.25f),
                                ),
                        )
                    }
                }
                // Concentric G2 capsule right thumb
                Box(
                    Modifier
                        .align(Alignment.CenterStart)
                        .offset { IntOffset(thumbLeftPx, 0) }
                        .iosDropShadow(
                            shape = ContinuousCapsule,
                            radius = 4.dp,
                            offsetY = 1.dp,
                            color = Color.Black.copy(alpha = if (dark) 0.36f else 0.16f),
                            punchOutInterior = false,
                        )
                        .size(width = thumbWidth, height = thumbHeight)
                        .clip(ContinuousCapsule)
                        .background(if (dark) c.primaryControlForeground else Color.White),
                )
            }
        }

        if (stopCount >= 2 && (leadingLabel != null || trailingLabel != null)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                UIKitText(leadingLabel.orEmpty(), font = UIKitFonts.caption2, color = c.secondaryLabel, tabularNums = true)
                UIKitText(trailingLabel.orEmpty(), font = UIKitFonts.caption2, color = c.secondaryLabel, tabularNums = true)
            }
        }
    }
}
