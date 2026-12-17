package dev.anywherelabs.uikit.sample

import android.content.Intent
import android.graphics.Color as AndroidColor
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.anywherelabs.uikit.ActionFlowLayout
import dev.anywherelabs.uikit.AdaptiveSplitShell
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassBadgePill
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassConfig
import dev.anywherelabs.uikit.GlassConfirmDialog
import dev.anywherelabs.uikit.GlassMode
import dev.anywherelabs.uikit.GlassOverlayCount
import dev.anywherelabs.uikit.GlassProgressBar
import dev.anywherelabs.uikit.GlassSearchField
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.GlassSlider
import dev.anywherelabs.uikit.GlassTextField
import dev.anywherelabs.uikit.GlassToastData
import dev.anywherelabs.uikit.GlassToastHost
import dev.anywherelabs.uikit.GlassToolbarAction
import dev.anywherelabs.uikit.GlassToolbarGroup
import dev.anywherelabs.uikit.GroupedActionRow
import dev.anywherelabs.uikit.GroupedCheckRow
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedNavigationRow
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedToggleRow
import dev.anywherelabs.uikit.GroupedValueRow
import dev.anywherelabs.uikit.IOSLiquidGlass
import dev.anywherelabs.uikit.InMemoryGlassConfigStore
import dev.anywherelabs.uikit.InsetGroupedList
import dev.anywherelabs.uikit.LocalGlassFrost
import dev.anywherelabs.uikit.LocalGlassMode
import dev.anywherelabs.uikit.LocalGlassOverlayCount
import dev.anywherelabs.uikit.LocalGlassSoftEdge
import dev.anywherelabs.uikit.LocalModalPortal
import dev.anywherelabs.uikit.LocalOverlayCount
import dev.anywherelabs.uikit.LocalSheetPortal
import dev.anywherelabs.uikit.LocalSidebarSurface
import dev.anywherelabs.uikit.LocalWebBackdrop
import dev.anywherelabs.uikit.MenuHost
import dev.anywherelabs.uikit.MenuItem
import dev.anywherelabs.uikit.MenuRequest
import dev.anywherelabs.uikit.ModalPortalHost
import dev.anywherelabs.uikit.ModalPortalState
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.OverlayCount
import dev.anywherelabs.uikit.SheetInlineRootHeader
import dev.anywherelabs.uikit.SheetLargeTitleHeader
import dev.anywherelabs.uikit.SheetNavigationStack
import dev.anywherelabs.uikit.SheetPortalHost
import dev.anywherelabs.uikit.SheetPortalState
import dev.anywherelabs.uikit.SheetSubpageHeader
import dev.anywherelabs.uikit.SymbolResolver
import dev.anywherelabs.uikit.ToastTone
import dev.anywherelabs.uikit.TopEdge
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitDarkColors
import dev.anywherelabs.uikit.UIKitDefaultStrings
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitLightColors
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.UIKitStrings
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.UIKitTheme
import dev.anywherelabs.uikit.UiFontFamilyResolver
import dev.anywherelabs.uikit.imeAwareBottomPadding
import dev.anywherelabs.uikit.localizedFrostDescription
import dev.anywherelabs.uikit.rememberNavigationStack
import kotlin.math.roundToInt

/**
 * Zero-AA standalone Compose sample verifying `:ui-kit` as an independent Android library:
 * - Zero dependency on `:app`, `:core`, Material3, or any AA resource/font/icon.
 * - Exercises default theme, inset grouped lists, modal sheet + navigation stack,
 *   Liquid Glass dialogs/menus/toasts, adaptive split drawer, and host customization
 *   (custom colors, font resolver, symbol resolver, and localized strings).
 */
