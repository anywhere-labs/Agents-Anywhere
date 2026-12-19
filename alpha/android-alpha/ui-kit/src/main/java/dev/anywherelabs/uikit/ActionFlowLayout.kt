package dev.anywherelabs.uikit

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Apple HIG action-flow layout template for confirmation, pairing, onboarding, and result sheets:
 * centered hero badge + title + subtitle + scrollable middle content + pinned bottom button stack.
 */
@Composable
fun ActionFlowLayout(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    hero: (@Composable () -> Unit)? = null,
    horizontalPadding: Dp = UIKitMetrics.sheetContentPadding,
    contentSpacing: Dp = 14.dp,
    scrollable: Boolean = false,
    body: @Composable ColumnScope.() -> Unit = {},
    actions: @Composable ColumnScope.() -> Unit,
) {
    val c = UIKit.colors
    Column(modifier.fillMaxWidth()) {
        Column(
            Modifier
                .fillMaxWidth()
                .let { base ->
                    if (scrollable) base.weight(1f, fill = false).verticalScroll(rememberScrollState())
                    else base
                }
                .padding(horizontal = horizontalPadding, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(contentSpacing),
        ) {
            if (hero != null) {
                Box(contentAlignment = Alignment.Center) { hero() }
            }
            UIKitText(
                title,
                font = UIKitFonts.title3,
                weight = 600,
                color = c.label,
                align = TextAlign.Center,
            )
            if (!subtitle.isNullOrBlank()) {
                UIKitText(
                    subtitle,
                    font = UIKitFonts.subheadline,
                    color = c.secondaryLabel,
                    align = TextAlign.Center,
                )
            }
            body()
        }
        Spacer(Modifier.height(6.dp))
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = horizontalPadding, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            content = actions,
        )
    }
}
