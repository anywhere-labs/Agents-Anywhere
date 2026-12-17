package dev.agentsanywhere.v3.ui

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.ToastBanner
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMenuHost
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AAModalPortal
import dev.agentsanywhere.v3.design.AAMotion
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AATheme
import dev.agentsanywhere.v3.design.GlassCapsule
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassKind
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.MenuItem
import dev.agentsanywhere.v3.design.MenuRequest
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.RegisterGlassOverlay
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.ContinuousCapsule
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.iosDropShadow
import dev.agentsanywhere.v3.design.iosSpring
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Renders all native Liquid Glass overlays intercepted from `aa.native/3`:
 * - `ui.confirm` → Native Liquid Glass confirmation dialog
 * - `ui.menu` → Native Liquid Glass context menu / action sheet
 * - `ui.prompt` → Native Liquid Glass single-field input dialog
 * - `ui.image_viewer` → Native pinch-to-zoom full-screen image viewer
 * - `ui.toast` → Floating Liquid Glass capsule toast
 * - `nav.open_sheet` → Full-height native Liquid Glass Sheet hosting complex Web subviews (Agent settings / Drive move)
 */
@Composable
fun NativeOverlaysHost(state: AppState) {
    // 1. Complex multi-field Web subview inside full-height native Liquid Glass Sheet
    ComplexWebFormSheet(state = state, sheet = state.complexWebSheet)

    // 2. Simple native overlays (confirm / menu / prompt / image viewer)
    when (val ov = state.activeOverlay) {
        null -> Unit
        is ActiveNativeOverlay.Confirm -> NativeConfirmDialog(ov, state::resolveConfirmOverlay)
        is ActiveNativeOverlay.Menu -> NativeMenuSheet(ov, state::resolveMenuOverlay)
        is ActiveNativeOverlay.Prompt -> NativePromptDialog(ov, state::resolvePromptOverlay)
        is ActiveNativeOverlay.ImageViewer -> NativeImageViewer(state, ov) { state.activeOverlay = null }
    }

    // 2b. E2EE anti-downgrade (`encrypted -> normal`) explicit confirmation dialog (Scenario 2)
    state.activeNormalFallbackDevice?.let { dev ->
        val name = state.resolveDeviceName(dev.id)
        NativeE2eeActionDialog(
            title = "保护级别已切换为标准保护",
            message = "「$name」目前使用标准保护，但此应用仍要求端到端加密连接。如果这是你在那台电脑上的操作，更新信任后即可重新连接；如果不是，请取消以继续拦截。",
            confirmLabel = "以标准保护重新连接",
            cancelLabel = "保持拦截",
            destructive = true,
            pending = state.confirmingNormalFallback,
            onCancel = { state.dismissNormalFallbackConfirm(dev.id) },
            onConfirm = { state.confirmNormalModeFallback(dev.id) },
        )
    }

    // 2c. Secondary confirmation dialog for local E2EE unpair (Scenario 1 Path 2)
    if (state.activeNormalFallbackDevice == null) {
        state.unpairConfirmDeviceId?.let { devId ->
            val name = state.resolveDeviceName(devId)
            NativeE2eeActionDialog(
                title = "取消配对「$name」？",
                message = "取消配对后，这台手机将断开连接并清除离线缓存。你的电脑代码和历史对话不会受影响；如需再次访问，重新核对 8 位安全码即可。",
                confirmLabel = "取消配对",
                cancelLabel = "取消",
                destructive = true,
                pending = state.unpairingDevice,
                onCancel = { state.dismissUnpairDeviceConfirm() },
                onConfirm = { state.confirmUnpairDevice(devId) },
            )
        }
    }

    // 3. Top floating Liquid Glass Toast (supports Undo action for unified hide/recovery)
    ToastOverlay(state.toast, onDismiss = { state.toast = null })
}

internal enum class AlertButtonRole {
    Cancel,
    Primary,
    Destructive,
}

