package dev.agentsanywhere.v3.design

import android.annotation.SuppressLint
import android.content.res.Resources
import android.os.Build
import android.view.RoundedCorner
import android.view.View
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.mandatorySystemGestures
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.statusBars
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Shape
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

    /**
     * Resolves system-matched sheet corner radii (in dp) from physical display `RoundedCorner` radii,
     * aligned 1:1 with the compact slide-over drawer card (`rememberDisplayCornerRadii`):
     * - Phone bottom sheets: follow the physical screen's top corners (falling back to bottom corners
     *   if an OEM leaves top corners 0) clamped to `16..60dp`, defaulting to `fallbackPhoneDp`
     *   (`AAMetrics.sidebarCardCornerRadius = 44dp`, identical to the slide-over drawer) on square displays.
     * - Tablet floating cards: follow the physical display corner radius clamped to `16..44dp`,
     *   defaulting to `fallbackTabletDp` (`28dp`) on square displays.
     */
    fun resolveSheetCornerRadiiDp(
        topLeftDp: Float,
        topRightDp: Float,
        bottomLeftDp: Float,
        bottomRightDp: Float,
        isTabletCard: Boolean,
        fallbackPhoneDp: Float = 44f,
        fallbackTabletDp: Float = 28f,
    ): Pair<Float, Float> {
        val rawStart = when {
            topLeftDp > 0f -> topLeftDp
            bottomLeftDp > 0f -> bottomLeftDp
            else -> 0f
        }
        val rawEnd = when {
            topRightDp > 0f -> topRightDp
            bottomRightDp > 0f -> bottomRightDp
            else -> 0f
        }
        return if (isTabletCard) {
            val uniform = maxOf(rawStart, rawEnd)
            val resolved = if (uniform > 0f) uniform.coerceIn(16f, 44f) else fallbackTabletDp
            resolved to resolved
        } else {
            val start = if (rawStart > 0f) rawStart.coerceIn(16f, 60f) else fallbackPhoneDp
            val end = if (rawEnd > 0f) rawEnd.coerceIn(16f, 60f) else fallbackPhoneDp
            start to end
        }
    }
}

/** Physical display corner radii queried from API 31+ `WindowInsets.getRoundedCorner` (with OEM system dimen fallback). */
data class DisplayCornerRadii(
    val topStart: Dp,
    val topEnd: Dp,
    val bottomEnd: Dp,
    val bottomStart: Dp,
) {
    /** Smooth G2 continuous squircle shape (`RoundedCornerStyle.Continuous`, matching Apple `.continuous` sheets & drawers). */
    fun toShape(): Shape = continuousRect(
        topStart = topStart,
        topEnd = topEnd,
        bottomEnd = bottomEnd,
        bottomStart = bottomStart,
    )

    /** Top-only G2 continuous squircle shape for bottom-anchored phone sheets. */
    fun toTopOnlyShape(): Shape = continuousRect(
        topStart = topStart,
        topEnd = topEnd,
        bottomEnd = 0.dp,
        bottomStart = 0.dp,
    )
}

@SuppressLint("DiscouragedApi")
private fun readSystemDimenCornerDp(resources: Resources, density: Density, vararg names: String): Float {
    for (name in names) {
        val id = resources.getIdentifier(name, "dimen", "android")
        if (id != 0) {
            val px = runCatching { resources.getDimensionPixelSize(id) }.getOrDefault(0)
            if (px > 0) return with(density) { px.toDp().value }
        }
    }
    return 0f
}

private data class RawDisplayCornersDp(
    val topLeft: Float,
    val topRight: Float,
    val bottomLeft: Float,
    val bottomRight: Float,
)

