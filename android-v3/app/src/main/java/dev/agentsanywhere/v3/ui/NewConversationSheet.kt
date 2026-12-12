package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AgentIcon
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.pressable
import kotlinx.coroutines.launch

/**
 * Layer-1 Native New Conversation Sheet:
 * - Pre-fills device / agent / cwd from `state.newSessionPrefill`
 * - Automatically retries loading agents when `state.connectivityEpoch` increments (foreground reconnect)
 * - Uses `preDispatchOnly = true` in `state.createConversation` so non-idempotent creation never duplicates.
 */
@Composable
fun NewConversationSheet(state: AppState, visible: Boolean) {
    AASheet(visible = visible, onDismiss = { state.newConversationOpen = false }, allowsLarge = true) {
        val c = AA.colors
        val scope = rememberCoroutineScope()
        val prefill = state.newSessionPrefill
        val onlineDevices = remember(state.devices) { state.devices.filter { state.isDeviceAccessible(it) } }
        var selectedDeviceId by remember(visible, prefill.deviceId, onlineDevices) {
            mutableStateOf(
                prefill.deviceId?.takeIf { id -> onlineDevices.any { it.id == id } }
                    ?: onlineDevices.firstOrNull()?.id,
            )
        }
        var agents by remember { mutableStateOf<List<AapAgentDescriptor>>(emptyList()) }
        var selectedAgentId by remember(visible, prefill.agentId) { mutableStateOf(prefill.agentId) }
        var loadingAgents by remember { mutableStateOf(false) }
        var cwd by remember(visible, prefill.cwd) { mutableStateOf(prefill.cwd.orEmpty()) }
        var initialPrompt by remember(visible) { mutableStateOf("") }
        var creating by remember { mutableStateOf(false) }
        var error by remember { mutableStateOf<String?>(null) }

        LaunchedEffect(visible, selectedDeviceId, state.connectivityEpoch) {
            val devId = selectedDeviceId ?: return@LaunchedEffect
            if (!visible) return@LaunchedEffect
            loadingAgents = true
            error = null
            try {
                val list = state.loadAgentsForDevice(devId)
                agents = list
                val preferred = selectedAgentId?.takeIf { id -> list.any { it.id == id } }
                selectedAgentId = preferred ?: list.firstOrNull { it.status == "ready" }?.id ?: list.firstOrNull()?.id
            } catch (err: Throwable) {
                agents = emptyList()
                error = err.message ?: "无法读取该设备的 Agent"
            } finally {
                loadingAgents = false
            }
        }

        SheetHeader(title = "新建对话") { state.newConversationOpen = false }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (onlineDevices.isEmpty()) {
                AAText(
                    "当前没有可用的在线设备。请在电脑端运行 Agents Anywhere Connector（加密设备需先完成配对）后重试。",
                    font = AAFonts.subheadline,
                    color = c.secondaryLabel,
                )
            } else {
                AAText("选择设备", font = AAFonts.footnote, color = c.secondaryLabel)
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (dev in onlineDevices) {
                        val active = dev.id == selectedDeviceId
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(50))
                                .background(if (active) c.primaryControlBackground else c.sheetCard)
                                .pressable(Press.Dim) { selectedDeviceId = dev.id }
                                .padding(horizontal = 13.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            Box(
                                Modifier
                                    .size(7.dp)
                                    .clip(CircleShape)
                                    .background(semanticDeviceColor(dev.id, dev.color)),
                            )
                            AAText(
                                dev.name,
                                font = AAFonts.subheadline,
                                color = if (active) c.primaryControlForeground else c.label,
                            )
                        }
                    }
                }

                AAText("选择 Agent", font = AAFonts.footnote, color = c.secondaryLabel)
                if (loadingAgents) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        AASpinner(14.dp)
                        AAText("正在获取可用 Agent…", font = AAFonts.footnote, color = c.secondaryLabel)
                    }
                } else if (agents.isNotEmpty()) {
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        for (agent in agents) {
                            val active = agent.id == selectedAgentId
                            Row(
                                Modifier
                                    .clip(RoundedCornerShape(50))
                                    .background(if (active) c.primaryControlBackground else c.sheetCard)
                                    .pressable(Press.Dim) { selectedAgentId = agent.id }
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                AgentIcon(
                                    agent.id,
                                    size = 16.dp,
                                    tint = if (active) c.primaryControlForeground else c.secondaryLabel,
                                )
                                AAText(
                                    agent.title,
                                    font = AAFonts.subheadline,
                                    color = if (active) c.primaryControlForeground else c.label,
                                )
                            }
                        }
                    }
                }

                NativeField("项目路径（可选）", cwd, "/path/to/project") { cwd = it }
                NativeField("首条消息（可选）", initialPrompt, "描述要交给 Agent 的任务…") { initialPrompt = it }

                error?.let { AAText(it, font = AAFonts.footnote, color = c.red) }

                Spacer(Modifier.height(4.dp))
                GlassButton(
                    title = if (creating) "正在创建…" else "开始对话",
                    prominent = true,
                    enabled = !creating && selectedDeviceId != null,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        val devId = selectedDeviceId ?: return@GlassButton
                        creating = true; error = null
                        scope.launch {
                            try {
                                state.createConversation(devId, selectedAgentId, cwd, initialPrompt)
                            } catch (err: Throwable) {
                                error = err.message ?: "创建会话失败"
                            } finally {
                                creating = false
                            }
                        }
                    },
                )
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}
