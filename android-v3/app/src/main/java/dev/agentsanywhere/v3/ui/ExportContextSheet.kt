package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.composer.SessionExportBuilder
import dev.anywherelabs.uikit.GroupedActionRow
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedToggleRow
import dev.anywherelabs.uikit.InsetGroupedList
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitText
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
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = UIKit.colors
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

        InsetGroupedList(
            modifier = Modifier.fillMaxWidth().weight(1f),
            sectionSpacing = 16.dp,
        ) {
            GroupedSection(header = "内容选项") {
                GroupedToggleRow(
                    title = "包含对话信息",
                    subtitle = "标题、设备、Agent 与工作目录",
                    checked = includeMetadata,
                    onCheckedChange = { includeMetadata = it },
                )
                GroupedDivider(indent = 18.dp)
                GroupedToggleRow(
                    title = "包含工具调用摘要",
                    subtitle = "保留工具名称与执行结果概览",
                    checked = includeToolSummary,
                    onCheckedChange = { includeToolSummary = it },
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    UIKitText(
                        artifact.fileName,
                        font = UIKitFonts.caption,
                        color = c.secondaryLabel,
                        mono = true,
                        maxLines = 1,
                        modifier = Modifier.weight(1f),
                    )
                    UIKitText(
                        "约 ${artifact.estimatedTokens} tokens",
                        font = UIKitFonts.caption,
                        color = c.secondaryLabel,
                        tabularNums = true,
                        maxLines = 1,
                    )
                }
                GroupedSection {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(max = 180.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(16.dp),
                    ) {
                        UIKitText(artifact.content, font = UIKitFonts.caption, color = c.label, mono = true)
                    }
                }
            }

            GroupedSection(header = "操作") {
                GroupedActionRow("交接给新对话", symbol = "SquarePen") {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onDismiss()
                    onHandoffNewSession(artifact)
                }
                GroupedDivider(indent = 56.dp)
                GroupedActionRow("复制 Markdown", symbol = "Copy") {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onCopyMarkdown(artifact)
                    onDismiss()
                }
                GroupedDivider(indent = 56.dp)
                GroupedActionRow("导出文件…", symbol = "Share2") {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onDismiss()
                    onShareFile(artifact)
                }
            }
        }
    }
}
