package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.ResolvedSidebarProject
import dev.anywherelabs.uikit.LocalSidebarSurface
import dev.anywherelabs.uikit.SidebarEdgePolicy
import dev.anywherelabs.uikit.SidebarSurface
import dev.agentsanywhere.v3.core.merge.SessionTimeBucket
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.push.NotificationDeviceColor
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.design.AABrandMetrics
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.AccountAvatar
import dev.agentsanywhere.v3.design.AgentIcon
import dev.anywherelabs.uikit.BackdropPolicy
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassStage
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.LocalSurfaceState
import dev.anywherelabs.uikit.MenuItem
import dev.anywherelabs.uikit.MenuRequest
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SoftEdgeConfig
import dev.anywherelabs.uikit.SurfacePhase
import dev.anywherelabs.uikit.SurfaceState
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.rememberRestingBottomSafeInset
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

/** Exact 16-color semantic device palette matching Web / Desktop / iOS (`NotificationDeviceColor`, PR #1061). */
@Composable
fun semanticDeviceColor(deviceId: String?, customColor: String?, dark: Boolean = LocalDark.current): Color {
    val resolved = NotificationDeviceColor.resolve(deviceId, customColor)
    return if (resolved != null) Color(resolved.uiArgb(dark)) else Color(0xFF199E70)
}

/**
 * 1:1 Android counterpart to iOS `SidebarView.swift` & `web-v3/workbench-sidebar.tsx`:
 * - `AAWordmark(24f)` header (zero search box clutter)
 * - 2-pane horizontal slide (`iosSpring(0.26f, 1.0f)`): Pane 1 (Home) ↔ Pane 2 (Encrypted device drill-down)
 * - Exact iOS typography (`UIKitFonts.body` 17sp rows, `UIKitFonts.footnote` section headers & relative timestamps)
 * - Top `+ 新对话` outlined 42dp capsule + `云盘` 40dp capsule row
 * - Collapsible `工作设备`, `置顶` (`showAge = false`), `项目` (with `...` filter/sort popover + `+` create project),
 *   and `最近` (`今天 / 昨天 / 过去 7 天 / 更早` + `全部标为已读` + relative time)
 * - Selected session shows trailing `...` button; long-press / `...` opens anchored Liquid Glass `AAMenuHost`
 * - Bottom frosted floating Liquid Glass `[新对话]` pill (natural width) + circular Liquid Glass `[Avatar]`.
 */
private const val PROJECT_SESSION_PREVIEW_LIMIT = 8
private const val PROJECT_PREVIEW_LIMIT = 10
private const val RECENT_SESSION_PREVIEW_LIMIT = 20

private data class PartitionedSessions(
    val visible: List<MergedSessionSummary>,
    val overflowCount: Int,
)

private fun partitionProjectSessions(
    sessions: List<MergedSessionSummary>,
    showAll: Boolean,
    activeDestination: PrimaryDestination,
): PartitionedSessions {
    if (showAll || sessions.size <= PROJECT_SESSION_PREVIEW_LIMIT) {
        return PartitionedSessions(sessions, 0)
    }
    val visible = sessions.take(PROJECT_SESSION_PREVIEW_LIMIT).toMutableList()
    if (activeDestination is PrimaryDestination.Conversation) {
        val alreadyVisible = visible.any { it.deviceId == activeDestination.deviceId && it.id == activeDestination.sessionId }
        if (!alreadyVisible) {
            sessions.firstOrNull { it.deviceId == activeDestination.deviceId && it.id == activeDestination.sessionId }
                ?.let { visible.add(it) }
        }
    }
    return PartitionedSessions(visible, (sessions.size - visible.size).coerceAtLeast(0))
}

private fun partitionRegularProjects(
    projects: List<ResolvedSidebarProject>,
    showAll: Boolean,
    activeDestination: PrimaryDestination,
): Pair<List<ResolvedSidebarProject>, Int> {
    if (showAll || projects.size <= PROJECT_PREVIEW_LIMIT) {
        return projects to 0
    }
    val visible = projects.take(PROJECT_PREVIEW_LIMIT).toMutableList()
    if (activeDestination is PrimaryDestination.Conversation) {
        val alreadyVisible = visible.any { p -> p.sessions.any { it.deviceId == activeDestination.deviceId && it.id == activeDestination.sessionId } }
        if (!alreadyVisible) {
            projects.firstOrNull { p -> p.sessions.any { it.deviceId == activeDestination.deviceId && it.id == activeDestination.sessionId } }
                ?.let { visible.add(it) }
        }
    }
    return visible to (projects.size - visible.size).coerceAtLeast(0)
}

