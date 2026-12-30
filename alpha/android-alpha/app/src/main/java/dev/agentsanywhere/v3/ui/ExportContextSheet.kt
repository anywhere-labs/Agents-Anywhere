package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.foundation.background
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportContextToolCategory
import dev.agentsanywhere.v3.core.composer.ExportContextToolDetail
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.composer.toArtifact
import dev.agentsanywhere.v3.core.generated.ExportSessionContextResponse
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GroupedActionRow
import dev.anywherelabs.uikit.GroupedCheckRow
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedNavigationRow
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedToggleRow
import dev.anywherelabs.uikit.InsetGroupedList
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.pressable
import kotlinx.coroutines.CancellationException
import java.text.NumberFormat
import java.util.Locale

private const val LARGE_TOKEN_THRESHOLD = 40_000L
private val TOOL_CHAR_LIMITS = listOf(500, 1500, 4000, 0)

private sealed interface ExportLoadState {
    data object Loading : ExportLoadState
    data class Ready(val response: ExportSessionContextResponse) : ExportLoadState
    data object Unsupported : ExportLoadState
    data class Failed(val message: String) : ExportLoadState
}

/**
 * Backend-driven native Android counterpart to iOS `ExportContextSheet.swift` (`导出对话上下文`).
 *
 * Calls `aa.v3.Device/export_session_context` so full history is loaded and filtered on the device host
 * with smart adaptive stops defaulting to the ~50% midpoint. Older Connectors show a clear update notice
 * instead of running a divergent local fallback.
 */
