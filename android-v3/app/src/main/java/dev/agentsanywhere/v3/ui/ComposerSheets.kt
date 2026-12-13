package dev.agentsanywhere.v3.ui

import android.content.Context
import android.graphics.BitmapFactory
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapUsageSummary
import dev.agentsanywhere.v3.core.composer.ComposerModeLevel
import dev.agentsanywhere.v3.core.composer.ComposerSelectionPartition
import dev.agentsanywhere.v3.core.generated.FsEntry
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageEntry
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.sync.UsageFreshness
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASheetNavStack
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.SheetInlineRootHeader
import dev.agentsanywhere.v3.design.SheetSubpageHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant
import kotlin.math.roundToInt

private sealed interface OptionsSubpage {
    data object Root : OptionsSubpage
    data class SingleList(val selection: AapSelection, val title: String) : OptionsSubpage
    data class PermissionList(val selection: AapSelection) : OptionsSubpage
    data class MultiList(val selection: AapSelection) : OptionsSubpage
}

/**
 * 1:1 Android counterpart to iOS `ModelAndThinkingSheet.swift`:
 * - Direct single-tap mode when only Model or only Permission is available.
 * - Unified inset-grouped root card (`Model` -> subpage, tactile `WebAlignedEffortSlider` for Thinking,
 *   `Permission` -> subpage) + collapsible `订阅用量` (backed by `AgentsClient.subscriptionUsage`)
 *   + Context Usage & Compact + `选项` extra toggles/enums (`partition.rest`).
 */