private data class SampleLaunchArgs(
    val theme: String? = null,
    val customBrand: Boolean = false,
    val open: String? = null,
    val benchMode: String? = null,
    val frost: Float = GlassSettings.DEFAULT_FROST,
    val pressed: Boolean = false,
    val animate: Boolean = true,
    val shiftPx: Float = 0f,
    val overscroll: Boolean = true,
    val reducedMotion: Boolean = false,
) {
    companion object {
        fun parse(intent: Intent?): SampleLaunchArgs {
            if (intent == null) return SampleLaunchArgs()
            val frostRaw = intent.getFloatExtra("frost", GlassSettings.DEFAULT_FROST)
            val shiftRaw = intent.getFloatExtra("shift", 0f)
            return SampleLaunchArgs(
                theme = intent.getStringExtra("theme"),
                customBrand = intent.getStringExtra("brand") == "custom",
                open = intent.getStringExtra("open"),
                benchMode = intent.getStringExtra("mode")?.trim()?.takeIf { it.isNotEmpty() },
                frost = if (frostRaw.isFinite()) frostRaw.coerceIn(0f, 1f) else GlassSettings.DEFAULT_FROST,
                pressed = intent.getBooleanExtra("pressed", false),
                animate = intent.getBooleanExtra("animate", true),
                shiftPx = if (shiftRaw.isFinite()) shiftRaw else 0f,
                overscroll = intent.getBooleanExtra("overscroll", true),
                reducedMotion = intent.getBooleanExtra("reducedMotion", false),
            )
        }
    }
}

class SampleActivity : ComponentActivity() {
    private var launchArgs by mutableStateOf(SampleLaunchArgs())

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        IOSLiquidGlass.prewarmShadersAsync()
        val glass = GlassSettings(this, InMemoryGlassConfigStore(GlassConfig()))
        launchArgs = SampleLaunchArgs.parse(intent)

