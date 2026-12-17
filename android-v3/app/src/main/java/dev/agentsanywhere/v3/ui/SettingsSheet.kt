package dev.agentsanywhere.v3.ui

import android.Manifest
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.BuildConfig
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
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AADarkColors
import dev.agentsanywhere.v3.design.AAFont
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AALightColors
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASheetNavStack
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.AccountAvatar
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassMode
import dev.agentsanywhere.v3.design.GlassSettings
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalGlassFrost
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetLargeTitleHeader
import dev.agentsanywhere.v3.design.SheetSubpageHeader
import dev.agentsanywhere.v3.design.ContinuousCapsule
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.net.URI
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.roundToInt

private sealed interface SettingsPage {
    val title: String

    data object Root : SettingsPage { override val title = "设置" }
    data object Account : SettingsPage { override val title = "账号" }
    data object Providers : SettingsPage { override val title = "模型网关" }
    data object ProviderNewCustom : SettingsPage { override val title = "新建自定义配置" }
    data class ProviderEdit(val profileId: String, override val title: String) : SettingsPage
    data object SyncPin : SettingsPage { override val title = "同步加密（PIN）" }
    data object Drive : SettingsPage { override val title = "云端服务" }
    data object Apps : SettingsPage { override val title = "授权应用" }
    data object General : SettingsPage { override val title = "通用" }
    data object Appearance : SettingsPage { override val title = "显示与亮度" }
    data object LiquidGlass : SettingsPage { override val title = "液态玻璃" }
    data object ChatFontSize : SettingsPage { override val title = "聊天字体大小" }
    data object NewSessionComposer : SettingsPage { override val title = "新对话输入框位置" }
    data object ChatDetail : SettingsPage { override val title = "步骤展开程度" }
    data object SubagentDetail : SettingsPage { override val title = "侧栏子代理展开程度" }
    data object SendWhileRunning : SettingsPage { override val title = "运行中发送方式" }
    data object Notifications : SettingsPage { override val title = "通知与后台" }
    data object Encryption : SettingsPage { override val title = "高级" }
    data object About : SettingsPage { override val title = "关于" }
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
fun SettingsSheet(state: AppState, glass: GlassSettings, visible: Boolean) {
    var privacyOpen by remember { mutableStateOf(false) }

    AASheet(
        visible = visible,
        onDismiss = { state.settingsOpen = false },
        allowsLarge = true,
        initialLarge = true,
    ) {
        val c = AA.colors
        val dark = LocalDark.current
        val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)
        val signedIn = state.authState as? AuthState.SignedIn
        val stack = remember {
            when {
                state.debugSettingsInitialAbout -> mutableStateListOf<SettingsPage>(SettingsPage.Root, SettingsPage.About)
                state.debugSettingsInitialPage == "general" -> mutableStateListOf<SettingsPage>(SettingsPage.Root, SettingsPage.General)
                state.debugSettingsInitialPage == "subagent_detail" -> mutableStateListOf<SettingsPage>(
                    SettingsPage.Root,
                    SettingsPage.General,
                    SettingsPage.SubagentDetail,
                )
                else -> mutableStateListOf<SettingsPage>(SettingsPage.Root)
            }
        }
        LaunchedEffect(visible, state.debugSettingsInitialAbout, state.debugSettingsInitialPage) {
            if (visible) {
                stack.clear()
                stack.add(SettingsPage.Root)
                when {
                    state.debugSettingsInitialAbout -> stack.add(SettingsPage.About)
                    state.debugSettingsInitialPage == "general" -> stack.add(SettingsPage.General)
                    state.debugSettingsInitialPage == "subagent_detail" -> {
                        stack.add(SettingsPage.General)
                        stack.add(SettingsPage.SubagentDetail)
                    }
                }
            }
        }
        val currentPage = stack.lastOrNull() ?: SettingsPage.Root

        var driveQuota by remember(visible) { mutableStateOf<DriveQuotaResponse?>(null) }
        var driveQuotaSummary by remember(visible) { mutableStateOf<String?>(null) }
        var providersBridge by remember { mutableStateOf<NativeWebViewBridge?>(null) }

        fun push(page: SettingsPage) {
            if (stack.lastOrNull() != page) stack.add(page)
        }

        fun pop() {
            if (stack.size > 1) stack.removeAt(stack.lastIndex)
        }

        val currentProvidersTarget = currentPage.providersTabAndPath()
        LaunchedEffect(visible, currentProvidersTarget != null) {
            if (visible && currentProvidersTarget != null && providersBridge == null) {
                providersBridge = state.acquireSheetBridge()
            }
        }

        DisposableEffect(visible) {
            if (visible) {
                state.onSettingsWebNav = { tab, routePath, slotId ->
                    when (tab) {
                        "syncPin" -> {
                            push(SettingsPage.SyncPin)
                            true
                        }
                        "new-custom" -> {
                            push(SettingsPage.ProviderNewCustom)
                            true
                        }
                        "edit" -> {
                            if (!routePath.isNullOrBlank()) {
                                push(
                                    SettingsPage.ProviderEdit(
                                        profileId = routePath,
                                        title = slotId?.takeIf { it.isNotBlank() } ?: "编辑配置",
                                    ),
                                )
                            }
                            true
                        }
                        "replace_edit" -> {
                            if (!routePath.isNullOrBlank()) {
                                val target = SettingsPage.ProviderEdit(
                                    profileId = routePath,
                                    title = slotId?.takeIf { it.isNotBlank() } ?: "编辑配置",
                                )
                                if (stack.lastOrNull() == SettingsPage.ProviderNewCustom) {
                                    stack[stack.lastIndex] = target
                                } else {
                                    push(target)
                                }
                            }
                            true
                        }
                        "pop" -> {
                            pop()
                            true
                        }
                        else -> false
                    }
                }
            }
            onDispose {
                state.onSettingsWebNav = null
            }
        }

        DisposableEffect(Unit) {
            onDispose {
                state.onSettingsWebNav = null
                if (providersBridge != null) {
                    providersBridge = null
                    state.releaseSettingsSheetBridgeIfIdle()
                }
            }
        }

        LaunchedEffect(visible, signedIn) {
            if (!visible || signedIn == null) return@LaunchedEffect
            launch { state.ensureServerWebOriginLoaded(signedIn.serverUrl) }
            runCatching { state.fetchDriveQuota() }.onSuccess { q ->
                driveQuota = q
                if (q.enabled) {
                    val used = formatFileSize(q.usedBytes)
                    driveQuotaSummary = if (q.quotaBytes > 0L) "$used / ${formatFileSize(q.quotaBytes)}" else used
                }
            }
        }

        BackHandler(enabled = stack.size > 1) { pop() }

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
                                font = AAFonts.subheadline,
                                height = AAMetrics.toolbarButtonDiameter,
                                onClick = { bridge.triggerAction(act.id) },
                            )
                        } else {
                            GlassButton(
                                title = null,
                                symbol = act.symbol,
                                enabled = act.disabled != true,
                                height = AAMetrics.toolbarButtonDiameter,
                                onClick = { bridge.triggerAction(act.id) },
                            )
                        }
                    }
                }
            }
        } else {
            null
        }

        AASheetNavStack(
            currentPage = currentPage,
            depth = stack.size - 1,
            onClose = { state.settingsOpen = false },
            modifier = Modifier.fillMaxWidth().weight(1f),
            trailingContent = editorTrailingContent,
        ) { page ->
            if (page == SettingsPage.Root) {
                SheetLargeTitleHeader(title = page.title, showCloseButton = false)
            } else {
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
                    onBack = ::pop,
                    subtitle = resolvedSubtitle,
                    trailingClearance = trailingClearance,
                )
            }
            when (page) {
                SettingsPage.Root -> SettingsRootPage(
                    state = state,
                    signedIn = signedIn,
                    driveQuotaSummary = driveQuotaSummary,
                    hairline = hairline,
                    onNavigate = ::push,
                )

                SettingsPage.Account -> SettingsAccountPage(
                    state = state,
                    signedIn = signedIn,
                    hairline = hairline,
                    onSignedOut = { state.settingsOpen = false },
                )

                SettingsPage.Providers -> SettingsProvidersWebPage(
                    state = state,
                    sheetBridge = providersBridge,
                    tab = "providers",
                )

                SettingsPage.ProviderNewCustom -> SettingsProvidersWebPage(
                    state = state,
                    sheetBridge = providersBridge,
                    tab = "new-custom",
                )

                is SettingsPage.ProviderEdit -> SettingsProvidersWebPage(
                    state = state,
                    sheetBridge = providersBridge,
                    tab = "edit",
                    path = page.profileId,
                )

                SettingsPage.SyncPin -> SettingsProvidersWebPage(
                    state = state,
                    sheetBridge = providersBridge,
                    tab = "syncPin",
                )

                SettingsPage.Drive -> SettingsDrivePage(
                    state = state,
                    initialQuota = driveQuota,
                    onOpenDrive = {
                        state.settingsOpen = false
                        state.openDrive("/")
                    },
                )

                SettingsPage.Apps -> SettingsAuthorizedAppsPage(
                    state = state,
                    hairline = hairline,
                )

                SettingsPage.General -> SettingsGeneralPage(
                    state = state,
                    glass = glass,
                    hairline = hairline,
                    onNavigate = ::push,
                )

                SettingsPage.Appearance -> SettingsAppearancePage(
                    state = state,
                    hairline = hairline,
                )

                SettingsPage.LiquidGlass -> SettingsLiquidGlassPage(
                    glass = glass,
                    hairline = hairline,
                )

                SettingsPage.ChatFontSize -> SettingsChatFontSizePage(state = state)

                SettingsPage.NewSessionComposer -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("auto", "自动", "手机窄屏停靠底部，平板或折叠屏展开时居中显示。"),
                        Triple("center", "居中", "输入框始终居中显示在「新对话」标题下方。"),
                        Triple("bottom", "底部", "输入框始终停靠在屏幕底部，便于单手拇指操作。"),
                    ),
                    selected = state.composerPlacement,
                    hairline = hairline,
                    onSelect = { state.updateComposerPlacement(it) },
                )

                SettingsPage.ChatDetail -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("minimal", "极简", "仅保留最终回复，折叠全部工具与思考步骤。"),
                        Triple("compact", "紧凑", "已完成轮次单行紧凑展示，点按展开工具详情。"),
                        Triple("normal", "标准", "运行中展开实时步骤，完成后折叠为摘要。"),
                        Triple("verbose", "详细", "始终完整展开思考过程、差异对比和工具输出。"),
                    ),
                    selected = state.chatDetail,
                    hairline = hairline,
                    footer = "控制主对话步骤组和工具详情的默认展开层级；手动展开或收起过的步骤会保留你的选择。",
                    onSelect = { state.updateChatDetail(it) },
                )

                SettingsPage.SubagentDetail -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("minimal", "极简", "仅保留子代理最终回复，折叠全部工具与思考步骤。"),
                        Triple("compact", "紧凑", "已完成轮次单行紧凑展示，点按展开工具详情。"),
                        Triple("normal", "标准", "运行中展开实时步骤，完成后折叠为摘要。"),
                        Triple("verbose", "详细", "始终完整展开思考过程、差异对比和工具输出。"),
                    ),
                    selected = state.subagentDetail,
                    hairline = hairline,
                    footer = "在工作区面板查看子代理时，步骤默认展开多少（默认「详细」，与主对话独立）；手动展开或收起过的步骤会保留你的选择。",
                    onSelect = { state.updateSubagentDetail(it) },
                )

                SettingsPage.SendWhileRunning -> SettingsChoiceListPage(
                    options = listOf(
                        Triple("queue", "排队发送", "Agent 正在回复时发送的消息先进入队列，按顺序执行。"),
                        Triple("steer", "插话引导", "若 Agent 支持插话，发送后立即引导当前轮次调整方向。"),
                    ),
                    selected = state.sendWhileRunning,
                    hairline = hairline,
                    onSelect = { state.updateSendWhileRunning(it) },
                )

                SettingsPage.Notifications -> SettingsNotificationsPage(
                    state = state,
                    hairline = hairline,
                )

                SettingsPage.Encryption -> SettingsEncryptionPage(
                    state = state,
                    hairline = hairline,
                )

                SettingsPage.About -> SettingsAboutPage(
                    state = state,
                    hairline = hairline,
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
    state: AppState,
    signedIn: AuthState.SignedIn?,
    driveQuotaSummary: String?,
    hairline: Color,
    onNavigate: (SettingsPage) -> Unit,
) {
    val c = AA.colors
    val context = LocalContext.current
    val trustedCount = remember(state.trustStoreRevision) { state.trustStore.all().size }
    val notifGranted = state.liveUpdates.hasNotificationPermission()
    val availability = state.pushState.availability(
        userEnabled = state.pushEnabled && state.privacyConsented,
        osPermissionGranted = notifGranted,
    )
    val pushShort = when (availability) {
        PushAvailability.ENABLED -> "已开启"
        PushAvailability.USER_DISABLED -> "已关闭"
        PushAvailability.SERVER_DISABLED, PushAvailability.SDK_NOT_CONFIGURED -> "仅前台"
        PushAvailability.PERMISSION_REQUIRED, PushAvailability.ERROR -> "需检查"
        PushAvailability.PENDING_TOKEN -> "连接中"
    }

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
                host.takeIf { it.isNotBlank() } ?: if (signedIn.user.isAdmin == true) "管理员" else "成员",
                signedIn.user.plan?.takeIf { it.isNotBlank() }?.uppercase(),
            ).joinToString(" · ")

            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .pressable(Press.Dim) { onNavigate(SettingsPage.Account) }
                    .padding(horizontal = 18.dp, vertical = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                AccountAvatar(
                    name = signedIn.user.label,
                    size = 54.dp,
                    avatarUrl = state.currentUserAvatarUrl,
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    AAText(signedIn.user.label, font = AAFonts.title3, weight = 700, color = c.label, maxLines = 1)
                    signedIn.user.email?.takeIf { it.isNotBlank() }?.let { email ->
                        AAText(email, font = AAFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
                    }
                    if (heroSubtitle.isNotBlank()) {
                        AAText(heroSubtitle, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                    }
                }
                AASymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
            }

            // Group 1: 账号与云端
            SettingsSection(title = "账号与云端") {
                SettingsNavRow("模型网关", "Layers", onClick = { onNavigate(SettingsPage.Providers) })
                SettingsDivider(hairline)
                SettingsNavRow("云端服务", "Cloud", value = driveQuotaSummary, onClick = { onNavigate(SettingsPage.Drive) })
                SettingsDivider(hairline)
                SettingsNavRow("授权应用", "KeyRound", onClick = { onNavigate(SettingsPage.Apps) })
                SettingsDivider(hairline)
                SettingsNavRow("同步加密（PIN）", "Lock", onClick = { onNavigate(SettingsPage.SyncPin) })
            }
        } else {
            // Single-host LAN-only top hero card (1:1 `docs/v3/lan-mode-spec.md` §7.3):
            // Primary host name -> stacked Prominent「设备设置」+ Secondary「断开连接」G2 Liquid Glass buttons -> helper note.
            val primaryHost = state.primaryLanHost
            val primaryHostName = primaryHost?.let { state.resolveDeviceName(it.peerDeviceId) } ?: "局域网设备"
            var confirmLanDisconnect by remember { mutableStateOf(false) }
            val hostOnline = primaryHost?.let {
                state.devices.firstOrNull { d -> d.id == it.peerDeviceId }?.presence == "online"
            } ?: false
            val hostColor = primaryHost?.let {
                semanticDeviceColor(it.peerDeviceId, state.resolveDeviceColor(it.peerDeviceId))
            } ?: c.label
            Column(
                Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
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
                                AASymbol("Wifi", size = 18.dp, tint = if (hostOnline) c.label else c.secondaryLabel)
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
                        AAText(
                            primaryHostName,
                            font = AAFonts.title3,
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
                            title = "设备设置",
                            symbol = "Settings2",
                            prominent = true,
                            enabled = primaryHost != null,
                            height = 44.dp,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                val target = primaryHost ?: return@GlassButton
                                state.settingsOpen = false
                                state.openDeviceSettings(target.peerDeviceId, null)
                            },
                        )
                        GlassButton(
                            title = "断开连接",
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
                    AALiquidConfirmDialog(
                        title = "断开与「$primaryHostName」的连接？",
                        message = "将断开与这台电脑的局域网加密连接并返回登录页。不会删除电脑上的项目和对话。",
                        confirmLabel = "断开连接",
                        destructive = true,
                        onDismiss = { confirmLanDisconnect = false },
                        onConfirm = {
                            confirmLanDisconnect = false
                            state.disconnectLanAndReturnToSignIn()
                        },
                    )
                }
                AAText(
                    "若要登录账号或连接其他设备使用，请先断开此设备的连接。",
                    font = AAFonts.footnote,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 6.dp),
                )
            }
        }

        // Group 2: 此应用
        SettingsSection(title = "此应用") {
            SettingsNavRow("通用", "SlidersHorizontal", onClick = { onNavigate(SettingsPage.General) })
            SettingsDivider(hairline)
            SettingsNavRow("通知与后台", "Bell", value = pushShort, onClick = { onNavigate(SettingsPage.Notifications) })
            SettingsDivider(hairline)
            SettingsNavRow(
                "高级",
                "Wrench",
                value = if (trustedCount > 0) "$trustedCount 台已批准" else null,
                onClick = { onNavigate(SettingsPage.Encryption) },
            )
            SettingsDivider(hairline)
            SettingsNavRow(
                "帮助中心",
                "CircleHelp",
                trailingSymbol = "ArrowUpRight",
                onClick = {
                    val helpUrl = state.resolveHelpCenterUrl()
                    if (!SystemBrowserLauncher.open(context, helpUrl)) {
                        state.copyToClipboard(helpUrl)
                        state.showToast("未找到可用浏览器，已复制帮助中心链接")
                    }
                },
            )
            SettingsDivider(hairline)
            val update = state.appUpdateState
            val (aboutValue, aboutValueColor) = when {
                !update.latestVersion.isNullOrBlank() && update.status == AppUpdateStatus.READY ->
                    "可安装更新" to c.green
                !update.latestVersion.isNullOrBlank() && (
                    update.status == AppUpdateStatus.DOWNLOADING ||
                        update.status == AppUpdateStatus.VERIFYING ||
                        update.status == AppUpdateStatus.INSTALLING ||
                        (update.status == AppUpdateStatus.AVAILABLE && !update.isIgnored)
                ) ->
                    "有新版本" to c.orange
                else ->
                    BuildConfig.VERSION_NAME to c.secondaryLabel
            }
            SettingsNavRow(
                title = "关于",
                symbol = "Info",
                value = aboutValue,
                valueColor = aboutValueColor,
                onClick = { onNavigate(SettingsPage.About) },
            )
        }

        AAText(
            "Agents Anywhere · ${BuildConfig.VERSION_NAME}",
            font = AAFonts.footnote,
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
    state: AppState,
    signedIn: AuthState.SignedIn?,
    hairline: Color,
    onSignedOut: () -> Unit,
) {
    val c = AA.colors
    val scope = rememberCoroutineScope()
    var refreshing by remember { mutableStateOf(false) }
    var confirmSignOut by remember { mutableStateOf(false) }

    // Match iOS `AccountSettingsSheet`: refresh upstream OIDC profile/avatar whenever Account opens.
    LaunchedEffect(signedIn?.user?.id) {
        if (signedIn != null) {
            state.syncAccountProfile(force = true)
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
                    avatarUrl = state.currentUserAvatarUrl,
                )
                AAText(signedIn.user.label, font = AAFonts.title3, weight = 600, color = c.label, maxLines = 1)
                signedIn.user.email?.takeIf { it.isNotBlank() }?.let {
                    AAText(it, font = AAFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
                }
            }

            SettingsSection(title = "账号信息") {
                SettingsValueRow("服务器", signedIn.serverUrl, mono = true)
                SettingsDivider(hairline, indent = 16.dp)
                SettingsValueRow("角色", if (signedIn.user.isAdmin == true) "管理员" else "成员")
                signedIn.user.plan?.takeIf { it.isNotBlank() }?.let { plan ->
                    SettingsDivider(hairline, indent = 16.dp)
                    SettingsValueRow("订阅套餐", plan.uppercase())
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
                                runCatching { state.auth.refreshProfile(force = true) }
                                    .onSuccess { state.showToast("已刷新账号信息", "success") }
                                    .onFailure {
                                        if (it is CancellationException) throw it
                                        state.showToast(it.message ?: "刷新失败", "danger")
                                    }
                                refreshing = false
                            }
                        }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                        if (refreshing) AASpinner(16.dp) else AASymbol("RefreshCw", size = 18.dp, tint = c.secondaryLabel)
                    }
                    AAText("刷新账号信息", font = AAFonts.body, color = c.label)
                }
                SettingsDivider(hairline)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim) { confirmSignOut = true }
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                        AASymbol("LogOut", size = 18.dp, tint = c.red)
                    }
                    AAText("退出登录", font = AAFonts.body, color = c.red)
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }

    if (confirmSignOut) {
        AALiquidConfirmDialog(
            title = "退出当前账号？",
            message = "退出后将清除本机登录状态。你的电脑代码和历史对话不会受影响，随时可以重新登录。",
            confirmLabel = "退出登录",
            destructive = true,
            onDismiss = { confirmSignOut = false },
            onConfirm = {
                confirmSignOut = false
                onSignedOut()
                state.signOut()
            },
        )
    }
}

