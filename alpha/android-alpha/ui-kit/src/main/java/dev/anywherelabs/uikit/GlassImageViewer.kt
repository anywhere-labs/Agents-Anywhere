package dev.anywherelabs.uikit

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlin.math.abs

/** Pure, unit-testable gesture geometry for [GlassImageViewer]. */
object ImageViewerGestureMath {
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

/**
 * Full-screen iOS-style photo viewer built on [GlassStage] (`BackdropPolicy.Live`) with locked dark
 * Liquid Glass chrome, pinch/double-tap zoom, clamped panning, and single-finger vertical swipe-to-dismiss.
 */
@Composable
fun GlassImageViewer(
    title: String,
    bitmap: ImageBitmap?,
    loading: Boolean,
    errorMessage: String?,
    onDismiss: () -> Unit,
    resetKey: Any? = Unit,
    shareEnabled: Boolean = bitmap != null && !loading,
    onShare: (() -> Unit)? = null,
) {
    val strings = LocalUIKitStrings.current
    UIKitTheme(dark = true) {
        RegisterModalOverlay(occludesWorkspace = true, requestsBackdrop = false)
        BackHandler { onDismiss() }
        val viewerSurface = remember { MutableSurfaceState(SurfacePhase.Active) }
        val density = LocalDensity.current
        val scope = rememberCoroutineScope()
        var containerSize by remember { mutableStateOf(IntSize.Zero) }
        var scale by remember(resetKey) { mutableFloatStateOf(1f) }
        var offset by remember(resetKey) { mutableStateOf(Offset.Zero) }
        val dismissOffsetY = remember(resetKey) { Animatable(0f) }

        val dismissThresholdPx = with(density) { 110.dp.toPx() }
        val fadeDistancePx = with(density) { 240.dp.toPx() }
        val backdropAlpha = ImageViewerGestureMath.backdropAlphaForDrag(
            dragY = dismissOffsetY.value,
            fadeDistancePx = fadeDistancePx,
        )

        ModalFocusLayer {
        CompositionLocalProvider(LocalSurfaceState provides viewerSurface) {
            GlassStage(
                modifier = Modifier.onSizeChanged { containerSize = it },
                backdrop = BackdropPolicy.Live,
                background = Color.Black.copy(alpha = backdropAlpha),
                topBar = {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .windowInsetsPadding(WindowInsets.statusBars)
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        GlassIconButton(symbol = "X", label = strings.close, onClick = onDismiss)
                        UIKitText(
                            title,
                            font = UIKitFonts.subheadline,
                            weight = 600,
                            color = Color.White,
                            maxLines = 1,
                            align = TextAlign.Center,
                            modifier = Modifier.weight(1f),
                        )
                        if (onShare != null) {
                            GlassIconButton(
                                symbol = "square.and.arrow.up",
                                label = strings.shareOrSave,
                                enabled = shareEnabled,
                                onClick = onShare,
                            )
                        } else {
                            Box(Modifier.padding(horizontal = 22.dp))
                        }
                    }
                },
            ) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .pointerInput(resetKey) {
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
                        .pointerInput(resetKey, containerSize) {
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
                        loading -> Box(Modifier.align(Alignment.Center)) { UIKitSpinner(24.dp, color = Color.White) }
                        bitmap != null -> Image(
                            bitmap = bitmap,
                            contentDescription = title,
                            modifier = Modifier
                                .fillMaxSize()
                                .graphicsLayer {
                                    scaleX = scale
                                    scaleY = scale
                                    translationX = offset.x
                                    translationY = offset.y + dismissOffsetY.value
                                },
                        )
                        else -> UIKitText(
                            errorMessage ?: strings.imageDecodeError,
                            font = UIKitFonts.callout,
                            color = Color.White.copy(alpha = 0.72f),
                            align = TextAlign.Center,
                            modifier = Modifier.align(Alignment.Center).padding(horizontal = 28.dp),
                        )
                    }
                }
            }
        }
        }
    }
}
