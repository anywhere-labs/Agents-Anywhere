package dev.anywherelabs.uikit

import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * iOS `UITableView(.insetGrouped)` / SwiftUI `Form` scrollable container.
 * Enforces standardized [UIKitMetrics.sheetContentPadding] margins and section rhythm.
 */
@Composable
fun InsetGroupedList(
    modifier: Modifier = Modifier,
    scrollState: ScrollState = rememberScrollState(),
    contentPadding: PaddingValues = PaddingValues(
        start = UIKitMetrics.sheetContentPadding,
        end = UIKitMetrics.sheetContentPadding,
        top = 8.dp,
        bottom = 28.dp,
    ),
    sectionSpacing: Dp = 18.dp,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier
            .fillMaxSize()
            .verticalScroll(scrollState)
            .padding(contentPadding),
        verticalArrangement = Arrangement.spacedBy(sectionSpacing),
        content = content,
    )
}

/**
 * Grouped inset card matching SwiftUI `Section(header, footer)` with borderless `c.sheetCard` fill
 * and uniform G2 continuous curvature ([UIKitMetrics.sheetCardCornerRadius]).
 */
@Composable
fun GroupedSection(
    modifier: Modifier = Modifier,
    header: String? = null,
    footer: String? = null,
    cornerRadius: Dp = UIKitMetrics.sheetCardCornerRadius,
    contentPadding: PaddingValues = PaddingValues(0.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    val c = UIKit.colors
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (!header.isNullOrBlank()) {
            UIKitText(
                header,
                font = UIKitFonts.subheadline,
                weight = 500,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 16.dp),
            )
        }
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(cornerRadius))
                .background(c.sheetCard)
                .padding(contentPadding),
            content = content,
        )
        if (!footer.isNullOrBlank()) {
            UIKitText(
                footer,
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 16.dp),
            )
        }
    }
}

/** 1-physical-pixel divider aligned to row text inside a [GroupedSection]. */
@Composable
fun GroupedDivider(
    indent: Dp = 56.dp,
    endIndent: Dp = 0.dp,
) {
    UIKitHairline(indent = indent, endIndent = endIndent)
}

