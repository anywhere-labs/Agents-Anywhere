package dev.anywherelabs.uikit

import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.Easing
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.TweenSpec
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Semantic appearance palette for one theme mode (light or dark), calibrated to iOS 26 HIG. */
class UIKitColors(
    val background: Color,
    val label: Color,
    val secondaryLabel: Color,
    val tertiaryLabel: Color,
    val separator: Color,
    val fillTertiary: Color,
    val primaryControlBackground: Color,
    val primaryControlForeground: Color,
    val secondaryControlStroke: Color,
    val controlShadow: Color,
    val groupedFill: Color,
    val sidebarBackground: Color,
    val sidebarSelectionFill: Color,
    val glassTint: Color,
    val glassButtonTint: Color,
    val glassTintBlur: Color,
    val liquidButtonSurface: Color,
    val liquidButtonLift: Color,
    val liquidNestedButtonSurface: Color,
    val liquidNestedButtonLift: Color,
    val liquidPanelLift: Color,
    val liquidPanelSurface: Color,
    val liquidSheetSurface: Color,
    val controlSecondaryLabel: Color,
    val glassTintOpaque: Color,
    val glassStrokeTop: Color,
    val glassStrokeBottom: Color,
    val glassShadow: Color,
    val glassRimEnds: Color,
    val glassRimMiddle: Color,
    val glassPressed: Color,
    val sheetBackground: Color,
    val sheetBackgroundOpaque: Color,
    val sheetCard: Color,
    val sheetScrim: Color,
    val menuBackground: Color,
    val toolbarEdgeTint: Color,
    val green: Color,
    val mint: Color,
    val red: Color,
    val orange: Color,
    val avatar: Color,
    val drawerContentOverlay: Color,
    val drawerCardShadow: Color,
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
    controlShadow = Color(0x0F000000),
    groupedFill = Color(0xFFE4E4E4),
    sidebarBackground = Color(0xFFF3F3F5),
    sidebarSelectionFill = Color(0xFFE5E5EA),
    glassTint = Color(0xB8FFFFFF),
    glassButtonTint = Color(0xFFFFFFFF),
    glassTintBlur = Color(0xBFFFFFFF),
    liquidButtonSurface = Color(0x4DFFFFFF),
    liquidButtonLift = Color(0x04000000),
    liquidNestedButtonSurface = Color(0x4DFFFFFF),
    liquidNestedButtonLift = Color(0x01000000),
    liquidPanelLift = Color(0x01000000),
    liquidPanelSurface = Color(0x66FAFAFA),
    liquidSheetSurface = Color(0xE6FFFFFF),
    controlSecondaryLabel = Color(0xFF666666),
    glassTintOpaque = Color(0xFFFCFCFD),
    glassStrokeTop = Color(0xFFFFFFFF),
    glassStrokeBottom = Color(0xB3FFFFFF),
    glassShadow = Color(0x14000000),
    glassRimEnds = Color(0x1F000000),
    glassRimMiddle = Color(0x14000000),
    glassPressed = Color(0x0F000000),
    sheetBackground = Color(0xF5FFFFFF),
    sheetBackgroundOpaque = Color(0xFFFFFFFF),
    sheetCard = Color(0xFFF3F3F3),
    sheetScrim = Color(0x33000000),
    menuBackground = Color(0xF0F7F7F7),
    toolbarEdgeTint = Color(0xFFFFFFFF),
    green = Color(0xFF34C759),
    mint = Color(0xFF00C7BE),
    red = Color(0xFFFF3B30),
    orange = Color(0xFFFF9500),
    avatar = Color(0xFF1FA861),
    drawerContentOverlay = Color(0x24FFFFFF),
    drawerCardShadow = Color(0x47000000),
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
    controlShadow = Color(0x00000000),
    groupedFill = Color(0xFF262626),
    sidebarBackground = Color(0xFF202020),
    sidebarSelectionFill = Color(0xFF161616),
    glassTint = Color(0xD91A1A1C),
    glassButtonTint = Color(0xFF1C1C1E),
    glassTintBlur = Color(0xCC1A1A1C),
    liquidButtonSurface = Color(0x66121212),
    liquidButtonLift = Color(0x16FFFFFF),
    liquidNestedButtonSurface = Color(0x00121212),
    liquidNestedButtonLift = Color(0x1AFFFFFF),
    liquidPanelLift = Color(0x14FFFFFF),
    liquidPanelSurface = Color(0x66121212),
    liquidSheetSurface = Color(0xE60A0A0C),
    controlSecondaryLabel = Color(0xFF929292),
    glassTintOpaque = Color(0xFF1C1C1E),
    glassStrokeTop = Color(0x38FFFFFF),
    glassStrokeBottom = Color(0x18FFFFFF),
    glassShadow = Color(0x66000000),
    glassRimEnds = Color(0x80000000),
    glassRimMiddle = Color(0x14000000),
    glassPressed = Color(0x1AFFFFFF),
    sheetBackground = Color(0xF508080A),
    sheetBackgroundOpaque = Color(0xFF000000),
    sheetCard = Color(0xFF141414),
    sheetScrim = Color(0x66000000),
    menuBackground = Color(0xF018181A),
    toolbarEdgeTint = Color(0xFF000000),
    green = Color(0xFF30D158),
    mint = Color(0xFF63E6E2),
    red = Color(0xFFFF453A),
    orange = Color(0xFFFF9F0A),
    avatar = Color(0xFF1FA861),
    drawerContentOverlay = Color(0x24FFFFFF),
    drawerCardShadow = Color(0x47000000),
    drawerCardStroke = Color(0x33FFFFFF),
)

