package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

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
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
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
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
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
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.SheetNavigationStack
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.GlassSwitch
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.SheetInlineRootHeader
import dev.anywherelabs.uikit.SheetSubpageHeader
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.iosDropShadow
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.style
import dev.anywherelabs.uikit.GlassProgressBar
import dev.anywherelabs.uikit.GlassSearchField
import dev.anywherelabs.uikit.GroupedActionRow
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedNavigationRow
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedValueRow
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Duration
import java.time.Instant
import kotlin.math.roundToInt

private sealed interface OptionsSubpage {
    data object Root : OptionsSubpage
    data class SingleList(val selection: AapSelection, val title: String, val cleanLabels: Boolean = true) : OptionsSubpage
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
    canCompact: Boolean,
    canEditSelections: Boolean = true,
    onUpdateSelection: (String, AapSelectionUpdate) -> Unit,
    onCompactContext: () -> Unit,
    onDismiss: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current

    var subpage by remember(visible) { mutableStateOf<OptionsSubpage>(OptionsSubpage.Root) }
    var usageClockMs by remember(visible) { mutableStateOf(System.currentTimeMillis()) }

    val hasUsageTarget = !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()
    var usageExpanded by remember(visible, deviceId, agentId) {
        mutableStateOf(
            hasUsageTarget &&
                settings.isPickerUsageExpanded(deviceId.orEmpty(), agentId.orEmpty()),
        )
    }

    val isSharedDevice = remember(workspace.devices, deviceId) {
        !deviceId.isNullOrBlank() && assembly.deviceTopology.isSharedDevice(deviceId)
    }
    val deviceOnlineAndAccessible = remember(workspace.devices, deviceId) {
        val dev = workspace.devices.firstOrNull { it.id == deviceId }
        dev != null && dev.presence == "online" && assembly.deviceTopology.isDeviceAccessible(dev)
    }
    val usageEntry: SubscriptionUsageEntry = if (!isSharedDevice && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
        workspace.subscriptionUsageEntry(deviceId, agentId)
    } else {
        SubscriptionUsageEntry()
    }
    val knownUsageSupported = if (!isSharedDevice && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
        workspace.subscriptionUsageSupported(deviceId, agentId)
    } else {
        false
    }
    // Strictly capability-driven (`usage_supported == true` from `aa.v3.Agents/list` / `Agents/watch`,
    // 1:1 mirror of iOS `829baced9` and Web v3 `PickerUsageSection`). Never defaults to visible for
    // agents without subscription quota support or for collaborator shared devices.
    val showsUsageSection = !isSharedDevice &&
        deviceOnlineAndAccessible &&
        !agentId.isNullOrBlank() &&
        (usageEntry.response?.supported ?: (knownUsageSupported == true))

    // Lazily populate `Agents/list` capability metadata once per device when unknown (zero `subscriptionUsage` RPC for unsupported/shared devices).
    LaunchedEffect(visible, deviceId, agentId, isSharedDevice, deviceOnlineAndAccessible, knownUsageSupported) {
        if (visible && !isSharedDevice && deviceOnlineAndAccessible && !deviceId.isNullOrBlank() && knownUsageSupported == null) {
            workspace.ensureAgentUsageCapabilities(deviceId)
        }
    }

    // Detached app-level subscription usage load: closing this sheet NEVER cancels an in-flight RPC!
    LaunchedEffect(visible, deviceId, agentId, showsUsageSection, usageExpanded) {
        if (visible && showsUsageSection && usageExpanded && !deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
            usageClockMs = System.currentTimeMillis()
            workspace.loadSubscriptionUsage(deviceId, agentId, force = false)
        }
    }

    // 30s pure clock tick ONLY while visible & expanded so relative age text advances quietly on screen.
    LaunchedEffect(visible, showsUsageSection, usageExpanded) {
        if (!visible || !showsUsageSection || !usageExpanded) return@LaunchedEffect
        while (true) {
            delay(30_000L)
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
        showsDirectModelList -> partition.model?.label?.ifBlank { l10n("模型") } ?: l10n("模型")
        showsDirectPermissionList -> l10n("{0} 可以做什么", agentLabel)
        partition.model != null && partition.mode != null -> l10n("对话选项")
        partition.model != null -> l10n("模型")
        partition.thought != null -> partition.thought?.label?.ifBlank { l10n("思考") } ?: l10n("思考")
        else -> l10n("选项")
    }

    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = UIKit.colors
        val dark = LocalDark.current
        val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)

