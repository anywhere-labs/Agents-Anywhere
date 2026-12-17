package dev.agentsanywhere.v3.ui

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.auth.MobileLoginPayload
import dev.agentsanywhere.v3.core.auth.MobileQrParser
import dev.agentsanywhere.v3.core.auth.MobileQrScanOutcome
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFont
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AATheme
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCapsule
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.concurrent.Executors

private sealed interface QrLoginStep {
    data object Scan : QrLoginStep
    data class Confirm(val payload: MobileLoginPayload) : QrLoginStep
    data class Waiting(val payload: MobileLoginPayload, val requestSecret: String) : QrLoginStep
    data object Success : QrLoginStep
}

/**
 * 1:1 Android counterpart to iOS `QRCodeLoginView.swift`:
 *   Step 1: CameraX + pure-JVM ZXing viewfinder (works on GMS & non-GMS phones; lazy permission ONLY on user action)
 *           + Liquid Glass guidance pill + Clipboard paste fallback + `/claim` Custom Tabs support.
 *   Step 2: Liquid Glass server & account confirmation card + `"请求登录"` → `POST /auth/mobile-login/request`.
 *   Step 3: `"请在网页上确认"` polling `POST /auth/mobile-login/status` → `POST /auth/mobile-login/exchange`.
 *   Step 4: `"登录成功"` → `"进入工作台"`.
 */
