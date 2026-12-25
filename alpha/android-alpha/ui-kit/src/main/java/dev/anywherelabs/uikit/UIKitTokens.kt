package dev.anywherelabs.uikit

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.TweenSpec
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Semantic appearance palette for one theme mode (light or dark), calibrated to iOS 26 HIG.
 * Implemented as a `data class` so host applications can override individual accent or surface
 * colors via `UIKitLightColors.copy(...)` / `UIKitDarkColors.copy(...)`.
 */
@Immutable
data class UIKitColors(
    val background: Color,
    val label: Color,
    val secondaryLabel: Color,
    val tertiaryLabel: Color,
    val separator: Color,
    val fillTertiary: Color,
    val primaryControlBackground: Color,
    val primaryControlForeground: Color,
    val secondaryControlStroke: Color,
    val groupedFill: Color,
    val sidebarBackground: Color,
    val sidebarSelectionFill: Color,
    val glassButtonTint: Color,
    val controlSecondaryLabel: Color,
    val glassTintOpaque: Color,
    val glassStrokeTop: Color,
    val glassStrokeBottom: Color,
    val glassRimEnds: Color,
    val glassRimMiddle: Color,
    val glassPressed: Color,
    val sheetBackground: Color,
    val sheetBackgroundOpaque: Color,
    val sheetCard: Color,
    val sheetScrim: Color,
    val toolbarEdgeTint: Color,
    val green: Color,
    val red: Color,
    val orange: Color,
    val drawerContentOverlay: Color,
    val drawerCardStroke: Color,
)

val UIKitLightColors = UIKitColors(
    background = Color(0xFFFFFFFF),
    label = Color(0xFF0A0A0A),
    secondaryLabel = Color(0xFF666666),
    tertiaryLabel = Color(0xFF8E8E93),
    separator = Color(0x1A000000),
    fillTertiary = Color(0xFFECECEC),
    primaryControlBackground = Color(0xFF171717),
    primaryControlForeground = Color(0xFFFAFAFA),
    secondaryControlStroke = Color(0xFFD0D0D0),
    groupedFill = Color(0xFFE4E4E4),
    sidebarBackground = Color(0xFFF3F3F5),
    sidebarSelectionFill = Color(0xFFE5E5EA),
    glassButtonTint = Color(0xFFFFFFFF),
    controlSecondaryLabel = Color(0xFF666666),
    glassTintOpaque = Color(0xFFFCFCFD),
    glassStrokeTop = Color(0xFFFFFFFF),
    glassStrokeBottom = Color(0xB3FFFFFF),
    glassRimEnds = Color(0x1F000000),
    glassRimMiddle = Color(0x14000000),
    glassPressed = Color(0x0F000000),
    sheetBackground = Color(0xF5FFFFFF),
    sheetBackgroundOpaque = Color(0xFFFFFFFF),
    sheetCard = Color(0xFFF3F3F3),
    sheetScrim = Color(0x33000000),
    toolbarEdgeTint = Color(0xFFFFFFFF),
    green = Color(0xFF34C759),
    red = Color(0xFFFF3B30),
    orange = Color(0xFFFF9500),
    drawerContentOverlay = Color(0x24FFFFFF),
    drawerCardStroke = Color(0x1A000000),
)

val UIKitDarkColors = UIKitColors(
    background = Color(0xFF000000),
    label = Color(0xFFFFFFFF),
    secondaryLabel = Color(0xFF929292),
    tertiaryLabel = Color(0xFF636366),
    separator = Color(0x1AFFFFFF),
    fillTertiary = Color(0xFF191919),
    primaryControlBackground = Color(0xFFFFFFFF),
    primaryControlForeground = Color(0xFF000000),
    secondaryControlStroke = Color(0xFF303030),
    groupedFill = Color(0xFF262626),
    sidebarBackground = Color(0xFF202020),
    sidebarSelectionFill = Color(0xFF161616),
    glassButtonTint = Color(0xFF1C1C1E),
    controlSecondaryLabel = Color(0xFF929292),
    glassTintOpaque = Color(0xFF1C1C1E),
    glassStrokeTop = Color(0x38FFFFFF),
    glassStrokeBottom = Color(0x18FFFFFF),
    glassRimEnds = Color(0x80000000),
    glassRimMiddle = Color(0x14000000),
    glassPressed = Color(0x1AFFFFFF),
    sheetBackground = Color(0xF508080A),
    sheetBackgroundOpaque = Color(0xFF000000),
    sheetCard = Color(0xFF141414),
    sheetScrim = Color(0x66000000),
    toolbarEdgeTint = Color(0xFF000000),
    green = Color(0xFF30D158),
    red = Color(0xFFFF453A),
    orange = Color(0xFFFF9F0A),
    drawerContentOverlay = Color(0x24FFFFFF),
    drawerCardStroke = Color(0x33FFFFFF),
)

