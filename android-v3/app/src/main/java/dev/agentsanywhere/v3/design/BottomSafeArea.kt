package dev.agentsanywhere.v3.design

import android.os.Build
import android.view.RoundedCorner
import android.view.View
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.mandatorySystemGestures
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset

/**
 * Unified bottom safe-area policy across Android OEM navigation bar modes (visible gesture bar,
 * hidden full-screen gesture indicator reporting `navigationBars = 0dp`, 3-button bar, curved
 * flagship bottom bezels, tablets, and soft-keyboard IME transitions).
 *
 * Ergonomic invariants aligned with iOS (`safeAreaInsets.bottom = 34pt` + `10pt` composer gap = `44pt`):
 * - Combines `navigationBars`, `mandatorySystemGestures`, `displayCutout`, and API 31+ bottom
 *   display `RoundedCorner` radii instead of relying solely on `navigationBars`.
 * - Enforces an ergonomic safe floor on portrait phones (`26dp`, or `65%` of bottom display corner
 *   radius up to `32dp`) so hiding the gesture pill on HyperOS / MIUI / ColorOS / OriginOS / OneUI
 *   never slams the Composer or Sidebar controls into the bottom glass bezel / home-swipe zone.
 * - Uses `max(restingSafe + restingGap, imeBottom + imeGap)` so:
 *   1. Resting Composer & Sidebar sit cleanly at `38–44dp` on gesture phones and `60dp` (`12dp` above)
 *      on 3-button nav phones (zero redundant double-padding);
 *   2. When the soft keyboard opens, the Composer hugs smoothly `10dp` directly above the keyboard
 *      with zero phantom safe-area gap and C0-continuous monotonic motion during IME glide.
 */
object BottomSafeAreaPolicy {
    const val COMPACT_PORTRAIT_FLOOR_DP: Float = 26f
    const val EXPANDED_OR_LANDSCAPE_FLOOR_DP: Float = 16f
    const val CORNER_RADIUS_FACTOR: Float = 0.65f
    const val MAX_CORNER_FLOOR_DP: Float = 32f
    const val DEFAULT_RESTING_GAP_DP: Float = 12f
    const val DEFAULT_IME_GAP_DP: Float = 10f

    fun isCompactPortraitPhone(screenWidthDp: Int, screenHeightDp: Int): Boolean =
        screenWidthDp < 600 && screenHeightDp >= 520

    fun restingSafeBottomDp(
        navBottomDp: Float,
        mandatoryGestureBottomDp: Float = 0f,
        cutoutBottomDp: Float = 0f,
        bottomCornerRadiusDp: Float = 0f,
        isCompactPortraitPhone: Boolean,
    ): Float {
        val systemBottom = maxOf(
            navBottomDp.coerceAtLeast(0f),
            mandatoryGestureBottomDp.coerceAtLeast(0f),
            cutoutBottomDp.coerceAtLeast(0f),
        )
        val cornerFloor = if (isCompactPortraitPhone && bottomCornerRadiusDp > 0f) {
            (bottomCornerRadiusDp * CORNER_RADIUS_FACTOR).coerceIn(0f, MAX_CORNER_FLOOR_DP)
        } else {
            0f
        }
        val minFloor = if (isCompactPortraitPhone) {
            maxOf(COMPACT_PORTRAIT_FLOOR_DP, cornerFloor)
        } else {
            EXPANDED_OR_LANDSCAPE_FLOOR_DP
        }
        return maxOf(systemBottom, minFloor)
    }

    fun imeAwareBottomPaddingDp(
        navBottomDp: Float,
        mandatoryGestureBottomDp: Float = 0f,
        cutoutBottomDp: Float = 0f,
        bottomCornerRadiusDp: Float = 0f,
        imeBottomDp: Float = 0f,
        isCompactPortraitPhone: Boolean,
        restingGapDp: Float = DEFAULT_RESTING_GAP_DP,
        imeGapDp: Float = DEFAULT_IME_GAP_DP,
    ): Float {
        val restingSafe = restingSafeBottomDp(
            navBottomDp = navBottomDp,
            mandatoryGestureBottomDp = mandatoryGestureBottomDp,
            cutoutBottomDp = cutoutBottomDp,
            bottomCornerRadiusDp = bottomCornerRadiusDp,
            isCompactPortraitPhone = isCompactPortraitPhone,
        )
        val restingTotal = restingSafe + restingGapDp.coerceAtLeast(0f)
        val safeIme = imeBottomDp.coerceAtLeast(0f)
        return if (safeIme > 0f) {
            maxOf(restingTotal, safeIme + imeGapDp.coerceAtLeast(0f))
        } else {
            restingTotal
        }
    }
}