@Composable
fun QrCodeLoginSheet(
    state: AppState,
    visible: Boolean,
    initialConfirmPayload: MobileLoginPayload? = null,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = false, initialLarge = true) {
        val c = AA.colors
        val dark = LocalDark.current
        val context = LocalContext.current
        val haptics = LocalHapticFeedback.current
        val scope = rememberCoroutineScope()

        var step by remember(visible, initialConfirmPayload) {
            mutableStateOf<QrLoginStep>(
                if (initialConfirmPayload != null) QrLoginStep.Confirm(initialConfirmPayload) else QrLoginStep.Scan,
            )
        }
        var parseError by remember(visible) { mutableStateOf<String?>(null) }
        var busy by remember(visible) { mutableStateOf(false) }
        var stepError by remember(visible) { mutableStateOf<String?>(null) }

        // Camera permission is checked & requested strictly lazily inside this sheet (never in root composition).
        var cameraGranted by remember(visible) {
            mutableStateOf(
                ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED,
            )
        }
        val cameraPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            cameraGranted = granted
            if (!granted) {
                parseError = "未获得相机权限，你可以在系统设置中开启，或直接点击下方「从剪贴板粘贴」。"
            }
        }

        fun handleScannedText(raw: String) {
            parseError = null
            if (LanCrypto.parseLanPairingUri(raw) != null) {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                onDismiss()
                state.openAddLanDeviceSheet(initialUri = raw)
                return
            }
            when (val parsed = MobileQrParser.parse(raw)) {
                is MobileQrScanOutcome.MobileLogin -> {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    step = QrLoginStep.Confirm(parsed.payload)
                }
                is MobileQrScanOutcome.ClaimUrl -> {
                    CustomTabsLauncher.open(context, parsed.url, darkTheme = dark)
                }
                is MobileQrScanOutcome.ShareInvite -> {
                    onDismiss()
                    state.openShareInvite(parsed.token, parsed.serverOrigin)
                }
                is MobileQrScanOutcome.Invalid -> {
                    parseError = parsed.message
                }
            }
        }

        val headerTitle = when (step) {
            QrLoginStep.Scan -> "扫码登录"
            is QrLoginStep.Confirm -> "确认登录"
            is QrLoginStep.Waiting -> "等待确认"
            QrLoginStep.Success -> ""
        }

        if (step != QrLoginStep.Success) {
            SheetHeader(title = headerTitle) { onDismiss() }
        }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 22.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            when (val cur = step) {
                QrLoginStep.Scan -> {
                    Column(
                        Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        AAText(
                            "在已登录的网页或桌面端打开「手机扫码登录」，扫描屏幕上的二维码。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                        )

                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(340.dp)
                                .clip(continuousRect(32.dp))
                                .background(if (cameraGranted) Color.Black else c.sheetCard),
                            contentAlignment = Alignment.Center,
                        ) {
                            if (cameraGranted) {
                                QrCameraPreview(
                                    modifier = Modifier.fillMaxSize(),
                                    onCodeDetected = { code ->
                                        if (step == QrLoginStep.Scan) handleScannedText(code)
                                    },
                                    onCameraError = { err -> parseError = err },
                                )
                                AATheme(dark = true) {
                                    Box(Modifier.fillMaxSize()) {
                                        // Subtle centered scan reticle
                                        Box(
                                            Modifier
                                                .align(Alignment.Center)
                                                .size(212.dp)
                                                .clip(continuousRect(24.dp))
                                                .border(1.5.dp, Color.White.copy(alpha = 0.55f), continuousRect(24.dp)),
                                        )
                                        GlassCapsule(
                                            minHeight = 34.dp,
                                            horizontal = 14.dp,
                                            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 16.dp),
                                        ) {
                                            AAText("将取景框对准屏幕上的二维码", font = AAFonts.footnote, color = AA.colors.label)
                                        }
                                    }
                                }
                            } else {
                                Column(
                                    Modifier.padding(24.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    AASymbol("ScanQrCode", size = 40.dp, tint = c.label.copy(alpha = 0.85f))
                                    AAText(
                                        "开启相机以扫描登录二维码",
                                        font = AAFonts.subheadline,
                                        color = c.label,
                                        align = TextAlign.Center,
                                    )
                                    AAText(
                                        "仅用于识别登录二维码，不会保存拍摄画面。",
                                        font = AAFonts.caption,
                                        color = c.secondaryLabel,
                                        align = TextAlign.Center,
                                    )
                                    Spacer(Modifier.height(2.dp))
                                    GlassButton(
                                        title = "授权使用相机",
                                        prominent = true,
                                        height = AAMetrics.glassButtonHeight,
                                        onClick = { cameraPermLauncher.launch(Manifest.permission.CAMERA) },
                                    )
                                }
                            }
                        }

                        // Paste fallback for copy-pasted QR payloads / emulator testing
                        GlassButton(
                            title = "从剪贴板粘贴登录码",
                            symbol = "Copy",
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                val pasted = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()
                                handleScannedText(pasted)
                            },
                        )

                        parseError?.let {
                            AAText(it, font = AAFonts.footnote, color = c.red)
                        }
                    }
                }

                is QrLoginStep.Confirm -> {
                    val payload = cur.payload
                    Column(
                        Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(18.dp),
                    ) {
                        AAText(
                            "要以「${payload.resolvedUserLabel}」的身份登录这台设备吗？",
                            font = AAFonts.title3,
                            color = c.secondaryLabel,
                        )

                        Column(
                            Modifier
                                .fillMaxWidth()
                                .glass(continuousRect(28.dp))
                                .padding(20.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            QrInfoRow("账号", payload.resolvedUserLabel)
                            AAHairline()
                            QrInfoRow("服务器", payload.resolvedServerUrl)
                            AAHairline()
                            QrInfoRow("本机名称", state.deviceLabel)
                        }

                        stepError?.let {
                            AAText(it, font = AAFonts.footnote, color = c.red)
                        }

                        GlassButton(
                            title = if (busy) "正在发送请求…" else "请求登录",
                            symbol = "ArrowRight",
                            prominent = true,
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                busy = true
                                stepError = null
                                scope.launch {
                                    try {
                                        val resp = state.auth.requestMobileQrLogin(payload, state.deviceLabel)
                                        step = QrLoginStep.Waiting(payload, resp.requestSecret)
                                    } catch (e: CancellationException) {
                                        throw e
                                    } catch (err: Throwable) {
                                        stepError = err.message ?: "请求登录失败，请检查网络连接后重试。"
                                    } finally {
                                        busy = false
                                    }
                                }
                            },
                        )

                        GlassButton(
                            title = "重新扫码",
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                stepError = null
                                step = QrLoginStep.Scan
                            },
                        )
                    }
                }

                is QrLoginStep.Waiting -> {
                    val payload = cur.payload
                    LaunchedEffect(cur.requestSecret) {
                        stepError = null
                        while (isActive) {
                            delay(1_500L)
                            try {
                                val status = state.auth.pollMobileQrLoginStatus(
                                    payload = payload,
                                    requestSecret = cur.requestSecret,
                                )
                                when (status.status.lowercase()) {
                                    "approved" -> {
                                        state.auth.exchangeMobileQrLogin(
                                            payload = payload,
                                            requestSecret = cur.requestSecret,
                                            activateImmediately = false,
                                        )
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        step = QrLoginStep.Success
                                        return@LaunchedEffect
                                    }
                                    "rejected", "denied" -> {
                                        stepError = "网页端拒绝了本次登录请求。"
                                        return@LaunchedEffect
                                    }
                                    "expired" -> {
                                        stepError = "登录二维码已过期，请在网页端刷新后重新扫描。"
                                        return@LaunchedEffect
                                    }
                                }
                            } catch (e: CancellationException) {
                                throw e
                            } catch (err: Throwable) {
                                stepError = err.message ?: "查询登录状态失败"
                            }
                        }
                    }

                    Column(
                        Modifier.widthIn(max = 460.dp).fillMaxWidth().padding(top = 16.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        if (stepError == null) {
                            AASpinner(28.dp, color = c.label)
                            AAText("请在网页上确认", font = AAFonts.headline, align = TextAlign.Center)
                            AAText(
                                "已在「${payload.resolvedUserLabel}」的网页或桌面端弹出确认提示，点击「批准登录」即可完成。",
                                font = AAFonts.subheadline,
                                color = c.secondaryLabel,
                                align = TextAlign.Center,
                            )
                        } else {
                            AASymbol("TriangleAlert", size = 34.dp, tint = c.orange)
                            AAText("登录未完成", font = AAFonts.headline)
                            AAText(stepError!!, font = AAFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
                            GlassButton(
                                title = "重新扫码",
                                prominent = true,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    stepError = null
                                    step = QrLoginStep.Scan
                                },
                            )
                        }
                    }
                }

                QrLoginStep.Success -> {
                    AuthResultCard(
                        title = "登录成功",
                        message = "这台设备已完成登录，进入工作台即可开始使用。",
                        buttonTitle = "进入工作台",
                        symbol = "CircleCheck",
                        symbolTint = c.green,
                        loading = busy,
                        onAction = {
                            if (busy) return@AuthResultCard
                            busy = true
                            scope.launch {
                                state.enterSignedInWorkspace()
                                busy = false
                                onDismiss()
                            }
                        },
                    )
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun QrInfoRow(label: String, value: String) {
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AAText(label, font = AAFonts.subheadline, color = AA.colors.secondaryLabel)
        AAText(
            value,
            font = AAFonts.subheadline,
            color = AA.colors.label,
            maxLines = 1,
            align = TextAlign.End,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
internal fun AuthResultCard(
    title: String,
    message: String,
    buttonTitle: String,
    symbol: String,
    symbolTint: Color,
    loading: Boolean = false,
    onAction: () -> Unit,
) {
    val c = AA.colors
    Column(
        Modifier
            .widthIn(max = 360.dp)
            .fillMaxWidth()
            .padding(top = 48.dp, bottom = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            AASymbol(symbol, size = 56.dp, tint = symbolTint)
            AAText(title, font = AAFont(32f, 38f, 700), color = c.label, align = TextAlign.Center)
            AAText(message, font = AAFonts.body, color = c.secondaryLabel, align = TextAlign.Center)
        }
        GlassButton(
            title = if (loading) "正在进入…" else buttonTitle,
            symbol = "ArrowRight",
            prominent = true,
            enabled = !loading,
            modifier = Modifier.fillMaxWidth(),
            onClick = onAction,
        )
    }
}

/**
 * Pure CameraX + ZXing QR scanner preview (zero GMS dependency, works on all Android devices).
 */
@Composable
internal fun QrCameraPreview(
    modifier: Modifier = Modifier,
    onCodeDetected: (String) -> Unit,
    onCameraError: (String) -> Unit,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val executor = remember { Executors.newSingleThreadExecutor() }
    val reader = remember {
        MultiFormatReader().apply {
            setHints(mapOf(DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE)))
        }
    }
    var cameraProvider by remember { mutableStateOf<ProcessCameraProvider?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            runCatching { cameraProvider?.unbindAll() }
            executor.shutdown()
        }
    }

    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            val previewView = PreviewView(ctx).apply {
                scaleType = PreviewView.ScaleType.FILL_CENTER
            }
            val future = ProcessCameraProvider.getInstance(ctx)
            future.addListener(
                {
                    runCatching {
                        val provider = future.get()
                        cameraProvider = provider
                        val preview = Preview.Builder().build().also {
                            it.surfaceProvider = previewView.surfaceProvider
                        }
                        val analysis = ImageAnalysis.Builder()
                            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                            .build()
                        analysis.setAnalyzer(executor) { imageProxy ->
                            try {
                                val plane = imageProxy.planes.firstOrNull()
                                if (plane != null) {
                                    val buffer = plane.buffer
                                    val bytes = ByteArray(buffer.remaining())
                                    buffer.get(bytes)
                                    val source = PlanarYUVLuminanceSource(
                                        bytes,
                                        plane.rowStride,
                                        imageProxy.height,
                                        0,
                                        0,
                                        imageProxy.width.coerceAtMost(plane.rowStride),
                                        imageProxy.height,
                                        false,
                                    )
                                    val bitmap = BinaryBitmap(HybridBinarizer(source))
                                    val result = runCatching { reader.decodeWithState(bitmap) }.getOrNull()
                                    if (result != null && result.text.isNotBlank()) {
                                        previewView.post { onCodeDetected(result.text) }
                                    }
                                    reader.reset()
                                }
                            } finally {
                                imageProxy.close()
                            }
                        }
                        provider.unbindAll()
                        provider.bindToLifecycle(
                            lifecycleOwner,
                            CameraSelector.DEFAULT_BACK_CAMERA,
                            preview,
                            analysis,
                        )
                    }.onFailure { err ->
                        previewView.post { onCameraError(err.message ?: "无法启动相机预览") }
                    }
                },
                ContextCompat.getMainExecutor(ctx),
            )
            previewView
        },
    )
}