/** iOS Dynamic Type scale entry: size and line height in sp-equivalents (pt), CSS-like weight. */
@Immutable
data class UIKitFont(val size: Float, val lineHeight: Float, val weight: Int)

object UIKitFonts {
    val largeTitle = UIKitFont(34f, 41f, 400)
    val title3 = UIKitFont(20f, 25f, 400)
    val headline = UIKitFont(17f, 22f, 600)
    val body = UIKitFont(17f, 22f, 400)
    val callout = UIKitFont(16f, 21f, 400)
    val subheadline = UIKitFont(15f, 20f, 400)
    val footnote = UIKitFont(13f, 18f, 400)
    val caption = UIKitFont(12f, 16f, 400)
    val caption2 = UIKitFont(11f, 13f, 400)
}

/**
 * Shared layout & control metrics owned by `:ui-kit` components (toolbars, soft edges, buttons,
 * toasts, split shell/drawer, modal sheets, context menus, and switches).
 * Product-specific layout constants (e.g. chat composers, docks, agent icons) belong in the host app.
 */
object UIKitMetrics {
    /** Exact iOS 26/27 `scrollEdgeEffectStyle(.soft)` skirt below bar (`H_edge = H_safe + H_bar + 40dp`). */
    val topEdgeBelowHeader: Dp = 40.dp
    val toolbarHeight: Dp = 44.dp
    val toolbarHorizontalInset: Dp = 16.dp
    val toolbarButtonDiameter: Dp = 44.dp
    val toolbarIcon: Dp = 22.dp
    val toolbarTitleGap: Dp = 12.dp
    val sheetCloseIcon: Dp = 23.dp
    val sheetBackIcon: Dp = 23.dp
    val glassButtonHeight: Dp = 48.dp
    val glassButtonHorizontalPadding: Dp = 20.dp
    val glassButtonIconGap: Dp = 10.dp
    val toastTop: Dp = 8.dp
    val toastPaddingHorizontal: Dp = 16.dp
    val toastPaddingVertical: Dp = 10.dp
    const val sidebarRevealFraction: Float = 0.75f
    val sidebarEdgeActivationWidth: Dp = 44.dp
    const val sidebarClosedScale: Float = 0.95f
    const val sidebarOverlayOpacity: Float = 0.5f
    val sidebarCardCornerRadius: Dp = 44.dp
    const val sheetMediumFraction: Float = 0.52f
    val sheetLargeTopInset: Dp = 12.dp
    /** Decoupled iOS 27.2 phone sheet top corner radius (independent of physical display bezel corners). */
    val sheetPhoneCornerRadius: Dp = 38.dp
    /** iPadOS floating formSheet corner radius (all 4 corners). */
    val sheetTabletCornerRadius: Dp = 32.dp
    /** Concentric phone sheet header button margin (`38dp - 44dp / 2 = 16dp`). */
    val sheetPhoneButtonInset: Dp = 16.dp
    /** Concentric tablet floating sheet header button margin (`32dp - 44dp / 2 = 10dp`). */
    val sheetTabletButtonInset: Dp = 10.dp
    /** Left, right, and bottom floating margin for phone `.medium` detached sheet cards. */
    val sheetMediumFloatingMargin: Dp = 8.dp
    /** Minimum bottom corner radius for phone `.medium` floating sheets on square displays (SE-class). */
    val sheetMediumMinBottomCornerRadius: Dp = 20.dp
    val sheetGrabberWidth: Dp = 60.dp
    val sheetGrabberHeight: Dp = 4.dp
    val sheetGrabberTop: Dp = 6.dp
    val sheetHeaderHeight: Dp = 70.dp
    val sheetContentPadding: Dp = 20.dp
    val sheetCardCornerRadius: Dp = 24.dp
    val menuWidth: Dp = 250.dp
    val menuCornerRadius: Dp = 22.dp
    val menuRowHeight: Dp = 44.dp
    val menuRowPaddingHorizontal: Dp = 16.dp
    val iconDefault: Dp = 20.dp
    val spinner: Dp = 14.dp
    const val pressedOpacity: Float = 0.4f
    /** Press-hold growth along major axis for wide capsules (240×64 → 254×68). */
    val liquidPressGrow: Dp = 14.dp
    /** Press-hold growth for circular / compact buttons (64×64 → 80×80 steady, ~82 peak). */
    val liquidPressCircleGrow: Dp = 16.dp
    /** Upper bound on press scale gain (+25%, matching iOS 27.2 64→80 steady). */
    const val liquidPressMaxScaleGain: Float = 0.25f
    val switchTrackWidth: Dp = 63.dp
    val switchTrackHeight: Dp = 28.dp
    val switchThumbWidth: Dp = 37.dp
    val switchThumbHeight: Dp = 24.dp
    val switchThumbInset: Dp = 2.dp
    const val switchHeldScale: Float = 1.38f
}