@Composable
fun ModelAndThinkingSheet(
    visible: Boolean,
    partition: ComposerSelectionPartition,
    usage: AapUsageSummary?,
    deviceId: String?,
    agentId: String?,
    agentLabel: String,
    state: AppState?,
    canCompact: Boolean,
    onUpdateSelection: (String, AapSelectionUpdate) -> Unit,
    onCompactContext: () -> Unit,
    onDismiss: () -> Unit,
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current

    var subpage by remember(visible) { mutableStateOf<OptionsSubpage>(OptionsSubpage.Root) }
    var usageClockMs by remember(visible) { mutableStateOf(System.currentTimeMillis()) }

    val usagePrefKey = remember(deviceId, agentId) {
        if (!deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) "aa.v3.pickerUsageExpanded.$deviceId:$agentId" else null
    }
    var usageExpanded by remember(visible, usagePrefKey) {
        val prefs = ctx.getSharedPreferences("aa.v3.prefs", Context.MODE_PRIVATE)
        mutableStateOf(usagePrefKey != null && prefs.getBoolean(usagePrefKey, false))
    }

    val deviceOnlineAndAccessible = remember(state?.devices, deviceId) {
        val dev = state?.devices?.firstOrNull { it.id == deviceId }
        dev != null && dev.presence == "online" && state.isDeviceAccessible(dev)
    }
    val usageEntry: SubscriptionUsageEntry = if (state != null && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
        state.subscriptionUsageEntry(deviceId, agentId)
    } else {
        SubscriptionUsageEntry()
    }
    val knownUsageSupported = if (state != null && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
        state.subscriptionUsageSupported(deviceId, agentId)
    } else {
        false
    }
    // Strictly capability-driven (`usage_supported == true` from `aa.v3.Agents/list` / `Agents/watch`,
    // 1:1 mirror of iOS `829baced9` and Web v3 `PickerUsageSection`). Never defaults to visible for
    // agents without subscription quota support (DSH, Antigravity, Pi, custom agents, etc.).
    val showsUsageSection = deviceOnlineAndAccessible &&
        !agentId.isNullOrBlank() &&
        (usageEntry.response?.supported ?: (knownUsageSupported == true))

    // Lazily populate `Agents/list` capability metadata once per device when unknown (zero `subscriptionUsage` RPC for unsupported agents).
    LaunchedEffect(visible, deviceId, agentId, deviceOnlineAndAccessible, knownUsageSupported) {
        if (visible && deviceOnlineAndAccessible && !deviceId.isNullOrBlank() && knownUsageSupported == null) {
            state?.ensureAgentUsageCapabilities(deviceId)
        }
    }

    // Detached app-level subscription usage load: closing this sheet NEVER cancels an in-flight RPC!
    LaunchedEffect(visible, deviceId, agentId, showsUsageSection, usageExpanded) {
        if (visible && showsUsageSection && usageExpanded && state != null && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
            usageClockMs = System.currentTimeMillis()
            state.loadSubscriptionUsage(deviceId, agentId, force = false)
        }
    }

    // 15s pure clock tick ONLY while visible & expanded so Live ages to Cached at 60s and relative ages update smoothly.
    LaunchedEffect(visible, showsUsageSection, usageExpanded) {
        if (!visible || !showsUsageSection || !usageExpanded) return@LaunchedEffect
        while (true) {
            delay(15_000L)
            usageClockMs = System.currentTimeMillis()
        }
    }

    val showsDirectModelList = partition.model != null &&
        partition.thought == null &&
        partition.mode == null &&
        partition.rest.isEmpty() &&
        !showsUsageSection &&
        usage?.contextUsedTokens == null

    val showsDirectPermissionList = partition.mode != null &&
        partition.model == null &&
        partition.thought == null &&
        partition.rest.isEmpty() &&
        !showsUsageSection &&
        usage?.contextUsedTokens == null

    val rootTitle = when {
        showsDirectModelList -> partition.model?.label?.ifBlank { "模型" } ?: "模型"
        showsDirectPermissionList -> "$agentLabel 可以做什么"
        partition.model != null && partition.mode != null -> "对话选项"
        partition.model != null -> "模型"
        partition.thought != null -> partition.thought?.label?.ifBlank { "思考" } ?: "思考"
        else -> "选项"
    }

    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = AA.colors
        val dark = LocalDark.current
        val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)

        BackHandler(enabled = subpage != OptionsSubpage.Root) { subpage = OptionsSubpage.Root }

        AASheetNavStack(
            currentPage = subpage,
            depth = if (subpage == OptionsSubpage.Root) 0 else 1,
            onClose = onDismiss,
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) { page ->
            val pageTitle = when (page) {
                OptionsSubpage.Root -> rootTitle
                is OptionsSubpage.SingleList -> page.title
                is OptionsSubpage.PermissionList -> "$agentLabel 可以做什么"
                is OptionsSubpage.MultiList -> page.selection.label
            }
            if (page == OptionsSubpage.Root) {
                SheetInlineRootHeader(title = pageTitle)
            } else {
                SheetSubpageHeader(title = pageTitle, onBack = { subpage = OptionsSubpage.Root })
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                when (page) {
                    OptionsSubpage.Root -> {
                        val directModel = partition.model
                        val directMode = partition.mode
                        if (showsDirectModelList && directModel != null) {
                            ModelSelectionListSections(
                                selection = directModel,
                                hairline = hairline,
                                onPick = { v ->
                                    onUpdateSelection(directModel.id, AapSelectionUpdate.Text(v))
                                    onDismiss()
                                },
                            )
                        } else if (showsDirectPermissionList && directMode != null) {
                            PermissionSelectionListCard(
                                selection = directMode,
                                hairline = hairline,
                                onPick = { v ->
                                    onUpdateSelection(directMode.id, AapSelectionUpdate.Text(v))
                                    onDismiss()
                                },
                            )
                        } else {
                            // Section 1: Model + Effort Slider + Permission
                            if (partition.model != null || partition.thought != null || partition.mode != null) {
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard),
                                ) {
                                    var rowCount = 0
                                    partition.model?.let { model ->
                                        val cleanLabel = ComposerSelectionPartition.cleanModelName(
                                            ComposerSelectionPartition.displayLabel(model),
                                        )
                                        OptionsNavRow(
                                            symbol = "Sparkles",
                                            iconTint = c.secondaryLabel,
                                            title = model.label.ifBlank { "模型" },
                                            value = cleanLabel,
                                            enabled = model.disabled != true,
                                            onClick = {
                                                subpage = OptionsSubpage.SingleList(model, model.label.ifBlank { "模型" })
                                            },
                                        )
                                        rowCount++
                                    }

                                    partition.thought?.let { thought ->
                                        if (rowCount > 0) AAHairline(indent = 50.dp, color = hairline)
                                        EffortSliderRow(
                                            thought = thought,
                                            onChange = { next ->
                                                onUpdateSelection(thought.id, AapSelectionUpdate.Text(next))
                                            },
                                        )
                                        rowCount++
                                    }

                                    partition.mode?.let { mode ->
                                        if (rowCount > 0) AAHairline(indent = 50.dp, color = hairline)
                                        val cur = ComposerSelectionPartition.currentStringValue(mode)
                                        val level = ComposerModeLevel.resolve(cur)
                                        val curLabel = ComposerSelectionPartition.displayLabel(mode)
                                        OptionsNavRow(
                                            symbol = level.symbolName,
                                            iconTint = if (level.isElevatedWarning) c.orange else c.secondaryLabel,
                                            title = mode.label.ifBlank { "权限" },
                                            value = curLabel,
                                            valueTint = if (level.isElevatedWarning) c.orange else c.secondaryLabel,
                                            enabled = mode.disabled != true && !mode.options.isNullOrEmpty(),
                                            onClick = { subpage = OptionsSubpage.PermissionList(mode) },
                                        )
                                    }
                                }
                            }

                            // Section 2: Collapsible Subscription Usage (`AgentsClient.subscriptionUsage`)
                            if (showsUsageSection) {
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard)
                                        .padding(horizontal = 16.dp, vertical = 14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Row(
                                        Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        Row(
                                            Modifier
                                                .weight(1f)
                                                .pressable(Press.Dim) {
                                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                    usageExpanded = !usageExpanded
                                                    usagePrefKey?.let { key ->
                                                        ctx.getSharedPreferences("aa.v3.prefs", Context.MODE_PRIVATE)
                                                            .edit()
                                                            .putBoolean(key, usageExpanded)
                                                            .apply()
                                                    }
                                                },
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            AASymbol(
                                                "ChevronDown",
                                                size = 15.dp,
                                                tint = c.secondaryLabel,
                                                modifier = Modifier
                                                    .width(22.dp)
                                                    .graphicsLayer { rotationZ = if (usageExpanded) 0f else -90f },
                                            )
                                            AAText("订阅用量", font = AAFonts.body, color = c.label)
                                            val plan = usageEntry.usage?.plan?.takeIf { it.isNotBlank() }
                                            if (usageExpanded && plan != null) {
                                                AAText("· $plan", font = AAFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
                                            }
                                        }
                                        if (usageExpanded) {
                                            Box(
                                                Modifier
                                                    .size(28.dp)
                                                    .pressable(Press.Dim, enabled = !usageEntry.loading, label = "刷新用量") {
                                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                        usageClockMs = System.currentTimeMillis()
                                                        if (state != null && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
                                                            state.loadSubscriptionUsage(deviceId, agentId, force = true)
                                                        }
                                                    },
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                if (usageEntry.loading) {
                                                    AASpinner(14.dp)
                                                } else {
                                                    AASymbol("RefreshCw", size = 15.dp, tint = c.secondaryLabel)
                                                }
                                            }
                                        }
                                    }

                                    if (usageExpanded) {
                                        SubscriptionUsageBody(
                                            entry = usageEntry,
                                            clockNowMs = usageClockMs,
                                            onRefresh = {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                usageClockMs = System.currentTimeMillis()
                                                if (state != null && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
                                                    state.loadSubscriptionUsage(deviceId, agentId, force = true)
                                                }
                                            },
                                        )
                                    }
                                }
                            }

                            // Section 3: Context usage + Compact button (when reported by AAP)
                            val used = usage?.contextUsedTokens
                            val limit = usage?.contextLimitTokens
                            if (used != null && limit != null && limit > 0L) {
                                val frac = (used.toDouble() / limit.toDouble()).toFloat().coerceIn(0f, 1f)
                                val pct = (frac * 100f).roundToInt()
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard)
                                        .padding(horizontal = 16.dp, vertical = 14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        AAText("上下文用量", font = AAFonts.body, color = c.label)
                                        AAText(
                                            "${used / 1000}k / ${limit / 1000}k ($pct%)",
                                            font = AAFonts.subheadline,
                                            color = if (pct >= 85) c.red else c.secondaryLabel,
                                            mono = true,
                                        )
                                    }
                                    Box(
                                        Modifier
                                            .fillMaxWidth()
                                            .height(5.dp)
                                            .clip(RoundedCornerShape(50))
                                            .background(c.groupedFill),
                                    ) {
                                        Box(
                                            Modifier
                                                .fillMaxWidth(frac.coerceAtLeast(0.02f))
                                                .height(5.dp)
                                                .clip(RoundedCornerShape(50))
                                                .background(if (pct >= 85) c.red else c.label.copy(alpha = 0.72f)),
                                        )
                                    }
                                    if (canCompact) {
                                        GlassButton(
                                            title = "压缩上下文",
                                            symbol = "Shrink",
                                            height = 42.dp,
                                            modifier = Modifier.fillMaxWidth(),
                                            onClick = onCompactContext,
                                        )
                                    }
                                }
                            }

                            // Section 4: Extra Options (`partition.rest`)
                            if (partition.rest.isNotEmpty()) {
                                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    AAText(
                                        "选项",
                                        font = AAFonts.footnote,
                                        color = c.secondaryLabel,
                                        modifier = Modifier.padding(horizontal = 12.dp),
                                    )
                                    Column(
                                        Modifier
                                            .fillMaxWidth()
                                            .clip(continuousRect(20.dp))
                                            .background(c.sheetCard),
                                    ) {
                                        partition.rest.forEachIndexed { idx, sel ->
                                            if (idx > 0) {
                                                AAHairline(indent = 16.dp, color = hairline)
                                            }
                                            ExtraOptionRow(
                                                sel = sel,
                                                onUpdate = { upd -> onUpdateSelection(sel.id, upd) },
                                                onOpenSingle = { subpage = OptionsSubpage.SingleList(sel, sel.label) },
                                                onOpenMulti = { subpage = OptionsSubpage.MultiList(sel) },
                                            )
                                        }
                                    }
                                }
                            }

                            if (partition.model == null && partition.thought == null && partition.mode == null &&
                                partition.rest.isEmpty() && !showsUsageSection && used == null
                            ) {
                                Box(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(20.dp))
                                        .background(c.sheetCard)
                                        .padding(16.dp),
                                ) {
                                    AAText("当前 Agent 暂无可调整的选项", font = AAFonts.subheadline, color = c.secondaryLabel)
                                }
                            }
                        }
                    }

                    is OptionsSubpage.SingleList -> {
                        val liveSel = partition.all.firstOrNull { it.id == page.selection.id } ?: page.selection
                        ModelSelectionListSections(
                            selection = liveSel,
                            hairline = hairline,
                            onPick = { v ->
                                onUpdateSelection(liveSel.id, AapSelectionUpdate.Text(v))
                                subpage = OptionsSubpage.Root
                            },
                        )
                    }

                    is OptionsSubpage.PermissionList -> {
                        val liveSel = partition.mode ?: page.selection
                        PermissionSelectionListCard(
                            selection = liveSel,
                            hairline = hairline,
                            onPick = { v ->
                                onUpdateSelection(liveSel.id, AapSelectionUpdate.Text(v))
                                subpage = OptionsSubpage.Root
                            },
                        )
                    }

                    is OptionsSubpage.MultiList -> {
                        val liveSel = partition.all.firstOrNull { it.id == page.selection.id } ?: page.selection
                        MultiSelectionListCard(
                            selection = liveSel,
                            hairline = hairline,
                            onToggle = { nextValues ->
                                onUpdateSelection(liveSel.id, AapSelectionUpdate.Multi(nextValues))
                            },
                        )
                    }
                }
                Spacer(Modifier.height(16.dp))
            }
        }
    }
}