@Composable
fun Sidebar() {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    val c = UIKit.colors
    val dark = LocalDark.current
    val surface = LocalSidebarSurface.current ?: SidebarSurface(
        background = c.background,
        selectionFill = c.sidebarSelectionFill,
        isElevatedGrey = false,
    )
    val parentSurface = LocalSurfaceState.current
    val sidebarSurface = remember(parentSurface) { SurfaceState(parent = parentSurface) }
    val homeListState = rememberLazyListState()
    val drillListState = rememberLazyListState()
    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = rememberRestingBottomSafeInset()
    val topHeaderHeight = SidebarEdgePolicy.topHeaderHeightDp(statusTop.value).dp
    val bottomBarHeight = navBottom + 72.dp
    val haptics = LocalHapticFeedback.current

    var drillDeviceId by remember { mutableStateOf<String?>(null) }
    var retainedDrillDeviceId by remember { mutableStateOf<String?>(null) }
    var devicesExpanded by remember { mutableStateOf(true) }
    var pinnedExpanded by remember { mutableStateOf(true) }
    var projectsExpanded by remember { mutableStateOf(true) }
    var recentExpanded by remember { mutableStateOf(true) }
    var collapsedProjects by remember { mutableStateOf<Set<String>>(emptySet()) }
    var expandedSessionProjects by remember { mutableStateOf<Set<String>>(emptySet()) }
    var showAllProjects by remember { mutableStateOf(false) }
    var showAllRecent by remember { mutableStateOf(false) }
    var showAllEncProjects by remember { mutableStateOf(false) }
    var showAllEncRecent by remember { mutableStateOf(false) }
    var encPinnedExpanded by remember { mutableStateOf(true) }
    var encProjectsExpanded by remember { mutableStateOf(true) }
    var encRecentExpanded by remember { mutableStateOf(true) }
    var filterDeviceId by remember { mutableStateOf("all") }
    var filterAgentId by remember { mutableStateOf("all") }
    var filterMenuAnchor by remember { mutableStateOf(Rect.Zero) }
    var renamingProject by remember { mutableStateOf<ResolvedSidebarProject?>(null) }
    var creatingProjectForDevice by remember { mutableStateOf<String?>(null) }
    var pasteShareInviteOpen by remember { mutableStateOf(false) }
    var addDeviceBtnAnchor by remember { mutableStateOf(Rect.Zero) }

    // Zero-recomposition GPU drill-down slide: `drillAnim.value` is read ONLY inside `graphicsLayer`
    // draw lambdas (0 recompositions/frame vs 30 full 2,000-line Sidebar recompositions before!).
    val drillAnim = remember { Animatable(0f) }

    LaunchedEffect(drillDeviceId) {
        val currentId = drillDeviceId
        val target = if (currentId != null) 1f else 0f
        if (currentId != null) {
            val needsMountFirst = retainedDrillDeviceId != currentId
            retainedDrillDeviceId = currentId
            showAllEncProjects = false
            showAllEncRecent = false
            encPinnedExpanded = true
            encProjectsExpanded = true
            encRecentExpanded = true
            if (needsMountFirst) {
                // Commit Pane 2 offscreen at `+paneWidthPx` for 2 frames before starting the spring
                // clock (1:1 iOS `openEncryptedDrill`) so LazyColumn composition, measurement, and
                // initial RenderNode upload finish BEFORE Frame 0 of the horizontal slide!
                withFrameNanos { }
                withFrameNanos { }
            }
        }
        if (abs(drillAnim.value - target) > 0.001f) {
            sidebarSurface.ownPhase = SurfacePhase.Transitioning
            try {
                drillAnim.animateTo(target, iosSpring(0.24f, 0.96f, 0.001f))
            } finally {
                sidebarSurface.ownPhase = SurfacePhase.Active
                if (drillDeviceId == null && drillAnim.value < 0.005f) {
                    retainedDrillDeviceId = null
                }
            }
        } else {
            if (drillDeviceId == null) retainedDrillDeviceId = null
        }
        // Defer remote device activation/refresh until AFTER the 240ms horizontal slide settles
        // (1:1 iOS `SidebarView.swift:1354`) so incoming RPC mutations never stall mid-animation.
        if (currentId != null && drillDeviceId == currentId) {
            val dev = workspace.devices.firstOrNull { it.id == currentId }
            if (dev != null && dev.presence == "online") {
                val isEncrypted = dev.modeHint == "encrypted"
                if (!isEncrypted || assembly.deviceTopology.isDevicePaired(currentId)) {
                    assembly.deviceTopology.activateEncryptedDevice(currentId)
                }
            }
        }
    }
    LaunchedEffect(workspace.devices, workspace.trustStoreRevision, drillDeviceId) {
        val current = drillDeviceId ?: return@LaunchedEffect
        val dev = workspace.devices.firstOrNull { it.id == current }
        if (dev == null || !assembly.deviceTopology.isIsolatedSidebarDevice(dev)) drillDeviceId = null
    }

    val sidebarCurrentlyOpen = if (surface.isElevatedGrey) navigation.splitSidebarOpen else navigation.drawerOpen
    BackHandler(enabled = drillDeviceId != null && sidebarCurrentlyOpen) {
        drillDeviceId = null
    }

    // Both remote encrypted devices and shared devices stay isolated under "Work Devices" and drill into Pane 2.
    val isolatedDeviceIds = remember(workspace.devices, workspace.trustStoreRevision) {
        workspace.devices.filter { assembly.deviceTopology.isIsolatedSidebarDevice(it) }.map { it.id }.toSet()
    }
    val homeNonIsolatedDevices = remember(workspace.devices, isolatedDeviceIds) {
        workspace.devices.filterNot { it.id in isolatedDeviceIds }
    }
    val homeDeviceIds = remember(homeNonIsolatedDevices) {
        homeNonIsolatedDevices.map { it.id }
    }
    val filteredDeviceIds = remember(homeDeviceIds, filterDeviceId) {
        if (filterDeviceId == "all") homeDeviceIds else homeDeviceIds.filter { it == filterDeviceId }
    }
    val availableAgentsForFilter = remember(workspace.mergeState, workspace.projectsByDevice, homeDeviceIds) {
        workspace.visibleMergedSessions
            .filter { it.deviceId in homeDeviceIds && it.agent.isNotBlank() }
            .map { it.agent }
            .distinct()
            .sortedBy { agentDisplayName(it, null).lowercase() }
    }
    val hasActiveFilter = filterDeviceId != "all" || filterAgentId != "all"

    val rawHomeSections = remember(filteredDeviceIds, workspace.mergeState, workspace.projectsByDevice, settings.sortMode) {
        assembly.sidebarProjection.sidebarSections(deviceIds = filteredDeviceIds)
    }
    val homeSections = remember(rawHomeSections, filterAgentId) {
        if (filterAgentId == "all") rawHomeSections
        else rawHomeSections.copy(
            pinned = rawHomeSections.pinned.mapNotNull { p ->
                val filtered = p.sessions.filter { it.agent == filterAgentId }
                if (filtered.isEmpty()) null else p.copy(sessions = filtered)
            },
            regular = rawHomeSections.regular.mapNotNull { p ->
                val filtered = p.sessions.filter { it.agent == filterAgentId }
                if (filtered.isEmpty()) null else p.copy(sessions = filtered)
            },
            recentTemporary = rawHomeSections.recentTemporary.filter { it.agent == filterAgentId },
        )
    }
    val homePinnedSessions = remember(workspace.mergeState, workspace.projectsByDevice, filteredDeviceIds, filterAgentId) {
        workspace.visibleMergedSessions.filter {
            it.pinned &&
                it.deviceId in filteredDeviceIds &&
                (filterAgentId == "all" || it.agent == filterAgentId)
        }
    }
    val cappedHomeRecent = remember(homeSections.recentTemporary, showAllRecent) {
        if (showAllRecent) homeSections.recentTemporary else homeSections.recentTemporary.take(RECENT_SESSION_PREVIEW_LIMIT)
    }
    val groupedHomeRecent = remember(cappedHomeRecent) {
        val now = java.time.Instant.ofEpochMilli(kernel.peripherals.clock.nowMs())
        cappedHomeRecent.groupBy { SidebarTree.timeBucket(it.updatedAt, now = now) }
    }
    val signedInUser = (workspace.authState as? AuthState.SignedIn)?.user

    fun openSessionContextMenu(session: MergedSessionSummary, anchor: Rect) {
        navigation.activeMenu = MenuRequest(
            anchor = anchor,
            alignEnd = true,
            items = listOf(
                MenuItem(l10n("打开对话"), "MessageSquareText") { navigation.openConversation(session.deviceId, session.id) },
                MenuItem(if (session.pinned) l10n("取消置顶") else l10n("置顶"), if (session.pinned) "PinOff" else "Pin") {
                    assembly.sidebarProjection.togglePinSession(session.deviceId, session.id, !session.pinned)
                },
                MenuItem(l10n("重命名"), "Pencil") {
                    navigation.openRenameConversationPrompt(session.deviceId, session.id, session.title)
                },
                MenuItem(l10n("复制对话 ID"), "Copy", divider = true) {
                    assembly.bridgeCoordinator.copyToClipboard(session.id)
                    navigation.showToast(l10n("已复制对话 ID"), "success")
                },
                MenuItem(l10n("隐藏对话"), "EyeOff") { assembly.sidebarProjection.hideSession(session.deviceId, session.id) },
            ),
        )
    }

    fun openProjectContextMenu(project: ResolvedSidebarProject, anchor: Rect) {
        navigation.activeMenu = MenuRequest(
            anchor = anchor,
            alignEnd = true,
            items = listOf(
                MenuItem(l10n("在此项目新建对话"), "SquarePen") {
                    navigation.openNewConversation(deviceId = project.deviceId, cwd = project.cwd)
                },
                MenuItem(if (project.pinned) l10n("取消置顶") else l10n("置顶项目"), if (project.pinned) "PinOff" else "Pin") {
                    assembly.sidebarProjection.togglePinProject(project.deviceId, project.projectId, project.cwd, project.name, !project.pinned)
                },
                MenuItem(l10n("重命名项目"), "Pencil") { renamingProject = project },
                MenuItem(l10n("隐藏项目"), "EyeOff", divider = true) {
                    assembly.sidebarProjection.hideProject(project.deviceId, project.projectId, project.cwd, project.name)
                },
            ),
        )
    }

    fun openDeviceContextMenu(device: ListDevicesResponseDeviceRecord, anchor: Rect) {
        val shared = assembly.deviceTopology.isSharedDevice(device)
        val lanMeta = workspace.lanDeviceMeta(device.id)
        val isLanDirect = lanMeta is dev.agentsanywhere.v3.core.lan.LanDeviceMeta.Direct
        val isLanRelayed = lanMeta is dev.agentsanywhere.v3.core.lan.LanDeviceMeta.Relayed
        val isCloudRelayed = (lanMeta as? dev.agentsanywhere.v3.core.lan.LanDeviceMeta.Relayed)?.entry?.viaCloud == true
        val isLan = lanMeta != null
        val items = mutableListOf(
            MenuItem(l10n("打开设备页"), "Monitor") { navigation.openDevice(device.id) },
            MenuItem(l10n("设备设置"), "Settings") { navigation.openDeviceSettings(device.id) },
        )
        if (isLan) {
            if (lanMeta is dev.agentsanywhere.v3.core.lan.LanDeviceMeta.Relayed) {
                items.add(
                    MenuItem(
                        l10n("中转链路"),
                        if (isCloudRelayed) "Waypoints" else "Wifi",
                    ) {
                        navigation.openDeviceSettings(device.id, dev.agentsanywhere.v3.DeviceSettingsSection.LAN_CONNECTION)
                    },
                )
                if (lanMeta.entry.viaCloud) {
                    items.add(
                        MenuItem(l10n("中转主机本地直连设置"), "Wifi") {
                            navigation.openDeviceSettings(
                                lanMeta.entry.relayHostDeviceId,
                                dev.agentsanywhere.v3.DeviceSettingsSection.LAN_CONNECTION,
                            )
                        },
                    )
                }
            }
            items.add(MenuItem(l10n("重新连接"), "RefreshCw") { workspace.reconnectLanPeer(device.id) })
        } else if (!shared) {
            items.add(
                MenuItem(l10n("本地直连"), "Wifi") {
                    navigation.openDeviceSettings(device.id, dev.agentsanywhere.v3.DeviceSettingsSection.LAN_CONNECTION)
                },
            )
            items.add(
                MenuItem(l10n("分享设备"), "Users") {
                    navigation.openDeviceSettings(device.id, dev.agentsanywhere.v3.DeviceSettingsSection.SHARING)
                },
            )
        }
        items.add(MenuItem(l10n("在此设备新建对话"), "SquarePen") { navigation.openNewConversation(deviceId = device.id) })
        items.add(
            MenuItem(l10n("复制设备 ID"), "Copy", divider = true) {
                assembly.bridgeCoordinator.copyToClipboard(device.id)
                navigation.showToast(l10n("已复制设备 ID"), "success")
            },
        )
        if (isLanDirect) {
            items.add(
                MenuItem(l10n("断开连接"), "WifiOff", destructive = true, divider = true) {
                    navigation.openDeviceSettings(device.id, dev.agentsanywhere.v3.DeviceSettingsSection.GENERAL)
                },
            )
        } else if (!isLan) {
            if (assembly.deviceTopology.isDeviceNormalDowngraded(device)) {
                items.add(
                    MenuItem(l10n("以标准保护重新连接"), "ShieldAlert", destructive = true) {
                        assembly.deviceTrust.requestNormalFallbackConfirm(device.id)
                    },
                )
            } else if (device.modeHint == "encrypted" && !assembly.deviceTopology.isDevicePaired(device.id)) {
                items.add(
                    MenuItem(l10n("核对 8 位安全码"), "ShieldCheck") {
                        navigation.sasPairingSheet = SasPairingUiState.Ready(device.id, assembly.deviceTopology.resolveDeviceName(device.id))
                    },
                )
            }
            if (assembly.deviceTopology.isDevicePaired(device.id)) {
                items.add(
                    MenuItem(l10n("取消配对"), "Unlink", destructive = true, divider = true) {
                        assembly.deviceTrust.requestUnpairDeviceConfirm(device.id)
                    },
                )
            }
            if (shared) {
                items.add(
                    MenuItem(l10n("退出共享"), "LogOut", destructive = true, divider = !assembly.deviceTopology.isDevicePaired(device.id)) {
                        navigation.openDeviceSettings(device.id, dev.agentsanywhere.v3.DeviceSettingsSection.GENERAL)
                    },
                )
            }
        }
        navigation.activeMenu = MenuRequest(anchor = anchor, alignEnd = true, items = items)
    }

    val densityScale = LocalDensity.current.density
    val topSoftEdgeHeight = SidebarEdgePolicy.topSoftEdgeHeightDp(statusTop.value).dp
    val topSoftEdgePlateau = SidebarEdgePolicy.topSoftEdgeSafeInsetDp(statusTop.value).dp
    val topEdgeAlphaProvider: () -> Float = remember(homeListState, drillListState, drillAnim, densityScale) {
        {
            val homeAlpha = SidebarEdgePolicy.scrollActivationAlpha(
                firstVisibleItemIndex = homeListState.firstVisibleItemIndex,
                firstVisibleItemScrollOffsetPx = homeListState.firstVisibleItemScrollOffset,
                density = densityScale,
            )
            val drillAlpha = SidebarEdgePolicy.scrollActivationAlpha(
                firstVisibleItemIndex = drillListState.firstVisibleItemIndex,
                firstVisibleItemScrollOffsetPx = drillListState.firstVisibleItemScrollOffset,
                density = densityScale,
            )
            SidebarEdgePolicy.blendedScrollActivationAlpha(
                homeAlpha = homeAlpha,
                drillAlpha = drillAlpha,
                drillProgress = drillAnim.value,
            )
        }
    }

    CompositionLocalProvider(LocalSurfaceState provides sidebarSurface) {
        GlassStage(
            backdrop = BackdropPolicy.Live,
            background = surface.background,
            topEdge = SoftEdgeConfig(
                safeInset = topSoftEdgePlateau,
                explicitHeight = topSoftEdgeHeight,
                tintColor = surface.background,
                visibilityAlpha = topEdgeAlphaProvider,
            ),
            topBar = {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .windowInsetsPadding(WindowInsets.statusBars)
                        .padding(start = 16.dp, end = 16.dp, top = 4.dp)
                        .height(44.dp),
                    contentAlignment = Alignment.CenterStart,
                ) {
                    AAWordmark(fontSize = 24f)
                }
            },
            bottomBar = {
                // Bottom floating Liquid Glass `[新对话] <--- Spacer ---> [Glass Circle Avatar]`:
                // Zero bottom blur and zero fade overlay (aligned 1:1 with iOS `527fa2d42`) so list rows
                // run full-bleed all the way to the screen bottom right underneath the floating glass bar.
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = navBottom + 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    GlassButton(
                        title = l10n("新对话"),
                        symbol = "SquarePen",
                        prominent = true,
                        height = 48.dp,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            navigation.openNewConversation(deviceId = drillDeviceId)
                        },
                    )
                    Spacer(Modifier.weight(1f))
                    Box(
                        Modifier
                            .size(48.dp)
                            .pressable(Press.Scale, label = if (signedInUser != null) l10n("账号与设置") else l10n("设置")) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                // Keep the sidebar drawer open behind the sheet (1:1 iOS `SidebarView.swift`).
                                navigation.settingsOpen = true
                            }
                            .glass(CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (signedInUser != null) {
                            AccountAvatar(
                                name = signedInUser.label,
                                size = 38.dp,
                                avatarUrl = workspace.currentUserAvatarUrl,
                            )
                        } else {
                            UIKitSymbol("Settings", size = 20.dp, tint = c.label)
                        }
                    }
                    AnimatedVisibility(
                        visible = assembly.appUpdateCoordinator.appUpdateState.showsSidebarIndicator,
                        enter = fadeIn(UIKitMotion.iosTween(180)) + scaleIn(
                            initialScale = 0.85f,
                            animationSpec = iosSpring(0.24f, 0.92f),
                        ),
                        exit = fadeOut(UIKitMotion.iosTween(140)) + scaleOut(
                            targetScale = 0.85f,
                            animationSpec = UIKitMotion.iosTween(140),
                        ),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Spacer(Modifier.width(8.dp))
                            SidebarUpdateIndicatorButton(
                                update = assembly.appUpdateCoordinator.appUpdateState,
                                ringColor = surface.background,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    navigation.updateSheetOpen = true
                                },
                            )
                        }
                    }
                }
            },
        ) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
                val paneWidthPx = with(LocalDensity.current) { maxWidth.toPx() }
        // ── Pane 1: Home Workbench Pane (kept stably mounted so returning back has 0 LazyColumn rebuild stall;
        //    at `p >= 0.999f`, `alpha = 0f` skips HWUI draw and `-paneWidthPx` moves it outside clip/hit bounds). ──
        LazyColumn(
            state = homeListState,
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    val p = drillAnim.value
                    translationX = -paneWidthPx * p
                    alpha = if (p >= 0.999f) 0f else 1f - 0.15f * p
                },
            contentPadding = PaddingValues(
                start = 10.dp,
                end = 10.dp,
                top = topHeaderHeight,
                bottom = bottomBarHeight + 24.dp,
            ),
        ) {
                // 1. Top Primary Group: `+ 新对话` 42dp outlined capsule + `云盘` 40dp capsule row
                item(key = "top_actions") {
                    val isNewSelected = navigation.destination is PrimaryDestination.NewSession
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .height(42.dp)
                                .clip(ContinuousCapsule)
                                .background(if (isNewSelected) surface.selectionFill else Color.Transparent)
                                .border(
                                    1.dp,
                                    if (surface.isElevatedGrey) {
                                        if (dark) Color.White.copy(alpha = 0.12f) else Color.Black.copy(alpha = 0.10f)
                                    } else {
                                        c.secondaryControlStroke.copy(alpha = 0.72f)
                                    },
                                    ContinuousCapsule,
                                )
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    navigation.openNewConversation()
                                }
                                .padding(horizontal = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(9.dp),
                        ) {
                            UIKitSymbol("Plus", size = 17.dp, tint = c.label)
                            UIKitText(l10n("新对话"), font = UIKitFonts.callout, weight = 500, color = c.label)
                        }
                        if (workspace.isSignedInCloud) {
                            SidebarCapsuleRow(
                                title = l10n("云盘"),
                                symbol = "Cloud",
                                selected = navigation.destination is PrimaryDestination.Drive,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    navigation.openDrive("/")
                                },
                            )
                        }
                        SidebarCapsuleOrchesRow(
                            title = "Orches",
                            selected = navigation.destination is PrimaryDestination.Orches,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                navigation.openOrches()
                            },
                        )
                    }
                }

                // 2. `工作设备` Section (always visible even when only 1 LAN primary host is connected)
                item(key = "sec_devices") {
                    SidebarCollapsibleHeader(
                        title = l10n("工作设备"),
                        expanded = devicesExpanded,
                        onToggle = { devicesExpanded = !devicesExpanded },
                        trailing = if (workspace.isSignedInCloud) {
                            {
                                Box(
                                    Modifier
                                        .size(28.dp)
                                        .onGloballyPositioned { addDeviceBtnAnchor = it.boundsInRoot() }
                                        .pressable(Press.Dim, label = l10n("添加工作设备")) {
                                            navigation.activeMenu = MenuRequest(
                                                anchor = addDeviceBtnAnchor,
                                                alignEnd = true,
                                                items = listOf(
                                                    MenuItem(l10n("加入共享设备（粘贴链接）"), "UserPlus") {
                                                        pasteShareInviteOpen = true
                                                    },
                                                    MenuItem(l10n("添加自己的电脑"), "Laptop") {
                                                        navigation.showToast(l10n("在电脑上安装并登录 Agents Anywhere 即可自动连接工作设备"), "info")
                                                    },
                                                ),
                                            )
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    UIKitSymbol("Plus", size = 15.dp, tint = c.secondaryLabel)
                                }
                            }
                        } else {
                            null
                        },
                    )
                }
                if (devicesExpanded) {
                    if (workspace.devicesError != null && workspace.devices.isEmpty()) {
                        item(key = "dev_err") {
                            UIKitText(workspace.devicesError!!, font = UIKitFonts.footnote, color = c.red, modifier = Modifier.padding(12.dp))
                        }
                    } else if (workspace.devices.isEmpty() && !workspace.devicesLoaded) {
                        item(key = "dev_loading") {
                            Row(
                                Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                UIKitSpinner(14.dp)
                                UIKitText(l10n("正在连接设备…"), font = UIKitFonts.footnote, color = c.secondaryLabel)
                            }
                        }
                    } else if (workspace.devices.isEmpty()) {
                        item(key = "dev_empty") {
                            UIKitText(
                                l10n("还没有已连接的工作设备"),
                                font = UIKitFonts.footnote,
                                color = c.secondaryLabel,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                            )
                        }
                    } else {
                        items(workspace.devices, key = { "dev_${it.id}" }) { device ->
                            val isIsolated = assembly.deviceTopology.isIsolatedSidebarDevice(device)
                            SidebarDeviceRow(
                                device = device,
                                displayName = assembly.deviceTopology.resolveDeviceName(device.id),
                                resolvedColor = assembly.deviceTopology.resolveDeviceColor(device.id),
                                isPaired = assembly.deviceTopology.isDevicePaired(device.id),
                                isDowngraded = assembly.deviceTopology.isDeviceDowngraded(device),
                                isLanDevice = workspace.isLanDevice(device.id),
                                isCloudRelayed = workspace.isCloudRelayedLanDevice(device.id),
                                showsDrillChevron = isIsolated,
                                selected = (navigation.destination as? PrimaryDestination.Device)?.deviceId == device.id,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    if (isIsolated) {
                                        // 1:1 iOS `SidebarView.swift:333`: drill smoothly into Pane 2
                                        // without tearing down / navigating the main WebView mid-slide;
                                        // tapping the device card header in Pane 2 opens the Device page.
                                        drillDeviceId = device.id
                                    } else {
                                        navigation.openDevice(device.id)
                                    }
                                },
                                onLongClick = { anchor ->
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    openDeviceContextMenu(device, anchor)
                                },
                            )
                        }
                    }
                }

                // 3. `置顶` Section (`showAge = false`, shows device color dot badge on pinned items)
                val hasPinned = homeSections.pinned.isNotEmpty() || homePinnedSessions.isNotEmpty()
                if (hasPinned) {
                    item(key = "sec_pinned") {
                        SidebarCollapsibleHeader(
                            title = l10n("置顶"),
                            expanded = pinnedExpanded,
                            onToggle = { pinnedExpanded = !pinnedExpanded },
                        )
                    }
                    if (pinnedExpanded) {
                        for (proj in homeSections.pinned) {
                            val collapsed = proj.id in collapsedProjects
                            item(key = "pin_proj_${proj.id}") {
                                SidebarProjectRow(
                                    project = proj,
                                    collapsed = collapsed,
                                    deviceColor = workspace.devices.firstOrNull { it.id == proj.deviceId }?.color,
                                    showDeviceDot = true,
                                    onToggle = {
                                        collapsedProjects = if (collapsed) collapsedProjects - proj.id else collapsedProjects + proj.id
                                    },
                                    onNewSession = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        navigation.openNewConversation(deviceId = proj.deviceId, cwd = proj.cwd)
                                    },
                                    onLongClick = { anchor ->
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        openProjectContextMenu(proj, anchor)
                                    },
                                )
                            }
                            if (!collapsed) {
                                val showAll = proj.id in expandedSessionProjects
                                val part = partitionProjectSessions(proj.sessions, showAll, navigation.destination)
                                items(part.visible, key = { "pin_ps_${proj.id}_${it.id}" }) { s ->
                                    SidebarSessionRow(
                                        session = s,
                                        indented = true,
                                        showAge = false,
                                        unreadVisible = settings.isSessionUnreadVisible(s),
                                        selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                        onClick = { navigation.openConversation(s.deviceId, s.id) },
                                        onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                                    )
                                }
                                if (part.overflowCount > 0 || (showAll && proj.sessions.size > PROJECT_SESSION_PREVIEW_LIMIT)) {
                                    item(key = "pin_more_${proj.id}") {
                                        SidebarShowMoreRow(
                                            text = if (showAll) l10n("收起对话") else l10n("展开其余 {0} 条对话", part.overflowCount),
                                            indented = true,
                                            onClick = {
                                                expandedSessionProjects = if (showAll) {
                                                    expandedSessionProjects - proj.id
                                                } else {
                                                    expandedSessionProjects + proj.id
                                                }
                                            },
                                        )
                                    }
                                }
                            }
                        }
                        items(homePinnedSessions, key = { "pin_s_${it.deviceId}_${it.id}" }) { s ->
                            SidebarSessionRow(
                                session = s,
                                indented = false,
                                deviceColor = workspace.devices.firstOrNull { it.id == s.deviceId }?.color,
                                showDeviceDot = true,
                                showAge = false,
                                unreadVisible = settings.isSessionUnreadVisible(s),
                                selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                onClick = { navigation.openConversation(s.deviceId, s.id) },
                                onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                            )
                        }
                    }
                }

                // 4. `项目` Section (3-dot filter/sort button + `+` create project)
                item(key = "sec_projects") {
                    SidebarCollapsibleHeader(
                        title = l10n("项目"),
                        expanded = projectsExpanded,
                        onToggle = { projectsExpanded = !projectsExpanded },
                        leadingAccessory = {
                            Box(
                                Modifier
                                    .size(28.dp)
                                    .onGloballyPositioned { filterMenuAnchor = it.boundsInRoot() }
                                    .pressable(Press.Dim, label = l10n("筛选项目与对话")) {
                                        val menuItems = mutableListOf<MenuItem>()
                                        menuItems.add(
                                            MenuItem(
                                                l10n("全部设备"),
                                                if (filterDeviceId == "all") "Check" else null,
                                            ) { filterDeviceId = "all" },
                                        )
                                        for (dev in homeNonIsolatedDevices) {
                                            menuItems.add(
                                                MenuItem(
                                                    assembly.deviceTopology.resolveDeviceName(dev.id),
                                                    if (filterDeviceId == dev.id) "Check" else null,
                                                ) { filterDeviceId = dev.id },
                                            )
                                        }
                                        if (availableAgentsForFilter.isNotEmpty()) {
                                            menuItems.add(
                                                MenuItem(
                                                    l10n("全部 Agent"),
                                                    if (filterAgentId == "all") "Check" else null,
                                                    divider = true,
                                                ) { filterAgentId = "all" },
                                            )
                                            for (ag in availableAgentsForFilter) {
                                                menuItems.add(
                                                    MenuItem(
                                                        agentDisplayName(ag, null),
                                                        if (filterAgentId == ag) "Check" else null,
                                                    ) { filterAgentId = ag },
                                                )
                                            }
                                        }
                                        menuItems.add(
                                            MenuItem(
                                                l10n("最近活动排序"),
                                                if (settings.sortMode == "recent") "Check" else null,
                                                divider = true,
                                            ) { settings.updateSortMode("recent") },
                                        )
                                        menuItems.add(
                                            MenuItem(
                                                l10n("手动排序"),
                                                if (settings.sortMode == "manual") "Check" else null,
                                            ) { settings.updateSortMode("manual") },
                                        )
                                        if (hasActiveFilter) {
                                            menuItems.add(
                                                MenuItem(l10n("清除筛选"), "X", divider = true) {
                                                    filterDeviceId = "all"
                                                    filterAgentId = "all"
                                                },
                                            )
                                        }
                                        navigation.activeMenu = MenuRequest(
                                            anchor = filterMenuAnchor,
                                            alignEnd = false,
                                            items = menuItems,
                                        )
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                UIKitSymbol("Ellipsis", size = 15.dp, tint = if (hasActiveFilter) c.label else c.secondaryLabel)
                                if (hasActiveFilter) {
                                    Box(
                                        Modifier
                                            .align(Alignment.TopEnd)
                                            .padding(top = 4.dp, end = 2.dp)
                                            .size(5.dp)
                                            .clip(CircleShape)
                                            .background(c.label),
                                    )
                                }
                            }
                        },
                        trailing = {
                            val accessibleDev = homeNonIsolatedDevices.firstOrNull { it.presence == "online" }
                            if (accessibleDev != null) {
                                Box(
                                    Modifier
                                        .size(28.dp)
                                        .pressable(Press.Dim, label = l10n("添加项目")) {
                                            creatingProjectForDevice = if (filterDeviceId != "all") filterDeviceId else accessibleDev.id
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    UIKitSymbol("Plus", size = 15.dp, tint = c.secondaryLabel)
                                }
                            }
                        },
                    )
                }
                if (projectsExpanded) {
                    if (homeSections.regular.isEmpty() && homeSections.recentTemporary.isEmpty() && !hasPinned) {
                        item(key = "proj_empty") {
                            Column(Modifier.padding(horizontal = 12.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                UIKitText(
                                    if (hasActiveFilter) l10n("没有符合当前筛选条件的项目或对话") else l10n("暂无项目，点按上方「新对话」即可开始"),
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                )
                                if (hasActiveFilter) {
                                    UIKitText(
                                        l10n("清除筛选条件"),
                                        font = UIKitFonts.footnote,
                                        weight = 500,
                                        color = c.label,
                                        modifier = Modifier.pressable(Press.Dim) {
                                            filterDeviceId = "all"
                                            filterAgentId = "all"
                                        },
                                    )
                                }
                            }
                        }
                    } else {
                        val (visibleProjects, hiddenProjectsCount) = partitionRegularProjects(
                            homeSections.regular,
                            showAllProjects,
                            navigation.destination,
                        )
                        for (proj in visibleProjects) {
                            val collapsed = proj.id in collapsedProjects
                            val hasDuplicateName = homeSections.regular.any {
                                it.id != proj.id && it.name.equals(proj.name, ignoreCase = true)
                            }
                            item(key = "reg_proj_${proj.id}") {
                                SidebarProjectRow(
                                    project = proj,
                                    collapsed = collapsed,
                                    deviceColor = workspace.devices.firstOrNull { it.id == proj.deviceId }?.color,
                                    showDeviceDot = hasDuplicateName,
                                    onToggle = {
                                        collapsedProjects = if (collapsed) collapsedProjects - proj.id else collapsedProjects + proj.id
                                    },
                                    onNewSession = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        navigation.openNewConversation(deviceId = proj.deviceId, cwd = proj.cwd)
                                    },
                                    onLongClick = { anchor ->
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        openProjectContextMenu(proj, anchor)
                                    },
                                )
                            }
                            if (!collapsed) {
                                val showAll = proj.id in expandedSessionProjects
                                val part = partitionProjectSessions(proj.sessions, showAll, navigation.destination)
                                items(part.visible, key = { "reg_ps_${proj.id}_${it.id}" }) { s ->
                                    SidebarSessionRow(
                                        session = s,
                                        indented = true,
                                        showAge = true,
                                        unreadVisible = settings.isSessionUnreadVisible(s),
                                        selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                        onClick = { navigation.openConversation(s.deviceId, s.id) },
                                        onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                                    )
                                }
                                if (part.overflowCount > 0 || (showAll && proj.sessions.size > PROJECT_SESSION_PREVIEW_LIMIT)) {
                                    item(key = "reg_more_${proj.id}") {
                                        SidebarShowMoreRow(
                                            text = if (showAll) l10n("收起对话") else l10n("展开其余 {0} 条对话", part.overflowCount),
                                            indented = true,
                                            onClick = {
                                                expandedSessionProjects = if (showAll) {
                                                    expandedSessionProjects - proj.id
                                                } else {
                                                    expandedSessionProjects + proj.id
                                                }
                                            },
                                        )
                                    }
                                }
                            }
                        }
                        if (hiddenProjectsCount > 0 || (showAllProjects && homeSections.regular.size > PROJECT_PREVIEW_LIMIT)) {
                            item(key = "reg_proj_more") {
                                SidebarShowMoreRow(
                                    text = if (showAllProjects) l10n("收起项目") else l10n("展开其余 {0} 个项目", hiddenProjectsCount),
                                    indented = false,
                                    onClick = { showAllProjects = !showAllProjects },
                                )
                            }
                        }
                    }
                }

                // 5. `最近` Section (day-bucketed temporary sessions + `全部标为已读` + relative time + expand more)
                if (homeSections.recentTemporary.isNotEmpty()) {
                    val hasUnread = homeSections.recentTemporary.any { settings.isSessionUnreadVisible(it) }
                    item(key = "sec_recent") {
                        SidebarCollapsibleHeader(
                            title = l10n("最近"),
                            expanded = recentExpanded,
                            onToggle = { recentExpanded = !recentExpanded },
                            trailing = {
                                if (hasUnread) {
                                    Box(
                                        Modifier
                                            .size(28.dp)
                                            .pressable(Press.Dim, label = l10n("全部标为已读")) {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                assembly.sidebarProjection.markAllSessionsRead()
                                            },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        UIKitSymbol("CheckCheck", size = 15.dp, tint = c.secondaryLabel)
                                    }
                                }
                            },
                        )
                    }
                    if (recentExpanded) {
                        for (bucket in SessionTimeBucket.entries) {
                            val list = groupedHomeRecent[bucket].orEmpty()
                            if (list.isEmpty()) continue
                            item(key = "bucket_${bucket.name}") {
                                UIKitText(
                                    bucket.labelZh,
                                    font = UIKitFonts.caption,
                                    color = c.tertiaryLabel,
                                    modifier = Modifier.padding(start = 12.dp, top = 8.dp, bottom = 2.dp),
                                )
                            }
                            items(list, key = { "rec_${it.deviceId}_${it.id}" }) { s ->
                                SidebarSessionRow(
                                    session = s,
                                    indented = false,
                                    deviceColor = workspace.devices.firstOrNull { it.id == s.deviceId }?.color,
                                    showDeviceDot = true,
                                    showAge = true,
                                    unreadVisible = settings.isSessionUnreadVisible(s),
                                    selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                    onClick = { navigation.openConversation(s.deviceId, s.id) },
                                    onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                                )
                            }
                        }
                        val recentOverflow = homeSections.recentTemporary.size - cappedHomeRecent.size
                        if (recentOverflow > 0 || (showAllRecent && homeSections.recentTemporary.size > RECENT_SESSION_PREVIEW_LIMIT)) {
                            item(key = "rec_more") {
                                SidebarShowMoreRow(
                                    text = if (showAllRecent) l10n("收起对话") else l10n("展开其余 {0} 条对话", recentOverflow),
                                    indented = false,
                                    onClick = { showAllRecent = !showAllRecent },
                                )
                            }
                        }
                    }
                }
        }

        // ── Pane 2: Isolated Device Drill-Down Pane (Remote Encrypted + Shared Devices) ──
        val targetId = drillDeviceId ?: retainedDrillDeviceId
        if (targetId != null) {
            val dev = workspace.devices.firstOrNull { it.id == targetId }
            val isShared = assembly.deviceTopology.isSharedDevice(dev)
            val isRemoteEnc = dev != null && assembly.deviceTopology.isRemoteEncryptedDevice(dev)
            val isPaired = assembly.deviceTopology.isDevicePaired(targetId)
            val isNormalDowngraded = dev != null && assembly.deviceTopology.isDeviceNormalDowngraded(dev)
            val isDowngradedAny = dev != null && assembly.deviceTopology.isDeviceDowngraded(dev)
            val encConnError = workspace.encryptedConnectionErrorByDevice[targetId]
            val isOnline = dev?.presence == "online"
            val devResolvedColor = assembly.deviceTopology.resolveDeviceColor(targetId)
            val encSections = remember(targetId, workspace.mergeState, workspace.projectsByDevice, settings.sortMode) {
                assembly.sidebarProjection.sidebarSections(deviceIds = listOf(targetId))
            }
            val encPinnedSessions = remember(targetId, workspace.mergeState, workspace.projectsByDevice) {
                workspace.visibleMergedSessions.filter { it.deviceId == targetId && it.pinned }
            }
            val cappedEncRecent = remember(encSections.recentTemporary, showAllEncRecent) {
                if (showAllEncRecent) encSections.recentTemporary else encSections.recentTemporary.take(RECENT_SESSION_PREVIEW_LIMIT)
            }
            val groupedEncRecent = remember(cappedEncRecent) {
                val now = java.time.Instant.ofEpochMilli(kernel.peripherals.clock.nowMs())
                cappedEncRecent.groupBy { SidebarTree.timeBucket(it.updatedAt, now = now) }
            }

            LazyColumn(
                state = drillListState,
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        val p = drillAnim.value
                        translationX = paneWidthPx * (1f - p)
                        alpha = if (p <= 0.001f) 0f else 0.85f + 0.15f * p
                    },
                contentPadding = PaddingValues(
                    start = 10.dp,
                    end = 10.dp,
                    top = topHeaderHeight,
                    bottom = bottomBarHeight + 24.dp,
                ),
            ) {
                item(key = "enc_back") {
                    SidebarCapsuleRow(
                        title = l10n("返回工作台"),
                        symbol = "ArrowLeft",
                        selected = false,
                        muted = true,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            drillDeviceId = null
                        },
                    )
                    Spacer(Modifier.height(4.dp))
                }

                if (dev != null) {
                    item(key = "enc_dev_header") {
                        var encMenuAnchor by remember { mutableStateOf(Rect.Zero) }
                        val devActive = (navigation.destination as? PrimaryDestination.Device)?.deviceId == dev.id
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(ContinuousCapsule)
                                .background(if (devActive) surface.selectionFill else Color.Transparent)
                                .pressable(Press.Dim) { navigation.openDevice(dev.id) }
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            DeviceStatusDotWithLock(
                                device = dev,
                                isPaired = isPaired,
                                isDowngraded = assembly.deviceTopology.isDeviceDowngraded(dev),
                                resolvedColor = devResolvedColor,
                                ringColorOverride = if (devActive) surface.selectionFill else surface.background,
                            )
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                UIKitText(assembly.deviceTopology.resolveDeviceName(dev.id), font = UIKitFonts.body, weight = 500, color = c.label, maxLines = 1)
                                UIKitText(
                                    when {
                                        isNormalDowngraded -> l10n("已切回标准保护 · 已拦截")
                                        isShared -> DeviceSync.formatSharedDeviceSubtitle(
                                            ownerDisplayName = dev.ownerDisplayName,
                                            online = isOnline,
                                            remoteEncrypted = isRemoteEnc,
                                            paired = isPaired,
                                        )
                                        !isOnline -> l10n("端到端加密 · 离线")
                                        isPaired && encConnError != null -> l10n("端到端加密 · 连接受阻")
                                        isPaired -> l10n("端到端加密 · 已连接")
                                        else -> l10n("端到端加密 · 未配对")
                                    },
                                    font = UIKitFonts.footnote,
                                    color = if (isNormalDowngraded || encConnError != null) c.orange else c.secondaryLabel,
                                    maxLines = 1,
                                )
                            }
                            Box(
                                Modifier
                                    .size(28.dp)
                                    .onGloballyPositioned { encMenuAnchor = it.boundsInRoot() }
                                    .pressable(Press.Dim, label = l10n("设备操作")) { openDeviceContextMenu(dev, encMenuAnchor) },
                                contentAlignment = Alignment.Center,
                            ) {
                                UIKitSymbol("Ellipsis", size = 15.dp, tint = c.secondaryLabel)
                            }
                        }
                    }

                    if (isNormalDowngraded) {
                        item(key = "enc_downgraded") {
                            Column(
                                Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.Top,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    UIKitSymbol("ShieldAlert", size = 16.dp, tint = c.orange, modifier = Modifier.padding(top = 2.dp))
                                    UIKitText(
                                        l10n("这台设备已切换为标准保护，但本机仍要求端到端加密连接。更新信任后即可重新连接。"),
                                        font = UIKitFonts.footnote,
                                        color = c.secondaryLabel,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(40.dp)
                                        .clip(ContinuousCapsule)
                                        .border(1.dp, c.orange.copy(alpha = 0.65f), ContinuousCapsule)
                                        .pressable(Press.Dim) {
                                            assembly.deviceTrust.requestNormalFallbackConfirm(dev.id)
                                        },
                                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    UIKitSymbol("ShieldAlert", size = 15.dp, tint = c.orange)
                                    UIKitText(l10n("以标准保护重新连接"), font = UIKitFonts.subheadline, weight = 500, color = c.orange)
                                }
                            }
                        }
                    } else if (isRemoteEnc && !isPaired) {
                        item(key = "enc_unpaired") {
                            Column(
                                Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                UIKitText(
                                    if (isShared) {
                                        l10n("这台共享设备已开启端到端加密。点击发起配对后，请设备所有者在电脑上核对 8 位安全码并批准。")
                                    } else {
                                        l10n("这台设备已开启端到端加密。核对两台屏幕上的 8 位安全码后，即可浏览项目与对话。")
                                    },
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                )
                                if (isOnline) {
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .height(40.dp)
                                            .clip(ContinuousCapsule)
                                            .border(1.dp, c.secondaryControlStroke.copy(alpha = 0.72f), ContinuousCapsule)
                                            .pressable(Press.Dim) {
                                                navigation.sasPairingSheet = SasPairingUiState.Ready(dev.id, assembly.deviceTopology.resolveDeviceName(dev.id))
                                            },
                                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        UIKitSymbol("ShieldCheck", size = 16.dp, tint = c.label)
                                        UIKitText(l10n("核对安全码并连接"), font = UIKitFonts.subheadline, weight = 500, color = c.label)
                                    }
                                }
                            }
                        }
                    } else {
                        if (encConnError != null) {
                            item(key = "enc_conn_error") {
                                Column(
                                    Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.Top,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        UIKitSymbol("TriangleAlert", size = 15.dp, tint = c.red, modifier = Modifier.padding(top = 2.dp))
                                        UIKitText(encConnError, font = UIKitFonts.footnote, color = c.red, modifier = Modifier.weight(1f))
                                    }
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        if (isDowngradedAny) {
                                            Box(
                                                Modifier
                                                    .clip(ContinuousCapsule)
                                                    .border(1.dp, c.red.copy(alpha = 0.55f), ContinuousCapsule)
                                                    .pressable(Press.Dim) { assembly.deviceTrust.requestUnpairDeviceConfirm(dev.id) }
                                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                                            ) {
                                                UIKitText(l10n("取消配对"), font = UIKitFonts.caption, weight = 500, color = c.red)
                                            }
                                        } else {
                                            Box(
                                                Modifier
                                                    .clip(ContinuousCapsule)
                                                    .border(1.dp, c.secondaryControlStroke.copy(alpha = 0.72f), ContinuousCapsule)
                                                    .pressable(Press.Dim) { assembly.deviceTrust.retryEncryptedDevice(dev.id) }
                                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                                            ) {
                                                UIKitText(l10n("重试连接"), font = UIKitFonts.caption, weight = 500, color = c.label)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        item(key = "enc_new") {
                            val isNewOnDev = (navigation.destination as? PrimaryDestination.NewSession)?.deviceId == dev.id
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(top = 4.dp)
                                    .height(42.dp)
                                    .clip(ContinuousCapsule)
                                    .background(if (isNewOnDev) surface.selectionFill else Color.Transparent)
                                    .border(
                                        1.dp,
                                        if (surface.isElevatedGrey) {
                                            if (dark) Color.White.copy(alpha = 0.12f) else Color.Black.copy(alpha = 0.10f)
                                        } else {
                                            c.secondaryControlStroke.copy(alpha = 0.72f)
                                        },
                                        ContinuousCapsule,
                                    )
                                    .pressable(Press.Dim) { navigation.openNewConversation(deviceId = dev.id) }
                                    .padding(horizontal = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(9.dp),
                            ) {
                                UIKitSymbol("Plus", size = 17.dp, tint = c.label)
                                UIKitText(l10n("新对话"), font = UIKitFonts.callout, weight = 500, color = c.label)
                            }
                        }
                        if (encSections.pinned.isNotEmpty() || encPinnedSessions.isNotEmpty()) {
                            item(key = "enc_sec_pinned") {
                                SidebarCollapsibleHeader(
                                    title = l10n("置顶"),
                                    expanded = encPinnedExpanded,
                                    onToggle = { encPinnedExpanded = !encPinnedExpanded },
                                )
                            }
                            if (encPinnedExpanded) {
                            for (proj in encSections.pinned) {
                                val collapsed = proj.id in collapsedProjects
                                item(key = "enc_pin_p_${proj.id}") {
                                    SidebarProjectRow(
                                        project = proj,
                                        collapsed = collapsed,
                                        deviceColor = devResolvedColor,
                                        showDeviceDot = false,
                                        onToggle = {
                                            collapsedProjects = if (collapsed) collapsedProjects - proj.id else collapsedProjects + proj.id
                                        },
                                        onNewSession = {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            navigation.openNewConversation(deviceId = proj.deviceId, cwd = proj.cwd)
                                        },
                                        onLongClick = { anchor -> openProjectContextMenu(proj, anchor) },
                                    )
                                }
                                if (!collapsed) {
                                    val showAll = proj.id in expandedSessionProjects
                                    val part = partitionProjectSessions(proj.sessions, showAll, navigation.destination)
                                    items(part.visible, key = { "enc_pin_s_${proj.id}_${it.id}" }) { s ->
                                        SidebarSessionRow(
                                            session = s,
                                            indented = true,
                                            showAge = false,
                                            unreadVisible = settings.isSessionUnreadVisible(s),
                                            selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                            onClick = { navigation.openConversation(s.deviceId, s.id) },
                                            onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                                        )
                                    }
                                    if (part.overflowCount > 0 || (showAll && proj.sessions.size > PROJECT_SESSION_PREVIEW_LIMIT)) {
                                        item(key = "enc_pin_more_${proj.id}") {
                                            SidebarShowMoreRow(
                                                text = if (showAll) l10n("收起对话") else l10n("展开其余 {0} 条对话", part.overflowCount),
                                                indented = true,
                                                onClick = {
                                                    expandedSessionProjects = if (showAll) {
                                                        expandedSessionProjects - proj.id
                                                    } else {
                                                        expandedSessionProjects + proj.id
                                                    }
                                                },
                                            )
                                        }
                                    }
                                }
                            }
                            items(encPinnedSessions, key = { "enc_pins_${it.id}" }) { s ->
                                SidebarSessionRow(
                                    session = s,
                                    indented = false,
                                    showAge = false,
                                    unreadVisible = settings.isSessionUnreadVisible(s),
                                    selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                    onClick = { navigation.openConversation(s.deviceId, s.id) },
                                    onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                                )
                            }
                            }
                        }

                        item(key = "enc_sec_projects") {
                            SidebarCollapsibleHeader(
                                title = l10n("项目"),
                                expanded = encProjectsExpanded,
                                onToggle = { encProjectsExpanded = !encProjectsExpanded },
                                trailing = {
                                    Box(
                                        Modifier
                                            .size(28.dp)
                                            .pressable(Press.Dim, label = l10n("创建项目")) {
                                                creatingProjectForDevice = dev.id
                                            },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        UIKitSymbol("Plus", size = 15.dp, tint = c.secondaryLabel)
                                    }
                                },
                            )
                        }
                        if (encProjectsExpanded) {
                            if (encSections.regular.isEmpty()) {
                                item(key = "enc_proj_empty") {
                                    UIKitText(
                                        l10n("还没有项目，点右上角「+」创建或直接开始新对话"),
                                        font = UIKitFonts.footnote,
                                        color = c.secondaryLabel,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                    )
                                }
                            } else {
                            val (visEncProjects, hiddenEncProjects) = partitionRegularProjects(
                                encSections.regular,
                                showAllEncProjects,
                                navigation.destination,
                            )
                            for (proj in visEncProjects) {
                                val collapsed = proj.id in collapsedProjects
                                item(key = "enc_p_${proj.id}") {
                                    SidebarProjectRow(
                                        project = proj,
                                        collapsed = collapsed,
                                        deviceColor = devResolvedColor,
                                        showDeviceDot = false,
                                        onToggle = {
                                            collapsedProjects = if (collapsed) collapsedProjects - proj.id else collapsedProjects + proj.id
                                        },
                                        onNewSession = {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            navigation.openNewConversation(deviceId = proj.deviceId, cwd = proj.cwd)
                                        },
                                        onLongClick = { anchor -> openProjectContextMenu(proj, anchor) },
                                    )
                                }
                                if (!collapsed) {
                                    val showAll = proj.id in expandedSessionProjects
                                    val part = partitionProjectSessions(proj.sessions, showAll, navigation.destination)
                                    items(part.visible, key = { "enc_s_${proj.id}_${it.id}" }) { s ->
                                        SidebarSessionRow(
                                            session = s,
                                            indented = true,
                                            showAge = true,
                                            unreadVisible = settings.isSessionUnreadVisible(s),
                                            selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                            onClick = { navigation.openConversation(s.deviceId, s.id) },
                                            onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                                        )
                                    }
                                    if (part.overflowCount > 0 || (showAll && proj.sessions.size > PROJECT_SESSION_PREVIEW_LIMIT)) {
                                        item(key = "enc_more_${proj.id}") {
                                            SidebarShowMoreRow(
                                                text = if (showAll) l10n("收起对话") else l10n("展开其余 {0} 条对话", part.overflowCount),
                                                indented = true,
                                                onClick = {
                                                    expandedSessionProjects = if (showAll) {
                                                        expandedSessionProjects - proj.id
                                                    } else {
                                                        expandedSessionProjects + proj.id
                                                    }
                                                },
                                            )
                                        }
                                    }
                                }
                            }
                            if (hiddenEncProjects > 0 || (showAllEncProjects && encSections.regular.size > PROJECT_PREVIEW_LIMIT)) {
                                item(key = "enc_proj_more") {
                                    SidebarShowMoreRow(
                                        text = if (showAllEncProjects) l10n("收起项目") else l10n("展开其余 {0} 个项目", hiddenEncProjects),
                                        indented = false,
                                        onClick = { showAllEncProjects = !showAllEncProjects },
                                    )
                                }
                            }
                            }
                        }

                        if (encSections.recentTemporary.isNotEmpty()) {
                            item(key = "enc_sec_recent") {
                                SidebarCollapsibleHeader(
                                    title = l10n("最近"),
                                    expanded = encRecentExpanded,
                                    onToggle = { encRecentExpanded = !encRecentExpanded },
                                )
                            }
                            if (encRecentExpanded) {
                            for (bucket in SessionTimeBucket.entries) {
                                val list = groupedEncRecent[bucket].orEmpty()
                                if (list.isEmpty()) continue
                                item(key = "enc_bucket_${bucket.name}") {
                                    UIKitText(
                                        bucket.labelZh,
                                        font = UIKitFonts.caption,
                                        color = c.tertiaryLabel,
                                        modifier = Modifier.padding(start = 12.dp, top = 8.dp, bottom = 2.dp),
                                    )
                                }
                                items(list, key = { "enc_r_${it.id}" }) { s ->
                                    SidebarSessionRow(
                                        session = s,
                                        indented = false,
                                        showAge = true,
                                        unreadVisible = settings.isSessionUnreadVisible(s),
                                        selected = navigation.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                        onClick = { navigation.openConversation(s.deviceId, s.id) },
                                        onMenu = { anchor -> openSessionContextMenu(s, anchor) },
                                    )
                                }
                            }
                            val encRecentOverflow = encSections.recentTemporary.size - cappedEncRecent.size
                            if (encRecentOverflow > 0 || (showAllEncRecent && encSections.recentTemporary.size > RECENT_SESSION_PREVIEW_LIMIT)) {
                                item(key = "enc_rec_more") {
                                    SidebarShowMoreRow(
                                        text = if (showAllEncRecent) l10n("收起对话") else l10n("展开其余 {0} 条对话", encRecentOverflow),
                                        indented = false,
                                        onClick = { showAllEncRecent = !showAllEncRecent },
                                    )
                                }
                            }
                            }
                        }
                    }
                }
            }
            }
            }
        }
    }

    // Paste Share Invite Link Dialog
    PasteShareInviteDialog(
        visible = pasteShareInviteOpen,
        onDismiss = { pasteShareInviteOpen = false },
        onParsed = { token, serverOrigin ->
            pasteShareInviteOpen = false
            navigation.openShareInvite(token, serverOrigin, workspace.isSignedInCloud)
        },
    )

    // Rename Project Dialog
    renamingProject?.let { proj ->
        NativeRenameDialog(
            title = l10n("重命名项目"),
            initialValue = proj.name,
            placeholder = l10n("项目显示名称"),
            confirmLabel = l10n("保存名称"),
            onConfirm = { next ->
                renamingProject = null
                assembly.sidebarProjection.renameProject(proj.deviceId, proj.projectId, proj.cwd, proj.name, next)
            },
            onDismiss = { renamingProject = null },
        )
    }

    // Create Project Dialog
    creatingProjectForDevice?.let { devId ->
        NativeRenameDialog(
            title = l10n("添加项目"),
            initialValue = "",
            placeholder = "/Users/name/code/project",
            confirmLabel = l10n("添加项目"),
            onConfirm = { cwd ->
                creatingProjectForDevice = null
                assembly.sidebarProjection.createProject(devId, cwd, name = null)
            },
            onDismiss = { creatingProjectForDevice = null },
        )
    }
}

