package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.DriveQuotaResponse
import dev.agentsanywhere.v3.core.ui.OAuthScopeFormatter
import dev.agentsanywhere.v3.core.auth.McpGrantItem
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.NativeBarAction
import dev.agentsanywhere.v3.core.push.PushAvailability
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.platform.BatteryOptimizationHelper
import dev.agentsanywhere.v3.platform.SystemBrowserLauncher
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitDarkColors
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitLightColors
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.GlassSwitch
import dev.anywherelabs.uikit.UIKitText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.AccountAvatar
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassSettings
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.LocalSheetCornerMetrics
import dev.anywherelabs.uikit.LocalSurfaceState
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetLargeTitleHeader
import dev.anywherelabs.uikit.SheetSubpageHeader
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.GlassConfirmDialog
import dev.anywherelabs.uikit.GlassProgressBar
import dev.anywherelabs.uikit.GroupedCheckRow
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedNavigationRow
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedToggleRow
import dev.anywherelabs.uikit.GroupedValueRow
import dev.anywherelabs.uikit.InsetGroupedList
import dev.anywherelabs.uikit.SheetNavigationStack
import dev.anywherelabs.uikit.localizedFrostDescription
import dev.anywherelabs.uikit.rememberNavigationStack
import dev.anywherelabs.uikit.pressable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.net.URI
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.roundToInt

internal sealed interface SettingsPage {
    val title: String

    data object Root : SettingsPage { override val title = l10n("设置") }
    data object Account : SettingsPage { override val title = l10n("账号") }
    data object Providers : SettingsPage { override val title = l10n("模型网关") }
    data object ProviderNewCustom : SettingsPage { override val title = l10n("新建自定义配置") }
    data class ProviderEdit(val profileId: String, override val title: String) : SettingsPage
    data object SyncPin : SettingsPage { override val title = l10n("同步加密（PIN）") }
    data object Drive : SettingsPage { override val title = l10n("云端服务") }
    data object Apps : SettingsPage { override val title = l10n("授权应用") }
    data object General : SettingsPage { override val title = l10n("通用") }
    data object Appearance : SettingsPage { override val title = l10n("显示与亮度") }
    data object LiquidGlass : SettingsPage { override val title = l10n("液态玻璃") }
    data object LiquidGlassMore : SettingsPage { override val title = l10n("更多选项") }
    data object ChatFontSize : SettingsPage { override val title = l10n("聊天字体大小") }
    data object NewSessionComposer : SettingsPage { override val title = l10n("新对话输入框位置") }
    data object ChatDetail : SettingsPage { override val title = l10n("步骤展开程度") }
    data object SubagentDetail : SettingsPage { override val title = l10n("侧栏子代理展开程度") }
    data object SendWhileRunning : SettingsPage { override val title = l10n("运行中发送方式") }
    data object Notifications : SettingsPage { override val title = l10n("通知与后台") }
    data object Encryption : SettingsPage { override val title = l10n("高级") }
    data object Telemetry : SettingsPage { override val title = l10n("用户体验改进计划") }
    data object About : SettingsPage { override val title = l10n("关于") }
}

internal fun resolveSettingsNavPage(rawSection: String?, isSignedIn: Boolean): SettingsPage? =
    when (rawSection?.trim()?.lowercase()) {
        "account" -> if (isSignedIn) SettingsPage.Account else null
        "providers", "models" -> if (isSignedIn) SettingsPage.Providers else null
        "cloudservices", "cloud-services", "drive", "previews" -> if (isSignedIn) SettingsPage.Drive else null
        "apps", "mcp" -> if (isSignedIn) SettingsPage.Apps else null
        "syncpin", "sync-pin", "pin" -> if (isSignedIn) SettingsPage.SyncPin else null
        "general", "appearance", "local" -> SettingsPage.General
        "notifications", "alerts", "push" -> SettingsPage.Notifications
        "advanced", "encryption", "vault" -> SettingsPage.Encryption
        "telemetry", "improvement", "diagnostics" -> SettingsPage.Telemetry
        "about", "releases", "changelog" -> SettingsPage.About
        else -> null
    }

internal fun resolveSettingsSheetInitialStack(
    pendingSection: String?,
    isSignedIn: Boolean,
    debugInitialAbout: Boolean = false,
    debugInitialPage: String? = null,
): List<SettingsPage> {
    val mapped = resolveSettingsNavPage(pendingSection, isSignedIn = isSignedIn)
    return when {
        mapped != null -> listOf(SettingsPage.Root, mapped)
        debugInitialAbout -> listOf(SettingsPage.Root, SettingsPage.About)
        debugInitialPage == "general" -> listOf(SettingsPage.Root, SettingsPage.General)
        debugInitialPage == "liquid_glass" -> listOf(
            SettingsPage.Root,
            SettingsPage.General,
            SettingsPage.LiquidGlass,
        )
        debugInitialPage == "liquid_glass_more" -> listOf(
            SettingsPage.Root,
            SettingsPage.General,
            SettingsPage.LiquidGlass,
            SettingsPage.LiquidGlassMore,
        )
        debugInitialPage == "subagent_detail" -> listOf(
            SettingsPage.Root,
            SettingsPage.General,
            SettingsPage.SubagentDetail,
        )
        else -> listOf(SettingsPage.Root)
    }
}

private fun SettingsPage.providersTabAndPath(): Pair<String, String?>? = when (this) {
    SettingsPage.Providers -> "providers" to null
    SettingsPage.ProviderNewCustom -> "new-custom" to null
    is SettingsPage.ProviderEdit -> "edit" to profileId
    SettingsPage.SyncPin -> "syncPin" to null
    else -> null
}

/**
 * 1:1 Android counterpart to iOS `AccountSettingsSheet.swift`:
 * - Hierarchical Liquid Glass Settings sheet with smooth iOS push/pop stack navigation:
 *   Account Hero (`账号`), Group 1 `账号与云端` (`模型网关` WebView / `云端服务` / `授权应用` /
 *   `同步加密（PIN）` WebView), Group 2 `此应用` (`通用` -> `显示与亮度` + `聊天字体大小` +
 *   `新对话输入框位置` + `步骤展开程度` + `运行中发送方式`, `通知`, `高级`, `关于`), and centered
 *   `Agents Anywhere · <BuildConfig.VERSION_NAME>` footer.
 * - Preserves full Android Liquid Glass controls inside `通用 -> 显示与亮度`.
 */