// ── Embedded Providers & Sync PIN WebView Subpage (`chrome.route.kind == "providers"`) ──

@Composable
private fun SettingsProvidersWebPage(
    state: AppState,
    sheetBridge: NativeWebViewBridge?,
    tab: String,
    path: String? = null,
) {
    if (sheetBridge == null) {
        Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            AASpinner(20.dp)
        }
        return
    }
    val dark = LocalDark.current
    val config = LocalConfiguration.current

    LaunchedEffect(sheetBridge, dark, config.fontScale, sheetBridge.isReady) {
        sheetBridge.setTheme(
            dark = dark,
            topDp = 0f,
            bottomDp = 0f,
            fontScale = NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
            reduceMotion = false,
            highContrast = false,
        )
        if (sheetBridge.isReady) sheetBridge.setSafeTop(0f)
    }

    LaunchedEffect(sheetBridge, tab, path) {
        sheetBridge.navigate(
            BridgeRoute(
                kind = "providers",
                tab = tab,
                path = path,
                userId = state.auth.currentUser?.id,
                devices = state.devicesJsonForBridge(),
            ),
        )
    }

    CompositionLocalProvider(LocalWebBackdrop provides null) {
        WebViewHost(
            bridge = sheetBridge,
            owner = "settings_providers:$tab:${path.orEmpty()}",
            modifier = Modifier.fillMaxSize(),
            backdrop = null,
        )
    }
}