/**
 * Shared iOS 27 `UIAlertController` Liquid Glass dialog surface:
 * - Portals to root `AAModalPortalHost` outside `rootOverlayBackdrop` so callers anywhere in the tree
 *   refract & blur the live underlying screen without self-sampling cycles.
 * - Registers on-demand root backdrop recording via [RegisterGlassOverlay].
 * - Uses a light translucent dim veil (`14%` Light / `32%` Dark) so underlying list rows & typography
 *   visibly refract through the curved 28dp superellipse bevel with a soft `22..24dp` outer drop shadow.
 */
@Composable
internal fun AALiquidAlertDialog(
    maxWidth: Dp = 340.dp,
    dismissEnabled: Boolean = true,
    onDismiss: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    AAModalPortal {
        RegisterGlassOverlay()
        BackHandler(enabled = dismissEnabled) { onDismiss() }
        val dark = LocalDark.current
        val enterProgress = remember { Animatable(0f) }
        LaunchedEffect(Unit) {
            enterProgress.animateTo(1f, iosSpring(0.24f, 0.86f))
        }
        val p = enterProgress.value
        val veilAlpha = (if (dark) 0.32f else 0.14f) * p.coerceIn(0f, 1f)
        val alertShape = continuousRect(28.dp)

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
                    .glass(alertShape, GlassKind.Sheet)
                    .clip(alertShape)
                    .clickable(remember { MutableInteractionSource() }, null) {}
                    .padding(22.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                content = content,
            )
        }
    }
}

/** Crisp translucent inset text field inside [AALiquidAlertDialog]. */
@Composable
internal fun AAAlertTextField(
    value: String,
    placeholder: String,
    onValueChange: (String) -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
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
            AAText(placeholder, font = AAFonts.body, color = c.secondaryLabel, maxLines = 1)
        }
        BasicTextField(
            value = value,
            onValueChange = onValueChange,
            singleLine = true,
            textStyle = AAFonts.body.style(color = c.label),
            cursorBrush = SolidColor(c.label),
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

/**
 * Distinct iOS 27 `UIAlertController` capsule action button hierarchy inside a translucent glass alert:
 * - [AlertButtonRole.Cancel]: Tinted smoke capsule (`Black 8%` Light / `White 13%` Dark) — never white-on-white.
 * - [AlertButtonRole.Destructive]: Rich iOS destructive red capsule with specular top rim & soft red glow shadow.
 * - [AlertButtonRole.Primary]: High-contrast monochrome primary capsule with specular top rim.
 */
@Composable
internal fun AAAlertActionButton(
    title: String,
    role: AlertButtonRole,
    modifier: Modifier = Modifier,
    height: Dp = 44.dp,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val scale by animateFloatAsState(if (pressed && enabled) 0.97f else 1f, AAMotion.liquidPress, label = "alertBtnScale")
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
        AAText(
            text = title,
            font = AAFonts.body,
            weight = if (role == AlertButtonRole.Cancel) 500 else 600,
            color = fgColor,
            maxLines = 1,
        )
    }
}

@Composable
private fun ComplexWebFormSheet(state: AppState, sheet: ComplexWebSheetState?) {
    AASheet(visible = sheet != null, onDismiss = { state.closeComplexWebSheet() }, allowsLarge = true, initialLarge = true) {
        val current = sheet ?: return@AASheet
        val sheetBridge = remember(current.kind) { state.acquireSheetBridge() }
        val dark = LocalDark.current
        val config = LocalConfiguration.current

        LaunchedEffect(dark, config.fontScale, sheetBridge.isReady) {
            sheetBridge.setTheme(
                dark = dark,
                topDp = 0f,
                bottomDp = 0f,
                fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
                reduceMotion = false,
                highContrast = false,
            )
            if (sheetBridge.isReady) sheetBridge.setSafeTop(0f)
        }

        SheetHeader(title = current.title) { state.closeComplexWebSheet() }
        CompositionLocalProvider(LocalWebBackdrop provides null) {
            Box(Modifier.fillMaxWidth().weight(1f)) {
                WebViewHost(
                    bridge = sheetBridge,
                    owner = "complex_sheet:${current.kind}",
                    modifier = Modifier.fillMaxSize(),
                    backdrop = null,
                )
            }
        }
    }
}

