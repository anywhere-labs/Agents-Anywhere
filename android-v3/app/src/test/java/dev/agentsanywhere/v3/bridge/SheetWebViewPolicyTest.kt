package dev.agentsanywhere.v3.bridge

import android.view.MotionEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SheetWebViewPolicyTest {

    @Test
    fun mainAndSheetBridgeProfilesSeparateHardwareLayerAndTouchInterceptRules() {
        assertTrue(
            "MainWV keeps hardwareLayerForBackdrop so floating Composer/TopEdge Liquid Glass refracts live thread content",
            WebViewBridgeProfiles.Main.hardwareLayerForBackdrop,
        )
        assertFalse(
            "MainWV MUST NOT disallow parent touch intercept so SidebarDrawer left-edge swipe keeps working",
            WebViewBridgeProfiles.Main.disallowParentInterceptOnTouch,
        )

        assertFalse(
            "SheetWV must stay on View.LAYER_TYPE_NONE so inner div.overflow-y-auto cc-compositor scrolling never hits hardware-layer cache stalls",
            WebViewBridgeProfiles.Sheet.hardwareLayerForBackdrop,
        )
        assertTrue(
            "SheetWV must disallow parent touch intercept so AASheet/AndroidViewHolder cannot steal vertical or slightly diagonal drags",
            WebViewBridgeProfiles.Sheet.disallowParentInterceptOnTouch,
        )
    }

    @Test
    fun mainWebViewTouchPolicyIsAlwaysNoOp() {
        val actions = listOf(
            MotionEvent.ACTION_DOWN,
            MotionEvent.ACTION_MOVE,
            MotionEvent.ACTION_POINTER_DOWN,
            MotionEvent.ACTION_POINTER_UP,
            MotionEvent.ACTION_UP,
            MotionEvent.ACTION_CANCEL,
        )
        for (action in actions) {
            assertNull(
                "MainWV touch policy must remain no-op for action $action",
                WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                    disallowParentInterceptOnTouch = false,
                    actionMasked = action,
                ),
            )
        }
    }

    @Test
    fun sheetWebViewTouchPolicyProtectsGestureAndReleasesCleanlyOnUpOrCancel() {
        assertEquals(
            true,
            WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                disallowParentInterceptOnTouch = true,
                actionMasked = MotionEvent.ACTION_DOWN,
            ),
        )
        assertEquals(
            true,
            WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                disallowParentInterceptOnTouch = true,
                actionMasked = MotionEvent.ACTION_MOVE,
            ),
        )
        // Secondary finger events must leave the active disallow state untouched.
        assertNull(
            WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                disallowParentInterceptOnTouch = true,
                actionMasked = MotionEvent.ACTION_POINTER_DOWN,
            ),
        )
        assertNull(
            WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                disallowParentInterceptOnTouch = true,
                actionMasked = MotionEvent.ACTION_POINTER_UP,
            ),
        )
        assertEquals(
            false,
            WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                disallowParentInterceptOnTouch = true,
                actionMasked = MotionEvent.ACTION_UP,
            ),
        )
        assertEquals(
            false,
            WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                disallowParentInterceptOnTouch = true,
                actionMasked = MotionEvent.ACTION_CANCEL,
            ),
        )
    }
}