@Composable
fun SettingsSheet(glass: GlassSettings, visible: Boolean) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    var privacyOpen by remember { mutableStateOf(false) }

    ModalSheet(
        visible = visible,
        onDismiss = { navigation.settingsOpen = false },
        allowsLarge = true,
        initialLarge = true,
    ) {
        val c = UIKit.colors
        val signedIn = workspace.authState as? AuthState.SignedIn
        val stack = rememberNavigationStack<SettingsPage>(SettingsPage.Root)
        // Initialize stack ONLY when the sheet opens (or debug flags change). Do NOT key on `pendingSettingsSection`
        // here, otherwise clearing `pendingSettingsSection = null` immediately re-triggers this effect and bounces
        // the stack straight back to `SettingsPage.Root`.
        LaunchedEffect(visible, navigation.debugSettingsInitialAbout, navigation.debugSettingsInitialPage) {
            if (visible) {
                val pendingSec = navigation.pendingSettingsSection
                if (pendingSec != null) {
                    navigation.pendingSettingsSection = null
                }
                val initial = resolveSettingsSheetInitialStack(
                    pendingSection = pendingSec,
                    isSignedIn = signedIn != null,
                    debugInitialAbout = navigation.debugSettingsInitialAbout,
                    debugInitialPage = navigation.debugSettingsInitialPage,
                )
                stack.reset(initial)
            }
        }
        // Handle subsequent `aa://settings/<section>` deep-link requests while the sheet is already open.
        // Clearing `pendingSettingsSection = null` safely early-returns on the recomposition without touching `stack`.
        LaunchedEffect(navigation.pendingSettingsSection) {
            val pendingSec = navigation.pendingSettingsSection ?: return@LaunchedEffect
            if (!visible) return@LaunchedEffect
            navigation.pendingSettingsSection = null
            val mapped = resolveSettingsNavPage(pendingSec, isSignedIn = signedIn != null)
            if (mapped != null) {
                stack.reset(SettingsPage.Root, mapped)
            } else {
                stack.reset(SettingsPage.Root)
            }
        }
        val currentPage = stack.current

        var driveQuota by remember(visible) { mutableStateOf<DriveQuotaResponse?>(null) }
        var driveQuotaSummary by remember(visible) { mutableStateOf<String?>(null) }
        var providersBridge by remember { mutableStateOf<NativeWebViewBridge?>(null) }

        DisposableEffect(visible) {
            if (visible) {
                navigation.onSettingsWebNav = { tab, routePath, slotId ->
                    when (tab) {
                        "syncPin" -> {
                            stack.push(SettingsPage.SyncPin)
                            true
                        }
                        "new-custom" -> {
                            stack.push(SettingsPage.ProviderNewCustom)
                            true
                        }
                        "edit" -> {
                            if (!routePath.isNullOrBlank()) {
                                stack.push(
                                    SettingsPage.ProviderEdit(
                                        profileId = routePath,
                                        title = slotId?.takeIf { it.isNotBlank() } ?: l10n("编辑配置"),
                                    ),
                                )
                            }
                            true
                        }
                        "replace_edit" -> {
                            if (!routePath.isNullOrBlank()) {
                                val target = SettingsPage.ProviderEdit(
                                    profileId = routePath,
                                    title = slotId?.takeIf { it.isNotBlank() } ?: l10n("编辑配置"),
                                )
                                if (stack.current == SettingsPage.ProviderNewCustom) {
                                    stack.replaceTop(target)
                                } else {
                                    stack.push(target)
                                }
                            }
                            true
                        }
                        "pop" -> {
                            stack.pop()
                            true
                        }
                        else -> false
                    }
                }
            }
            onDispose {
                navigation.onSettingsWebNav = null
            }
        }

        DisposableEffect(Unit) {
            onDispose {
                navigation.onSettingsWebNav = null
                if (providersBridge != null) {
                    providersBridge = null
                    assembly.bridgeCoordinator.releaseSettingsSheetBridgeIfIdle()
                }
            }
        }

        LaunchedEffect(visible, signedIn) {
            if (!visible || signedIn == null) return@LaunchedEffect
            // Defer non-urgent background metadata refresh past the 380ms sheet entry spring so
            // network responses never trigger a mid-slide recomposition of `SettingsRootPage`.
            delay(380L)
            launch { workspace.ensureServerWebOriginLoaded(signedIn.serverUrl) }
            runCatching { settings.fetchDriveQuota() }.onSuccess { q ->
                driveQuota = q
                if (q.enabled) {
                    val used = formatFileSize(q.usedBytes)
                    driveQuotaSummary = if (q.quotaBytes > 0L) "$used / ${formatFileSize(q.quotaBytes)}" else used
                }
            }
        }

        fun isLiveBridgeRouteFor(page: SettingsPage): Boolean {
            val target = page.providersTabAndPath() ?: return false
            val active = providersBridge?.activeRoute ?: return false
            return active.kind == "providers" && active.tab == target.first && active.path == target.second
        }

        val isCurrentEditorPage = currentPage is SettingsPage.ProviderNewCustom || currentPage is SettingsPage.ProviderEdit
        val liveEditorActions: List<NativeBarAction> = remember(
            currentPage,
            isCurrentEditorPage,
            providersBridge?.activeRoute,
            providersBridge?.barActions,
        ) {
            if (isCurrentEditorPage && isLiveBridgeRouteFor(currentPage)) providersBridge?.barActions.orEmpty() else emptyList()
        }

        val editorTrailingContent: (@Composable () -> Unit)? = if (liveEditorActions.isNotEmpty() && providersBridge != null) {
            {
                val bridge = providersBridge!!
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    for (act in liveEditorActions) {
                        if (act.id == "profile.save") {
                            GlassButton(
                                title = act.label,
                                prominent = true,
                                enabled = act.disabled != true,
                                font = UIKitFonts.subheadline,
                                height = UIKitMetrics.toolbarButtonDiameter,
                                onClick = { bridge.triggerAction(act.id) },
                            )
                        } else {
                            GlassButton(
                                title = null,
                                symbol = act.symbol,
                                enabled = act.disabled != true,
                                height = UIKitMetrics.toolbarButtonDiameter,
                                onClick = { bridge.triggerAction(act.id) },
                            )
                        }
                    }
                }
            }
        } else {
            null
        }

        SheetNavigationStack(
            stack = stack,
            onClose = { navigation.settingsOpen = false },
            modifier = Modifier.fillMaxWidth().weight(1f),
            trailingContent = editorTrailingContent,
        ) { page ->
            if (page == SettingsPage.Root) {
                SheetLargeTitleHeader(title = page.title, showCloseButton = false)
            } else if (page != SettingsPage.LiquidGlass) {
                val liveForPage = isLiveBridgeRouteFor(page)
                val isEditorPage = page is SettingsPage.ProviderNewCustom || page is SettingsPage.ProviderEdit
                val resolvedTitle = if (liveForPage && isEditorPage) {
                    providersBridge?.barTitle?.takeIf { it.isNotBlank() } ?: page.title
                } else {
                    page.title
                }
                val resolvedSubtitle = if (liveForPage && isEditorPage) {
                    providersBridge?.barSubtitle?.takeIf { it.isNotBlank() }
                } else {
                    null
                }
                val trailingClearance = when {
                    !isEditorPage -> 72.dp
                    liveEditorActions.size >= 2 -> 156.dp
                    liveEditorActions.size == 1 -> 104.dp
                    else -> 72.dp
                }
                SheetSubpageHeader(
                    title = resolvedTitle,
                    onBack = { stack.pop() },
                    subtitle = resolvedSubtitle,
                    trailingClearance = trailingClearance,
                )
            }
            when (page) {
                SettingsPage.Root -> SettingsRootPage(
                    signedIn = signedIn,
                    driveQuotaSummary = driveQuotaSummary,
                    onNavigate = { stack.push(it) },
                )

                SettingsPage.Account -> SettingsAccountPage(
                    signedIn = signedIn,
                    onSignedOut = { navigation.settingsOpen = false },
                )

                SettingsPage.Providers -> SettingsProvidersWebPage(
                    sheetBridge = providersBridge,
                    onBridgeAcquired = { providersBridge = it },
                    tab = "providers",
                )

                SettingsPage.ProviderNewCustom -> SettingsProvidersWebPage(
                    sheetBridge = providersBridge,
                    onBridgeAcquired = { providersBridge = it },
                    tab = "new-custom",
                )

                is SettingsPage.ProviderEdit -> SettingsProvidersWebPage(
                    sheetBridge = providersBridge,
                    onBridgeAcquired = { providersBridge = it },
                    tab = "edit",
                    path = page.profileId,
                )

                SettingsPage.SyncPin -> SettingsProvidersWebPage(
                    sheetBridge = providersBridge,
                    onBridgeAcquired = { providersBridge = it },
                    tab = "syncPin",
                )

                SettingsPage.Drive -> SettingsDrivePage(
                    initialQuota = driveQuota,
                    onOpenDrive = {
                        navigation.settingsOpen = false
                        navigation.openDrive("/")
                    },
                )

                SettingsPage.Apps -> SettingsAuthorizedAppsPage()

                SettingsPage.General -> SettingsGeneralPage(
                    glass = glass,
                    onNavigate = { stack.push(it) },
                )

                SettingsPage.Appearance -> SettingsAppearancePage()

                SettingsPage.LiquidGlass -> SettingsLiquidGlassPage(
                    glass = glass,
                    onBack = { stack.pop() },
                    onOpenMore = { stack.push(SettingsPage.LiquidGlassMore) },
                )

                SettingsPage.LiquidGlassMore -> SettingsLiquidGlassMorePage(glass = glass)

                SettingsPage.ChatFontSize -> SettingsChatFontSizePage()

                SettingsPage.NewSessionComposer -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("auto", l10n("自动"), l10n("手机窄屏停靠底部，平板或折叠屏展开时居中显示。")),
                        Triple("center", l10n("居中"), l10n("输入框始终居中显示在「新对话」标题下方。")),
                        Triple("bottom", l10n("底部"), l10n("输入框始终停靠在屏幕底部，便于单手拇指操作。")),
                    ),
                    selected = settings.composerPlacement,
                    onSelect = { settings.updateComposerPlacement(it) },
                )

                SettingsPage.ChatDetail -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("minimal", l10n("极简"), l10n("仅保留最终回复，折叠全部工具与思考步骤。")),
                        Triple("compact", l10n("紧凑"), l10n("已完成轮次单行紧凑展示，点按展开工具详情。")),
                        Triple("normal", l10n("标准"), l10n("运行中展开实时步骤，完成后折叠为摘要。")),
                        Triple("verbose", l10n("详细"), l10n("始终完整展开思考过程、差异对比和工具输出。")),
                    ),
                    selected = settings.chatDetail,
                    footer = l10n("控制主对话步骤组和工具详情的默认展开层级；手动展开或收起过的步骤会保留你的选择。"),
                    onSelect = { settings.updateChatDetail(it) },
                )

                SettingsPage.SubagentDetail -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("minimal", l10n("极简"), l10n("仅保留子代理最终回复，折叠全部工具与思考步骤。")),
                        Triple("compact", l10n("紧凑"), l10n("已完成轮次单行紧凑展示，点按展开工具详情。")),
                        Triple("normal", l10n("标准"), l10n("运行中展开实时步骤，完成后折叠为摘要。")),
                        Triple("verbose", l10n("详细"), l10n("始终完整展开思考过程、差异对比和工具输出。")),
                    ),
                    selected = settings.subagentDetail,
                    footer = l10n("在工作区面板查看子代理时，步骤默认展开多少（默认「详细」，与主对话独立）；手动展开或收起过的步骤会保留你的选择。"),
                    onSelect = { settings.updateSubagentDetail(it) },
                )

                SettingsPage.SendWhileRunning -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("queue", l10n("排队发送"), l10n("Agent 正在回复时发送的消息先进入队列，按顺序执行。")),
                        Triple("steer", l10n("插话引导"), l10n("若 Agent 支持插话，发送后立即引导当前轮次调整方向。")),
                    ),
                    selected = settings.sendWhileRunning,
                    onSelect = { settings.updateSendWhileRunning(it) },
                )

                SettingsPage.Notifications -> NotificationsSettingsPage()

                SettingsPage.Encryption -> SettingsEncryptionPage()

                SettingsPage.Telemetry -> SettingsTelemetryPage()

                SettingsPage.About -> SettingsAboutPage(
                    onOpenPrivacy = { privacyOpen = true },
                )
            }
        }
    }

    PrivacyPolicySheet(visible = privacyOpen, onDismiss = { privacyOpen = false })
}