/**
 * Shared iOS 27 `UIAlertController` confirmation dialog built on [AALiquidAlertDialog] and
 * [AAAlertActionButton], replacing ad-hoc opaque black `Dialog` boxes across Settings & Device Settings.
 */
@Composable
internal fun AALiquidConfirmDialog(
    title: String,
    message: String? = null,
    confirmLabel: String,
    cancelLabel: String = "取消",
    destructive: Boolean = false,
    busy: Boolean = false,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val c = AA.colors
    val confirmRole = if (destructive) AlertButtonRole.Destructive else AlertButtonRole.Primary
    val effectiveConfirm = if (busy) "处理中…" else confirmLabel
    AALiquidAlertDialog(maxWidth = 344.dp, dismissEnabled = !busy, onDismiss = onDismiss) {
        AAText(title, font = AAFonts.headline, color = c.label)
        message?.takeIf { it.isNotBlank() }?.let {
            AAText(it, font = AAFonts.subheadline, color = c.secondaryLabel)
        }
        Spacer(Modifier.height(4.dp))
        if (confirmLabel.length > 6 || cancelLabel.length > 6) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                AAAlertActionButton(
                    title = effectiveConfirm,
                    role = confirmRole,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !busy,
                    onClick = onConfirm,
                )
                AAAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !busy,
                    onClick = onDismiss,
                )
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                AAAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.weight(1f),
                    enabled = !busy,
                    onClick = onDismiss,
                )
                AAAlertActionButton(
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

@Composable
private fun NativeConfirmDialog(
    ov: ActiveNativeOverlay.Confirm,
    onResolve: (Boolean) -> Unit,
) {
    AALiquidConfirmDialog(
        title = ov.title,
        message = ov.message,
        confirmLabel = ov.confirmLabel,
        cancelLabel = ov.cancelLabel ?: "取消",
        destructive = ov.destructive,
        onDismiss = { onResolve(false) },
        onConfirm = { onResolve(true) },
    )
}

@Composable
private fun NativeE2eeActionDialog(
    title: String,
    message: String,
    confirmLabel: String,
    cancelLabel: String,
    destructive: Boolean,
    pending: Boolean,
    onCancel: () -> Unit,
    onConfirm: () -> Unit,
) {
    val c = AA.colors
    val confirmRole = if (destructive) AlertButtonRole.Destructive else AlertButtonRole.Primary
    AALiquidAlertDialog(maxWidth = 360.dp, dismissEnabled = !pending, onDismiss = onCancel) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            AASymbol("ShieldAlert", size = 19.dp, tint = if (destructive) c.orange else c.label)
            AAText(title, font = AAFonts.headline, color = c.label, modifier = Modifier.weight(1f))
        }
        AAText(message, font = AAFonts.subheadline, color = c.secondaryLabel)
        Spacer(Modifier.height(4.dp))
        if (confirmLabel.length > 6 || cancelLabel.length > 6) {
            // iOS HIG stacked alert buttons for longer labels (zero truncation on compact widths).
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                AAAlertActionButton(
                    title = if (pending) "处理中…" else confirmLabel,
                    role = confirmRole,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !pending,
                    onClick = onConfirm,
                )
                AAAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !pending,
                    onClick = onCancel,
                )
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                AAAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.weight(1f),
                    enabled = !pending,
                    onClick = onCancel,
                )
                AAAlertActionButton(
                    title = if (pending) "处理中…" else confirmLabel,
                    role = confirmRole,
                    modifier = Modifier.weight(1f),
                    enabled = !pending,
                    onClick = onConfirm,
                )
            }
        }
    }
}

