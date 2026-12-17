package dev.agentsanywhere.v3.design

import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.RowScope
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.GraphicsLayerScope
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.LayerBackdrop
import dev.anywherelabs.uikit.BottomSafeAreaPolicy as UIKitBottomSafeAreaPolicy
import dev.anywherelabs.uikit.ContinuousCapsule as UIKitContinuousCapsule
import dev.anywherelabs.uikit.GlassButton as UIKitGlassButton
import dev.anywherelabs.uikit.GlassCapsule as UIKitGlassCapsule
import dev.anywherelabs.uikit.GlassCircleButton as UIKitGlassCircleButton
import dev.anywherelabs.uikit.GlassSwitch as UIKitGlassSwitch
import dev.anywherelabs.uikit.GlassToolbarAction as UIKitGlassToolbarAction
import dev.anywherelabs.uikit.GlassToolbarGroup as UIKitGlassToolbarGroup
import dev.anywherelabs.uikit.LocalBackdropFreeze as UIKitLocalBackdropFreeze
import dev.anywherelabs.uikit.LocalContentColor as UIKitLocalContentColor
import dev.anywherelabs.uikit.LocalDark as UIKitLocalDark
import dev.anywherelabs.uikit.LocalFrostedSource as UIKitLocalFrostedSource
import dev.anywherelabs.uikit.LocalGlassFrost as UIKitLocalGlassFrost
import dev.anywherelabs.uikit.LocalGlassMode as UIKitLocalGlassMode
import dev.anywherelabs.uikit.LocalGlassOverlayCount as UIKitLocalGlassOverlayCount
import dev.anywherelabs.uikit.LocalGlassSoftEdge as UIKitLocalGlassSoftEdge
import dev.anywherelabs.uikit.LocalIsSidebarBackdropScope as UIKitLocalIsSidebarBackdropScope
import dev.anywherelabs.uikit.LocalModalPortal as UIKitLocalModalPortal
import dev.anywherelabs.uikit.LocalNestedGlass as UIKitLocalNestedGlass
import dev.anywherelabs.uikit.LocalOverlayCount as UIKitLocalOverlayCount
import dev.anywherelabs.uikit.LocalSheetNotifyDismissing as UIKitLocalSheetNotifyDismissing
import dev.anywherelabs.uikit.LocalSheetPortal as UIKitLocalSheetPortal
import dev.anywherelabs.uikit.LocalSpinnersActive as UIKitLocalSpinnersActive
import dev.anywherelabs.uikit.LocalUIKitColors
import dev.anywherelabs.uikit.LocalWebBackdrop as UIKitLocalWebBackdrop
import dev.anywherelabs.uikit.MenuHost as UIKitMenuHost
import dev.anywherelabs.uikit.ModalPortal as UIKitModalPortal
import dev.anywherelabs.uikit.ModalPortalHost as UIKitModalPortalHost
import dev.anywherelabs.uikit.ModalSheet as UIKitModalSheet
import dev.anywherelabs.uikit.OnGlass as UIKitOnGlass
import dev.anywherelabs.uikit.RegisterGlassOverlay as UIKitRegisterGlassOverlay
import dev.anywherelabs.uikit.RegisterOverlay as UIKitRegisterOverlay
import dev.anywherelabs.uikit.SheetHeader as UIKitSheetHeader
import dev.anywherelabs.uikit.SheetInlineRootHeader as UIKitSheetInlineRootHeader
import dev.anywherelabs.uikit.SheetLargeTitleHeader as UIKitSheetLargeTitleHeader
import dev.anywherelabs.uikit.SheetNavigationStack as UIKitSheetNavigationStack
import dev.anywherelabs.uikit.SheetPortalHost as UIKitSheetPortalHost
import dev.anywherelabs.uikit.SheetSubpageHeader as UIKitSheetSubpageHeader
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitColors
import dev.anywherelabs.uikit.UIKitDarkColors
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitLightColors
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.UIKitMotionSpec
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.claimTouches as uikitClaimTouches
import dev.anywherelabs.uikit.continuousRect as uikitContinuousRect
import dev.anywherelabs.uikit.glass as uikitGlass
import dev.anywherelabs.uikit.imeAwareBottomPadding as uikitImeAwareBottomPadding
import dev.anywherelabs.uikit.iosDropShadow as uikitIosDropShadow
import dev.anywherelabs.uikit.iosSpring as uikitIosSpring
import dev.anywherelabs.uikit.liquidPress as uikitLiquidPress
import dev.anywherelabs.uikit.liquidScale as uikitLiquidScale
import dev.anywherelabs.uikit.pressable as uikitPressable
import dev.anywherelabs.uikit.rememberRestingBottomSafeInset as uikitRememberRestingBottomSafeInset
import dev.anywherelabs.uikit.style as uikitStyle

