package dev.anywherelabs.uikit

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp

/** Semantic tone for [GlassToastHost]. */
enum class ToastTone {
    Neutral,
    Success,
    Warning,
    Danger,
}

data class GlassToastData(
    val message: String,
    val tone: ToastTone = ToastTone.Neutral,
    val actionLabel: String? = null,
    val onAction: (() -> Unit)? = null,
)

/**
 * Top-floating Liquid Glass toast capsule mirroring iOS HIG status banners:
 * uses high-contrast `c.label` body copy paired with a semantic status indicator dot
 * (preserving WCAG AA contrast in Light mode instead of low-contrast yellow/green text).
 */
@Composable
fun GlassToastHost(
    toast: GlassToastData?,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.statusBars)
            .padding(top = UIKitMetrics.toastTop, start = 16.dp, end = 16.dp),
        contentAlignment = Alignment.TopCenter,
    ) {
        AnimatedVisibility(
            visible = toast != null,
            enter = fadeIn(UIKitMotion.iosTween(170)) + slideInVertically(iosSpring(0.24f, 0.90f)) { -it / 2 },
            exit = fadeOut(UIKitMotion.iosTween(120)) + slideOutVertically(UIKitMotion.iosTween(120)) { -it / 2 },
        ) {
            RegisterModalOverlay(occludesWorkspace = false, requestsBackdrop = true)
            val current = toast ?: return@AnimatedVisibility
            val c = UIKit.colors
            val dotColor = when (current.tone) {
                ToastTone.Danger -> c.red
                ToastTone.Warning -> c.orange
                ToastTone.Success -> c.green
                ToastTone.Neutral -> null
            }
            val textColor = if (current.tone == ToastTone.Danger) c.red else c.label
            GlassCapsule(
                minHeight = 38.dp,
                horizontal = UIKitMetrics.toastPaddingHorizontal,
                vertical = UIKitMetrics.toastPaddingVertical,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (dotColor != null) {
                        Box(Modifier.size(7.dp).clip(CircleShape).background(dotColor))
                    }
                    UIKitText(current.message, font = UIKitFonts.footnote, color = textColor, maxLines = 2)
                    val label = current.actionLabel
                    val action = current.onAction
                    if (label != null && action != null) {
                        UIKitText(
                            text = label,
                            font = UIKitFonts.footnote,
                            weight = 600,
                            color = c.label,
                            modifier = Modifier
                                .pressable(Press.Dim, label = label) {
                                    onDismiss()
                                    action()
                                }
                                .padding(horizontal = 4.dp, vertical = 4.dp),
                        )
                    }
                }
            }
        }
    }
}