/** Springs expressed in SwiftUI `(response, dampingRatio)` notation or `.smooth(duration:)`. */
@Immutable
data class UIKitMotionSpec(
    val response: Float = 0f,
    val dampingRatio: Float = 0f,
    val projectionSeconds: Float = 0f,
    val threshold: Float = 0f,
    val smooth: Float = 0f,
    val scaleFrom: Float = 0f,
    val visibleSeconds: Float = 0f,
)

object UIKitMotion {
    /**
     * Fast-launching iOS deceleration curve (jumps quickly off the mark, then glides smoothly to rest)
     * — replaces Material's slow-starting `FastOutSlowInEasing` across nonlinear UI transitions.
     */
    val iosEaseOut: Easing = CubicBezierEasing(0.18f, 1.0f, 0.32f, 1.0f)

    fun <T> iosTween(durationMs: Int): TweenSpec<T> =
        tween(durationMillis = durationMs, easing = iosEaseOut)

    val liquidPress: SpringSpec<Float> = spring(dampingRatio = 0.62f, stiffness = 780.0f)
    /** Fast critically-damped attack for touch-down local glass highlight. */
    val liquidPressGlowAttack: SpringSpec<Float> = iosSpring(response = 0.12f, dampingRatio = 1.0f)
    /**
     * Slower critically-damped release decay for local glass highlight (~430ms full fade vs ~165ms
     * size recovery), calibrated against iOS 27.2 press recordings.
     */
    val liquidPressGlowRelease: SpringSpec<Float> = iosSpring(response = 0.585f, dampingRatio = 1.0f)
    val switchThumb: SpringSpec<Float> = spring(dampingRatio = 0.80f, stiffness = 860.0f)
    val drawerSpring = UIKitMotionSpec(response = 0.28f, dampingRatio = 0.92f, projectionSeconds = 0.18f, threshold = 0.45f)
    /** Calibrated against iOS 27.2 sheet presentation curve (t50 ≈ 98ms, t90 ≈ 220ms). */
    val sheetPresentSpring = UIKitMotionSpec(response = 0.3835f, dampingRatio = 0.9396f)
    /** Calibrated against iOS 27.2 sheet dismissal curve (t50 ≈ 100ms, t90 ≈ 221ms). */
    val sheetDismissSpring = UIKitMotionSpec(response = 0.3935f, dampingRatio = 0.9237f)
    /** Default sheet spring (aliases [sheetPresentSpring]). */
    val sheetSpring = sheetPresentSpring
    /** Calibrated against iOS 27.2 navigation push curve (critically damped, zero overshoot). */
    val navPushSpring = UIKitMotionSpec(response = 0.2342f, dampingRatio = 1.0f)
    /** Calibrated against iOS 27.2 navigation pop curve (critically damped, zero overshoot). */
    val navPopSpring = UIKitMotionSpec(response = 0.2517f, dampingRatio = 1.0f)
    /** Default navigation stack spring (aliases [navPushSpring]). */
    val navStackSpring = navPushSpring
    val menuOpenSpring = UIKitMotionSpec(response = 0.23f, dampingRatio = 0.84f)
    val menuCloseSpring = UIKitMotionSpec(response = 0.16f, dampingRatio = 1.0f)
    /** Overdamped scroll overscroll bounce spring (iOS 27.2 scroll.csv: 0.68% RMSE, 120.7→1pt in ~526ms). */
    val overscrollBounceSpring = UIKitMotionSpec(response = 0.278f, dampingRatio = 1.40f)
    val toast = UIKitMotionSpec(smooth = 0.20f, visibleSeconds = 2.0f)
    /** Crossfade duration used when Reduced Motion is active. */
    const val reducedMotionFadeMs: Int = 140
}