/** iOS Dynamic Type scale entry: size and line height in sp-equivalents (pt), CSS-like weight. */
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
    val wordmark = UIKitFont(24f, 24f, 500)
}

object UIKitMetrics {
    val touchTarget: Dp = 44.dp
    val controlDiameter: Dp = 48.dp
    val sendDiameter: Dp = 36.dp
    /** Exact iOS 26/27 `scrollEdgeEffectStyle(.soft)` skirt below bar (`H_edge = H_safe + H_bar + 40dp`). */
    val topEdgeBelowHeader: Dp = 40.dp
    val topEdgeMaxBlur: Dp = 32.dp
    const val topEdgeVeil: Float = 0.85f
    val composerCollapsedHorizontalInset: Dp = 14.dp
    val composerExpandedHorizontalInset: Dp = 14.dp
    val composerTopPadding: Dp = 8.dp
    val composerBottomPadding: Dp = 10.dp
    val composerTextInset: Dp = 16.dp
    val composerTextToActions: Dp = 10.dp
    val composerExpandedBottomInset: Dp = 8.dp
    val composerCollapsedTextGap: Dp = 4.dp
    val composerCollapsedCornerRadius: Dp = 24.dp
    val composerExpandedCornerRadius: Dp = 24.dp
    val composerEditorMinHeight: Dp = 72.dp
    val composerEditorMaxHeight: Dp = 160.dp
    const val composerEditorMaxScreenFraction: Float = 0.3f
    val maximumContentWidth: Dp = 780.dp
    val toolbarHeight: Dp = 44.dp
    val toolbarHorizontalInset: Dp = 16.dp
    val toolbarButtonDiameter: Dp = 44.dp
    val toolbarIcon: Dp = 22.dp
    val sheetCloseIcon: Dp = 23.dp
    val sheetBackIcon: Dp = 23.dp
    val toolbarTitleGap: Dp = 12.dp
    val toolbarStatusIcon: Dp = 16.dp
    val dockOuterHorizontalInset: Dp = 24.dp
    val dockPaddingHorizontal: Dp = 14.dp
    val dockPaddingVertical: Dp = 12.dp
    val dockCornerRadius: Dp = 24.dp
    val dockSpacing: Dp = 8.dp
    val dockHeaderMinHeight: Dp = 28.dp
    val dockIcon: Dp = 18.dp
    val dockTopGap: Dp = 8.dp
    val dockToComposerGap: Dp = 10.dp
    val glassButtonHeight: Dp = 48.dp
    val glassButtonHorizontalPadding: Dp = 20.dp
    val glassButtonIconGap: Dp = 10.dp
    val pillMinHeight: Dp = 34.dp
    val pillHorizontalPadding: Dp = 14.dp
    val pillOffsetAboveBottomBar: Dp = 50.dp
    val pillIcon: Dp = 16.dp
    val toastTop: Dp = 8.dp
    val toastPaddingHorizontal: Dp = 16.dp
    val toastPaddingVertical: Dp = 10.dp
    const val sidebarRevealFraction: Float = 0.75f
    val sidebarEdgeActivationWidth: Dp = 44.dp
    const val sidebarClosedScale: Float = 0.95f
    const val sidebarOverlayOpacity: Float = 0.5f
    val sidebarCardCornerRadius: Dp = 44.dp
    val sidebarCardShadowRadius: Dp = 18.dp
    val sidebarCardShadowX: Dp = -3.dp
    val sidebarContentInset: Dp = 14.dp
    val sidebarRowPaddingHorizontal: Dp = 10.dp
    val sidebarRowMinHeight: Dp = 42.dp
    val sidebarInsetRowLeading: Dp = 19.dp
    val sidebarPairRowMinHeight: Dp = 46.dp
    val sidebarSectionTop: Dp = 20.dp
    val sidebarSectionBottom: Dp = 6.dp
    val sidebarProjectsHeaderTop: Dp = 16.dp
    val sidebarDeviceDot: Dp = 7.dp
    val sidebarUnreadDot: Dp = 8.dp
    val sidebarAgentIcon: Dp = 18.dp
    val sidebarFolderIcon: Dp = 18.dp
    val sidebarHeaderHeight: Dp = 44.dp
    val sidebarHeaderPaddingHorizontal: Dp = 18.dp
    val sidebarBottomBarPadding: Dp = 18.dp
    val sidebarBottomBarMinBottom: Dp = 12.dp
    val sidebarAvatar: Dp = 38.dp
    val sidebarListBottomPadding: Dp = 82.dp
    val sheetOuterInset: Dp = 8.dp
    val sheetCornerRadius: Dp = 36.dp
    const val sheetMediumFraction: Float = 0.52f
    val sheetLargeTopInset: Dp = 12.dp
    val sheetGrabberWidth: Dp = 36.dp
    val sheetGrabberHeight: Dp = 5.dp
    val sheetGrabberTop: Dp = 6.dp
    val sheetHeaderHeight: Dp = 66.dp
    val sheetHeaderButtonInset: Dp = 14.dp
    val sheetContentPadding: Dp = 20.dp
    val sheetSectionSpacing: Dp = 22.dp
    val sheetTileHeight: Dp = 104.dp
    val sheetTileSpacing: Dp = 12.dp
    val sheetTileIcon: Dp = 27.dp
    val sheetCardCornerRadius: Dp = 24.dp
    val sheetRowPadding: Dp = 16.dp
    val sheetRowIcon: Dp = 20.dp
    val sheetRowIconColumn: Dp = 23.dp
    val sheetRowIconGap: Dp = 14.dp
    val sheetRowDividerLeading: Dp = 52.dp
    val sheetChevron: Dp = 14.dp
    val menuWidth: Dp = 250.dp
    val menuCornerRadius: Dp = 22.dp
    val menuRowHeight: Dp = 44.dp
    val menuRowPaddingHorizontal: Dp = 16.dp
    val menuIcon: Dp = 20.dp
    val iconDefault: Dp = 20.dp
    val spinner: Dp = 14.dp
    const val pressedScale: Float = 0.96f
    const val pressedOpacity: Float = 0.4f
    val liquidPressGrow: Dp = 10.dp
    val switchTrackWidth: Dp = 63.dp
    val switchTrackHeight: Dp = 28.dp
    val switchThumbWidth: Dp = 37.dp
    val switchThumbHeight: Dp = 24.dp
    val switchThumbInset: Dp = 2.dp
    const val switchHeldScale: Float = 1.38f
}