@Composable
private fun OptionsNavRow(
    symbol: String,
    iconTint: Color,
    title: String,
    value: String,
    valueTint: Color = AA.colors.secondaryLabel,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .alpha(if (enabled) 1f else 0.45f)
            .pressable(Press.Dim, enabled = enabled, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
            AASymbol(symbol, size = 18.dp, tint = iconTint)
        }
        AAText(title, font = AAFonts.body, color = c.label, maxLines = 1, modifier = Modifier.weight(1f))
        AAText(value, font = AAFonts.subheadline, color = valueTint, maxLines = 1)
        AASymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
    }
}

@Composable
private fun ModelSelectionListSections(
    selection: AapSelection,
    hairline: Color,
    onPick: (String) -> Unit,
) {
    val c = AA.colors
    val haptics = LocalHapticFeedback.current
    val groups = remember(selection.options) { ComposerSelectionPartition.groupedOptions(selection) }
    val current = ComposerSelectionPartition.currentStringValue(selection)
    val showGroupHeaders = groups.size > 1

    groups.forEach { (groupName, opts) ->
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (showGroupHeaders && !groupName.isNullOrBlank()) {
                AAText(
                    groupName,
                    font = AAFonts.footnote,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 12.dp),
                )
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(20.dp))
                    .background(c.sheetCard),
            ) {
                opts.forEachIndexed { idx, opt ->
                    if (idx > 0) AAHairline(indent = 16.dp, color = hairline)
                    val selected = opt.value == current
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim, enabled = selection.disabled != true) {
                                if (!selected) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onPick(opt.value)
                                }
                            }
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            AAText(
                                ComposerSelectionPartition.cleanModelName(opt.label),
                                font = AAFonts.body,
                                weight = if (selected) 600 else 400,
                                color = c.label,
                                maxLines = 2,
                            )
                            opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                                AAText(desc, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 2)
                            }
                        }
                        if (selected) {
                            AASymbol("Check", size = 16.dp, tint = c.label)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun PermissionSelectionListCard(
    selection: AapSelection,
    hairline: Color,
    onPick: (String) -> Unit,
) {
    val c = AA.colors
    val haptics = LocalHapticFeedback.current
    val current = ComposerSelectionPartition.currentStringValue(selection)
    val options = selection.options.orEmpty()

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(20.dp))
                .background(c.sheetCard),
        ) {
            options.forEachIndexed { idx, opt ->
                if (idx > 0) AAHairline(indent = 50.dp, color = hairline)
                val selected = opt.value == current
                val level = ComposerModeLevel.resolve(opt.value)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim, enabled = selection.disabled != true) {
                            if (!selected) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onPick(opt.value)
                            }
                        }
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                        AASymbol(
                            level.symbolName,
                            size = 18.dp,
                            tint = if (level.isElevatedWarning) c.orange else c.secondaryLabel,
                        )
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        AAText(
                            opt.label,
                            font = AAFonts.body,
                            weight = if (selected) 600 else 400,
                            color = c.label,
                            maxLines = 2,
                        )
                        opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                            AAText(desc, font = AAFonts.caption, color = c.secondaryLabel)
                        }
                    }
                    if (selected) {
                        AASymbol("Check", size = 16.dp, tint = c.label)
                    }
                }
            }
        }
        if (selection.disabled == true && !selection.disabledReason.isNullOrBlank()) {
            AAText(
                selection.disabledReason.orEmpty(),
                font = AAFonts.footnote,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 12.dp),
            )
        }
    }
}