// ── Drive Quota Subpage ──

@Composable
private fun SettingsDrivePage(
    state: AppState,
    initialQuota: DriveQuotaResponse?,
    onOpenDrive: () -> Unit,
) {
    val c = AA.colors
    var quota by remember { mutableStateOf(initialQuota) }
    var loading by remember { mutableStateOf(initialQuota == null) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        if (quota == null) {
            loading = true
            runCatching { state.fetchDriveQuota() }
                .onSuccess { quota = it; error = null }
                .onFailure {
                    if (it is CancellationException) throw it
                    error = it.message ?: "无法获取云盘配额"
                }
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
        SettingsSection(title = "云盘存储") {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                when {
                    loading -> Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                        AASpinner(16.dp)
                        AAText("正在获取云盘用量…", font = AAFonts.subheadline, color = c.secondaryLabel)
                    }
                    error != null -> AAText(error.orEmpty(), font = AAFonts.subheadline, color = c.red)
                    quota != null && !quota!!.enabled -> AAText("当前服务器未启用云盘服务。", font = AAFonts.subheadline, color = c.secondaryLabel)
                    quota != null -> {
                        val q = quota!!
                        val frac = if (q.quotaBytes > 0L) (q.usedBytes.toDouble() / q.quotaBytes.toDouble()).toFloat().coerceIn(0f, 1f) else 0f
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            AAText("已使用空间", font = AAFonts.body, color = c.label)
                            AAText(
                                if (q.quotaBytes > 0L) "${formatFileSize(q.usedBytes)} / ${formatFileSize(q.quotaBytes)}" else formatFileSize(q.usedBytes),
                                font = AAFonts.subheadline,
                                color = c.secondaryLabel,
                                mono = true,
                            )
                        }
                        if (q.quotaBytes > 0L) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .height(6.dp)
                                    .clip(RoundedCornerShape(50))
                                    .background(c.groupedFill),
                            ) {
                                Box(
                                    Modifier
                                        .fillMaxWidth(frac.coerceAtLeast(0.02f))
                                        .height(6.dp)
                                        .clip(RoundedCornerShape(50))
                                        .background(if (frac >= 0.9f) c.red else c.label.copy(alpha = 0.78f)),
                                )
                            }
                        }
                    }
                }
            }
        }

        GlassButton(
            title = "打开云盘",
            symbol = "Cloud",
            prominent = true,
            modifier = Modifier.fillMaxWidth(),
            onClick = onOpenDrive,
        )
    }
}