/** Standard iOS disclosure row with optional leading symbol, trailing value, and chevron. */
@Composable
fun GroupedNavigationRow(
    title: String,
    symbol: String? = null,
    symbolTint: Color = UIKit.colors.secondaryLabel,
    value: String? = null,
    valueColor: Color = UIKit.colors.secondaryLabel,
    trailingSymbol: String = "ChevronRight",
    subtitle: String? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    Row(
        Modifier
            .fillMaxWidth()
            .pressable(Press.Dim, enabled = enabled, label = title, onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        if (!symbol.isNullOrBlank()) {
            Box(Modifier.width(24.dp), contentAlignment = Alignment.Center) {
                UIKitSymbol(symbol, size = 19.dp, tint = symbolTint)
            }
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            UIKitText(
                title,
                font = UIKitFonts.body,
                color = if (enabled) c.label else c.secondaryLabel,
                maxLines = 1,
            )
            if (!subtitle.isNullOrBlank()) {
                UIKitText(subtitle, font = UIKitFonts.footnote, color = c.secondaryLabel, maxLines = 2)
            }
        }
        if (!value.isNullOrBlank()) {
            UIKitText(
                value,
                font = UIKitFonts.subheadline,
                color = valueColor,
                tabularNums = true,
                maxLines = 1,
                align = TextAlign.End,
                modifier = Modifier.widthIn(max = 180.dp),
            )
        }
        UIKitSymbol(trailingSymbol, size = 14.dp, tint = c.tertiaryLabel)
    }
}

/**
 * Read-only or tappable (e.g. copyable) key/value info row inside a [GroupedSection]
 * with full-width trailing alignment and truncation protection.
 */
@Composable
fun GroupedValueRow(
    title: String,
    value: String,
    mono: Boolean = false,
    tabularNums: Boolean = !mono,
    valueColor: Color = UIKit.colors.secondaryLabel,
    symbol: String? = null,
    trailingSymbol: String? = null,
    maxValueLines: Int = 1,
    onClick: (() -> Unit)? = null,
) {
    val c = UIKit.colors
    Row(
        Modifier
            .fillMaxWidth()
            .let { base -> if (onClick != null) base.pressable(Press.Dim, label = title, onClick = onClick) else base }
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (!symbol.isNullOrBlank()) {
            Box(Modifier.width(24.dp), contentAlignment = Alignment.Center) {
                UIKitSymbol(symbol, size = 19.dp, tint = c.secondaryLabel)
            }
        }
        UIKitText(title, font = UIKitFonts.body, color = c.label, maxLines = 1)
        UIKitText(
            value,
            font = UIKitFonts.subheadline,
            color = valueColor,
            mono = mono,
            tabularNums = tabularNums,
            maxLines = maxValueLines,
            align = TextAlign.End,
            modifier = Modifier.weight(1f),
        )
        if (!trailingSymbol.isNullOrBlank()) {
            UIKitSymbol(trailingSymbol, size = 14.dp, tint = c.secondaryLabel)
        }
    }
}

/** Settings switch row powered by [GlassSwitch]. */
@Composable
fun GroupedToggleRow(
    title: String,
    subtitle: String? = null,
    checked: Boolean,
    enabled: Boolean = true,
    contentPadding: PaddingValues = PaddingValues(horizontal = 18.dp, vertical = 12.dp),
    onCheckedChange: (Boolean) -> Unit,
) {
    val c = UIKit.colors
    Row(
        Modifier
            .fillMaxWidth()
            .padding(contentPadding),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            UIKitText(title, font = UIKitFonts.body, color = if (enabled) c.label else c.secondaryLabel)
            if (!subtitle.isNullOrBlank()) {
                UIKitText(subtitle, font = UIKitFonts.caption, color = c.secondaryLabel)
            }
        }
        GlassSwitch(checked = checked, enabled = enabled, onChange = onCheckedChange)
    }
}

/** Single-selection checkmark row matching iOS `UITableViewCell.AccessoryType.checkmark`. */
@Composable
fun GroupedCheckRow(
    title: String,
    subtitle: String? = null,
    selected: Boolean,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    Row(
        Modifier
            .fillMaxWidth()
            .pressable(Press.Dim, enabled = enabled, label = title, onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            UIKitText(
                title,
                font = UIKitFonts.body,
                weight = if (selected) 600 else 400,
                color = if (enabled) c.label else c.secondaryLabel,
            )
            if (!subtitle.isNullOrBlank()) {
                UIKitText(subtitle, font = UIKitFonts.caption, color = c.secondaryLabel)
            }
        }
        if (selected) {
            UIKitSymbol("Check", size = 18.dp, tint = c.label)
        }
    }
}

/** Tappable action row inside a [GroupedSection] (supports monochrome default or red destructive role). */
@Composable
fun GroupedActionRow(
    title: String,
    symbol: String? = null,
    destructive: Boolean = false,
    enabled: Boolean = true,
    centered: Boolean = false,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    val tint = when {
        !enabled -> c.tertiaryLabel
        destructive -> c.red
        else -> c.label
    }
    Row(
        Modifier
            .fillMaxWidth()
            .pressable(Press.Dim, enabled = enabled, label = title, onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = if (centered) Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally) else Arrangement.spacedBy(14.dp),
    ) {
        if (!symbol.isNullOrBlank()) {
            Box(Modifier.width(if (centered) 20.dp else 24.dp), contentAlignment = Alignment.Center) {
                UIKitSymbol(symbol, size = 19.dp, tint = tint)
            }
        }
        UIKitText(
            title,
            font = UIKitFonts.body,
            weight = if (centered || destructive) 500 else 400,
            color = tint,
            maxLines = 1,
        )
    }
}
