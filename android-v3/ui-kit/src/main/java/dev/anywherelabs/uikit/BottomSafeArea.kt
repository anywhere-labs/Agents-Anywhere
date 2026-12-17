package dev.anywherelabs.uikit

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
     * Resolves design-calibrated top/card corner radii (in dp) for [ModalSheet], decoupled from
     * physical display top bezel radii to match iOS 27.2:
     * - Phone sheets: always `38dp` top corners (`[UIKitMetrics.sheetPhoneCornerRadius]`), keeping
     *   `44dp` header action buttons concentrically inset at `16dp` regardless of screen bezel radius.
     * - Tablet floating cards: always `32dp` on all 4 corners (`[UIKitMetrics.sheetTabletCornerRadius]`),
     *   keeping `44dp` header action buttons concentrically inset at `10dp`.
     */
    fun resolveSheetCornerRadiiDp(
        @Suppress("UNUSED_PARAMETER") topLeftDp: Float = 0f,
        @Suppress("UNUSED_PARAMETER") topRightDp: Float = 0f,
        @Suppress("UNUSED_PARAMETER") bottomLeftDp: Float = 0f,
        @Suppress("UNUSED_PARAMETER") bottomRightDp: Float = 0f,
        isTabletCard: Boolean,
        fallbackPhoneDp: Float = UIKitMetrics.sheetPhoneCornerRadius.value,
        fallbackTabletDp: Float = UIKitMetrics.sheetTabletCornerRadius.value,
    ): Pair<Float, Float> = if (isTabletCard) {
        fallbackTabletDp to fallbackTabletDp
    } else {
        fallbackPhoneDp to fallbackPhoneDp
    }

    /**
     * Resolves phone `.medium` detached floating sheet bottom corner radii (in dp, pre-scale local
     * coordinates) from physical bottom display corners:
     * - Rounded displays follow `(displayBottomCorner - floatingMarginDp)` clamped to
     *   `[minCornerDp, maxCornerDp]` (e.g. iPhone 17 `62 - 8 = 54dp`, Pixel 9 `50.3 - 8 = 42.3dp`),
     *   hugging the hardware bezel concentrically across the `8dp` gap.
     * - Square displays (`0dp` hardware corners, e.g. SE-class) fall back to `minCornerDp` (`20dp`).
     */
    fun resolveMediumSheetBottomCornerRadiiDp(
        bottomLeftDp: Float,
        bottomRightDp: Float,
        topLeftDp: Float = 0f,
        topRightDp: Float = 0f,
        floatingMarginDp: Float = UIKitMetrics.sheetMediumFloatingMargin.value,
        minCornerDp: Float = UIKitMetrics.sheetMediumMinBottomCornerRadius.value,
        maxCornerDp: Float = 56f,
    ): Pair<Float, Float> {
        val rawLeft = if (bottomLeftDp > 0f) bottomLeftDp else topLeftDp
        val rawRight = if (bottomRightDp > 0f) bottomRightDp else topRightDp
        fun resolve(raw: Float): Float =
            if (raw > 0f) (raw - floatingMarginDp).coerceIn(minCornerDp, maxCornerDp) else minCornerDp
        return resolve(rawLeft) to resolve(rawRight)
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
    fallback: Dp = UIKitMetrics.sidebarCardCornerRadius,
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
 * Corner radii for [ModalSheet] calibrated to iOS 27.2:
 * - Tablet floating cards: `32dp` G2 continuous corners on all 4 corners.
 * - Phone sheets: `38dp` G2 continuous top corners (decoupled from physical display bezel corners)
 *   paired with `.medium` floating bottom corners concentric with the physical bottom bezel
 *   (`(displayBottomR - 8dp).coerceIn(20dp, 56dp)`, interpolated to `0dp` at `.large`).
 */
@Composable
internal fun rememberSystemSheetCornerRadii(isTabletCard: Boolean): DisplayCornerRadii {
    val view = LocalView.current
    val density = LocalDensity.current
    val config = LocalConfiguration.current
    val insetsEpoch = WindowInsets.statusBars.getTop(density) + WindowInsets.navigationBars.getBottom(density)
    val hasRootInsets = view.rootWindowInsets != null
    return remember(view, density, config, insetsEpoch, hasRootInsets, isTabletCard) {
        val (topStartDp, topEndDp) = BottomSafeAreaPolicy.resolveSheetCornerRadiiDp(
            isTabletCard = isTabletCard,
        )
        if (isTabletCard) {
            DisplayCornerRadii(
                topStart = topStartDp.dp,
                topEnd = topEndDp.dp,
                bottomEnd = topEndDp.dp,
                bottomStart = topStartDp.dp,
            )
        } else {
            val raw = readRawDisplayCornersDp(view, density)
            val (bottomStartDp, bottomEndDp) = BottomSafeAreaPolicy.resolveMediumSheetBottomCornerRadiiDp(
                bottomLeftDp = raw.bottomLeft,
                bottomRightDp = raw.bottomRight,
                topLeftDp = raw.topLeft,
                topRightDp = raw.topRight,
            )
            DisplayCornerRadii(
                topStart = topStartDp.dp,
                topEnd = topEndDp.dp,
                bottomEnd = bottomEndDp.dp,
                bottomStart = bottomStartDp.dp,
            )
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