// ── Authorized MCP Apps Subpage ──

@Composable
private fun SettingsAuthorizedAppsPage(state: AppState, hairline: Color) {
    val c = AA.colors
    val scope = rememberCoroutineScope()
    var grants by remember { mutableStateOf<List<McpGrantItem>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(Unit) {
        loading = true
        runCatching { state.listMcpGrants() }
            .onSuccess { grants = it; error = null }
            .onFailure {
                if (it is CancellationException) throw it
                error = it.message ?: "无法读取授权应用"
            }
        loading = false
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        SettingsSection(title = "已授权的外部应用") {
            when {
                loading -> Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    AASpinner(16.dp)
                    AAText("正在加载授权列表…", font = AAFonts.subheadline, color = c.secondaryLabel)
                }
                error != null -> AAText(error.orEmpty(), font = AAFonts.subheadline, color = c.red, modifier = Modifier.padding(16.dp))
                grants.isEmpty() -> AAText("暂无已授权的外部应用。", font = AAFonts.subheadline, color = c.secondaryLabel, modifier = Modifier.padding(16.dp))
                else -> grants.forEachIndexed { idx, g ->
                    if (idx > 0) SettingsDivider(hairline, indent = 16.dp)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            AAText(g.clientName.ifBlank { g.clientId }, font = AAFonts.body, color = c.label, maxLines = 1)
                            val scopeLabel = OAuthScopeFormatter.formatScopesZh(g.scopes)
                            val dateLabel = g.createdAt.take(10).takeIf { it.isNotBlank() }
                            val sub = listOfNotNull(scopeLabel, dateLabel).joinToString(" · ")
                            if (sub.isNotBlank()) AAText(sub, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                        }
                        var confirmingRevoke by remember(g.id) { mutableStateOf(false) }
                        var revoking by remember(g.id) { mutableStateOf(false) }
                        AAText(
                            "撤销",
                            font = AAFonts.subheadline,
                            color = c.red,
                            modifier = Modifier
                                .pressable(Press.Dim, enabled = !revoking) { confirmingRevoke = true }
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                        )
                        if (confirmingRevoke) {
                            val appLabel = g.clientName.ifBlank { "此应用" }
                            AALiquidConfirmDialog(
                                title = "撤销「$appLabel」的授权？",
                                message = "撤销后，该应用将无法继续访问你的账号与设备。你的电脑代码和历史对话不会受影响。",
                                confirmLabel = "撤销授权",
                                destructive = true,
                                busy = revoking,
                                onDismiss = { if (!revoking) confirmingRevoke = false },
                                onConfirm = {
                                    if (revoking) return@AALiquidConfirmDialog
                                    revoking = true
                                    scope.launch {
                                        runCatching { state.revokeMcpGrant(g.id) }
                                            .onSuccess {
                                                confirmingRevoke = false
                                                grants = grants.filterNot { it.id == g.id }
                                                state.showToast("已撤销授权", "success")
                                            }
                                            .onFailure {
                                                if (it is CancellationException) throw it
                                                state.showToast("撤销授权失败，请稍后重试", "danger")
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
    state: AppState,
    glass: GlassSettings,
    hairline: Color,
    onNavigate: (SettingsPage) -> Unit,
) {
    val appearanceLabel = when (state.appearance) {
        "light" -> "浅色"
        "dark" -> "深色"
        else -> "自动"
    }
    val glassSummary = when {
        !glass.supported -> "仅实色"
        !glass.enabled -> "已关闭"
        glass.powerSave && !glass.ignorePowerSaver -> "省电暂停"
        glass.isDefaultFrost -> "已开启 · 默认"
        else -> "已开启 · ${glass.frostDescription()} (${(glass.frost * 100).roundToInt()}%)"
    }
    val fontSizeLabel = when (state.chatFontSize) {
        "small" -> "偏小 · 88%"
        "large" -> "偏大 · 112%"
        "extraLarge", "xl" -> "较大 · 124%"
        "huge" -> "特大 · 138%"
        else -> "标准 · 100%"
    }
    val placementLabel = when (state.composerPlacement) {
        "center" -> "居中"
        "bottom" -> "底部"
        else -> "自动"
    }
    val detailLabel = when (state.chatDetail) {
        "minimal" -> "极简"
        "compact" -> "紧凑"
        "verbose" -> "详细"
        else -> "标准"
    }
    val subagentDetailLabel = when (state.subagentDetail) {
        "minimal" -> "极简"
        "compact" -> "紧凑"
        "normal" -> "标准"
        else -> "详细"
    }
    val sendRunningLabel = if (state.sendWhileRunning == "steer") "插话引导" else "排队发送"

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        SettingsSection(title = "显示与外观") {
            SettingsNavRow("显示与亮度", "SunMoon", value = appearanceLabel, onClick = { onNavigate(SettingsPage.Appearance) })
            SettingsDivider(hairline)
            SettingsNavRow("液态玻璃", "Sparkles", value = glassSummary, onClick = { onNavigate(SettingsPage.LiquidGlass) })
            SettingsDivider(hairline)
            SettingsNavRow("聊天字体大小", "ALargeSmall", value = fontSizeLabel, onClick = { onNavigate(SettingsPage.ChatFontSize) })
        }

        SettingsSection(title = "对话与工作台") {
            SettingsNavRow("新对话输入框位置", "MessageSquareText", value = placementLabel, onClick = { onNavigate(SettingsPage.NewSessionComposer) })
            SettingsDivider(hairline)
            SettingsNavRow("步骤展开程度", "SlidersHorizontal", value = detailLabel, onClick = { onNavigate(SettingsPage.ChatDetail) })
            SettingsDivider(hairline)
            SettingsNavRow("侧栏子代理展开程度", "GitBranch", value = subagentDetailLabel, onClick = { onNavigate(SettingsPage.SubagentDetail) })
            SettingsDivider(hairline)
            SettingsNavRow("运行中发送方式", "Zap", value = sendRunningLabel, onClick = { onNavigate(SettingsPage.SendWhileRunning) })
        }
    }
}

// ── Appearance Subpage (`AccountSettingsSheet.swift:529`) ──

@Composable
private fun SettingsAppearancePage(
    state: AppState,
    hairline: Color,
) {
    val systemDark = isSystemInDarkTheme()
    val haptics = LocalHapticFeedback.current
    val isAutomatic = state.appearance == "system"
    val effectiveDark = when (state.appearance) {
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
        SettingsSection(title = "外观") {
            // Side-by-side miniature device preview tiles matching `AppearanceDevicePreviewTile`
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 16.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
            ) {
                AppearancePreviewTile(
                    title = "浅色",
                    isDarkPreview = false,
                    selected = !effectiveDark,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        state.updateAppearance("light")
                    },
                )
                AppearancePreviewTile(
                    title = "深色",
                    isDarkPreview = true,
                    selected = effectiveDark,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        state.updateAppearance("dark")
                    },
                )
            }
            SettingsDivider(hairline, indent = 16.dp)
            Box(Modifier.padding(horizontal = 16.dp, vertical = 10.dp)) {
                SettingsToggleRow(
                    title = "自动跟随系统",
                    subtitle = if (isAutomatic) "随系统浅色/深色外观自动切换" else "已锁定为${if (effectiveDark) "深色" else "浅色"}外观",
                    checked = isAutomatic,
                    enabled = true,
                    onCheckedChange = { auto ->
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        state.updateAppearance(if (auto) "system" else if (systemDark) "dark" else "light")
                    },
                )
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

// ── Dedicated Android Liquid Glass Subpage (`通用 › 显示与外观 › 液态玻璃`) ──

@Composable
private fun SettingsLiquidGlassPage(
    glass: GlassSettings,
    hairline: Color,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current
    val effectiveOn = glass.supported && glass.enabled && (!glass.powerSave || glass.ignorePowerSaver)

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        // Real live optical Liquid Glass preview on a calm monochrome AA conversation canvas
        SettingsSection(title = "效果预览") {
            val previewBackdrop = rememberLayerBackdrop()
            val previewMode = if (effectiveOn) GlassMode.Blur else GlassMode.Off
            val previewCanvas = c.background
            val previewBubbleFill = c.groupedFill
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(176.dp)
                    .background(previewCanvas),
            ) {
                // Authentic monochrome AA conversation backdrop recorded into `previewBackdrop`
                Box(
                    Modifier
                        .fillMaxSize()
                        .then(if (effectiveOn) Modifier.layerBackdrop(previewBackdrop) else Modifier)
                        .background(previewCanvas)
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                ) {
                    Column(
                        Modifier.fillMaxSize(),
                        verticalArrangement = Arrangement.spacedBy(9.dp),
                    ) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                            Box(
                                Modifier
                                    .clip(continuousRect(14.dp))
                                    .background(previewBubbleFill)
                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                            ) {
                                AAText("帮我整理今天的发布检查清单", font = AAFonts.footnote, color = c.label, maxLines = 1)
                            }
                        }
                        Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                            AAText(
                                "已完成核对，以下 3 项已就绪：",
                                font = AAFonts.footnote,
                                weight = 500,
                                color = c.label,
                                maxLines = 1,
                            )
                            AAText(
                                "1. 核心单测与安装包构建已全部通过，可以随时进入发版流程。",
                                font = AAFonts.caption,
                                color = c.secondaryLabel,
                                maxLines = 1,
                            )
                        }
                        // Crisp monochrome code block rising right behind the floating glass composer bar
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(12.dp))
                                .background(previewBubbleFill)
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            AASymbol("SquareTerminal", size = 14.dp, tint = c.secondaryLabel)
                            AAText(
                                "git status -sb · 全部检查通过",
                                font = AAFonts.caption,
                                color = c.label,
                                maxLines = 1,
                            )
                        }
                    }
                }

                // Live soft-edge top fade preview reflecting「柔和边缘效果」
                if (glass.softEdge) {
                    Box(
                        Modifier
                            .align(Alignment.TopCenter)
                            .fillMaxWidth()
                            .height(34.dp)
                            .background(
                                androidx.compose.ui.graphics.Brush.verticalGradient(
                                    0f to previewCanvas.copy(alpha = 0.92f),
                                    0.55f to previewCanvas.copy(alpha = 0.35f),
                                    1f to Color.Transparent,
                                ),
                            ),
                    )
                }

                // Real floating Liquid Glass controls refracting and blurring the live conversation backdrop
                CompositionLocalProvider(
                    LocalGlassMode provides previewMode,
                    LocalGlassFrost provides glass.frost,
                    LocalWebBackdrop provides (if (effectiveOn) previewBackdrop else null),
                ) {
                    Row(
                        Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(9.dp),
                    ) {
                        Box(
                            Modifier
                                .size(44.dp)
                                .glass(CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            AASymbol("Plus", size = 18.dp, tint = c.label)
                        }
                        Row(
                            Modifier
                                .weight(1f)
                                .height(44.dp)
                                .glass(ContinuousCapsule)
                                .padding(horizontal = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            AASymbol("Sparkles", size = 16.dp, tint = c.label)
                            AAText(
                                if (effectiveOn) "液态玻璃 · ${glass.frostDescription()} (${(glass.frost * 100).roundToInt()}%)" else "实色质感表面",
                                font = AAFonts.subheadline,
                                weight = 500,
                                color = c.label,
                                maxLines = 1,
                                modifier = Modifier.weight(1f),
                            )
                            Box(
                                Modifier
                                    .size(28.dp)
                                    .clip(CircleShape)
                                    .background(c.primaryControlBackground),
                                contentAlignment = Alignment.Center,
                            ) {
                                AASymbol("ArrowUp", size = 14.dp, tint = c.primaryControlForeground)
                            }
                        }
                    }
                }
            }
        }

        // Master switch + iOS-27-aligned Tint Amount slider
        SettingsSection(title = "外观与色调") {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SettingsToggleRow(
                    title = "液态玻璃效果",
                    subtitle = when {
                        !glass.supported -> "当前设备系统低于 Android 12，已自动使用实色表面"
                        Build.VERSION.SDK_INT >= 33 -> "Android 13+ 实时动态模糊与边缘折射"
                        else -> "Android 12 实时动态模糊表面"
                    },
                    checked = glass.enabled && glass.supported,
                    enabled = glass.supported,
                    onCheckedChange = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        glass.updateEnabled(it)
                    },
                )
                Box(Modifier.fillMaxWidth().height(0.5.dp).background(hairline))
                SettingsToggleRow(
                    title = "柔和边缘效果",
                    subtitle = if (glass.softEdge) {
                        "顶栏与侧栏边缘启用渐变模糊与柔和淡出"
                    } else {
                        "关闭后保持清晰边界，滚动时更省电"
                    },
                    checked = glass.softEdge,
                    enabled = true,
                    onCheckedChange = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        glass.updateSoftEdge(it)
                    },
                )
                if (glass.supported && glass.enabled) {
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(hairline))
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            AAText("色调值", font = AAFonts.body, color = c.label)
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                AAText(
                                    "${glass.frostDescription()} · ${(glass.frost * 100).roundToInt()}%",
                                    font = AAFonts.subheadline,
                                    color = c.secondaryLabel,
                                    mono = true,
                                )
                                if (!glass.isDefaultFrost) {
                                    AAText(
                                        "恢复默认",
                                        font = AAFonts.footnote,
                                        weight = 500,
                                        color = c.label,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(50))
                                            .background(if (dark) Color.White.copy(alpha = 0.12f) else Color.Black.copy(alpha = 0.06f))
                                            .pressable(Press.Dim) {
                                                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                                                glass.resetFrost()
                                            }
                                            .padding(horizontal = 9.dp, vertical = 3.dp),
                                    )
                                }
                            }
                        }
                        AASlider(
                            value = glass.frost,
                            defaultTick = GlassSettings.DEFAULT_FROST,
                            onValueChange = { glass.updateFrost(it) },
                        )
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            AAText("透明", font = AAFonts.caption2, color = c.secondaryLabel)
                            AAText("默认", font = AAFonts.caption2, color = if (glass.isDefaultFrost) c.label else c.secondaryLabel)
                            AAText("色调", font = AAFonts.caption2, color = c.secondaryLabel)
                        }
                        AAText(
                            "「透明」更通透，「色调」可增加不透明度，提升内容与控制项的对比度。",
                            font = AAFonts.caption,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
            }
        }

        // Granular options
        if (glass.supported && glass.enabled) {
            SettingsSection(title = "性能与功耗") {
                Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SettingsToggleRow(
                        title = "面板和菜单的玻璃",
                        subtitle = "关闭后弹窗与菜单改用实色背景，更省电；顶栏与输入框保持不变",
                        checked = glass.sheetGlass,
                        enabled = true,
                        onCheckedChange = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            glass.updateSheetGlass(it)
                        },
                    )
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(hairline))
                    SettingsToggleRow(
                        title = "省电模式下保持玻璃",
                        subtitle = if (glass.powerSave) "系统当前处于省电模式，开启后将继续渲染实时模糊" else "系统开启省电模式时默认自动降级为实色以节省电量",
                        checked = glass.ignorePowerSaver,
                        enabled = true,
                        onCheckedChange = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            glass.updateIgnorePowerSaver(it)
                        },
                    )
                }
            }
        }

        AAText(
            "液态玻璃会在顶栏、输入框、排队条、侧边栏底部栏与弹出菜单实时折射下方内容。开启系统「减少透明度」或关闭动画时将自动回退为高对比实色。",
            font = AAFonts.footnote,
            color = c.secondaryLabel,
            modifier = Modifier.padding(horizontal = 12.dp),
        )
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
    val host = AA.colors
    val p = if (isDarkPreview) AADarkColors else AALightColors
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
                        .clip(RoundedCornerShape(50))
                        .background(if (isDarkPreview) Color(0xFF292929) else Color(0xFF1F1F1F)),
                )
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                        Box(Modifier.size(10.dp).clip(CircleShape).background(p.groupedFill))
                        Box(Modifier.size(width = 30.dp, height = 4.dp).clip(RoundedCornerShape(2.dp)).background(p.label.copy(alpha = 0.8f)))
                    }
                    Box(Modifier.size(width = 20.dp, height = 10.dp).clip(RoundedCornerShape(50)).background(p.groupedFill))
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Box(Modifier.size(width = 48.dp, height = 15.dp).clip(continuousRect(6.dp)).background(p.sheetCard))
                }
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Box(Modifier.size(width = 62.dp, height = 4.dp).clip(RoundedCornerShape(2.dp)).background(p.label.copy(alpha = 0.85f)))
                    Box(Modifier.size(width = 48.dp, height = 4.dp).clip(RoundedCornerShape(2.dp)).background(p.secondaryLabel.copy(alpha = 0.65f)))
                    Box(Modifier.fillMaxWidth().height(16.dp).clip(continuousRect(5.dp)).background(p.sheetCard))
                }
                Spacer(Modifier.weight(1f))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(17.dp)
                        .clip(RoundedCornerShape(50))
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

        AAText(
            title,
            font = AAFonts.subheadline,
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
            if (selected) AASymbol("Check", size = 12.dp, tint = host.primaryControlForeground)
        }
    }
}

