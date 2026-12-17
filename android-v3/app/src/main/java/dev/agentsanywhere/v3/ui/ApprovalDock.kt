package dev.agentsanywhere.v3.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.core.aap.AapFormField
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.composer.FormSubmitOutcome
import dev.agentsanywhere.v3.core.composer.InteractionFormState
import dev.agentsanywhere.v3.core.composer.InteractionPlanAPartition
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.composer.InteractionUrlFormatter
import dev.agentsanywhere.v3.core.ui.InteractionLabelLocalizer
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.OnGlass
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.style
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

/**
 * 1:1 Android counterpart to iOS `ApprovalDock.swift` (Plan A thumb-arc ergonomics):
 * - Blocking interactions (`isBlocking == true`) replace `Composer` in place (`32.dp` concentric corner
 *   radius = `22.dp` bottom capsule + `10.dp` tray padding); non-blocking float above (`26.dp`).
 * - Subtle stacked depth peek cards when `totalCount > 1`.
 * - Supports all 4 AAP v0.1 action kinds: `button`, `text_input`, `form` (stepped with segmented
 *   progress bar and penultimate-step accidental-submit guard), and `open_url`.
 * - Renders `$ command` preview card with 1-tap copy & `cwd` badge, plus `plan_approval` jump to Plan sheet.
 * - Strictly decoupled from `send` capability (`enabled` bound only to `canInteract`).
 */
