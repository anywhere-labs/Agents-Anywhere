package dev.anywherelabs.uikit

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
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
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

internal data class MenuPlacement(
    val xPx: Float,
    val yPx: Float,
    val widthPx: Float,
    val maxHeightPx: Float,
    val opensUp: Boolean,
)

/**
 * Pure, IME- and inset-aware menu placement policy so menus anchored to bottom chrome
 * (Composer `[+]`, ContextRing, Send long-press) always flip upward above the soft keyboard
 * instead of rendering behind the IME or throwing on narrow split-screen widths.
 */
internal object MenuPlacementPolicy {
    fun compute(
        screenWidthPx: Float,
        screenHeightPx: Float,
        statusTopPx: Float,
        bottomInsetPx: Float,
        anchor: Rect,
        alignEnd: Boolean,
        requestedWidthPx: Float,
        desiredHeightPx: Float,
        marginPx: Float,
        gapPx: Float,
        minRowHeightPx: Float,
    ): MenuPlacement {
        val safeW = screenWidthPx.coerceAtLeast(1f)
        val safeH = screenHeightPx.coerceAtLeast(1f)
        val clampedMargin = marginPx.coerceIn(0f, safeW * 0.25f)
        val width = requestedWidthPx.coerceAtMost((safeW - clampedMargin * 2f).coerceAtLeast(1f))
        val maxX = (safeW - width - clampedMargin).coerceAtLeast(clampedMargin)

        val visibleTop = (statusTopPx.coerceAtLeast(0f) + marginPx).coerceAtMost(safeH)
        val visibleBottom = (safeH - bottomInsetPx.coerceAtLeast(0f) - marginPx)
            .coerceAtLeast((visibleTop + minRowHeightPx).coerceAtMost(safeH))
        val visibleSpan = (visibleBottom - visibleTop).coerceAtLeast(minRowHeightPx.coerceAtMost(safeH))

        val hasValidAnchor = anchor.width > 0f || anchor.height > 0f || anchor.left > 0f || anchor.top > 0f
        val rawX = if (!hasValidAnchor) {
            (safeW - width) * 0.5f
        } else if (alignEnd) {
            anchor.right - width
        } else {
            anchor.left
        }
        val x = rawX.coerceIn(clampedMargin, maxX)

        val desiredClamped = desiredHeightPx
            .coerceAtMost(visibleSpan * 0.85f)
            .coerceAtLeast(minRowHeightPx.coerceAtMost(visibleSpan))

        if (!hasValidAnchor) {
            val maxY = (visibleBottom - desiredClamped).coerceAtLeast(visibleTop)
            return MenuPlacement(
                xPx = x,
                yPx = maxY,
                widthPx = width,
                maxHeightPx = visibleSpan,
                opensUp = true,
            )
        }

        val belowY = anchor.bottom + gapPx
        val aboveBottom = anchor.top - gapPx
        val spaceBelow = (visibleBottom - belowY).coerceAtLeast(0f)
        val spaceAbove = (aboveBottom - visibleTop).coerceAtLeast(0f)
        val opensUp = (belowY + desiredClamped > visibleBottom) && (spaceAbove >= desiredClamped || spaceAbove > spaceBelow)

        val availableDirHeight = (if (opensUp) spaceAbove else spaceBelow)
            .coerceAtLeast(minRowHeightPx.coerceAtMost(visibleSpan))
        val maxHeight = availableDirHeight.coerceAtMost(visibleSpan)
        val effectiveHeight = desiredClamped.coerceAtMost(maxHeight)
        val maxY = (visibleBottom - effectiveHeight).coerceAtLeast(visibleTop)
        val rawY = if (opensUp) aboveBottom - effectiveHeight else belowY
        val y = rawY.coerceIn(visibleTop, maxY)

        return MenuPlacement(
            xPx = x,
            yPx = y,
            widthPx = width,
            maxHeightPx = maxHeight,
            opensUp = opensUp,
        )
    }
}

/**
 * iOS 27 Liquid Glass context menu / `UIMenu` popover: rounded Liquid Glass card (`22.dp` continuous corners,
 * `266.dp` wide), `44.dp` rows, symbols on the right, group separators, scaling in from the anchor with
 * live backdrop bevel refraction and calibrated modal elevation shadow. Tapping outside or Back closes it.
 */