        BackHandler(enabled = subpage != OptionsSubpage.Root) { subpage = OptionsSubpage.Root }

        SheetNavigationStack(
            currentPage = subpage,
            depth = if (subpage == OptionsSubpage.Root) 0 else 1,
            onClose = onDismiss,
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) { page ->
            val pageTitle = when (page) {
                OptionsSubpage.Root -> rootTitle
                is OptionsSubpage.SingleList -> page.title
                is OptionsSubpage.PermissionList -> l10n("{0} 可以做什么", agentLabel)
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
                                cleanLabels = true,
                                canEditSelections = canEditSelections,
                                onPick = { v ->
                                    onUpdateSelection(directModel.id, AapSelectionUpdate.Text(v))
                                    onDismiss()
                                },
                                onKeepCurrent = { onDismiss() },
                            )
                        } else if (showsDirectPermissionList && directMode != null) {
                            PermissionSelectionListCard(
                                selection = directMode,
                                hairline = hairline,
                                canEditSelections = canEditSelections,
                                onPick = { v ->
                                    onUpdateSelection(directMode.id, AapSelectionUpdate.Text(v))
                                    onDismiss()
                                },
                                onKeepCurrent = { onDismiss() },
                            )
                        } else {
                            // Section 1: Model + Effort Slider + Permission
                            if (partition.model != null || partition.thought != null || partition.mode != null) {
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard),
                                ) {
                                    var rowCount = 0
                                    partition.model?.let { model ->
                                        val cleanLabel = ComposerSelectionPartition.cleanModelName(
                                            ComposerSelectionPartition.displayLabel(model),
                                        )
                                        GroupedNavigationRow(
                                            symbol = "Sparkles",
                                            symbolTint = c.secondaryLabel,
                                            title = model.label.ifBlank { l10n("模型") },
                                            value = cleanLabel,
                                            enabled = canEditSelections && model.disabled != true && !model.options.isNullOrEmpty(),
                                            onClick = {
                                                subpage = OptionsSubpage.SingleList(model, model.label.ifBlank { l10n("模型") }, cleanLabels = true)
                                            },
                                        )
                                        rowCount++
                                    }

                                    partition.thought?.let { thought ->
                                        if (rowCount > 0) UIKitHairline(indent = 50.dp, color = hairline)
                                        EffortSliderRow(
                                            thought = thought,
                                            canEditSelections = canEditSelections,
                                            onChange = { next ->
                                                onUpdateSelection(thought.id, AapSelectionUpdate.Text(next))
                                            },
                                        )
                                        rowCount++
                                    }

                                    partition.mode?.let { mode ->
                                        if (rowCount > 0) UIKitHairline(indent = 50.dp, color = hairline)
                                        val cur = ComposerSelectionPartition.currentStringValue(mode)
                                        val curOpt = ComposerSelectionPartition.currentOption(mode)
                                        val level = ComposerModeLevel.resolve(cur, curOpt?.tone ?: mode.tone)
                                        val isWarning = ComposerSelectionPartition.isModeWarning(mode)
                                        val curLabel = ComposerSelectionPartition.displayLabel(mode)
                                        GroupedNavigationRow(
                                            symbol = level.symbolName,
                                            symbolTint = if (isWarning) c.orange else c.secondaryLabel,
                                            title = mode.label.ifBlank { l10n("权限") },
                                            value = curLabel,
                                            valueColor = if (isWarning) c.orange else c.secondaryLabel,
                                            enabled = canEditSelections && mode.disabled != true && !mode.options.isNullOrEmpty(),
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
                                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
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
                                                    if (hasUsageTarget) {
                                                        settings.setPickerUsageExpanded(
                                                            deviceId.orEmpty(),
                                                            agentId.orEmpty(),
                                                            usageExpanded,
                                                        )
                                                    }
                                                },
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            UIKitSymbol(
                                                "ChevronDown",
                                                size = 15.dp,
                                                tint = c.secondaryLabel,
                                                modifier = Modifier
                                                    .width(22.dp)
                                                    .graphicsLayer { rotationZ = if (usageExpanded) 0f else -90f },
                                            )
                                            UIKitText(l10n("订阅用量"), font = UIKitFonts.body, color = c.label)
                                            val plan = usageEntry.usage?.plan?.takeIf { it.isNotBlank() }
                                            if (usageExpanded && plan != null) {
                                                UIKitText("· $plan", font = UIKitFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
                                            }
                                        }
                                        if (usageExpanded) {
                                            val validUsage = usageEntry.usage?.takeIf { it.status == "ok" && it.queriedAt > 0.0 }
                                            if (validUsage != null) {
                                                val queriedAtMs = validUsage.queriedAt.toLong()
                                                val refNow = maxOf(usageClockMs, queriedAtMs, usageEntry.fetchedAt, usageEntry.liveAt)
                                                UIKitText(
                                                    SubscriptionUsageStore.formatUsageAgeZh(queriedAtMs, refNow),
                                                    font = UIKitFonts.caption,
                                                    color = c.secondaryLabel,
                                                    mono = true,
                                                    maxLines = 1,
                                                )
                                            }
                                            Box(
                                                Modifier
                                                    .size(28.dp)
                                                    .pressable(Press.Dim, enabled = !usageEntry.loading, label = l10n("刷新用量")) {
                                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                        usageClockMs = System.currentTimeMillis()
                                                        if (!deviceId.isNullOrBlank() && !agentId.isNullOrBlank()) {
                                                            workspace.loadSubscriptionUsage(deviceId, agentId, force = true)
                                                        }
                                                    },
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                if (usageEntry.loading) {
                                                    UIKitSpinner(14.dp)
                                                } else {
                                                    UIKitSymbol("RefreshCw", size = 15.dp, tint = c.secondaryLabel)
                                                }
                                            }
                                        }
                                    }

                                    if (usageExpanded) {
                                        SubscriptionUsageBody(entry = usageEntry)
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
                                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard)
                                        .padding(horizontal = 16.dp, vertical = 14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        UIKitText(l10n("上下文用量"), font = UIKitFonts.body, color = c.label)
                                        UIKitText(
                                            "${used / 1000}k / ${limit / 1000}k ($pct%)",
                                            font = UIKitFonts.subheadline,
                                            color = if (pct >= 85) c.red else c.secondaryLabel,
                                            mono = true,
                                        )
                                    }
                                    GlassProgressBar(
                                        progress = frac.coerceAtLeast(0.02f),
                                        height = 5.dp,
                                        indicatorColor = if (pct >= 85) c.red else c.label.copy(alpha = 0.72f),
                                    )
                                    if (canCompact) {
                                        GlassButton(
                                            title = l10n("压缩上下文"),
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
                                    UIKitText(
                                        l10n("选项"),
                                        font = UIKitFonts.footnote,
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
                                                UIKitHairline(indent = 16.dp, color = hairline)
                                            }
                                            ExtraOptionRow(
                                                sel = sel,
                                                canEditSelections = canEditSelections,
                                                onUpdate = { upd -> onUpdateSelection(sel.id, upd) },
                                                onOpenSingle = { subpage = OptionsSubpage.SingleList(sel, sel.label, cleanLabels = false) },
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
                                    UIKitText(l10n("当前 Agent 暂无可调整的选项"), font = UIKitFonts.subheadline, color = c.secondaryLabel)
                                }
                            }
                        }
                    }

