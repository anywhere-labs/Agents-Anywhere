package dev.agentsanywhere.v3.ui

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.IntSize
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageViewerGestureMathTest {

    @Test
    fun clampPanOffsetResetsAtUnitScaleAndBoundsZoomedPan() {
        val size = IntSize(width = 1000, height = 2000)
        assertEquals(
            Offset.Zero,
            ImageViewerGestureMath.clampPanOffset(Offset(150f, -300f), scale = 1f, containerSize = size),
        )
        assertEquals(
            Offset.Zero,
            ImageViewerGestureMath.clampPanOffset(Offset(150f, -300f), scale = 1.02f, containerSize = size),
        )

        // At scale = 2.0f on 1000x2000, maxX = 500f and maxY = 1000f.
        val clamped = ImageViewerGestureMath.clampPanOffset(Offset(850f, -1500f), scale = 2f, containerSize = size)
        assertEquals(500f, clamped.x, 0.01f)
        assertEquals(-1000f, clamped.y, 0.01f)

        val inside = ImageViewerGestureMath.clampPanOffset(Offset(-120f, 340f), scale = 2f, containerSize = size)
        assertEquals(-120f, inside.x, 0.01f)
        assertEquals(340f, inside.y, 0.01f)
    }

    @Test
    fun verticalDismissThresholdAndBackdropFadeStayMonotonicAndBounded() {
        assertFalse(ImageViewerGestureMath.shouldDismissOnVerticalRelease(dragY = 80f, dismissThresholdPx = 110f))
        assertTrue(ImageViewerGestureMath.shouldDismissOnVerticalRelease(dragY = 110f, dismissThresholdPx = 110f))
        assertTrue(ImageViewerGestureMath.shouldDismissOnVerticalRelease(dragY = -140f, dismissThresholdPx = 110f))

        val atRest = ImageViewerGestureMath.backdropAlphaForDrag(dragY = 0f, fadeDistancePx = 240f)
        val mid = ImageViewerGestureMath.backdropAlphaForDrag(dragY = 120f, fadeDistancePx = 240f)
        val far = ImageViewerGestureMath.backdropAlphaForDrag(dragY = 500f, fadeDistancePx = 240f)
        assertEquals(0.96f, atRest, 0.001f)
        assertTrue(mid < atRest && mid > far)
        assertTrue(far >= 0.28f)
    }
}