@Composable
fun MenuHost(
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
            appear.animateTo(1f, iosSpring(UIKitMotion.menuOpenSpring.response, UIKitMotion.menuOpenSpring.dampingRatio))
        } else if (current != null) {
            appear.animateTo(0f, iosSpring(UIKitMotion.menuCloseSpring.response, UIKitMotion.menuCloseSpring.dampingRatio))
            current = null
        }
    }
    val menu = current ?: return
    RegisterModalOverlay(occludesWorkspace = true, requestsBackdrop = true)
    BackHandler { onDismiss() }
    ModalFocusLayer {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val density = LocalDensity.current
        val dark = LocalDark.current
        val screenW = with(density) { maxWidth.toPx() }
        val screenH = with(density) { maxHeight.toPx() }
        val statusTopPx = WindowInsets.statusBars.getTop(density).toFloat()
        val bottomInsetPx = maxOf(
            WindowInsets.ime.getBottom(density),
            WindowInsets.navigationBars.getBottom(density),
        ).toFloat()
        val requestedMenuWidthPx = with(density) { maxOf(UIKitMetrics.menuWidth, 266.dp).toPx() }
        val rowH = with(density) { UIKitMetrics.menuRowHeight.toPx() }
        val desiredHeightPx = menu.items.size * rowH + menu.items.count { it.divider } * with(density) { 7.dp.toPx() }
        val margin = with(density) { 12.dp.toPx() }
        val gap = with(density) { 8.dp.toPx() }
        val placement = MenuPlacementPolicy.compute(
            screenWidthPx = screenW,
            screenHeightPx = screenH,
            statusTopPx = statusTopPx,
            bottomInsetPx = bottomInsetPx,
            anchor = menu.anchor,
            alignEnd = menu.alignEnd,
            requestedWidthPx = requestedMenuWidthPx,
            desiredHeightPx = desiredHeightPx,
            marginPx = margin,
            gapPx = gap,
            minRowHeightPx = rowH,
        )
        val menuWidthDp = with(density) { placement.widthPx.toDp() }
        val maxMenuHeightDp = with(density) { placement.maxHeightPx.toDp() }
        val x = placement.xPx
        val y = placement.yPx
        val opensUp = placement.opensUp

        // Subtle iOS UIMenu dismiss veil so underlying colors & rows remain bright through the Liquid Glass popover.
        val menuScrim = Color.Black.copy(alpha = if (dark) 0.16f else 0.05f)
        Box(
            Modifier
                .fillMaxSize()
                .clickable(remember { MutableInteractionSource() }, null) { onDismiss() }
                .graphicsLayer { alpha = appear.value.coerceIn(0f, 1f) }
                .background(menuScrim),
        )

        val menuShape = continuousRect(UIKitMetrics.menuCornerRadius)
        val hairlineColor = if (dark) Color.White.copy(alpha = 0.11f) else Color.Black.copy(alpha = 0.085f)
        val groupBandColor = if (dark) Color.White.copy(alpha = 0.075f) else Color.Black.copy(alpha = 0.048f)
        val rowHighlightColor = if (dark) Color.White.copy(alpha = 0.11f) else Color.Black.copy(alpha = 0.06f)

        Column(
            Modifier
                .offset { IntOffset(x.roundToInt(), y.roundToInt()) }
                .width(menuWidthDp)
                .heightIn(max = maxMenuHeightDp)
                .graphicsLayer {
                    val p = appear.value
                    alpha = p.coerceIn(0f, 1f)
                    scaleX = 0.6f + 0.4f * p
                    scaleY = 0.6f + 0.4f * p
                    transformOrigin = TransformOrigin(if (menu.alignEnd) 1f else 0f, if (opensUp) 1f else 0f)
                }
                .glass(menuShape, GlassStyle.Sheet)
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
                        UIKitHairline(color = hairlineColor)
                    }
                    val baseColor = if (item.destructive) UIKit.colors.red else UIKit.colors.label
                    val color = if (item.enabled) baseColor else baseColor.copy(alpha = 0.38f)
                    var rowPressed by remember { mutableStateOf(false) }
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .height(UIKitMetrics.menuRowHeight)
                            .background(if (rowPressed && item.enabled) rowHighlightColor else Color.Transparent)
                            .observeImmediatePress(item.enabled) { rowPressed = it }
                            .pressable(Press.None, enabled = item.enabled) {
                                if (dismissOnAction) onDismiss()
                                item.action()
                            }
                            .padding(horizontal = UIKitMetrics.menuRowPaddingHorizontal),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        UIKitText(item.title, Modifier.weight(1f), font = UIKitFonts.callout, color = color, maxLines = 1)
                        Spacer(Modifier.width(12.dp))
                        item.symbol?.let { UIKitSymbol(it, size = 17.dp, tint = color) }
                    }
                }
            }
        }
    }
    }
}