@Composable
private fun MultiSelectionListCard(
    selection: AapSelection,
    hairline: Color,
    onToggle: (List<String>) -> Unit,
) {
    val c = AA.colors
    val haptics = LocalHapticFeedback.current
    val options = selection.options.orEmpty()
    val selected = (selection.values ?: listOfNotNull(selection.stringValue)).toSet()

    Column(
        Modifier
            .fillMaxWidth()
            .clip(continuousRect(20.dp))
            .background(c.sheetCard),
    ) {
        options.forEachIndexed { idx, opt ->
            if (idx > 0) Box(Modifier.fillMaxWidth().padding(start = 16.dp).height(0.5.dp).background(hairline))
            val checked = opt.value in selected
            Row(
                Modifier
                    .fillMaxWidth()
                    .pressable(Press.Dim, enabled = selection.disabled != true) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        val next = if (checked) selected - opt.value else selected + opt.value
                        onToggle(next.sorted())
                    }
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    AAText(opt.label, font = AAFonts.body, weight = if (checked) 600 else 400, color = c.label, maxLines = 2)
                    opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                        AAText(desc, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 2)
                    }
                }
                if (checked) AASymbol("Check", size = 16.dp, tint = c.label)
            }
        }
    }
}

@Composable
private fun ExtraOptionRow(
    sel: AapSelection,
    onUpdate: (AapSelectionUpdate) -> Unit,
    onOpenSingle: () -> Unit,
    onOpenMulti: () -> Unit,
) {
    val c = AA.colors
    val switchPair = remember(sel) { ComposerSelectionPartition.switchPair(sel) }
    when {
        sel.kind == "toggle" -> {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                AAText(sel.label, font = AAFonts.body, color = c.label, modifier = Modifier.weight(1f))
                AASwitch(
                    checked = sel.boolValue == true,
                    enabled = sel.disabled != true,
                    onChange = { onUpdate(AapSelectionUpdate.Toggle(it)) },
                )
            }
        }
        switchPair != null -> {
            val isOn = ComposerSelectionPartition.currentStringValue(sel) == switchPair.first
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                AAText(sel.label, font = AAFonts.body, color = c.label, modifier = Modifier.weight(1f))
                AASwitch(
                    checked = isOn,
                    enabled = sel.disabled != true,
                    onChange = { onUpdate(AapSelectionUpdate.Text(if (it) switchPair.first else switchPair.second)) },
                )
            }
        }
        sel.kind == "multi" -> {
            val options = sel.options.orEmpty()
            val selected = (sel.values ?: listOfNotNull(sel.stringValue)).toSet()
            val summary = when (selected.size) {
                0 -> "—"
                1 -> options.firstOrNull { it.value == selected.first() }?.label ?: selected.first()
                else -> "${selected.size}"
            }
            OptionsNavRow(
                symbol = "SlidersHorizontal",
                iconTint = c.secondaryLabel,
                title = sel.label,
                value = summary,
                enabled = sel.disabled != true && options.isNotEmpty(),
                onClick = onOpenMulti,
            )
        }
        else -> {
            val options = sel.options.orEmpty()
            val summary = ComposerSelectionPartition.cleanModelName(ComposerSelectionPartition.displayLabel(sel))
            OptionsNavRow(
                symbol = "SlidersHorizontal",
                iconTint = c.secondaryLabel,
                title = sel.label,
                value = summary,
                enabled = sel.disabled != true && options.isNotEmpty(),
                onClick = onOpenSingle,
            )
        }
    }
}

/** Tactile concentric pill effort slider 1:1 with iOS `WebAlignedEffortSlider` (`ModelAndThinkingSheet.swift:812`). */
@Composable
private fun EffortSliderRow(
    thought: AapSelection,
    onChange: (String) -> Unit,
) {
    val c = AA.colors
    val options = thought.options.orEmpty()
    val current = ComposerSelectionPartition.currentStringValue(thought)
    val activeLabel = ComposerSelectionPartition.displayLabel(thought)

    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                AASymbol("Zap", size = 18.dp, tint = c.secondaryLabel)
            }
            AAText(thought.label.ifBlank { "思考" }, font = AAFonts.body, color = c.label, modifier = Modifier.weight(1f))
            AAText(activeLabel, font = AAFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
        }

        if (options.isNotEmpty()) {
            WebAlignedEffortSlider(
                options = options,
                currentValue = current,
                disabled = thought.disabled == true,
                onChange = onChange,
            )
        }
    }
}

