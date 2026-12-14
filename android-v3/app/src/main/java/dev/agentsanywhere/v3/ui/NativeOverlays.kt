package dev.agentsanywhere.v3.ui

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.ToastBanner
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMenuHost
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AAMotion
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.iosSpring
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCapsule
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassKind
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.MenuItem
import dev.agentsanywhere.v3.design.MenuRequest
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * Renders all native Liquid Glass overlays intercepted from `aa.native/3`:
 * - `ui.confirm` → Native Liquid Glass confirmation dialog
 * - `ui.menu` → Native Liquid Glass action sheet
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
                message = "取消配对后，将清除本机保存的端到端加密公钥与离线缓存，并断开当前连接。如需再次访问该设备，需要重新核对 8 位安全码。",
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

@Composable
private fun NativeConfirmDialog(
    ov: ActiveNativeOverlay.Confirm,
    onResolve: (Boolean) -> Unit,
) {
    BackHandler { onResolve(false) }
    val c = AA.colors
    Box(
        Modifier
            .fillMaxSize()
            .background(c.sheetScrim)
            .clickable(remember { MutableInteractionSource() }, null) { onResolve(false) }
            .padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            Modifier
                .widthIn(max = 340.dp)
                .fillMaxWidth()
                .glass(continuousRect(28.dp), GlassKind.Sheet)
                .clickable(remember { MutableInteractionSource() }, null) {}
                .padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AAText(ov.title, font = AAFonts.headline, color = c.label)
            ov.message?.takeIf { it.isNotBlank() }?.let {
                AAText(it, font = AAFonts.subheadline, color = c.secondaryLabel)
            }
            Spacer(Modifier.height(4.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                GlassButton(
                    title = ov.cancelLabel ?: "取消",
                    modifier = Modifier.weight(1f),
                    height = 44.dp,
                    onClick = { onResolve(false) },
                )
                GlassButton(
                    title = ov.confirmLabel,
                    prominent = !ov.destructive,
                    destructive = ov.destructive,
                    modifier = Modifier.weight(1f),
                    height = 44.dp,
                    onClick = { onResolve(true) },
                )
            }
        }
    }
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
    BackHandler(enabled = !pending) { onCancel() }
    val c = AA.colors
    Box(
        Modifier
            .fillMaxSize()
            .background(c.sheetScrim)
            .clickable(remember { MutableInteractionSource() }, null) {
                if (!pending) onCancel()
            }
            .padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            Modifier
                .widthIn(max = 360.dp)
                .fillMaxWidth()
                .glass(continuousRect(28.dp), GlassKind.Sheet)
                .clickable(remember { MutableInteractionSource() }, null) {}
                .padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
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
                    GlassButton(
                        title = if (pending) "处理中…" else confirmLabel,
                        prominent = !destructive,
                        destructive = destructive,
                        modifier = Modifier.fillMaxWidth(),
                        height = 44.dp,
                        enabled = !pending,
                        onClick = onConfirm,
                    )
                    GlassButton(
                        title = cancelLabel,
                        modifier = Modifier.fillMaxWidth(),
                        height = 44.dp,
                        enabled = !pending,
                        onClick = onCancel,
                    )
                }
            } else {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    GlassButton(
                        title = cancelLabel,
                        modifier = Modifier.weight(1f),
                        height = 44.dp,
                        enabled = !pending,
                        onClick = onCancel,
                    )
                    GlassButton(
                        title = if (pending) "处理中…" else confirmLabel,
                        prominent = !destructive,
                        destructive = destructive,
                        modifier = Modifier.weight(1f),
                        height = 44.dp,
                        enabled = !pending,
                        onClick = onConfirm,
                    )
                }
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
    BackHandler { onDismiss() }
    val c = AA.colors
    var input by remember(title, initialValue) { mutableStateOf(initialValue) }

    Box(
        Modifier
            .fillMaxSize()
            .background(c.sheetScrim)
            .clickable(remember { MutableInteractionSource() }, null) { onDismiss() }
            .padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            Modifier
                .widthIn(max = 360.dp)
                .fillMaxWidth()
                .glass(continuousRect(28.dp), GlassKind.Sheet)
                .clickable(remember { MutableInteractionSource() }, null) {}
                .padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AAText(title, font = AAFonts.headline, color = c.label)
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(14.dp))
                    .background(c.fillTertiary)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                if (input.isEmpty()) {
                    AAText(placeholder, font = AAFonts.body, color = c.tertiaryLabel)
                }
                BasicTextField(
                    value = input,
                    onValueChange = { input = it },
                    textStyle = AAFonts.body.style(color = c.label),
                    cursorBrush = SolidColor(c.label),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Spacer(Modifier.height(2.dp))
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                GlassButton(title = "取消", modifier = Modifier.weight(1f), height = 44.dp, onClick = onDismiss)
                GlassButton(
                    title = confirmLabel,
                    prominent = true,
                    enabled = input.trim().isNotEmpty(),
                    modifier = Modifier.weight(1f),
                    height = 44.dp,
                    onClick = { onConfirm(input.trim()) },
                )
            }
        }
    }
}