@Composable
fun ExportContextSheet(
    visible: Boolean,
    deviceId: String?,
    sessionId: String?,
    onExportRequest: suspend (deviceId: String, sessionId: String, maxTurns: Int?, filters: ExportContextFilters) -> ExportSessionContextCallResult,
    onHandoffNewSession: (SessionExportArtifact) -> Unit,
    onCopyMarkdown: (SessionExportArtifact) -> Unit,
    onShareFile: (SessionExportArtifact) -> Unit,
    onDismiss: () -> Unit,
) {
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = UIKit.colors
        val haptics = LocalHapticFeedback.current

        var loadState by remember(visible, deviceId, sessionId) { mutableStateOf<ExportLoadState>(ExportLoadState.Loading) }
        var filters by remember(visible, deviceId, sessionId) { mutableStateOf(ExportContextFilters.Default) }
        var displayStopIndex by remember(visible, deviceId, sessionId) { mutableStateOf<Int?>(null) }
        var requestedMaxTurns by remember(visible, deviceId, sessionId) { mutableStateOf<Int?>(null) }
        var requestNonce by remember(visible, deviceId, sessionId) { mutableIntStateOf(0) }
        var refreshing by remember(visible, deviceId, sessionId) { mutableStateOf(false) }
        var refreshError by remember(visible, deviceId, sessionId) { mutableStateOf<String?>(null) }
        var previewExpanded by remember(visible, deviceId, sessionId) { mutableStateOf(false) }
        var showFiltersPage by remember(visible, deviceId, sessionId) { mutableStateOf(false) }

        LaunchedEffect(visible, deviceId, sessionId, requestedMaxTurns, filters, requestNonce) {
            if (!visible || deviceId.isNullOrBlank() || sessionId.isNullOrBlank()) return@LaunchedEffect
            val hadReady = loadState is ExportLoadState.Ready
            if (hadReady) {
                refreshing = true
            } else {
                loadState = ExportLoadState.Loading
            }
            refreshError = null
            try {
                when (val result = onExportRequest(deviceId, sessionId, requestedMaxTurns, filters)) {
                    ExportSessionContextCallResult.Unsupported -> {
                        loadState = ExportLoadState.Unsupported
                        showFiltersPage = false
                    }
                    is ExportSessionContextCallResult.Supported -> {
                        val resp = result.response
                        loadState = ExportLoadState.Ready(resp)
                        if (displayStopIndex == null) {
                            displayStopIndex = resp.selectedStopIndex.toInt()
                        }
                        refreshError = null
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: Throwable) {
                val msg = err.message?.takeIf { it.isNotBlank() } ?: l10n("请稍后重试")
                if (hadReady) {
                    refreshError = msg
                } else {
                    loadState = ExportLoadState.Failed(msg)
                }
            } finally {
                refreshing = false
            }
        }

        val currentReady = (loadState as? ExportLoadState.Ready)?.response

        if (showFiltersPage && currentReady != null) {
            SheetHeader(title = l10n("高级筛选"), back = true) { showFiltersPage = false }
            ExportContextFiltersPage(
                modifier = Modifier.fillMaxWidth().weight(1f),
                filters = filters,
                response = currentReady,
                onChangeFilters = { next ->
                    filters = next
                },
            )
            return@ModalSheet
        }

        SheetHeader(title = l10n("导出对话上下文")) { onDismiss() }

        when (val state = loadState) {
            ExportLoadState.Loading -> {
                InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f), sectionSpacing = 16.dp) {
                    GroupedSection {
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 28.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterHorizontally),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            UIKitSpinner(18.dp)
                            UIKitText(l10n("正在整理对话上下文…"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                        }
                    }
                }
            }

            ExportLoadState.Unsupported -> {
                InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f), sectionSpacing = 16.dp) {
                    GroupedSection {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 26.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol("ArrowUp", size = 26.dp, tint = c.secondaryLabel)
                            UIKitText(
                                l10n("需要更新设备上的 Agents Anywhere"),
                                font = UIKitFonts.headline,
                                color = c.label,
                                align = TextAlign.Center,
                            )
                            UIKitText(
                                l10n("这台设备上的版本较旧，暂不支持导出对话上下文。请先更新该设备上的应用后再试。"),
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                                align = TextAlign.Center,
                            )
                        }
                    }
                }
            }

            is ExportLoadState.Failed -> {
                InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f), sectionSpacing = 16.dp) {
                    GroupedSection {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol("CircleAlert", size = 26.dp, tint = c.red)
                            UIKitText(
                                l10n("无法导出对话上下文"),
                                font = UIKitFonts.headline,
                                color = c.label,
                                align = TextAlign.Center,
                            )
                            UIKitText(
                                state.message,
                                font = UIKitFonts.caption,
                                color = c.secondaryLabel,
                                align = TextAlign.Center,
                            )
                            GlassButton(
                                title = l10n("重试"),
                                symbol = "RefreshCw",
                                onClick = { requestNonce += 1 },
                            )
                        }
                    }
                }
            }

            is ExportLoadState.Ready -> {
                val response = state.response
                if (response.totalTurns == 0L) {
                    InsetGroupedList(modifier = Modifier.fillMaxWidth().weight(1f), sectionSpacing = 16.dp) {
                        GroupedSection {
                            Box(
                                Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 28.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                UIKitText(l10n("这个对话里还没有可导出的内容。"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                            }
                        }
                    }
                    return@ModalSheet
                }

                val stops = response.turnStops.map { it.toInt() }
                val lastIndex = (stops.size - 1).coerceAtLeast(0)
                val activeIndex = if (stops.isEmpty()) 0 else (displayStopIndex ?: response.selectedStopIndex.toInt()).coerceIn(0, lastIndex)
                val selectedTurns = stops.getOrElse(activeIndex) { response.includedTurns.toInt() }
                val isAllTurns = stops.isEmpty() || activeIndex >= lastIndex
                val totalTurns = response.totalTurns.toInt()
                val largeTokens = response.estimatedTokens >= LARGE_TOKEN_THRESHOLD
                val actionsDisabled = refreshing || response.charCount == 0L

                InsetGroupedList(
                    modifier = Modifier.fillMaxWidth().weight(1f),
                    sectionSpacing = 14.dp,
                ) {
                    // 1. Recent turns pill slider card
                    GroupedSection {
                        Column(
                            Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                UIKitText(
                                    l10n("导出轮数"),
                                    font = UIKitFonts.subheadline,
                                    weight = 600,
                                    color = c.label,
                                    modifier = Modifier.weight(1f),
                                )
                                if (!isAllTurns) {
                                    UIKitText(
                                        l10n("选全部"),
                                        font = UIKitFonts.caption,
                                        color = c.secondaryLabel,
                                        modifier = Modifier
                                            .pressable(Press.Dim, label = l10n("选全部")) {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                displayStopIndex = lastIndex
                                                requestedMaxTurns = 0
                                            }
                                            .padding(horizontal = 4.dp, vertical = 2.dp),
                                    )
                                }
                                UIKitText(
                                    formatStopLabel(selectedTurns, totalTurns, isAllTurns),
                                    font = UIKitFonts.subheadline,
                                    weight = 600,
                                    color = c.label,
                                    tabularNums = true,
                                )
                            }

                            PillStopSlider(
                                stopCount = stops.size,
                                selectedIndex = activeIndex,
                                disabled = stops.size < 2,
                                leadingLabel = l10n("最近 1 轮"),
                                trailingLabel = l10n("全部 {0} 轮", totalTurns),
                                onScrubIndex = { idx -> displayStopIndex = idx },
                                onCommitIndex = { idx ->
                                    displayStopIndex = idx
                                    requestedMaxTurns = if (idx >= lastIndex) 0 else stops[idx]
                                },
                            )
                        }
                    }

                    // 2. Compact live estimate + Advanced Filters entry
                    GroupedSection {
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (refreshing) {
                                UIKitSpinner(13.dp)
                            }
                            UIKitText(
                                l10n("{0} 轮 · {1} 字 · 约 {2} tokens", response.includedTurns, formatNumber(response.charCount), formatNumber(response.estimatedTokens)),
                                font = UIKitFonts.caption,
                                color = if (largeTokens) c.orange else c.secondaryLabel,
                                tabularNums = true,
                                modifier = Modifier.weight(1f),
                            )
                            if (
                                response.modifiedFiles.isNotEmpty() &&
                                filters.includeTools &&
                                ExportContextToolCategory.EDIT in filters.enabledCategories
                            ) {
                                UIKitText(
                                    l10n("{0} 个修改文件", response.modifiedFiles.size),
                                    font = UIKitFonts.caption,
                                    color = c.secondaryLabel,
                                    tabularNums = true,
                                )
                            }
                        }

                        GroupedDivider(indent = 18.dp)

                        GroupedNavigationRow(
                            title = if (filters.isDefault) l10n("包含内容") else l10n("包含内容 · 已自定义"),
                            subtitle = filterSummaryText(filters),
                            value = l10n("高级筛选"),
                            onClick = { showFiltersPage = true },
                        )

                        if (!refreshError.isNullOrBlank()) {
                            GroupedDivider(indent = 18.dp)
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                UIKitText(
                                    refreshError.orEmpty(),
                                    font = UIKitFonts.caption,
                                    color = c.red,
                                    modifier = Modifier.weight(1f),
                                )
                                UIKitText(
                                    l10n("重试"),
                                    font = UIKitFonts.caption,
                                    weight = 600,
                                    color = c.label,
                                    modifier = Modifier
                                        .pressable(Press.Dim, label = l10n("重试")) { requestNonce += 1 }
                                        .padding(horizontal = 6.dp, vertical = 2.dp),
                                )
                            }
                        }

                        if (largeTokens) {
                            GroupedDivider(indent = 18.dp)
                            Row(
                                Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.Top,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                UIKitSymbol("TriangleAlert", size = 15.dp, tint = c.orange, modifier = Modifier.padding(top = 1.dp))
                                UIKitText(
                                    l10n("预估 Token 较大，建议缩小导出轮数范围或在高级筛选中精简工具详情。"),
                                    font = UIKitFonts.caption,
                                    color = c.orange,
                                )
                            }
                        }
                    }

                    // 3. Collapsible Markdown preview
                    GroupedSection {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .pressable(Press.Dim, label = l10n("预览导出内容")) { previewExpanded = !previewExpanded }
                                .padding(horizontal = 18.dp, vertical = 13.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol(
                                if (previewExpanded) "ChevronDown" else "ChevronRight",
                                size = 14.dp,
                                tint = c.secondaryLabel,
                            )
                            UIKitText(
                                l10n("预览导出内容（{0}）", response.fileName),
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                                maxLines = 1,
                                modifier = Modifier.weight(1f),
                            )
                        }
                        if (previewExpanded) {
                            GroupedDivider(indent = 18.dp)
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = 200.dp)
                                    .verticalScroll(rememberScrollState())
                                    .padding(16.dp),
                            ) {
                                UIKitText(
                                    response.markdown,
                                    font = UIKitFonts.caption,
                                    color = c.secondaryLabel,
                                    mono = true,
                                )
                            }
                        }
                    }

                    // 4. Primary actions
                    GroupedSection(header = l10n("操作")) {
                        val artifact = response.toArtifact()
                        GroupedActionRow(
                            title = l10n("交接给新对话"),
                            symbol = "SquarePen",
                            enabled = !actionsDisabled,
                        ) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onDismiss()
                            onHandoffNewSession(artifact)
                        }
                        GroupedDivider(indent = 56.dp)
                        GroupedActionRow(
                            title = l10n("复制 Markdown"),
                            symbol = "Copy",
                            enabled = !actionsDisabled,
                        ) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCopyMarkdown(artifact)
                            onDismiss()
                        }
                        GroupedDivider(indent = 56.dp)
                        GroupedActionRow(
                            title = l10n("导出文件…"),
                            symbol = "Share2",
                            enabled = !actionsDisabled,
                        ) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onDismiss()
                            onShareFile(artifact)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ExportContextFiltersPage(
    modifier: Modifier,
    filters: ExportContextFilters,
    response: ExportSessionContextResponse,
    onChangeFilters: (ExportContextFilters) -> Unit,
) {
    val c = UIKit.colors
    InsetGroupedList(modifier = modifier, sectionSpacing = 14.dp) {
        GroupedSection(header = l10n("内容选项")) {
            GroupedToggleRow(
                title = l10n("对话基本信息"),
                subtitle = l10n("标题、源 Agent、设备与工作目录"),
                checked = filters.includeMetadata,
                onCheckedChange = { onChangeFilters(filters.copy(includeMetadata = it)) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("附件与文件引用清单"),
                checked = filters.includeUserAttachments,
                onCheckedChange = { onChangeFilters(filters.copy(includeUserAttachments = it)) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("思考过程"),
                subtitle = if (response.availableThinkingCount > 0L) {
                    l10n("可能显著增加 Token 数 · {0}", response.availableThinkingCount)
                } else {
                    l10n("可能显著增加 Token 数")
                },
                checked = filters.includeThinking,
                onCheckedChange = { onChangeFilters(filters.copy(includeThinking = it)) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("任务计划与压缩摘要"),
                checked = filters.includePlans && filters.includeCompactions,
                onCheckedChange = { onChangeFilters(filters.copy(includePlans = it, includeCompactions = it)) },
            )
            GroupedDivider(indent = 18.dp)
            GroupedToggleRow(
                title = l10n("工具与文件改动"),
                subtitle = l10n("记录修改的文件与工具运行情况"),
                checked = filters.includeTools,
                onCheckedChange = { onChangeFilters(filters.copy(includeTools = it)) },
            )
        }

        if (filters.includeTools) {
            GroupedSection(header = l10n("工具详细程度")) {
                GroupedCheckRow(
                    title = l10n("仅文件与次数"),
                    subtitle = l10n("仅列修改的文件路径与各工具运行次数，不含 Diff 或输出内容"),
                    selected = filters.toolDetail == ExportContextToolDetail.COMPACT,
                    onClick = { onChangeFilters(filters.copy(toolDetail = ExportContextToolDetail.COMPACT)) },
                )
                GroupedDivider(indent = 18.dp)
                GroupedCheckRow(
                    title = l10n("逐条标题"),
                    selected = filters.toolDetail == ExportContextToolDetail.SUMMARY,
                    onClick = { onChangeFilters(filters.copy(toolDetail = ExportContextToolDetail.SUMMARY)) },
                )
                GroupedDivider(indent = 18.dp)
                GroupedCheckRow(
                    title = l10n("含输入输出与 Diff"),
                    selected = filters.toolDetail == ExportContextToolDetail.FULL,
                    onClick = { onChangeFilters(filters.copy(toolDetail = ExportContextToolDetail.FULL)) },
                )
            }

            if (filters.toolDetail == ExportContextToolDetail.FULL) {
                GroupedSection(header = l10n("单条工具内容截断上限")) {
                    TOOL_CHAR_LIMITS.forEachIndexed { idx, limit ->
                        if (idx > 0) GroupedDivider(indent = 18.dp)
                        GroupedCheckRow(
                            title = if (limit == 0) l10n("不截断") else l10n("{0} 字", formatNumber(limit.toLong())),
                            selected = filters.maxToolChars == limit,
                            onClick = { onChangeFilters(filters.copy(maxToolChars = limit)) },
                        )
                    }
                }
            }

            GroupedSection(header = l10n("工具类型")) {
                val categoryRows = listOf(
                    Triple(ExportContextToolCategory.READ_SEARCH, l10n("读取与搜索"), response.availableToolCounts.readSearch),
                    Triple(ExportContextToolCategory.EDIT, l10n("文件改动"), response.availableToolCounts.edit),
                    Triple(ExportContextToolCategory.EXECUTE, l10n("终端命令"), response.availableToolCounts.execute),
                    Triple(ExportContextToolCategory.WEB_OTHER, l10n("网页与其他"), response.availableToolCounts.webOther),
                    Triple(ExportContextToolCategory.SUBAGENT, l10n("子代理"), response.availableToolCounts.subagent),
                )
                categoryRows.forEachIndexed { idx, (category, label, count) ->
                    if (idx > 0) GroupedDivider(indent = 18.dp)
                    val enabled = category in filters.enabledCategories
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim, label = label) {
                                val nextSet = filters.enabledCategories.toMutableSet()
                                if (enabled) nextSet.remove(category) else nextSet.add(category)
                                onChangeFilters(filters.copy(enabledCategories = nextSet))
                            }
                            .padding(horizontal = 18.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        UIKitText(label, font = UIKitFonts.body, color = c.label, modifier = Modifier.weight(1f))
                        Box(
                            Modifier
                                .clip(ContinuousCapsule)
                                .background(c.groupedFill)
                                .padding(horizontal = 8.dp, vertical = 2.dp),
                        ) {
                            UIKitText(count.toString(), font = UIKitFonts.caption, color = c.secondaryLabel, tabularNums = true)
                        }
                        if (enabled) {
                            UIKitSymbol("CircleCheck", size = 19.dp, tint = c.label)
                        } else {
                            Box(
                                Modifier
                                    .alpha(0.35f)
                                    .padding(2.dp),
                            ) {
                                UIKitSymbol("Check", size = 15.dp, tint = c.tertiaryLabel)
                            }
                        }
                    }
                }
            }
        }

        if (!filters.isDefault) {
            GroupedSection {
                GroupedActionRow(l10n("恢复默认筛选"), centered = true) {
                    onChangeFilters(ExportContextFilters.Default)
                }
            }
        }
    }
}

private fun formatStopLabel(turns: Int, total: Int, isAll: Boolean): String = when {
    total <= 0 -> l10n("全部 0 轮")
    isAll -> l10n("全部 {0} 轮", total)
    turns == 1 -> l10n("最近 1 轮")
    else -> l10n("最近 {0} 轮", turns)
}

private fun formatNumber(n: Long): String = NumberFormat.getIntegerInstance(Locale.US).format(n)

private fun filterSummaryText(filters: ExportContextFilters): String {
    if (filters.isDefault) return l10n("对话内容、修改文件记录、工具次数摘要")
    val parts = mutableListOf<String>()
    if (filters.includeTools) {
        when (filters.toolDetail) {
            ExportContextToolDetail.COMPACT -> {
                if (ExportContextToolCategory.EDIT in filters.enabledCategories) parts.add(l10n("修改文件记录"))
                parts.add(l10n("工具次数摘要"))
            }
            ExportContextToolDetail.SUMMARY -> parts.add(l10n("逐条工具标题"))
            ExportContextToolDetail.FULL -> parts.add(l10n("完整工具与 Diff"))
        }
    }
    if (filters.includeThinking) parts.add(l10n("思考过程"))
    if (filters.includePlans || filters.includeCompactions) parts.add(l10n("任务计划"))
    return if (parts.isEmpty()) l10n("仅对话内容") else parts.joinToString("、")
}
