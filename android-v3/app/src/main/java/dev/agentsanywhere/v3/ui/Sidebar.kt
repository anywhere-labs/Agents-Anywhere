package dev.agentsanywhere.v3.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.ResolvedSidebarProject
import dev.agentsanywhere.v3.core.merge.SessionTimeBucket
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.push.NotificationDeviceColor
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.AgentIcon
import dev.agentsanywhere.v3.design.FrostedSource
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.LocalFrostedSource
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.frostedSource
import dev.agentsanywhere.v3.design.iosSpring
import dev.agentsanywhere.v3.design.pressable
import kotlin.math.roundToInt

/** Exact 8-color semantic device palette matching Web / Desktop / iOS (`NotificationDeviceColor`). */
fun semanticDeviceColor(deviceId: String?, customColor: String?): Color {
    val resolved = NotificationDeviceColor.resolve(deviceId, customColor)
    return if (resolved != null) Color(resolved.argb) else Color(0xFF199E70)
}

private sealed interface SidebarContextTarget {
    data class Project(val project: ResolvedSidebarProject) : SidebarContextTarget
    data class Session(val session: MergedSessionSummary) : SidebarContextTarget
    data class Device(val device: ListDevicesResponseDeviceRecord) : SidebarContextTarget
}

/**
 * 1:1 Android counterpart to iOS `SidebarView.swift` & `web-v3/workbench-sidebar.tsx`:
 * - Clean `AAWordmark(24f)` header (no cluttered search box)
 * - 2-pane horizontal slide (`iosSpring(0.26f, 1.0f)`): Pane 1 (Home) ↔ Pane 2 (Encrypted device drill-down)
 * - Top `+ 新对话` outlined capsule + `云盘` capsule row
 * - Collapsible `工作设备`, `置顶`, `项目` (worktree-folded via `SidebarTree.buildProjects` + `最近/手动` sort),
 *   and `最近` (day-bucketed `今天 / 昨天 / 过去 7 天 / 更早`)
 * - Unified Hide/Recovery menus: Project menu exposes 「置顶」「隐藏项目」; Session menu exposes 「置顶」「隐藏对话」
 * - Iconic bottom frosted Liquid Glass `[新对话] + [Avatar]` floating bar.
 */