// ── Root Page (`AccountSettingsSheet.swift:166-260`) ──

@Composable
private fun SettingsRootPage(
    signedIn: AuthState.SignedIn?,
    driveQuotaSummary: String?,
    onNavigate: (SettingsPage) -> Unit,
) {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    val context = LocalContext.current
    val trustedCount = remember(workspace.trustStoreRevision) { kernel.trustStore.all().size }
    var notifGranted by remember { mutableStateOf(true) }
    LaunchedEffect(settings.pushState) {
        notifGranted = kernel.peripherals.notification.permissionState().canDeliverAlerts
    }
    val availability = settings.pushState.availability(
        userEnabled = settings.pushEnabled && settings.privacyConsented,
        osPermissionGranted = notifGranted,
    )
    val pushShort = resolveNotificationsRootBadge(
        pushEnabled = settings.pushEnabled,
        liveUpdatesEnabled = settings.liveUpdatesEnabled,
        isSignedInCloud = workspace.isSignedInCloud,
        availability = availability,
    )

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        // Standalone Account Hero Card
        if (signedIn != null) {
            val host = remember(signedIn.serverUrl) {
                runCatching { URI(signedIn.serverUrl).host }.getOrNull().orEmpty()
            }
            val heroSubtitle = listOfNotNull(
                host.takeIf { it.isNotBlank() } ?: if (signedIn.user.isAdmin == true) l10n("管理员") else l10n("成员"),
                signedIn.user.plan?.takeIf { it.isNotBlank() }?.uppercase(),
            ).joinToString(" · ")

            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .pressable(Press.Dim) { onNavigate(SettingsPage.Account) }
                    .padding(horizontal = 18.dp, vertical = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                AccountAvatar(
                    name = signedIn.user.label,
                    size = 54.dp,
                    avatarUrl = workspace.currentUserAvatarUrl,
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    UIKitText(signedIn.user.label, font = UIKitFonts.title3, weight = 700, color = c.label, maxLines = 1)
                    signedIn.user.email?.takeIf { it.isNotBlank() }?.let { email ->
                        UIKitText(email, font = UIKitFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
                    }
                    if (heroSubtitle.isNotBlank()) {
                        UIKitText(heroSubtitle, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                    }
                }
                UIKitSymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
            }

            // Group 1: 账号与云端
            GroupedSection(header = l10n("账号与云端")) {
                GroupedNavigationRow(l10n("模型网关"), "Layers", onClick = { onNavigate(SettingsPage.Providers) })
                GroupedDivider()
                GroupedNavigationRow(l10n("云端服务"), "Cloud", value = driveQuotaSummary, onClick = { onNavigate(SettingsPage.Drive) })
                GroupedDivider()
                GroupedNavigationRow(l10n("授权应用"), "KeyRound", onClick = { onNavigate(SettingsPage.Apps) })
                GroupedDivider()
                GroupedNavigationRow(l10n("同步加密（PIN）"), "Lock", onClick = { onNavigate(SettingsPage.SyncPin) })
            }
        } else {
            // Single-host LAN-only top hero card (1:1 `docs/v3/lan-mode-spec.md` §7.3):
            // Primary host name -> stacked Prominent「设备设置」+ Secondary「断开连接」G2 Liquid Glass buttons -> helper note.
            val primaryHost = workspace.primaryLanHost
            val primaryHostName = primaryHost?.let { assembly.deviceTopology.resolveDeviceName(it.peerDeviceId) } ?: l10n("局域网设备")
            var confirmLanDisconnect by remember { mutableStateOf(false) }
            val hostOnline = primaryHost?.let {
                workspace.devices.firstOrNull { d -> d.id == it.peerDeviceId }?.presence == "online"
            } ?: false
            val hostColor = primaryHost?.let {
                semanticDeviceColor(it.peerDeviceId, assembly.deviceTopology.resolveDeviceColor(it.peerDeviceId))
            } ?: c.label
            Column(
                Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard)
                        .padding(18.dp),
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Box(Modifier.size(40.dp)) {
                            Box(
                                Modifier
                                    .fillMaxSize()
                                    .clip(CircleShape)
                                    .background(c.groupedFill),
                                contentAlignment = Alignment.Center,
                            ) {
                                UIKitSymbol("Wifi", size = 18.dp, tint = if (hostOnline) c.label else c.secondaryLabel)
                            }
                            Box(
                                Modifier
                                    .align(Alignment.BottomEnd)
                                    .size(11.dp)
                                    .clip(CircleShape)
                                    .background(c.sheetCard)
                                    .padding(1.8.dp)
                                    .clip(CircleShape)
                                    .background(if (hostOnline) hostColor else c.secondaryLabel.copy(alpha = 0.45f)),
                            )
                        }
                        UIKitText(
                            primaryHostName,
                            font = UIKitFonts.title3,
                            weight = 700,
                            color = c.label,
                            maxLines = 1,
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Column(
                        Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        GlassButton(
                            title = l10n("设备设置"),
                            symbol = "Settings2",
                            prominent = true,
                            enabled = primaryHost != null,
                            height = 44.dp,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                val target = primaryHost ?: return@GlassButton
                                navigation.settingsOpen = false
                                navigation.openDeviceSettings(target.peerDeviceId, null)
                            },
                        )
                        GlassButton(
                            title = l10n("断开连接"),
                            symbol = "WifiOff",
                            prominent = false,
                            destructive = true,
                            height = 44.dp,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { confirmLanDisconnect = true },
                        )
                    }
                }
                if (confirmLanDisconnect) {
                    GlassConfirmDialog(
                        title = l10n("断开与「{0}」的连接？", primaryHostName),
                        message = l10n("将断开与这台电脑的局域网加密连接并返回登录页。不会删除电脑上的项目和对话。"),
                        confirmLabel = l10n("断开连接"),
                        destructive = true,
                        onDismiss = { confirmLanDisconnect = false },
                        onConfirm = {
                            confirmLanDisconnect = false
                            assembly.lanUiActions.disconnectLanAndReturnToSignIn()
                        },
                    )
                }
                UIKitText(
                    l10n("若要登录账号或连接其他设备使用，请先断开此设备的连接。"),
                    font = UIKitFonts.footnote,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 6.dp),
                )
            }
        }

        // Group 2: 此应用
        GroupedSection(header = l10n("此应用")) {
            GroupedNavigationRow(l10n("通用"), "SlidersHorizontal", onClick = { onNavigate(SettingsPage.General) })
            GroupedDivider()
            GroupedNavigationRow(l10n("通知与后台"), "Bell", value = pushShort, onClick = { onNavigate(SettingsPage.Notifications) })
            GroupedDivider()
            GroupedNavigationRow(
                l10n("高级"),
                "Wrench",
                value = if (trustedCount > 0) l10n("{0} 台已批准", trustedCount) else null,
                onClick = { onNavigate(SettingsPage.Encryption) },
            )
            GroupedDivider()
            GroupedNavigationRow(
                l10n("帮助中心"),
                "CircleHelp",
                trailingSymbol = "ArrowUpRight",
                onClick = {
                    val helpUrl = workspace.resolveHelpCenterUrl()
                    if (!SystemBrowserLauncher.open(context, helpUrl)) {
                        assembly.bridgeCoordinator.copyToClipboard(helpUrl)
                        navigation.showToast(l10n("未找到可用浏览器，已复制帮助中心链接"))
                    }
                },
            )
            GroupedDivider()
            val update = assembly.appUpdateCoordinator.appUpdateState
            val (aboutValue, aboutValueColor) = when {
                !update.latestVersion.isNullOrBlank() && update.status == AppUpdateStatus.READY ->
                    l10n("可安装更新") to c.green
                !update.latestVersion.isNullOrBlank() && (
                    update.status == AppUpdateStatus.DOWNLOADING ||
                        update.status == AppUpdateStatus.VERIFYING ||
                        update.status == AppUpdateStatus.INSTALLING ||
                        (update.status == AppUpdateStatus.AVAILABLE && !update.isIgnored)
                ) ->
                    l10n("有新版本") to c.orange
                else ->
                    BuildConfig.VERSION_NAME to c.secondaryLabel
            }
            GroupedNavigationRow(
                title = l10n("关于"),
                symbol = "Info",
                value = aboutValue,
                valueColor = aboutValueColor,
                onClick = { onNavigate(SettingsPage.About) },
            )
        }

        GroupedSection {
            SettingsTelemetryInlineRow()
        }

        UIKitText(
            "${AppChannelConfig.current.appName} · ${BuildConfig.VERSION_NAME}",
            font = UIKitFonts.footnote,
            color = c.secondaryLabel,
            tabularNums = true,
            align = TextAlign.Center,
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 20.dp),
        )
    }
}

