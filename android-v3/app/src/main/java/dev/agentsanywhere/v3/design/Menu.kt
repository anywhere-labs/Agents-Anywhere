package dev.agentsanywhere.v3.design

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt

/** One row of an iOS menu: title on the left, symbol on the right; `divider` starts a new group above it. */
data class MenuItem(
    val title: String,
    val symbol: String? = null,
    val destructive: Boolean = false,
    val divider: Boolean = false,
    val enabled: Boolean = true,
    val action: () -> Unit,
)

/** A menu request: items and the anchor (root coordinates, px) it opens from. */
class MenuRequest(val items: List<MenuItem>, val anchor: Rect, val alignEnd: Boolean = false)

/**
 * iOS 27 Liquid Glass context menu / `UIMenu` popover: rounded Liquid Glass card (`22.dp` continuous corners,
 * `266.dp` wide), `44.dp` rows, symbols on the right, group separators, scaling in from the anchor with
 * live backdrop bevel refraction and calibrated modal elevation shadow. Tapping outside or Back closes it.
 */
@Composable
fun AAMenuHost(
    request: MenuRequest?,
    onDismiss: () -> Unit,
    dismissOnAction: Boolean = true,
) {
    var current by remember { mutableStateOf<MenuRequest?>(null) }
    val appear = remember { Animatable(0f) }
    LaunchedEffect(request) {
        if (request != null) {
            current = request
            appear.snapTo(0f)
            appear.animateTo(1f, iosSpring(AAMotion.menuOpenSpring.response, AAMotion.menuOpenSpring.dampingRatio))
        } else if (current != null) {
            appear.animateTo(0f, iosSpring(AAMotion.menuCloseSpring.response, AAMotion.menuCloseSpring.dampingRatio))
            current = null
        }
    }
    val menu = current ?: return
    RegisterGlassOverlay()
    BackHandler { onDismiss() }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val density = LocalDensity.current
        val dark = LocalDark.current
        val screenW = with(density) { maxWidth.toPx() }
        val screenH = with(density) { maxHeight.toPx() }
        val menuWidthDp = maxOf(AAMetrics.menuWidth, 266.dp)
        val width = with(density) { menuWidthDp.toPx() }
        val rowH = with(density) { AAMetrics.menuRowHeight.toPx() }
        val height = (menu.items.size * rowH + menu.items.count { it.divider } * with(density) { 7.dp.toPx() })
            .coerceAtMost(screenH * 0.72f)
        val margin = with(density) { 12.dp.toPx() }
        val x = (if (menu.alignEnd) menu.anchor.right - width else menu.anchor.left).coerceIn(margin, screenW - width - margin)
        val below = menu.anchor.bottom + with(density) { 8.dp.toPx() }
        val opensUp = below + height > screenH - margin * 3
        val y = if (opensUp) (menu.anchor.top - height - with(density) { 8.dp.toPx() }).coerceAtLeast(margin) else below

        // Subtle iOS UIMenu dismiss veil so underlying colors & rows remain bright through the Liquid Glass popover.
        val menuScrim = Color.Black.copy(alpha = if (dark) 0.16f else 0.05f)
        Box(
            Modifier
                .fillMaxSize()
                .clickable(remember { MutableInteractionSource() }, null) { onDismiss() }
                .graphicsLayer { alpha = appear.value.coerceIn(0f, 1f) }
                .background(menuScrim),
        )

        val menuShape = continuousRect(AAMetrics.menuCornerRadius)
        val hairlineColor = if (dark) Color.White.copy(alpha = 0.11f) else Color.Black.copy(alpha = 0.085f)
        val groupBandColor = if (dark) Color.White.copy(alpha = 0.075f) else Color.Black.copy(alpha = 0.048f)
        val rowHighlightColor = if (dark) Color.White.copy(alpha = 0.11f) else Color.Black.copy(alpha = 0.06f)

        Column(
            Modifier
                .offset { IntOffset(x.roundToInt(), y.roundToInt()) }
                .width(menuWidthDp)
                .heightIn(max = with(density) { (screenH * 0.72f).toDp() })
                .graphicsLayer {
                    val p = appear.value
                    alpha = p.coerceIn(0f, 1f)
                    scaleX = 0.6f + 0.4f * p
                    scaleY = 0.6f + 0.4f * p
                    transformOrigin = TransformOrigin(if (menu.alignEnd) 1f else 0f, if (opensUp) 1f else 0f)
                }
                .glass(menuShape, GlassKind.Sheet)
                .clip(menuShape)
                .verticalScroll(rememberScrollState()),
        ) {
            menu.items.forEachIndexed { idx, item ->
                key(idx, item.title) {
                    if (item.divider) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(7.dp)
                                .background(groupBandColor),
                        )
                    } else if (idx > 0) {
                        AAHairline(color = hairlineColor)
                    }
                    val baseColor = if (item.destructive) AA.colors.red else AA.colors.label
                    val color = if (item.enabled) baseColor else baseColor.copy(alpha = 0.38f)
                    var rowPressed by remember { mutableStateOf(false) }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .height(AAMetrics.menuRowHeight)
                            .background(if (rowPressed && item.enabled) rowHighlightColor else Color.Transparent)
                            .observeImmediatePress(item.enabled) { rowPressed = it }
                            .pressable(Press.None, enabled = item.enabled) {
                                if (dismissOnAction) onDismiss()
                                item.action()
                            }
                            .padding(horizontal = AAMetrics.menuRowPaddingHorizontal),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        AAText(item.title, Modifier.weight(1f), font = AAFonts.callout, color = color, maxLines = 1)
                        Spacer(Modifier.width(12.dp))
                        item.symbol?.let { AASymbol(it, size = 17.dp, tint = color) }
                    }
                }
            }
        }
    }
}
