package dev.agentsanywhere.v3.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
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
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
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
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassKind
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.OnGlass
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.iosSpring
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import kotlinx.coroutines.delay

/**
 * 1:1 Android counterpart to iOS `ChatComposer.swift` + `ChatControlMetrics.swift` (Plan B):
 * - **Resting (unfocused & empty)**: standalone `48.dp` circular Liquid Glass `[+]` + `9.dp` gap
 *   + single-line `48.dp` Liquid Glass capsule (`continuousRect(24.dp)`) with unified CJK/Latin
 *   baseline height and trailing `34.dp` Send/Stop circle.
 * - **Expanded (focused, non-empty, or with attachments)**: critically-damped iOS keyboard spring
 *   (`response = 0.30, dampingRatio = 1.0`) morphs smoothly into a unified `14.dp`-inset card with
 *   the SAME `24.dp` corner radius so the Liquid Glass mask never pops mid-morph; bottom toolbar
 *   stays persistently mounted (`height` / `alpha` animated, ZERO node teardown) for 120Hz fluidity.
 * - Floating `/` slash-command popover + `@` workspace file mention picker + `OptionsSheet`
 *   (Model / Effort / Permission / Overflow toggles / ContextRing / Compact).
 * - Losslessly consumes [recalledDraft] (restoring both text and attachment chips from QueuedBar).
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
    var optionsSheetOpen by remember { mutableStateOf(false) }
    var insertSheetOpen by remember { mutableStateOf(false) }
    var deliveryMenuOpen by remember { mutableStateOf(false) }
    var mentionCandidates by remember { mutableStateOf<List<String>>(emptyList()) }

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
    val morphSpring = iosSpring<Float>(response = 0.30f, dampingRatio = 1.0f)
    val morphDpSpring = iosSpring<Dp>(response = 0.30f, dampingRatio = 1.0f)

    val expandProgress by animateFloatAsState(if (expanded) 1f else 0f, morphSpring, label = "composerExpand")
    val toolbarHeight by animateDpAsState(if (expanded) 44.dp else 0.dp, morphDpSpring, label = "toolbarHeight")
    val standalonePlusWidth by animateDpAsState(if (expanded) 0.dp else 57.dp, morphDpSpring, label = "plusWidth")

    val canAttemptSend = text.isNotBlank() || attachments.isNotEmpty()
    val canSendWhileStreaming = !disabled && (canQueue || canSteer)
    val showSendButton = !running || ((canAttemptSend || sending || uploading) && canSendWhileStreaming)
    val showStopButton = running && !showSendButton
    val canExecuteSend = !disabled && canAttemptSend && !sending && !uploading

    val activeSlashCommands = remember(expanded, text, commands) {
        if (!expanded || commands.isEmpty()) emptyList()
        else SlashCommandMatcher.activeQuery(text)?.let { q -> SlashCommandMatcher.filter(commands, q) }.orEmpty()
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
    val softChipFill = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.055f)

    fun submit(delivery: String) {
        if (!canExecuteSend) return
        val slash = SlashCommandMatcher.parseSubmission(text, commands)
        if (slash != null && slash.command.execution == "action" && attachments.isEmpty()) {
            text = ""
            onExecuteSlashCommand(slash.command, slash.args)
            return
        }
        val outText = text
        val outAtts = attachments
        text = ""
        attachments = emptyList()
        focusManager.clearFocus()
        onSend(outText, outAtts, delivery)
    }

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
            enter = fadeIn() + slideInVertically { it / 3 },
            exit = fadeOut() + slideOutVertically { it / 3 },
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
                            AAText(desc, font = AAFonts.footnote, color = c.controlSecondaryLabel, maxLines = 1, modifier = Modifier.weight(1f))
                        }
                    }
                }
            }
        }

        // Floating `@` File Mention Popover (`#1038`)
        AnimatedVisibility(
            visible = activeMention != null && mentionCandidates.isNotEmpty(),
            enter = fadeIn() + slideInVertically { it / 3 },
            exit = fadeOut() + slideOutVertically { it / 3 },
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

        // Main Row: Standalone collapsed circular `[+]` + Morphing Liquid Glass Composer Capsule/Card
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Bottom,
        ) {
            // Standalone `[+]` circle (shrinks cleanly to 0dp as card expands, zero flicker)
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
                            .pressable(Press.Scale, enabled = !disabled, label = "添加附件") { insertSheetOpen = true }
                            .glass(CircleShape, GlassKind.Button),
                        contentAlignment = Alignment.Center,
                    ) {
                        AASymbol("Plus", size = 20.dp, tint = c.label)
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
                    // Draft Attachment Chips Tray (shown when expanded with attachments)
                    if (expanded && attachments.isNotEmpty()) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(start = 14.dp, end = 14.dp, top = 12.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            for (att in attachments) {
                                Row(
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(softChipFill)
                                        .padding(start = 10.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    AASymbol(
                                        if (att.workspacePath != null) "FileCode" else if (att.mimeType?.startsWith("image/") == true) "Image" else "File",
                                        size = 13.dp,
                                        tint = c.controlSecondaryLabel,
                                    )
                                    AAText(att.filename, font = AAFonts.caption, color = c.label, maxLines = 1)
                                    Box(
                                        Modifier
                                            .size(20.dp)
                                            .clip(CircleShape)
                                            .pressable(Press.Dim, label = "移除附件") {
                                                attachments = attachments.filterNot { it.id == att.id }
                                            },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        AASymbol("X", size = 11.dp, tint = c.controlSecondaryLabel)
                                    }
                                }
                            }
                        }
                    }

                    // Row 1: Persistent Editor (never unmounts across collapse ↔ expand morph!)
                    val topPad by animateDpAsState(
                        targetValue = when {
                            !expanded -> 13.dp
                            attachments.isNotEmpty() -> 10.dp
                            else -> 16.dp
                        },
                        morphDpSpring,
                        label = "editorTopPad",
                    )
                    val bottomPad by animateDpAsState(
                        targetValue = if (expanded) 16.dp else 13.dp,
                        morphDpSpring,
                        label = "editorBottomPad",
                    )
                    val endPad by animateDpAsState(
                        targetValue = if (expanded) 16.dp else 54.dp,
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
                            val placeholder = when {
                                disabled -> "设备离线"
                                else -> "$agentLabel…"
                            }
                            AAText(
                                text = placeholder,
                                font = AAFonts.body,
                                color = c.controlSecondaryLabel,
                                maxLines = 1,
                            )
                        }
                        BasicTextField(
                            value = text,
                            onValueChange = { text = it },
                            enabled = !disabled,
                            textStyle = AAFonts.body.style(color = c.label),
                            cursorBrush = SolidColor(c.label),
                            modifier = Modifier
                                .fillMaxWidth()
                                .onFocusChanged { focused = it.isFocused },
                        )
                    }

                    // Row 2: Persistent Expanded Bottom Toolbar (height 0 -> 44dp, alpha 0 -> 1, ZERO teardown!)
                    if (toolbarHeight > 0.5.dp) {
                        OnGlass(cardBackdrop) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .height(toolbarHeight)
                                    .graphicsLayer { alpha = ((expandProgress - 0.15f) / 0.85f).coerceIn(0f, 1f) }
                                    .padding(start = 10.dp, end = 52.dp, bottom = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                // In-card circular `[+]` button (34dp)
                                Box(
                                    Modifier
                                        .size(34.dp)
                                        .clip(CircleShape)
                                        .background(softChipFill)
                                        .pressable(Press.Scale, enabled = !disabled, label = "添加附件") { insertSheetOpen = true },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    AASymbol("Plus", size = 18.dp, tint = c.label)
                                }

                                // Model · Thinking + Permission mode chips
                                Row(
                                    Modifier
                                        .weight(1f)
                                        .horizontalScroll(rememberScrollState()),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    partition.composerModelParts(agentLabel = agentLabel)?.let { (modelText, thoughtText) ->
                                        Row(
                                            Modifier
                                                .height(34.dp)
                                                .clip(RoundedCornerShape(50))
                                                .background(softChipFill)
                                                .pressable(Press.Dim, enabled = !disabled) {
                                                    focusManager.clearFocus()
                                                    optionsSheetOpen = true
                                                }
                                                .padding(horizontal = 11.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        ) {
                                            AAText(modelText, font = AAFonts.footnote, weight = 500, color = c.label, maxLines = 1)
                                            if (!thoughtText.isNullOrBlank()) {
                                                AAText("· $thoughtText", font = AAFonts.caption, color = c.controlSecondaryLabel, maxLines = 1)
                                            }
                                            AASymbol("ChevronDown", size = 12.dp, tint = c.controlSecondaryLabel)
                                        }
                                    }

                                    partition.mode?.let { modeSel ->
                                        val level = partition.activeModeLevel ?: ComposerModeLevel.ASK
                                        Box(
                                            Modifier
                                                .size(34.dp)
                                                .clip(CircleShape)
                                                .background(
                                                    if (level.isElevatedWarning) c.orange.copy(alpha = 0.16f) else softChipFill,
                                                )
                                                .pressable(Press.Scale, enabled = !disabled, label = modeSel.label) {
                                                    focusManager.clearFocus()
                                                    optionsSheetOpen = true
                                                },
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            AASymbol(
                                                level.symbolName,
                                                size = 15.dp,
                                                tint = if (level.isElevatedWarning) c.orange else c.controlSecondaryLabel,
                                            )
                                        }
                                    }

                                    if (contextFraction != null) {
                                        ContextRingButton(
                                            fraction = contextFraction,
                                            onClick = {
                                                focusManager.clearFocus()
                                                optionsSheetOpen = true
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                // Trailing 34dp Pure-Circle Action Button pinned to bottom-end (aligned with collapsed AND expanded states!)
                val actionBottomPad by animateDpAsState(if (expanded) 10.dp else 7.dp, morphDpSpring, label = "actionBottom")
                val actionEndPad by animateDpAsState(if (expanded) 10.dp else 7.dp, morphDpSpring, label = "actionEnd")
                OnGlass(cardBackdrop) {
                    Box(
                        Modifier
                            .align(Alignment.BottomEnd)
                            .padding(end = actionEndPad, bottom = actionBottomPad),
                    ) {
                        if (sending || uploading) {
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .glass(CircleShape, GlassKind.Button),
                                contentAlignment = Alignment.Center,
                            ) {
                                AASpinner(15.dp, color = c.label)
                            }
                        } else if (showStopButton) {
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .pressable(Press.Scale, label = "停止生成") {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        onInterrupt()
                                    }
                                    .glass(CircleShape, GlassKind.Prominent),
                                contentAlignment = Alignment.Center,
                            ) {
                                AASymbol("SquareFill", size = 12.dp, tint = c.primaryControlForeground)
                            }
                        } else {
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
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
                                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                deliveryMenuOpen = true
                                            }
                                        },
                                    )
                                    .glass(CircleShape, if (canExecuteSend) GlassKind.Prominent else GlassKind.Button),
                                contentAlignment = Alignment.Center,
                            ) {
                                AASymbol(
                                    "ArrowUp",
                                    size = 17.dp,
                                    tint = if (canExecuteSend) c.primaryControlForeground else c.secondaryLabel,
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    // Insert Attachment Sheet (lazy permission / system picker ONLY on tap!)
    AASheet(visible = insertSheetOpen, onDismiss = { insertSheetOpen = false }, allowsLarge = false) {
        SheetHeader(title = "添加内容") { insertSheetOpen = false }
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            QueueMenuOptionRow("选择照片", "Images", destructive = false) {
                insertSheetOpen = false
                onPickPhotos()
            }
            QueueMenuOptionRow("选择文件", "FileUp", destructive = false) {
                insertSheetOpen = false
                onPickFiles()
            }
            QueueMenuOptionRow("引用工作区文件 (@)", "FileCode", destructive = false) {
                insertSheetOpen = false
                text = if (text.isEmpty() || text.endsWith(" ")) "$text@" else "$text @"
            }
        }
    }

    // Streaming Long-Press Send Delivery Sheet (`立即插话` / `加入排队` / `停止生成`)
    AASheet(visible = deliveryMenuOpen, onDismiss = { deliveryMenuOpen = false }, allowsLarge = false) {
        SheetHeader(title = "发送方式") { deliveryMenuOpen = false }
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (canSteer) {
                QueueMenuOptionRow("立即插话发送", "Zap", destructive = false) {
                    deliveryMenuOpen = false
                    submit("steer")
                }
            }
            if (canQueue) {
                QueueMenuOptionRow("加入等待队列", "Clock", destructive = false) {
                    deliveryMenuOpen = false
                    submit("queue")
                }
            }
            QueueMenuOptionRow("停止当前生成", "CircleStop", destructive = true) {
                deliveryMenuOpen = false
                onInterrupt()
            }
        }
    }

    // Model & Thinking / Permission / Context Options Sheet (aligned with iOS `ModelAndThinkingSheet.swift`)
    ComposerOptionsSheet(
        visible = optionsSheetOpen,
        partition = partition,
        usage = usage,
        canCompact = canCompact,
        onUpdateSelection = onUpdateSelection,
        onCompactContext = {
            optionsSheetOpen = false
            onCompactContext()
        },
        onDismiss = { optionsSheetOpen = false },
    )
}

@Composable
private fun ContextRingButton(fraction: Float, onClick: () -> Unit) {
    val c = AA.colors
    val ringColor = when {
        fraction >= 0.85f -> c.red
        fraction >= 0.65f -> c.orange
        else -> c.label
    }
    Box(
        Modifier
            .size(30.dp)
            .clip(CircleShape)
            .pressable(Press.Scale, label = "上下文用量", onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(18.dp)) {
            val stroke = 2.2.dp.toPx()
            val inset = stroke / 2f
            val d = size.minDimension - stroke
            drawArc(
                color = c.separator.copy(alpha = 0.35f),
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

@Composable
private fun ComposerOptionsSheet(
    visible: Boolean,
    partition: ComposerSelectionPartition,
    usage: AapUsageSummary?,
    canCompact: Boolean,
    onUpdateSelection: (String, AapSelectionUpdate) -> Unit,
    onCompactContext: () -> Unit,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true) {
        val c = AA.colors
        SheetHeader(title = "会话配置") { onDismiss() }
        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Context usage card
            val used = usage?.contextUsedTokens
            val limit = usage?.contextLimitTokens
            if (used != null && limit != null && limit > 0L) {
                val pct = ((used.toDouble() / limit.toDouble()) * 100.0).toInt().coerceIn(0, 100)
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(20.dp))
                        .background(c.sheetCard)
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        AAText("上下文用量", font = AAFonts.subheadline, weight = 600, color = c.label)
                        AAText("${used / 1000}k / ${limit / 1000}k ($pct%)", font = AAFonts.footnote, color = c.secondaryLabel, mono = true)
                    }
                    if (canCompact) {
                        GlassButton(
                            title = "压缩上下文",
                            symbol = "Archive",
                            height = 40.dp,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = onCompactContext,
                        )
                    }
                }
            }

            // Selections: Model, Thinking Effort, Permission Mode, Overflow
            val ordered = listOfNotNull(partition.model, partition.thought, partition.mode) + partition.rest
            for (sel in ordered) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(20.dp))
                        .background(c.sheetCard)
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (sel.kind == "toggle") {
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            AAText(sel.label, font = AAFonts.subheadline, weight = 500, color = c.label)
                            AASwitch(checked = sel.boolValue == true) { checked ->
                                onUpdateSelection(sel.id, AapSelectionUpdate.Toggle(checked))
                            }
                        }
                    } else {
                        AAText(sel.label, font = AAFonts.footnote, weight = 600, color = c.secondaryLabel)
                        val curVal = ComposerSelectionPartition.currentStringValue(sel)
                        for (opt in sel.options.orEmpty()) {
                            val active = opt.value == curVal
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(12.dp))
                                    .background(if (active) c.groupedFill else Color.Transparent)
                                    .pressable(Press.Dim) {
                                        onUpdateSelection(sel.id, AapSelectionUpdate.Text(opt.value))
                                    }
                                    .padding(horizontal = 10.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    AAText(opt.label, font = AAFonts.subheadline, weight = if (active) 600 else 400, color = c.label)
                                    opt.description?.takeIf { it.isNotBlank() }?.let {
                                        AAText(it, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 2)
                                    }
                                }
                                if (active) AASymbol("Check", size = 16.dp, tint = c.label)
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun QueueMenuOptionRow(
    title: String,
    symbol: String,
    destructive: Boolean,
    onClick: () -> Unit,
) {
    val c = AA.colors
    val tint = if (destructive) c.red else c.label
    Row(
        Modifier
            .fillMaxWidth()
            .height(48.dp)
            .clip(continuousRect(14.dp))
            .background(c.sheetCard)
            .pressable(Press.Dim, onClick = onClick)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        AAText(title, font = AAFonts.body, color = tint)
        AASymbol(symbol, size = 18.dp, tint = if (destructive) c.red else c.secondaryLabel)
    }
}