private fun readRawDisplayCornersDp(view: View, density: Density): RawDisplayCornersDp {
    var tl = 0f
    var tr = 0f
    var bl = 0f
    var br = 0f
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val insets = view.rootWindowInsets
        if (insets != null) {
            fun readPos(pos: Int): Float {
                val px = insets.getRoundedCorner(pos)?.radius ?: 0
                return if (px > 0) with(density) { px.toDp().value } else 0f
            }
            tl = readPos(RoundedCorner.POSITION_TOP_LEFT)
            tr = readPos(RoundedCorner.POSITION_TOP_RIGHT)
            bl = readPos(RoundedCorner.POSITION_BOTTOM_LEFT)
            br = readPos(RoundedCorner.POSITION_BOTTOM_RIGHT)
        }
    }
    if (tl <= 0f || tr <= 0f || bl <= 0f || br <= 0f) {
        val res = view.resources
        val sysTop = readSystemDimenCornerDp(res, density, "rounded_corner_radius_top", "rounded_corner_radius")
        val sysBottom = readSystemDimenCornerDp(res, density, "rounded_corner_radius_bottom", "rounded_corner_radius")
        if (tl <= 0f) tl = sysTop
        if (tr <= 0f) tr = sysTop
        if (bl <= 0f) bl = sysBottom
        if (br <= 0f) br = sysBottom
    }
    return RawDisplayCornersDp(tl, tr, bl, br)
}

/**
 * Queries the device's physical screen corner radii (API 31+ `WindowInsets.getRoundedCorner`, falling
 * back to Android framework `rounded_corner_radius_*` dimens on OEM ROMs) with safe clamping and
 * fallback so slide-over drawer cards and bottom/modal sheets match the system hardware display bezel.
 */
@Composable
fun rememberDisplayCornerRadii(
    fallback: Dp = AAMetrics.sidebarCardCornerRadius,
    minCorner: Dp = 16.dp,
    maxCorner: Dp = 60.dp,
): DisplayCornerRadii {
    val view = LocalView.current
    val density = LocalDensity.current
    val config = LocalConfiguration.current
    // Observe insets arrival so we re-read hardware RoundedCorner if rootWindowInsets was null on frame 0.
    val insetsEpoch = WindowInsets.statusBars.getTop(density) + WindowInsets.navigationBars.getBottom(density)
    val hasRootInsets = view.rootWindowInsets != null
    return remember(view, density, config, insetsEpoch, hasRootInsets, fallback, minCorner, maxCorner) {
        val raw = readRawDisplayCornersDp(view, density)
        fun clamp(dpVal: Float): Dp =
            if (dpVal > 0f) dpVal.dp.coerceIn(minCorner, maxCorner) else fallback
        DisplayCornerRadii(
            topStart = clamp(raw.topLeft),
            topEnd = clamp(raw.topRight),
            bottomEnd = clamp(raw.bottomRight),
            bottomStart = clamp(raw.bottomLeft),
        )
    }
}

/**
 * System-corner-aligned radii for [AASheet] (both phone bottom sheets and tablet floating cards),
 * sharing the exact same hardware display `RoundedCorner` (+ OEM dimen) source & fallback (`44dp`
 * on phone, `28dp` on tablet) as the slide-over [dev.agentsanywhere.v3.ui.SidebarDrawer] card,
 * rendered with smooth G2 continuous squircle corners ([continuousRect]).
 */
@Composable
fun rememberSystemSheetCornerRadii(isTabletCard: Boolean): DisplayCornerRadii {
    val view = LocalView.current
    val density = LocalDensity.current
    val config = LocalConfiguration.current
    val insetsEpoch = WindowInsets.statusBars.getTop(density) + WindowInsets.navigationBars.getBottom(density)
    val hasRootInsets = view.rootWindowInsets != null
    return remember(view, density, config, insetsEpoch, hasRootInsets, isTabletCard) {
        val raw = readRawDisplayCornersDp(view, density)
        val (startDp, endDp) = BottomSafeAreaPolicy.resolveSheetCornerRadiiDp(
            topLeftDp = raw.topLeft,
            topRightDp = raw.topRight,
            bottomLeftDp = raw.bottomLeft,
            bottomRightDp = raw.bottomRight,
            isTabletCard = isTabletCard,
            fallbackPhoneDp = AAMetrics.sidebarCardCornerRadius.value,
            fallbackTabletDp = 28f,
        )
        DisplayCornerRadii(
            topStart = startDp.dp,
            topEnd = endDp.dp,
            bottomEnd = if (isTabletCard) endDp.dp else 0.dp,
            bottomStart = if (isTabletCard) startDp.dp else 0.dp,
        )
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