@Composable
private fun SidebarUpdateIndicatorButton(
    update: AppUpdateState,
    ringColor: Color,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    val interaction = remember { MutableInteractionSource() }
    val immediateDown = remember { mutableStateOf(false) }

    // Retain the last active indicator status while `AnimatedVisibility` runs its exit transition.
    var displayedStatus by remember { mutableStateOf(update.status) }
    if (update.showsSidebarIndicator) {
        displayedStatus = update.status
    }

    val targetSweep = ((update.progressFraction ?: 0.08f).coerceIn(0.06f, 1f)) * 360f
    val animatedSweep by animateFloatAsState(
        targetValue = targetSweep,
        animationSpec = iosSpring(0.28f, 0.96f),
        label = "sidebarUpdateProgressArc",
    )

    val a11yLabel = when (displayedStatus) {
        AppUpdateStatus.READY -> l10n("新版本已就绪，点击安装")
        AppUpdateStatus.DOWNLOADING -> l10n("正在下载更新")
        AppUpdateStatus.VERIFYING, AppUpdateStatus.INSTALLING -> l10n("正在处理更新")
        else -> l10n("发现新版本，点击查看")
    }

    Box(
        Modifier
            .size(48.dp)
            .pressable(
                Press.Scale,
                label = a11yLabel,
                interaction = interaction,
                onPressedChange = { immediateDown.value = it },
                onClick = onClick,
            )
            .glass(CircleShape, pressProgress = { if (immediateDown.value) 1f else 0f }),
        contentAlignment = Alignment.Center,
    ) {
        when (displayedStatus) {
            AppUpdateStatus.DOWNLOADING -> {
                Box(Modifier.size(26.dp), contentAlignment = Alignment.Center) {
                    val trackColor = c.label.copy(alpha = 0.16f)
                    val arcColor = c.label
                    Canvas(Modifier.size(26.dp)) {
                        val strokePx = 2.dp.toPx()
                        val inset = strokePx / 2f
                        val arcSize = Size(size.width - strokePx, size.height - strokePx)
                        drawArc(
                            color = trackColor,
                            startAngle = 0f,
                            sweepAngle = 360f,
                            useCenter = false,
                            topLeft = Offset(inset, inset),
                            size = arcSize,
                            style = Stroke(width = strokePx),
                        )
                        drawArc(
                            color = arcColor,
                            startAngle = -90f,
                            sweepAngle = animatedSweep,
                            useCenter = false,
                            topLeft = Offset(inset, inset),
                            size = arcSize,
                            style = Stroke(width = strokePx, cap = StrokeCap.Round),
                        )
                    }
                    UIKitSymbol("ArrowDownToLine", size = 12.dp, tint = c.label)
                }
            }

            AppUpdateStatus.VERIFYING,
            AppUpdateStatus.INSTALLING -> {
                UIKitSpinner(size = 18.dp, color = c.label)
            }

            AppUpdateStatus.READY -> {
                Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                    UIKitSymbol("RotateCcw", size = 19.dp, tint = c.label)
                    Box(
                        Modifier
                            .align(Alignment.TopEnd)
                            .offset(x = 2.dp, y = (-1).dp)
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(ringColor)
                            .padding(1.25.dp)
                            .clip(CircleShape)
                            .background(c.green),
                    )
                }
            }

            else -> {
                Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) {
                    UIKitSymbol("ArrowDownToLine", size = 19.dp, tint = c.label)
                    Box(
                        Modifier
                            .align(Alignment.TopEnd)
                            .offset(x = 2.dp, y = (-1).dp)
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(ringColor)
                            .padding(1.dp)
                            .clip(CircleShape)
                            .background(c.orange),
                    )
                }
            }
        }
    }
}