// ── Chat Font Size Subpage (`AccountSettingsSheet.swift:735`) ──

@Composable
private fun SettingsChatFontSizePage(state: AppState) {
    val c = AA.colors
    val haptics = LocalHapticFeedback.current
    val mult = state.chatFontScaleMultiplier
    val bodySize = AAFonts.body.size * mult
    val codeSize = 14f * mult

    val options = listOf(
        Triple("small", "偏小", "88%"),
        Triple("standard", "标准", "100%"),
        Triple("large", "偏大", "112%"),
        Triple("extraLarge", "较大", "124%"),
        Triple("huge", "特大", "138%"),
    )
    val normalizedSize = if (state.chatFontSize == "xl") "extraLarge" else state.chatFontSize
    val currentMeta = options.firstOrNull { it.first == normalizedSize } ?: options[1]

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        SettingsSection(title = "效果预览") {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    Box(
                        Modifier
                            .padding(start = 32.dp)
                            .clip(continuousRect(18.dp))
                            .background(c.groupedFill)
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                    ) {
                        AAText(
                            "帮我检查今天的代码改动，并运行单元测试。",
                            font = AAFont(bodySize, bodySize * 1.4f, 400),
                            color = c.label,
                        )
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    AAText("已完成检查，主要变化如下：", font = AAFont(bodySize, bodySize * 1.4f, 500), color = c.label)
                    AAText("1. 所有测试全部通过，可以安全合并到主分支。", font = AAFont(bodySize, bodySize * 1.4f, 400), color = c.label.copy(alpha = 0.92f))
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(10.dp))
                            .background(c.background)
                            .border(0.75.dp, c.separator, continuousRect(10.dp))
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        AAText("./gradlew :core:test :app:assembleDebug", font = AAFont(codeSize, codeSize * 1.4f, 400), color = c.label, mono = true)
                    }
                }
            }
        }

        SettingsSection(title = "聊天字号") {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    AAText("当前大小", font = AAFonts.subheadline, color = c.secondaryLabel)
                    AAText("${currentMeta.second}（${currentMeta.third}）", font = AAFonts.subheadline, weight = 600, color = c.label)
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for ((key, label, _) in options) {
                        val selected = normalizedSize == key
                        Box(
                            Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(50))
                                .background(if (selected) c.primaryControlBackground else c.groupedFill)
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.updateChatFontSize(key)
                                }
                                .padding(vertical = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText(
                                label,
                                font = AAFonts.caption,
                                weight = if (selected) 600 else 400,
                                color = if (selected) c.primaryControlForeground else c.secondaryLabel,
                            )
                        }
                    }
                }
                if (state.chatFontSize != "standard") {
                    AAText(
                        "恢复标准大小（100%）",
                        font = AAFonts.subheadline,
                        weight = 500,
                        color = c.label,
                        align = TextAlign.Center,
                        modifier = Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim) { state.updateChatFontSize("standard") }
                            .padding(vertical = 4.dp),
                    )
                }
            }
        }

        AAText(
            "仅调节聊天对话内容的字号比例，并与系统「字体大小」动态叠加生效。",
            font = AAFonts.footnote,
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
    hairline: Color,
    footer: String? = null,
    onSelect: (String) -> Unit,
) {
    val c = AA.colors
    val haptics = LocalHapticFeedback.current
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(20.dp))
                .background(c.sheetCard),
        ) {
            options.forEachIndexed { idx, (key, title, desc) ->
                if (idx > 0) SettingsDivider(hairline, indent = 16.dp)
                val active = key == selected
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onSelect(key)
                        }
                        .padding(horizontal = 16.dp, vertical = 13.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        AAText(title, font = AAFonts.body, weight = if (active) 600 else 400, color = c.label)
                        AAText(desc, font = AAFonts.caption, color = c.secondaryLabel)
                    }
                    if (active) AASymbol("Check", size = 16.dp, tint = c.label)
                }
            }
        }
        footer?.takeIf { it.isNotBlank() }?.let { note ->
            AAText(
                note,
                font = AAFonts.footnote,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 8.dp),
            )
        }
    }
}