@Composable
private fun WebAlignedEffortSlider(
    options: List<AapSelectionOption>,
    currentValue: String,
    disabled: Boolean,
    onChange: (String) -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current

    val trackHeight = 26.dp
    val thumbHeight = 22.dp
    val thumbWidth = 30.dp
    val inset = (trackHeight - thumbHeight) / 2
    val edge = thumbWidth / 2 + inset

    val lastIndex = (options.size - 1).coerceAtLeast(0)
    val committedIndex = options.indexOfFirst { it.value == currentValue }.coerceAtLeast(0)
    var dragIndex by remember(options, currentValue) { mutableStateOf<Int?>(null) }
    val activeIndex = (dragIndex ?: committedIndex).coerceIn(0, lastIndex)

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        BoxWithConstraints(
            Modifier
                .fillMaxWidth()
                .height(trackHeight)
                .alpha(if (disabled) 0.45f else 1f),
        ) {
            val totalWidthPx = with(density) { maxWidth.toPx() }.coerceAtLeast(1f)
            val edgePx = with(density) { edge.toPx() }
            val usablePx = (totalWidthPx - edgePx * 2f).coerceAtLeast(1f)
            val ratio = if (lastIndex == 0) 0f else activeIndex.toFloat() / lastIndex.toFloat()
            val fillWidthDp = with(density) { (edgePx * 2f + ratio * usablePx).toDp() }
            val thumbLeftPx = (edgePx + ratio * usablePx - with(density) { (thumbWidth / 2).toPx() }).roundToInt()

            fun nearestIndex(xPx: Float): Int {
                val norm = ((xPx - edgePx) / usablePx).coerceIn(0f, 1f)
                return (norm * lastIndex).roundToInt().coerceIn(0, lastIndex)
            }

            Box(
                Modifier
                    .fillMaxWidth()
                    .height(trackHeight)
                    .pointerInput(options, disabled, currentValue) {
                        if (disabled || lastIndex == 0) return@pointerInput
                        detectTapGestures { pos ->
                            val idx = nearestIndex(pos.x)
                            val target = options[idx]
                            if (target.value != currentValue) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onChange(target.value)
                            }
                        }
                    }
                    .pointerInput(options, disabled, currentValue) {
                        if (disabled || lastIndex == 0) return@pointerInput
                        detectHorizontalDragGestures(
                            onDragEnd = {
                                val finalIdx = dragIndex ?: committedIndex
                                dragIndex = null
                                val target = options[finalIdx]
                                if (target.value != currentValue) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onChange(target.value)
                                }
                            },
                            onDragCancel = { dragIndex = null },
                        ) { change, _ ->
                            change.consume()
                            val next = nearestIndex(change.position.x)
                            if (next != activeIndex) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                            dragIndex = next
                        }
                    },
            ) {
                // Full track
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(trackHeight)
                        .clip(RoundedCornerShape(50))
                        .background(c.groupedFill),
                )
                // Active filled track
                Box(
                    Modifier
                        .width(fillWidthDp)
                        .height(trackHeight)
                        .clip(RoundedCornerShape(50))
                        .background(c.label),
                )
                // Stepped stop dots
                for (idx in options.indices) {
                    val stopRatio = if (lastIndex == 0) 0f else idx.toFloat() / lastIndex.toFloat()
                    val stopLeftPx = (edgePx + stopRatio * usablePx - with(density) { 2.dp.toPx() }).roundToInt()
                    Box(
                        Modifier
                            .align(Alignment.CenterStart)
                            .offset { IntOffset(stopLeftPx, 0) }
                            .size(4.dp)
                            .clip(CircleShape)
                            .background(
                                if (idx <= activeIndex) c.background.copy(alpha = 0.45f)
                                else c.label.copy(alpha = 0.25f),
                            ),
                    )
                }
                // Concentric capsule thumb (1:1 iOS `round12_01`: solid dark `#1F1F21` inside white track in dark mode)
                Box(
                    Modifier
                        .align(Alignment.CenterStart)
                        .offset { IntOffset(thumbLeftPx, 0) }
                        .shadow(2.dp, RoundedCornerShape(50))
                        .size(width = thumbWidth, height = thumbHeight)
                        .clip(RoundedCornerShape(50))
                        .background(if (dark) Color(0xFF1F1F21) else Color.White),
                )
            }
        }

        if (options.size >= 2) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                AAText(options.first().label, font = AAFonts.caption2, color = c.secondaryLabel)
                AAText(options.last().label, font = AAFonts.caption2, color = c.secondaryLabel)
            }
        }
    }
}