        setContent {
            val args = launchArgs
            val systemDark = isSystemInDarkTheme()
            var dark by remember(args.theme) {
                mutableStateOf(
                    when (args.theme) {
                        "dark" -> true
                        "light" -> false
                        else -> systemDark
                    },
                )
            }
            var customHostBrand by remember(args.customBrand) { mutableStateOf(args.customBrand) }
            var reducedMotion by remember(args.reducedMotion) { mutableStateOf(args.reducedMotion) }
            LaunchedEffect(args.overscroll) {
                glass.updateOverscrollBounce(args.overscroll)
            }

            LaunchedEffect(dark) {
                val style = if (dark) {
                    SystemBarStyle.dark(AndroidColor.TRANSPARENT)
                } else {
                    SystemBarStyle.light(AndroidColor.TRANSPARENT, AndroidColor.TRANSPARENT)
                }
                enableEdgeToEdge(statusBarStyle = style, navigationBarStyle = style)
            }

            val hostColors = remember(dark, customHostBrand) {
                val base = if (dark) UIKitDarkColors else UIKitLightColors
                if (!customHostBrand) base
                else base.copy(
                    primaryControlBackground = Color(0xFF0A84FF),
                    primaryControlForeground = Color.White,
                )
            }
            val hostFonts = remember(customHostBrand) {
                if (!customHostBrand) null
                else UiFontFamilyResolver { FontFamily.Serif }
            }
            val hostSymbols = remember(customHostBrand) {
                if (!customHostBrand) null
                else SymbolResolver { name ->
                    if (name == "BrandStar") CustomHostStarIcon else null
                }
            }
            val hostStrings = remember(customHostBrand) {
                if (!customHostBrand) UIKitDefaultStrings
                else UIKitStrings(
                    close = "Done",
                    back = "Previous",
                    cancel = "Keep",
                    busy = "Saving…",
                    searchPlaceholder = "Filter components",
                    clearSearch = "Clear filter",
                    frostClear = "Crystal",
                    frostDefault = "Balanced",
                    frostTinted = "Frosted",
                )
            }

            UIKitTheme(
                dark = dark,
                colors = hostColors,
                fontResolver = hostFonts,
                symbolResolver = hostSymbols,
                strings = hostStrings,
                reducedMotion = reducedMotion,
                rubberBandOverscroll = glass.overscrollBounce,
            ) {
                if (args.benchMode != null) {
                    GlassBenchScreen(
                        mode = args.benchMode,
                        dark = dark,
                        frost = args.frost,
                        pressed = args.pressed,
                        animate = args.animate,
                        shiftPx = args.shiftPx,
                    )
                } else {
                    SampleShell(
                        dark = dark,
                        onDarkChange = { dark = it },
                        customHostBrand = customHostBrand,
                        onCustomHostBrandChange = { customHostBrand = it },
                        reducedMotion = reducedMotion,
                        onReducedMotionChange = { reducedMotion = it },
                        glass = glass,
                        initialOpen = args.open,
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        launchArgs = SampleLaunchArgs.parse(intent)
    }
}

private enum class SampleSheetPage { Root, Detail, ConfirmFlow }

@Composable
private fun SampleShell(
    dark: Boolean,
    onDarkChange: (Boolean) -> Unit,
    customHostBrand: Boolean,
    onCustomHostBrandChange: (Boolean) -> Unit,
    reducedMotion: Boolean,
    onReducedMotionChange: (Boolean) -> Unit,
    glass: GlassSettings,
    initialOpen: String?,
) {
    val sheetPortal = remember { SheetPortalState() }
    val modalPortal = remember { ModalPortalState() }
    val overlayCount = remember { OverlayCount() }
    val glassOverlayCount = remember { GlassOverlayCount() }
    val rootBackdrop = rememberLayerBackdrop()
    val contentBackdrop = rememberLayerBackdrop()

    var drawerOpen by remember { mutableStateOf(false) }
    var splitSidebarOpen by remember { mutableStateOf(true) }
    var searchQuery by remember { mutableStateOf("") }
    var notes by remember { mutableStateOf("") }
    var selectedDensity by remember { mutableStateOf("Standard") }
    var sheetVisible by remember { mutableStateOf(initialOpen == "sheet") }
    var mediumSheetVisible by remember { mutableStateOf(initialOpen == "medium_sheet" || initialOpen == "medium_subpage") }
    var mediumSheetIsLarge by remember { mutableStateOf(false) }
    var mediumSheetNote by remember { mutableStateOf("") }
    var confirmVisible by remember { mutableStateOf(initialOpen == "alert") }
    var menuRequest by remember { mutableStateOf<MenuRequest?>(null) }
    var menuAnchor by remember { mutableStateOf(Rect.Zero) }
    var toast by remember { mutableStateOf<GlassToastData?>(null) }

    CompositionLocalProvider(
        LocalGlassMode provides glass.mode,
        LocalGlassFrost provides glass.frost,
        LocalGlassSoftEdge provides glass.softEdge,
        LocalOverlayCount provides overlayCount,
        LocalGlassOverlayCount provides glassOverlayCount,
        LocalSheetPortal provides sheetPortal,
        LocalModalPortal provides modalPortal,
    ) {
        val c = UIKit.colors
        val recordRootBackdrop = glass.mode == GlassMode.Blur && glassOverlayCount.value > 0

        Box(Modifier.fillMaxSize().background(c.background)) {
            Box(
                Modifier
                    .fillMaxSize()
                    .let { if (recordRootBackdrop) it.layerBackdrop(rootBackdrop) else it },
            ) {
                AdaptiveSplitShell(
                    open = drawerOpen,
                    splitSidebarOpen = splitSidebarOpen,
                    onOpenChange = { drawerOpen = it },
                    onSplitSidebarOpenChange = { splitSidebarOpen = it },
                    sidebar = {
                        val surface = LocalSidebarSurface.current
                        Column(
                            Modifier
                                .fillMaxSize()
                                .background(surface?.background ?: c.background)
                                .windowInsetsPadding(WindowInsets.statusBars)
                                .padding(horizontal = 16.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            UIKitText("UIKit Catalog", font = UIKitFonts.title3, weight = 700, color = c.label)
                            GroupedSection {
                                GroupedNavigationRow(
                                    title = "Navigation Sheet",
                                    value = "3 pages",
                                    onClick = {
                                        drawerOpen = false
                                        sheetVisible = true
                                    },
                                )
                                GroupedDivider(indent = 18.dp)
                                GroupedActionRow(
                                    title = "Show Alert Dialog",
                                    onClick = {
                                        drawerOpen = false
                                        confirmVisible = true
                                    },
                                )
                            }
                            Spacer(Modifier.weight(1f))
                            GlassButton(
                                title = "Close Drawer",
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    drawerOpen = false
                                    splitSidebarOpen = false
                                },
                            )
                            GroupedSection(
                                header = "Nested Scroll & Sheet Bounce",
                                footer = "Pull down at top to dismiss the sheet; scroll to bottom and pull up to test bottom rubber-band bounce.",
                            ) {
                                repeat(8) { index ->
                                    if (index > 0) GroupedDivider(indent = 18.dp)
                                    GroupedValueRow("Sample Row ${index + 1}", "Detent safe")
                                }
                            }
                        }
                    },
                ) { isSplit ->
                    Box(Modifier.fillMaxSize().background(c.background)) {
                        val statusTopDp = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
                        InsetGroupedList(
                            modifier = Modifier
                                .fillMaxSize()
                                .let { if (glass.mode == GlassMode.Blur) it.layerBackdrop(contentBackdrop) else it }
                                .imeAwareBottomPadding(),
                            contentPadding = PaddingValues(
                                start = UIKitMetrics.sheetContentPadding,
                                end = UIKitMetrics.sheetContentPadding,
                                top = statusTopDp + 68.dp,
                                bottom = 28.dp,
                            ),
                        ) {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                GlassBadgePill(if (customHostBrand) "Custom Host Theme" else "Default UIKit Theme")
                                GlassBadgePill(
                                    text = "${glass.localizedFrostDescription()} · ${(glass.frost * 100).roundToInt()}%",
                                    tabularNums = true,
                                )
                            }

                            GlassSearchField(value = searchQuery, onValueChange = { searchQuery = it })

                            GroupedSection(
                                header = "Theme & Host Customization",
                                footer = "Zero AA imports or resources — all typography, colors, icons, and labels come from :ui-kit defaults or host overrides.",
                            ) {
                                GroupedToggleRow(
                                    title = "Dark Appearance",
                                    subtitle = "Switch UIKitTheme(dark = ...)",
                                    checked = dark,
                                    onCheckedChange = onDarkChange,
                                )
                                GroupedDivider(indent = 18.dp)
                                GroupedToggleRow(
                                    title = "Host Brand Override",
                                    subtitle = "Blue accent, serif font, custom star symbol & strings",
                                    checked = customHostBrand,
                                    onCheckedChange = onCustomHostBrandChange,
                                )
                                GroupedDivider(indent = 18.dp)
                                GroupedToggleRow(
                                    title = "Rubber-Band Overscroll",
                                    subtitle = "iOS-calibrated B = 0.55·d·H/(H + 0.55·d) boundary resistance",
                                    checked = glass.overscrollBounce,
                                    onCheckedChange = { glass.updateOverscrollBounce(it) },
                                )
                                GroupedDivider(indent = 18.dp)
                                GroupedToggleRow(
                                    title = "Reduced Motion",
                                    subtitle = "Crossfade sheets & navigation pushes instead of sliding",
                                    checked = reducedMotion,
                                    onCheckedChange = onReducedMotionChange,
                                )
                                GroupedDivider(indent = 18.dp)
                                Column(
                                    Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                        UIKitText("Glass Tint", font = UIKitFonts.body, color = c.label)
                                        UIKitText(
                                            glass.localizedFrostDescription(),
                                            font = UIKitFonts.subheadline,
                                            color = c.secondaryLabel,
                                        )
                                    }
                                    GlassSlider(
                                        value = glass.frost,
                                        defaultTick = GlassSettings.DEFAULT_FROST,
                                        onValueChange = { glass.updateFrost(it) },
                                    )
                                    GlassProgressBar(progress = glass.frost)
                                }
                            }

                            GroupedSection(header = "Navigation & Overlays") {
                                GroupedNavigationRow(
                                    title = "Modal Sheet + Nav Stack",
                                    symbol = if (customHostBrand) "BrandStar" else "Check",
                                    value = "Large",
                                    onClick = { sheetVisible = true },
                                )
                                GroupedDivider(indent = 56.dp)
                                GroupedNavigationRow(
                                    title = "Floating Sheet (Medium ↔ Large)",
                                    symbol = "ChevronDown",
                                    value = "Detents",
                                    onClick = {
                                        mediumSheetIsLarge = false
                                        mediumSheetVisible = true
                                    },
                                )
                                GroupedDivider(indent = 56.dp)
                                GroupedNavigationRow(
                                    title = "Liquid Glass Alert",
                                    symbol = "ShieldAlert",
                                    value = "Confirm",
                                    onClick = { confirmVisible = true },
                                )
                                GroupedDivider(indent = 56.dp)
                                GroupedActionRow(
                                    title = "Trigger Status Toast",
                                    onClick = {
                                        toast = GlassToastData(
                                            message = if (customHostBrand) "Host brand active" else "Default UIKit toast",
                                            tone = ToastTone.Success,
                                            actionLabel = "Undo",
                                            onAction = { toast = null },
                                        )
                                    },
                                )
                            }

                            GroupedSection(
                                header = "3-Channel Press Lab",
                                footer = "Hold and lift to verify calibrated swell (240×64→254×68, 64→80/82), finger-tracked glow, and ~430ms slow luminance decay with zero backdrop re-sampling.",
                            ) {
                                Column(
                                    Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 16.dp),
                                    verticalArrangement = Arrangement.spacedBy(14.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                ) {
                                    GlassButton(
                                        title = "Hold 240×64 Capsule",
                                        height = 64.dp,
                                        modifier = Modifier.width(240.dp),
                                        onClick = {},
                                    )
                                    Row(
                                        horizontalArrangement = Arrangement.spacedBy(18.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        GlassCircleButton(
                                            symbol = "Check",
                                            label = "64dp Circle",
                                            size = 64.dp,
                                            iconSize = 24.dp,
                                            onClick = {},
                                        )
                                        GlassToolbarGroup { interaction ->
                                            GlassToolbarAction("BackChevron", "Back", interaction) {}
                                            GlassToolbarAction("Share", "Share", interaction) {}
                                        }
                                        GlassButton(
                                            title = "Prominent",
                                            prominent = true,
                                            height = 48.dp,
                                            onClick = {},
                                        )
                                    }
                                }
                            }

                            GroupedSection(header = "Selection & Input") {
                                listOf("Compact", "Standard", "Comfortable").forEachIndexed { idx, option ->
                                    if (idx > 0) GroupedDivider(indent = 18.dp)
                                    GroupedCheckRow(
                                        title = option,
                                        selected = selectedDensity == option,
                                        onClick = { selectedDensity = option },
                                    )
                                }
                            }

                            GlassTextField(
                                label = "Host Note",
                                value = notes,
                                onValueChange = { notes = it },
                                placeholder = "Test soft keyboard & IME safe area",
                            )
                        }

                        CompositionLocalProvider(
                            LocalWebBackdrop provides if (glass.mode == GlassMode.Blur) contentBackdrop else null,
                        ) {
                            Box(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                                TopEdge(start = 104.dp, safeInset = 44.dp)
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .windowInsetsPadding(WindowInsets.statusBars)
                                        .padding(horizontal = UIKitMetrics.toolbarHorizontalInset, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    if (!isSplit || !splitSidebarOpen) {
                                        GlassCircleButton(
                                            symbol = "ChevronRight",
                                            label = "Sidebar",
                                            onClick = {
                                                if (isSplit) splitSidebarOpen = true else drawerOpen = true
                                            },
                                        )
                                    }
                                    UIKitText(
                                        if (customHostBrand) "Custom Host" else "UIKit Sample",
                                        font = UIKitFonts.headline,
                                        color = c.label,
                                        modifier = Modifier.weight(1f),
                                    )
                                    GlassCircleButton(
                                        symbol = if (customHostBrand) "BrandStar" else "ChevronDown",
                                        label = "Menu",
                                        modifier = Modifier.onGloballyPositioned { menuAnchor = it.boundsInRoot() },
                                        onClick = {
                                            menuRequest = MenuRequest(
                                                items = listOf(
                                                    MenuItem("Open Sheet", symbol = "ChevronRight") { sheetVisible = true },
                                                    MenuItem("Toggle Dark Mode", symbol = "Check") { onDarkChange(!dark) },
                                                    MenuItem("Show Destructive Alert", symbol = "ShieldAlert", destructive = true, divider = true) {
                                                        confirmVisible = true
                                                    },
                                                ),
                                                anchor = menuAnchor,
                                                alignEnd = true,
                                            )
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Modals, sheets, menus & toasts mounted outside root backdrop capture layer
            CompositionLocalProvider(
                LocalWebBackdrop provides if (recordRootBackdrop) rootBackdrop else null,
            ) {
                SheetPortalHost(sheetPortal)
                ModalPortalHost(modalPortal)
                MenuHost(request = menuRequest, onDismiss = { menuRequest = null })
                GlassToastHost(toast = toast, onDismiss = { toast = null })
            }
        }

        // Modal sheet with multi-page NavigationStack + ActionFlowLayout
        ModalSheet(
            visible = sheetVisible,
            onDismiss = { sheetVisible = false },
            initialLarge = true,
        ) {
            val stack = rememberNavigationStack(SampleSheetPage.Root)
            LaunchedEffect(sheetVisible) {
                if (sheetVisible) stack.reset(SampleSheetPage.Root)
            }
            SheetNavigationStack(stack = stack, onClose = { sheetVisible = false }) { page ->
                when (page) {
                    SampleSheetPage.Root -> {
                        SheetLargeTitleHeader(title = "UIKit Sheet", showCloseButton = false)
                        InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f)) {
                            GroupedSection(header = "Navigation Stack") {
                                GroupedNavigationRow(
                                    title = "Detail Page",
                                    value = "Push",
                                    onClick = { stack.push(SampleSheetPage.Detail) },
                                )
                                GroupedDivider(indent = 18.dp)
                                GroupedNavigationRow(
                                    title = "Action Flow Template",
                                    value = "Confirm",
                                    onClick = { stack.push(SampleSheetPage.ConfirmFlow) },
                                )
                            }
                            GroupedSection(header = "Standalone Proof") {
                                GroupedValueRow("Module", ":ui-kit")
                                GroupedDivider(indent = 18.dp)
                                GroupedValueRow("Material3", "None")
                                GroupedDivider(indent = 18.dp)
                                GroupedValueRow("Host Brand", if (customHostBrand) "Custom" else "Default")
                            }
                            GroupedSection(
                                header = "Nested Scroll & Sheet Bounce",
                                footer = "Pull down at top to dismiss the sheet; scroll to bottom and pull up to test bottom rubber-band bounce.",
                            ) {
                                repeat(8) { index ->
                                    if (index > 0) GroupedDivider(indent = 18.dp)
                                    GroupedValueRow("Sample Row ${index + 1}", "Detent safe")
                                }
                            }
                        }
                    }
                    SampleSheetPage.Detail -> {
                        SheetSubpageHeader(title = "Detail Page", onBack = { stack.pop() })
                        InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f)) {
                            GroupedSection(header = "Subpage") {
                                GroupedValueRow("Stack Depth", "${stack.depth}", tabularNums = true)
                                GroupedDivider(indent = 18.dp)
                                GroupedNavigationRow(
                                    title = "Continue to Action Flow",
                                    onClick = { stack.push(SampleSheetPage.ConfirmFlow) },
                                )
                            }
                        }
                    }
                    SampleSheetPage.ConfirmFlow -> {
                        SheetSubpageHeader(title = "Action Flow", onBack = { stack.pop() })
                        ActionFlowLayout(
                            title = "Standalone Action Flow",
                            subtitle = "Verifies ActionFlowLayout, prominent & secondary GlassButton, and back-stack pop.",
                            hero = {
                                Box(
                                    Modifier
                                        .size(56.dp)
                                        .clip(ContinuousCapsule)
                                        .background(UIKit.colors.sheetCard),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    UIKitSymbol(
                                        name = if (customHostBrand) "BrandStar" else "Check",
                                        size = 26.dp,
                                        tint = UIKit.colors.label,
                                    )
                                }
                            },
                            scrollable = true,
                            actions = {
                                GlassButton(
                                    title = "Confirm & Close",
                                    prominent = true,
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = {
                                        sheetVisible = false
                                        toast = GlassToastData("Confirmed from ActionFlowLayout", ToastTone.Success)
                                    },
                                )
                                GlassButton(
                                    title = "Pop to Root",
                                    modifier = Modifier.fillMaxWidth(),
                                    onClick = { stack.popToRoot() },
                                )
                            },
                        )
                    }
                }
            }
        }

        // Phone floating `.medium` <-> `.large` detent sheet for verifying 8dp 3-side margin,
        // uniform GPU scaling, concentric 38dp top / bezel-hugging bottom corners, and drag continuity.
        ModalSheet(
            visible = mediumSheetVisible,
            onDismiss = { mediumSheetVisible = false },
            allowsLarge = true,
            allowsMedium = true,
            initialLarge = false,
            onDetentChanged = { mediumSheetIsLarge = it },
        ) {
            val stack = rememberNavigationStack(SampleSheetPage.Root)
            LaunchedEffect(mediumSheetVisible, initialOpen) {
                if (mediumSheetVisible) {
                    if (initialOpen == "medium_subpage") {
                        stack.reset(SampleSheetPage.Root, SampleSheetPage.Detail)
                    } else {
                        stack.reset(SampleSheetPage.Root)
                    }
                    mediumSheetIsLarge = false
                }
            }
            SheetNavigationStack(stack = stack, onClose = { mediumSheetVisible = false }) { page ->
                when (page) {
                    SampleSheetPage.Root -> {
                        SheetInlineRootHeader(title = if (mediumSheetIsLarge) "Expanded Sheet" else "Floating Sheet")
                        InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f)) {
                            GroupedSection(
                                header = "iOS 27.2 Detent Geometry",
                                footer = "Drag the grabber or list upward to morph smoothly from 8dp floating card to 100% full height, and drag back down to detach.",
                            ) {
                                GroupedValueRow("Detent", if (mediumSheetIsLarge) "Large · 100%" else "Medium · 8dp inset")
                                GroupedDivider(indent = 18.dp)
                                GroupedNavigationRow(
                                    title = "Push Subpage ([<] & [×])",
                                    value = "38/44/16",
                                    onClick = { stack.push(SampleSheetPage.Detail) },
                                )
                            }
                            GlassTextField(
                                label = "IME Auto-Expand Test",
                                value = mediumSheetNote,
                                onValueChange = { mediumSheetNote = it },
                                placeholder = "Focus to expand medium sheet to large",
                            )
                            GroupedSection(header = "Scroll & Drag Continuity") {
                                repeat(10) { index ->
                                    if (index > 0) GroupedDivider(indent = 18.dp)
                                    GroupedValueRow("Floating Row ${index + 1}", "Scaled GPU layer")
                                }
                            }
                        }
                    }
                    SampleSheetPage.Detail, SampleSheetPage.ConfirmFlow -> {
                        SheetSubpageHeader(title = "账户", onBack = { stack.pop() })
                        InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f)) {
                            GroupedSection(header = "Concentric Header") {
                                GroupedValueRow("Top Corner", "38dp continuous")
                                GroupedDivider(indent = 18.dp)
                                GroupedValueRow("Button / Inset", "44dp · 16dp")
                                GroupedDivider(indent = 18.dp)
                                GroupedValueRow("Grabber", "60×4dp @ top 6dp")
                            }
                        }
                    }
                }
            }
        }

        if (confirmVisible) {
            GlassConfirmDialog(
                title = "Reset Sample State?",
                message = "Verifies GlassConfirmDialog with Liquid Glass backdrop refraction and host-overridable Cancel copy.",
                confirmLabel = "Reset",
                destructive = true,
                onDismiss = { confirmVisible = false },
                onConfirm = {
                    confirmVisible = false
                    glass.resetFrost()
                    searchQuery = ""
                    notes = ""
                    toast = GlassToastData("Sample state reset", ToastTone.Neutral)
                },
            )
        }
    }
}

private val CustomHostStarIcon: ImageVector by lazy {
    ImageVector.Builder(
        name = "BrandStar",
        defaultWidth = 24.dp,
        defaultHeight = 24.dp,
        viewportWidth = 24f,
        viewportHeight = 24f,
    ).addPath(
        pathData = PathParser()
            .parsePathString("M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z")
            .toNodes(),
        stroke = SolidColor(Color.Black),
        strokeLineWidth = 2f,
        strokeLineCap = StrokeCap.Round,
        strokeLineJoin = StrokeJoin.Round,
    ).build()
}