                    is OptionsSubpage.SingleList -> {
                        val liveSel = partition.all.firstOrNull { it.id == page.selection.id } ?: page.selection
                        ModelSelectionListSections(
                            selection = liveSel,
                            hairline = hairline,
                            cleanLabels = page.cleanLabels,
                            canEditSelections = canEditSelections,
                            onPick = { v ->
                                onUpdateSelection(liveSel.id, AapSelectionUpdate.Text(v))
                                subpage = OptionsSubpage.Root
                            },
                            onKeepCurrent = { subpage = OptionsSubpage.Root },
                        )
                    }

                    is OptionsSubpage.PermissionList -> {
                        val liveSel = partition.mode ?: page.selection
                        PermissionSelectionListCard(
                            selection = liveSel,
                            hairline = hairline,
                            canEditSelections = canEditSelections,
                            onPick = { v ->
                                onUpdateSelection(liveSel.id, AapSelectionUpdate.Text(v))
                                subpage = OptionsSubpage.Root
                            },
                            onKeepCurrent = { subpage = OptionsSubpage.Root },
                        )
                    }

                    is OptionsSubpage.MultiList -> {
                        val liveSel = partition.all.firstOrNull { it.id == page.selection.id } ?: page.selection
                        MultiSelectionListCard(
                            selection = liveSel,
                            hairline = hairline,
                            canEditSelections = canEditSelections,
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
private fun ModelSelectionListSections(
    selection: AapSelection,
    hairline: Color,
    cleanLabels: Boolean = true,
    canEditSelections: Boolean = true,
    onPick: (String) -> Unit,
    onKeepCurrent: () -> Unit = {},
) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    val groups = remember(selection.options) { ComposerSelectionPartition.groupedOptions(selection) }
    val current = ComposerSelectionPartition.currentStringValue(selection)
    val showGroupHeaders = groups.size > 1
    val editable = canEditSelections && selection.disabled != true

    groups.forEach { (groupName, opts) ->
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (showGroupHeaders && !groupName.isNullOrBlank()) {
                UIKitText(
                    groupName,
                    font = UIKitFonts.footnote,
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
                    if (idx > 0) UIKitHairline(indent = 16.dp, color = hairline)
                    val selected = opt.value == current
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim, enabled = editable) {
                                if (!selected) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onPick(opt.value)
                                } else {
                                    onKeepCurrent()
                                }
                            }
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            UIKitText(
                                if (cleanLabels) ComposerSelectionPartition.cleanModelName(opt.label) else opt.label,
                                font = UIKitFonts.body,
                                weight = if (selected) 600 else 400,
                                color = c.label,
                                maxLines = 2,
                            )
                            opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                                UIKitText(desc, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 2)
                            }
                        }
                        if (selected) {
                            UIKitSymbol("Check", size = 16.dp, tint = c.label)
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
    canEditSelections: Boolean = true,
    onPick: (String) -> Unit,
    onKeepCurrent: () -> Unit = {},
) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    val current = ComposerSelectionPartition.currentStringValue(selection)
    val options = selection.options.orEmpty()
    val anyOptionHasTone = options.any { it.tone != null }
    val editable = canEditSelections && selection.disabled != true

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(20.dp))
                .background(c.sheetCard),
        ) {
            options.forEachIndexed { idx, opt ->
                if (idx > 0) UIKitHairline(indent = 50.dp, color = hairline)
                val selected = opt.value == current
                val level = ComposerModeLevel.resolve(opt.value, opt.tone ?: selection.tone)
                val isWarning = ComposerModeLevel.isElevatedWarning(
                    value = opt.value,
                    choiceTone = opt.tone,
                    optionTone = selection.tone,
                    anyOptionHasTone = anyOptionHasTone,
                )
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim, enabled = editable) {
                            if (!selected) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onPick(opt.value)
                            } else {
                                onKeepCurrent()
                            }
                        }
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Box(Modifier.width(22.dp), contentAlignment = Alignment.Center) {
                        UIKitSymbol(
                            level.symbolName,
                            size = 18.dp,
                            tint = if (isWarning) c.orange else c.secondaryLabel,
                        )
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        UIKitText(
                            opt.label,
                            font = UIKitFonts.body,
                            weight = if (selected) 600 else 400,
                            color = c.label,
                            maxLines = 2,
                        )
                        opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                            UIKitText(desc, font = UIKitFonts.caption, color = c.secondaryLabel)
                        }
                    }
                    if (selected) {
                        UIKitSymbol("Check", size = 16.dp, tint = c.label)
                    }
                }
            }
        }
        if (selection.disabled == true && !selection.disabledReason.isNullOrBlank()) {
            UIKitText(
                selection.disabledReason.orEmpty(),
                font = UIKitFonts.footnote,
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
    canEditSelections: Boolean = true,
    onToggle: (List<String>) -> Unit,
) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    val options = selection.options.orEmpty()
    val selected = (selection.values ?: listOfNotNull(selection.stringValue)).toSet()
    val editable = canEditSelections && selection.disabled != true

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
                    .pressable(Press.Dim, enabled = editable) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        val next = if (checked) selected - opt.value else selected + opt.value
                        onToggle(next.sorted())
                    }
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    UIKitText(opt.label, font = UIKitFonts.body, weight = if (checked) 600 else 400, color = c.label, maxLines = 2)
                    opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                        UIKitText(desc, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 2)
                    }
                }
                if (checked) UIKitSymbol("Check", size = 16.dp, tint = c.label)
            }
        }
    }
}