// ── Account Subpage ──

@Composable
private fun SettingsAccountPage(
    signedIn: AuthState.SignedIn?,
    onSignedOut: () -> Unit,
) {
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val scope = rememberCoroutineScope()
    val surfaceState = LocalSurfaceState.current
    var refreshing by remember { mutableStateOf(false) }
    var confirmSignOut by remember { mutableStateOf(false) }

    // Match iOS `AccountSettingsSheet`: refresh upstream OIDC profile/avatar whenever Account opens,
    // waiting until the push spring settles so network commits never interrupt tail frames.
    LaunchedEffect(signedIn?.user?.id, surfaceState) {
        if (signedIn != null) {
            surfaceState.awaitActive()
            workspace.syncAccountProfile(force = true)
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        if (signedIn != null) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(20.dp))
                    .background(c.sheetCard)
                    .padding(vertical = 22.dp, horizontal = 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AccountAvatar(
                    name = signedIn.user.label,
                    size = 60.dp,
                    avatarUrl = workspace.currentUserAvatarUrl,
                )
                UIKitText(signedIn.user.label, font = UIKitFonts.title3, weight = 600, color = c.label, maxLines = 1)
                signedIn.user.email?.takeIf { it.isNotBlank() }?.let {
                    UIKitText(it, font = UIKitFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
                }
            }

            GroupedSection(header = l10n("账号信息")) {
                GroupedValueRow(l10n("服务器"), signedIn.serverUrl, mono = true)
                GroupedDivider(indent = 16.dp)
                GroupedValueRow(l10n("角色"), if (signedIn.user.isAdmin == true) l10n("管理员") else l10n("成员"))
                signedIn.user.plan?.takeIf { it.isNotBlank() }?.let { plan ->
                    GroupedDivider(indent = 16.dp)
                    GroupedValueRow(l10n("订阅套餐"), plan.uppercase())
                }
            }

            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(20.dp))
                    .background(c.sheetCard),
            ) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim, enabled = !refreshing) {
                            refreshing = true
                            scope.launch {
                                dev.agentsanywhere.v3.design.AvatarImageCache.clearFailureCooldown()
                                runCatching { kernel.auth.refreshProfile(force = true) }
                                    .onSuccess { navigation.showToast(l10n("已刷新账号信息"), "success") }
                                    .onFailure {
                                        if (it is CancellationException) throw it
                                        navigation.showToast(it.message ?: l10n("刷新失败"), "danger")
                                    }
                                refreshing = false
                            }
                        }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                        if (refreshing) UIKitSpinner(16.dp) else UIKitSymbol("RefreshCw", size = 18.dp, tint = c.secondaryLabel)
                    }
                    UIKitText(l10n("刷新账号信息"), font = UIKitFonts.body, color = c.label)
                }
                GroupedDivider()
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim) { confirmSignOut = true }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                        UIKitSymbol("LogOut", size = 18.dp, tint = c.red)
                    }
                    UIKitText(l10n("退出登录"), font = UIKitFonts.body, color = c.red)
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }

    if (confirmSignOut) {
        GlassConfirmDialog(
            title = l10n("退出当前账号？"),
            message = l10n("退出后将清除本机登录状态。你的电脑代码和历史对话不会受影响，随时可以重新登录。"),
            confirmLabel = l10n("退出登录"),
            destructive = true,
            onDismiss = { confirmSignOut = false },
            onConfirm = {
                confirmSignOut = false
                onSignedOut()
                workspace.signOut()
            },
        )
    }
}

// ── Embedded Providers & Sync PIN WebView Subpage (`chrome.route.kind == "providers"`) ──

@Composable
private fun SettingsProvidersWebPage(
    sheetBridge: NativeWebViewBridge?,
    onBridgeAcquired: (NativeWebViewBridge) -> Unit,
    tab: String,
    path: String? = null,
) {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val deferredBridge = if (sheetBridge == null) rememberDeferredSheetBridge("settings_providers") else null
    LaunchedEffect(deferredBridge) {
        if (deferredBridge != null && sheetBridge == null) {
            onBridgeAcquired(deferredBridge)
        }
    }
    val activeBridge = sheetBridge ?: deferredBridge
    if (activeBridge == null) {
        Box(Modifier.fillMaxSize().background(UIKit.colors.sheetBackgroundOpaque))
        return
    }
    val dark = LocalDark.current
    val config = LocalConfiguration.current

    LaunchedEffect(activeBridge, dark, config.fontScale, activeBridge.isReady) {
        activeBridge.setTheme(
            dark = dark,
            topDp = 0f,
            bottomDp = 0f,
            fontScale = NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
            reduceMotion = false,
            highContrast = false,
        )
        if (activeBridge.isReady) activeBridge.setSafeTop(0f)
    }

    LaunchedEffect(activeBridge, tab, path) {
        activeBridge.navigate(
            BridgeRoute(
                kind = "providers",
                tab = tab,
                path = path,
                userId = kernel.auth.currentUser?.id,
                devices = assembly.bridgeCoordinator.devicesJsonForBridge(),
            ),
        )
    }

    WebViewHost(
        bridge = activeBridge,
        owner = "settings_providers:$tab:${path.orEmpty()}",
        modifier = Modifier.fillMaxSize(),
    )
}

// ── Drive Quota Subpage ──