@Composable
private fun SubscriptionUsageBody(
    entry: SubscriptionUsageEntry,
    clockNowMs: Long,
    onRefresh: () -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val resp = entry.response
    val u = resp?.usage

    when {
        u == null && entry.error != null -> {
            AAText("无法获取用量：${entry.error}", font = AAFonts.footnote, color = c.secondaryLabel)
        }
        u == null -> {
            Row(
                Modifier.padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                AASpinner(15.dp)
                AAText("正在获取订阅用量…", font = AAFonts.footnote, color = c.secondaryLabel)
            }
        }
        u.status == "signed_out" -> AAText("未登录订阅账号。", font = AAFonts.footnote, color = c.secondaryLabel)
        u.status == "expired" -> AAText("登录已过期。", font = AAFonts.footnote, color = c.secondaryLabel)
        u.status == "refresh_pending" -> AAText("凭据已过期，下次使用后自动刷新。", font = AAFonts.footnote, color = c.secondaryLabel)
        u.status == "error" -> AAText("无法获取用量：${u.error.orEmpty()}", font = AAFonts.footnote, color = c.secondaryLabel)
        else -> {
            val queriedAtMs = u.queriedAt.toLong()
            val refNow = maxOf(clockNowMs, queriedAtMs, entry.fetchedAt, entry.liveAt)
            val freshness = entry.freshness(refNow)
            val isCached = freshness != UsageFreshness.LIVE
            val ageLabel = SubscriptionUsageStore.formatUsageAgeZh(queriedAtMs, refNow)

            // Semantic Cached (amber dashed) vs Live (emerald solid) palette matching Web v3 PR #1060 screenshots
            val amberAccent = if (dark) Color(0xFFF5A623) else Color(0xFFB45309)
            val amberBorder = if (dark) Color(0xFFF5A623).copy(alpha = 0.45f) else Color(0xFFD97706).copy(alpha = 0.48f)
            val amberFill = if (dark) Color(0xFFF5A623).copy(alpha = 0.07f) else Color(0xFFF59E0B).copy(alpha = 0.08f)
            val amberBadgeFill = if (dark) Color(0xFFF5A623).copy(alpha = 0.16f) else Color(0xFFF59E0B).copy(alpha = 0.16f)
            val amberBar = if (dark) Color(0xFFD99426) else Color(0xFFD97706)

            val greenAccent = if (dark) Color(0xFF34D399) else Color(0xFF15803D)
            val greenBorder = if (dark) Color(0xFF34D399).copy(alpha = 0.30f) else Color(0xFF16A34A).copy(alpha = 0.30f)
            val greenFill = if (dark) Color(0xFF22C55E).copy(alpha = 0.06f) else Color(0xFF16A34A).copy(alpha = 0.06f)
            val greenBadgeFill = if (dark) Color(0xFF22C55E).copy(alpha = 0.16f) else Color(0xFF16A34A).copy(alpha = 0.15f)

            val cornerDp = 14.dp
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(cornerDp))
                        .background(if (isCached) amberFill else greenFill)
                        .drawBehind {
                            val strokePx = 1.dp.toPx()
                            val r = cornerDp.toPx()
                            drawRoundRect(
                                color = if (isCached) amberBorder else greenBorder,
                                cornerRadius = CornerRadius(r, r),
                                style = Stroke(
                                    width = strokePx,
                                    pathEffect = if (isCached) {
                                        PathEffect.dashPathEffect(floatArrayOf(4.dp.toPx(), 3.dp.toPx()), 0f)
                                    } else {
                                        null
                                    },
                                ),
                            )
                        }
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    // Status header: [icon + 缓存数据 / ● 最新数据]  <--->  [正在获取最新用量 · N分钟前 | N分钟前 | 刚刚更新]
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            Modifier
                                .clip(RoundedCornerShape(50))
                                .background(if (isCached) amberBadgeFill else greenBadgeFill)
                                .padding(horizontal = 7.dp, vertical = 3.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            if (isCached) {
                                if (entry.loading) {
                                    AASpinner(11.dp, color = amberAccent)
                                } else {
                                    AASymbol("Clock", size = 11.dp, tint = amberAccent)
                                }
                            } else {
                                Box(Modifier.size(6.dp).clip(CircleShape).background(greenAccent))
                            }
                            AAText(
                                if (isCached) "缓存数据" else "最新数据",
                                font = AAFonts.caption2,
                                weight = 600,
                                color = if (isCached) amberAccent else greenAccent,
                                maxLines = 1,
                            )
                        }
                        Spacer(Modifier.weight(1f))
                        AAText(
                            when {
                                isCached && entry.loading -> "正在获取最新用量 · $ageLabel"
                                isCached -> ageLabel
                                else -> "刚刚更新"
                            },
                            font = AAFonts.caption2,
                            color = (if (isCached) amberAccent else greenAccent).copy(alpha = 0.90f),
                            maxLines = 1,
                        )
                    }

                    if (u.windows.isEmpty()) {
                        AAText("当前套餐无用量限制。", font = AAFonts.footnote, color = c.secondaryLabel)
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            for (win in u.windows) {
                                val clamped = (win.usedPercent / 100.0).toFloat().coerceIn(0f, 1f)
                                val pct = win.usedPercent.roundToInt()
                                val resetLabel = formatUsageResetLabel(win.resetsAt)
                                val barColor = when {
                                    pct >= 90 -> if (isCached) c.red.copy(alpha = 0.78f) else c.red
                                    isCached -> amberBar
                                    else -> c.label.copy(alpha = 0.84f)
                                }
                                Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                        AAText(
                                            usageWindowDisplayName(win.name),
                                            font = AAFonts.subheadline,
                                            color = if (isCached) c.label.copy(alpha = 0.88f) else c.label,
                                            modifier = Modifier.weight(1f),
                                        )
                                        AAText(
                                            if (resetLabel != null) "已用 $pct% · $resetLabel" else "已用 $pct%",
                                            font = AAFonts.caption,
                                            color = if (pct >= 90) c.red else c.secondaryLabel,
                                            mono = true,
                                        )
                                    }
                                    Box(
                                        Modifier
                                            .fillMaxWidth()
                                            .height(5.dp)
                                            .clip(RoundedCornerShape(50))
                                            .background(c.groupedFill),
                                    ) {
                                        Box(
                                            Modifier
                                                .fillMaxWidth(clamped.coerceAtLeast(0.02f))
                                                .height(5.dp)
                                                .clip(RoundedCornerShape(50))
                                                .background(barColor),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                if (entry.error != null) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        AAText(
                            "刷新失败：${entry.error}",
                            font = AAFonts.caption2,
                            color = c.secondaryLabel,
                            maxLines = 1,
                            modifier = Modifier.weight(1f),
                        )
                        AAText(
                            "重试",
                            font = AAFonts.caption2,
                            weight = 600,
                            color = amberAccent,
                            modifier = Modifier
                                .padding(start = 8.dp)
                                .pressable(Press.Dim, onClick = onRefresh),
                        )
                    }
                }
            }
        }
    }
}

private fun usageWindowDisplayName(raw: String): String = when (raw) {
    "five_hour" -> "5 小时"
    "seven_day" -> "每周"
    "seven_day_opus" -> "每周 · Opus"
    "seven_day_sonnet" -> "每周 · Sonnet"
    "seven_day_fable" -> "每周 · Fable"
    "30_day" -> "30 天"
    "gemini-5h" -> "Gemini · 5 小时"
    "gemini-weekly" -> "Gemini · 每周"
    "3p-5h" -> "Claude / GPT · 5 小时"
    "3p-weekly" -> "Claude / GPT · 每周"
    else -> raw
}

private fun formatUsageResetLabel(iso: String?): String? {
    if (iso.isNullOrBlank()) return null
    val target = runCatching { Instant.parse(iso) }.getOrNull() ?: return null
    val secs = Duration.between(Instant.now(), target).seconds
    if (secs <= 60L) return null
    val mins = ((secs + 30L) / 60L).toInt()
    return when {
        mins >= 48 * 60 -> "${mins / 1440} 天后重置"
        mins >= 60 -> "${mins / 60} 小时后重置"
        else -> "$mins 分钟后重置"
    }
}

