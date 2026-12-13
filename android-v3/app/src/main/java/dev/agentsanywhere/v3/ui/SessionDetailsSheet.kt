package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * 1:1 Android counterpart to iOS `SessionDetailsSheet.swift` triggered from the conversation `...` menu (`详情`).
 */
@Composable
fun SessionDetailsSheet(
    visible: Boolean,
    deviceName: String,
    sessionId: String,
    session: AapSession?,
    summaryTitle: String? = null,
    onCopy: (label: String, value: String) -> Unit,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = AA.colors
        val haptics = LocalHapticFeedback.current

        SheetHeader(title = "对话详情") { onDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            DetailGroupCard {
                val resolvedTitle = dev.agentsanywhere.v3.core.merge.SessionTitles
                    .conversationTitle(session?.title, summaryTitle)
                    ?.takeIf { it.isNotBlank() }
                    ?: "未命名对话"
                DetailInfoRow("标题", resolvedTitle)
                DetailSeparator()
                DetailCopyRow("对话 ID", sessionId, mono = true) {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onCopy("对话 ID", sessionId)
                }
                val nativeId = session?.nativeSessionId?.takeIf { it.isNotBlank() && it != sessionId }
                if (nativeId != null) {
                    DetailSeparator()
                    DetailCopyRow("原生会话 ID", nativeId, mono = true) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onCopy("原生会话 ID", nativeId)
                    }
                }
            }

            DetailGroupCard(header = "运行环境") {
                DetailInfoRow("设备", deviceName)
                session?.agent?.let { agent ->
                    DetailSeparator()
                    DetailInfoRow("Agent", agent.title?.takeIf { it.isNotBlank() } ?: agent.id)
                }
                session?.cwd?.takeIf { it.isNotBlank() }?.let { cwd ->
                    DetailSeparator()
                    DetailCopyRow("工作目录", cwd, mono = true) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onCopy("工作目录", cwd)
                    }
                }
                session?.branch?.takeIf { it.isNotBlank() }?.let { branch ->
                    DetailSeparator()
                    DetailInfoRow("分支", branch, mono = true)
                }
            }

            if (session != null) {
                DetailGroupCard(header = "统计") {
                    var anyRow = false
                    session.turnCount?.let { turns ->
                        DetailInfoRow("对话轮次", turns.toString())
                        anyRow = true
                    }
                    val used = session.usage?.contextUsedTokens
                    val limit = session.usage?.contextLimitTokens
                    if (used != null && limit != null && limit > 0L) {
                        if (anyRow) DetailSeparator()
                        val pct = ((used.toDouble() / limit.toDouble()) * 100.0).toInt()
                        DetailInfoRow("上下文用量", "$pct%（${used / 1000}k / ${limit / 1000}k）")
                        anyRow = true
                    }
                    if (anyRow) DetailSeparator()
                    DetailInfoRow("创建时间", formatIsoTime(session.createdAt))
                    DetailSeparator()
                    DetailInfoRow("最近更新", formatIsoTime(session.updatedAt))
                }
            }

            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun DetailGroupCard(header: String? = null, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (header != null) {
            AAText(
                header,
                font = AAFonts.footnote,
                weight = 600,
                color = AA.colors.secondaryLabel,
                modifier = Modifier.padding(horizontal = 8.dp),
            )
        }
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(AA.colors.sheetCard)
                .padding(horizontal = 18.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            content()
        }
    }
}

@Composable
private fun DetailSeparator() {
    AAHairline()
}

@Composable
private fun DetailInfoRow(label: String, value: String, mono: Boolean = false) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AAText(label, font = AAFonts.body, color = AA.colors.label)
        AAText(
            value,
            font = AAFonts.subheadline,
            color = AA.colors.secondaryLabel,
            mono = mono,
            align = TextAlign.End,
            maxLines = 2,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun DetailCopyRow(label: String, value: String, mono: Boolean = false, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .pressable(Press.Dim, onClick = onClick)
            .padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AAText(label, font = AAFonts.body, color = AA.colors.label)
        AAText(
            value,
            font = AAFonts.subheadline,
            color = AA.colors.secondaryLabel,
            mono = mono,
            align = TextAlign.End,
            maxLines = 2,
            modifier = Modifier.weight(1f),
        )
        AASymbol("Copy", size = 14.dp, tint = AA.colors.secondaryLabel)
    }
}

private val detailTimeFormatter: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm", Locale.CHINA)

private fun formatIsoTime(iso: String): String = runCatching {
    Instant.parse(iso).atZone(ZoneId.systemDefault()).format(detailTimeFormatter)
}.getOrDefault(iso)