@Composable
private fun SidebarCollapsibleHeader(
    title: String,
    expanded: Boolean,
    onToggle: () -> Unit,
    leadingAccessory: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val c = UIKit.colors
    val rot by animateFloatAsState(if (expanded) 0f else -90f, iosSpring(0.20f, 0.96f), label = "secChevron")
    // 1:1 iOS `SidebarCollapsibleSectionHeader`: title (+ optional filter ellipsis) on left,
    // action button (+ / CheckCheck) and collapse chevron `⌄` on the TRAILING RIGHT.
    Row(
        Modifier
            .fillMaxWidth()
            .padding(start = 12.dp, end = 4.dp, top = 16.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        UIKitText(
            title,
            font = UIKitFonts.subheadline,
            weight = 500,
            color = c.secondaryLabel,
            modifier = Modifier
                .pressable(Press.Dim, onClick = onToggle)
                .padding(vertical = 2.dp),
        )
        leadingAccessory?.invoke()
        Spacer(Modifier.weight(1f))
        trailing?.invoke()
        Box(
            Modifier
                .size(28.dp)
                .pressable(Press.Dim, label = if (expanded) l10n("收起{0}", title) else l10n("展开{0}", title), onClick = onToggle),
            contentAlignment = Alignment.Center,
        ) {
            UIKitSymbol(
                "ChevronDown",
                size = 13.dp,
                tint = c.secondaryLabel,
                modifier = Modifier.graphicsLayer { rotationZ = rot },
            )
        }
    }
}

@Composable
private fun SidebarCapsuleRow(
    title: String,
    symbol: String,
    selected: Boolean,
    muted: Boolean = false,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    val surface = LocalSidebarSurface.current ?: SidebarSurface(c.background, c.sidebarSelectionFill, false)
    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .clip(ContinuousCapsule)
            .background(if (selected) surface.selectionFill else Color.Transparent)
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        UIKitSymbol(symbol, size = 17.dp, tint = if (muted) c.secondaryLabel else c.label)
        UIKitText(
            title,
            font = UIKitFonts.callout,
            weight = if (selected) 500 else 400,
            color = if (muted) c.secondaryLabel else c.label,
            maxLines = 1,
        )
    }
}