@Composable
private fun NativeMenuSheet(
    ov: ActiveNativeOverlay.Menu,
    onResolve: (String?) -> Unit,
) {
    val anchor = ov.anchor
    if (anchor != null && anchor.width > 0.0 && anchor.height > 0.0) {
        val density = LocalDensity.current
        val (originX, originY) = ov.bridge.hostOriginInRootPx
        val pxRect = with(density) {
            Rect(
                left = originX + anchor.x.toFloat().dp.toPx(),
                top = originY + anchor.y.toFloat().dp.toPx(),
                right = originX + (anchor.x + anchor.width).toFloat().dp.toPx(),
                bottom = originY + (anchor.y + anchor.height).toFloat().dp.toPx(),
            )
        }
        val req = remember(ov.reqId, pxRect) {
            MenuRequest(
                anchor = pxRect,
                alignEnd = true,
                items = ov.options.map { opt ->
                    MenuItem(
                        title = opt.label,
                        symbol = opt.symbol,
                        destructive = opt.destructive == true,
                        enabled = opt.disabled != true,
                        action = { onResolve(opt.id) },
                    )
                },
            )
        }
        // `dismissOnAction = false` prevents `onDismiss` (`onResolve(null)`) from firing before
        // `item.action()` (`onResolve(opt.id)`) and prematurely cancelling the WebView `ui.menu` promise.
        AAMenuHost(request = req, onDismiss = { onResolve(null) }, dismissOnAction = false)
        return
    }

    AASheet(visible = true, onDismiss = { onResolve(null) }, allowsLarge = false) {
        SheetHeader(title = ov.title ?: "操作") { onResolve(null) }
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (opt in ov.options) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(48.dp)
                        .clip(continuousRect(14.dp))
                        .background(AA.colors.sheetCard)
                        .pressable(Press.Dim, enabled = opt.disabled != true) { onResolve(opt.id) }
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    AAText(
                        opt.label,
                        font = AAFonts.body,
                        color = if (opt.destructive == true) AA.colors.red else AA.colors.label,
                    )
                    opt.symbol?.let {
                        AASymbol(it, size = 19.dp, tint = if (opt.destructive == true) AA.colors.red else AA.colors.secondaryLabel)
                    }
                }
            }
        }
    }
}

