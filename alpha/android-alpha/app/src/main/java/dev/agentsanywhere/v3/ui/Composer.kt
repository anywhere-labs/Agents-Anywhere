package dev.agentsanywhere.v3.ui

import android.content.Context
import android.graphics.BitmapFactory
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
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
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.LocalDraftAttachment
import dev.agentsanywhere.v3.PendingRestoredDraft
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapUsageSummary
import dev.agentsanywhere.v3.core.composer.AtTriggerMatch
import dev.agentsanywhere.v3.core.composer.CompilePromptContext
import dev.agentsanywhere.v3.core.composer.ComposerMention
import dev.agentsanywhere.v3.core.composer.ComposerMentions
import dev.agentsanywhere.v3.core.composer.ComposerModeLevel
import dev.agentsanywhere.v3.core.composer.ComposerPlaceholderPolicy
import dev.agentsanywhere.v3.core.composer.ComposerSegment
import dev.agentsanywhere.v3.core.composer.ComposerSelectionPartition
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SlashCommandMatcher
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.GlassStyle
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.MenuItem
import dev.anywherelabs.uikit.MenuRequest
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import dev.agentsanywhere.v3.design.resolveUiFontFamily
import dev.anywherelabs.uikit.style
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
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
    canEditSelections: Boolean = true,
    selections: List<AapSelection>,
    commands: List<AapCommand>,
    usage: AapUsageSummary?,
    recalledDraft: RecalledQueuedDraft?,
    onConsumeRecalledDraft: () -> Unit,
    pickedAttachments: List<LocalDraftAttachment> = emptyList(),
    onConsumePickedAttachments: () -> Unit = {},
    onSend: (text: String, attachments: List<LocalDraftAttachment>, delivery: String) -> Unit,
    onBeforeSend: () -> Unit = {},
    onSendWithRestore: ((text: String, attachments: List<LocalDraftAttachment>, delivery: String, restoreDraft: PendingRestoredDraft) -> Unit)? = null,
    onInterrupt: () -> Unit,
    onPickPhotos: () -> Unit,
    onPickFiles: () -> Unit,
    onSearchWorkspaceFiles: suspend (query: String) -> List<String>,
    onUpdateSelection: (selectionId: String, update: AapSelectionUpdate) -> Unit,
    onExecuteSlashCommand: (AapCommand, args: String?) -> Unit,
    onCompactContext: () -> Unit,
    state: AppState? = null,
    deviceId: String? = null,
    sessionId: String? = null,
    agentId: String? = null,
    cwd: String? = null,
    draftKey: String? = null,
    placeholderCandidates: List<String> = ComposerPlaceholderPolicy.readyCandidates(agentLabel),
    disabledPlaceholder: String = "设备离线",
    onFloatingPopoverHeightDp: ((Float) -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val ctx = LocalContext.current
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current
    val focusManager = LocalFocusManager.current

    val draftPrefs = remember(ctx) { ctx.getSharedPreferences("aa.v3.drafts", Context.MODE_PRIVATE) }
    val initialDraft = remember(draftKey) {
        if (draftKey.isNullOrBlank()) null
        else {
            val raw = draftPrefs.getString(draftKey, "").orEmpty()
            if (raw.isEmpty()) null else ComposerMentions.tokenTextFromSegments(ComposerMentions.decodeComposerDraft(raw))
        }
    }
    var textValue by remember(draftKey) {
        mutableStateOf(
            TextFieldValue(
                text = initialDraft?.text.orEmpty(),
                selection = TextRange(initialDraft?.caret ?: 0),
            ),
        )
    }
    var mentions by remember(draftKey) { mutableStateOf(initialDraft?.mentions.orEmpty()) }
    var attachments by remember { mutableStateOf<List<LocalDraftAttachment>>(emptyList()) }
    var focused by remember { mutableStateOf(false) }
    var slashMenuForced by remember { mutableStateOf(false) }
    var optionsSheetOpen by remember { mutableStateOf(false) }
    var deviceFilePickerOpen by remember { mutableStateOf(false) }
    var mentionSheetOpen by remember { mutableStateOf(false) }
    var previewAttachment by remember { mutableStateOf<LocalDraftAttachment?>(null) }

    var standalonePlusAnchor by remember { mutableStateOf(Rect.Zero) }
    var expandedPlusAnchor by remember { mutableStateOf(Rect.Zero) }
    var contextRingAnchor by remember { mutableStateOf(Rect.Zero) }
    var sendActionAnchor by remember { mutableStateOf(Rect.Zero) }

    val isComposing = textValue.composition != null

    // Persist structured draft (plain-text & v1 mention envelope compatible) per conversation/new-session.
    // Skip while IME is composing so Pinyin/CJK composition never triggers disk serialization churn.
    LaunchedEffect(draftKey, textValue.text, isComposing, mentions) {
        if (draftKey.isNullOrBlank() || isComposing) return@LaunchedEffect
        delay(220L)
        val encoded = ComposerMentions.encodeComposerDraft(
            ComposerMentions.segmentsFromTokenText(textValue.text, mentions),
        )
        if (encoded.isEmpty()) {
            draftPrefs.edit().remove(draftKey).apply()
        } else {
            draftPrefs.edit().putString(draftKey, encoded).apply()
        }
    }

    // Stage newly picked photos/files as draft chips so user can type alongside them before sending
    LaunchedEffect(pickedAttachments) {
        if (pickedAttachments.isNotEmpty()) {
            attachments = attachments + pickedAttachments
            onConsumePickedAttachments()
        }
    }

    // Lossless recall of queued message (text + @ mentions + attachments) back into Composer (`6a2e873cd`)
    LaunchedEffect(recalledDraft) {
        val recalled = recalledDraft ?: return@LaunchedEffect
        if (recalled.text.isNotEmpty()) {
            val baseSegments = ComposerMentions.segmentsFromTokenText(textValue.text, mentions)
            val merged = ComposerMentions.appendPromptToSegments(baseSegments, recalled.text)
            val tokenized = ComposerMentions.tokenTextFromSegments(merged)
            mentions = tokenized.mentions
            textValue = TextFieldValue(tokenized.text, selection = TextRange(tokenized.caret))
        }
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

    // Restore optimistically cleared draft if upload or send RPC fails and user hasn't typed anything new (iOS PR #1121).
    val pendingRestored = state?.pendingRestoredDraft
    LaunchedEffect(pendingRestored?.nonce, draftKey) {
        val restored = pendingRestored ?: return@LaunchedEffect
        if (!draftKey.isNullOrBlank() && restored.draftKey != draftKey) return@LaunchedEffect
        if (textValue.text.isEmpty() && mentions.isEmpty() && attachments.isEmpty()) {
            textValue = TextFieldValue(restored.text, selection = TextRange(restored.text.length))
            mentions = restored.mentions
            attachments = restored.attachments
        }
        state.pendingRestoredDraft = null
    }

    val currentSegments = remember(textValue.text, mentions) {
        ComposerMentions.segmentsFromTokenText(textValue.text, mentions)
    }
    val partition = remember(selections) { ComposerSelectionPartition.partition(selections) }
    val expanded = focused || textValue.text.isNotEmpty() || mentions.isNotEmpty() || attachments.isNotEmpty()
    val morphSpring = remember {
        iosSpring<Float>(response = 0.24f, dampingRatio = 0.96f, visibilityThreshold = 0.001f)
    }
    // Single Animatable read ONLY in `layout` / `graphicsLayer` phases so focusing/expanding/collapsing
    // the Composer triggers ZERO per-frame recompositions of this 1,300-line composable!
    val expandAnim = remember { Animatable(if (expanded) 1f else 0f) }
    LaunchedEffect(expanded) {
        expandAnim.animateTo(if (expanded) 1f else 0f, morphSpring)
    }
    val showStandalonePlus by remember { derivedStateOf { expandAnim.value < 0.985f } }
    val showExpandedToolbar by remember { derivedStateOf { expandAnim.value > 0.015f } }

    val canAttemptSend = ComposerMentions.hasComposerContent(currentSegments) || attachments.isNotEmpty()
    val canSendWhileStreaming = !disabled && (canQueue || canSteer)
    val showSendButton = !running || ((canAttemptSend || sending || uploading) && canSendWhileStreaming)
    val showStopButton = running && !showSendButton
    val canExecuteSend = !disabled && canAttemptSend && !sending && !uploading
    val canReferenceDeviceFile = state != null && !deviceId.isNullOrBlank() && !disabled

    val plainTextForSlash = remember(currentSegments, mentions) {
        if (mentions.isNotEmpty()) "" else ComposerMentions.segmentsToPlainText(currentSegments)
    }
    // A message that is just "/name" (no mention pills) offers every command; a "/" opening a later word offers only
    // the ones the agent reads as text (skills), completed in place, so one message can carry several (Claude Code).
    val leadingSlashQuery = remember(plainTextForSlash) { SlashCommandMatcher.activeQuery(plainTextForSlash) }
    val inlineSlashTrigger = remember(textValue.text, textValue.selection, leadingSlashQuery, slashMenuForced) {
        if (leadingSlashQuery != null || slashMenuForced || !textValue.selection.collapsed) {
            null
        } else {
            SlashCommandMatcher.activeTrigger(textValue.text, textValue.selection.start)
        }
    }
    var lastCommittedSlashCommands by remember(draftKey) { mutableStateOf<List<AapCommand>>(emptyList()) }
    val activeSlashCommands = remember(
        expanded,
        isComposing,
        leadingSlashQuery,
        inlineSlashTrigger,
        mentions,
        commands,
        slashMenuForced,
        lastCommittedSlashCommands,
    ) {
        if (!expanded || commands.isEmpty()) {
            emptyList()
        } else if (isComposing) {
            lastCommittedSlashCommands
        } else {
            when {
                leadingSlashQuery != null -> SlashCommandMatcher.filter(commands, leadingSlashQuery)
                slashMenuForced -> if (mentions.isEmpty()) SlashCommandMatcher.filter(commands, "") else emptyList()
                inlineSlashTrigger != null -> SlashCommandMatcher.filter(
                    if (inlineSlashTrigger.leading && mentions.isEmpty()) commands else SlashCommandMatcher.inlineCommands(commands),
                    inlineSlashTrigger.query,
                )
                else -> emptyList()
            }
        }
    }

    var lastCommittedAtTrigger by remember(draftKey) { mutableStateOf<AtTriggerMatch?>(null) }
    val activeAtTrigger = remember(expanded, isComposing, textValue.text, textValue.selection, state, lastCommittedAtTrigger) {
        if (!expanded || state == null) {
            null
        } else if (isComposing) {
            // Hold previous committed trigger while IME is composing so typing Pinyin (`at` -> `@`)
            // never stalls candidate commit or flickers the mention popover.
            lastCommittedAtTrigger
        } else {
            ComposerMentions.detectAtTriggerInTokenText(textValue.text, textValue.selection.start)
        }
    }
    SideEffect {
        if (!expanded) {
            if (lastCommittedAtTrigger != null) lastCommittedAtTrigger = null
            if (lastCommittedSlashCommands.isNotEmpty()) lastCommittedSlashCommands = emptyList()
        } else if (!isComposing) {
            lastCommittedAtTrigger = activeAtTrigger
            lastCommittedSlashCommands = activeSlashCommands
        }
    }

    fun applyInsertedMention(mention: ComposerMention, fromTrigger: Boolean) {
        val triggerForInsert = if (fromTrigger) {
            ComposerMentions.detectAtTriggerInTokenText(textValue.text, textValue.selection.start)
                ?: activeAtTrigger
        } else {
            null
        }
        val next = ComposerMentions.insertMentionAtTrigger(
            currentText = textValue.text,
            currentMentions = mentions,
            trigger = triggerForInsert,
            fallbackCaret = textValue.selection.start,
            mention = mention,
        )
        lastCommittedAtTrigger = null
        mentions = next.mentions
        textValue = TextFieldValue(next.text, selection = TextRange(next.caret))
    }

    fun removeMentionAt(index: Int) {
        val next = ComposerMentions.removeMentionAtIndex(textValue.text, mentions, index)
        mentions = next.mentions
        textValue = TextFieldValue(next.text, selection = TextRange(next.caret))
    }

    val contextFraction = remember(usage) {
        val used = usage?.contextUsedTokens
        val limit = usage?.contextLimitTokens
        if (used != null && limit != null && limit > 0L) (used.toDouble() / limit.toDouble()).toFloat().coerceIn(0f, 1f) else null
    }
    val softChipFill = if (dark) Color.White.copy(alpha = 0.075f) else Color.Black.copy(alpha = 0.045f)

    val mentionPillBg = if (dark) Color.White.copy(alpha = 0.14f) else Color.Black.copy(alpha = 0.08f)
    val mentionVisualTransformation = remember(mentions, mentionPillBg, c.label) {
        MentionTokenVisualTransformation(
            mentions = mentions,
            pillBackground = mentionPillBg,
            pillForeground = c.label,
        )
    }

    fun submit(delivery: String) {
        if (!canExecuteSend) return
        if (mentions.isEmpty()) {
            val slash = SlashCommandMatcher.parseSubmission(textValue.text, commands)
            if (slash != null && slash.command.execution == "action" && attachments.isEmpty()) {
                textValue = TextFieldValue("")
                slashMenuForced = false
                if (!draftKey.isNullOrBlank()) draftPrefs.edit().remove(draftKey).apply()
                onExecuteSlashCommand(slash.command, slash.args)
                return
            }
        }
        val compiledText = ComposerMentions.compileComposerPrompt(
            segments = currentSegments,
            context = CompilePromptContext(
                currentDeviceId = deviceId,
                isOrchesAssistant = false,
                locale = "zh-CN",
            ),
        )
        val snapshotText = textValue.text
        val snapshotMentions = mentions
        val outAtts = attachments
        val restoreSnapshot = PendingRestoredDraft(
            draftKey = draftKey.orEmpty(),
            text = snapshotText,
            mentions = snapshotMentions,
            attachments = outAtts,
        )
        // Arm frame-0 collapsed bottom-inset forecast + 2.2s smooth follow-to-bottom BEFORE clearing focus / dismissing IME.
        onBeforeSend()
        textValue = TextFieldValue("")
        mentions = emptyList()
        attachments = emptyList()
        slashMenuForced = false
        if (!draftKey.isNullOrBlank()) draftPrefs.edit().remove(draftKey).apply()
        focusManager.clearFocus()
        if (onSendWithRestore != null) {
            onSendWithRestore(compiledText, outAtts, delivery, restoreSnapshot)
        } else {
            onSend(compiledText, outAtts, delivery)
        }
    }

    fun openInsertMenu(anchor: Rect) {
        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        val items = mutableListOf(
            MenuItem("照片图库", "Images") {
                focusManager.clearFocus()
                onPickPhotos()
            },
            MenuItem("本地文件", "File") {
                focusManager.clearFocus()
                onPickFiles()
            },
        )
        if (state != null) {
            items.add(
                MenuItem("引用资源", "AtSign") {
                    focusManager.clearFocus()
                    mentionSheetOpen = true
                },
            )
        }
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
                    val trimmed = textValue.text.trim()
                    if (trimmed.isEmpty() && mentions.isEmpty()) {
                        slashMenuForced = false
                        textValue = TextFieldValue("/", selection = TextRange(1))
                    } else if (!trimmed.startsWith("/") && mentions.isEmpty()) {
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
            items.add(MenuItem("排队发送", "Clock") { submit("queue") })
        }
        if (canSteer) {
            items.add(MenuItem("插话引导", "Zap") { submit("steer") })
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

    val latestOnFloatingPopoverHeight by rememberUpdatedState(onFloatingPopoverHeightDp)
    DisposableEffect(Unit) {
        onDispose { latestOnFloatingPopoverHeight?.invoke(0f) }
    }

    Column(
        modifier = modifier
            .widthIn(max = 780.dp)
            .fillMaxWidth()
            .padding(horizontal = 14.dp)
            .claimTouches(),
    ) {
        // Upward-floating popovers (`/` slash menu & `@` mention picker): measured separately so
        // `ConversationScreen` subtracts their transient height from WebView `--aa-inset-bottom`
        // (1:1 iOS `ChromeRegion.composerPopover`), eliminating +280dp/-280dp scroll jumps.
        Column(
            Modifier
                .fillMaxWidth()
                .onGloballyPositioned { coords ->
                    latestOnFloatingPopoverHeight?.invoke(with(density) { coords.size.height.toDp().value })
                },
        ) {
            // Floating `/` Slash Command Popover
            ComposerSlashPopover(
                commands = activeSlashCommands,
                onPickCommand = { cmd ->
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    slashMenuForced = false
                    val inline = inlineSlashTrigger
                    if (inline != null) {
                        // A "/" word later in the message: complete it in place and keep the rest of the text.
                        val done = SlashCommandMatcher.completeInline(textValue.text, inline, cmd.name)
                        textValue = TextFieldValue(done.text, selection = TextRange(done.caret))
                    } else if (cmd.execution == "action") {
                        textValue = TextFieldValue("")
                        onExecuteSlashCommand(cmd, null)
                    } else {
                        val filled = "/${cmd.name} "
                        textValue = TextFieldValue(filled, selection = TextRange(filled.length))
                    }
                },
            )

            // Floating `@` Resource Mention Popover (5 kinds: session / project / agent / device / file)
            AnimatedVisibility(
                visible = activeAtTrigger != null && state != null,
                enter = fadeIn(UIKitMotion.iosTween(160)) + slideInVertically(iosSpring(0.24f, 0.94f)) { it / 3 },
                exit = fadeOut(UIKitMotion.iosTween(120)) + slideOutVertically(UIKitMotion.iosTween(120)) { it / 3 },
            ) {
                val trigger = activeAtTrigger
                if (trigger != null && state != null) {
                    Box(Modifier.padding(bottom = 8.dp)) {
                        DockedMentionPopover(
                            state = state,
                            query = trigger.query,
                            activeDeviceId = deviceId,
                            activeCwd = cwd,
                            currentSessionId = sessionId,
                            onPick = { picked -> applyInsertedMention(picked, fromTrigger = true) },
                        )
                    }
                }
            }
        }

        // Main Row: Standalone collapsed circular `[+]` (48dp + 9dp splitGap) + Morphing Liquid Glass Card
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Bottom,
        ) {
            if (showStandalonePlus) {
                Box(
                    Modifier
                        .height(48.dp)
                        .layout { measurable, constraints ->
                            val wPx = (57.dp.toPx() * (1f - expandAnim.value.coerceIn(0f, 1f))).roundToInt().coerceAtLeast(0)
                            val placeable = measurable.measure(constraints.copy(minWidth = 0, maxWidth = maxOf(wPx, 48.dp.roundToPx())))
                            layout(wPx, placeable.height) {
                                placeable.placeRelative(0, 0)
                            }
                        }
                        .graphicsLayer { alpha = (1f - expandAnim.value * 1.4f).coerceIn(0f, 1f) },
                    contentAlignment = Alignment.CenterStart,
                ) {
                    Box(
                        Modifier
                            .size(48.dp)
                            .onGloballyPositioned { standalonePlusAnchor = it.boundsInRoot() }
                            .pressable(Press.Scale, enabled = !disabled && !sending && !uploading, label = "插入附件或命令") {
                                openInsertMenu(standalonePlusAnchor)
                            }
                            .glass(CircleShape, GlassStyle.Regular),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitSymbol("Plus", size = 21.dp, tint = c.label.copy(alpha = 0.90f))
                    }
                }
            }

            // Morphing Liquid Glass Composer Surface (constant 24.dp corner radius prevents SDF reallocation).
            // No children inside the composer call `.glass()`, so omitting `exportTo` routes this large bar
            // through our 0.50× downsampled + drawer-slide-frozen Liquid Glass pipeline (4× fewer GPU pixels!).
            Box(
                Modifier
                    .weight(1f)
                    .glass(continuousRect(24.dp)),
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

                    // Interactive `@` Mention Pill Strip (synced 1:1 with inline atomic tokens in the text field)
                    if (expanded && mentions.isNotEmpty()) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState())
                                .padding(
                                    start = 12.dp,
                                    end = 12.dp,
                                    top = if (attachments.isNotEmpty()) 6.dp else 11.dp,
                                    bottom = 2.dp,
                                ),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            mentions.forEachIndexed { idx, mention ->
                                ComposerMentionPillChip(
                                    mention = mention,
                                    onRemove = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        removeMentionAt(idx)
                                    },
                                )
                            }
                        }
                    }

                    // Row 1: Persistent Editor (exact `ChatControlMetrics` insets: 18dp top / 12dp w/chips / 22dp bottom)
                    val expandedTopDp = if (attachments.isNotEmpty() || mentions.isNotEmpty()) 12f else 18f
                    val collapsedEndDp = collapsedTrailingReserved.value

                    Box(
                        Modifier
                            .fillMaxWidth()
                            .layout { measurable, constraints ->
                                val t = expandAnim.value.coerceIn(0f, 1f)
                                val startPx = 16.dp.roundToPx()
                                val endPx = (collapsedEndDp + (16f - collapsedEndDp) * t).dp.roundToPx().coerceAtLeast(0)
                                val topPx = (13f + (expandedTopDp - 13f) * t).dp.roundToPx().coerceAtLeast(0)
                                val bottomPx = (13f + (22f - 13f) * t).dp.roundToPx().coerceAtLeast(0)
                                val horiz = startPx + endPx
                                val vert = topPx + bottomPx
                                val placeable = measurable.measure(constraints.offset(-horiz, -vert))
                                layout(
                                    constraints.constrainWidth(placeable.width + horiz),
                                    constraints.constrainHeight(placeable.height + vert),
                                ) {
                                    placeable.placeRelative(startPx, topPx)
                                }
                            }
                            .heightIn(min = 22.dp, max = 140.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (textValue.text.isEmpty() && mentions.isEmpty()) {
                            AdaptiveComposerPlaceholder(
                                disabled = disabled,
                                disabledPlaceholder = disabledPlaceholder,
                                candidates = placeholderCandidates,
                                color = c.controlSecondaryLabel,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                        BasicTextField(
                            value = textValue,
                            onValueChange = { incoming ->
                                val incomingComposing = incoming.composition != null
                                if (incomingComposing && countTokenChars(incoming.text) == countTokenChars(textValue.text)) {
                                    // Skip token reconciliation mid-IME-composition so Pinyin/CJK input
                                    // commits cleanly without dropping composing spans or stalling.
                                    textValue = incoming
                                } else {
                                    val (sanitizedText, nextMentions) = ComposerMentions.reconcileTokenEdit(
                                        oldText = textValue.text,
                                        oldMentions = mentions,
                                        newText = incoming.text,
                                    )
                                    mentions = nextMentions
                                    textValue = if (sanitizedText == incoming.text) {
                                        incoming
                                    } else {
                                        incoming.copy(
                                            text = sanitizedText,
                                            selection = TextRange(
                                                incoming.selection.start.coerceIn(0, sanitizedText.length),
                                                incoming.selection.end.coerceIn(0, sanitizedText.length),
                                            ),
                                        )
                                    }
                                }
                                if (slashMenuForced) slashMenuForced = false
                            },
                            enabled = !disabled,
                            textStyle = UIKitFonts.body.style(color = c.label),
                            cursorBrush = SolidColor(c.label),
                            visualTransformation = mentionVisualTransformation,
                            modifier = Modifier
                                .fillMaxWidth()
                                .onFocusChanged {
                                    focused = it.isFocused
                                    if (!it.isFocused && slashMenuForced) slashMenuForced = false
                                },
                        )
                    }

                    // Row 2: Persistent Expanded Bottom Toolbar (`[+]` + concentric `[ (Shield) Model Thought ⌄ ]` + ContextRing)
                    if (showExpandedToolbar) {
                        ComposerExpandedToolbarRow(
                            expandProgress = { expandAnim.value },
                            partition = partition,
                            agentLabel = agentLabel,
                            contextFraction = contextFraction,
                            softChipFill = softChipFill,
                            insertEnabled = !disabled && !sending && !uploading,
                            optionsEnabled = !sending,
                            onExpandedPlusPositioned = { expandedPlusAnchor = it },
                            onOpenInsertMenu = { openInsertMenu(expandedPlusAnchor) },
                            onOpenOptionsSheet = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                focusManager.clearFocus()
                                optionsSheetOpen = true
                            },
                            onContextRingPositioned = { contextRingAnchor = it },
                            onOpenContextRingMenu = { frac -> openContextRingMenu(frac) },
                        )
                    }
                }

                // Trailing Cluster pinned to bottom-end: collapsed [Permission + ContextRing] + 34dp Send/Stop circle
                ComposerTrailingCluster(
                    expandProgress = { expandAnim.value },
                    expanded = expanded,
                    collapsedBadgesWidth = collapsedBadgesWidth,
                    partition = partition,
                    contextFraction = contextFraction,
                    sending = sending,
                    uploading = uploading,
                    running = running,
                    showStopButton = showStopButton,
                    canExecuteSend = canExecuteSend,
                    onSendActionPositioned = { sendActionAnchor = it },
                    onOpenOptionsSheet = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        optionsSheetOpen = true
                    },
                    onInterrupt = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        onInterrupt()
                    },
                    onSubmit = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        val delivery = if (running) {
                            dev.agentsanywhere.v3.core.ui.ComposerDeliveryPolicy.defaultRunningDelivery(
                                preference = state?.sendWhileRunning,
                                canQueue = canQueue,
                                canSteer = canSteer,
                            )
                        } else {
                            "auto"
                        }
                        submit(delivery)
                    },
                    onOpenDeliveryMenu = {
                        if (running && canExecuteSend) {
                            openDeliveryMenu()
                        }
                    },
                    modifier = Modifier.align(Alignment.BottomEnd),
                )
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
        canEditSelections = canEditSelections && !sending,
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

    // Native `@` Resource Mention Picker Sheet (`+ -> 引用资源`)
    if (state != null) {
        MentionPickerSheet(
            visible = mentionSheetOpen,
            state = state,
            activeDeviceId = deviceId,
            activeCwd = cwd,
            currentSessionId = sessionId,
            onPick = { picked -> applyInsertedMention(picked, fromTrigger = false) },
            onDismiss = { mentionSheetOpen = false },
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
private fun ComposerSlashPopover(
    commands: List<AapCommand>,
    onPickCommand: (AapCommand) -> Unit,
) {
    val c = UIKit.colors
    AnimatedVisibility(
        visible = commands.isNotEmpty(),
        enter = fadeIn(UIKitMotion.iosTween(160)) + slideInVertically(iosSpring(0.24f, 0.94f)) { it / 3 },
        exit = fadeOut(UIKitMotion.iosTween(120)) + slideOutVertically(UIKitMotion.iosTween(120)) { it / 3 },
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(bottom = 8.dp)
                .heightIn(max = 200.dp)
                .glass(continuousRect(22.dp))
                .clip(continuousRect(22.dp))
                .verticalScroll(rememberScrollState())
                .padding(vertical = 6.dp),
        ) {
            for (cmd in commands.take(8)) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .pressable(Press.Dim) { onPickCommand(cmd) }
                        .padding(horizontal = 16.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    UIKitText("/${cmd.name}", font = UIKitFonts.subheadline, weight = 600, color = c.label, mono = true)
                    (cmd.description ?: cmd.title)?.let { desc ->
                        UIKitText(
                            desc,
                            font = UIKitFonts.footnote,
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
}

@Composable
private fun ComposerExpandedToolbarRow(
    expandProgress: () -> Float,
    partition: ComposerSelectionPartition,
    agentLabel: String,
    contextFraction: Float?,
    softChipFill: Color,
    insertEnabled: Boolean,
    optionsEnabled: Boolean,
    onExpandedPlusPositioned: (Rect) -> Unit,
    onOpenInsertMenu: () -> Unit,
    onOpenOptionsSheet: () -> Unit,
    onContextRingPositioned: (Rect) -> Unit,
    onOpenContextRingMenu: (Float) -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    Row(
        Modifier
            .fillMaxWidth()
            .layout { measurable, constraints ->
                val hPx = (44.dp.toPx() * expandProgress().coerceIn(0f, 1f)).roundToInt().coerceAtLeast(0)
                val placeable = measurable.measure(constraints.copy(minHeight = hPx, maxHeight = hPx))
                layout(placeable.width, hPx) {
                    placeable.placeRelative(0, 0)
                }
            }
            .graphicsLayer { alpha = ((expandProgress() - 0.15f) / 0.85f).coerceIn(0f, 1f) }
            .padding(start = 10.dp, end = 50.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // In-card circular `[+]` button (34dp)
        Box(
            Modifier
                .size(34.dp)
                .onGloballyPositioned { onExpandedPlusPositioned(it.boundsInRoot()) }
                .clip(CircleShape)
                .background(softChipFill)
                .pressable(Press.Scale, enabled = insertEnabled, label = "插入附件或命令") {
                    onOpenInsertMenu()
                },
            contentAlignment = Alignment.Center,
        ) {
            UIKitSymbol("Plus", size = 18.dp, tint = c.label.copy(alpha = 0.88f))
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
                        val isWarning = partition.isModeWarning
                        val circleFill = if (isWarning) {
                            c.orange.copy(alpha = if (dark) 0.18f else 0.11f)
                        } else {
                            if (dark) Color.White.copy(alpha = 0.085f) else Color.White.copy(alpha = 0.88f)
                        }
                        Row(
                            Modifier
                                .height(34.dp)
                                .clip(ContinuousCapsule)
                                .background(softChipFill)
                                .pressable(Press.Dim, enabled = optionsEnabled, onClick = onOpenOptionsSheet),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Box(
                                Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .background(circleFill),
                                contentAlignment = Alignment.Center,
                            ) {
                                UIKitSymbol(
                                    level.symbolName,
                                    size = 16.dp,
                                    tint = if (isWarning) c.orange else c.label.copy(alpha = 0.82f),
                                )
                            }
                            Row(
                                Modifier.padding(start = 9.dp, end = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                UIKitText(
                                    parts.first,
                                    font = UIKitFonts.callout,
                                    weight = 500,
                                    color = c.label,
                                    maxLines = 1,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                parts.second?.takeIf { it.isNotBlank() }?.let { thought ->
                                    UIKitText(thought, font = UIKitFonts.callout, color = c.controlSecondaryLabel, maxLines = 1)
                                }
                                UIKitSymbol("ChevronDown", size = 12.dp, tint = c.controlSecondaryLabel)
                            }
                        }
                    }

                    hasModel && parts != null -> {
                        Row(
                            Modifier
                                .height(34.dp)
                                .clip(ContinuousCapsule)
                                .background(softChipFill)
                                .pressable(Press.Dim, enabled = optionsEnabled, onClick = onOpenOptionsSheet)
                                .padding(start = 13.dp, end = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            UIKitText(
                                parts.first,
                                font = UIKitFonts.callout,
                                weight = 500,
                                color = c.label,
                                maxLines = 1,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            parts.second?.takeIf { it.isNotBlank() }?.let { thought ->
                                UIKitText(thought, font = UIKitFonts.callout, color = c.controlSecondaryLabel, maxLines = 1)
                            }
                            UIKitSymbol("ChevronDown", size = 12.dp, tint = c.controlSecondaryLabel)
                        }
                    }

                    mode != null -> {
                        val level = partition.activeModeLevel ?: ComposerModeLevel.ASK
                        val isWarning = partition.isModeWarning
                        val modeInteractive = optionsEnabled && mode.disabled != true && !mode.options.isNullOrEmpty()
                        Box(
                            Modifier
                                .size(34.dp)
                                .clip(CircleShape)
                                .background(
                                    if (isWarning) c.orange.copy(alpha = if (dark) 0.18f else 0.11f) else softChipFill,
                                )
                                .pressable(Press.Scale, enabled = modeInteractive, label = mode.label, onClick = onOpenOptionsSheet),
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitSymbol(
                                level.symbolName,
                                size = 16.dp,
                                tint = if (isWarning) c.orange else c.label.copy(alpha = 0.82f),
                            )
                        }
                    }

                    else -> {
                        UIKitText(
                            agentLabel,
                            font = UIKitFonts.subheadline,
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
                    modifier = Modifier.onGloballyPositioned { onContextRingPositioned(it.boundsInRoot()) },
                    onClick = { onOpenContextRingMenu(contextFraction) },
                )
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ComposerTrailingCluster(
    expandProgress: () -> Float,
    expanded: Boolean,
    collapsedBadgesWidth: androidx.compose.ui.unit.Dp,
    partition: ComposerSelectionPartition,
    contextFraction: Float?,
    sending: Boolean,
    uploading: Boolean,
    running: Boolean,
    showStopButton: Boolean,
    canExecuteSend: Boolean,
    onSendActionPositioned: (Rect) -> Unit,
    onOpenOptionsSheet: () -> Unit,
    onInterrupt: () -> Unit,
    onSubmit: () -> Unit,
    onOpenDeliveryMenu: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = UIKit.colors
    Row(
        modifier
            .layout { measurable, constraints ->
                val padPx = (7f + 3f * expandProgress().coerceIn(0f, 1f)).dp.roundToPx()
                val placeable = measurable.measure(constraints.offset(-padPx, -padPx))
                layout(
                    constraints.constrainWidth(placeable.width + padPx),
                    constraints.constrainHeight(placeable.height + padPx),
                ) {
                    placeable.placeRelative(0, 0)
                }
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(if (expanded) 0.dp else 6.dp),
    ) {
        if (!expanded && collapsedBadgesWidth > 0.dp) {
            Row(
                Modifier.graphicsLayer { alpha = (1f - expandProgress() * 1.6f).coerceIn(0f, 1f) },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                partition.mode?.let { mode ->
                    val level = partition.activeModeLevel ?: ComposerModeLevel.ASK
                    val isWarning = partition.isModeWarning
                    Box(
                        Modifier
                            .size(width = 30.dp, height = 34.dp)
                            .pressable(Press.Dim, enabled = !sending, label = mode.label, onClick = onOpenOptionsSheet),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitSymbol(
                            level.symbolName,
                            size = 17.dp,
                            tint = if (isWarning) c.orange else c.controlSecondaryLabel,
                        )
                    }
                }
                if (contextFraction != null) {
                    ContextRingButton(
                        fraction = contextFraction,
                        onClick = onOpenOptionsSheet,
                    )
                }
            }
        }

        Box(Modifier.onGloballyPositioned { onSendActionPositioned(it.boundsInRoot()) }) {
            if (sending || uploading) {
                Box(
                    Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(c.primaryControlBackground),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitSpinner(15.dp, color = c.primaryControlForeground)
                }
            } else if (showStopButton) {
                Box(
                    Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(c.primaryControlBackground)
                        .pressable(Press.Scale, label = "停止生成", onClick = onInterrupt),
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
                val sendInteraction = remember { MutableInteractionSource() }
                val sendPressed by sendInteraction.collectIsPressedAsState()
                val sendScale by animateFloatAsState(
                    targetValue = if (sendPressed && canExecuteSend) 0.92f else 1f,
                    animationSpec = UIKitMotion.liquidPress,
                    label = "composerSendScale",
                )
                Box(
                    Modifier
                        .size(34.dp)
                        .graphicsLayer {
                            alpha = if (canExecuteSend) 1f else 0.38f
                            scaleX = sendScale
                            scaleY = sendScale
                        }
                        .clip(CircleShape)
                        .background(c.primaryControlBackground)
                        .combinedClickable(
                            interactionSource = sendInteraction,
                            indication = null,
                            enabled = canExecuteSend,
                            onClick = onSubmit,
                            onLongClick = { if (running && canExecuteSend) onOpenDeliveryMenu() },
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitSymbol("ArrowUp", size = 18.dp, tint = c.primaryControlForeground)
                }
            }
        }
    }
}

@Composable
private fun DraftAttachmentChip(
    attachment: LocalDraftAttachment,
    onPreview: () -> Unit,
    onRemove: () -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val isWorkspaceRef = !attachment.workspacePath.isNullOrBlank()
    val isImage = attachment.mimeType?.startsWith("image/") == true
    val viaCloudDrive = !isWorkspaceRef && attachment.sizeBytes > 10L * 1024L * 1024L
    val thumbState = produceState<ImageBitmap?>(initialValue = null, attachment.id, isImage) {
        value = if (isImage && attachment.bytes != null) {
            withContext(Dispatchers.Default) {
                runCatching {
                    val opts = BitmapFactory.Options().apply { inSampleSize = 4 }
                    BitmapFactory.decodeByteArray(attachment.bytes, 0, attachment.bytes.size, opts)?.asImageBitmap()
                }.getOrNull()
            }
        } else {
            null
        }
    }
    val thumb = thumbState.value
    val chipBg = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.05f)
    val chipBorder = c.separator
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
                    UIKitSymbol(
                        if (isWorkspaceRef) "Folder" else fileSymbolForName(attachment.filename),
                        size = 15.dp,
                        tint = c.controlSecondaryLabel,
                    )
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                UIKitText(
                    attachment.filename,
                    font = UIKitFonts.caption,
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
                        UIKitSymbol("Cloud", size = 10.dp, tint = c.controlSecondaryLabel)
                    }
                    UIKitText(
                        if (attachment.sizeBytes > 0L) formatFileSize(attachment.sizeBytes) else if (isWorkspaceRef) "工作区引用" else "附件",
                        font = UIKitFonts.caption2,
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
            UIKitSymbol("X", size = 12.dp, tint = c.controlSecondaryLabel)
        }
    }
}

@Composable
private fun ContextRingButton(
    fraction: Float,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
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

/**
 * Renders atomic `\uFFFC` mention sentinels inside `BasicTextField` as highlighted inline `@label` spans
 * with monotonic offset mapping so cursor never traps inside a pill and a single Backspace deletes the pill.
 */
private class MentionTokenVisualTransformation(
    private val mentions: List<ComposerMention>,
    private val pillBackground: Color,
    private val pillForeground: Color,
) : VisualTransformation {
    override fun filter(text: AnnotatedString): TransformedText {
        val src = text.text
        if (src.indexOf(ComposerMentions.MENTION_TOKEN) < 0) {
            return TransformedText(text, OffsetMapping.Identity)
        }
        val origToTrans = IntArray(src.length + 1)
        val transToOrigList = ArrayList<Int>(src.length + mentions.size * 12 + 1)
        var mIdx = 0

        val transformed = buildAnnotatedString {
            for (i in src.indices) {
                origToTrans[i] = length
                val ch = src[i]
                if (ch == ComposerMentions.MENTION_TOKEN) {
                    val label = mentions.getOrNull(mIdx)?.label ?: "引用"
                    val pillText = "@$label"
                    mIdx++
                    val startPos = length
                    pushStyle(
                        SpanStyle(
                            background = pillBackground,
                            color = pillForeground,
                            fontWeight = FontWeight.Medium,
                        ),
                    )
                    append(pillText)
                    pop()
                    val half = pillText.length / 2
                    for (offsetInPill in pillText.indices) {
                        transToOrigList.add(if (offsetInPill < half) i else i + 1)
                    }
                    if (length == startPos) {
                        transToOrigList.add(i)
                    }
                } else {
                    append(ch)
                    transToOrigList.add(i)
                }
            }
            origToTrans[src.length] = length
            transToOrigList.add(src.length)
        }

        val mapping = object : OffsetMapping {
            override fun originalToTransformed(offset: Int): Int =
                origToTrans[offset.coerceIn(0, src.length)]

            override fun transformedToOriginal(offset: Int): Int =
                transToOrigList[offset.coerceIn(0, transToOrigList.lastIndex)]
        }
        return TransformedText(transformed, mapping)
    }
}

private fun countTokenChars(text: String): Int {
    var count = 0
    for (i in 0 until text.length) {
        if (text[i] == ComposerMentions.MENTION_TOKEN) count++
    }
    return count
}

/**
 * Width-adaptive single-line composer placeholder:
 * - Disabled / special states render [disabledPlaceholder] directly (offline / unpaired / downgraded /
 *   read-only / creating / loading).
 * - Ready states pre-measure each candidate's natural single-line width ONCE per `(candidates, font,
 *   density, fontScale, layoutDirection)` using `TextMeasurer`, then pick the longest candidate that
 *   fits inside `BoxWithConstraints` `constraints.maxWidth` without clipping mid-phrase (0 TextMeasurer
 *   calls during `endPad` expand/collapse animations).
 */
@Composable
private fun AdaptiveComposerPlaceholder(
    disabled: Boolean,
    disabledPlaceholder: String,
    candidates: List<String>,
    color: Color,
    modifier: Modifier = Modifier,
) {
    if (disabled) {
        UIKitText(
            text = disabledPlaceholder,
            font = UIKitFonts.body,
            color = color,
            maxLines = 1,
            modifier = modifier,
        )
        return
    }
    val textMeasurer = rememberTextMeasurer(cacheSize = 16)
    val density = LocalDensity.current
    val layoutDirection = LocalLayoutDirection.current
    val uiFontFamily = resolveUiFontFamily(UIKitFonts.body.weight)
    val measureStyle = remember(uiFontFamily) { UIKitFonts.body.style() }
    val measuredWidths = remember(candidates, measureStyle, density.density, density.fontScale, layoutDirection) {
        FloatArray(candidates.size) { idx ->
            if (idx == candidates.lastIndex) {
                0f
            } else {
                textMeasurer.measure(
                    text = candidates[idx],
                    style = measureStyle,
                    maxLines = 1,
                    softWrap = false,
                    overflow = TextOverflow.Visible,
                ).size.width.toFloat()
            }
        }
    }
    BoxWithConstraints(modifier = modifier, contentAlignment = Alignment.CenterStart) {
        val availableWidthPx = if (constraints.hasBoundedWidth) {
            constraints.maxWidth.toFloat()
        } else {
            Float.POSITIVE_INFINITY
        }
        val resolvedText = remember(candidates, measuredWidths, availableWidthPx) {
            ComposerPlaceholderPolicy.selectFittingIndexed(candidates, availableWidthPx) { idx ->
                // Add 1px safety buffer for subpixel glyph rounding so the chosen tier never ellipsizes.
                measuredWidths[idx] + 1f
            }
        }
        UIKitText(
            text = resolvedText,
            font = UIKitFonts.body,
            color = color,
            maxLines = 1,
        )
    }
}