// ── Native Workspace File Picker Sheet (1:1 `DeviceFilePickerSheet.swift`) ──

@Composable
fun DeviceFilePickerSheet(
    visible: Boolean,
    deviceId: String,
    initialPath: String,
    state: AppState,
    onPickFile: (path: String, filename: String, sizeBytes: Long) -> Unit,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = true, initialLarge = false) {
        val c = AA.colors
        val dark = LocalDark.current
        val haptics = LocalHapticFeedback.current
        val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)

        var currentPath by remember(visible, deviceId, initialPath) {
            mutableStateOf(initialPath.trim().ifEmpty { "~" })
        }
        var parentPath by remember(visible, deviceId) { mutableStateOf<String?>(null) }
        var entries by remember(visible, deviceId) { mutableStateOf<List<FsEntry>>(emptyList()) }
        var searchText by remember(visible, deviceId) { mutableStateOf("") }
        var searchResults by remember(visible, deviceId) { mutableStateOf<List<FsEntry>>(emptyList()) }
        var isLoading by remember(visible, deviceId) { mutableStateOf(false) }
        var isSearching by remember(visible, deviceId) { mutableStateOf(false) }
        var errorMessage by remember(visible, deviceId) { mutableStateOf<String?>(null) }

        LaunchedEffect(visible, deviceId, currentPath) {
            if (!visible || deviceId.isBlank()) return@LaunchedEffect
            isLoading = true
            errorMessage = null
            try {
                val res = state.listDeviceDirectory(deviceId, currentPath)
                currentPath = res.path
                parentPath = res.parent
                entries = res.entries
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                errorMessage = err.message ?: "无法读取目录"
            } finally {
                isLoading = false
            }
        }

        LaunchedEffect(visible, deviceId, currentPath, searchText) {
            val q = searchText.trim()
            if (!visible || q.isEmpty()) {
                searchResults = emptyList()
                isSearching = false
                return@LaunchedEffect
            }
            delay(200L)
            isSearching = true
            searchResults = state.searchDeviceFileEntries(deviceId, currentPath, q, maxResults = 50L)
                .filterNot { it.isDir }
            isSearching = false
        }

        val isSearchActive = searchText.trim().isNotEmpty()
        val displayedEntries = remember(isSearchActive, searchResults, entries) {
            (if (isSearchActive) searchResults else entries).sortedWith(
                compareByDescending<FsEntry> { it.isDir }.thenBy { it.name.lowercase() },
            )
        }

        SheetHeader(title = "引用设备文件") { onDismiss() }

        // Path breadcrumb + inline search bar
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                AASymbol("Folder", size = 14.dp, tint = c.secondaryLabel)
                AAText(currentPath, font = AAFonts.caption, color = c.secondaryLabel, mono = true, maxLines = 1)
            }
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(40.dp)
                    .clip(RoundedCornerShape(50))
                    .background(c.sheetCard)
                    .padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AASymbol("Search", size = 15.dp, tint = c.secondaryLabel)
                Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                    if (searchText.isEmpty()) {
                        AAText("在当前目录内筛选文件名", font = AAFonts.subheadline, color = c.tertiaryLabel, maxLines = 1)
                    }
                    BasicTextField(
                        value = searchText,
                        onValueChange = { searchText = it },
                        singleLine = true,
                        textStyle = AAFonts.subheadline.style(color = c.label),
                        cursorBrush = SolidColor(c.label),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                if (searchText.isNotEmpty()) {
                    Box(
                        Modifier.size(24.dp).pressable(Press.Dim) { searchText = "" },
                        contentAlignment = Alignment.Center,
                    ) {
                        AASymbol("X", size = 13.dp, tint = c.secondaryLabel)
                    }
                }
            }
        }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when {
                isLoading && displayedEntries.isEmpty() -> Row(
                    Modifier.fillMaxWidth().padding(vertical = 32.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    AASpinner(16.dp)
                    AAText("正在读取设备文件…", font = AAFonts.footnote, color = c.secondaryLabel)
                }
                errorMessage != null && displayedEntries.isEmpty() -> Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(20.dp))
                        .background(c.sheetCard)
                        .padding(16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    AAText("无法读取目录", font = AAFonts.body, weight = 600, color = c.label)
                    AAText(errorMessage.orEmpty(), font = AAFonts.footnote, color = c.secondaryLabel, align = TextAlign.Center)
                }
                else -> {
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(20.dp))
                            .background(c.sheetCard),
                    ) {
                        var rowIdx = 0
                        val parent = parentPath
                        if (!isSearchActive && !parent.isNullOrBlank() && parent != currentPath) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .pressable(Press.Dim) {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        currentPath = parent
                                    }
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                AASymbol("ArrowLeft", size = 15.dp, tint = c.secondaryLabel)
                                AAText("返回上一级", font = AAFonts.subheadline, color = c.label)
                            }
                            rowIdx++
                        }

                        if (displayedEntries.isEmpty()) {
                            if (rowIdx > 0) AAHairline(indent = 16.dp, color = hairline)
                            AAText(
                                when {
                                    isSearching -> "正在搜索…"
                                    isSearchActive -> "未找到匹配的文件"
                                    else -> "此目录下没有文件"
                                },
                                font = AAFonts.footnote,
                                color = c.secondaryLabel,
                                modifier = Modifier.padding(16.dp),
                            )
                        } else {
                            displayedEntries.forEach { entry ->
                                if (rowIdx > 0) {
                                    AAHairline(indent = 48.dp, color = hairline)
                                }
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .pressable(Press.Dim) {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            if (entry.isDir) {
                                                searchText = ""
                                                currentPath = entry.path
                                            } else {
                                                onPickFile(entry.path, entry.name, entry.sizeBytes)
                                                onDismiss()
                                            }
                                        }
                                        .padding(horizontal = 16.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(11.dp),
                                ) {
                                    Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
                                        AASymbol(
                                            if (entry.isDir) "Folder" else fileSymbolForName(entry.name),
                                            size = 17.dp,
                                            tint = c.secondaryLabel,
                                        )
                                    }
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        AAText(entry.name, font = AAFonts.subheadline, color = c.label, maxLines = 1)
                                        if (isSearchActive) {
                                            AAText(entry.path, font = AAFonts.caption2, color = c.secondaryLabel, mono = true, maxLines = 1)
                                        }
                                    }
                                    if (entry.isDir) {
                                        AASymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                                    } else if (entry.sizeBytes > 0L) {
                                        AAText(formatFileSize(entry.sizeBytes), font = AAFonts.caption2, color = c.secondaryLabel, mono = true)
                                    }
                                }
                                rowIdx++
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

