package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.GlassCapsule
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.ContinuousCapsule

/**
 * 1:1 Android counterpart to iOS `TodoDockPill.swift`:
 * - Combines the expandable Todo checklist capsule (`待办 done/total ⌃`) and Scroll-to-Bottom
 *   (`↓ 到底部`) directly above QueuedBar / ApprovalDock / Composer.
 * - When Todo pill is visible, Scroll-to-Bottom smoothly shrinks to a compact `36.dp` circle `↓`.
 * - Hidden automatically once all steps complete (enforced via `AapChecklistLogic.shouldDisplayPill`).
 */
@Composable
fun ConversationFloatingPillRow(
    showsTodo: Boolean,
    progress: AapChecklistProgress?,
    entries: List<AapChecklistEntry>?,
    isLoadingTodo: Boolean,
    todoError: String?,
    showsScrollToBottom: Boolean,
    isTodoExpanded: Boolean,
    onToggleTodoExpanded: () -> Unit,
    onRetryTodo: () -> Unit,
    onScrollToBottom: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current
    val effectiveExpanded = showsTodo && isTodoExpanded && progress != null
    val softFill = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.05f)
    val hairline = if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.07f)

    Column(
        modifier = modifier
            .widthIn(max = 780.dp)
            .fillMaxWidth(),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Expanded floating Liquid Glass checklist card
        AnimatedVisibility(
            visible = effectiveExpanded,
            enter = fadeIn(UIKitMotion.iosTween(170)) + scaleIn(
                animationSpec = iosSpring(0.23f, 0.90f),
                initialScale = 0.94f,
                transformOrigin = TransformOrigin(0.5f, 1f),
            ),
            exit = fadeOut(UIKitMotion.iosTween(120)) + scaleOut(
                animationSpec = UIKitMotion.iosTween(120),
                targetScale = 0.96f,
                transformOrigin = TransformOrigin(0.5f, 1f),
            ),
        ) {
            val prog = progress ?: return@AnimatedVisibility
            val cardShape = continuousRect(24.dp)
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 14.dp, end = 14.dp, bottom = 8.dp)
                    .claimTouches()
                    .glass(cardShape)
                    .clip(cardShape),
            ) {
                // Header
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    UIKitSymbol("FileText", size = 15.dp, tint = c.controlSecondaryLabel)
                    UIKitText(l10n("待办事项"), font = UIKitFonts.subheadline, weight = 600, color = c.label, maxLines = 1)
                    if (prog.total > 0) {
                        Box(
                            Modifier
                                .clip(ContinuousCapsule)
                                .background(softFill)
                                .padding(horizontal = 8.dp, vertical = 2.dp),
                        ) {
                            UIKitText("${prog.done}/${prog.total}", font = UIKitFonts.caption, weight = 600, color = c.label)
                        }
                    }
                    Spacer(Modifier.weight(1f))
                    Box(
                        Modifier
                            .size(28.dp)
                            .pressable(Press.Scale, label = l10n("收起待办事项"), onClick = onToggleTodoExpanded)
                            .clip(CircleShape)
                            .background(softFill),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitSymbol("X", size = 13.dp, tint = c.controlSecondaryLabel)
                    }
                }

                // Animated 2dp progress hairline
                val animatedFraction by animateFloatAsState(
                    targetValue = prog.fraction.toFloat(),
                    animationSpec = iosSpring(0.22f, 0.96f),
                    label = "todoProgress",
                )
                Box(Modifier.fillMaxWidth().height(if (prog.total > 0) 2.dp else 0.5.dp).background(hairline)) {
                    if (prog.total > 0) {
                        val barColor = when {
                            prog.hasFailed -> c.red
                            prog.done >= prog.total -> c.green
                            else -> c.label.copy(alpha = 0.72f)
                        }
                        Box(
                            Modifier
                                .fillMaxWidth(animatedFraction.coerceIn(0f, 1f))
                                .height(2.dp)
                                .background(barColor),
                        )
                    }
                }

                // Checklist body
                when {
                    !entries.isNullOrEmpty() -> {
                        val listContent: @Composable () -> Unit = {
                            Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp)) {
                                entries.forEachIndexed { idx, entry ->
                                    ChecklistEntryRow(entry)
                                    if (idx < entries.lastIndex) {
                                        UIKitHairline(indent = 28.dp, color = hairline)
                                    }
                                }
                            }
                        }
                        if (entries.size > 6) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = 244.dp)
                                    .verticalScroll(rememberScrollState()),
                            ) {
                                listContent()
                            }
                        } else {
                            listContent()
                        }
                    }
                    todoError != null && !isLoadingTodo -> {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            UIKitSymbol("CircleAlert", size = 15.dp, tint = c.red)
                            UIKitText(
                                todoError.ifBlank { l10n("无法加载待办事项") },
                                font = UIKitFonts.footnote,
                                color = c.controlSecondaryLabel,
                                maxLines = 2,
                                modifier = Modifier.weight(1f),
                            )
                            Box(
                                Modifier
                                    .clip(ContinuousCapsule)
                                    .background(softFill)
                                    .pressable(Press.Dim, onClick = onRetryTodo)
                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                            ) {
                                UIKitText(l10n("重试"), font = UIKitFonts.footnote, weight = 600, color = c.label)
                            }
                        }
                    }
                    else -> {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            UIKitSpinner(14.dp)
                            UIKitText(l10n("正在加载待办事项…"), font = UIKitFonts.footnote, color = c.controlSecondaryLabel)
                        }
                    }
                }
            }
        }

        // Trigger row: ALWAYS stably mounted (zero outer `if` teardown!) so `[↓ 到底部]` and Todo
        // pill play full enter AND exit fade/scale animations smoothly without hard pop-out flicker.
        // Spacing lives inside each AnimatedVisibility child so when both are hidden the row is 0dp.
        Row(
            Modifier.claimTouches(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AnimatedVisibility(
                visible = showsTodo && progress != null,
                enter = fadeIn(UIKitMotion.iosTween(140)) + scaleIn(iosSpring(0.22f, 0.92f), initialScale = 0.85f),
                exit = fadeOut(UIKitMotion.iosTween(110)) + scaleOut(UIKitMotion.iosTween(110), targetScale = 0.85f),
            ) {
                val prog = progress ?: return@AnimatedVisibility
                val chevronRot by animateFloatAsState(
                    targetValue = if (effectiveExpanded) 0f else 180f,
                    animationSpec = iosSpring(0.21f, 0.94f),
                    label = "todoChevron",
                )
                Box(Modifier.padding(bottom = 10.dp, end = if (showsScrollToBottom) 8.dp else 0.dp)) {
                    GlassCapsule(
                        minHeight = 36.dp,
                        horizontal = 13.dp,
                        modifier = Modifier.pressable(Press.Scale, label = l10n("待办事项")) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onToggleTodoExpanded()
                        },
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            when {
                                prog.hasFailed -> UIKitSymbol("CircleAlert", size = 14.dp, tint = c.red)
                                prog.hasInProgress -> UIKitSpinner(14.dp, color = c.label)
                                else -> UIKitSymbol("FileText", size = 14.dp, tint = c.controlSecondaryLabel)
                            }
                            UIKitText(
                                if (prog.total > 0) l10n("待办 {0}/{1}", prog.done, prog.total) else l10n("待办事项"),
                                font = UIKitFonts.footnote,
                                weight = 500,
                                color = c.label,
                                maxLines = 1,
                            )
                            UIKitSymbol(
                                "ChevronDown",
                                size = 12.dp,
                                tint = c.controlSecondaryLabel,
                                modifier = Modifier.graphicsLayer { rotationZ = chevronRot },
                            )
                        }
                    }
                }
            }

            AnimatedVisibility(
                visible = showsScrollToBottom,
                enter = fadeIn(UIKitMotion.iosTween(140)) + scaleIn(iosSpring(0.22f, 0.92f), initialScale = 0.85f),
                exit = fadeOut(UIKitMotion.iosTween(110)) + scaleOut(UIKitMotion.iosTween(110), targetScale = 0.85f),
            ) {
                val compactCircle = showsTodo && progress != null
                Box(Modifier.padding(bottom = 10.dp)) {
                    if (compactCircle) {
                        Box(
                            Modifier
                                .size(36.dp)
                                .pressable(Press.Scale, label = l10n("滚动到底部")) {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onScrollToBottom()
                                }
                                .glass(CircleShape),
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitSymbol("ArrowDown", size = 15.dp, tint = c.label)
                        }
                    } else {
                        GlassCapsule(
                            minHeight = 36.dp,
                            horizontal = 14.dp,
                            modifier = Modifier.pressable(Press.Scale, label = l10n("滚动到底部")) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onScrollToBottom()
                            },
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                UIKitSymbol("ArrowDown", size = 14.dp, tint = c.label)
                                UIKitText(l10n("到底部"), font = UIKitFonts.footnote, weight = 500, color = c.label, maxLines = 1)
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ChecklistEntryRow(entry: AapChecklistEntry) {
    val c = UIKit.colors
    val completed = entry.status == "completed"
    val skipped = entry.status == "skipped"
    Row(
        Modifier
            .fillMaxWidth()
            .padding(vertical = 8.dp, horizontal = 2.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.padding(top = 2.dp).size(16.dp), contentAlignment = Alignment.Center) {
            when (entry.status) {
                "completed" -> UIKitSymbol("CircleCheck", size = 15.dp, tint = c.green)
                "in_progress" -> UIKitSpinner(14.dp, color = c.label)
                "failed" -> UIKitSymbol("CircleAlert", size = 15.dp, tint = c.red)
                "skipped" -> UIKitSymbol("CircleMinus", size = 15.dp, tint = c.tertiaryLabel)
                else -> UIKitSymbol("Circle", size = 14.dp, tint = c.tertiaryLabel)
            }
        }
        UIKitText(
            text = entry.text,
            font = UIKitFonts.footnote,
            color = if (completed || skipped) c.secondaryLabel else c.label,
            weight = if (entry.status == "in_progress") 500 else 400,
            modifier = Modifier.weight(1f),
        )
    }
}
