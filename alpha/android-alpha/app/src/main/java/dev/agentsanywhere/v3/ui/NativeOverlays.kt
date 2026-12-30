package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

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
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.ToastBanner
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.MenuHost
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalPortal
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.agentsanywhere.v3.design.AATheme
import dev.anywherelabs.uikit.GlassCapsule
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.MenuItem
import dev.anywherelabs.uikit.MenuRequest
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.iosDropShadow
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import dev.anywherelabs.uikit.AlertButtonRole
import dev.anywherelabs.uikit.GlassAlertActionButton
import dev.anywherelabs.uikit.GlassAlertDialog
import dev.anywherelabs.uikit.GlassAlertTextField
import dev.anywherelabs.uikit.GlassConfirmDialog
import dev.anywherelabs.uikit.GlassImageViewer
import dev.anywherelabs.uikit.GlassToastData
import dev.anywherelabs.uikit.GlassToastHost
import dev.anywherelabs.uikit.ToastTone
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
fun NativeOverlaysHost() {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current

    // 1. Complex multi-field Web subview inside full-height native Liquid Glass Sheet
    ComplexWebFormSheet(sheet = navigation.complexWebSheet)

    // 2. Simple native overlays (confirm / menu / prompt / image viewer)
    when (val ov = navigation.activeOverlay) {
        null -> Unit
        is ActiveNativeOverlay.Confirm -> GlassConfirmDialog(
            title = ov.title,
            message = ov.message,
            confirmLabel = ov.confirmLabel,
            cancelLabel = ov.cancelLabel ?: l10n("取消"),
            destructive = ov.destructive,
            onDismiss = { assembly.bridgeCoordinator.resolveConfirmOverlay(false) },
            onConfirm = { assembly.bridgeCoordinator.resolveConfirmOverlay(true) },
        )
        is ActiveNativeOverlay.Menu -> NativeMenuSheet(ov, assembly.bridgeCoordinator::resolveMenuOverlay)
        is ActiveNativeOverlay.Prompt -> NativePromptDialog(ov, assembly.bridgeCoordinator::resolvePromptOverlay)
        is ActiveNativeOverlay.ImageViewer -> NativeImageViewer(ov) { navigation.activeOverlay = null }
    }

    // 2b. E2EE anti-downgrade (`encrypted -> normal`) explicit confirmation dialog (Scenario 2)
    val fallbackDevice = navigation.activeNormalFallbackDevice(workspace)
    fallbackDevice?.let { dev ->
        val name = assembly.deviceTopology.resolveDeviceName(dev.id)
        NativeE2eeActionDialog(
            title = l10n("保护级别已切换为标准保护"),
            message = l10n("「{0}」目前使用标准保护，但此应用仍要求端到端加密连接。如果这是你在那台电脑上的操作，更新信任后即可重新连接；如果不是，请取消以继续拦截。", name),
            confirmLabel = l10n("以标准保护重新连接"),
            cancelLabel = l10n("保持拦截"),
            destructive = true,
            pending = navigation.confirmingNormalFallback,
            onCancel = { assembly.deviceTrust.dismissNormalFallbackConfirm(dev.id) },
            onConfirm = { assembly.deviceTrust.confirmNormalModeFallback(dev.id) },
        )
    }

    // 2c. Secondary confirmation dialog for local E2EE unpair (Scenario 1 Path 2)
    if (fallbackDevice == null) {
        navigation.unpairConfirmDeviceId?.let { devId ->
            val name = assembly.deviceTopology.resolveDeviceName(devId)
            NativeE2eeActionDialog(
                title = l10n("取消配对「{0}」？", name),
                message = l10n("取消配对后，这台手机将断开连接并清除离线缓存。你的电脑代码和历史对话不会受影响；如需再次访问，重新核对 8 位安全码即可。"),
                confirmLabel = l10n("取消配对"),
                cancelLabel = l10n("取消"),
                destructive = true,
                pending = navigation.unpairingDevice,
                onCancel = { assembly.deviceTrust.dismissUnpairDeviceConfirm() },
                onConfirm = { assembly.deviceTrust.confirmUnpairDevice(devId) },
            )
        }
    }

    // 3. Top floating Liquid Glass Toast (supports Undo action for unified hide/recovery)
    GlassToastHost(
        toast = navigation.toast?.let { banner ->
            GlassToastData(
                message = banner.message,
                tone = when (banner.tone) {
                    "danger", "error" -> ToastTone.Danger
                    "warning" -> ToastTone.Warning
                    "success" -> ToastTone.Success
                    else -> ToastTone.Neutral
                },
                actionLabel = banner.actionLabel,
                onAction = banner.onAction,
            )
        },
        onDismiss = { navigation.toast = null },
    )
}