// ── Draft Attachment Preview Sheet (1:1 `DraftAttachmentPreviewSheet.swift`) ──

@Composable
fun DraftAttachmentPreviewSheet(
    attachment: LocalDraftAttachment?,
    onRemove: () -> Unit,
    onDismiss: () -> Unit,
) {
    val att = attachment
    AASheet(visible = att != null, onDismiss = onDismiss, allowsLarge = true) {
        if (att == null) return@AASheet
        val c = AA.colors
        val dark = LocalDark.current
        val haptics = LocalHapticFeedback.current
        val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)
        val isWorkspaceRef = !att.workspacePath.isNullOrBlank()
        val isImage = att.mimeType?.startsWith("image/") == true
        val viaCloudDrive = att.sizeBytes > 10L * 1024L * 1024L

        val imageBitmap = remember(att.id) {
            if (isImage && att.bytes != null) {
                runCatching { BitmapFactory.decodeByteArray(att.bytes, 0, att.bytes.size)?.asImageBitmap() }.getOrNull()
            } else null
        }
        val textPreview = remember(att.id) {
            if (!isImage && att.bytes != null && att.bytes.size <= 256 * 1024) {
                val isTextMime = att.mimeType?.startsWith("text/") == true ||
                    att.filename.substringAfterLast('.', "").lowercase() in setOf(
                        "txt", "md", "json", "yaml", "yml", "kt", "swift", "ts", "tsx", "js", "py", "go", "rs", "sh", "xml", "html", "css",
                    )
                if (isTextMime) {
                    runCatching { att.bytes.toString(Charsets.UTF_8).take(2000) }.getOrNull()
                } else null
            } else null
        }

        SheetHeader(title = att.filename) { onDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Preview Card
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(20.dp))
                    .background(c.sheetCard)
                    .padding(12.dp),
                contentAlignment = Alignment.Center,
            ) {
                when {
                    imageBitmap != null -> Image(
                        bitmap = imageBitmap,
                        contentDescription = att.filename,
                        contentScale = ContentScale.Fit,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 320.dp)
                            .clip(continuousRect(12.dp)),
                    )
                    textPreview != null -> Box(
                        Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState())
                            .padding(4.dp),
                    ) {
                        AAText(textPreview, font = AAFonts.caption, color = c.label, mono = true)
                    }
                    else -> Column(
                        Modifier.fillMaxWidth().padding(vertical = 18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AASymbol(
                            if (isWorkspaceRef) "Folder" else fileSymbolForName(att.filename),
                            size = 32.dp,
                            tint = c.secondaryLabel,
                        )
                        AAText(att.filename, font = AAFonts.headline, color = c.label, align = TextAlign.Center)
                        att.workspacePath?.let { path ->
                            AAText(path, font = AAFonts.caption, color = c.secondaryLabel, mono = true, align = TextAlign.Center)
                        }
                    }
                }
            }

            // Metadata Card (`附件信息`)
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                AAText("附件信息", font = AAFonts.footnote, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 12.dp))
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(20.dp))
                        .background(c.sheetCard),
                ) {
                    AttachmentInfoRow("来源", if (isWorkspaceRef) "设备工作区引用" else "本地上传")
                    Box(Modifier.fillMaxWidth().padding(start = 16.dp).height(0.5.dp).background(hairline))
                    AttachmentInfoRow("大小", if (att.sizeBytes > 0L) formatFileSize(att.sizeBytes) else "—")
                    if (!isWorkspaceRef) {
                        Box(Modifier.fillMaxWidth().padding(start = 16.dp).height(0.5.dp).background(hairline))
                        AttachmentInfoRow(
                            "传输方式",
                            if (viaCloudDrive) "大于 10 MiB，经云盘中转" else "10 MiB 以内，经设备隧道直传",
                        )
                    }
                    att.workspacePath?.let { path ->
                        Box(Modifier.fillMaxWidth().padding(start = 16.dp).height(0.5.dp).background(hairline))
                        AttachmentInfoRow("路径", path, mono = true)
                    }
                }
            }

            // Destructive remove card
            Row(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(20.dp))
                    .background(c.sheetCard)
                    .pressable(Press.Dim) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onRemove()
                        onDismiss()
                    }
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                AASymbol("Trash2", size = 18.dp, tint = c.red)
                AAText("移除此附件", font = AAFonts.body, color = c.red)
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun AttachmentInfoRow(label: String, value: String, mono: Boolean = false) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        AAText(label, font = AAFonts.body, color = c.label)
        Spacer(Modifier.weight(1f))
        AAText(value, font = AAFonts.subheadline, color = c.secondaryLabel, mono = mono, align = TextAlign.End)
    }
}

internal fun fileSymbolForName(name: String): String = when (name.substringAfterLast('.', "").lowercase()) {
    "png", "jpg", "jpeg", "gif", "webp", "heic", "svg" -> "Image"
    "kt", "swift", "ts", "tsx", "js", "jsx", "py", "go", "rs", "c", "cpp", "h", "java", "json", "yaml", "yml", "toml", "sh" -> "FileCode"
    "md", "txt", "pdf", "doc", "docx" -> "FileText"
    else -> "File"
}

internal fun formatFileSize(bytes: Long): String = when {
    bytes < 1024L -> "$bytes B"
    bytes < 1024L * 1024L -> String.format("%.1f KB", bytes / 1024.0)
    bytes < 1024L * 1024L * 1024L -> String.format("%.1f MB", bytes / (1024.0 * 1024.0))
    else -> String.format("%.2f GB", bytes / (1024.0 * 1024.0 * 1024.0))
}