@Composable
private fun SettingsDrivePage(
    initialQuota: DriveQuotaResponse?,
    onOpenDrive: () -> Unit,
) {
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    val surfaceState = LocalSurfaceState.current
    var quota by remember { mutableStateOf(initialQuota) }
    var loading by remember { mutableStateOf(initialQuota == null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        if (quota == null) {
            loading = true
            val res = runCatching { settings.fetchDriveQuota() }
            res.exceptionOrNull()?.let { if (it is CancellationException) throw it }
            surfaceState.awaitActive()
            res
                .onSuccess { quota = it; error = null }
                .onFailure { error = it.message ?: l10n("无法获取云盘配额") }
            loading = false
        }
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        GroupedSection(header = l10n("云盘存储")) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                when {
                    loading -> Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        UIKitSpinner(16.dp)
                        UIKitText(l10n("正在获取云盘用量…"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                    }
                    error != null -> UIKitText(error.orEmpty(), font = UIKitFonts.subheadline, color = c.red)
                    quota != null && !quota!!.enabled -> UIKitText(l10n("当前服务器未启用云盘服务。"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                    quota != null -> {
                        val q = quota!!
                        val frac = if (q.quotaBytes > 0L) (q.usedBytes.toDouble() / q.quotaBytes.toDouble()).toFloat().coerceIn(0f, 1f) else 0f
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            UIKitText(l10n("已使用空间"), font = UIKitFonts.body, color = c.label)
                            UIKitText(
                                if (q.quotaBytes > 0L) "${formatFileSize(q.usedBytes)} / ${formatFileSize(q.quotaBytes)}" else formatFileSize(q.usedBytes),
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                                mono = true,
                            )
                        }
                        if (q.quotaBytes > 0L) {
                            GlassProgressBar(
                                progress = frac.coerceAtLeast(0.02f),
                                indicatorColor = if (frac >= 0.9f) c.red else c.label.copy(alpha = 0.78f),
                            )
                        }
                    }
                }
            }
        }

        GlassButton(
            title = l10n("打开云盘"),
            symbol = "Cloud",
            prominent = true,
            modifier = Modifier.fillMaxWidth(),
            onClick = onOpenDrive,
        )
    }
}

// ── Authorized MCP Apps Subpage ──

@Composable
private fun SettingsAuthorizedAppsPage() {
    val navigation = LocalNavigationStore.current
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    val scope = rememberCoroutineScope()
    val surfaceState = LocalSurfaceState.current
    var grants by remember { mutableStateOf<List<McpGrantItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        loading = true
        val res = runCatching { settings.listMcpGrants() }
        res.exceptionOrNull()?.let { if (it is CancellationException) throw it }
        surfaceState.awaitActive()
        res
            .onSuccess { grants = it; error = null }
            .onFailure { error = it.message ?: l10n("无法读取授权应用") }
        loading = false
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        GroupedSection(header = l10n("已授权的外部应用")) {
            when {
                loading -> Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    UIKitSpinner(16.dp)
                    UIKitText(l10n("正在加载授权列表…"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                }
                error != null -> UIKitText(error.orEmpty(), font = UIKitFonts.subheadline, color = c.red, modifier = Modifier.padding(16.dp))
                grants.isEmpty() -> UIKitText(l10n("暂无已授权的外部应用。"), font = UIKitFonts.subheadline, color = c.secondaryLabel, modifier = Modifier.padding(16.dp))
                else -> grants.forEachIndexed { idx, g ->
                    if (idx > 0) GroupedDivider(indent = 16.dp)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            UIKitText(g.clientName.ifBlank { g.clientId }, font = UIKitFonts.body, color = c.label, maxLines = 1)
                            val scopeLabel = OAuthScopeFormatter.formatScopesZh(g.scopes)
                            val dateLabel = g.createdAt.take(10).takeIf { it.isNotBlank() }
                            val sub = listOfNotNull(scopeLabel, dateLabel).joinToString(" · ")
                            if (sub.isNotBlank()) UIKitText(sub, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                        }
                        var confirmingRevoke by remember(g.id) { mutableStateOf(false) }
                        var revoking by remember(g.id) { mutableStateOf(false) }
                        UIKitText(
                            l10n("撤销"),
                            font = UIKitFonts.subheadline,
                            color = c.red,
                            modifier = Modifier
                                .pressable(Press.Dim, enabled = !revoking) { confirmingRevoke = true }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                        if (confirmingRevoke) {
                            val appLabel = g.clientName.ifBlank { l10n("此应用") }
                            GlassConfirmDialog(
                                title = l10n("撤销「{0}」的授权？", appLabel),
                                message = l10n("撤销后，该应用将无法继续访问你的账号与设备。你的电脑代码和历史对话不会受影响。"),
                                confirmLabel = l10n("撤销授权"),
                                destructive = true,
                                busy = revoking,
                                onDismiss = { if (!revoking) confirmingRevoke = false },
                                onConfirm = {
                                    if (revoking) return@GlassConfirmDialog
                                    revoking = true
                                    scope.launch {
                                        runCatching { settings.revokeMcpGrant(g.id) }
                                            .onSuccess {
                                                confirmingRevoke = false
                                                grants = grants.filterNot { it.id == g.id }
                                                navigation.showToast(l10n("已撤销授权"), "success")
                                            }
                                            .onFailure {
                                                if (it is CancellationException) throw it
                                                navigation.showToast(l10n("撤销授权失败，请稍后重试"), "danger")
                                            }
                                        revoking = false
                                    }
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

// ── General Subpage (`AccountSettingsSheet.swift:447`) ──

@Composable
private fun SettingsGeneralPage(
    glass: GlassSettings,
    onNavigate: (SettingsPage) -> Unit,
) {
    val settings = LocalSettingsStore.current
    val appearanceLabel = when (settings.appearance) {
        "light" -> l10n("浅色")
        "dark" -> l10n("深色")
        else -> l10n("自动")
    }
    val glassSummary = when {
        !glass.supported -> l10n("仅实色")
        !glass.enabled -> l10n("已关闭")
        glass.powerSave && !glass.ignorePowerSaver -> l10n("省电暂停")
        glass.isDefaultFrost -> l10n("已开启 · 默认")
        else -> l10n("已开启 · {0} ({1}%)", glass.localizedFrostDescription(), (glass.frost * 100).roundToInt())
    }
    val fontSizeLabel = when (settings.chatFontSize) {
        "small" -> l10n("偏小 · 88%")
        "large" -> l10n("偏大 · 112%")
        "extraLarge", "xl" -> l10n("较大 · 124%")
        "huge" -> l10n("特大 · 138%")
        else -> l10n("标准 · 100%")
    }
    val placementLabel = when (settings.composerPlacement) {
        "center" -> l10n("居中")
        "bottom" -> l10n("底部")
        else -> l10n("自动")
    }
    val detailLabel = when (settings.chatDetail) {
        "minimal" -> l10n("极简")
        "compact" -> l10n("紧凑")
        "verbose" -> l10n("详细")
        else -> l10n("标准")
    }
    val subagentDetailLabel = when (settings.subagentDetail) {
        "minimal" -> l10n("极简")
        "compact" -> l10n("紧凑")
        "normal" -> l10n("标准")
        else -> l10n("详细")
    }
    val haptics = LocalHapticFeedback.current
    val surfaceState = LocalSurfaceState.current
    val sendRunningLabel = if (settings.sendWhileRunning == "steer") l10n("插话引导") else l10n("排队发送")

    // Pre-warm the Liquid Glass showcase backdrops off the UI thread once `通用` settles so the
    // first tap into `液态玻璃` enters with both bitmaps ready in RAM.
    LaunchedEffect(surfaceState) {
        surfaceState.awaitActive()
        LiquidGlassArtworkCache.warmUp()
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        GroupedSection(header = l10n("显示与外观")) {
            GroupedNavigationRow(l10n("显示与亮度"), "SunMoon", value = appearanceLabel, onClick = { onNavigate(SettingsPage.Appearance) })
            GroupedDivider()
            GroupedNavigationRow(l10n("液态玻璃"), "Sparkles", value = glassSummary, onClick = { onNavigate(SettingsPage.LiquidGlass) })
            GroupedDivider()
            GroupedNavigationRow(l10n("聊天字体大小"), "ALargeSmall", value = fontSizeLabel, onClick = { onNavigate(SettingsPage.ChatFontSize) })
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("列表弹性回弹"),
                subtitle = if (glass.overscrollBounce) {
                    l10n("列表滑到边缘时提供弹性阻力与回弹")
                } else {
                    l10n("已关闭，列表到达边界时直接停住")
                },
                checked = glass.overscrollBounce,
                onCheckedChange = {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    glass.updateOverscrollBounce(it)
                },
            )
        }

        GroupedSection(header = l10n("对话与工作台")) {
            GroupedNavigationRow(l10n("新对话输入框位置"), "MessageSquareText", value = placementLabel, onClick = { onNavigate(SettingsPage.NewSessionComposer) })
            GroupedDivider()
            GroupedNavigationRow(l10n("步骤展开程度"), "SlidersHorizontal", value = detailLabel, onClick = { onNavigate(SettingsPage.ChatDetail) })
            GroupedDivider()
            GroupedNavigationRow(l10n("侧栏子代理展开程度"), "GitBranch", value = subagentDetailLabel, onClick = { onNavigate(SettingsPage.SubagentDetail) })
            GroupedDivider()
            GroupedNavigationRow(l10n("运行中发送方式"), "Zap", value = sendRunningLabel, onClick = { onNavigate(SettingsPage.SendWhileRunning) })
        }
    }
}

// ── Appearance Subpage (`AccountSettingsSheet.swift:529`) ──

@Composable
private fun SettingsAppearancePage() {
    val settings = LocalSettingsStore.current
    val systemDark = isSystemInDarkTheme()
    val haptics = LocalHapticFeedback.current
    val isAutomatic = settings.appearance == "system"
    val effectiveDark = when (settings.appearance) {
        "dark" -> true
        "light" -> false
        else -> systemDark
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        GroupedSection(header = l10n("外观")) {
            // Side-by-side miniature device preview tiles matching `AppearanceDevicePreviewTile`
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 16.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
            ) {
                AppearancePreviewTile(
                    title = l10n("浅色"),
                    isDarkPreview = false,
                    selected = !effectiveDark,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        settings.updateAppearance("light")
                    },
                )
                AppearancePreviewTile(
                    title = l10n("深色"),
                    isDarkPreview = true,
                    selected = effectiveDark,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        settings.updateAppearance("dark")
                    },
                )
            }
            GroupedDivider(indent = 16.dp)
            GroupedToggleRow(
                title = l10n("自动跟随系统"),
                subtitle = if (isAutomatic) l10n("随系统浅色/深色外观自动切换") else l10n("已锁定为{0}外观", if (effectiveDark) l10n("深色") else l10n("浅色")),
                checked = isAutomatic,
                enabled = true,
                onCheckedChange = { auto ->
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    settings.updateAppearance(if (auto) "system" else if (systemDark) "dark" else "light")
                },
            )
        }
        Spacer(Modifier.height(16.dp))
    }
}

// ── Dedicated Android Liquid Glass Subpage (`设置 › 通用 › 液态玻璃`) ──

@Composable
private fun SettingsLiquidGlassPage(
    glass: GlassSettings,
    onBack: () -> Unit,
    onOpenMore: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val corners = LocalSheetCornerMetrics.current
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

    LiquidGlassShowcaseStage(
        glass = glass,
        topEdgeSafeInset = corners.buttonRowTopInset + 10.dp,
        bottomEdgeSafeInset = navBottom + 24.dp,
        topChrome = {
            SheetSubpageHeader(
                title = l10n("液态玻璃"),
                onBack = onBack,
            )
        },
        bottomChrome = {
            Column(
                Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp)
                    .padding(bottom = 16.dp),
            ) {
                GroupedSection(
                    footer = when {
                        !glass.supported -> l10n("当前系统版本不支持液态玻璃，已使用实色表面。")
                        glass.enabled -> l10n("偏「透明」更通透，偏「色调」更易读。")
                        else -> l10n("关闭后界面改用高对比实色表面。")
                    },
                ) {
                    if (glass.supported && glass.enabled) {
                        LiquidGlassIntensitySlider(
                            glass = glass,
                            showHeader = true,
                            showFootnote = false,
                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 14.dp),
                        )
                        GroupedDivider(indent = 18.dp)
                    }
                    GroupedToggleRow(
                        title = l10n("液态玻璃"),
                        checked = glass.enabled && glass.supported,
                        enabled = glass.supported,
                        onCheckedChange = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            glass.updateEnabled(it)
                        },
                    )
                    if (glass.supported) {
                        GroupedDivider(indent = 18.dp)
                        GroupedNavigationRow(
                            title = l10n("更多选项"),
                            onClick = onOpenMore,
                        )
                    }
                }
            }
        },
    )
}

@Composable
private fun SettingsLiquidGlassMorePage(glass: GlassSettings) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        GroupedSection(
            footer = l10n("在系统无障碍中开启「减少透明度」或关闭动画时，此应用会自动切换为高对比实色表面。"),
        ) {
            GroupedToggleRow(
                title = l10n("柔和边缘效果"),
                subtitle = l10n("顶栏与侧栏边缘柔和过渡，文字不生硬截断"),
                checked = glass.softEdge,
                enabled = true,
                onCheckedChange = {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    glass.updateSoftEdge(it)
                },
            )
            if (glass.enabled) {
                GroupedDivider(indent = 18.dp)
                GroupedToggleRow(
                    title = l10n("弹窗与菜单使用玻璃"),
                    subtitle = l10n("开启后实时模糊弹窗与菜单背景，关闭更流畅省电"),
                    checked = glass.sheetGlass,
                    enabled = true,
                    onCheckedChange = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        glass.updateSheetGlass(it)
                    },
                )
                GroupedDivider(indent = 18.dp)
                GroupedToggleRow(
                    title = l10n("省电模式下保持开启"),
                    subtitle = l10n("系统省电模式下默认暂停玻璃效果以省电"),
                    checked = glass.ignorePowerSaver,
                    enabled = true,
                    onCheckedChange = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        glass.updateIgnorePowerSaver(it)
                    },
                )
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun AppearancePreviewTile(
    title: String,
    isDarkPreview: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val host = UIKit.colors
    val p = if (isDarkPreview) UIKitDarkColors else UIKitLightColors
    Column(
        Modifier.pressable(Press.Dim, onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            Modifier
                .size(width = 96.dp, height = 152.dp)
                .scale(if (selected) 1.03f else 0.98f)
                .clip(continuousRect(18.dp))
                .background(p.background)
                .border(if (selected) 2.dp else 1.dp, if (selected) host.label else p.separator, continuousRect(18.dp))
                .padding(8.dp),
        ) {
            Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                Box(
                    Modifier
                        .align(Alignment.CenterHorizontally)
                        .size(width = 26.dp, height = 5.dp)
                        .clip(ContinuousCapsule)
                        .background(if (isDarkPreview) Color(0xFF292929) else Color(0xFF1F1F1F)),
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(10.dp).clip(CircleShape).background(p.groupedFill))
                        Box(Modifier.size(width = 30.dp, height = 4.dp).clip(continuousRect(2.dp)).background(p.label.copy(alpha = 0.8f)))
                    }
                    Box(Modifier.size(width = 20.dp, height = 10.dp).clip(ContinuousCapsule).background(p.groupedFill))
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Box(Modifier.size(width = 48.dp, height = 15.dp).clip(continuousRect(6.dp)).background(p.sheetCard))
                }
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Box(Modifier.size(width = 62.dp, height = 4.dp).clip(continuousRect(2.dp)).background(p.label.copy(alpha = 0.85f)))
                    Box(Modifier.size(width = 48.dp, height = 4.dp).clip(continuousRect(2.dp)).background(p.secondaryLabel.copy(alpha = 0.65f)))
                    Box(Modifier.fillMaxWidth().height(16.dp).clip(continuousRect(5.dp)).background(p.sheetCard))
                }
                Spacer(Modifier.weight(1f))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(17.dp)
                        .clip(ContinuousCapsule)
                        .background(p.groupedFill)
                        .padding(horizontal = 5.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(7.dp).clip(CircleShape).background(p.secondaryLabel.copy(alpha = 0.45f)))
                    Box(Modifier.size(9.dp).clip(CircleShape).background(p.primaryControlBackground))
                }
            }
        }

        UIKitText(
            title,
            font = UIKitFonts.subheadline,
            weight = if (selected) 600 else 400,
            color = if (selected) host.label else host.secondaryLabel,
        )

        Box(
            Modifier
                .size(22.dp)
                .clip(CircleShape)
                .background(if (selected) host.primaryControlBackground else Color.Transparent)
                .border(1.5.dp, if (selected) host.primaryControlBackground else host.secondaryLabel.copy(alpha = 0.45f), CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) UIKitSymbol("Check", size = 12.dp, tint = host.primaryControlForeground)
        }
    }
}