@Composable
fun ApprovalDock(
    interaction: AapInteraction,
    toolContext: InteractionToolContext,
    agentLabel: String,
    totalCount: Int,
    isBlocking: Boolean,
    enabled: Boolean,
    onInteract: (interactionId: String, actionId: String, input: JsonElement?) -> Unit,
    onOpenUrl: (String) -> Unit,
    onOpenSlot: (String) -> Unit,
    onCopy: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    key(interaction.id) {
        val c = UIKit.colors
        val dark = LocalDark.current
        val haptics = LocalHapticFeedback.current
        val cardBackdrop = rememberLayerBackdrop()

        val partition = remember(interaction.actions) {
            InteractionPlanAPartition.partition(interaction.actions)
        }
        val cornerRadius = if (isBlocking) 32.dp else 26.dp
        val behindPeekCount = (totalCount - 1).coerceIn(0, 2)
        val softFill = if (dark) Color.White.copy(alpha = 0.075f) else Color.Black.copy(alpha = 0.045f)
        val codeFill = if (dark) Color.Black.copy(alpha = 0.38f) else Color.Black.copy(alpha = 0.045f)
        val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)

        var textInputs by remember(interaction.id) {
            mutableStateOf(
                buildMap {
                    for (act in interaction.actions) {
                        if (act.kind == "text_input" && !act.initialValue.isNullOrEmpty()) {
                            put(act.id, act.initialValue)
                        }
                    }
                },
            )
        }
        var formState by remember(interaction.id) {
            mutableStateOf(InteractionFormState(partition.formAction?.fields.orEmpty()))
        }
        var validationWarning by remember(interaction.id) { mutableStateOf<String?>(null) }
        var copiedCmd by remember(interaction.id) { mutableStateOf(false) }

        val headerIconName = when (interaction.role) {
            "question" -> "CircleHelp"
            "plan_approval" -> "FileText"
            "auth" -> "KeyRound"
            else -> when {
                toolContext.command != null -> "SquareTerminal"
                toolContext.toolKind == "edit" -> "FilePenLine"
                else -> if (isBlocking) "ShieldAlert" else "Info"
            }
        }
        val headerIconTint = when (interaction.role) {
            "question", "plan_approval" -> c.controlSecondaryLabel
            "auth" -> c.label
            else -> c.orange
        }
        val headerTitle = when (interaction.role) {
            "question" -> "$agentLabel 想向你确认"
            "plan_approval" -> "审阅实现计划"
            "auth" -> interaction.title.ifBlank { "需要完成外部授权" }
            else -> when {
                toolContext.command != null -> "执行终端命令"
                interaction.title.isNotBlank() -> interaction.title
                else -> "$agentLabel 请求确认"
            }
        }

        Box(
            modifier = modifier
                .widthIn(max = 780.dp)
                .fillMaxWidth()
                .padding(top = (behindPeekCount * 6).dp, start = 14.dp, end = 14.dp)
                .claimTouches(),
        ) {
            // Subtle stacked depth peek cards when multiple interactions are queued
            for (depth in behindPeekCount downTo 1) {
                val peekRadius = (cornerRadius.value - depth * 2).coerceAtLeast(22f).dp
                val peekColor = if (dark) {
                    Color.White.copy(alpha = if (depth == 1) 0.08f else 0.045f)
                } else {
                    Color.Black.copy(alpha = if (depth == 1) 0.06f else 0.03f)
                }
                Box(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = (depth * 9).dp)
                        .offset(y = (-depth * 6).dp)
                        .height(28.dp)
                        .clip(continuousRect(peekRadius))
                        .background(peekColor),
                )
            }

            // Main Liquid Glass Card
            Column(
                Modifier
                    .fillMaxWidth()
                    .glass(continuousRect(cornerRadius), exportTo = cardBackdrop)
                    .clip(continuousRect(cornerRadius))
                    .animateContentSize(iosSpring(response = 0.24f, dampingRatio = 0.94f)),
            ) {
                // Header bar
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    UIKitSymbol(headerIconName, size = 16.dp, tint = headerIconTint)
                    UIKitText(
                        headerTitle,
                        font = UIKitFonts.subheadline,
                        weight = 600,
                        color = c.label,
                        maxLines = 1,
                        modifier = Modifier.weight(1f),
                    )
                    if (totalCount > 1) {
                        Box(
                            Modifier
                                .clip(ContinuousCapsule)
                                .background(softFill)
                                .padding(horizontal = 8.dp, vertical = 2.dp),
                        ) {
                            UIKitText("1/$totalCount", font = UIKitFonts.caption, color = c.controlSecondaryLabel)
                        }
                    }
                }

                UIKitHairline()

                val formAction = partition.formAction
                if (formAction != null) {
                    // ── Multi-step / single-step Form Body ──
                    ApprovalFormBody(
                        formAction = formAction,
                        formState = formState,
                        secondaryButtons = partition.formSecondaryButtons,
                        enabled = enabled,
                        validationWarning = validationWarning,
                        softFill = softFill,
                        hairline = hairline,
                        cardBackdrop = cardBackdrop,
                        onStateChange = { formState = it; validationWarning = null },
                        onSecondaryClick = { act ->
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onInteract(interaction.id, act.id, null)
                        },
                        onSubmit = { expectedStep ->
                            val (nextState, outcome) = formState.validateAndBuildPayload(expectedStep)
                            formState = nextState
                            when (outcome) {
                                is FormSubmitOutcome.Submitted -> {
                                    validationWarning = null
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    onInteract(interaction.id, formAction.id, outcome.payload)
                                }
                                is FormSubmitOutcome.MissingRequired -> {
                                    validationWarning = "请先填写「${outcome.fieldLabel}」"
                                }
                                FormSubmitOutcome.NotOnLastStep -> Unit
                            }
                        },
                    )
                } else {
                    // ── Standard Body (Command / Plan jump / Summary / Open URL / Text Input) ──
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        // `$ command` preview block + 1-tap copy + cwd chip
                        toolContext.command?.let { cmd ->
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(16.dp))
                                    .background(codeFill)
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    val isMultiLine = cmd.contains('\n')
                                    if (isMultiLine) {
                                        UIKitText(
                                            text = "$ $cmd",
                                            font = UIKitFonts.footnote,
                                            color = c.label,
                                            mono = true,
                                            maxLines = 4,
                                            modifier = Modifier.weight(1f),
                                        )
                                    } else {
                                        Box(
                                            Modifier
                                                .weight(1f)
                                                .horizontalScroll(rememberScrollState()),
                                        ) {
                                            BasicText(
                                                text = "$ $cmd",
                                                style = UIKitFonts.footnote.style(mono = true, color = c.label),
                                                softWrap = false,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                    Box(
                                        Modifier
                                            .size(28.dp)
                                            .pressable(Press.Scale, label = "复制命令") {
                                                onCopy(cmd)
                                                copiedCmd = true
                                            }
                                            .clip(CircleShape)
                                            .background(softFill),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        UIKitSymbol(
                                            if (copiedCmd) "Check" else "Copy",
                                            size = 13.dp,
                                            tint = if (copiedCmd) c.green else c.controlSecondaryLabel,
                                        )
                                    }
                                }
                                toolContext.cwd?.let { cwd ->
                                    UIKitText(cwd, font = UIKitFonts.caption2, color = c.controlSecondaryLabel, mono = true, maxLines = 1)
                                }
                            }
                        }

                        // Summary / arguments preview
                        val bodyText = interaction.summary?.takeIf { it.isNotBlank() }
                            ?: toolContext.argumentsPreview
                        if (bodyText != null) {
                            UIKitText(
                                text = bodyText,
                                font = UIKitFonts.footnote,
                                color = c.controlSecondaryLabel,
                                maxLines = 4,
                                modifier = Modifier.padding(horizontal = 2.dp),
                            )
                        }

                        // Plan approval jump chip
                        if (interaction.role == "plan_approval") {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(14.dp))
                                    .background(softFill)
                                    .pressable(Press.Dim) { onOpenSlot("plan") }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    UIKitSymbol("FileText", size = 15.dp, tint = c.label)
                                    UIKitText("查看完整实现计划", font = UIKitFonts.subheadline, color = c.label)
                                }
                                UIKitSymbol("ChevronRight", size = 14.dp, tint = c.controlSecondaryLabel)
                            }
                        }

                        // `open_url` actions (e.g. external OAuth): 1:1 iOS `ApprovalDock.swift:728-768`
                        // Prominent monochrome open-link capsule + decline / "我已完成授权" confirmation row.
                        for (urlAct in partition.openUrlActions) {
                            val targetUrl = urlAct.url ?: continue
                            val hostSubtitle = InteractionUrlFormatter.displayLabel(targetUrl)
                            Column(
                                Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                OnGlass(cardBackdrop) {
                                    GlassButton(
                                        title = urlAct.label.ifBlank { "打开授权页面" },
                                        symbol = "ExternalLink",
                                        prominent = true,
                                        enabled = enabled,
                                        height = 44.dp,
                                        font = UIKitFonts.subheadline,
                                        modifier = Modifier.fillMaxWidth(),
                                        onClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            onOpenUrl(targetUrl)
                                        },
                                    )
                                }
                                if (hostSubtitle.isNotBlank()) {
                                    UIKitText(
                                        hostSubtitle,
                                        font = UIKitFonts.caption,
                                        color = c.controlSecondaryLabel,
                                        maxLines = 1,
                                        modifier = Modifier.padding(horizontal = 4.dp),
                                    )
                                }
                                OnGlass(cardBackdrop) {
                                    Row(
                                        Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        partition.bottomLeadingButton?.let { decline ->
                                            GlassButton(
                                                title = localizeInteractionActionLabel(decline.label),
                                                destructive = decline.tone == "danger",
                                                enabled = enabled,
                                                height = 44.dp,
                                                font = UIKitFonts.subheadline,
                                                modifier = Modifier.weight(1f),
                                                onClick = {
                                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                    onInteract(interaction.id, decline.id, null)
                                                },
                                            )
                                        }
                                        GlassButton(
                                            title = urlAct.confirmLabel?.takeIf { it.isNotBlank() } ?: "我已完成授权",
                                            enabled = enabled,
                                            height = 44.dp,
                                            font = UIKitFonts.subheadline,
                                            modifier = Modifier.weight(1f),
                                            onClick = {
                                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                onInteract(interaction.id, urlAct.id, buildJsonObject {})
                                            },
                                        )
                                    }
                                }
                            }
                        }

                        // Plan A: Secondary options stacked in soft rounded list ABOVE feedback pill & thumb pair (1:1 iOS)
                        if (partition.secondaryButtons.isNotEmpty()) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(16.dp))
                                    .background(softFill),
                            ) {
                                partition.secondaryButtons.forEachIndexed { idx, act ->
                                    if (idx > 0) {
                                        UIKitHairline(indent = 12.dp)
                                    }
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .height(42.dp)
                                            .pressable(Press.Dim, enabled = enabled) {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                onInteract(interaction.id, act.id, null)
                                            }
                                            .padding(horizontal = 14.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        UIKitText(
                                            localizeInteractionActionLabel(act.label),
                                            font = UIKitFonts.subheadline,
                                            color = if (act.tone == "danger") c.red else c.label,
                                            maxLines = 1,
                                            modifier = Modifier.weight(1f),
                                        )
                                        UIKitSymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                                    }
                                }
                            }
                        }

                        // `text_input` inline feedback bar(s) — compact single-row Capsule matching iOS ApprovalDock.swift 1:1
                        for (txtAct in partition.textInputActions) {
                            val currentVal = textInputs[txtAct.id].orEmpty()
                            val trimmedVal = currentVal.trim()
                            val hasText = trimmedVal.isNotEmpty()
                            val placeholderText = localizeInteractionPlaceholder(txtAct.id, txtAct.placeholder ?: txtAct.label)
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 38.dp)
                                    .clip(CircleShape)
                                    .background(softFill)
                                    .padding(start = 13.dp, end = 5.dp, top = 5.dp, bottom = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(
                                    Modifier
                                        .weight(1f)
                                        .padding(vertical = 4.dp),
                                    contentAlignment = Alignment.CenterStart,
                                ) {
                                    if (currentVal.isEmpty()) {
                                        UIKitText(
                                            placeholderText,
                                            font = UIKitFonts.subheadline,
                                            color = c.tertiaryLabel,
                                            maxLines = 1,
                                        )
                                    }
                                    BasicTextField(
                                        value = currentVal,
                                        onValueChange = { textInputs = textInputs + (txtAct.id to it) },
                                        enabled = enabled,
                                        singleLine = true,
                                        textStyle = UIKitFonts.subheadline.style(color = c.label),
                                        cursorBrush = SolidColor(c.label),
                                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                        keyboardActions = KeyboardActions(
                                            onSend = {
                                                if (enabled && hasText) {
                                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                    onInteract(interaction.id, txtAct.id, JsonPrimitive(trimmedVal))
                                                }
                                            },
                                        ),
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                                Box(
                                    Modifier
                                        .size(28.dp)
                                        .pressable(
                                            Press.Scale,
                                            enabled = enabled && hasText,
                                            label = txtAct.submitLabel ?: "发送反馈",
                                        ) {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            onInteract(interaction.id, txtAct.id, JsonPrimitive(trimmedVal))
                                        }
                                        .clip(CircleShape)
                                        .background(if (hasText) c.primaryControlBackground else softFill),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    UIKitSymbol(
                                        "ArrowUp",
                                        size = 14.dp,
                                        tint = if (hasText) c.primaryControlForeground else c.controlSecondaryLabel,
                                    )
                                }
                            }
                        }
                    }

                    // Plan A: Concentric bottom thumb-arc button pair (skip when `open_url` already renders its own decline + confirm row)
                    val openUrlHandledBottom = partition.openUrlActions.any { it.url != null }
                    if (!openUrlHandledBottom && (partition.bottomLeadingButton != null || partition.bottomTrailingPrimary != null)) {
                        OnGlass(cardBackdrop) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(start = 10.dp, end = 10.dp, bottom = 10.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                partition.bottomLeadingButton?.let { leading ->
                                    GlassButton(
                                        title = localizeInteractionActionLabel(leading.label),
                                        destructive = leading.tone == "danger",
                                        enabled = enabled,
                                        height = 44.dp,
                                        font = UIKitFonts.subheadline,
                                        modifier = Modifier.weight(1f),
                                        onClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            onInteract(interaction.id, leading.id, null)
                                        },
                                    )
                                }
                                partition.bottomTrailingPrimary?.let { trailing ->
                                    GlassButton(
                                        title = localizeInteractionActionLabel(trailing.label),
                                        prominent = trailing.tone != "danger",
                                        destructive = trailing.tone == "danger",
                                        enabled = enabled,
                                        height = 44.dp,
                                        font = UIKitFonts.subheadline,
                                        modifier = Modifier.weight(1f),
                                        onClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            onInteract(interaction.id, trailing.id, null)
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ApprovalFormBody(
    formAction: AapInteractionAction,
    formState: InteractionFormState,
    secondaryButtons: List<AapInteractionAction>,
    enabled: Boolean,
    validationWarning: String?,
    softFill: Color,
    hairline: Color,
    cardBackdrop: com.kyant.backdrop.backdrops.LayerBackdrop,
    onStateChange: (InteractionFormState) -> Unit,
    onSecondaryClick: (AapInteractionAction) -> Unit,
    onSubmit: (expectedStep: Int) -> Unit,
) {
    val c = UIKit.colors
    val field = formState.activeField

    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        // Multi-step segmented progress bar
        if (formState.isMultiStep) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                formState.fields.forEachIndexed { idx, f ->
                    val active = idx == formState.currentStep
                    val answered = formState.isFieldAnswered(f)
                    Box(
                        Modifier
                            .weight(1f)
                            .height(3.dp)
                            .clip(ContinuousCapsule)
                            .background(
                                when {
                                    active -> c.label
                                    answered -> c.green
                                    else -> hairline
                                },
                            )
                            .pressable(Press.None) { onStateChange(formState.jumpToStep(idx)) },
                    )
                }
            }
        }

        if (field != null) {
            FormFieldInputView(
                field = field,
                formState = formState,
                softFill = softFill,
                enabled = enabled,
                onStateChange = onStateChange,
            )
        }

        validationWarning?.let {
            UIKitText(it, font = UIKitFonts.caption, color = c.red)
        }
    }

    // Distinct Next vs Submit step button identities preventing penultimate-step premature submission!
    OnGlass(cardBackdrop) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(start = 10.dp, end = 10.dp, bottom = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (!formState.isFirstStep) {
                GlassButton(
                    title = "上一步",
                    enabled = enabled,
                    height = 44.dp,
                    font = UIKitFonts.subheadline,
                    modifier = Modifier.weight(1f),
                    onClick = { onStateChange(formState.previousStep(formState.currentStep)) },
                )
            } else if (secondaryButtons.isNotEmpty()) {
                val sec = secondaryButtons.first()
                GlassButton(
                    title = localizeInteractionActionLabel(sec.label),
                    destructive = sec.tone == "danger",
                    enabled = enabled,
                    height = 44.dp,
                    font = UIKitFonts.subheadline,
                    modifier = Modifier.weight(1f),
                    onClick = { onSecondaryClick(sec) },
                )
            }

            if (formState.isLastStep) {
                key("form_submit_${formState.currentStep}") {
                    GlassButton(
                        title = formAction.label.ifBlank { "发送回答" },
                        prominent = true,
                        enabled = enabled,
                        height = 44.dp,
                        font = UIKitFonts.subheadline,
                        modifier = Modifier.weight(1f),
                        onClick = { onSubmit(formState.currentStep) },
                    )
                }
            } else {
                key("form_next_${formState.currentStep}") {
                    GlassButton(
                        title = "下一步 (${formState.currentStep + 1}/${formState.fields.size})",
                        prominent = true,
                        enabled = enabled,
                        height = 44.dp,
                        font = UIKitFonts.subheadline,
                        modifier = Modifier.weight(1f),
                        onClick = { onStateChange(formState.advanceStep(formState.currentStep)) },
                    )
                }
            }
        }
    }
}