@Composable
private fun ExtraOptionRow(
    sel: AapSelection,
    canEditSelections: Boolean = true,
    onUpdate: (AapSelectionUpdate) -> Unit,
    onOpenSingle: () -> Unit,
    onOpenMulti: () -> Unit,
) {
    val c = UIKit.colors
    val switchPair = remember(sel) { ComposerSelectionPartition.switchPair(sel) }
    val editable = canEditSelections && sel.disabled != true
    when {
        sel.kind == "toggle" -> {
            Row(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                UIKitText(sel.label, font = UIKitFonts.body, color = c.label, modifier = Modifier.weight(1f))
                GlassSwitch(
                    checked = sel.boolValue == true,
                    enabled = editable,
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
                UIKitText(sel.label, font = UIKitFonts.body, color = c.label, modifier = Modifier.weight(1f))
                GlassSwitch(
                    checked = isOn,
                    enabled = editable,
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
            GroupedNavigationRow(
                symbol = "SlidersHorizontal",
                symbolTint = c.secondaryLabel,
                title = sel.label,
                value = summary,
                enabled = editable && options.isNotEmpty(),
                onClick = onOpenMulti,
            )
        }
        else -> {
            val options = sel.options.orEmpty()
            val summary = ComposerSelectionPartition.displayLabel(sel)
            GroupedNavigationRow(
                symbol = "SlidersHorizontal",
                symbolTint = c.secondaryLabel,
                title = sel.label,
                value = summary,
                enabled = editable && options.isNotEmpty(),
                onClick = onOpenSingle,
            )
        }
    }
}

/** Tactile concentric pill effort slider 1:1 with iOS `WebAlignedEffortSlider` (`ModelAndThinkingSheet.swift:812`). */
@Composable
private fun EffortSliderRow(
    thought: AapSelection,
    canEditSelections: Boolean = true,
    onChange: (String) -> Unit,
) {
    val c = UIKit.colors
    val options = thought.options.orEmpty()
    val current = ComposerSelectionPartition.currentStringValue(thought)
    var draggingLabel by remember(thought.id, current) { mutableStateOf<String?>(null) }
    val activeLabel = draggingLabel ?: ComposerSelectionPartition.displayLabel(thought)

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
                UIKitSymbol("Zap", size = 18.dp, tint = c.secondaryLabel)
            }
            UIKitText(thought.label.ifBlank { l10n("思考") }, font = UIKitFonts.body, color = c.label, modifier = Modifier.weight(1f))
            UIKitText(
                activeLabel,
                font = UIKitFonts.subheadline,
                color = if (draggingLabel != null) c.label else c.secondaryLabel,
                maxLines = 1,
            )
        }

        if (options.isNotEmpty()) {
            WebAlignedEffortSlider(
                options = options,
                currentValue = current,
                disabled = !canEditSelections || thought.disabled == true,
                onDragLabelChange = { draggingLabel = it },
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
    onDragLabelChange: (String?) -> Unit = {},
    onChange: (String) -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current

    val trackHeight = 26.dp
    val thumbHeight = 22.dp
    val thumbWidth = 30.dp
    val inset = (trackHeight - thumbHeight) / 2
    val edge = thumbWidth / 2 + inset

    val lastIndex = (options.size - 1).coerceAtLeast(0)
    val rawCommittedIndex = options.indexOfFirst { it.value == currentValue }
    val committedIndex = rawCommittedIndex.coerceAtLeast(0)
    var dragIndex by remember(options, currentValue) { mutableStateOf<Int?>(null) }
    val activeIndex = (dragIndex ?: committedIndex).coerceIn(0, lastIndex)
    val hasMatchedValue = dragIndex != null || rawCommittedIndex >= 0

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
            val ratio = if (lastIndex == 0 || !hasMatchedValue) 0f else activeIndex.toFloat() / lastIndex.toFloat()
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
                    .pointerInput(options, disabled, currentValue, totalWidthPx) {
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
                    .pointerInput(options, disabled, currentValue, totalWidthPx) {
                        if (disabled || lastIndex == 0) return@pointerInput
                        var lastDraggedIdx = rawCommittedIndex
                        detectHorizontalDragGestures(
                            onDragStart = { startOffset ->
                                val next = nearestIndex(startOffset.x)
                                lastDraggedIdx = next
                                dragIndex = next
                                onDragLabelChange(options[next].label)
                            },
                            onDragEnd = {
                                val finalIdx = dragIndex ?: committedIndex
                                dragIndex = null
                                onDragLabelChange(null)
                                val target = options[finalIdx]
                                if (target.value != currentValue) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onChange(target.value)
                                }
                            },
                            onDragCancel = {
                                dragIndex = null
                                onDragLabelChange(null)
                            },
                        ) { change, _ ->
                            change.consume()
                            val next = nearestIndex(change.position.x)
                            if (next != lastDraggedIdx) {
                                lastDraggedIdx = next
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                            dragIndex = next
                            onDragLabelChange(options[next].label)
                        }
                    },
            ) {
                // Full track
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(trackHeight)
                        .clip(ContinuousCapsule)
                        .background(c.groupedFill),
                )
                // Active filled track
                if (hasMatchedValue) {
                    Box(
                        Modifier
                            .width(fillWidthDp)
                            .height(trackHeight)
                            .clip(ContinuousCapsule)
                            .background(c.label),
                    )
                }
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
                                if (hasMatchedValue && idx <= activeIndex) c.background.copy(alpha = 0.45f)
                                else c.label.copy(alpha = 0.25f),
                            ),
                    )
                }
                // Concentric G2 capsule thumb using design tokens & iOS drop shadow (zero hardcoded hex / Material shadow)
                if (hasMatchedValue) {
                    Box(
                        Modifier
                            .align(Alignment.CenterStart)
                            .offset { IntOffset(thumbLeftPx, 0) }
                            .iosDropShadow(
                                shape = ContinuousCapsule,
                                radius = 4.dp,
                                offsetY = 1.dp,
                                color = Color.Black.copy(alpha = if (dark) 0.36f else 0.16f),
                                punchOutInterior = false,
                            )
                            .size(width = thumbWidth, height = thumbHeight)
                            .clip(ContinuousCapsule)
                            .background(if (dark) c.primaryControlForeground else Color.White),
                    )
                }
            }
        }

        if (options.size >= 2) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                UIKitText(options.first().label, font = UIKitFonts.caption2, color = c.secondaryLabel)
                UIKitText(options.last().label, font = UIKitFonts.caption2, color = c.secondaryLabel)
            }
        }
    }
}