private fun readBottomRoundedCornerRadiusDp(view: View, density: Density): Float {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return 0f
    val rootInsets = view.rootWindowInsets ?: return 0f
    val bottomLeft = rootInsets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_LEFT)?.radius ?: 0
    val bottomRight = rootInsets.getRoundedCorner(RoundedCorner.POSITION_BOTTOM_RIGHT)?.radius ?: 0
    val maxPx = maxOf(bottomLeft, bottomRight)
    return if (maxPx > 0) with(density) { maxPx.toDp().value } else 0f
}

/**
 * Resting bottom safe-area inset (excludes IME so callers such as Sidebar `BottomEdge` and WebView
 * non-chat pages never recompose during soft-keyboard animations).
 */
@Composable
fun rememberRestingBottomSafeInset(): Dp {
    val density = LocalDensity.current
    val config = LocalConfiguration.current
    val view = LocalView.current
    val navBottomDp = with(density) { WindowInsets.navigationBars.getBottom(density).toDp().value }
    val gestureBottomDp = with(density) { WindowInsets.mandatorySystemGestures.getBottom(density).toDp().value }
    val cutoutBottomDp = with(density) { WindowInsets.displayCutout.getBottom(density).toDp().value }
    val cornerRadiusDp = readBottomRoundedCornerRadiusDp(view, density)
    return BottomSafeAreaPolicy.restingSafeBottomDp(
        navBottomDp = navBottomDp,
        mandatoryGestureBottomDp = gestureBottomDp,
        cutoutBottomDp = cutoutBottomDp,
        bottomCornerRadiusDp = cornerRadiusDp,
        isCompactPortraitPhone = BottomSafeAreaPolicy.isCompactPortraitPhone(
            screenWidthDp = config.screenWidthDp,
            screenHeightDp = config.screenHeightDp,
        ),
    ).dp
}

/**
 * Layout-phase IME + bottom safe-area padding modifier.
 *
 * Reads live `WindowInsets` (`navigationBars`, `mandatorySystemGestures`, `displayCutout`, `ime`)
 * strictly inside the `layout` phase so 120Hz soft-keyboard glide triggers zero full-screen
 * recompositions while keeping outer `.onGloballyPositioned` measurements completely accurate.
 */
@Composable
fun Modifier.imeAwareBottomPadding(
    restingGap: Dp = BottomSafeAreaPolicy.DEFAULT_RESTING_GAP_DP.dp,
    imeGap: Dp = BottomSafeAreaPolicy.DEFAULT_IME_GAP_DP.dp,
): Modifier {
    val navInsets = WindowInsets.navigationBars
    val gestureInsets = WindowInsets.mandatorySystemGestures
    val cutoutInsets = WindowInsets.displayCutout
    val imeInsets = WindowInsets.ime
    val config = LocalConfiguration.current
    val view = LocalView.current
    val isCompactPortraitPhone = BottomSafeAreaPolicy.isCompactPortraitPhone(
        screenWidthDp = config.screenWidthDp,
        screenHeightDp = config.screenHeightDp,
    )
    return this.layout { measurable, constraints ->
        val density = this
        val bottomPadPx = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
            navBottomDp = navInsets.getBottom(density).toDp().value,
            mandatoryGestureBottomDp = gestureInsets.getBottom(density).toDp().value,
            cutoutBottomDp = cutoutInsets.getBottom(density).toDp().value,
            bottomCornerRadiusDp = readBottomRoundedCornerRadiusDp(view, density),
            imeBottomDp = imeInsets.getBottom(density).toDp().value,
            isCompactPortraitPhone = isCompactPortraitPhone,
            restingGapDp = restingGap.value,
            imeGapDp = imeGap.value,
        ).dp.roundToPx().coerceAtLeast(0)

        val childConstraints = constraints.offset(vertical = -bottomPadPx)
        val placeable = measurable.measure(childConstraints)
        val width = constraints.constrainWidth(placeable.width)
        val height = constraints.constrainHeight(placeable.height + bottomPadPx)
        layout(width, height) {
            placeable.placeRelative(0, 0)
        }
    }
}
