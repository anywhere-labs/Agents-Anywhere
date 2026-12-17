package dev.anywherelabs.uikit

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Standardized iOS-style rounded input field using G2 continuous corners and theme tokens.
 * Supply [label] for labeled form rows; omit for standalone inline fields.
 */
@Composable
fun GlassTextField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    placeholder: String = "",
    enabled: Boolean = true,
    singleLine: Boolean = true,
    mono: Boolean = false,
    cornerRadius: Dp = 14.dp,
    containerColor: Color = UIKit.colors.sheetCard,
    borderColor: Color = UIKit.colors.separator,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val c = UIKit.colors
    val fontResolver = LocalUiFontFamilyResolver.current
    val shape = continuousRect(cornerRadius)
    val fieldRow: @Composable (Modifier) -> Unit = { rowMod ->
        Row(
            rowMod
                .fillMaxWidth()
                .clip(shape)
                .background(containerColor)
                .border(0.75.dp, borderColor, shape)
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            leading?.invoke()
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                if (value.isEmpty() && placeholder.isNotBlank()) {
                    UIKitText(placeholder, font = UIKitFonts.body, color = c.tertiaryLabel, maxLines = 1)
                }
                BasicTextField(
                    value = value,
                    onValueChange = onValueChange,
                    enabled = enabled,
                    singleLine = singleLine,
                    keyboardOptions = keyboardOptions,
                    keyboardActions = keyboardActions,
                    visualTransformation = visualTransformation,
                    textStyle = UIKitFonts.body.style(color = if (enabled) c.label else c.secondaryLabel, mono = mono, fontResolver = fontResolver),
                    cursorBrush = SolidColor(c.label),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            trailing?.invoke()
        }
    }
    if (!label.isNullOrBlank()) {
        Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            UIKitText(label, font = UIKitFonts.footnote, color = c.secondaryLabel)
            fieldRow(Modifier)
        }
    } else {
        fieldRow(modifier)
    }
}

/**
 * Standardized iOS-style G2 capsule search bar with leading magnifying glass and clear button.
 */
@Composable
fun GlassSearchField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = LocalUIKitStrings.current.searchPlaceholder,
    containerColor: Color = UIKit.colors.sheetCard,
) {
    val c = UIKit.colors
    val strings = LocalUIKitStrings.current
    val fontResolver = LocalUiFontFamilyResolver.current
    Row(
        modifier
            .fillMaxWidth()
            .clip(ContinuousCapsule)
            .background(containerColor)
            .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        UIKitSymbol("Search", size = 16.dp, tint = c.secondaryLabel)
        Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (value.isEmpty()) {
                UIKitText(placeholder, font = UIKitFonts.subheadline, color = c.tertiaryLabel, maxLines = 1)
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = UIKitFonts.subheadline.style(color = c.label, fontResolver = fontResolver),
                cursorBrush = SolidColor(c.label),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (value.isNotEmpty()) {
            Box(
                Modifier
                    .pressable(Press.Dim, label = strings.clearSearch) { onValueChange("") }
                    .padding(2.dp),
            ) {
                UIKitSymbol("X", size = 15.dp, tint = c.secondaryLabel)
            }
        }
    }
}
