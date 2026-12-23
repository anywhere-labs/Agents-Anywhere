package dev.anywherelabs.uikit

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Semantic button roles matching iOS 26 `UIAlertAction.Style`. */
enum class AlertButtonRole {
    Cancel,
    Primary,
    Destructive,
}

/**
 * Shared iOS 26 `UIAlertController` Liquid Glass dialog surface:
 * - Portals to root [ModalPortalHost] outside the backdrop capture layer so callers anywhere in the tree
 *   refract and blur live underlying content without self-sampling cycles.
 * - Registers on-demand backdrop recording via [RegisterModalOverlay].
 * - Automatically lifts above the soft keyboard via `WindowInsets.ime`.
 */
@Composable
fun GlassAlertDialog(
    maxWidth: Dp = 340.dp,
    dismissEnabled: Boolean = true,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    ModalPortal {
        RegisterModalOverlay(occludesWorkspace = true, requestsBackdrop = true)
        BackHandler(enabled = dismissEnabled) { onDismiss() }
        val alertSurface = remember { MutableSurfaceState(SurfacePhase.Active) }
        val dark = LocalDark.current
        val enterProgress = remember { Animatable(0f) }
        LaunchedEffect(Unit) {
            enterProgress.animateTo(1f, iosSpring(0.24f, 0.86f))
        }
        val p = enterProgress.value
        val veilAlpha = (if (dark) 0.32f else 0.14f) * p.coerceIn(0f, 1f)
        val alertShape = continuousRect(28.dp)

        ModalFocusLayer {
            CompositionLocalProvider(LocalSurfaceState provides alertSurface) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .background(Color.Black.copy(alpha = veilAlpha))
                        .clickable(remember { MutableInteractionSource() }, null) {
                            if (dismissEnabled) onDismiss()
                        }
                        .windowInsetsPadding(WindowInsets.ime)
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        Modifier
                            .widthIn(max = maxWidth)
                            .fillMaxWidth()
                            .graphicsLayer {
                                val s = 0.94f + 0.06f * p
                                scaleX = s
                                scaleY = s
                                alpha = p.coerceIn(0f, 1f)
                            }
                            .glass(alertShape, GlassStyle.Sheet)
                            .clip(alertShape)
                            .clickable(remember { MutableInteractionSource() }, null) {}
                            .padding(22.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                        content = content,
                    )
                }
            }
        }
    }
}

