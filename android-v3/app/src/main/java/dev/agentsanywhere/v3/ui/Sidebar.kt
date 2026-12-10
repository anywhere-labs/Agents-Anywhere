package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AAWordmark
import dev.agentsanywhere.v3.design.AgentIcon
import dev.agentsanywhere.v3.design.FrostedSource
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.LocalFrostedSource
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.frostedSource
import dev.agentsanywhere.v3.design.pressable

/** Semantic 8-color device palette matching `web-v3` and iOS v3. */
fun semanticDeviceColor(name: String?): Color = when (name?.lowercase()) {
    "blue", "sky" -> Color(0xFF0A84FF)
    "green", "emerald" -> Color(0xFF30D158)
    "orange", "amber" -> Color(0xFFFF9F0A)
    "red", "rose" -> Color(0xFFFF453A)
    "purple", "violet" -> Color(0xFFBF5AF2)
    "pink" -> Color(0xFFFF375F)
    "teal", "cyan", "mint" -> Color(0xFF32ADE6)
    "yellow" -> Color(0xFFFFD60A)
    else -> Color(0xFF34C759)
}

/**
 * Layer-1 Native Compose Liquid Glass Sidebar aligned with iOS v3 & `web-v3`:
 * Search, Pinned, Devices (semantic color dot + green lock), Projects → Conversations,
 * `recent`/`manual` sort toggle, Cloud Drive entry, floating frosted bottom bar
 * with primary「新会话」capsule + circular user avatar (Settings).
 */
@Composable
fun Sidebar(state: AppState) {
    val c = AA.colors
    val frosted = remember { FrostedSource() }
    val query = state.sidebarSearch.trim().lowercase()
    val allSessions = state.mergedSessions
    val filteredSessions = remember(allSessions, query) {
        if (query.isEmpty()) allSessions
        else allSessions.filter {
            it.title.lowercase().contains(query) ||
                it.cwd.lowercase().contains(query) ||
                it.agent.lowercase().contains(query)
        }
    }
    val pinned = remember(filteredSessions) { filteredSessions.filter { it.pinned } }
    val byDevice = remember(filteredSessions) { filteredSessions.groupBy { it.deviceId } }
    val userInitial = ((state.authState as? AuthState.SignedIn)?.user?.displayName?.firstOrNull() ?: 'A').uppercase()

    Box(Modifier.fillMaxSize().background(c.background)) {
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .frostedSource(frosted)
                .windowInsetsPadding(WindowInsets.statusBars),
            contentPadding = PaddingValues(
                start = AAMetrics.sidebarContentInset,
                end = AAMetrics.sidebarContentInset,
                top = 8.dp,
                bottom = AAMetrics.sidebarListBottomPadding + 24.dp,
            ),
        ) {
            // Wordmark header
            item(key = "header") {
                Row(
                    Modifier.fillMaxWidth().height(AAMetrics.sidebarHeaderHeight).padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    AAWordmark()
                    // Recent / Manual sort toggle pill
                    Row(
                        Modifier
                            .clip(RoundedCornerShape(50))
                            .background(c.groupedFill)
                            .pressable(Press.Dim) {
                                state.updateSortMode(if (state.sortMode == "recent") "manual" else "recent")
                            }
                            .padding(horizontal = 10.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        AASymbol("ArrowUpDown", size = 13.dp, tint = c.secondaryLabel)
                        AAText(
                            if (state.sortMode == "recent") "最近" else "手动",
                            font = AAFonts.caption,
                            color = c.secondaryLabel,
                        )
                    }
                }
                Spacer(Modifier.height(8.dp))
            }

            // Search bar
            item(key = "search") {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(38.dp)
                        .clip(continuousRect(12.dp))
                        .background(c.fillTertiary)
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    AASymbol("Search", size = 16.dp, tint = c.secondaryLabel)
                    Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                        if (state.sidebarSearch.isEmpty()) {
                            AAText("搜索对话或项目…", font = AAFonts.subheadline, color = c.secondaryLabel)
                        }
                        BasicTextField(
                            value = state.sidebarSearch,
                            onValueChange = { state.sidebarSearch = it },
                            singleLine = true,
                            textStyle = TextStyle(color = c.label, fontSize = 15.sp),
                            cursorBrush = SolidColor(c.label),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    if (state.sidebarSearch.isNotEmpty()) {
                        Box(Modifier.pressable(Press.Dim) { state.sidebarSearch = "" }) {
                            AASymbol("X", size = 15.dp, tint = c.secondaryLabel)
                        }
                    }
                }
                Spacer(Modifier.height(10.dp))
            }

            // Cloud Drive shortcut (Layer-3 embedded WebView + native Liquid Glass TopBar)
            item(key = "drive") {
                val selected = state.destination is PrimaryDestination.Drive
                SidebarActionRow(
                    title = "云盘",
                    symbol = "Cloud",
                    selected = selected,
                    onClick = { state.openDrive("/") },
                )
            }

            // Pinned conversations
            if (pinned.isNotEmpty()) {
                item(key = "sec_pinned") { SidebarSectionTitle("置顶") }
                items(pinned, key = { "pin_${it.deviceId}_${it.id}" }) { session ->
                    SidebarSessionRow(
                        session = session,
                        selected = state.destination == PrimaryDestination.Conversation(session.deviceId, session.id),
                        onClick = { state.openConversation(session.deviceId, session.id) },
                    )
                }
            }

            // Devices + Projects -> Conversations
            item(key = "sec_devices") { SidebarSectionTitle("设备") }
            if (state.devices.isEmpty()) {
                item(key = "empty_devices") {
                    AAText(
                        "暂无在线设备，请在电脑端启动 Agents Anywhere Connector。",
                        font = AAFonts.footnote,
                        color = c.secondaryLabel,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                }
            } else {
                for (device in state.devices) {
                    val isPaired = state.trustStore.record(device.id) != null
                    val isEncrypted = device.modeHint == "encrypted" || isPaired
                    val deviceSessions = byDevice[device.id].orEmpty()

                    item(key = "dev_${device.id}") {
                        SidebarDeviceRow(
                            device = device,
                            encrypted = isEncrypted,
                            paired = isPaired,
                            selected = (state.destination as? PrimaryDestination.Device)?.deviceId == device.id,
                            onClick = { state.openDevice(device.id) },
                        )
                    }

                    // Group device sessions by project cwd
                    val groups = deviceSessions.groupBy { it.cwd.ifBlank { "未分组" } }
                    for ((cwd, list) in groups) {
                        val folderName = cwd.split('/', '\\').lastOrNull { it.isNotEmpty() } ?: cwd
                        item(key = "proj_${device.id}_$cwd") {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(start = AAMetrics.sidebarInsetRowLeading, top = 6.dp, bottom = 2.dp, end = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                AASymbol("Folder", size = 14.dp, tint = c.tertiaryLabel)
                                AAText(folderName, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                            }
                        }
                        items(list, key = { "sess_${device.id}_${it.id}" }) { session ->
                            SidebarSessionRow(
                                session = session,
                                indented = true,
                                selected = state.destination == PrimaryDestination.Conversation(device.id, session.id),
                                onClick = { state.openConversation(device.id, session.id) },
                            )
                        }
                    }
                }
            }
        }

        // Bottom frosted floating bar: Primary「新会话」Liquid Glass capsule + circular Avatar (Settings)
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
                    onClick = {
                        state.drawerOpen = false
                        state.newConversationOpen = true
                    },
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
}

@Composable
private fun SidebarSectionTitle(title: String) {
    AAText(
        title,
        font = AAFonts.footnote,
        color = AA.colors.secondaryLabel,
        modifier = Modifier.padding(
            start = AAMetrics.sidebarRowPaddingHorizontal,
            top = AAMetrics.sidebarSectionTop,
            bottom = AAMetrics.sidebarSectionBottom,
        ),
    )
}

@Composable
private fun SidebarActionRow(title: String, symbol: String, selected: Boolean, onClick: () -> Unit) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .height(AAMetrics.sidebarRowMinHeight)
            .clip(continuousRect(12.dp))
            .background(if (selected) c.sidebarSelectionFill else Color.Transparent)
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = AAMetrics.sidebarRowPaddingHorizontal),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        AASymbol(symbol, size = AAMetrics.sidebarFolderIcon, tint = c.label)
        AAText(title, font = AAFonts.subheadline, color = c.label, maxLines = 1)
    }
}

