package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.design.resolveAgentDisplayName
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedValueRow
import dev.anywherelabs.uikit.InsetGroupedList
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.SheetHeader
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.roundToInt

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
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val haptics = LocalHapticFeedback.current

        SheetHeader(title = l10n("对话详情")) { onDismiss() }

        InsetGroupedList(
            modifier = Modifier.fillMaxWidth().weight(1f),
            sectionSpacing = 16.dp,
        ) {
            GroupedSection {
                val resolvedTitle = SessionTitles
                    .conversationTitle(session?.title, summaryTitle)
                    ?.takeIf { it.isNotBlank() }
                    ?: l10n("未命名对话")
                GroupedValueRow(l10n("标题"), resolvedTitle, maxValueLines = 2)
                GroupedDivider(indent = 18.dp)
                GroupedValueRow(
                    title = l10n("对话 ID"),
                    value = sessionId,
                    mono = true,
                    trailingSymbol = "Copy",
                    maxValueLines = 2,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onCopy(l10n("对话 ID"), sessionId)
                    },
                )
                val nativeId = session?.nativeSessionId?.takeIf { it.isNotBlank() && it != sessionId }
                if (nativeId != null) {
                    GroupedDivider(indent = 18.dp)
                    GroupedValueRow(
                        title = l10n("原生会话 ID"),
                        value = nativeId,
                        mono = true,
                        trailingSymbol = "Copy",
                        maxValueLines = 2,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCopy(l10n("原生会话 ID"), nativeId)
                        },
                    )
                }
            }

            GroupedSection(header = l10n("运行环境")) {
                GroupedValueRow(l10n("设备"), deviceName)
                session?.agent?.let { agent ->
                    GroupedDivider(indent = 18.dp)
                    GroupedValueRow("Agent", resolveAgentDisplayName(agent.id, agent.title))
                }
                session?.cwd?.takeIf { it.isNotBlank() }?.let { cwd ->
                    GroupedDivider(indent = 18.dp)
                    GroupedValueRow(
                        title = l10n("工作目录"),
                        value = cwd,
                        mono = true,
                        trailingSymbol = "Copy",
                        maxValueLines = 2,
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCopy(l10n("工作目录"), cwd)
                        },
                    )
                }
                session?.branch?.takeIf { it.isNotBlank() }?.let { branch ->
                    GroupedDivider(indent = 18.dp)
                    GroupedValueRow(l10n("分支"), branch, mono = true)
                }
            }

            if (session != null) {
                GroupedSection(header = l10n("统计")) {
                    var anyRow = false
                    session.turnCount?.let { turns ->
                        GroupedValueRow(l10n("对话轮次"), turns.toString())
                        anyRow = true
                    }
                    val used = session.usage?.contextUsedTokens
                    val limit = session.usage?.contextLimitTokens
                    if (used != null && limit != null && limit > 0L) {
                        if (anyRow) GroupedDivider(indent = 18.dp)
                        val pct = ((used.toDouble() / limit.toDouble()) * 100.0).roundToInt()
                        GroupedValueRow(l10n("上下文用量"), "$pct%（${used / 1000}k / ${limit / 1000}k）")
                        anyRow = true
                    }
                    if (anyRow) GroupedDivider(indent = 18.dp)
                    GroupedValueRow(l10n("创建时间"), formatIsoTime(session.createdAt))
                    GroupedDivider(indent = 18.dp)
                    GroupedValueRow(l10n("最近更新"), formatIsoTime(session.updatedAt))
                }
            }
        }
    }
}

private val detailTimeFormatter: DateTimeFormatter =
    DateTimeFormatter.ofPattern("yyyy/MM/dd HH:mm", Locale.CHINA)

private fun formatIsoTime(iso: String): String = runCatching {
    Instant.parse(iso).atZone(ZoneId.systemDefault()).format(detailTimeFormatter)
}.getOrDefault(iso)