@Composable
private fun NativePromptDialog(
    ov: ActiveNativeOverlay.Prompt,
    onResolve: (String?) -> Unit,
) {
    BackHandler { onResolve(null) }
    val c = AA.colors
    var input by remember(ov.reqId) { mutableStateOf(ov.initialValue.orEmpty()) }

    Box(
        Modifier
            .fillMaxSize()
            .background(c.sheetScrim)
            .clickable(remember { MutableInteractionSource() }, null) { onResolve(null) }
            .padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            Modifier
                .widthIn(max = 360.dp)
                .fillMaxWidth()
                .glass(continuousRect(28.dp), GlassKind.Sheet)
                .clickable(remember { MutableInteractionSource() }, null) {}
                .padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            AAText(ov.title, font = AAFonts.headline, color = c.label)
            ov.message?.takeIf { it.isNotBlank() }?.let {
                AAText(it, font = AAFonts.footnote, color = c.secondaryLabel)
            }
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(14.dp))
                    .background(c.fillTertiary)
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                if (input.isEmpty() && !ov.placeholder.isNullOrBlank()) {
                    AAText(ov.placeholder, font = AAFonts.body, color = c.secondaryLabel)
                }
                BasicTextField(
                    value = input,
                    onValueChange = { input = it },
                    singleLine = true,
                    textStyle = AAFonts.body.style(color = c.label),
                    cursorBrush = SolidColor(c.label),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                GlassButton(
                    title = "取消",
                    modifier = Modifier.weight(1f),
                    height = 44.dp,
                    onClick = { onResolve(null) },
                )
                GlassButton(
                    title = ov.confirmLabel ?: "确定",
                    prominent = true,
                    modifier = Modifier.weight(1f),
                    height = 44.dp,
                    onClick = { onResolve(input) },
                )
            }
        }
    }
}

@Composable
private fun NativeImageViewer(
    state: AppState,
    ov: ActiveNativeOverlay.ImageViewer,
    onDismiss: () -> Unit,
) {
    BackHandler { onDismiss() }
    val context = LocalContext.current
    var scale by remember(ov) { mutableFloatStateOf(1f) }
    var offset by remember(ov) { mutableStateOf(Offset.Zero) }
    var rawBytes by remember(ov) { mutableStateOf<ByteArray?>(null) }
    var loading by remember(ov) { mutableStateOf(false) }
    var errorMsg by remember(ov) { mutableStateOf<String?>(null) }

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
            errorMsg = "无法加载图片：缺少图片数据或文件路径"
            return@LaunchedEffect
        }
        loading = true
        try {
            rawBytes = withContext(Dispatchers.IO) { state.readRemoteDeviceFileBytes(devId, remotePath) }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            errorMsg = err.message ?: "无法加载远程图片"
        } finally {
            loading = false
        }
    }

    val bitmap = remember(rawBytes) {
        rawBytes?.let { bytes ->
            runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
        }
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = 0.96f))
            .pointerInput(ov) {
                detectTapGestures(
                    onDoubleTap = {
                        if (scale > 1.05f) {
                            scale = 1f
                            offset = Offset.Zero
                        } else {
                            scale = 2.5f
                        }
                    },
                )
            }
            .pointerInput(ov) {
                detectTransformGestures { _, pan, zoom, _ ->
                    val nextScale = (scale * zoom).coerceIn(1f, 5f)
                    if (nextScale <= 1.02f) {
                        scale = 1f
                        offset = Offset.Zero
                    } else {
                        scale = nextScale
                        offset += pan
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
                        translationY = offset.y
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

        // Top Liquid Glass Bar: `[×]` | centered title | `[Share]` (1:1 `ImageViewerViewController.swift:89`)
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
                symbol = "Share",
                label = "分享或保存",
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
                    val dir = java.io.File(context.cacheDir, "shared").apply { mkdirs() }
                    val file = java.io.File(dir, safeName).apply { writeBytes(bytes) }
                    FileIntentLauncher.shareFile(context, file, mime)
                },
            )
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
