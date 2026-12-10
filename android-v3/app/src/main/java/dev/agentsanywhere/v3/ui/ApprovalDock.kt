package dev.agentsanywhere.v3.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.OnGlass
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass

/**
 * Layer-2 Native Liquid Glass Approval & Interaction Dock (pinned directly above Composer).
 * Driven directly by AAP v0.1 `Snapshot.interactions` metadata so approvals are instant and native.
 */
@Composable
fun ApprovalDock(
    interactions: List<AapInteraction>,
    onAction: (interactionId: String, action: AapInteractionAction) -> Unit,
    modifier: Modifier = Modifier,
) {
    val active = interactions.firstOrNull { it.blocking } ?: interactions.firstOrNull() ?: return
    val c = AA.colors
    val cardBackdrop = rememberLayerBackdrop()

    Column(
        modifier = modifier
            .widthIn(max = AAMetrics.maximumContentWidth)
            .fillMaxWidth()
            .padding(horizontal = AAMetrics.dockOuterHorizontalInset)
            .claimTouches()
            .glass(continuousRect(AAMetrics.dockCornerRadius), exportTo = cardBackdrop)
            .padding(horizontal = AAMetrics.dockPaddingHorizontal, vertical = AAMetrics.dockPaddingVertical),
        verticalArrangement = Arrangement.spacedBy(AAMetrics.dockSpacing),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            AASymbol("ShieldAlert", size = AAMetrics.dockIcon, tint = c.orange)
            AAText(
                active.title,
                font = AAFonts.headline,
                color = c.label,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            if (interactions.size > 1) {
                AAText("1/${interactions.size}", font = AAFonts.caption, color = c.controlSecondaryLabel)
            }
        }
        active.summary?.takeIf { it.isNotBlank() }?.let { summary ->
            AAText(
                summary,
                font = AAFonts.footnote,
                color = c.controlSecondaryLabel,
                maxLines = 3,
            )
        }
        OnGlass(cardBackdrop) {
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (action in active.actions.take(3)) {
                    GlassButton(
                        title = action.label,
                        prominent = action.tone == "accent",
                        destructive = action.tone == "danger",
                        height = 42.dp,
                        font = AAFonts.subheadline,
                        modifier = Modifier.weight(1f),
                        onClick = { onAction(active.id, action) },
                    )
                }
            }
        }
    }
}
