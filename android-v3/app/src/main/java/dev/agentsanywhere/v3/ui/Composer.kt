package dev.agentsanywhere.v3.ui

import android.graphics.BitmapFactory
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapUsageSummary
import dev.agentsanywhere.v3.core.composer.ComposerModeLevel
import dev.agentsanywhere.v3.core.composer.ComposerSelectionPartition
import dev.agentsanywhere.v3.core.composer.FileMentionMatcher
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SlashCommandMatcher
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMotion
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassKind
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.MenuItem
import dev.agentsanywhere.v3.design.MenuRequest
import dev.agentsanywhere.v3.design.OnGlass
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.iosSpring
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import kotlinx.coroutines.delay
import kotlin.math.roundToInt

/**
 * 1:1 Android counterpart to iOS `ChatComposer.swift` + `ChatControlMetrics.swift` (Plan B):
 * - **Resting (unfocused & empty)**: standalone `48.dp` circular Liquid Glass `[+]` + `9.dp` gap
 *   + single-line `48.dp` Liquid Glass capsule (`continuousRect(24.dp)`) with collapsed Permission
 *   & ContextRing status indicators cleanly ahead of the `34.dp` Send/Stop circle.
 * - **Expanded (focused, non-empty, or with attachments)**: critically-damped iOS keyboard spring
 *   (`response = 0.30, dampingRatio = 1.0`) morphs smoothly into a unified `14.dp`-inset card with
 *   the SAME `24.dp` corner radius; persistent bottom toolbar reveals `[+]` (34dp) + concentric
 *   shared-arc `[ (34dp PermissionCircle) Model Thought ⌄ ]` capsule + `ContextRing` + Send/Stop.
 * - Anchored Liquid Glass `AAMenuHost` popovers for `+` insert, `ContextRing`, and streaming Send long-press.
 * - Native `ModelAndThinkingSheet`, `DeviceFilePickerSheet`, and `DraftAttachmentPreviewSheet`.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Composer(
    agentLabel: String,
    running: Boolean,
    sending: Boolean,
    uploading: Boolean,
    disabled: Boolean,
    canQueue: Boolean,
    canSteer: Boolean,
    canCompact: Boolean,
    selections: List<AapSelection>,
    commands: List<AapCommand>,
    usage: AapUsageSummary?,
    recalledDraft: RecalledQueuedDraft?,
    onConsumeRecalledDraft: () -> Unit,
    pickedAttachments: List<LocalDraftAttachment> = emptyList(),
    onConsumePickedAttachments: () -> Unit = {},
    onSend: (text: String, attachments: List<LocalDraftAttachment>, delivery: String) -> Unit,
    onInterrupt: () -> Unit,
    onPickPhotos: () -> Unit,
    onPickFiles: () -> Unit,
    onSearchWorkspaceFiles: suspend (query: String) -> List<String>,
    onUpdateSelection: (selectionId: String, update: AapSelectionUpdate) -> Unit,
    onExecuteSlashCommand: (AapCommand, args: String?) -> Unit,
    onCompactContext: () -> Unit,
    state: AppState? = null,
    deviceId: String? = null,
    agentId: String? = null,
    cwd: String? = null,
    placeholder: String = "询问 Agents…",
    disabledPlaceholder: String = "设备离线",
    modifier: Modifier = Modifier,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current
    val focusManager = LocalFocusManager.current
    val cardBackdrop = rememberLayerBackdrop()

    var text by remember { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<LocalDraftAttachment>>(emptyList()) }
    var focused by remember { mutableStateOf(false) }
    var slashMenuForced by remember { mutableStateOf(false) }
    var optionsSheetOpen by remember { mutableStateOf(false) }
    var deviceFilePickerOpen by remember { mutableStateOf(false) }
    var previewAttachment by remember { mutableStateOf<LocalDraftAttachment?>(null) }
    var mentionCandidates by remember { mutableStateOf<List<String>>(emptyList()) }

    var standalonePlusAnchor by remember { mutableStateOf(Rect.Zero) }
    var expandedPlusAnchor by remember { mutableStateOf(Rect.Zero) }
    var contextRingAnchor by remember { mutableStateOf(Rect.Zero) }
    var sendActionAnchor by remember { mutableStateOf(Rect.Zero) }

    // Stage newly picked photos/files as draft chips so user can type alongside them before sending
    LaunchedEffect(pickedAttachments) {
        if (pickedAttachments.isNotEmpty()) {
            attachments = attachments + pickedAttachments
            onConsumePickedAttachments()
        }
    }

    // Lossless recall of queued message (text + attachments) back into Composer (`6a2e873cd`)
    LaunchedEffect(recalledDraft) {
        val recalled = recalledDraft ?: return@LaunchedEffect
        text = if (text.isBlank()) recalled.text else "$text\n${recalled.text}"
        val restoredAtts = recalled.attachmentParts.map { part ->
            LocalDraftAttachment(
                filename = part.name ?: part.label ?: part.path?.substringAfterLast('/') ?: "附件",
                mimeType = part.mediaType,
                workspacePath = part.path,
                sizeBytes = part.sizeBytes ?: 0L,
            )
        }
        if (restoredAtts.isNotEmpty()) {
            attachments = attachments + restoredAtts
        }
        onConsumeRecalledDraft()
    }

    val partition = remember(selections) { ComposerSelectionPartition.partition(selections) }
    val expanded = focused || text.isNotEmpty() || attachments.isNotEmpty()
    val morphSpring = iosSpring<Float>(response = AAMotion.composerExpand.response, dampingRatio = AAMotion.composerExpand.dampingRatio)
    val morphDpSpring = iosSpring<Dp>(response = AAMotion.composerExpand.response, dampingRatio = AAMotion.composerExpand.dampingRatio)

    val expandProgress by animateFloatAsState(if (expanded) 1f else 0f, morphSpring, label = "composerExpand")
    val toolbarHeight by animateDpAsState(if (expanded) 44.dp else 0.dp, morphDpSpring, label = "toolbarHeight")
    val standalonePlusWidth by animateDpAsState(if (expanded) 0.dp else 57.dp, morphDpSpring, label = "plusWidth")

    val canAttemptSend = text.isNotBlank() || attachments.isNotEmpty()
    val canSendWhileStreaming = !disabled && (canQueue || canSteer)
    val showSendButton = !running || ((canAttemptSend || sending || uploading) && canSendWhileStreaming)
    val showStopButton = running && !showSendButton
    val canExecuteSend = !disabled && canAttemptSend && !sending && !uploading
    val canReferenceDeviceFile = state != null && !deviceId.isNullOrBlank() && !disabled

    val activeSlashCommands = remember(expanded, text, commands, slashMenuForced) {
        if (!expanded || commands.isEmpty()) emptyList()
        else {
            val q = SlashCommandMatcher.activeQuery(text)
            when {
                q != null -> SlashCommandMatcher.filter(commands, q)
                slashMenuForced -> SlashCommandMatcher.filter(commands, "")
                else -> emptyList()
            }
        }
    }

    val activeMention = remember(expanded, text) {
        if (!expanded) null else FileMentionMatcher.activeMention(text)
    }
    LaunchedEffect(activeMention?.query) {
        val m = activeMention
        if (m == null) {
            mentionCandidates = emptyList()
        } else {
            delay(140L)
            mentionCandidates = onSearchWorkspaceFiles(m.query)
        }
    }

    val contextFraction = remember(usage) {
        val used = usage?.contextUsedTokens
        val limit = usage?.contextLimitTokens
        if (used != null && limit != null && limit > 0L) (used.toDouble() / limit.toDouble()).toFloat().coerceIn(0f, 1f) else null
    }
    val softChipFill = if (dark) Color.White.copy(alpha = 0.075f) else Color.Black.copy(alpha = 0.045f)

    fun submit(delivery: String) {
        if (!canExecuteSend) return
        val slash = SlashCommandMatcher.parseSubmission(text, commands)
        if (slash != null && slash.command.execution == "action" && attachments.isEmpty()) {
            text = ""
            slashMenuForced = false
            onExecuteSlashCommand(slash.command, slash.args)
            return
        }
        val outText = text
        val outAtts = attachments
        text = ""
        attachments = emptyList()
        slashMenuForced = false
        focusManager.clearFocus()
        onSend(outText, outAtts, delivery)
    }

    fun openInsertMenu(anchor: Rect) {
        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        val items = mutableListOf(
            MenuItem("照片图库", "Images") { onPickPhotos() },
            MenuItem("本地文件", "File") { onPickFiles() },
        )
        if (canReferenceDeviceFile) {
            items.add(
                MenuItem("引用设备文件", "Folder") {
                    focusManager.clearFocus()
                    deviceFilePickerOpen = true
                },
            )
        }
        if (commands.any { it.disabled != true }) {
            items.add(
                MenuItem("斜杠命令", "Terminal", divider = true) {
                    val trimmed = text.trim()
                    if (trimmed.isEmpty()) {
                        slashMenuForced = false
                        text = "/"
                    } else if (!trimmed.startsWith("/")) {
                        slashMenuForced = true
                    }
                },
            )
        }
        state?.activeMenu = MenuRequest(anchor = anchor, alignEnd = false, items = items)
    }

    fun openContextRingMenu(fraction: Float) {
        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        val pct = (fraction.coerceIn(0f, 1f) * 100f).roundToInt()
        val usedK = (usage?.contextUsedTokens ?: 0L) / 1000L
        val limitK = (usage?.contextLimitTokens ?: 0L) / 1000L
        val items = mutableListOf(
            MenuItem(
                title = "上下文已用 $pct% · ${usedK}k / ${limitK}k",
                symbol = "Info",
                enabled = false,
                action = {},
            ),
        )
        if (canCompact) {
            items.add(
                MenuItem("压缩上下文", "Shrink", divider = true) {
                    onCompactContext()
                },
            )
        }
        state?.activeMenu = MenuRequest(anchor = contextRingAnchor, alignEnd = true, items = items)
    }

    fun openDeliveryMenu() {
        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        val items = mutableListOf<MenuItem>()
        if (canQueue) {
            items.add(MenuItem("排队", "Clock") { submit("queue") })
        }
        if (canSteer) {
            items.add(MenuItem("立即引导", "Zap") { submit("steer") })
        }
        items.add(
            MenuItem("停止运行", "CircleStop", destructive = true, divider = items.isNotEmpty()) {
                onInterrupt()
            },
        )
        state?.activeMenu = MenuRequest(anchor = sendActionAnchor, alignEnd = true, items = items)
    }

    // Reserve collapsed trailing width matching `ChatComposer.swift:135-147`
    val collapsedBadgesWidth = remember(partition.mode, contextFraction) {
        val modeW = if (partition.mode != null) 30.dp else 0.dp
        val ringW = if (contextFraction != null) 30.dp else 0.dp
        val gap = if (partition.mode != null && contextFraction != null) 2.dp else 0.dp
        modeW + ringW + gap
    }
    val collapsedTrailingReserved = 7.dp + 34.dp + 8.dp + if (collapsedBadgesWidth > 0.dp) (collapsedBadgesWidth + 6.dp) else 0.dp

    Column(
        modifier = modifier
            .widthIn(max = 780.dp)
            .fillMaxWidth()
            .padding(horizontal = 14.dp)
            .claimTouches(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Floating `/` Slash Command Popover
        AnimatedVisibility(
            visible = activeSlashCommands.isNotEmpty(),
            enter = fadeIn(AAMotion.iosTween(160)) + slideInVertically(iosSpring(0.24f, 0.94f)) { it / 3 },
            exit = fadeOut(AAMotion.iosTween(120)) + slideOutVertically(AAMotion.iosTween(120)) { it / 3 },
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 200.dp)
                    .glass(continuousRect(22.dp))
                    .verticalScroll(rememberScrollState())
                    .padding(vertical = 6.dp),
            ) {
                for (cmd in activeSlashCommands.take(8)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                slashMenuForced = false
                                if (cmd.execution == "action") {
                                    text = ""
                                    onExecuteSlashCommand(cmd, null)
                                } else {
                                    text = "/${cmd.name} "
                                }
                            }
                            .padding(horizontal = 16.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AAText("/${cmd.name}", font = AAFonts.subheadline, weight = 600, color = c.label, mono = true)
                        (cmd.description ?: cmd.title)?.let { desc ->
                            AAText(
                                desc,
                                font = AAFonts.footnote,
                                color = c.controlSecondaryLabel,
                                align = TextAlign.End,
                                maxLines = 1,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }

        // Floating `@` File Mention Popover (`#1038`)
        AnimatedVisibility(
            visible = activeMention != null && mentionCandidates.isNotEmpty(),
            enter = fadeIn(AAMotion.iosTween(160)) + slideInVertically(iosSpring(0.24f, 0.94f)) { it / 3 },
            exit = fadeOut(AAMotion.iosTween(120)) + slideOutVertically(AAMotion.iosTween(120)) { it / 3 },
        ) {
            val m = activeMention
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 180.dp)
                    .glass(continuousRect(22.dp))
                    .verticalScroll(rememberScrollState())
                    .padding(vertical = 6.dp),
            ) {
                for (path in mentionCandidates.take(8)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .pressable(Press.Dim) {
                                if (m != null) {
                                    text = text.substring(0, m.startIndex) + text.substring(m.endIndex)
                                    attachments = attachments + LocalDraftAttachment(
                                        filename = path.substringAfterLast('/'),
                                        workspacePath = path,
                                    )
                                }
                            }
                            .padding(horizontal = 16.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AASymbol("FileCode", size = 15.dp, tint = c.controlSecondaryLabel)
                        AAText(path, font = AAFonts.footnote, color = c.label, mono = true, maxLines = 1, modifier = Modifier.weight(1f))
                    }
                }
            }
        }

        // Main Row: Standalone collapsed circular `[+]` (48dp + 9dp splitGap) + Morphing Liquid Glass Card
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Bottom,
        ) {
            if (standalonePlusWidth > 1.dp) {
                Box(
                    Modifier
                        .width(standalonePlusWidth)
                        .height(48.dp)
                        .graphicsLayer { alpha = (1f - expandProgress * 1.4f).coerceIn(0f, 1f) },
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Box(
                        Modifier
                            .size(48.dp)
                            .onGloballyPositioned { standalonePlusAnchor = it.boundsInRoot() }
                            .pressable(Press.Scale, enabled = !disabled && !sending && !uploading, label = "插入附件或命令") {
                                openInsertMenu(standalonePlusAnchor)
                            }
                            .glass(CircleShape, GlassKind.Regular),
                        contentAlignment = Alignment.Center,
                    ) {
                        AASymbol("Plus", size = 21.dp, tint = c.label.copy(alpha = 0.90f))
                    }
                }
            }

            // Morphing Liquid Glass Composer Surface (constant 24.dp corner radius prevents SDF reallocation)
            Box(
                Modifier
                    .weight(1f)
                    .glass(continuousRect(24.dp), exportTo = cardBackdrop),
            ) {
                Column(Modifier.fillMaxWidth()) {
                    // Rich 13dp Draft Attachment Strip (tappable to open `DraftAttachmentPreviewSheet`)
                    if (expanded && attachments.isNotEmpty()) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(start = 12.dp, end = 12.dp, top = 11.dp, bottom = 2.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            for (att in attachments) {
                                DraftAttachmentChip(
                                    attachment = att,
                                    onPreview = {
                                        focusManager.clearFocus()
                                        previewAttachment = att
                                    },
                                    onRemove = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        attachments = attachments.filterNot { it.id == att.id }
                                    },
                                )
                            }
                        }
                    }

                    // Row 1: Persistent Editor (exact `ChatControlMetrics` insets: 18dp top / 12dp w/atts / 22dp bottom)
                    val topPad by animateDpAsState(
                        targetValue = when {
                            !expanded -> 13.dp
                            attachments.isNotEmpty() -> 12.dp
                            else -> 18.dp
                        },
                        morphDpSpring,
                        label = "editorTopPad",
                    )
                    val bottomPad by animateDpAsState(
                        targetValue = if (expanded) 22.dp else 13.dp,
                        morphDpSpring,
                        label = "editorBottomPad",
                    )
                    val endPad by animateDpAsState(
                        targetValue = if (expanded) 16.dp else collapsedTrailingReserved,
                        morphDpSpring,
                        label = "editorEndPad",
                    )

                    Box(
                        Modifier
                            .fillMaxWidth()
                            .padding(start = 16.dp, end = endPad, top = topPad, bottom = bottomPad)
                            .heightIn(min = 22.dp, max = 140.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (text.isEmpty()) {
                            val activePlaceholder = if (disabled) disabledPlaceholder else placeholder
                            AAText(
                                text = activePlaceholder,
                                font = AAFonts.body,
                                color = c.controlSecondaryLabel,
                                maxLines = 1,
                            )
                        }
                        BasicTextField(
                            value = text,
                            onValueChange = {
                                text = it
                                if (slashMenuForced) slashMenuForced = false
                            },
                            enabled = !disabled,
                            textStyle = AAFonts.body.style(color = c.label),
                            cursorBrush = SolidColor(c.label),
                            modifier = Modifier
                                .fillMaxWidth()
                                .onFocusChanged {
                                    focused = it.isFocused
                                    if (!it.isFocused && slashMenuForced) slashMenuForced = false
                                },
                        )
                    }

                    // Row 2: Persistent Expanded Bottom Toolbar (`[+]` + concentric `[ (Shield) Model Thought ⌄ ]` + ContextRing)
                    if (toolbarHeight > 0.5.dp) {
                        OnGlass(cardBackdrop) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .height(toolbarHeight)
                                    .graphicsLayer { alpha = ((expandProgress - 0.15f) / 0.85f).coerceIn(0f, 1f) }
                                    .padding(start = 10.dp, end = 50.dp, bottom = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                // In-card circular `[+]` button (34dp)
                                Box(
                                    Modifier
                                        .size(34.dp)
                                        .onGloballyPositioned { expandedPlusAnchor = it.boundsInRoot() }
                                        .clip(CircleShape)
                                        .background(softChipFill)
                                        .pressable(Press.Scale, enabled = !disabled && !sending && !uploading, label = "插入附件或命令") {
                                            openInsertMenu(expandedPlusAnchor)
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    AASymbol("Plus", size = 18.dp, tint = c.label.copy(alpha = 0.88f))
                                }

                                // Middle Controls: Concentric shared-arc `[ (Permission) Model Thought ⌄ ]` + ContextRing
                                Row(
                                    Modifier.weight(1f),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    val mode = partition.mode
                                    val hasModel = partition.hasModelSheetContent
                                    val parts = partition.composerModelParts(agentLabel = agentLabel)

                                    Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                                        when {
                                            mode != null && hasModel && parts != null -> {
                                                val level = partition.activeModeLevel ?: ComposerModeLevel.ASK
                                                val circleFill = if (level.isElevatedWarning) {
                                                    c.orange.copy(alpha = if (dark) 0.18f else 0.11f)
                                                } else {
                                                    if (dark) Color.White.copy(alpha = 0.085f) else Color.White.copy(alpha = 0.88f)
                                                }
                                                Row(
                                                    Modifier
                                                        .height(34.dp)
                                                        .clip(RoundedCornerShape(50))
                                                        .background(softChipFill)
                                                        .pressable(Press.Dim, enabled = !sending) {
                                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                            focusManager.clearFocus()
                                                            optionsSheetOpen = true
                                                        },
                                                    verticalAlignment = Alignment.CenterVertically,
                                                ) {
                                                    // Flush left 34dp concentric Permission circle badge (zero gap!)
                                                    Box(
                                                        Modifier
                                                            .size(34.dp)
                                                            .clip(CircleShape)
                                                            .background(circleFill),
                                                        contentAlignment = Alignment.Center,
                                                    ) {
                                                        AASymbol(
                                                            level.symbolName,
                                                            size = 16.dp,
                                                            tint = if (level.isElevatedWarning) c.orange else c.label.copy(alpha = 0.82f),
                                                        )
                                                    }
                                                    Row(
                                                        Modifier.padding(start = 9.dp, end = 12.dp),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                                    ) {
                                                        AAText(
                                                            parts.first,
                                                            font = AAFonts.callout,
                                                            weight = 500,
                                                            color = c.label,
                                                            maxLines = 1,
                                                            modifier = Modifier.weight(1f, fill = false),
                                                        )
                                                        parts.second?.takeIf { it.isNotBlank() }?.let { thought ->
                                                            AAText(thought, font = AAFonts.callout, color = c.controlSecondaryLabel, maxLines = 1)
                                                        }
                                                        AASymbol("ChevronDown", size = 12.dp, tint = c.controlSecondaryLabel)
                                                    }
                                                }
                                            }

                                            hasModel && parts != null -> {
                                                Row(
                                                    Modifier
                                                        .height(34.dp)
                                                        .clip(RoundedCornerShape(50))
                                                        .background(softChipFill)
                                                        .pressable(Press.Dim, enabled = !sending) {
                                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                            focusManager.clearFocus()
                                                            optionsSheetOpen = true
                                                        }
                                                        .padding(start = 13.dp, end = 10.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                                ) {
                                                    AAText(
                                                        parts.first,
                                                        font = AAFonts.callout,
                                                        weight = 500,
                                                        color = c.label,
                                                        maxLines = 1,
                                                        modifier = Modifier.weight(1f, fill = false),
                                                    )
                                                    parts.second?.takeIf { it.isNotBlank() }?.let { thought ->
                                                        AAText(thought, font = AAFonts.callout, color = c.controlSecondaryLabel, maxLines = 1)
                                                    }
                                                    AASymbol("ChevronDown", size = 12.dp, tint = c.controlSecondaryLabel)
                                                }
                                            }

                                            mode != null -> {
                                                val level = partition.activeModeLevel ?: ComposerModeLevel.ASK
                                                Box(
                                                    Modifier
                                                        .size(34.dp)
                                                        .clip(CircleShape)
                                                        .background(
                                                            if (level.isElevatedWarning) c.orange.copy(alpha = if (dark) 0.18f else 0.11f) else softChipFill,
                                                        )
                                                        .pressable(Press.Scale, enabled = !sending, label = mode.label) {
                                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                            focusManager.clearFocus()
                                                            optionsSheetOpen = true
                                                        },
                                                    contentAlignment = Alignment.Center,
                                                ) {
                                                    AASymbol(
                                                        level.symbolName,
                                                        size = 16.dp,
                                                        tint = if (level.isElevatedWarning) c.orange else c.label.copy(alpha = 0.82f),
                                                    )
                                                }
                                            }

                                            else -> {
                                                AAText(
                                                    agentLabel,
                                                    font = AAFonts.subheadline,
                                                    color = c.controlSecondaryLabel,
                                                    maxLines = 1,
                                                    modifier = Modifier.padding(start = 4.dp),
                                                )
                                            }
                                        }
                                    }

                                    if (contextFraction != null) {
                                        ContextRingButton(
                                            fraction = contextFraction,
                                            modifier = Modifier.onGloballyPositioned { contextRingAnchor = it.boundsInRoot() },
                                            onClick = { openContextRingMenu(contextFraction) },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // Trailing Cluster pinned to bottom-end: collapsed [Permission + ContextRing] + 34dp Send/Stop circle
                val actionBottomPad by animateDpAsState(if (expanded) 10.dp else 7.dp, morphDpSpring, label = "actionBottom")
                val actionEndPad by animateDpAsState(if (expanded) 10.dp else 7.dp, morphDpSpring, label = "actionEnd")
                OnGlass(cardBackdrop) {
                    Row(
                        Modifier
                            .align(Alignment.BottomEnd)
                            .padding(end = actionEndPad, bottom = actionBottomPad),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(if (expanded) 0.dp else 6.dp),
                    ) {
                        // Resting-state quick status indicators (`ChatComposer.swift:632-646`)
                        if (!expanded && collapsedBadgesWidth > 0.dp) {
                            Row(
                                Modifier.graphicsLayer { alpha = (1f - expandProgress * 1.6f).coerceIn(0f, 1f) },
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                partition.mode?.let { mode ->
                                    val level = partition.activeModeLevel ?: ComposerModeLevel.ASK
                                    Box(
                                        Modifier
                                            .size(width = 30.dp, height = 34.dp)
                                            .pressable(Press.Dim, enabled = !sending, label = mode.label) {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                optionsSheetOpen = true
                                            },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        AASymbol(
                                            level.symbolName,
                                            size = 17.dp,
                                            tint = if (level.isElevatedWarning) c.orange else c.controlSecondaryLabel,
                                        )
                                    }
                                }
                                if (contextFraction != null) {
                                    ContextRingButton(
                                        fraction = contextFraction,
                                        onClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            optionsSheetOpen = true
                                        },
                                    )
                                }
                            }
                        }

                        // 34dp Pure-Circle Send / Stop Action Button
                        Box(Modifier.onGloballyPositioned { sendActionAnchor = it.boundsInRoot() }) {
                            if (sending || uploading) {
                                Box(
                                    Modifier
                                        .size(34.dp)
                                        .clip(CircleShape)
                                        .background(c.primaryControlBackground),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    AASpinner(15.dp, color = c.primaryControlForeground)
                                }
                            } else if (showStopButton) {
                                // 1:1 iOS `ChatComposer.swift:654-668`: exact 11.5×11.5pt continuous rounded square (r=2.5pt)
                                Box(
                                    Modifier
                                        .size(34.dp)
                                        .clip(CircleShape)
                                        .background(c.primaryControlBackground)
                                        .pressable(Press.Scale, label = "停止生成") {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            onInterrupt()
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Box(
                                        Modifier
                                            .size(11.5.dp)
                                            .clip(continuousRect(2.5.dp))
                                            .background(c.primaryControlForeground),
                                    )
                                }
                            } else {
                                // 1:1 iOS `ChatComposer.swift:688-692`: compositingGroup-style unified opacity when disabled
                                Box(
                                    Modifier
                                        .size(34.dp)
                                        .graphicsLayer { alpha = if (canExecuteSend) 1f else 0.38f }
                                        .clip(CircleShape)
                                        .background(c.primaryControlBackground)
                                        .combinedClickable(
                                            interactionSource = remember { MutableInteractionSource() },
                                            indication = null,
                                            enabled = canExecuteSend,
                                            onClick = {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                submit(if (running) "queue" else "auto")
                                            },
                                            onLongClick = {
                                                if (running && canExecuteSend) {
                                                    openDeliveryMenu()
                                                }
                                            },
                                        ),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    AASymbol("ArrowUp", size = 18.dp, tint = c.primaryControlForeground)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 1:1 Unified `ModelAndThinkingSheet` (Model / Effort Slider / Permission / Subscription Usage / Context / Rest)
    ModelAndThinkingSheet(
        visible = optionsSheetOpen,
        partition = partition,
        usage = usage,
        deviceId = deviceId,
        agentId = agentId,
        agentLabel = agentLabel,
        state = state,
        canCompact = canCompact,
        onUpdateSelection = onUpdateSelection,
        onCompactContext = {
            optionsSheetOpen = false
            onCompactContext()
        },
        onDismiss = { optionsSheetOpen = false },
    )

    // 1:1 Native Workspace File Picker (`引用设备文件`)
    if (state != null && !deviceId.isNullOrBlank()) {
        DeviceFilePickerSheet(
            visible = deviceFilePickerOpen,
            deviceId = deviceId,
            initialPath = cwd.orEmpty(),
            state = state,
            onPickFile = { path, filename, sizeBytes ->
                attachments = attachments + LocalDraftAttachment(
                    filename = filename,
                    workspacePath = path,
                    sizeBytes = sizeBytes,
                )
            },
            onDismiss = { deviceFilePickerOpen = false },
        )
    }

    // 1:1 Draft Attachment Preview Sheet
    DraftAttachmentPreviewSheet(
        attachment = previewAttachment,
        onRemove = {
            val targetId = previewAttachment?.id
            if (targetId != null) {
                attachments = attachments.filterNot { it.id == targetId }
            }
        },
        onDismiss = { previewAttachment = null },
    )
}

@Composable
private fun DraftAttachmentChip(
    attachment: LocalDraftAttachment,
    onPreview: () -> Unit,
    onRemove: () -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val isWorkspaceRef = !attachment.workspacePath.isNullOrBlank()
    val isImage = attachment.mimeType?.startsWith("image/") == true
    val viaCloudDrive = !isWorkspaceRef && attachment.sizeBytes > 10L * 1024L * 1024L
    val thumb = remember(attachment.id) {
        if (isImage && attachment.bytes != null) {
            runCatching {
                val opts = BitmapFactory.Options().apply { inSampleSize = 4 }
                BitmapFactory.decodeByteArray(attachment.bytes, 0, attachment.bytes.size, opts)?.asImageBitmap()
            }.getOrNull()
        } else null
    }
    val chipBg = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.05f)
    val chipBorder = c.separator.copy(alpha = 0.75f)
    val shape = continuousRect(13.dp)

    Row(
        Modifier
            .clip(shape)
            .background(chipBg)
            .border(0.5.dp, chipBorder, shape)
            .padding(start = 7.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Row(
            Modifier.pressable(Press.Dim, label = "预览附件 ${attachment.filename}", onClick = onPreview),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            if (thumb != null) {
                Image(
                    bitmap = thumb,
                    contentDescription = attachment.filename,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.size(26.dp).clip(continuousRect(7.dp)),
                )
            } else {
                Box(
                    Modifier
                        .size(24.dp)
                        .clip(continuousRect(7.dp))
                        .background(c.groupedFill),
                    contentAlignment = Alignment.Center,
                ) {
                    AASymbol(
                        if (isWorkspaceRef) "Folder" else fileSymbolForName(attachment.filename),
                        size = 15.dp,
                        tint = c.controlSecondaryLabel,
                    )
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                AAText(
                    attachment.filename,
                    font = AAFonts.caption,
                    weight = 500,
                    color = c.label,
                    maxLines = 1,
                    modifier = Modifier.widthIn(max = 140.dp),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (viaCloudDrive) {
                        AASymbol("Cloud", size = 10.dp, tint = c.controlSecondaryLabel)
                    }
                    AAText(
                        if (attachment.sizeBytes > 0L) formatFileSize(attachment.sizeBytes) else if (isWorkspaceRef) "工作区引用" else "附件",
                        font = AAFonts.caption2,
                        color = c.controlSecondaryLabel,
                        maxLines = 1,
                    )
                }
            }
        }

        Box(
            Modifier
                .size(22.dp)
                .clip(CircleShape)
                .pressable(Press.Dim, label = "移除附件 ${attachment.filename}", onClick = onRemove),
            contentAlignment = Alignment.Center,
        ) {
            AASymbol("X", size = 12.dp, tint = c.controlSecondaryLabel)
        }
    }
}

@Composable
private fun ContextRingButton(
    fraction: Float,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = AA.colors
    // 1:1 iOS `ContextRing.swift`: 16pt diameter, 1.8pt stroke, 0.28 secondary track, orange > 0.8 else primary
    val ringColor = if (fraction > 0.8f) c.orange else c.label
    Box(
        modifier
            .size(width = 30.dp, height = 34.dp)
            .clip(CircleShape)
            .pressable(Press.Scale, label = "上下文用量", onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(16.dp)) {
            val stroke = 1.8.dp.toPx()
            val inset = stroke / 2f
            val d = size.minDimension - stroke
            drawArc(
                color = c.secondaryLabel.copy(alpha = 0.28f),
                startAngle = 0f,
                sweepAngle = 360f,
                useCenter = false,
                topLeft = Offset(inset, inset),
                size = Size(d, d),
                style = Stroke(stroke, cap = StrokeCap.Round),
            )
            drawArc(
                color = ringColor,
                startAngle = -90f,
                sweepAngle = (fraction * 360f).coerceIn(8f, 360f),
                useCenter = false,
                topLeft = Offset(inset, inset),
                size = Size(d, d),
                style = Stroke(stroke, cap = StrokeCap.Round),
            )
        }
    }
}