// ── Notifications Subpage ──

@Composable
private fun SettingsNotificationsPage(state: AppState, hairline: Color) {
    val c = AA.colors
    val ctx = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var notifPermissionGranted by remember { mutableStateOf(state.liveUpdates.hasNotificationPermission()) }
    var ignoringBatteryOpt by remember { mutableStateOf(BatteryOptimizationHelper.isIgnoringBatteryOptimizations(ctx)) }
    val notifPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        notifPermissionGranted = granted
        if (granted) state.updatePushEnabled(true)
    }

    // Hydrate synced shared/collaborator notification preference from server whenever this page opens.
    LaunchedEffect(Unit) {
        state.syncPushPreferencesFromServer(force = true)
    }

    // Re-check OS notification & battery optimization status when returning from system Settings.
    DisposableEffect(lifecycleOwner, ctx) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                notifPermissionGranted = state.liveUpdates.hasNotificationPermission()
                ignoringBatteryOpt = BatteryOptimizationHelper.isIgnoringBatteryOptimizations(ctx)
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    val availability = state.pushState.availability(
        userEnabled = state.pushEnabled && state.privacyConsented,
        osPermissionGranted = notifPermissionGranted,
    )
    val statusSummary = when (availability) {
        PushAvailability.ENABLED -> "已开启，端到端加密设备仅发送不含正文的提醒"
        PushAvailability.USER_DISABLED -> if (!state.privacyConsented) "开启后即可在任务完成或需要审批时收到提醒" else "已关闭消息推送"
        PushAvailability.PERMISSION_REQUIRED -> "系统尚未授予通知权限，点击下方按钮开启"
        PushAvailability.SERVER_DISABLED -> "当前服务器未开启消息推送服务"
        PushAvailability.SDK_NOT_CONFIGURED -> "当前安装包未包含推送服务"
        PushAvailability.PENDING_TOKEN -> "正在开启消息推送…"
        PushAvailability.ERROR -> "暂时无法开启消息推送，请稍后重试"
    }
    val keepAliveSubtitle = when {
        state.keepAliveServiceActive -> "当前正在后台保持连接，空闲后自动暂停"
        state.keepAliveTimedOut -> "已达系统今日后台时长上限，切回前台后自动恢复"
        state.backgroundKeepAliveEnabled -> "有任务运行或终端打开时不易断连，耗电略增"
        else -> "切出应用后将尽快释放连接，由推送提醒进度"
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        SettingsSection(title = "推送通道") {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                SettingsToggleRow(
                    title = "消息推送通知",
                    subtitle = statusSummary,
                    checked = state.pushEnabled && state.privacyConsented && availability != PushAvailability.SERVER_DISABLED,
                    enabled = availability != PushAvailability.SERVER_DISABLED,
                    onCheckedChange = { enabled ->
                        if (enabled && !state.privacyConsented) state.grantPrivacyConsent()
                        state.updatePushEnabled(enabled)
                    },
                )
                if (!notifPermissionGranted && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(hairline))
                    GlassButton(
                        title = "授予系统通知权限",
                        height = 42.dp,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) },
                    )
                }
            }
        }
        AAText(
            "对开启端到端加密的设备，推送通知仅发送不含正文的通用提醒，确保对话内容不会经过推送服务商。",
            font = AAFonts.footnote,
            color = c.secondaryLabel,
            modifier = Modifier.padding(horizontal = 12.dp),
        )

        SettingsSection(title = "共享与协作") {
            Box(Modifier.padding(horizontal = 16.dp, vertical = 12.dp)) {
                SettingsToggleRow(
                    title = "接收共享与协作通知",
                    subtitle = "协作者使用你的设备，或他人共享给你的设备产生动态时提醒。",
                    checked = state.notifySharedActivity,
                    enabled = !state.notifySharedActivitySaving,
                    onCheckedChange = { state.updateNotifySharedActivity(it) },
                )
            }
        }

        SettingsSection(title = "后台连接") {
            Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                SettingsToggleRow(
                    title = "任务运行期间保持连接",
                    subtitle = keepAliveSubtitle,
                    checked = state.backgroundKeepAliveEnabled,
                    enabled = true,
                    onCheckedChange = { state.updateBackgroundKeepAliveEnabled(it) },
                )
                Box(Modifier.fillMaxWidth().height(0.5.dp).background(hairline))
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim) { BatteryOptimizationHelper.openBatterySettings(ctx) }
                        .padding(vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        AAText("电池用量设置", font = AAFonts.body, color = c.label, maxLines = 1)
                        AAText(
                            if (ignoringBatteryOpt) "系统不会在锁屏后主动冻结连接" else "设为「无限制」可减少锁屏断连，待机耗电略增",
                            font = AAFonts.caption,
                            color = c.secondaryLabel,
                            maxLines = 2,
                        )
                    }
                    AAText(
                        if (ignoringBatteryOpt) "已设为无限制" else "去设置",
                        font = AAFonts.subheadline,
                        color = if (ignoringBatteryOpt) c.green else c.secondaryLabel,
                        maxLines = 1,
                    )
                    AASymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                }
            }
        }
        AAText(
            "仅在有 Agent 正在运行、等待审批或打开远程终端时生效；所有任务空闲 1 分钟后自动停止，不会全天候驻留后台。",
            font = AAFonts.footnote,
            color = c.secondaryLabel,
            modifier = Modifier.padding(horizontal = 12.dp),
        )
    }
}