/**
 * Thin compatibility bridge exposing `:ui-kit` (`dev.anywherelabs.uikit`) under the legacy
 * `dev.agentsanywhere.v3.design` package while screens migrate incrementally to direct `:ui-kit` imports.
 */
typealias AAColors = UIKitColors
typealias AAFont = UIKitFont
typealias AAMotionSpec = UIKitMotionSpec
typealias AA = UIKit
typealias AAFonts = UIKitFonts
typealias AAMetrics = UIKitMetrics
typealias AAMotion = UIKitMotion
typealias GlassKind = dev.anywherelabs.uikit.GlassKind
typealias GlassMode = dev.anywherelabs.uikit.GlassMode
typealias GlassSettings = dev.anywherelabs.uikit.GlassSettings
typealias IOSLiquidGlass = dev.anywherelabs.uikit.IOSLiquidGlass
typealias BackdropFreezeState = dev.anywherelabs.uikit.BackdropFreezeState
typealias OverlayCount = dev.anywherelabs.uikit.OverlayCount
typealias GlassOverlayCount = dev.anywherelabs.uikit.GlassOverlayCount
typealias FrostedSource = dev.anywherelabs.uikit.FrostedSource
typealias AASheetPortalState = dev.anywherelabs.uikit.SheetPortalState
typealias AAModalPortalState = dev.anywherelabs.uikit.ModalPortalState
typealias MenuItem = dev.anywherelabs.uikit.MenuItem
typealias MenuRequest = dev.anywherelabs.uikit.MenuRequest
typealias Press = dev.anywherelabs.uikit.Press
typealias BottomSafeAreaPolicy = UIKitBottomSafeAreaPolicy
typealias DisplayCornerRadii = dev.anywherelabs.uikit.DisplayCornerRadii

val AALightColors: UIKitColors get() = UIKitLightColors
val AADarkColors: UIKitColors get() = UIKitDarkColors
val ContinuousCapsule: Shape get() = UIKitContinuousCapsule

val LocalAAColors get() = LocalUIKitColors
val LocalDark get() = UIKitLocalDark
val LocalContentColor get() = UIKitLocalContentColor
val LocalSpinnersActive get() = UIKitLocalSpinnersActive
val LocalWebBackdrop get() = UIKitLocalWebBackdrop
val LocalNestedGlass get() = UIKitLocalNestedGlass
val LocalGlassFrost get() = UIKitLocalGlassFrost
val LocalGlassSoftEdge get() = UIKitLocalGlassSoftEdge
val LocalGlassMode get() = UIKitLocalGlassMode
val LocalFrostedSource get() = UIKitLocalFrostedSource
val LocalOverlayCount get() = UIKitLocalOverlayCount
val LocalGlassOverlayCount get() = UIKitLocalGlassOverlayCount
val LocalBackdropFreeze get() = UIKitLocalBackdropFreeze
val LocalIsSidebarBackdropScope get() = UIKitLocalIsSidebarBackdropScope
val LocalSheetPortal get() = UIKitLocalSheetPortal
val LocalModalPortal get() = UIKitLocalModalPortal
val LocalSheetNotifyDismissing get() = UIKitLocalSheetNotifyDismissing

fun continuousRect(radius: Dp): Shape = uikitContinuousRect(radius)
fun continuousRect(topStart: Dp, topEnd: Dp, bottomEnd: Dp, bottomStart: Dp): Shape =
    uikitContinuousRect(topStart, topEnd, bottomEnd, bottomStart)

