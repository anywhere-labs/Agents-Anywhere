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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.ToastBanner
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCapsule
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassKind
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable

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
        is ActiveNativeOverlay.ImageViewer -> NativeImageViewer(ov) { state.activeOverlay = null }
    }

    // 3. Top floating Liquid Glass Toast (supports Undo action for unified hide/recovery)
    ToastOverlay(state.toast, onDismiss = { state.toast = null })
}

@Composable
private fun ComplexWebFormSheet(state: AppState, sheet: ComplexWebSheetState?) {
    AASheet(visible = sheet != null, onDismiss = { state.closeComplexWebSheet() }, allowsLarge = true) {
        val current = sheet ?: return@AASheet
        val sheetBridge = remember(current.kind) { state.acquireSheetBridge() }
        val dark = LocalDark.current
        val config = LocalConfiguration.current

        LaunchedEffect(dark, config.fontScale) {
            sheetBridge.setTheme(
                dark = dark,
                topDp = 0f,
                bottomDp = 0f,
                fontScale = config.fontScale,
                reduceMotion = false,
                highContrast = false,
            )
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
private fun NativeMenuSheet(
    ov: ActiveNativeOverlay.Menu,
    onResolve: (String?) -> Unit,
) {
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
                    textStyle = TextStyle(color = c.label, fontSize = 16.sp),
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
    ov: ActiveNativeOverlay.ImageViewer,
    onDismiss: () -> Unit,
) {
    BackHandler { onDismiss() }
    var scale by remember { mutableFloatStateOf(1f) }
    val bitmap = remember(ov.dataBase64) {
        ov.dataBase64?.let { raw ->
            val pure = raw.substringAfter("base64,", raw)
            runCatching {
                val bytes = Base64.decode(pure, Base64.DEFAULT)
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
            }.getOrNull()
        }
    }

    Box(
        Modifier
            .fillMaxSize()
            .background(Color.Black.copy(alpha = 0.94f))
            .pointerInput(Unit) {
                detectTransformGestures { _, _, zoom, _ ->
                    scale = (scale * zoom).coerceIn(1f, 5f)
                }
            },
    ) {
        if (bitmap != null) {
            Image(
                bitmap = bitmap,
                contentDescription = ov.title ?: "图片预览",
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        scaleX = scale
                        scaleY = scale
                    },
            )
        } else {
            AAText(
                ov.title ?: "无法解码图片",
                font = AAFonts.subheadline,
                color = Color.White.copy(alpha = 0.7f),
                modifier = Modifier.align(Alignment.Center),
            )
        }

        Row(
            Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .windowInsetsPadding(WindowInsets.statusBars)
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            GlassCircleButton(symbol = "xmark", label = "关闭", onClick = onDismiss)
            ov.title?.let { AAText(it, font = AAFonts.subheadline, color = Color.White, maxLines = 1) }
            Spacer(Modifier.widthIn(min = 44.dp))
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
            enter = fadeIn() + slideInVertically { -it / 2 },
            exit = fadeOut() + slideOutVertically { -it / 2 },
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
