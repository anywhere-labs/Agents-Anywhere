package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassKind
import dev.agentsanywhere.v3.design.OnGlass
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable

/**
 * Layer-2 Native Liquid Glass Composer:
 * - Queued messages strip (cancel / promote to steer)
 * - AAP `selections` capsules (model / reasoning / permission mode)
 * - Expandable Liquid Glass editor with attachment picker, send / steer, and stop button.
 */
@Composable
fun Composer(
    running: Boolean,
    disabled: Boolean,
    selections: List<AapSelection>,
    queued: List<AapQueuedMessage>,
    onSend: (text: String, delivery: String) -> Unit,
    onInterrupt: () -> Unit,
    onPickAttachment: () -> Unit,
    onSelectOption: (AapSelection) -> Unit,
    onCancelQueued: (String) -> Unit,
    onPromoteQueued: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val c = AA.colors
    var text by remember { mutableStateOf("") }
    val cardBackdrop = rememberLayerBackdrop()
    val canSend = !disabled && text.isNotBlank()

    Column(
        modifier = modifier
            .widthIn(max = AAMetrics.maximumContentWidth)
            .fillMaxWidth()
            .padding(horizontal = AAMetrics.composerExpandedHorizontalInset)
            .claimTouches(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Queued message chips
        if (queued.isNotEmpty()) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .glass(continuousRect(18.dp))
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                AAText("排队中 (${queued.size})", font = AAFonts.caption, color = c.controlSecondaryLabel)
                for (q in queued.take(3)) {
                    val preview = q.parts.firstOrNull { it.type == "text" }?.text ?: "附件消息"
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AAText(preview, font = AAFonts.footnote, color = c.label, maxLines = 1, modifier = Modifier.weight(1f))
                        Box(Modifier.pressable(Press.Dim, label = "插话发送") { onPromoteQueued(q.id) }) {
                            AAText("插话", font = AAFonts.caption, color = c.label)
                        }
                        Box(Modifier.pressable(Press.Dim, label = "取消排队") { onCancelQueued(q.id) }) {
                            AASymbol("X", size = 14.dp, tint = c.secondaryLabel)
                        }
                    }
                }
            }
        }

        // Primary composer Liquid Glass card
        Column(
            Modifier
                .fillMaxWidth()
                .glass(continuousRect(AAMetrics.composerExpandedCornerRadius), exportTo = cardBackdrop)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 28.dp, max = AAMetrics.composerEditorMaxHeight),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (text.isEmpty()) {
                    AAText(
                        if (disabled) "设备离线（只读模式）" else if (running) "输入以排队，或插话…" else "发消息给 Agent…",
                        font = AAFonts.body,
                        color = c.controlSecondaryLabel,
                    )
                }
                BasicTextField(
                    value = text,
                    onValueChange = { text = it },
                    enabled = !disabled,
                    textStyle = TextStyle(color = c.label, fontSize = 16.sp, lineHeight = 22.sp),
                    cursorBrush = SolidColor(c.label),
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            OnGlass(cardBackdrop) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    // Attachment button
                    Box(
                        Modifier
                            .size(AAMetrics.sendDiameter)
                            .pressable(Press.Scale, enabled = !disabled, label = "添加附件", onClick = onPickAttachment)
                            .glass(CircleShape, GlassKind.Button),
                        contentAlignment = Alignment.Center,
                    ) {
                        AASymbol("Plus", size = 18.dp, tint = c.label)
                    }

                    // Selection capsules (model / reasoning / permission)
                    Row(
                        Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (sel in selections.filter { it.placement != "overflow" }) {
                            val activeLabel = sel.options
                                ?.firstOrNull { it.value == sel.stringValue }
                                ?.let { it.shortLabel ?: it.label }
                                ?: sel.stringValue
                                ?: sel.label
                            Row(
                                Modifier
                                    .clip(RoundedCornerShape(50))
                                    .background(c.groupedFill)
                                    .pressable(Press.Dim, enabled = !disabled && sel.disabled != true) {
                                        onSelectOption(sel)
                                    }
                                    .padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                AAText(activeLabel, font = AAFonts.caption, color = c.label, maxLines = 1)
                            }
                        }
                    }

                    // Stop / Send circular glass prominent button
                    if (running && text.isBlank()) {
                        Box(
                            Modifier
                                .size(AAMetrics.sendDiameter)
                                .pressable(Press.Scale, label = "停止", onClick = onInterrupt)
                                .glass(CircleShape, GlassKind.Prominent),
                            contentAlignment = Alignment.Center,
                        ) {
                            AASymbol("SquareFill", size = 13.dp, tint = c.primaryControlForeground)
                        }
                    } else {
                        Box(
                            Modifier
                                .size(AAMetrics.sendDiameter)
                                .pressable(Press.Scale, enabled = canSend, label = "发送") {
                                    val outgoing = text
                                    text = ""
                                    onSend(outgoing, if (running) "queue" else "auto")
                                }
                                .glass(CircleShape, if (canSend) GlassKind.Prominent else GlassKind.Button),
                            contentAlignment = Alignment.Center,
                        ) {
                            AASymbol(
                                "ArrowUp",
                                size = 18.dp,
                                tint = if (canSend) c.primaryControlForeground else c.secondaryLabel,
                            )
                        }
                    }
                }
            }
        }
    }
}
