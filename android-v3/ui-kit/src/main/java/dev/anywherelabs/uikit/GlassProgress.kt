package dev.anywherelabs.uikit

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt

/**
 * Standardized G2 continuous-capsule progress bar (determinate when [progress] is non-null,
 * smooth sliding indeterminate bar when `progress == null`).
 */
@Composable
fun GlassProgressBar(
    progress: Float?,
    modifier: Modifier = Modifier,
    height: Dp = 6.dp,
    trackColor: Color = UIKit.colors.groupedFill,
    indicatorColor: Color = UIKit.colors.label,
) {
    if (progress != null) {
        Box(
            modifier
                .fillMaxWidth()
                .height(height)
                .clip(ContinuousCapsule)
                .background(trackColor),
        ) {
            Box(
                Modifier
                    .fillMaxHeight()
                    .fillMaxWidth(progress.coerceIn(0f, 1f))
                    .clip(ContinuousCapsule)
                    .background(indicatorColor),
            )
        }
    } else {
        val density = LocalDensity.current
        val running = LocalSurfaceState.current.isActive
        val sweepState = if (running) {
            val transition = rememberInfiniteTransition(label = "uikitIndeterminateBar")
            transition.animateFloat(
                initialValue = -0.35f,
                targetValue = 1.0f,
                animationSpec = infiniteRepeatable(tween(1150, easing = LinearEasing), RepeatMode.Restart),
                label = "sweep",
            )
        } else {
            null
        }
        BoxWithConstraints(
            modifier
                .fillMaxWidth()
                .height(height)
                .clip(ContinuousCapsule)
                .background(trackColor),
        ) {
            val totalPx = with(density) { maxWidth.toPx() }
            Box(
                Modifier
                    .offset { IntOffset(((sweepState?.value ?: 0.25f) * totalPx).roundToInt(), 0) }
                    .fillMaxHeight()
                    .fillMaxWidth(0.35f)
                    .clip(ContinuousCapsule)
                    .background(indicatorColor),
            )
        }
    }
}

/**
 * Standardized G2 continuous-capsule metadata / status badge pill.
 */
@Composable
fun GlassBadgePill(
    text: String,
    modifier: Modifier = Modifier,
    textColor: Color = UIKit.colors.secondaryLabel,
    backgroundColor: Color = UIKit.colors.groupedFill,
    tabularNums: Boolean = false,
) {
    Box(
        modifier
            .clip(ContinuousCapsule)
            .background(backgroundColor)
            .padding(horizontal = 10.dp, vertical = 4.dp),
    ) {
        UIKitText(
            text = text,
            font = UIKitFonts.caption,
            weight = 500,
            color = textColor,
            tabularNums = tabularNums,
            maxLines = 1,
        )
    }
}