// ── Chat Font Size Subpage (`AccountSettingsSheet.swift:735`) ──

@Composable
private fun SettingsChatFontSizePage() {
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    val mult = settings.chatFontScaleMultiplier
    val bodySize = UIKitFonts.body.size * mult
    val codeSize = 14f * mult

    val options = listOf(
        Triple("small", l10n("偏小"), "88%"),
        Triple("standard", l10n("标准"), "100%"),
        Triple("large", l10n("偏大"), "112%"),
        Triple("extraLarge", l10n("较大"), "124%"),
        Triple("huge", l10n("特大"), "138%"),
    )
    val normalizedSize = if (settings.chatFontSize == "xl") "extraLarge" else settings.chatFontSize
    val currentMeta = options.firstOrNull { it.first == normalizedSize } ?: options[1]

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        GroupedSection(header = l10n("效果预览")) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Box(
                        Modifier
                            .padding(start = 32.dp)
                            .clip(continuousRect(18.dp))
                            .background(c.groupedFill)
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                    ) {
                        UIKitText(
                            l10n("帮我检查今天的代码改动，并运行单元测试。"),
                            font = UIKitFont(bodySize, bodySize * 1.4f, 400),
                            color = c.label,
                        )
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    UIKitText(l10n("已完成检查，主要变化如下："), font = UIKitFont(bodySize, bodySize * 1.4f, 500), color = c.label)
                    UIKitText(l10n("1. 所有测试全部通过，可以安全合并到主分支。"), font = UIKitFont(bodySize, bodySize * 1.4f, 400), color = c.label.copy(alpha = 0.92f))
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(10.dp))
                            .background(c.background)
                            .border(0.75.dp, c.separator, continuousRect(10.dp))
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        UIKitText("./gradlew :core:test :app:assembleDebug", font = UIKitFont(codeSize, codeSize * 1.4f, 400), color = c.label, mono = true)
                    }
                }
            }
        }

        GroupedSection(header = l10n("聊天字号")) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    UIKitText(l10n("当前大小"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                    UIKitText("${currentMeta.second}（${currentMeta.third}）", font = UIKitFonts.subheadline, weight = 600, color = c.label)
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for ((key, label, _) in options) {
                        val selected = normalizedSize == key
                        Box(
                            Modifier
                                .weight(1f)
                                .clip(ContinuousCapsule)
                                .background(if (selected) c.primaryControlBackground else c.groupedFill)
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    settings.updateChatFontSize(key)
                                }
                                .padding(vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitText(
                                label,
                                font = UIKitFonts.caption,
                                weight = if (selected) 600 else 400,
                                color = if (selected) c.primaryControlForeground else c.secondaryLabel,
                            )
                        }
                    }
                }
                if (settings.chatFontSize != "standard") {
                    UIKitText(
                        l10n("恢复标准大小（100%）"),
                        font = UIKitFonts.subheadline,
                        weight = 500,
                        color = c.label,
                        align = TextAlign.Center,
                        modifier = Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim) { settings.updateChatFontSize("standard") }
                            .padding(vertical = 4.dp),
                    )
                }
            }
        }

        UIKitText(
            l10n("仅调节聊天对话内容的字号比例，并与系统「字体大小」动态叠加生效。"),
            font = UIKitFonts.footnote,
            color = c.secondaryLabel,
            modifier = Modifier.padding(horizontal = 12.dp),
        )
    }
}

