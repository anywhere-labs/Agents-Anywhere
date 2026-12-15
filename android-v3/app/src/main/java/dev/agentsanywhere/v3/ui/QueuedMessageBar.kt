package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.composer.QueuedMessageRecall
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable

/**
 * 1:1 Android counterpart to iOS `ConversationChrome.swift` `queuedTray` (`6a2e873cd`):
 * - Exact outer width matching `[+] + [Composer]` (`14.dp` horizontal inset, `maxWidth = 780.dp`).
 * - Single-row height `48.dp` and corner radius `24.dp` matching the resting Composer capsule.
 * - Multi-item unified Liquid Glass card separated by `0.5.dp` inset hairlines, scrollable above 3 rows.
 * - Trailing `34.dp` circular action buttons aligned with the Composer Send/Stop circle:
 *   `⚡` immediate steer, `✏️` lossless recall into composer (text + attachments), `×` cancel.
 * - Long-press reveals full Chinese label menu (`立即插话` / `编辑并撤回输入框` / `复制内容` / `移出队列`).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun QueuedMessageBar(
    items: List<AapQueuedMessage>,
    canSteer: Boolean,
    onSteer: (AapQueuedMessage) -> Unit,
    onEdit: (AapQueuedMessage) -> Unit,
    onCancel: (AapQueuedMessage) -> Unit,
    onCopy: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (items.isEmpty()) return
    val c = AA.colors
    val dark = LocalDark.current
    val haptics = LocalHapticFeedback.current
    var menuItem by remember { mutableStateOf<AapQueuedMessage?>(null) }

    val primaryFill = if (dark) Color.White.copy(alpha = 0.14f) else Color.Black.copy(alpha = 0.09f)
    val secondaryFill = if (dark) Color.White.copy(alpha = 0.065f) else Color.Black.copy(alpha = 0.045f)
    val dividerColor = if (dark) Color.White.copy(alpha = 0.09f) else Color.Black.copy(alpha = 0.08f)

    val rowContent: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth()) {
            items.forEachIndexed { index, item ->
                if (index > 0) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                            .height(0.5.dp)
                            .background(dividerColor),
                    )
                }
                val preview = QueuedMessageRecall.previewText(item)
                val attachmentCount = QueuedMessageRecall.attachmentCount(item)

                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .combinedClickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClick = {},
                            onLongClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                menuItem = item
                            },
                        )
                        .padding(start = 16.dp, end = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    AASymbol("Clock", size = 17.dp, tint = c.controlSecondaryLabel)

                    Row(
                        Modifier.weight(1f),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        AAText(
                            text = preview,
                            font = AAFonts.callout,
                            color = c.label,
                            maxLines = 1,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (attachmentCount > 0) {
                            Row(
                                Modifier
                                    .clip(RoundedCornerShape(50))
                                    .background(secondaryFill)
                                    .padding(horizontal = 7.dp, vertical = 3.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                AASymbol("File", size = 12.dp, tint = c.controlSecondaryLabel)
                                AAText("$attachmentCount", font = AAFonts.caption2, color = c.controlSecondaryLabel)
                            }
                        }
                    }

                    Row(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (canSteer) {
                            QueuedCircleAction(
                                symbol = "Zap",
                                iconSize = 15.dp,
                                fill = primaryFill,
                                tint = c.label,
                                label = "立即插话",
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onSteer(item)
                                },
                            )
                        }
                        QueuedCircleAction(
                            symbol = "Pencil",
                            iconSize = 15.dp,
                            fill = secondaryFill,
                            tint = c.controlSecondaryLabel,
                            label = "编辑排队消息",
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onEdit(item)
                            },
                        )
                        QueuedCircleAction(
                            symbol = "X",
                            iconSize = 15.dp,
                            fill = secondaryFill,
                            tint = c.controlSecondaryLabel,
                            label = "取消排队",
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onCancel(item)
                            },
                        )
                    }
                }
            }
        }
    }

    Box(
        modifier = modifier
            .widthIn(max = 780.dp)
            .fillMaxWidth()
            .padding(horizontal = 14.dp)
            .claimTouches()
            .glass(continuousRect(24.dp)),
    ) {
        if (items.size > 3) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 48.dp * 3 + 12.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                rowContent()
            }
        } else {
            rowContent()
        }
    }

    // Long-press action sheet with full Chinese labels
    val selected = menuItem
    AASheet(visible = selected != null, onDismiss = { menuItem = null }, allowsLarge = false) {
        val current = selected ?: return@AASheet
        val draft = QueuedMessageRecall.extractDraft(current)
        SheetHeader(title = "排队消息操作") { menuItem = null }
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (canSteer) {
                QueueMenuOptionRow("立即插话", "Zap", destructive = false) {
                    menuItem = null
                    onSteer(current)
                }
            }
            QueueMenuOptionRow("编辑并撤回输入框", "Pencil", destructive = false) {
                menuItem = null
                onEdit(current)
            }
            if (draft.text.isNotBlank()) {
                QueueMenuOptionRow("复制内容", "Copy", destructive = false) {
                    menuItem = null
                    onCopy(draft.text)
                }
            }
            QueueMenuOptionRow("移出队列", "Trash2", destructive = true) {
                menuItem = null
                onCancel(current)
            }
        }
    }
}

@Composable
private fun QueuedCircleAction(
    symbol: String,
    iconSize: Dp,
    fill: Color,
    tint: Color,
    label: String,
    onClick: () -> Unit,
) {
    Box(
        Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(fill)
            .pressable(Press.Scale, label = label, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        AASymbol(symbol, size = iconSize, tint = tint)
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