@Composable
private fun ComplexWebFormSheet(sheet: ComplexWebSheetState?) {
    val assembly = LocalAppShell.current
    ModalSheet(visible = sheet != null, onDismiss = { assembly.bridgeCoordinator.closeComplexWebSheet() }, allowsLarge = true, initialLarge = true) {
        val current = sheet ?: return@ModalSheet
        val sheetBridge = rememberDeferredSheetBridge(current.kind)
        val dark = LocalDark.current
        val config = LocalConfiguration.current

        LaunchedEffect(sheetBridge, current.route) {
            sheetBridge?.navigate(current.route)
        }

        LaunchedEffect(sheetBridge, dark, config.fontScale, sheetBridge?.isReady) {
            val bridge = sheetBridge ?: return@LaunchedEffect
            bridge.setTheme(
                dark = dark,
                topDp = 0f,
                bottomDp = 0f,
                fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
                reduceMotion = false,
                highContrast = false,
            )
            if (bridge.isReady) bridge.setSafeTop(0f)
        }

        SheetHeader(title = current.title) { assembly.bridgeCoordinator.closeComplexWebSheet() }
        Box(Modifier.fillMaxWidth().weight(1f)) {
            if (sheetBridge != null) {
                WebViewHost(
                    bridge = sheetBridge,
                    owner = "complex_sheet:${current.kind}",
                    modifier = Modifier.fillMaxSize(),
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
    val c = UIKit.colors
    val confirmRole = if (destructive) AlertButtonRole.Destructive else AlertButtonRole.Primary
    GlassAlertDialog(maxWidth = 360.dp, dismissEnabled = !pending, onDismiss = onCancel) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UIKitSymbol("ShieldAlert", size = 19.dp, tint = if (destructive) c.orange else c.label)
            UIKitText(title, font = UIKitFonts.headline, color = c.label, modifier = Modifier.weight(1f))
        }
        UIKitText(message, font = UIKitFonts.subheadline, color = c.secondaryLabel)
        Spacer(Modifier.height(4.dp))
        if (confirmLabel.length > 6 || cancelLabel.length > 6) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                GlassAlertActionButton(
                    title = if (pending) l10n("处理中…") else confirmLabel,
                    role = confirmRole,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !pending,
                    onClick = onConfirm,
                )
                GlassAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.fillMaxWidth(),
                    enabled = !pending,
                    onClick = onCancel,
                )
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                GlassAlertActionButton(
                    title = cancelLabel,
                    role = AlertButtonRole.Cancel,
                    modifier = Modifier.weight(1f),
                    enabled = !pending,
                    onClick = onCancel,
                )
                GlassAlertActionButton(
                    title = if (pending) l10n("处理中…") else confirmLabel,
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
        MenuHost(request = req, onDismiss = { onResolve(null) }, dismissOnAction = false)
        return
    }

    ModalSheet(visible = true, onDismiss = { onResolve(null) }, allowsLarge = false) {
        SheetHeader(title = ov.title ?: l10n("操作")) { onResolve(null) }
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
                        .background(UIKit.colors.sheetCard)
                        .pressable(Press.Dim, enabled = opt.disabled != true) { onResolve(opt.id) }
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    UIKitText(
                        opt.label,
                        font = UIKitFonts.body,
                        color = if (opt.destructive == true) UIKit.colors.red else UIKit.colors.label,
                    )
                    opt.symbol?.let {
                        UIKitSymbol(it, size = 19.dp, tint = if (opt.destructive == true) UIKit.colors.red else UIKit.colors.secondaryLabel)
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
    placeholder: String = l10n("输入新名称"),
    confirmLabel: String = l10n("保存"),
    onConfirm: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val c = UIKit.colors
    var input by remember(title, initialValue) { mutableStateOf(initialValue) }

    GlassAlertDialog(maxWidth = 360.dp, onDismiss = onDismiss) {
        UIKitText(title, font = UIKitFonts.headline, color = c.label)
        GlassAlertTextField(
            value = input,
            placeholder = placeholder,
            onValueChange = { input = it },
        )
        Spacer(Modifier.height(2.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            GlassAlertActionButton(
                title = l10n("取消"),
                role = AlertButtonRole.Cancel,
                modifier = Modifier.weight(1f),
                onClick = onDismiss,
            )
            GlassAlertActionButton(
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
    val c = UIKit.colors
    var input by remember(ov.reqId) { mutableStateOf(ov.initialValue.orEmpty()) }

    GlassAlertDialog(maxWidth = 360.dp, onDismiss = { onResolve(null) }) {
        UIKitText(ov.title, font = UIKitFonts.headline, color = c.label)
        ov.message?.takeIf { it.isNotBlank() }?.let {
            UIKitText(it, font = UIKitFonts.footnote, color = c.secondaryLabel)
        }
        GlassAlertTextField(
            value = input,
            placeholder = ov.placeholder.orEmpty(),
            onValueChange = { input = it },
        )
        Spacer(Modifier.height(2.dp))
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            GlassAlertActionButton(
                title = l10n("取消"),
                role = AlertButtonRole.Cancel,
                modifier = Modifier.weight(1f),
                onClick = { onResolve(null) },
            )
            GlassAlertActionButton(
                title = ov.confirmLabel ?: l10n("继续"),
                role = AlertButtonRole.Primary,
                modifier = Modifier.weight(1f),
                onClick = { onResolve(input) },
            )
        }
    }
}

@Composable
private fun NativeImageViewer(
    ov: ActiveNativeOverlay.ImageViewer,
    onDismiss: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var rawBytes by remember(ov) { mutableStateOf<ByteArray?>(null) }
    var loading by remember(ov) { mutableStateOf(false) }
    var errorMsg by remember(ov) { mutableStateOf<String?>(null) }

    val displayName = ov.title?.takeIf { it.isNotBlank() }
        ?: ov.path?.substringAfterLast('/')?.takeIf { it.isNotBlank() }
        ?: l10n("图片")

    LaunchedEffect(ov) {
        errorMsg = null
        val inlineB64 = ov.dataBase64?.takeIf { it.isNotBlank() }
        if (inlineB64 != null) {
            val pure = inlineB64.substringAfter("base64,", inlineB64)
            rawBytes = withContext(Dispatchers.IO) {
                runCatching { Base64.decode(pure, Base64.DEFAULT) }.getOrNull()
            }
            if (rawBytes == null) errorMsg = l10n("无法解码图片内容")
            return@LaunchedEffect
        }
        val devId = ov.deviceId
        val remotePath = ov.path
        if (devId.isNullOrBlank() || remotePath.isNullOrBlank()) {
            errorMsg = l10n("无法加载图片，缺少图片数据或文件路径")
            return@LaunchedEffect
        }
        loading = true
        try {
            rawBytes = withContext(Dispatchers.IO) { assembly.deviceRpcActions.readRemoteDeviceFileBytes(devId, remotePath) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            errorMsg = l10n("无法加载这张图片，请确认设备在线后重试")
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

    GlassImageViewer(
        title = displayName,
        bitmap = bitmapState.value,
        loading = loading,
        errorMessage = errorMsg,
        resetKey = ov,
        shareEnabled = rawBytes != null && !loading,
        onDismiss = onDismiss,
        onShare = {
            val bytes = rawBytes ?: return@GlassImageViewer
            val ext = displayName.substringAfterLast('.', "png").lowercase()
            val mime = when (ext) {
                "jpg", "jpeg" -> "image/jpeg"
                "webp" -> "image/webp"
                "gif" -> "image/gif"
                else -> "image/png"
            }
            val safeName = displayName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "image.$ext" }
            scope.launch {
                val file = withContext(Dispatchers.IO) {
                    runCatching { FileIntentLauncher.writePreviewFile(context, safeName, bytes) }.getOrNull()
                }
                if (file == null || !FileIntentLauncher.shareFile(context, file, mime)) {
                    navigation.showToast(l10n("无法分享图片"), "warning")
                }
            }
        },
    )
}