// ── Choice List Subpage ──

@Composable
private fun SettingsChoiceListPage(
    options: List<Triple<String, String, String>>,
    selected: String,
    footer: String? = null,
    onSelect: (String) -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    InsetGroupedList(sectionSpacing = 12.dp) {
        GroupedSection(footer = footer) {
            options.forEachIndexed { idx, (key, title, desc) ->
                if (idx > 0) GroupedDivider(indent = 18.dp)
                GroupedCheckRow(
                    title = title,
                    subtitle = desc,
                    selected = key == selected,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onSelect(key)
                    },
                )
            }
        }
    }
}

// ── Notifications Subpage extracted to `NotificationsSettingsPage.kt` ──

// ── Encryption & Advanced Subpage ──

@Composable
private fun SettingsEncryptionPage() {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    val trusted = remember(workspace.trustStoreRevision) { kernel.trustStore.all() }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        GroupedSection(header = l10n("已配对加密设备（{0}）", trusted.size)) {
            if (trusted.isEmpty()) {
                UIKitText(l10n("还没有已配对的端到端加密设备。"), font = UIKitFonts.subheadline, color = c.secondaryLabel, modifier = Modifier.padding(16.dp))
            } else {
                trusted.forEachIndexed { idx, rec ->
                    if (idx > 0) GroupedDivider()
                    val displayLabel = DeviceSync.resolveTrustedDeviceLabel(rec, workspace.devices)
                    val liveDevice = workspace.devices.firstOrNull { it.id == rec.deviceId }
                    val isNormalDowngraded = liveDevice != null && assembly.deviceTopology.isDeviceNormalDowngraded(liveDevice)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        UIKitSymbol(
                            if (isNormalDowngraded) "ShieldAlert" else "Lock",
                            size = 17.dp,
                            tint = if (isNormalDowngraded) c.orange else c.green,
                        )
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            UIKitText(displayLabel, font = UIKitFonts.body, color = c.label, maxLines = 1)
                            if (isNormalDowngraded) {
                                UIKitText(
                                    l10n("已切回标准保护 · 已拦截"),
                                    font = UIKitFonts.caption,
                                    color = c.orange,
                                    maxLines = 1,
                                )
                            } else {
                                UIKitText(
                                    runCatching { SasCrypto.formatKeyFingerprint(rec.devicePub) }.getOrDefault(rec.devicePub),
                                    font = UIKitFonts.caption2,
                                    color = c.secondaryLabel,
                                    mono = true,
                                    maxLines = 1,
                                )
                            }
                        }
                        if (isNormalDowngraded) {
                            UIKitText(
                                l10n("更新信任"),
                                font = UIKitFonts.subheadline,
                                weight = 500,
                                color = c.orange,
                                modifier = Modifier.pressable(Press.Dim) { assembly.deviceTrust.requestNormalFallbackConfirm(rec.deviceId) },
                            )
                        }
                        UIKitText(
                            l10n("取消配对"),
                            font = UIKitFonts.subheadline,
                            color = c.red,
                            modifier = Modifier.pressable(Press.Dim) { assembly.deviceTrust.requestUnpairDeviceConfirm(rec.deviceId) },
                        )
                    }
                }
            }
        }

        GroupedSection(header = l10n("本地存储")) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .pressable(Press.Dim) {
                        settings.clearOfflineCache(workspace.cache) {
                            navigation.showToast(l10n("离线缓存已清空"))
                        }
                    }
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                    UIKitSymbol("Trash2", size = 18.dp, tint = c.secondaryLabel)
                }
                UIKitText(l10n("清空本地列表缓存"), font = UIKitFonts.body, color = c.label)
            }
        }
    }
}