/** Monochrome concentric-arc Orches vector matching `web-v3/components/workbench/orches-icon.tsx`. */
@Composable
private fun OrchesMarkIcon(
    tint: Color,
    size: Dp = 17.dp,
) {
    Canvas(Modifier.size(size)) {
        val s = minOf(this.size.width, this.size.height) / 24f
        val ox = (this.size.width - 24f * s) * 0.5f
        val oy = (this.size.height - 24f * s) * 0.5f
        val stroke = Stroke(width = 2f * s, cap = StrokeCap.Round, join = StrokeJoin.Round)
        drawArc(
            color = tint,
            startAngle = 0f,
            sweepAngle = 270f,
            useCenter = false,
            topLeft = Offset(ox + 3.5f * s, oy + 3.5f * s),
            size = Size(17f * s, 17f * s),
            style = stroke,
        )
        drawArc(
            color = tint,
            startAngle = 0f,
            sweepAngle = 270f,
            useCenter = false,
            topLeft = Offset(ox + 8f * s, oy + 8f * s),
            size = Size(8f * s, 8f * s),
            style = stroke,
        )
        drawCircle(
            color = tint,
            radius = 2f * s,
            center = Offset(ox + 19f * s, oy + 5f * s),
        )
    }
}

@Composable
private fun SidebarCapsuleOrchesRow(
    title: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    val surface = LocalSidebarSurface.current ?: SidebarSurface(c.background, c.sidebarSelectionFill, false)
    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .clip(ContinuousCapsule)
            .background(if (selected) surface.selectionFill else Color.Transparent)
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        OrchesMarkIcon(tint = c.label, size = 17.dp)
        UIKitText(
            title,
            font = UIKitFonts.callout,
            weight = if (selected) 500 else 400,
            color = c.label,
            maxLines = 1,
        )
    }
}