@Composable
private fun SubscriptionUsageBody(
    entry: SubscriptionUsageEntry,
) {
    val c = UIKit.colors
    val resp = entry.response
    val u = resp?.usage

    when {
        u == null && entry.error != null -> {
            UIKitText(l10n("无法获取用量：{0}", entry.error), font = UIKitFonts.footnote, color = c.secondaryLabel)
        }
        u == null -> {
            Row(
                Modifier.padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                UIKitSpinner(15.dp)
                UIKitText(l10n("正在获取订阅用量…"), font = UIKitFonts.footnote, color = c.secondaryLabel)
            }
        }
        u.status == "signed_out" -> UIKitText(l10n("未登录订阅账号。"), font = UIKitFonts.footnote, color = c.secondaryLabel)
        u.status == "expired" -> UIKitText(l10n("登录已过期。"), font = UIKitFonts.footnote, color = c.secondaryLabel)
        u.status == "refresh_pending" -> UIKitText(l10n("凭据已过期，下次使用后自动刷新。"), font = UIKitFonts.footnote, color = c.secondaryLabel)
        u.status == "error" -> UIKitText(l10n("无法获取用量：{0}", u.error.orEmpty()), font = UIKitFonts.footnote, color = c.secondaryLabel)
        u.windows.isEmpty() -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            UIKitText(l10n("当前套餐无用量限制。"), font = UIKitFonts.footnote, color = c.secondaryLabel)
            if (entry.error != null) {
                UIKitText(l10n("无法获取用量：{0}", entry.error), font = UIKitFonts.caption2, color = c.secondaryLabel)
            }
        }
        else -> Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            for (win in u.windows) {
                val clamped = (win.usedPercent / 100.0).toFloat().coerceIn(0f, 1f)
                val pct = win.usedPercent.roundToInt()
                val resetLabel = formatUsageResetLabel(win.resetsAt)
                Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        UIKitText(
                            usageWindowDisplayName(win.name),
                            font = UIKitFonts.subheadline,
                            color = c.label,
                            modifier = Modifier.weight(1f),
                        )
                        UIKitText(
                            if (resetLabel != null) l10n("已用 {0}% · {1}", pct, resetLabel) else l10n("已用 {0}%", pct),
                            font = UIKitFonts.caption,
                            color = if (pct >= 90) c.red else c.secondaryLabel,
                            tabularNums = true,
                        )
                    }
                    GlassProgressBar(
                        progress = clamped.coerceAtLeast(0.02f),
                        height = 5.dp,
                        indicatorColor = if (pct >= 90) c.red else c.label.copy(alpha = 0.84f),
                    )
                }
            }
            if (entry.error != null) {
                UIKitText(
                    l10n("无法获取用量：{0}", entry.error),
                    font = UIKitFonts.caption2,
                    color = c.secondaryLabel,
                    maxLines = 2,
                )
            }
        }
    }
}