// ── About Subpage ──

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SettingsAboutPage(
    onOpenPrivacy: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val c = UIKit.colors
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val update = assembly.appUpdateCoordinator.appUpdateState
    val currentClean = update.currentVersion.trim().removePrefix("v").removePrefix("V")
    val latestClean = update.latestVersion?.trim()?.removePrefix("v")?.removePrefix("V")

    val statusText = remember(
        update.status,
        latestClean,
        update.progressPercent,
        update.isIgnored,
        update.lastCheckedAtMs,
    ) {
        formatAboutUpdateStatus(update, latestClean)
    }

    val autoDownloadSubtitle = if (update.supportsInAppApkUpdate) {
        l10n("发现新版本时在后台自动下载，就绪后提醒安装")
    } else {
        val storeName = update.storeDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: l10n("应用商店")
        val lead = if (storeName.first().code < 128 && storeName.first().isLetterOrDigit()) " " else ""
        val trail = if (storeName.last().code < 128 && storeName.last().isLetterOrDigit()) " " else ""
        l10n("通过{0}{1}{2}安装，更新由商店统一管理", lead, storeName, trail)
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(20.dp))
                .background(c.sheetCard)
                .padding(vertical = 24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            AAWordmark(fontSize = 30f)
            UIKitText(
                if (AppChannelConfig.current.isAlpha) {
                    l10n("版本 {0} · Android v3 · Alpha", BuildConfig.VERSION_NAME)
                } else {
                    l10n("版本 {0} · Android v3", BuildConfig.VERSION_NAME)
                },
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
                tabularNums = true,
            )
        }

        GroupedSection(header = l10n("软件更新")) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        UIKitText(
                            text = l10n("当前版本 · v{0}", currentClean),
                            font = UIKitFonts.body,
                            color = c.label,
                            tabularNums = true,
                            maxLines = 1,
                        )
                        UIKitText(
                            text = statusText,
                            font = UIKitFonts.caption,
                            color = when (update.status) {
                                AppUpdateStatus.READY -> c.green
                                AppUpdateStatus.ERROR -> c.red
                                else -> c.secondaryLabel
                            },
                            tabularNums = true,
                            maxLines = 2,
                        )
                    }
                    if (update.isBusy) {
                        UIKitSpinner(size = 16.dp, color = c.secondaryLabel)
                    }
                }

                // Download progress bar
                if (
                    update.status == AppUpdateStatus.DOWNLOADING ||
                    update.status == AppUpdateStatus.VERIFYING ||
                    update.status == AppUpdateStatus.INSTALLING
                ) {
                    UpdateDownloadProgressCard(update = update, compact = true)
                }

                // Error alert
                val cleanErr = update.errorMessage?.trim()?.takeIf { it.isNotEmpty() }
                if (cleanErr != null) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(12.dp))
                            .background(c.red.copy(alpha = 0.10f))
                            .padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.Top,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        UIKitSymbol("CircleAlert", size = 15.dp, tint = c.red, modifier = Modifier.padding(top = 1.dp))
                        UIKitText(cleanErr, font = UIKitFonts.caption, color = c.red, modifier = Modifier.weight(1f))
                    }
                }

                // Update action pills
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    when {
                        !update.supportsInAppApkUpdate && !latestClean.isNullOrBlank() -> {
                            SettingsUpdatePill(
                                title = l10n("前往商店更新"),
                                symbol = "ArrowUpRight",
                                prominent = true,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    assembly.appUpdateCoordinator.openStoreUpdatePage(context)
                                },
                            )
                        }

                        update.status == AppUpdateStatus.READY -> {
                            SettingsUpdatePill(
                                title = l10n("立即安装"),
                                symbol = "RotateCcw",
                                prominent = true,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    assembly.appUpdateCoordinator.installAppUpdate(context)
                                },
                            )
                        }

                        update.status == AppUpdateStatus.DOWNLOADING -> {
                            SettingsUpdatePill(
                                title = l10n("停止下载"),
                                symbol = "X",
                                prominent = false,
                                outlined = true,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    assembly.appUpdateCoordinator.cancelAppUpdateDownload()
                                },
                            )
                        }

                        update.status == AppUpdateStatus.PACKAGE_UNAVAILABLE -> {
                            val releaseUrl = update.releasePageUrl?.takeIf { it.isNotBlank() }
                                ?: dev.agentsanywhere.v3.core.update.GitHubReleaseFeed.DEFAULT_RELEASES_WEB_URL
                            SettingsUpdatePill(
                                title = l10n("前往发布页面"),
                                symbol = "ArrowUpRight",
                                prominent = true,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    if (!SystemBrowserLauncher.open(context, releaseUrl)) {
                                        assembly.bridgeCoordinator.copyToClipboard(releaseUrl)
                                        navigation.showToast(l10n("未找到可用浏览器，已复制版本发布页链接"))
                                    }
                                },
                            )
                        }

                        !latestClean.isNullOrBlank() && update.hasVerifiedDirectApk && (
                            update.status == AppUpdateStatus.AVAILABLE ||
                                update.status == AppUpdateStatus.ERROR
                        ) -> {
                            SettingsUpdatePill(
                                title = l10n("立即下载"),
                                symbol = "ArrowDownToLine",
                                prominent = true,
                                enabled = !update.isBusy,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    assembly.appUpdateCoordinator.downloadAppUpdate()
                                },
                            )
                        }

                        else -> {
                            SettingsUpdatePill(
                                title = if (update.status == AppUpdateStatus.CHECKING) l10n("正在检查…") else l10n("检查更新"),
                                symbol = if (update.status == AppUpdateStatus.CHECKING) null else "RefreshCw",
                                prominent = false,
                                enabled = !update.isBusy,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    assembly.appUpdateCoordinator.checkForAppUpdates(manual = true)
                                },
                            )
                        }
                    }

                    if (!latestClean.isNullOrBlank()) {
                        SettingsUpdatePill(
                            title = l10n("查看更新详情"),
                            prominent = false,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                navigation.updateSheetOpen = true
                            },
                        )
                        if (!update.isBusy) {
                            SettingsUpdatePill(
                                title = l10n("检查更新"),
                                symbol = "RefreshCw",
                                prominent = false,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    assembly.appUpdateCoordinator.checkForAppUpdates(manual = true)
                                },
                            )
                        }
                    }
                }
            }

            GroupedDivider(indent = 16.dp)

            GroupedToggleRow(
                title = l10n("自动下载更新"),
                subtitle = autoDownloadSubtitle,
                checked = update.supportsInAppApkUpdate && update.autoDownload,
                enabled = update.supportsInAppApkUpdate && !update.isBusy,
                onCheckedChange = { assembly.appUpdateCoordinator.updateAutoDownload(it) },
            )

            if (!AppChannelConfig.current.isAlpha) {
                GroupedDivider(indent = 16.dp)

                GroupedToggleRow(
                    title = l10n("接收预览版更新"),
                    subtitle = l10n("抢先体验测试版新功能，稳定性可能不如正式版"),
                    checked = update.allowPrerelease,
                    enabled = update.status != AppUpdateStatus.VERIFYING &&
                        update.status != AppUpdateStatus.INSTALLING,
                    onCheckedChange = { assembly.appUpdateCoordinator.updateAllowPrerelease(it) },
                )
            }
        }

        GroupedSection(
            footer = l10n("本应用界面与正文使用小米科技有限责任公司（Xiaomi Inc.）的 MiSans 字体，遵循《MiSans 字体知识产权许可协议》。"),
        ) {
            GroupedNavigationRow(l10n("隐私政策与加密说明"), "ShieldCheck", onClick = onOpenPrivacy)
            GroupedDivider(indent = 18.dp)
            GroupedValueRow(l10n("界面字体"), "MiSans")
        }
    }
}

@Composable
private fun SettingsUpdatePill(
    title: String,
    symbol: String? = null,
    prominent: Boolean = false,
    @Suppress("UNUSED_PARAMETER") outlined: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    GlassButton(
        title = title,
        symbol = symbol,
        prominent = prominent,
        enabled = enabled,
        height = 36.dp,
        font = UIKitFonts.footnote,
        onClick = onClick,
    )
}

private val ABOUT_CHECK_TIME_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("MM-dd HH:mm", Locale.CHINA)

private fun formatLastCheckedAgo(epochMs: Long?): String? {
    val ts = epochMs?.takeIf { it > 0L } ?: return null
    val seconds = Duration.between(Instant.ofEpochMilli(ts), Instant.now()).seconds.coerceAtLeast(0L)
    return when {
        seconds < 60L -> l10n("刚刚")
        seconds < 3600L -> l10n("{0} 分钟前", (seconds + 30L) / 60L)
        seconds < 86_400L -> l10n("{0} 小时前", (seconds + 1800L) / 3600L)
        else -> Instant.ofEpochMilli(ts).atZone(ZoneId.systemDefault()).format(ABOUT_CHECK_TIME_FMT)
    }
}

internal fun formatAboutUpdateStatus(update: AppUpdateState, latestClean: String?): String {
    val lastChecked = formatLastCheckedAgo(update.lastCheckedAtMs)
    return when (update.status) {
        AppUpdateStatus.CHECKING -> l10n("正在检查更新…")
        AppUpdateStatus.READY -> if (!latestClean.isNullOrBlank()) l10n("新版本 v{0} 已准备就绪", latestClean) else l10n("更新已准备就绪")
        AppUpdateStatus.VERIFYING -> l10n("正在校验安装包…")
        AppUpdateStatus.INSTALLING -> l10n("正在打开系统安装程序…")
        AppUpdateStatus.DOWNLOADING -> {
            val ver = latestClean?.let { " v$it" }.orEmpty()
            val pct = update.progressPercent
            if (pct != null) l10n("正在下载{0}（{1}%）", ver, pct) else l10n("正在下载{0}…", ver)
        }
        AppUpdateStatus.AVAILABLE -> {
            val base = if (!latestClean.isNullOrBlank()) l10n("发现新版本 v{0}", latestClean) else l10n("发现新版本")
            if (update.isIgnored) l10n("{0}（已忽略提醒）", base) else base
        }
        AppUpdateStatus.PACKAGE_UNAVAILABLE ->
            if (!latestClean.isNullOrBlank()) l10n("发现新版本 v{0}，安装包暂不可用", latestClean)
            else l10n("发现新版本，安装包暂不可用")
        AppUpdateStatus.ERROR -> l10n("检查或下载未完成")
        AppUpdateStatus.UP_TO_DATE -> if (lastChecked != null) l10n("已是最新版本 · 上次检查：{0}", lastChecked) else l10n("已是最新版本")
        AppUpdateStatus.IDLE -> if (lastChecked != null) l10n("上次检查：{0}", lastChecked) else l10n("自动检查新版本更新")
    }
}