fun AAFont.style(
    weight: Int? = null,
    mono: Boolean = false,
    color: Color = Color.Unspecified,
    tabularNums: Boolean = false,
): TextStyle = uikitStyle(weight, mono, color, tabularNums)

fun <T> iosSpring(response: Float, dampingRatio: Float = 1f, visibilityThreshold: T? = null) =
    uikitIosSpring(response, dampingRatio, visibilityThreshold)

fun Modifier.claimTouches(): Modifier = uikitClaimTouches()
fun GraphicsLayerScope.liquidScale(p: Float) = uikitLiquidScale(p)

@Composable
fun Modifier.liquidPress(enabled: Boolean = true): Modifier = uikitLiquidPress(enabled)

@Composable
fun Modifier.pressable(
    feedback: Press = Press.Dim,
    enabled: Boolean = true,
    role: Role = Role.Button,
    label: String? = null,
    interaction: MutableInteractionSource = remember { MutableInteractionSource() },
    onPressedChange: ((Boolean) -> Unit)? = null,
    onClick: () -> Unit,
): Modifier = uikitPressable(feedback, enabled, role, label, interaction, onPressedChange, onClick)

@Composable
fun AAText(
    text: String,
    modifier: Modifier = Modifier,
    font: AAFont = UIKitFonts.body,
    color: Color = UIKitLocalContentColor.current,
    weight: Int? = null,
    mono: Boolean = false,
    tabularNums: Boolean = false,
    maxLines: Int = Int.MAX_VALUE,
    align: TextAlign? = null,
    letterSpacing: TextUnit = TextUnit.Unspecified,
    top: Boolean = false,
) = UIKitText(text, modifier, font, color, weight, mono, tabularNums, maxLines, align, letterSpacing, top)

@Composable
fun AASymbol(name: String, modifier: Modifier = Modifier, size: Dp = UIKitMetrics.iconDefault, tint: Color = UIKitLocalContentColor.current) =
    UIKitSymbol(name, modifier, size, tint)

@Composable
fun AASpinner(size: Dp = UIKitMetrics.spinner, color: Color = UIKit.colors.secondaryLabel, active: Boolean = true) =
    UIKitSpinner(size, color, active)

@Composable
fun AAHairline(
    modifier: Modifier = Modifier,
    indent: Dp = 0.dp,
    endIndent: Dp = 0.dp,
    color: Color = if (UIKitLocalDark.current) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f),
) = UIKitHairline(modifier, indent, endIndent, color)

@Composable
fun OnGlass(backdrop: LayerBackdrop, content: @Composable () -> Unit) = UIKitOnGlass(backdrop, content)

@Composable
fun RegisterOverlay() = UIKitRegisterOverlay()

@Composable
fun RegisterGlassOverlay() = UIKitRegisterGlassOverlay()

@Composable
fun Modifier.glass(
    shape: Shape,
    kind: GlassKind = GlassKind.Regular,
    pressed: Float = 0f,
    exportTo: LayerBackdrop? = null,
    blurSize: (() -> Size)? = null,
    fillOverride: Color? = null,
): Modifier = uikitGlass(shape, kind, pressed, exportTo, blurSize, fillOverride)

@Composable
fun Modifier.iosDropShadow(
    shape: Shape,
    radius: Dp,
    offsetY: Dp,
    color: Color,
    punchOutInterior: Boolean = true,
): Modifier = uikitIosDropShadow(shape, radius, offsetY, color, punchOutInterior)

@Composable
fun GlassButton(
    title: String?,
    modifier: Modifier = Modifier,
    symbol: String? = null,
    prominent: Boolean = false,
    destructive: Boolean = false,
    loading: Boolean = false,
    enabled: Boolean = true,
    font: AAFont = UIKitFonts.body,
    height: Dp = UIKitMetrics.glassButtonHeight,
    onClick: () -> Unit,
) = UIKitGlassButton(title, modifier, symbol, prominent, destructive, loading, enabled, font, height, onClick)