/** Springs as SwiftUI writes them (response, dampingRatio) or `.smooth(duration:)`. Unused fields are 0. */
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
    val switchThumb: SpringSpec<Float> = spring(dampingRatio = 0.80f, stiffness = 860.0f)
    val drawerSpring = UIKitMotionSpec(response = 0.28f, dampingRatio = 0.92f, projectionSeconds = 0.18f, threshold = 0.45f)
    val sheetSpring = UIKitMotionSpec(response = 0.30f, dampingRatio = 0.92f)
    val navStackSpring = UIKitMotionSpec(response = 0.26f, dampingRatio = 0.96f)
    val panelSpring = UIKitMotionSpec(response = 0.24f, dampingRatio = 0.94f)
    val menuOpenSpring = UIKitMotionSpec(response = 0.23f, dampingRatio = 0.84f)
    val menuCloseSpring = UIKitMotionSpec(response = 0.16f, dampingRatio = 1.0f)
    val composerExpand = UIKitMotionSpec(response = 0.24f, dampingRatio = 0.96f, smooth = 0.22f)
    val dockAppear = UIKitMotionSpec(smooth = 0.20f)
    val pillAppear = UIKitMotionSpec(smooth = 0.18f, scaleFrom = 0.85f)
    val toast = UIKitMotionSpec(smooth = 0.20f, visibleSeconds = 2.0f)
    val sidebarAnimation = UIKitMotionSpec(smooth = 0.24f)
    val pressed = UIKitMotionSpec(smooth = 0.10f)
}