@Composable
fun NativeRenameDialog(
    title: String,
    initialValue: String,
    placeholder: String = "输入新名称",
    confirmLabel: String = "保存",
    onConfirm: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val c = AA.colors
    var input by remember(title, initialValue) { mutableStateOf(initialValue) }

    AALiquidAlertDialog(maxWidth = 360.dp, onDismiss = onDismiss) {
        AAText(title, font = AAFonts.headline, color = c.label)
        AAAlertTextField(
            value = input,
            placeholder = placeholder,
            onValueChange = { input = it },
        )
        Spacer(Modifier.height(2.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            AAAlertActionButton(
                title = "取消",
                role = AlertButtonRole.Cancel,
                modifier = Modifier.weight(1f),
                onClick = onDismiss,
            )
            AAAlertActionButton(
                title = confirmLabel,
                role = AlertButtonRole.Primary,
                enabled = input.trim().isNotEmpty(),
                modifier = Modifier.weight(1f),
                onClick = { onConfirm(input.trim()) },
            )
        }
    }
}

@Composable
private fun NativePromptDialog(
    ov: ActiveNativeOverlay.Prompt,
    onResolve: (String?) -> Unit,
) {
    val c = AA.colors
    var input by remember(ov.reqId) { mutableStateOf(ov.initialValue.orEmpty()) }

    AALiquidAlertDialog(maxWidth = 360.dp, onDismiss = { onResolve(null) }) {
        AAText(ov.title, font = AAFonts.headline, color = c.label)
        ov.message?.takeIf { it.isNotBlank() }?.let {
            AAText(it, font = AAFonts.footnote, color = c.secondaryLabel)
        }
        AAAlertTextField(
            value = input,
            placeholder = ov.placeholder.orEmpty(),
            onValueChange = { input = it },
        )
        Spacer(Modifier.height(2.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            AAAlertActionButton(
                title = "取消",
                role = AlertButtonRole.Cancel,
                modifier = Modifier.weight(1f),
                onClick = { onResolve(null) },
            )
            AAAlertActionButton(
                title = ov.confirmLabel ?: "继续",
                role = AlertButtonRole.Primary,
                modifier = Modifier.weight(1f),
                onClick = { onResolve(input) },
            )
        }
    }
}

internal object ImageViewerGestureMath {
    fun clampPanOffset(
        offset: Offset,
        scale: Float,
        containerSize: IntSize,
    ): Offset {
        if (scale <= 1.02f || containerSize.width <= 0 || containerSize.height <= 0) {
            return Offset.Zero
        }
        val maxX = ((containerSize.width * (scale - 1f)) / 2f).coerceAtLeast(0f)
        val maxY = ((containerSize.height * (scale - 1f)) / 2f).coerceAtLeast(0f)
        return Offset(
            x = offset.x.coerceIn(-maxX, maxX),
            y = offset.y.coerceIn(-maxY, maxY),
        )
    }

    fun shouldDismissOnVerticalRelease(
        dragY: Float,
        dismissThresholdPx: Float,
    ): Boolean = abs(dragY) >= dismissThresholdPx

    fun backdropAlphaForDrag(
        dragY: Float,
        fadeDistancePx: Float,
        baseAlpha: Float = 0.96f,
    ): Float {
        if (fadeDistancePx <= 0f) return baseAlpha
        val progress = (abs(dragY) / fadeDistancePx).coerceIn(0f, 1f)
        return (baseAlpha * (1f - progress * 0.60f)).coerceIn(0.28f, baseAlpha)
    }
}

@Composable
private fun NativeImageViewer(
    state: AppState,
    ov: ActiveNativeOverlay.ImageViewer,
    onDismiss: () -> Unit,
) {
    // Full-screen photo viewer always runs on a pure-black canvas regardless of system Light/Dark
    // theme, so lock dark theme inside the viewer (matching iOS `ImageViewerViewController.swift`)
    // to prevent harsh bright-white Liquid Glass buttons on black background in Light mode.
    AATheme(dark = true) {
        RegisterGlassOverlay()
        BackHandler { onDismiss() }
        val context = LocalContext.current
        val density = LocalDensity.current
        val scope = rememberCoroutineScope()
        val viewerBackdrop = rememberLayerBackdrop()
        var containerSize by remember { mutableStateOf(IntSize.Zero) }
        var scale by remember(ov) { mutableFloatStateOf(1f) }
        var offset by remember(ov) { mutableStateOf(Offset.Zero) }
        val dismissOffsetY = remember(ov) { Animatable(0f) }
        var rawBytes by remember(ov) { mutableStateOf<ByteArray?>(null) }
        var loading by remember(ov) { mutableStateOf(false) }
        var errorMsg by remember(ov) { mutableStateOf<String?>(null) }

        val dismissThresholdPx = with(density) { 110.dp.toPx() }
        val fadeDistancePx = with(density) { 240.dp.toPx() }

        val displayName = ov.title?.takeIf { it.isNotBlank() }
            ?: ov.path?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
            ?: "图片"

        LaunchedEffect(ov) {
            errorMsg = null
            val inlineB64 = ov.dataBase64?.takeIf { it.isNotBlank() }
            if (inlineB64 != null) {
                val pure = inlineB64.substringAfter("base64,", inlineB64)
                rawBytes = withContext(Dispatchers.IO) {
                    runCatching { Base64.decode(pure, Base64.DEFAULT) }.getOrNull()
                }
                if (rawBytes == null) errorMsg = "无法解码图片内容"
                return@LaunchedEffect
            }
            val devId = ov.deviceId
            val remotePath = ov.path
            if (devId.isNullOrBlank() || remotePath.isNullOrBlank()) {
                errorMsg = "无法加载图片，缺少图片数据或文件路径"
                return@LaunchedEffect
            }
            loading = true
            try {
                rawBytes = withContext(Dispatchers.IO) { state.readRemoteDeviceFileBytes(devId, remotePath) }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                errorMsg = "无法加载这张图片，请确认设备在线后重试"
            } finally {
                loading = false
            }
        }

        val bitmapState = produceState<ImageBitmap?>(initialValue = null, rawBytes) {
            value = rawBytes?.let { bytes ->
                withContext(Dispatchers.Default) {
                    runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
                }
            }
        }
        val bitmap = bitmapState.value
        val backdropAlpha = ImageViewerGestureMath.backdropAlphaForDrag(
            dragY = dismissOffsetY.value,
            fadeDistancePx = fadeDistancePx,
        )

        Box(
            Modifier
                .fillMaxSize()
                .onSizeChanged { containerSize = it },
        ) {
            Box(
                Modifier
                    .fillMaxSize()
                    .layerBackdrop(viewerBackdrop)
                    .background(Color.Black.copy(alpha = backdropAlpha))
                    .pointerInput(ov) {
                        detectTapGestures(
                            onDoubleTap = {
                                if (scale > 1.05f) {
                                    scale = 1f
                                    offset = Offset.Zero
                                } else {
                                    scale = 2.5f
                                    offset = ImageViewerGestureMath.clampPanOffset(offset, 2.5f, containerSize)
                                }
                            },
                        )
                    }
                    .pointerInput(ov, containerSize) {
                        awaitEachGesture {
                            awaitFirstDown(requireUnconsumed = false)
                            var verticalDismissActive = false
                            do {
                                val event = awaitPointerEvent()
                                val pressedCount = event.changes.count { it.pressed }
                                if (pressedCount == 0) break
                                val zoom = event.calculateZoom()
                                val pan = event.calculatePan()
                                if (zoom != 1f || scale > 1.02f || pressedCount > 1) {
                                    verticalDismissActive = false
                                    if (dismissOffsetY.value != 0f) {
                                        scope.launch { dismissOffsetY.snapTo(0f) }
                                    }
                                    val nextScale = (scale * zoom).coerceIn(1f, 5f)
                                    if (nextScale <= 1.02f) {
                                        scale = 1f
                                        offset = Offset.Zero
                                    } else {
                                        scale = nextScale
                                        offset = ImageViewerGestureMath.clampPanOffset(
                                            offset = offset + pan,
                                            scale = nextScale,
                                            containerSize = containerSize,
                                        )
                                    }
                                    event.changes.forEach { it.consume() }
                                } else if (abs(pan.y) > abs(pan.x) || verticalDismissActive) {
                                    verticalDismissActive = true
                                    scope.launch { dismissOffsetY.snapTo(dismissOffsetY.value + pan.y) }
                                    event.changes.forEach { it.consume() }
                                }
                            } while (event.changes.any { it.pressed })

                            if (verticalDismissActive && scale <= 1.02f) {
                                if (ImageViewerGestureMath.shouldDismissOnVerticalRelease(dismissOffsetY.value, dismissThresholdPx)) {
                                    onDismiss()
                                } else {
                                    scope.launch { dismissOffsetY.animateTo(0f, iosSpring(0.25f, 0.85f)) }
                                }
                            }
                        }
                    },
            ) {
                when {
                    loading -> Box(Modifier.align(Alignment.Center)) { AASpinner(24.dp, color = Color.White) }
                    bitmap != null -> Image(
                        bitmap = bitmap,
                        contentDescription = displayName,
                        modifier = Modifier
                            .fillMaxSize()
                            .graphicsLayer {
                                scaleX = scale
                                scaleY = scale
                                translationX = offset.x
                                translationY = offset.y + dismissOffsetY.value
                            },
                    )
                    else -> AAText(
                        errorMsg ?: "无法解码图片内容",
                        font = AAFonts.callout,
                        color = Color.White.copy(alpha = 0.72f),
                        align = TextAlign.Center,
                        modifier = Modifier.align(Alignment.Center).padding(horizontal = 28.dp),
                    )
                }
            }

            // Top Liquid Glass Bar: `[×]` | centered title | `[Share]` (1:1 `ImageViewerViewController.swift:89`)
            CompositionLocalProvider(LocalWebBackdrop provides viewerBackdrop) {
                Row(
                    Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .windowInsetsPadding(WindowInsets.statusBars)
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    GlassCircleButton(symbol = "X", label = "关闭", onClick = onDismiss)
                    AAText(
                        displayName,
                        font = AAFonts.subheadline,
                        weight = 600,
                        color = Color.White,
                        maxLines = 1,
                        align = TextAlign.Center,
                        modifier = Modifier.weight(1f),
                    )
                    GlassCircleButton(
                        symbol = "square.and.arrow.up",
                        label = "分享或保存",
                        enabled = rawBytes != null && !loading,
                        onClick = {
                            val bytes = rawBytes ?: return@GlassCircleButton
                            val ext = displayName.substringAfterLast('.', "png").lowercase()
                            val mime = when (ext) {
                                "jpg", "jpeg" -> "image/jpeg"
                                "webp" -> "image/webp"
                                "gif" -> "image/gif"
                                else -> "image/png"
                            }
                            val safeName = displayName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "image.$ext" }
                            scope.launch {
                                // Must live under a root declared in `res/xml/file_paths.xml` (`cache/preview/`),
                                // otherwise FileProvider refuses to build a content URI.
                                val file = withContext(Dispatchers.IO) {
                                    runCatching { FileIntentLauncher.writePreviewFile(context, safeName, bytes) }.getOrNull()
                                }
                                if (file == null || !FileIntentLauncher.shareFile(context, file, mime)) {
                                    state.showToast("无法分享图片", "warning")
                                }
                            }
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun ToastOverlay(banner: ToastBanner?, onDismiss: () -> Unit) {
    Box(
        Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.statusBars)
            .padding(top = AAMetrics.toastTop, start = 16.dp, end = 16.dp),
        contentAlignment = Alignment.TopCenter,
    ) {
        AnimatedVisibility(
            visible = banner != null,
            enter = fadeIn(AAMotion.iosTween(170)) + slideInVertically(iosSpring(0.24f, 0.90f)) { -it / 2 },
            exit = fadeOut(AAMotion.iosTween(120)) + slideOutVertically(AAMotion.iosTween(120)) { -it / 2 },
        ) {
            RegisterGlassOverlay()
            val current = banner ?: return@AnimatedVisibility
            val accent = when (current.tone) {
                "danger", "error" -> AA.colors.red
                "warning" -> AA.colors.orange
                "success" -> AA.colors.green
                else -> AA.colors.label
            }
            GlassCapsule(
                minHeight = 38.dp,
                horizontal = AAMetrics.toastPaddingHorizontal,
                vertical = AAMetrics.toastPaddingVertical,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    AAText(current.message, font = AAFonts.footnote, color = accent, maxLines = 2)
                    val label = current.actionLabel
                    val action = current.onAction
                    if (label != null && action != null) {
                        AAText(
                            text = label,
                            font = AAFonts.footnote,
                            weight = 600,
                            color = AA.colors.label,
                            modifier = Modifier.pressable(Press.Dim) {
                                onDismiss()
                                action()
                            },
                        )
                    }
                }
            }
        }
    }
}