@Composable
fun GlassCircleButton(
    symbol: String,
    label: String,
    size: Dp = UIKitMetrics.toolbarButtonDiameter,
    iconSize: Dp = UIKitMetrics.toolbarIcon,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) = UIKitGlassCircleButton(symbol, label, size, iconSize, enabled, modifier, onClick)

@Composable
fun GlassToolbarGroup(content: @Composable RowScope.(MutableInteractionSource) -> Unit) = UIKitGlassToolbarGroup(content)

@Composable
fun GlassToolbarAction(
    symbol: String,
    label: String,
    interaction: MutableInteractionSource,
    iconSize: Dp = 19.dp,
    enabled: Boolean = true,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) = UIKitGlassToolbarAction(symbol, label, interaction, iconSize, enabled, modifier, onClick)

@Composable
fun GlassCapsule(modifier: Modifier = Modifier, minHeight: Dp, horizontal: Dp, vertical: Dp = 0.dp, content: @Composable () -> Unit) =
    UIKitGlassCapsule(modifier, minHeight, horizontal, vertical, content)

@Composable
fun AASwitch(checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) =
    UIKitGlassSwitch(checked, enabled, onChange)

@Composable
fun AAMenuHost(request: MenuRequest?, onDismiss: () -> Unit, dismissOnAction: Boolean = true) =
    UIKitMenuHost(request, onDismiss, dismissOnAction)

@Composable
fun AAModalPortal(content: @Composable () -> Unit) = UIKitModalPortal(content)

@Composable
fun AAModalPortalHost(portal: AAModalPortalState) = UIKitModalPortalHost(portal)

@Composable
fun AASheetPortalHost(portal: AASheetPortalState) = UIKitSheetPortalHost(portal)

@Composable
fun AASheet(
    visible: Boolean,
    onDismiss: () -> Unit,
    allowsLarge: Boolean = true,
    opaqueCanvas: Boolean = false,
    showGrabberHeader: Boolean = true,
    initialLarge: Boolean = false,
    allowsMedium: Boolean = !initialLarge,
    tabletWide: Boolean = !allowsMedium,
    dismissible: Boolean = true,
    onDetentChanged: ((Boolean) -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) = UIKitModalSheet(
    visible = visible,
    onDismiss = onDismiss,
    allowsLarge = allowsLarge,
    opaqueCanvas = opaqueCanvas,
    showGrabberHeader = showGrabberHeader,
    initialLarge = initialLarge,
    allowsMedium = allowsMedium,
    tabletWide = tabletWide,
    dismissible = dismissible,
    onDetentChanged = onDetentChanged,
    content = content,
)

@Composable
fun SheetHeader(title: String, back: Boolean = false, onLeading: () -> Unit) =
    UIKitSheetHeader(title, back, onLeading)

@Composable
fun SheetLargeTitleHeader(title: String, showCloseButton: Boolean = true, onClose: () -> Unit = {}) =
    UIKitSheetLargeTitleHeader(title, showCloseButton, onClose)

@Composable
fun SheetSubpageHeader(title: String, onBack: () -> Unit, subtitle: String? = null, trailingClearance: Dp = 72.dp) =
    UIKitSheetSubpageHeader(title, onBack, subtitle, trailingClearance)

@Composable
fun SheetInlineRootHeader(title: String) = UIKitSheetInlineRootHeader(title)

@Composable
fun <T> AASheetNavStack(
    currentPage: T,
    depth: Int,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    showCloseButton: Boolean = true,
    trailingContent: (@Composable () -> Unit)? = null,
    pageContent: @Composable (T) -> Unit,
) = UIKitSheetNavigationStack(currentPage, depth, onClose, modifier, showCloseButton, trailingContent, pageContent)

@Composable
fun rememberRestingBottomSafeInset(): Dp = uikitRememberRestingBottomSafeInset()

@Composable
fun Modifier.imeAwareBottomPadding(
    restingGap: Dp = BottomSafeAreaPolicy.DEFAULT_RESTING_GAP_DP.dp,
    imeGap: Dp = BottomSafeAreaPolicy.DEFAULT_IME_GAP_DP.dp,
): Modifier = uikitImeAwareBottomPadding(restingGap, imeGap)
