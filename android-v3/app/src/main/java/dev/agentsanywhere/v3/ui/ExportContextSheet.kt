package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.composer.SessionExportBuilder
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import kotlinx.serialization.json.JsonElement

/**
 * 1:1 Android counterpart to iOS `ExportContextSheet.swift` (`导出上下文`).
 */
@Composable
fun ExportContextSheet(
    visible: Boolean,
    snapshot: JsonElement?,
    session: AapSession?,
    deviceName: String?,
    onHandoffNewSession: (SessionExportArtifact) -> Unit,
    onCopyMarkdown: (SessionExportArtifact) -> Unit,
    onShareFile: (SessionExportArtifact) -> Unit,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = AA.colors
        val haptics = LocalHapticFeedback.current
        var includeMetadata by remember(visible) { mutableStateOf(true) }
        var includeToolSummary by remember(visible) { mutableStateOf(true) }

        val artifact = remember(snapshot, session, deviceName, includeMetadata, includeToolSummary) {
            SessionExportBuilder.buildContextMarkdown(
                snapshot = snapshot,
                session = session,
                deviceName = deviceName,
                includeMetadata = includeMetadata,
                includeToolSummary = includeToolSummary,
            )
        }

        SheetHeader(title = "导出上下文") { onDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Section 1: Content options
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                AAText("内容选项", font = AAFonts.footnote, weight = 600, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 8.dp))
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard)
                        .padding(horizontal = 18.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            AAText("包含对话信息", font = AAFonts.body, color = c.label)
                            AAText("标题、设备、Agent 与工作目录", font = AAFonts.caption, color = c.secondaryLabel)
                        }
                        AASwitch(checked = includeMetadata, onChange = { includeMetadata = it })
                    }
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(c.separator.copy(alpha = 0.45f)))
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            AAText("包含工具调用摘要", font = AAFonts.body, color = c.label)
                            AAText("保留工具名称与执行结果概览", font = AAFonts.caption, color = c.secondaryLabel)
                        }
                        AASwitch(checked = includeToolSummary, onChange = { includeToolSummary = it })
                    }
                }
            }

            // Section 2: Preview
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    AAText(artifact.fileName, font = AAFonts.caption, color = c.secondaryLabel, mono = true, maxLines = 1, modifier = Modifier.weight(1f))
                    AAText("约 ${artifact.estimatedTokens} tokens", font = AAFonts.caption, color = c.secondaryLabel, mono = true)
                }
                Box(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(max = 180.dp)
                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard)
                        .verticalScroll(rememberScrollState())
                        .padding(16.dp),
                ) {
                    AAText(artifact.content, font = AAFonts.caption, color = c.label, mono = true)
                }
            }

            // Section 3: Actions
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                AAText("操作", font = AAFonts.footnote, weight = 600, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 8.dp))
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard)
                        .padding(horizontal = 18.dp, vertical = 6.dp),
                ) {
                    ExportActionRow("交接给新对话", "SquarePen") {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onDismiss()
                        onHandoffNewSession(artifact)
                    }
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(c.separator.copy(alpha = 0.45f)))
                    ExportActionRow("复制 Markdown", "Copy") {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onCopyMarkdown(artifact)
                        onDismiss()
                    }
                    Box(Modifier.fillMaxWidth().height(0.5.dp).background(c.separator.copy(alpha = 0.45f)))
                    ExportActionRow("导出文件…", "Share2") {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onDismiss()
                        onShareFile(artifact)
                    }
                }
            }

            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun ExportActionRow(title: String, symbol: String, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .pressable(Press.Dim, onClick = onClick)
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        AASymbol(symbol, size = 18.dp, tint = AA.colors.secondaryLabel)
        AAText(title, font = AAFonts.body, color = AA.colors.label, modifier = Modifier.weight(1f))
    }
}