/**
 * Monochrome `Wifi` / `Waypoints` icon (`c.label` online, `c.secondaryLabel` offline)
 * with a bottom-right semantic device-color dot badge ringed by [ringColor] (1:1 iOS `DevicePalette.swift`).
 */
@Composable
internal fun LanDeviceBadgeIcon(
    swatchColor: Color,
    online: Boolean = true,
    isCloudRelayed: Boolean = false,
    ringColor: Color = UIKit.colors.background,
    dotColorOverride: Color? = null,
    iconTintOverride: Color? = null,
    boxSize: Dp = 16.dp,
    iconSize: Dp = 14.dp,
    dotSize: Dp = 7.dp,
    ringWidth: Dp = 1.2.dp,
    dotOffsetX: Dp = 2.dp,
    dotOffsetY: Dp = 2.dp,
) {
    val c = UIKit.colors
    val symbolTint = iconTintOverride ?: if (online) c.label else c.secondaryLabel
    val dotTint = dotColorOverride ?: if (online) swatchColor else c.secondaryLabel.copy(alpha = 0.42f)
    Box(Modifier.size(boxSize), contentAlignment = Alignment.Center) {
        UIKitSymbol(if (isCloudRelayed) "Waypoints" else "Wifi", size = iconSize, tint = symbolTint)
        Box(
            Modifier
                .align(Alignment.BottomEnd)
                .offset(x = dotOffsetX, y = dotOffsetY)
                .size(dotSize)
                .clip(CircleShape)
                .background(ringColor)
                .padding(ringWidth)
                .clip(CircleShape)
                .background(dotTint),
        )
    }
}