@Composable
private fun FormFieldInputView(
    field: AapFormField,
    formState: InteractionFormState,
    softFill: Color,
    enabled: Boolean,
    onStateChange: (InteractionFormState) -> Unit,
) {
    val c = UIKit.colors
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        UIKitText(field.label, font = UIKitFonts.subheadline, weight = 500, color = c.label)
        field.description?.takeIf { it.isNotBlank() }?.let {
            UIKitText(it, font = UIKitFonts.caption, color = c.controlSecondaryLabel)
        }
        when (field.input.type) {
            "single_select" -> {
                val picked = formState.singleValues[field.id].orEmpty()
                val customSelected = picked == InteractionFormState.CUSTOM_SENTINEL
                val customText = formState.customInputs[field.id].orEmpty()
                Column(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(max = 200.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (opt in field.input.options.orEmpty()) {
                        val selected = picked == opt.value
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(14.dp))
                                .background(if (selected) c.primaryControlBackground.copy(alpha = 0.12f) else softFill)
                                .border(
                                    if (selected) 1.dp else 0.dp,
                                    if (selected) c.label.copy(alpha = 0.4f) else Color.Transparent,
                                    continuousRect(14.dp),
                                )
                                .pressable(Press.Dim, enabled = enabled) {
                                    onStateChange(formState.copy(singleValues = formState.singleValues + (field.id to opt.value)))
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                UIKitText(opt.label, font = UIKitFonts.subheadline, color = c.label)
                                opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                                    UIKitText(desc, font = UIKitFonts.caption, color = c.controlSecondaryLabel)
                                }
                            }
                            if (selected) UIKitSymbol("Check", size = 15.dp, tint = c.label)
                        }
                    }
                    if (field.input.allowCustom == true) {
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(14.dp))
                                .background(if (customSelected) c.primaryControlBackground.copy(alpha = 0.12f) else softFill)
                                .border(
                                    if (customSelected) 1.dp else 0.dp,
                                    if (customSelected) c.label.copy(alpha = 0.4f) else Color.Transparent,
                                    continuousRect(14.dp),
                                )
                                .pressable(Press.Dim, enabled = enabled) {
                                    onStateChange(
                                        formState.copy(
                                            singleValues = formState.singleValues + (field.id to InteractionFormState.CUSTOM_SENTINEL),
                                        ),
                                    )
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                UIKitText("其他（自定义输入）", font = UIKitFonts.subheadline, color = c.label, modifier = Modifier.weight(1f))
                                if (customSelected) UIKitSymbol("Check", size = 15.dp, tint = c.label)
                            }
                            if (customSelected) {
                                Box(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(10.dp))
                                        .background(softFill)
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                ) {
                                    if (customText.isEmpty()) {
                                        UIKitText(
                                            field.input.placeholder ?: "输入自定义回答…",
                                            font = UIKitFonts.subheadline,
                                            color = c.tertiaryLabel,
                                        )
                                    }
                                    BasicTextField(
                                        value = customText,
                                        onValueChange = {
                                            onStateChange(
                                                formState.copy(
                                                    singleValues = formState.singleValues + (field.id to InteractionFormState.CUSTOM_SENTINEL),
                                                    customInputs = formState.customInputs + (field.id to it),
                                                ),
                                            )
                                        },
                                        enabled = enabled,
                                        textStyle = UIKitFonts.subheadline.style(color = c.label),
                                        cursorBrush = SolidColor(c.label),
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                            }
                        }
                    }
                }
            }
            "multi_select" -> {
                val picked = formState.multiValues[field.id].orEmpty()
                val customText = formState.customInputs[field.id].orEmpty()
                val hasCustom = customText.isNotBlank()
                Column(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(max = 200.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (opt in field.input.options.orEmpty()) {
                        val selected = opt.value in picked
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(14.dp))
                                .background(if (selected) c.primaryControlBackground.copy(alpha = 0.12f) else softFill)
                                .pressable(Press.Dim, enabled = enabled) {
                                    val next = if (selected) picked - opt.value else picked + opt.value
                                    onStateChange(formState.copy(multiValues = formState.multiValues + (field.id to next)))
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol(if (selected) "SquareCheck" else "Square", size = 16.dp, tint = c.label)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                UIKitText(opt.label, font = UIKitFonts.subheadline, color = c.label)
                                opt.description?.takeIf { it.isNotBlank() }?.let { desc ->
                                    UIKitText(desc, font = UIKitFonts.caption, color = c.controlSecondaryLabel)
                                }
                            }
                        }
                    }
                    if (field.input.allowCustom == true) {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(14.dp))
                                .background(if (hasCustom) c.primaryControlBackground.copy(alpha = 0.12f) else softFill)
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol(if (hasCustom) "SquareCheck" else "Square", size = 16.dp, tint = c.label)
                            Box(Modifier.weight(1f)) {
                                if (customText.isEmpty()) {
                                    UIKitText(
                                        field.input.placeholder ?: "补充其他选项…",
                                        font = UIKitFonts.subheadline,
                                        color = c.tertiaryLabel,
                                    )
                                }
                                BasicTextField(
                                    value = customText,
                                    onValueChange = {
                                        onStateChange(formState.copy(customInputs = formState.customInputs + (field.id to it)))
                                    },
                                    enabled = enabled,
                                    textStyle = UIKitFonts.subheadline.style(color = c.label),
                                    cursorBrush = SolidColor(c.label),
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                    }
                }
            }
            else -> {
                val text = formState.textValues[field.id].orEmpty()
                val isSecret = field.input.secret == true
                var revealSecret by remember(field.id) { mutableStateOf(false) }
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(14.dp))
                        .background(softFill)
                        .padding(horizontal = 12.dp, vertical = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                        if (text.isEmpty()) {
                            UIKitText(
                                field.input.placeholder ?: if (isSecret) "输入密钥或口令…" else "输入回答…",
                                font = UIKitFonts.subheadline,
                                color = c.tertiaryLabel,
                            )
                        }
                        BasicTextField(
                            value = text,
                            onValueChange = { onStateChange(formState.copy(textValues = formState.textValues + (field.id to it))) },
                            enabled = enabled,
                            singleLine = isSecret,
                            visualTransformation = if (isSecret && !revealSecret) PasswordVisualTransformation() else VisualTransformation.None,
                            keyboardOptions = if (isSecret) {
                                KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false)
                            } else {
                                KeyboardOptions.Default
                            },
                            textStyle = UIKitFonts.subheadline.style(color = c.label),
                            cursorBrush = SolidColor(c.label),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    if (isSecret) {
                        Box(
                            Modifier
                                .size(28.dp)
                                .pressable(Press.Dim, label = if (revealSecret) "隐藏内容" else "显示内容") {
                                    revealSecret = !revealSecret
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitSymbol(
                                if (revealSecret) "EyeOff" else "Eye",
                                size = 15.dp,
                                tint = c.controlSecondaryLabel,
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun localizeInteractionActionLabel(raw: String): String =
    InteractionLabelLocalizer.localizeActionLabel(raw)

private fun localizeInteractionPlaceholder(actionId: String, raw: String): String {
    val trimmed = raw.trim()
    return when {
        trimmed.equals("Tell Claude what to do instead", ignoreCase = true) ||
            trimmed.equals("Deny with feedback", ignoreCase = true) ||
            (actionId == "deny_feedback" && trimmed.isEmpty()) -> "告诉 Agent 为什么拒绝，或改用什么方案…"
        trimmed.equals("What should change?", ignoreCase = true) -> "输入要调整的细节，发送反馈…"
        else -> raw
    }
}