@Composable
fun Sidebar(state: AppState) {
    val c = AA.colors
    val frosted = remember { FrostedSource() }
    val haptics = LocalHapticFeedback.current

    var drillDeviceId by remember { mutableStateOf<String?>(null) }
    var devicesExpanded by remember { mutableStateOf(true) }
    var pinnedExpanded by remember { mutableStateOf(true) }
    var projectsExpanded by remember { mutableStateOf(true) }
    var recentExpanded by remember { mutableStateOf(true) }
    var collapsedProjects by remember { mutableStateOf<Set<String>>(emptySet()) }
    var contextTarget by remember { mutableStateOf<SidebarContextTarget?>(null) }

    val drillProgress by animateFloatAsState(
        targetValue = if (drillDeviceId != null) 1f else 0f,
        animationSpec = iosSpring(0.26f, 1.0f),
        label = "sidebarDrill",
    )

    val encryptedDeviceIds = remember(state.devices) {
        state.devices.filter { it.modeHint == "encrypted" }.map { it.id }.toSet()
    }
    val homeDeviceIds = remember(state.devices, encryptedDeviceIds) {
        state.devices.map { it.id }.filterNot { it in encryptedDeviceIds }
    }
    val homeSections = remember(homeDeviceIds, state.mergeState, state.projectsByDevice, state.sortMode) {
        state.sidebarSections(deviceIds = homeDeviceIds)
    }
    val homePinnedSessions = remember(state.mergeState, state.projectsByDevice, encryptedDeviceIds) {
        state.visibleMergedSessions.filter { it.pinned && it.deviceId !in encryptedDeviceIds }
    }
    val userInitial = ((state.authState as? AuthState.SignedIn)?.user?.label?.firstOrNull() ?: 'A').uppercase()

    Box(Modifier.fillMaxSize().background(c.background)) {
        // ── Pane 1: Home Workbench Pane ──
        if (drillProgress < 0.99f) {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .frostedSource(frosted)
                    .graphicsLayer { alpha = 1f - drillProgress }
                    .offset { IntOffset((-80.dp.toPx() * drillProgress).roundToInt(), 0) }
                    .windowInsetsPadding(WindowInsets.statusBars),
                contentPadding = PaddingValues(
                    start = 10.dp,
                    end = 10.dp,
                    top = 4.dp,
                    bottom = AAMetrics.sidebarListBottomPadding + 24.dp,
                ),
            ) {
                // Header wordmark
                item(key = "wordmark") {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                            .padding(horizontal = 6.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        AAWordmark(fontSize = 24f)
                    }
                    Spacer(Modifier.height(4.dp))
                }

                // Top primary group: `+ 新对话` outlined capsule + `云盘` capsule row
                item(key = "top_actions") {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .height(40.dp)
                                .clip(RoundedCornerShape(50))
                                .border(1.dp, c.secondaryControlStroke, RoundedCornerShape(50))
                                .pressable(Press.Dim) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    state.openNewConversation()
                                }
                                .padding(horizontal = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            AASymbol("SquarePen", size = 16.dp, tint = c.label)
                            AAText("新对话", font = AAFonts.subheadline, weight = 500, color = c.label)
                        }
                        SidebarCapsuleRow(
                            title = "云盘",
                            symbol = "Cloud",
                            selected = state.destination is PrimaryDestination.Drive,
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                state.openDrive("/")
                            },
                        )
                    }
                }

                // Section 1: `工作设备`
                item(key = "sec_devices") {
                    SidebarCollapsibleHeader(
                        title = "工作设备",
                        expanded = devicesExpanded,
                        onToggle = { devicesExpanded = !devicesExpanded },
                    )
                }
                if (devicesExpanded) {
                    if (state.devicesError != null && state.devices.isEmpty()) {
                        item(key = "dev_err") {
                            AAText(state.devicesError!!, font = AAFonts.footnote, color = c.red, modifier = Modifier.padding(12.dp))
                        }
                    } else if (state.devices.isEmpty() && !state.devicesLoaded) {
                        item(key = "dev_loading") {
                            Row(
                                Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                AASpinner(14.dp)
                                AAText("正在连接设备…", font = AAFonts.footnote, color = c.secondaryLabel)
                            }
                        }
                    } else if (state.devices.isEmpty()) {
                        item(key = "dev_empty") {
                            AAText(
                                "还没有已连接的工作设备",
                                font = AAFonts.footnote,
                                color = c.secondaryLabel,
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                            )
                        }
                    } else {
                        items(state.devices, key = { "dev_${it.id}" }) { device ->
                            val isEnc = device.modeHint == "encrypted"
                            SidebarDeviceRow(
                                device = device,
                                isPaired = state.isDevicePaired(device.id),
                                isDowngraded = state.isDeviceDowngraded(device),
                                showsDrillChevron = isEnc,
                                selected = (state.destination as? PrimaryDestination.Device)?.deviceId == device.id,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    if (isEnc) {
                                        drillDeviceId = device.id
                                    } else {
                                        state.openDevice(device.id)
                                    }
                                },
                                onLongClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    contextTarget = SidebarContextTarget.Device(device)
                                },
                            )
                        }
                    }
                }

                // Section 2: `置顶`
                val hasPinned = homeSections.pinned.isNotEmpty() || homePinnedSessions.isNotEmpty()
                if (hasPinned) {
                    item(key = "sec_pinned") {
                        SidebarCollapsibleHeader(
                            title = "置顶",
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
                                    deviceColor = state.devices.firstOrNull { it.id == proj.deviceId }?.color,
                                    showDeviceDot = true,
                                    onToggle = {
                                        collapsedProjects = if (collapsed) collapsedProjects - proj.id else collapsedProjects + proj.id
                                    },
                                    onLongClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        contextTarget = SidebarContextTarget.Project(proj)
                                    },
                                )
                            }
                            if (!collapsed) {
                                items(proj.sessions.take(8), key = { "pin_ps_${proj.id}_${it.id}" }) { s ->
                                    SidebarSessionRow(
                                        session = s,
                                        indented = true,
                                        selected = state.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                        onClick = { state.openConversation(s.deviceId, s.id) },
                                        onLongClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            contextTarget = SidebarContextTarget.Session(s)
                                        },
                                    )
                                }
                            }
                        }
                        items(homePinnedSessions, key = { "pin_s_${it.deviceId}_${it.id}" }) { s ->
                            SidebarSessionRow(
                                session = s,
                                indented = false,
                                deviceColor = state.devices.firstOrNull { it.id == s.deviceId }?.color,
                                showDeviceDot = true,
                                selected = state.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                onClick = { state.openConversation(s.deviceId, s.id) },
                                onLongClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    contextTarget = SidebarContextTarget.Session(s)
                                },
                            )
                        }
                    }
                }

                // Section 3: `项目` (with sort toggle)
                if (homeSections.regular.isNotEmpty()) {
                    item(key = "sec_projects") {
                        SidebarCollapsibleHeader(
                            title = "项目",
                            expanded = projectsExpanded,
                            onToggle = { projectsExpanded = !projectsExpanded },
                            trailing = {
                                Row(
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(c.groupedFill)
                                        .pressable(Press.Dim) {
                                            state.updateSortMode(if (state.sortMode == "recent") "manual" else "recent")
                                        }
                                        .padding(horizontal = 8.dp, vertical = 3.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                                ) {
                                    AASymbol("ArrowUpDown", size = 11.dp, tint = c.secondaryLabel)
                                    AAText(if (state.sortMode == "recent") "最近" else "手动", font = AAFonts.caption2, color = c.secondaryLabel)
                                }
                            },
                        )
                    }
                    if (projectsExpanded) {
                        for (proj in homeSections.regular) {
                            val collapsed = proj.id in collapsedProjects
                            item(key = "reg_proj_${proj.id}") {
                                SidebarProjectRow(
                                    project = proj,
                                    collapsed = collapsed,
                                    deviceColor = state.devices.firstOrNull { it.id == proj.deviceId }?.color,
                                    showDeviceDot = homeDeviceIds.size > 1,
                                    onToggle = {
                                        collapsedProjects = if (collapsed) collapsedProjects - proj.id else collapsedProjects + proj.id
                                    },
                                    onLongClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        contextTarget = SidebarContextTarget.Project(proj)
                                    },
                                )
                            }
                            if (!collapsed) {
                                items(proj.sessions.take(8), key = { "reg_ps_${proj.id}_${it.id}" }) { s ->
                                    SidebarSessionRow(
                                        session = s,
                                        indented = true,
                                        selected = state.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                        onClick = { state.openConversation(s.deviceId, s.id) },
                                        onLongClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            contextTarget = SidebarContextTarget.Session(s)
                                        },
                                    )
                                }
                            }
                        }
                    }
                }

                // Section 4: `最近` (day-bucketed temporary/scratch sessions)
                if (homeSections.recentTemporary.isNotEmpty()) {
                    item(key = "sec_recent") {
                        SidebarCollapsibleHeader(
                            title = "最近",
                            expanded = recentExpanded,
                            onToggle = { recentExpanded = !recentExpanded },
                        )
                    }
                    if (recentExpanded) {
                        val grouped = homeSections.recentTemporary.take(20).groupBy { SidebarTree.timeBucket(it.updatedAt) }
                        for (bucket in SessionTimeBucket.entries) {
                            val list = grouped[bucket].orEmpty()
                            if (list.isEmpty()) continue
                            item(key = "bucket_${bucket.name}") {
                                AAText(
                                    bucket.labelZh,
                                    font = AAFonts.caption2,
                                    color = c.tertiaryLabel,
                                    modifier = Modifier.padding(start = 12.dp, top = 6.dp, bottom = 2.dp),
                                )
                            }
                            items(list, key = { "rec_${it.deviceId}_${it.id}" }) { s ->
                                SidebarSessionRow(
                                    session = s,
                                    indented = false,
                                    selected = state.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                    onClick = { state.openConversation(s.deviceId, s.id) },
                                    onLongClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        contextTarget = SidebarContextTarget.Session(s)
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }

        // ── Pane 2: Encrypted Device Drill-Down Pane (horizontal slide matching Web & iOS) ──
        val activeDrillId = drillDeviceId
        if (activeDrillId != null || drillProgress > 0.01f) {
            val targetId = activeDrillId ?: return@Box
            val dev = state.devices.firstOrNull { it.id == targetId }
            val isPaired = state.isDevicePaired(targetId)
            val encSections = remember(targetId, state.mergeState, state.projectsByDevice, state.sortMode) {
                state.sidebarSections(deviceIds = listOf(targetId))
            }

            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer { alpha = drillProgress }
                    .offset { IntOffset((120.dp.toPx() * (1f - drillProgress)).roundToInt(), 0) }
                    .windowInsetsPadding(WindowInsets.statusBars),
                contentPadding = PaddingValues(
                    start = 10.dp,
                    end = 10.dp,
                    top = 4.dp,
                    bottom = AAMetrics.sidebarListBottomPadding + 24.dp,
                ),
            ) {
                item(key = "enc_header") {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                            .padding(horizontal = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(50))
                                .pressable(Press.Dim) { drillDeviceId = null }
                                .padding(horizontal = 6.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            AASymbol("ChevronLeft", size = 16.dp, tint = c.label)
                            AAText("返回", font = AAFonts.subheadline, color = c.label)
                        }
                        Spacer(Modifier.weight(1f))
                        if (dev != null) {
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .pressable(Press.Dim, label = "设备设置") { state.openDeviceSettings(dev.id) },
                                contentAlignment = Alignment.Center,
                            ) {
                                AASymbol("Settings", size = 17.dp, tint = c.secondaryLabel)
                            }
                        }
                    }
                }

                if (dev != null) {
                    item(key = "enc_title_card") {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(16.dp))
                                .background(c.groupedFill)
                                .pressable(Press.Dim) { state.openDevice(dev.id) }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(9.dp),
                        ) {
                            Box(
                                Modifier
                                    .size(8.dp)
                                    .clip(CircleShape)
                                    .background(if (dev.presence == "online") semanticDeviceColor(dev.id, dev.color) else c.tertiaryLabel),
                            )
                            Column(Modifier.weight(1f)) {
                                AAText(dev.name, font = AAFonts.subheadline, weight = 600, color = c.label, maxLines = 1)
                                AAText(
                                    if (isPaired) "端到端加密已配对" else "尚未完成配对",
                                    font = AAFonts.caption,
                                    color = if (isPaired) c.green else c.orange,
                                )
                            }
                            AASymbol(if (isPaired) "Lock" else "ShieldAlert", size = 16.dp, tint = if (isPaired) c.green else c.orange)
                        }
                        Spacer(Modifier.height(10.dp))
                    }

                    if (!isPaired) {
                        item(key = "enc_pair_cta") {
                            GlassButton(
                                title = "通过 8 位安全码配对",
                                symbol = "Lock",
                                prominent = true,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                                onClick = {
                                    state.drawerOpen = false
                                    state.sasPairingSheet = SasPairingUiState.Ready(dev.id, dev.name)
                                },
                            )
                        }
                    } else {
                        for (proj in encSections.pinned + encSections.regular) {
                            item(key = "enc_p_${proj.id}") {
                                SidebarProjectRow(
                                    project = proj,
                                    collapsed = false,
                                    deviceColor = dev.color,
                                    showDeviceDot = false,
                                    onToggle = {},
                                    onLongClick = { contextTarget = SidebarContextTarget.Project(proj) },
                                )
                            }
                            items(proj.sessions.take(8), key = { "enc_s_${proj.id}_${it.id}" }) { s ->
                                SidebarSessionRow(
                                    session = s,
                                    indented = true,
                                    selected = state.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                    onClick = { state.openConversation(s.deviceId, s.id) },
                                    onLongClick = { contextTarget = SidebarContextTarget.Session(s) },
                                )
                            }
                        }
                        items(encSections.recentTemporary, key = { "enc_r_${it.id}" }) { s ->
                            SidebarSessionRow(
                                session = s,
                                indented = false,
                                selected = state.destination == PrimaryDestination.Conversation(s.deviceId, s.id),
                                onClick = { state.openConversation(s.deviceId, s.id) },
                                onLongClick = { contextTarget = SidebarContextTarget.Session(s) },
                            )
                        }
                    }
                }
            }
        }

        // Bottom frosted floating Liquid Glass `[新对话] + [Avatar]` bar (exact iOS signature bar!)
        CompositionLocalProvider(LocalFrostedSource provides frosted) {
            Row(
                Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.navigationBars)
                    .padding(
                        horizontal = AAMetrics.sidebarBottomBarPadding,
                        vertical = AAMetrics.sidebarBottomBarMinBottom,
                    ),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                GlassButton(
                    title = "新对话",
                    symbol = "SquarePen",
                    prominent = true,
                    modifier = Modifier.weight(1f),
                    onClick = { state.openNewConversation(deviceId = drillDeviceId) },
                )
                Box(
                    Modifier
                        .size(AAMetrics.glassButtonHeight)
                        .clip(CircleShape)
                        .background(c.avatar)
                        .pressable(Press.Scale, label = "设置") {
                            state.drawerOpen = false
                            state.settingsOpen = true
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    AAText(userInitial, font = AAFonts.headline, color = Color.White)
                }
            }
        }
    }

    // Unified Context Action Sheet (Project: 置顶 / 隐藏项目; Session: 置顶 / 隐藏对话; Device: 设备页 / 设置 / 配对)
    val target = contextTarget
    AASheet(visible = target != null, onDismiss = { contextTarget = null }, allowsLarge = false) {
        val current = target ?: return@AASheet
        when (current) {
            is SidebarContextTarget.Project -> {
                val p = current.project
                SheetHeader(title = p.name) { contextTarget = null }
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SidebarSheetAction(
                        title = if (p.pinned) "取消置顶" else "置顶项目",
                        symbol = if (p.pinned) "PinOff" else "Pin",
                    ) {
                        contextTarget = null
                        state.togglePinProject(p.deviceId, p.projectId, p.cwd, p.name, !p.pinned)
                    }
                    SidebarSheetAction(title = "在此项目新建对话", symbol = "SquarePen") {
                        contextTarget = null
                        state.openNewConversation(deviceId = p.deviceId, cwd = p.cwd)
                    }
                    SidebarSheetAction(title = "隐藏项目", symbol = "EyeOff") {
                        contextTarget = null
                        state.hideProject(p.deviceId, p.projectId, p.cwd, p.name)
                    }
                }
            }
            is SidebarContextTarget.Session -> {
                val s = current.session
                SheetHeader(title = s.title.ifBlank { "未命名对话" }) { contextTarget = null }
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SidebarSheetAction(
                        title = if (s.pinned) "取消置顶" else "置顶对话",
                        symbol = if (s.pinned) "PinOff" else "Pin",
                    ) {
                        contextTarget = null
                        state.togglePinSession(s.deviceId, s.id, !s.pinned)
                    }
                    SidebarSheetAction(title = "隐藏对话", symbol = "EyeOff") {
                        contextTarget = null
                        state.hideSession(s.deviceId, s.id)
                    }
                }
            }
            is SidebarContextTarget.Device -> {
                val d = current.device
                SheetHeader(title = d.name) { contextTarget = null }
                Column(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    SidebarSheetAction(title = "打开设备概览", symbol = "Monitor") {
                        contextTarget = null
                        state.openDevice(d.id)
                    }
                    SidebarSheetAction(title = "设备设置与已隐藏项目", symbol = "Settings") {
                        contextTarget = null
                        state.openDeviceSettings(d.id)
                    }
                    SidebarSheetAction(title = "在此设备新建对话", symbol = "SquarePen") {
                        contextTarget = null
                        state.openNewConversation(deviceId = d.id)
                    }
                    if (d.modeHint == "encrypted" && !state.isDevicePaired(d.id)) {
                        SidebarSheetAction(title = "8 位安全码配对", symbol = "Lock") {
                            contextTarget = null
                            state.drawerOpen = false
                            state.sasPairingSheet = SasPairingUiState.Ready(d.id, d.name)
                        }
                    }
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
    trailing: (@Composable () -> Unit)? = null,
) {
    val c = AA.colors
    val rot by animateFloatAsState(if (expanded) 0f else -90f, iosSpring(0.24f, 1.0f), label = "secChevron")
    Row(
        Modifier
            .fillMaxWidth()
            .padding(start = 10.dp, end = 6.dp, top = 14.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(
            Modifier
                .pressable(Press.Dim, onClick = onToggle)
                .padding(vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            AASymbol(
                "ChevronDown",
                size = 12.dp,
                tint = c.tertiaryLabel,
                modifier = Modifier.graphicsLayer { rotationZ = rot },
            )
            AAText(title, font = AAFonts.footnote, weight = 500, color = c.secondaryLabel)
        }
        trailing?.invoke()
    }
}

@Composable
private fun SidebarCapsuleRow(title: String, symbol: String, selected: Boolean, onClick: () -> Unit) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .clip(RoundedCornerShape(50))
            .background(if (selected) c.sidebarSelectionFill else Color.Transparent)
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        AASymbol(symbol, size = 17.dp, tint = c.label)
        AAText(title, font = AAFonts.subheadline, weight = if (selected) 500 else 400, color = c.label, maxLines = 1)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SidebarDeviceRow(
    device: ListDevicesResponseDeviceRecord,
    isPaired: Boolean,
    isDowngraded: Boolean,
    showsDrillChevron: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val c = AA.colors
    val online = device.presence == "online"
    val dotColor = if (online) semanticDeviceColor(device.id, device.color) else c.tertiaryLabel
    val isEncrypted = device.modeHint == "encrypted" || isPaired

    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .clip(RoundedCornerShape(50))
            .background(if (selected) c.sidebarSelectionFill else Color.Transparent)
            .combinedClickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onClick,
                onLongClick = onLongClick,
            )
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(dotColor))
        AAText(
            device.name,
            font = AAFonts.subheadline,
            weight = if (selected) 500 else 400,
            color = if (online) c.label else c.secondaryLabel,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        if (isDowngraded) {
            AASymbol("ShieldAlert", size = 14.dp, tint = c.red)
        } else if (isEncrypted) {
            AASymbol(
                if (isPaired) "Lock" else "ShieldAlert",
                size = 14.dp,
                tint = if (isPaired) c.green else c.orange,
            )
        }
        if (showsDrillChevron) {
            AASymbol("ChevronRight", size = 13.dp, tint = c.tertiaryLabel)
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
    onLongClick: () -> Unit,
) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .height(38.dp)
            .clip(RoundedCornerShape(50))
            .combinedClickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onToggle,
                onLongClick = onLongClick,
            )
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        AASymbol(if (collapsed) "Folder" else "FolderOpen", size = 16.dp, tint = c.secondaryLabel)
        AAText(project.name, font = AAFonts.subheadline, weight = 500, color = c.label, maxLines = 1, modifier = Modifier.weight(1f))
        if (showDeviceDot) {
            Box(Modifier.size(6.dp).clip(CircleShape).background(semanticDeviceColor(project.deviceId, deviceColor)))
        }
        if (project.hasRunning) {
            AASpinner(12.dp, color = c.secondaryLabel)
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
    selected: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .height(40.dp)
            .clip(RoundedCornerShape(50))
            .background(if (selected) c.sidebarSelectionFill else Color.Transparent)
            .combinedClickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onClick,
                onLongClick = onLongClick,
            )
            .padding(start = if (indented) 26.dp else 12.dp, end = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        AgentIcon(session.agent, size = 17.dp, tint = c.secondaryLabel)
        AAText(
            session.title.ifBlank { "未命名对话" },
            font = AAFonts.subheadline,
            weight = if (selected) 500 else 400,
            color = c.label,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        if (showDeviceDot) {
            Box(Modifier.size(6.dp).clip(CircleShape).background(semanticDeviceColor(session.deviceId, deviceColor)))
        }
        when {
            session.state == "running" -> AASpinner(12.dp, color = c.secondaryLabel)
            session.state == "waiting" -> Box(Modifier.size(7.dp).clip(CircleShape).background(c.orange))
            session.state == "error" -> Box(Modifier.size(7.dp).clip(CircleShape).background(c.red))
            session.unread -> Box(Modifier.size(7.dp).clip(CircleShape).background(c.label))
        }
    }
}

@Composable
private fun SidebarSheetAction(title: String, symbol: String, onClick: () -> Unit) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .height(48.dp)
            .clip(continuousRect(14.dp))
            .background(c.sheetCard)
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        AAText(title, font = AAFonts.body, color = c.label)
        AASymbol(symbol, size = 18.dp, tint = c.secondaryLabel)
    }
}