@Composable
private fun SidebarDeviceRow(
    device: ListDevicesResponseDeviceRecord,
    encrypted: Boolean,
    paired: Boolean,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val c = AA.colors
    val online = device.presence == "online"
    val dotColor = if (online) semanticDeviceColor(device.color) else c.tertiaryLabel

    Row(
        Modifier
            .fillMaxWidth()
            .height(AAMetrics.sidebarRowMinHeight)
            .clip(continuousRect(12.dp))
            .background(if (selected) c.sidebarSelectionFill else Color.Transparent)
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = AAMetrics.sidebarRowPaddingHorizontal),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        Box(Modifier.size(AAMetrics.sidebarDeviceDot).clip(CircleShape).background(dotColor))
        AAText(
            device.name,
            font = AAFonts.subheadline,
            color = if (online) c.label else c.secondaryLabel,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        if (encrypted) {
            AASymbol(
                if (paired) "Lock" else "ShieldAlert",
                size = 14.dp,
                tint = if (paired) c.green else c.orange,
            )
        }
    }
}

@Composable
private fun SidebarSessionRow(
    session: MergedSessionSummary,
    indented: Boolean = false,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .height(AAMetrics.sidebarRowMinHeight)
            .clip(continuousRect(12.dp))
            .background(if (selected) c.sidebarSelectionFill else Color.Transparent)
            .pressable(Press.Dim, onClick = onClick)
            .padding(
                start = if (indented) AAMetrics.sidebarInsetRowLeading else AAMetrics.sidebarRowPaddingHorizontal,
                end = AAMetrics.sidebarRowPaddingHorizontal,
            ),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
        AgentIcon(session.agent, size = AAMetrics.sidebarAgentIcon, tint = c.secondaryLabel)
        AAText(
            session.title.ifBlank { "未命名对话" },
            font = AAFonts.subheadline,
            color = c.label,
            maxLines = 1,
            modifier = Modifier.weight(1f),
        )
        when {
            session.state == "waiting" -> Box(Modifier.size(AAMetrics.sidebarUnreadDot).clip(CircleShape).background(c.orange))
            session.state == "error" -> Box(Modifier.size(AAMetrics.sidebarUnreadDot).clip(CircleShape).background(c.red))
            session.unread -> Box(Modifier.size(AAMetrics.sidebarUnreadDot).clip(CircleShape).background(c.label))
        }
    }
}