private fun usageWindowDisplayName(raw: String): String = when (raw) {
    "five_hour" -> l10n("5 小时")
    "seven_day" -> l10n("每周")
    "seven_day_opus" -> l10n("每周 · Opus")
    "seven_day_sonnet" -> l10n("每周 · Sonnet")
    "seven_day_fable" -> l10n("每周 · Fable")
    "30_day" -> l10n("30 天")
    "gemini-5h" -> l10n("Gemini · 5 小时")
    "gemini-weekly" -> l10n("Gemini · 每周")
    "3p-5h" -> l10n("Claude / GPT · 5 小时")
    "3p-weekly" -> l10n("Claude / GPT · 每周")
    else -> raw
}

private fun formatUsageResetLabel(iso: String?): String? {
    if (iso.isNullOrBlank()) return null
    val target = runCatching { Instant.parse(iso) }.getOrNull() ?: return null
    val secs = Duration.between(Instant.now(), target).seconds
    if (secs <= 60L) return null
    val mins = ((secs + 30L) / 60L).toInt()
    return when {
        mins >= 48 * 60 -> l10n("{0} 天后重置", mins / 1440)
        mins >= 60 -> l10n("{0} 小时后重置", mins / 60)
        else -> l10n("{0} 分钟后重置", mins)
    }
}