// ── Encryption & Advanced Subpage ──

@Composable
private fun SettingsEncryptionPage(state: AppState, hairline: Color) {
    val c = AA.colors
    val trusted = remember(state.trustStoreRevision) { state.trustStore.all() }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        SettingsSection(title = "已配对加密设备（${trusted.size}）") {
            if (trusted.isEmpty()) {
                AAText("还没有已配对的端到端加密设备。", font = AAFonts.subheadline, color = c.secondaryLabel, modifier = Modifier.padding(16.dp))
            } else {
                trusted.forEachIndexed { idx, rec ->
                    if (idx > 0) SettingsDivider(hairline)
                    val displayLabel = DeviceSync.resolveTrustedDeviceLabel(rec, state.devices)
                    val liveDevice = state.devices.firstOrNull { it.id == rec.deviceId }
                    val isNormalDowngraded = liveDevice != null && state.isDeviceNormalDowngraded(liveDevice)
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        AASymbol(
                            if (isNormalDowngraded) "ShieldAlert" else "Lock",
                            size = 17.dp,
                            tint = if (isNormalDowngraded) c.orange else c.green,
                        )
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            AAText(displayLabel, font = AAFonts.body, color = c.label, maxLines = 1)
                            if (isNormalDowngraded) {
                                AAText(
                                    "已切回标准保护 · 已拦截",
                                    font = AAFonts.caption,
                                    color = c.orange,
                                    maxLines = 1,
                                )
                            } else {
                                AAText(
                                    runCatching { SasCrypto.formatKeyFingerprint(rec.devicePub) }.getOrDefault(rec.devicePub),
                                    font = AAFonts.caption2,
                                    color = c.secondaryLabel,
                                    mono = true,
                                    maxLines = 1,
                                )
                            }
                        }
                        if (isNormalDowngraded) {
                            AAText(
                                "更新信任",
                                font = AAFonts.subheadline,
                                weight = 500,
                                color = c.orange,
                                modifier = Modifier.pressable(Press.Dim) { state.requestNormalFallbackConfirm(rec.deviceId) },
                            )
                        }
                        AAText(
                            "取消配对",
                            font = AAFonts.subheadline,
                            color = c.red,
                            modifier = Modifier.pressable(Press.Dim) { state.requestUnpairDeviceConfirm(rec.deviceId) },
                        )
                    }
                }
            }
        }

        SettingsSection(title = "本地存储") {
            Row(
                Modifier
                    .fillMaxWidth()
                    .pressable(Press.Dim) { state.clearOfflineCache() }
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                    AASymbol("Trash2", size = 18.dp, tint = c.secondaryLabel)
                }
                AAText("清空本地列表缓存", font = AAFonts.body, color = c.label)
            }
        }
    }
}

// ── About Subpage ──

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SettingsAboutPage(
    state: AppState,
    hairline: Color,
    onOpenPrivacy: () -> Unit,
) {
    val c = AA.colors
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val update = state.appUpdateState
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
        "发现新版本时在后台自动下载，就绪后提醒安装"
    } else {
        val storeName = update.storeDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: "应用商店"
        val lead = if (storeName.first().code < 128 && storeName.first().isLetterOrDigit()) " " else ""
        val trail = if (storeName.last().code < 128 && storeName.last().isLetterOrDigit()) " " else ""
        "通过${lead}${storeName}${trail}安装，更新由商店统一管理"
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
            AAText(
                "版本 ${BuildConfig.VERSION_NAME} · Android v3",
                font = AAFonts.footnote,
                color = c.secondaryLabel,
                tabularNums = true,
            )
        }

        SettingsSection(title = "软件更新") {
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
                        AAText(
                            text = "当前版本 · v$currentClean",
                            font = AAFonts.body,
                            color = c.label,
                            tabularNums = true,
                            maxLines = 1,
                        )
                        AAText(
                            text = statusText,
                            font = AAFonts.caption,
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
                        AASpinner(size = 16.dp, color = c.secondaryLabel)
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
                        AASymbol("CircleAlert", size = 15.dp, tint = c.red, modifier = Modifier.padding(top = 1.dp))
                        AAText(cleanErr, font = AAFonts.caption, color = c.red, modifier = Modifier.weight(1f))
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
                                title = "前往商店更新",
                                symbol = "ArrowUpRight",
                                prominent = true,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.openStoreUpdatePage(context)
                                },
                            )
                        }

                        update.status == AppUpdateStatus.READY -> {
                            SettingsUpdatePill(
                                title = "立即安装",
                                symbol = "RotateCcw",
                                prominent = true,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.installAppUpdate(context)
                                },
                            )
                        }

                        update.status == AppUpdateStatus.DOWNLOADING -> {
                            SettingsUpdatePill(
                                title = "停止下载",
                                symbol = "X",
                                prominent = false,
                                outlined = true,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.cancelAppUpdateDownload()
                                },
                            )
                        }

                        !latestClean.isNullOrBlank() && (
                            update.status == AppUpdateStatus.AVAILABLE ||
                                update.status == AppUpdateStatus.ERROR
                        ) -> {
                            SettingsUpdatePill(
                                title = "立即下载",
                                symbol = "ArrowDownToLine",
                                prominent = true,
                                enabled = !update.isBusy,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.downloadAppUpdate()
                                },
                            )
                        }

                        else -> {
                            SettingsUpdatePill(
                                title = if (update.status == AppUpdateStatus.CHECKING) "正在检查…" else "检查更新",
                                symbol = if (update.status == AppUpdateStatus.CHECKING) null else "RefreshCw",
                                prominent = false,
                                enabled = !update.isBusy,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.checkForAppUpdates(manual = true)
                                },
                            )
                        }
                    }

                    if (!latestClean.isNullOrBlank()) {
                        SettingsUpdatePill(
                            title = "查看更新详情",
                            prominent = false,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                state.updateSheetOpen = true
                            },
                        )
                        if (!update.isBusy) {
                            SettingsUpdatePill(
                                title = "检查更新",
                                symbol = "RefreshCw",
                                prominent = false,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.checkForAppUpdates(manual = true)
                                },
                            )
                        }
                    }
                }
            }

            SettingsDivider(hairline, indent = 16.dp)

            Box(Modifier.padding(horizontal = 16.dp, vertical = 10.dp)) {
                SettingsToggleRow(
                    title = "自动下载更新",
                    subtitle = autoDownloadSubtitle,
                    checked = update.supportsInAppApkUpdate && update.autoDownload,
                    enabled = update.supportsInAppApkUpdate && !update.isBusy,
                    onCheckedChange = { state.updateAutoDownload(it) },
                )
            }

            SettingsDivider(hairline, indent = 16.dp)

            Box(Modifier.padding(horizontal = 16.dp, vertical = 10.dp)) {
                SettingsToggleRow(
                    title = "接收预览版更新",
                    subtitle = "抢先体验测试版新功能，稳定性可能不如正式版",
                    checked = update.allowPrerelease,
                    enabled = update.status != AppUpdateStatus.CHECKING &&
                        update.status != AppUpdateStatus.VERIFYING &&
                        update.status != AppUpdateStatus.INSTALLING,
                    onCheckedChange = { state.updateAllowPrerelease(it) },
                )
            }
        }

        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(20.dp))
                .background(c.sheetCard),
        ) {
            SettingsNavRow("隐私政策与加密说明", "ShieldCheck", onClick = onOpenPrivacy)
            SettingsDivider(hairline, indent = 18.dp)
            SettingsValueRow("界面字体", "MiSans")
        }

        AAText(
            "本应用界面与正文使用小米科技有限责任公司（Xiaomi Inc.）的 MiSans 字体，遵循《MiSans 字体知识产权许可协议》。",
            font = AAFonts.caption,
            color = c.secondaryLabel,
            modifier = Modifier.padding(horizontal = 12.dp),
        )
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
        font = AAFonts.footnote,
        onClick = onClick,
    )
}