/** Crisp translucent inset text field inside [GlassAlertDialog]. */
@Composable
fun GlassAlertTextField(
    value: String,
    placeholder: String,
    onValueChange: (String) -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val fontResolver = LocalUiFontFamilyResolver.current
    val fieldShape = continuousRect(14.dp)
    val fill = if (dark) Color.White.copy(alpha = 0.10f) else Color.Black.copy(alpha = 0.065f)
    val stroke = if (dark) Color.White.copy(alpha = 0.14f) else Color.Black.copy(alpha = 0.085f)

    Box(
        Modifier
            .fillMaxWidth()
            .clip(fieldShape)
            .background(fill)
            .border(0.5.dp, stroke, fieldShape)
            .padding(horizontal = 14.dp, vertical = 12.dp),
    ) {
        if (value.isEmpty() && placeholder.isNotBlank()) {
            UIKitText(placeholder, font = UIKitFonts.body, color = c.secondaryLabel, maxLines = 1)
        }
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            singleLine = true,
            textStyle = UIKitFonts.body.style(color = c.label, fontResolver = fontResolver),
            cursorBrush = SolidColor(c.label),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

/**
 * Distinct iOS 26 `UIAlertController` capsule action button hierarchy inside a translucent glass alert.
 */
@Composable
fun GlassAlertActionButton(
    title: String,
    role: AlertButtonRole,
    modifier: Modifier = Modifier,
    height: Dp = 44.dp,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed && enabled) 0.97f else 1f, UIKitMotion.liquidPress, label = "alertBtnScale")
    val pillShape = ContinuousCapsule

    val bgColor = when (role) {
        AlertButtonRole.Cancel -> if (dark) {
            Color.White.copy(alpha = if (!enabled) 0.06f else if (pressed) 0.21f else 0.13f)
        } else {
            Color.Black.copy(alpha = if (!enabled) 0.04f else if (pressed) 0.14f else 0.08f)
        }
        AlertButtonRole.Destructive -> c.red.copy(alpha = if (!enabled) 0.42f else if (pressed) 0.84f else 1f)
        AlertButtonRole.Primary -> c.primaryControlBackground.copy(alpha = if (!enabled) 0.36f else if (pressed) 0.84f else 1f)
    }

    val fgColor = when (role) {
        AlertButtonRole.Cancel -> if (enabled) c.label else c.label.copy(alpha = 0.38f)
        AlertButtonRole.Destructive -> Color.White.copy(alpha = if (enabled) 1f else 0.65f)
        AlertButtonRole.Primary -> c.primaryControlForeground.copy(alpha = if (enabled) 1f else 0.65f)
    }

    val borderBrush = when (role) {
        AlertButtonRole.Cancel -> Brush.verticalGradient(
            listOf(
                if (dark) Color.White.copy(alpha = 0.16f) else Color.Black.copy(alpha = 0.075f),
                if (dark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.05f),
            ),
        )
        AlertButtonRole.Destructive -> Brush.verticalGradient(
            listOf(Color.White.copy(alpha = 0.36f), Color.Transparent),
        )
        AlertButtonRole.Primary -> Brush.verticalGradient(
            listOf(Color.White.copy(alpha = if (dark) 0.48f else 0.26f), Color.Transparent),
        )
    }

    val shadowMod = when {
        !enabled -> Modifier
        role == AlertButtonRole.Destructive -> Modifier.iosDropShadow(
            shape = pillShape,
            radius = 8.dp,
            offsetY = 2.5.dp,
            color = c.red.copy(alpha = if (dark) 0.34f else 0.22f),
            punchOutInterior = false,
        )
        role == AlertButtonRole.Primary -> Modifier.iosDropShadow(
            shape = pillShape,
            radius = 8.dp,
            offsetY = 2.5.dp,
            color = Color.Black.copy(alpha = if (dark) 0.28f else 0.14f),
            punchOutInterior = false,
        )
        else -> Modifier
    }

    Box(
        modifier
            .height(height)
            .graphicsLayer {
                scaleX = scale
                scaleY = scale
            }
            .then(shadowMod)
            .background(bgColor, pillShape)
            .border(if (role == AlertButtonRole.Cancel) 0.5.dp else 1.dp, borderBrush, pillShape)
            .clip(pillShape)
            .let { base ->
                if (enabled) base.pressable(Press.None, label = title, interaction = interaction, onClick = onClick)
                else base
            }
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        UIKitText(
            text = title,
            font = UIKitFonts.body,
            weight = if (role == AlertButtonRole.Cancel) 500 else 600,
            color = fgColor,
            maxLines = 1,
        )
    }
}

/**
 * Standard HIG confirmation alert built on [GlassAlertDialog] + [GlassAlertActionButton].
 * Automatically switches from side-by-side buttons to stacked full-width buttons when either verb exceeds 6 chars.
 */
@Composable
fun GlassConfirmDialog(
    title: String,
    message: String? = null,
    confirmLabel: String,
    cancelLabel: String = LocalUIKitStrings.current.cancel,
    destructive: Boolean = false,
    busy: Boolean = false,
    busyLabel: String = LocalUIKitStrings.current.busy,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val c = UIKit.colors
    val confirmRole = if (destructive) AlertButtonRole.Destructive else AlertButtonRole.Primary
    val effectiveConfirm = if (busy) busyLabel else confirmLabel
    GlassAlertDialog(maxWidth = 344.dp, dismissEnabled = !busy, onDismiss = onDismiss) {
        UIKitText(title, font = UIKitFonts.headline, color = c.label)
        message?.takeIf { it.isNotBlank() }?.let {
            UIKitText(it, font = UIKitFonts.subheadline, color = c.secondaryLabel)
        }
        Spacer(Modifier.height(4.dp))
        if (confirmLabel.length > 6 || cancelLabel.length > 6) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                GlassAlertActionButton(
                    title = effectiveConfirm,
                    role = confirmRole,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !busy,
                    onClick = onConfirm,
                )
                GlassAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !busy,
                    onClick = onDismiss,
                )
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                GlassAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.weight(1f),
                    enabled = !busy,
                    onClick = onDismiss,
                )
                GlassAlertActionButton(
                    title = effectiveConfirm,
                    role = confirmRole,
                    modifier = Modifier.weight(1f),
                    enabled = !busy,
                    onClick = onConfirm,
                )
            }
        }
    }
}