/** 1:1 Android counterpart to iOS `DeviceStatusIconView` (`DevicePalette.swift:88-142`). */
@Composable
internal fun DeviceStatusDotWithLock(
    device: ListDevicesResponseDeviceRecord,
    isPaired: Boolean,
    isDowngraded: Boolean,
    compactLeading: Boolean = false,
    resolvedColor: String? = device.color,
    ringColorOverride: Color? = null,
    isLanDevice: Boolean = false,
    isCloudRelayed: Boolean = false,
) {
    val c = UIKit.colors
    val surface = LocalSidebarSurface.current
    val ringColor = ringColorOverride ?: surface?.background ?: c.background
    val online = device.presence == "online"
    val isEncrypted = device.modeHint == "encrypted"
    val isShared = DeviceSync.isSharedDevice(device)
    val swatchColor = semanticDeviceColor(device.id, resolvedColor)
    val isDotVariant = !isLanDevice && !isShared && (!online || isDowngraded || !isEncrypted)

    Box(
        Modifier.size(width = if (compactLeading && isDotVariant) 8.dp else 16.dp, height = 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        when {
            isLanDevice -> {
                // Monochrome `Wifi` / `Waypoints` foreground + bottom-right semantic color badge dot (1:1 iOS).
                val dotColor = when {
                    !isPaired -> c.orange
                    online -> swatchColor
                    else -> c.secondaryLabel.copy(alpha = 0.42f)
                }
                LanDeviceBadgeIcon(
                    swatchColor = swatchColor,
                    online = online,
                    isCloudRelayed = isCloudRelayed,
                    ringColor = ringColor,
                    dotColorOverride = dotColor,
                )
            }
            isShared -> {
                // Dedicated group icon (`Users`) + bottom-right 6dp device-color dot (1:1 `device-status.tsx`).
                val dotColor = when {
                    !online -> c.secondaryLabel.copy(alpha = 0.40f)
                    isDowngraded -> c.orange
                    isEncrypted && !isPaired -> c.secondaryLabel.copy(alpha = 0.75f)
                    else -> swatchColor
                }
                Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
                    UIKitSymbol("Users", size = 14.dp, tint = if (online) c.label else c.secondaryLabel)
                    Box(
                        Modifier
                            .align(Alignment.BottomEnd)
                            .offset(x = 2.dp, y = 2.dp)
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(ringColor)
                            .padding(1.dp)
                            .clip(CircleShape)
                            .background(dotColor),
                    )
                }
            }
            !online -> {
                Box(Modifier.size(8.dp).clip(CircleShape).background(c.secondaryLabel.copy(alpha = 0.42f)))
            }
            isDowngraded -> {
                Box(Modifier.size(8.dp).clip(CircleShape).background(c.orange))
            }
            isEncrypted && !isPaired -> {
                UIKitSymbol("Lock", size = 14.dp, tint = c.label)
            }
            isEncrypted && isPaired -> {
                Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
                    UIKitSymbol("LockOpen", size = 14.dp, tint = c.label)
                    Box(
                        Modifier
                            .align(Alignment.BottomEnd)
                            .offset(x = 2.dp, y = 2.dp)
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(ringColor)
                            .padding(1.25.dp)
                            .clip(CircleShape)
                            .background(swatchColor),
                    )
                }
            }
            else -> {
                Box(Modifier.size(8.dp).clip(CircleShape).background(swatchColor))
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SidebarDeviceRow(
    device: ListDevicesResponseDeviceRecord,
    displayName: String,
    resolvedColor: String?,
    isPaired: Boolean,
    isDowngraded: Boolean,
    isLanDevice: Boolean = false,
    isCloudRelayed: Boolean = false,
    showsDrillChevron: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: (Rect) -> Unit,
) {
    val c = UIKit.colors
    val surface = LocalSidebarSurface.current ?: SidebarSurface(c.background, c.sidebarSelectionFill, false)
    val online = device.presence == "online"
    var rowBounds by remember { mutableStateOf(Rect.Zero) }

    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .onGloballyPositioned { rowBounds = it.boundsInRoot() }
            .clip(ContinuousCapsule)
            .background(if (selected) surface.selectionFill else Color.Transparent)
            .combinedClickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onClick,
                onLongClick = { onLongClick(rowBounds) },
            )
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        DeviceStatusDotWithLock(
            device = device,
            isPaired = isPaired,
            isDowngraded = isDowngraded,
            resolvedColor = resolvedColor,
            ringColorOverride = if (selected) surface.selectionFill else surface.background,
            isLanDevice = isLanDevice,
            isCloudRelayed = isCloudRelayed,
        )
        UIKitText(
            displayName,
            font = UIKitFonts.callout,
            weight = if (selected) 500 else 400,
            color = if (online) c.label else c.secondaryLabel,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        if (showsDrillChevron) {
            UIKitSymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SidebarProjectRow(
    project: ResolvedSidebarProject,
    collapsed: Boolean,
    deviceColor: String?,
    showDeviceDot: Boolean,
    onToggle: () -> Unit,
    onNewSession: () -> Unit,
    onLongClick: (Rect) -> Unit,
) {
    val c = UIKit.colors
    val surface = LocalSidebarSurface.current ?: SidebarSurface(c.background, c.sidebarSelectionFill, false)
    var rowBounds by remember { mutableStateOf(Rect.Zero) }
    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .onGloballyPositioned { rowBounds = it.boundsInRoot() }
            .clip(ContinuousCapsule)
            .combinedClickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onToggle,
                onLongClick = { onLongClick(rowBounds) },
            )
            .padding(start = 12.dp, end = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Folder icon with optional bottom-right 6dp device color badge (1:1 `SidebarView.swift:713`)
        Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) {
            UIKitSymbol(if (collapsed) "Folder" else "FolderOpen", size = 16.dp, tint = c.secondaryLabel)
            if (showDeviceDot) {
                Box(
                    Modifier
                        .align(Alignment.BottomEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(surface.background)
                        .padding(1.dp)
                        .clip(CircleShape)
                        .background(semanticDeviceColor(project.deviceId, deviceColor)),
                )
            }
        }
        UIKitText(project.name, font = UIKitFonts.callout, weight = 400, color = c.secondaryLabel, maxLines = 1, modifier = Modifier.weight(1f))
        if (collapsed && project.hasRunning) {
            UIKitSpinner(13.dp, color = c.secondaryLabel)
        }
        Box(
            Modifier
                .size(28.dp)
                .pressable(Press.Dim, label = l10n("在{0}新建对话", project.name), onClick = onNewSession),
            contentAlignment = Alignment.Center,
        ) {
            UIKitSymbol("SquarePen", size = 15.dp, tint = c.secondaryLabel)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SidebarSessionRow(
    session: MergedSessionSummary,
    indented: Boolean,
    deviceColor: String? = null,
    showDeviceDot: Boolean = false,
    showAge: Boolean = false,
    unreadVisible: Boolean = session.unread,
    selected: Boolean,
    onClick: () -> Unit,
    onMenu: (Rect) -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val surface = LocalSidebarSurface.current ?: SidebarSurface(c.background, c.sidebarSelectionFill, false)
    var rowBounds by remember { mutableStateOf(Rect.Zero) }
    var ellipsisBounds by remember { mutableStateOf(Rect.Zero) }
    val isActiveState = session.state in setOf("running", "waiting", "waiting_interaction", "error", "disconnected") || unreadVisible

    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .onGloballyPositioned { rowBounds = it.boundsInRoot() }
            .clip(ContinuousCapsule)
            .background(if (selected) surface.selectionFill else Color.Transparent)
            .combinedClickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onClick,
                onLongClick = { onMenu(rowBounds) },
            )
            .padding(start = if (indented) 22.dp else 12.dp, end = if (selected) 6.dp else 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // 1:1 iOS `SessionAgentBadgedIcon`: 17dp agent icon + optional 6dp bottom-right device color badge
        Box(Modifier.size(20.dp), contentAlignment = Alignment.Center) {
            AgentIcon(session.agent, size = 17.dp, tint = c.secondaryLabel)
            if (showDeviceDot) {
                Box(
                    Modifier
                        .align(Alignment.BottomEnd)
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(if (selected) surface.selectionFill else surface.background)
                        .padding(1.dp)
                        .clip(CircleShape)
                        .background(semanticDeviceColor(session.deviceId, deviceColor)),
                )
            }
        }

        UIKitText(
            session.title.ifBlank { l10n("未命名对话") },
            font = UIKitFonts.callout,
            weight = if (selected || unreadVisible) 500 else 400,
            color = c.label,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )

        if (isActiveState) {
            when {
                session.state == "running" -> UIKitSpinner(14.dp, color = c.secondaryLabel)
                session.state == "waiting" || session.state == "waiting_interaction" -> {
                    // 1:1 iOS `SidebarView.swift:1897` & Web v3: compact 8dp semantic orange dot
                    Box(Modifier.size(AABrandMetrics.sidebarUnreadDot).clip(CircleShape).background(c.orange))
                }
                session.state == "error" || session.state == "disconnected" ->
                    UIKitSymbol("CircleAlert", size = 14.dp, tint = c.red)
                unreadVisible ->
                    Box(Modifier.size(AABrandMetrics.sidebarUnreadDot).clip(CircleShape).background(c.label))
            }
        } else if (!selected && showAge) {
            val rel = formatShortAgo(session.updatedAt)
            if (rel.isNotEmpty()) {
                UIKitText(rel, font = UIKitFonts.footnote, color = c.secondaryLabel, maxLines = 1)
            }
        }

        if (selected) {
            Box(
                Modifier
                    .size(32.dp)
                    .onGloballyPositioned { ellipsisBounds = it.boundsInRoot() }
                    .pressable(Press.Dim, label = l10n("对话选项")) { onMenu(ellipsisBounds) },
                contentAlignment = Alignment.Center,
            ) {
                UIKitSymbol("Ellipsis", size = 16.dp, tint = c.secondaryLabel)
            }
        }
    }
}

@Composable
private fun SidebarShowMoreRow(
    text: String,
    indented: Boolean,
    onClick: () -> Unit,
) {
    Box(
        Modifier
            .fillMaxWidth()
            .clip(ContinuousCapsule)
            .pressable(Press.Dim, label = text, onClick = onClick)
            .padding(start = if (indented) 24.dp else 12.dp, end = 12.dp, top = 7.dp, bottom = 7.dp),
        contentAlignment = Alignment.CenterStart,
    ) {
        UIKitText(text, font = UIKitFonts.footnote, color = UIKit.colors.secondaryLabel, maxLines = 1)
    }
}

private val monthDayFmt: DateTimeFormatter = DateTimeFormatter.ofPattern(l10n("M月d日"), Locale.CHINA)

private fun formatShortAgo(iso: String): String {
    val instant = runCatching { Instant.parse(iso) }.getOrNull() ?: return ""
    val seconds = Duration.between(instant, Instant.now()).seconds.coerceAtLeast(0L)
    return when {
        seconds < 60L -> l10n("刚刚")
        seconds < 3600L -> l10n("{0} 分钟", (seconds + 30L) / 60L)
        seconds < 86400L -> l10n("{0} 小时", (seconds + 1800L) / 3600L)
        seconds < 7 * 86400L -> l10n("{0} 天", (seconds + 43200L) / 86400L)
        seconds < 35 * 86400L -> l10n("{0} 周", (seconds + 3 * 86400L) / (7 * 86400L))
        else -> instant.atZone(ZoneId.systemDefault()).format(monthDayFmt)
    }
}