private val ABOUT_CHECK_TIME_FMT: DateTimeFormatter = DateTimeFormatter.ofPattern("MM-dd HH:mm", Locale.CHINA)

private fun formatLastCheckedAgo(epochMs: Long?): String? {
    val ts = epochMs?.takeIf { it > 0L } ?: return null
    val seconds = Duration.between(Instant.ofEpochMilli(ts), Instant.now()).seconds.coerceAtLeast(0L)
    return when {
        seconds < 60L -> "刚刚"
        seconds < 3600L -> "${(seconds + 30L) / 60L} 分钟前"
        seconds < 86_400L -> "${(seconds + 1800L) / 3600L} 小时前"
        else -> Instant.ofEpochMilli(ts).atZone(ZoneId.systemDefault()).format(ABOUT_CHECK_TIME_FMT)
    }
}

private fun formatAboutUpdateStatus(update: AppUpdateState, latestClean: String?): String {
    val lastChecked = formatLastCheckedAgo(update.lastCheckedAtMs)
    return when (update.status) {
        AppUpdateStatus.CHECKING -> "正在检查更新…"
        AppUpdateStatus.READY -> if (!latestClean.isNullOrBlank()) "新版本 v$latestClean 已准备就绪" else "更新已准备就绪"
        AppUpdateStatus.VERIFYING -> "正在校验安装包…"
        AppUpdateStatus.INSTALLING -> "正在打开系统安装程序…"
        AppUpdateStatus.DOWNLOADING -> {
            val ver = latestClean?.let { " v$it" }.orEmpty()
            val pct = update.progressPercent
            if (pct != null) "正在下载$ver（$pct%）" else "正在下载$ver…"
        }
        AppUpdateStatus.AVAILABLE -> {
            val base = if (!latestClean.isNullOrBlank()) "发现新版本 v$latestClean" else "发现新版本"
            if (update.isIgnored) "$base（已忽略提醒）" else base
        }
        AppUpdateStatus.ERROR -> "检查或下载未完成"
        AppUpdateStatus.UP_TO_DATE -> if (lastChecked != null) "已是最新版本 · 上次检查：$lastChecked" else "已是最新版本"
        AppUpdateStatus.IDLE -> if (lastChecked != null) "上次检查：$lastChecked" else "自动检查新版本更新"
    }
}

// ── Reusable iOS-Style Settings Primitives ──

@Composable
private fun SettingsSection(
    title: String,
    content: @Composable () -> Unit,
) {
    val c = AA.colors
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        AAText(
            title,
            font = AAFonts.subheadline,
            weight = 500,
            color = c.secondaryLabel,
            modifier = Modifier.padding(horizontal = 16.dp),
        )
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard),
        ) {
            content()
        }
    }
}

@Composable
private fun SettingsNavRow(
    title: String,
    symbol: String,
    value: String? = null,
    valueColor: Color = AA.colors.secondaryLabel,
    trailingSymbol: String = "ChevronRight",
    onClick: () -> Unit,
) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.width(24.dp), contentAlignment = Alignment.Center) {
            AASymbol(symbol, size = 19.dp, tint = c.secondaryLabel)
        }
        AAText(title, font = AAFonts.body, color = c.label, maxLines = 1, modifier = Modifier.weight(1f))
        if (!value.isNullOrBlank()) {
            AAText(value, font = AAFonts.subheadline, color = valueColor, tabularNums = true, maxLines = 1)
        }
        AASymbol(trailingSymbol, size = 14.dp, tint = c.tertiaryLabel)
    }
}

@Composable
private fun SettingsValueRow(title: String, value: String, mono: Boolean = false) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        AAText(title, font = AAFonts.body, color = c.label)
        Spacer(Modifier.weight(1f))
        AAText(value, font = AAFonts.subheadline, color = c.secondaryLabel, mono = mono, maxLines = 1)
    }
}

@Composable
private fun SettingsDivider(color: Color, indent: androidx.compose.ui.unit.Dp = 56.dp) {
    AAHairline(indent = indent, color = color)
}

@Composable
private fun SettingsToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    enabled: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val c = AA.colors
    Row(
        Modifier.fillMaxWidth().padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            AAText(title, font = AAFonts.body, color = if (enabled) c.label else c.secondaryLabel)
            AAText(subtitle, font = AAFonts.caption, color = c.secondaryLabel)
        }
        AASwitch(checked = checked, enabled = enabled, onChange = onCheckedChange)
    }
}

@Composable
private fun AASlider(
    value: Float,
    onValueChange: (Float) -> Unit,
    modifier: Modifier = Modifier,
    defaultTick: Float? = null,
) {
    val c = AA.colors
    val haptics = LocalHapticFeedback.current
    val currentOnChange by rememberUpdatedState(onValueChange)
    val clamped = value.coerceIn(0f, 1f)
    val density = LocalDensity.current
    val thumbSize = 24.dp
    val thumbPx = with(density) { thumbSize.toPx() }
    var snappedToTick by remember { mutableStateOf(false) }

    BoxWithConstraints(
        modifier = modifier.fillMaxWidth().height(32.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        val totalPx = with(density) { maxWidth.toPx() }.coerceAtLeast(thumbPx + 1f)
        val travelPx = (totalPx - thumbPx).coerceAtLeast(1f)

        fun updateFromX(x: Float) {
            val raw = ((x - thumbPx / 2f) / travelPx).coerceIn(0f, 1f)
            val tick = defaultTick
            val finalVal = if (tick != null && kotlin.math.abs(raw - tick) < 0.028f) {
                if (!snappedToTick) {
                    snappedToTick = true
                    haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
                }
                tick
            } else {
                snappedToTick = false
                raw
            }
            currentOnChange(finalVal)
        }

        Box(
            Modifier
                .fillMaxWidth()
                .height(32.dp)
                .pointerInput(travelPx) { detectTapGestures { updateFromX(it.x) } }
                .pointerInput(travelPx) {
                    detectHorizontalDragGestures { change, _ ->
                        change.consume()
                        updateFromX(change.position.x)
                    }
                },
            contentAlignment = Alignment.CenterStart,
        ) {
            val sliderTrack = if (LocalDark.current) Color.White.copy(alpha = 0.16f) else Color.Black.copy(alpha = 0.12f)
            Box(Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(50)).background(sliderTrack))
            Box(
                Modifier
                    .fillMaxWidth(fraction = ((clamped * travelPx + thumbPx / 2f) / totalPx).coerceIn(0f, 1f))
                    .height(4.dp)
                    .clip(RoundedCornerShape(50))
                    .background(c.label),
            )
            // iOS 27 center detent tick mark (`_showExtraSliderTick`)
            if (defaultTick != null) {
                val tickX = (defaultTick.coerceIn(0f, 1f) * travelPx + thumbPx / 2f - with(density) { 1.dp.toPx() }).roundToInt()
                Box(
                    Modifier
                        .offset { IntOffset(tickX, 0) }
                        .size(width = 2.dp, height = 10.dp)
                        .clip(RoundedCornerShape(50))
                        .background(if (LocalDark.current) Color.White.copy(alpha = 0.36f) else Color.Black.copy(alpha = 0.26f)),
                )
            }
            Box(
                Modifier
                    .offset { IntOffset((clamped * travelPx).roundToInt(), 0) }
                    .size(thumbSize)
                    .shadow(elevation = 3.dp, shape = CircleShape, clip = false)
                    .clip(CircleShape)
                    .background(Color.White)
                    .border(0.5.dp, Color.Black.copy(alpha = 0.10f), CircleShape),
            )
        }
    }
}