// ── Native Workspace File Picker Sheet (1:1 `DeviceFilePickerSheet.swift`) ──

@Composable
fun DeviceFilePickerSheet(
    visible: Boolean,
    deviceId: String,
    initialPath: String,
    onPickFile: (path: String, filename: String, sizeBytes: Long) -> Unit,
    onDismiss: () -> Unit,
) {
    val assembly = LocalAppShell.current
    ModalSheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = true, initialLarge = false) {
        val c = UIKit.colors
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
        var reloadNonce by remember(visible, deviceId) { mutableStateOf(0) }

        LaunchedEffect(visible, deviceId, currentPath, reloadNonce) {
            if (!visible || deviceId.isBlank()) return@LaunchedEffect
            isLoading = true
            errorMessage = null
            try {
                val res = assembly.deviceRpcActions.listDeviceDirectory(deviceId, currentPath)
                currentPath = res.path
                parentPath = res.parent
                entries = res.entries
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                errorMessage = dev.agentsanywhere.v3.core.ui.UiErrorFormatter.formatUserMessage(err, l10n("无法读取目录"))
            } finally {
                isLoading = false
            }
        }

        LaunchedEffect(visible, deviceId, currentPath, searchText, reloadNonce) {
            val q = searchText.trim()
            if (!visible || q.isEmpty()) {
                searchResults = emptyList()
                isSearching = false
                return@LaunchedEffect
            }
            delay(200L)
            isSearching = true
            errorMessage = null
            try {
                searchResults = assembly.deviceRpcActions.searchDeviceFileEntries(deviceId, currentPath, q, maxResults = 50L)
                    .filterNot { it.isDir }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                searchResults = emptyList()
                errorMessage = dev.agentsanywhere.v3.core.ui.UiErrorFormatter.formatUserMessage(err, l10n("搜索文件失败，请重试"))
            } finally {
                isSearching = false
            }
        }

        val isSearchActive = searchText.trim().isNotEmpty()
        val displayedEntries = remember(isSearchActive, searchResults, entries) {
            (if (isSearchActive) searchResults else entries).sortedWith(
                compareByDescending<FsEntry> { it.isDir }.thenBy { it.name.lowercase() },
            )
        }

        SheetHeader(title = l10n("引用设备文件")) { onDismiss() }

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
                UIKitSymbol("Folder", size = 14.dp, tint = c.secondaryLabel)
                UIKitText(currentPath, font = UIKitFonts.caption, color = c.secondaryLabel, mono = true, maxLines = 1)
            }
            GlassSearchField(
                value = searchText,
                onValueChange = { searchText = it },
                placeholder = l10n("在当前目录内筛选文件名"),
            )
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
                    UIKitSpinner(16.dp)
                    UIKitText(l10n("正在读取设备文件…"), font = UIKitFonts.footnote, color = c.secondaryLabel)
                }
                errorMessage != null && displayedEntries.isEmpty() -> Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard)
                        .padding(18.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    UIKitText(if (isSearchActive) l10n("搜索文件失败") else l10n("无法读取目录"), font = UIKitFonts.body, weight = 600, color = c.label)
                    UIKitText(errorMessage.orEmpty(), font = UIKitFonts.footnote, color = c.secondaryLabel, align = TextAlign.Center)
                    GlassButton(
                        title = l10n("重试"),
                        symbol = "RefreshCw",
                        height = 40.dp,
                        font = UIKitFonts.footnote,
                        onClick = { reloadNonce += 1 },
                    )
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
                                UIKitSymbol("ArrowLeft", size = 15.dp, tint = c.secondaryLabel)
                                UIKitText(l10n("返回上一级"), font = UIKitFonts.subheadline, color = c.label)
                            }
                            rowIdx++
                        }

                        if (displayedEntries.isEmpty()) {
                            if (rowIdx > 0) UIKitHairline(indent = 16.dp, color = hairline)
                            UIKitText(
                                when {
                                    isSearching -> l10n("正在搜索…")
                                    isSearchActive -> l10n("未找到匹配的文件")
                                    else -> l10n("此目录下没有文件")
                                },
                                font = UIKitFonts.footnote,
                                color = c.secondaryLabel,
                                modifier = Modifier.padding(16.dp),
                            )
                        } else {
                            displayedEntries.forEach { entry ->
                                if (rowIdx > 0) {
                                    UIKitHairline(indent = 48.dp, color = hairline)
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
                                        UIKitSymbol(
                                            if (entry.isDir) "Folder" else fileSymbolForName(entry.name),
                                            size = 17.dp,
                                            tint = c.secondaryLabel,
                                        )
                                    }
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        UIKitText(entry.name, font = UIKitFonts.subheadline, color = c.label, maxLines = 1)
                                        if (isSearchActive) {
                                            UIKitText(entry.path, font = UIKitFonts.caption2, color = c.secondaryLabel, mono = true, maxLines = 1)
                                        }
                                    }
                                    if (entry.isDir) {
                                        UIKitSymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                                    } else if (entry.sizeBytes > 0L) {
                                        UIKitText(formatFileSize(entry.sizeBytes), font = UIKitFonts.caption2, color = c.secondaryLabel, mono = true)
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
    ModalSheet(visible = att != null, onDismiss = onDismiss, allowsLarge = true) {
        if (att == null) return@ModalSheet
        val c = UIKit.colors
        val dark = LocalDark.current
        val haptics = LocalHapticFeedback.current
        val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)
        val isWorkspaceRef = !att.workspacePath.isNullOrBlank()
        val isImage = att.mimeType?.startsWith("image/") == true
        val viaCloudDrive = att.sizeBytes > 10L * 1024L * 1024L

        val imageBitmapState = produceState<ImageBitmap?>(initialValue = null, att.id, isImage) {
            value = if (isImage && att.bytes != null) {
                kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) {
                    runCatching { BitmapFactory.decodeByteArray(att.bytes, 0, att.bytes.size)?.asImageBitmap() }.getOrNull()
                }
            } else {
                null
            }
        }
        val imageBitmap = imageBitmapState.value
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
                        UIKitText(textPreview, font = UIKitFonts.caption, color = c.label, mono = true)
                    }
                    else -> Column(
                        Modifier.fillMaxWidth().padding(vertical = 18.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        UIKitSymbol(
                            if (isWorkspaceRef) "Folder" else fileSymbolForName(att.filename),
                            size = 32.dp,
                            tint = c.secondaryLabel,
                        )
                        UIKitText(att.filename, font = UIKitFonts.headline, color = c.label, align = TextAlign.Center)
                        att.workspacePath?.let { path ->
                            UIKitText(path, font = UIKitFonts.caption, color = c.secondaryLabel, mono = true, align = TextAlign.Center)
                        }
                    }
                }
            }

            // Metadata Card (`附件信息`)
            GroupedSection(header = l10n("附件信息")) {
                GroupedValueRow(l10n("来源"), if (isWorkspaceRef) l10n("设备工作区引用") else l10n("本地上传"))
                GroupedDivider(indent = 18.dp)
                GroupedValueRow(l10n("大小"), if (att.sizeBytes > 0L) formatFileSize(att.sizeBytes) else "—")
                if (!isWorkspaceRef) {
                    GroupedDivider(indent = 18.dp)
                    GroupedValueRow(
                        l10n("传输方式"),
                        if (viaCloudDrive) l10n("大于 10 MiB，经云盘中转") else l10n("10 MiB 以内，经设备隧道直传"),
                    )
                }
                att.workspacePath?.let { path ->
                    GroupedDivider(indent = 18.dp)
                    GroupedValueRow(l10n("路径"), path, mono = true)
                }
            }

            // Destructive remove card
            GroupedSection {
                GroupedActionRow(
                    title = l10n("移除此附件"),
                    symbol = "Trash2",
                    destructive = true,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onRemove()
                        onDismiss()
                    },
                )
            }
            Spacer(Modifier.height(16.dp))
        }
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
