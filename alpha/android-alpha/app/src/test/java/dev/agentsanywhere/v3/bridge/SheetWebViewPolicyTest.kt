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

    @Test
    fun webViewImeViewportPolicyTogglesOverlaysContentAndPreservesOtherDirectives() {
        val initial = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content"
        val suppressed = WebViewImeViewportPolicy.rewriteViewportContent(initial, suppressWebViewImeInsets = true)
        assertEquals(
            "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover, interactive-widget=overlays-content",
            suppressed,
        )
        // Idempotent on repeated suppression calls.
        assertEquals(
            suppressed,
            WebViewImeViewportPolicy.rewriteViewportContent(suppressed, suppressWebViewImeInsets = true),
        )
        // Switching back to HTML form views restores `resizes-content`.
        val restored = WebViewImeViewportPolicy.rewriteViewportContent(suppressed, suppressWebViewImeInsets = false)
        assertEquals(initial, restored)

        // Handles viewport strings that originally had no `interactive-widget` token.
        assertEquals(
            "width=device-width, initial-scale=1, interactive-widget=overlays-content",
            WebViewImeViewportPolicy.rewriteViewportContent("width=device-width, initial-scale=1", suppressWebViewImeInsets = true),
        )

        // Generated JS updates meta viewport cleanly for both modes.
        val jsSuppress = WebViewImeViewportPolicy.viewportInteractiveWidgetJs(suppressWebViewImeInsets = true)
        assertTrue(jsSuppress.contains("interactive-widget=overlays-content"))
        val jsRestore = WebViewImeViewportPolicy.viewportInteractiveWidgetJs(suppressWebViewImeInsets = false)
        assertTrue(jsRestore.contains("interactive-widget=resizes-content"))
    }

    @Test
    fun gestureLockFastPathExtractsLockWithoutParsingUnrelatedOrLargePayloads() {
        assertEquals(
            true,
            WebGestureLockFastPath.extractHorizontalLockOrNull(
                """{"v":3,"type":"chrome.gesture_lock","horizontal":true}""",
            ),
        )
        assertEquals(
            false,
            WebGestureLockFastPath.extractHorizontalLockOrNull(
                """{"v": 3, "type": "chrome.gesture_lock", "horizontal": false}""",
            ),
        )
        assertEquals(
            false,
            WebGestureLockFastPath.extractHorizontalLockOrNull(
                """{"v":3,"type":"chrome.gesture_lock"}""",
            ),
        )
        assertNull(
            WebGestureLockFastPath.extractHorizontalLockOrNull(
                """{"v":2,"type":"chrome.gesture_lock","horizontal":true}""",
            ),
        )
        assertNull(
            WebGestureLockFastPath.extractHorizontalLockOrNull(
                """{"v":3,"type":"scroll_state","at_bottom":true,"distance":0}""",
            ),
        )
        val oversizedChat = """{"v":3,"type":"copy","text":"chrome.gesture_lock ${"x".repeat(600)}"}"""
        assertNull(WebGestureLockFastPath.extractHorizontalLockOrNull(oversizedChat))
    }

    @Test
    fun horizontalGestureLockStateTracksTouchLifecycleAndNeverSticksLocked() {
        val state = HorizontalGestureLockState()
        assertFalse(state.isLocked)

        // Late or unsolicited lock when no native touch is active MUST be ignored.
        assertFalse(state.onWebGestureLock(true))
        assertFalse(state.isLocked)

        // Active touch inside a scrolled table arms the lock and preserves it across secondary pointers.
        assertFalse(state.onTouchEvent(MotionEvent.ACTION_DOWN))
        assertTrue(state.onWebGestureLock(true))
        assertTrue(state.isLocked)
        assertTrue(state.onTouchEvent(MotionEvent.ACTION_POINTER_DOWN))
        assertTrue(state.onTouchEvent(MotionEvent.ACTION_POINTER_UP))
        assertTrue(state.isLocked)

        // Lifting the last finger immediately clears the lock; delayed `horizontal=true` IPC after UP is dropped.
        assertFalse(state.onTouchEvent(MotionEvent.ACTION_UP))
        assertFalse(state.isLocked)
        assertFalse(state.onWebGestureLock(true))
        assertFalse(state.isLocked)

        // ACTION_CANCEL also clears the lock cleanly.
        state.onTouchEvent(MotionEvent.ACTION_DOWN)
        assertTrue(state.onWebGestureLock(true))
        assertFalse(state.onTouchEvent(MotionEvent.ACTION_CANCEL))
        assertFalse(state.isLocked)

        // Explicit Web unlock (`horizontal=false`) and lifecycle `reset()` (route change / reload / detach) clear lock.
        state.onTouchEvent(MotionEvent.ACTION_DOWN)
        assertTrue(state.onWebGestureLock(true))
        assertFalse(state.onWebGestureLock(false))
        assertTrue(state.onWebGestureLock(true))
        assertFalse(state.reset())
        assertFalse(state.isLocked)
        // After reset mid-touch, late lock messages remain ignored until the next ACTION_DOWN.
        assertFalse(state.onWebGestureLock(true))
    }

    @Test
    fun horizontalScrollRegionsProvideZeroLatencyHitTestAndClearOnReset() {
        val state = HorizontalGestureLockState()
        assertFalse(state.isPointInScrolledRegion(64f, 900f))

        // Parses multiple valid rects and ignores malformed or empty entries.
        state.updateScrolledRegions("54,635,1028,1574;bad,entry;100,200,50,300;60,1700,980,1920")
        assertEquals(2, state.activeRegions.size)
        // Inside scrolled table rect -> hits synchronously even before `chrome.gesture_lock` IPC arrives.
        assertTrue(state.isPointInScrolledRegion(64f, 1100f))
        assertTrue(state.isPointInScrolledRegion(60f, 1750f))
        // Above, below, or in the left page gutter outside the table -> does NOT block drawer swipe.
        assertFalse(state.isPointInScrolledRegion(24f, 1100f))
        assertFalse(state.isPointInScrolledRegion(64f, 400f))
        assertFalse(state.isPointInScrolledRegion(64f, 1620f))

        // Scrolling back to column 1 clears regions via empty payload.
        state.updateScrolledRegions("")
        assertFalse(state.isPointInScrolledRegion(64f, 1100f))

        // Lifecycle `reset()` (route switch / reload / detach) clears both lock and cached regions.
        state.updateScrolledRegions("54,635,1028,1574")
        assertTrue(state.isPointInScrolledRegion(64f, 1100f))
        state.reset()
        assertFalse(state.isPointInScrolledRegion(64f, 1100f))
        assertTrue(state.activeRegions.isEmpty())
    }

    @Test
    fun fifoDeliveryGateBlocksOvertakingAndDropsStaleEpochCompletions() {
        val gate = BridgeFifoDeliveryGate()
        assertTrue(gate.canDispatch(isReady = true))
        assertFalse(gate.canDispatch(isReady = false))

        // Heavy envelope begins encoding -> subsequent light envelopes MUST wait behind it.
        val heavyEpoch = gate.beginDispatch()
        assertTrue(gate.inFlight)
        assertFalse(gate.canDispatch(isReady = true))

        // Page reload invalidates the in-flight heavy envelope's epoch and immediately unlocks fresh dispatches.
        val nextEpoch = gate.resetEpoch()
        assertFalse(gate.inFlight)
        assertTrue(nextEpoch > heavyEpoch)
        assertTrue(gate.canDispatch(isReady = true))

        val freshEpoch = gate.beginDispatch()
        // Stale heavy callback arriving late MUST NOT release the fresh envelope's `inFlight` lock.
        assertFalse(gate.completeDispatch(heavyEpoch))
        assertTrue(gate.inFlight)

        // Fresh envelope completes normally -> releases gate for next FIFO batch.
        assertTrue(gate.completeDispatch(freshEpoch))
        assertFalse(gate.inFlight)
        assertTrue(gate.canDispatch(isReady = true))
    }

    @Test
    fun olderPrependDeferralTrackerDefersDuringTouchAndFlingAndFlushesInFifoOrder() {
        val tracker = OlderPrependDeferralTracker()
        assertFalse(tracker.shouldDefer(nowMs = 1_000L))

        // Active finger touch defers prepends.
        tracker.onTouchDown()
        assertTrue(tracker.shouldDefer(nowMs = 1_000L))

        val env1 = kotlinx.serialization.json.buildJsonObject {
            put("v", kotlinx.serialization.json.JsonPrimitive(3))
            put("type", kotlinx.serialization.json.JsonPrimitive("aap.older"))
            put("seq", kotlinx.serialization.json.JsonPrimitive(1))
        }
        val env2 = kotlinx.serialization.json.buildJsonObject {
            put("v", kotlinx.serialization.json.JsonPrimitive(3))
            put("type", kotlinx.serialization.json.JsonPrimitive("aap.older"))
            put("seq", kotlinx.serialization.json.JsonPrimitive(2))
        }
        val item2 = tracker.enqueue(env2)
        val item1 = tracker.enqueue(env1, encodedScript = "window.aa.receive(1);", insertAtFront = true)
        assertEquals(2, tracker.pendingCount)
        assertNull("Must not deliver while finger is down", tracker.peekNextReadyScript(nowMs = 1_010L))

        // Finger lifts, but OverScroller fling keeps firing `onScrollChanged` -> still deferred!
        tracker.onTouchEnd()
        tracker.onScrollChanged(nowMs = 1_050L)
        assertTrue(tracker.shouldDefer(nowMs = 1_120L))
        assertNull(tracker.peekNextReadyScript(nowMs = 1_120L))

        // Scroll stays quiet for >= 100ms -> ready to flush `item1` (front) first!
        assertFalse(tracker.shouldDefer(nowMs = 1_160L))
        val ready1 = tracker.peekNextReadyScript(nowMs = 1_160L)
        assertEquals(item1.id, ready1?.id)
        assertEquals(item1.id, tracker.popHeadIfMatches(item1.id)?.id)

        // `item2` waits until its off-main encoding finishes, then flushes cleanly.
        assertNull(tracker.peekNextReadyScript(nowMs = 1_170L))
        assertEquals(listOf(item2.id), tracker.unencodedItemsToStart().map { it.id })
        assertTrue(tracker.markEncoded(item2.id, "window.aa.receive(2);"))
        assertEquals("window.aa.receive(2);", tracker.peekNextReadyScript(nowMs = 1_180L)?.encodedScript)

        // Route change / reload clears everything immediately.
        tracker.clear()
        assertFalse(tracker.hasPending)
    }

    @Test
    fun imeCssInsetScriptNeverOverwritesScrollTopMidGlideAndGuardsStaleThemeBottom() {
        // Mid-glide CSS expansion MUST NOT emit async `el.scrollTop = ...` (would tug backwards against main-thread `scrollTo`).
        val liveExpandJs = ImeCssInsetScriptBuilder.build(
            roundedBottomPx = 160,
            suppressScrollIntentMs = 420L,
            pinToBottom = false,
        )
        assertTrue(liveExpandJs.contains("--aa-inset-bottom','160px'"))
        assertFalse("Mid-glide CSS update must NEVER write el.scrollTop asynchronously", liveExpandJs.contains("scrollTop"))

        // Final settle (`pinToBottom = true`) atomically pins `el.scrollTop = el.scrollHeight`.
        val settlePinJs = ImeCssInsetScriptBuilder.build(
            roundedBottomPx = 94,
            suppressScrollIntentMs = 240L,
            pinToBottom = true,
        )
        assertTrue(settlePinJs.contains("--aa-inset-bottom','94px'"))
        assertTrue(settlePinJs.contains("el.scrollTop=el.scrollHeight;"))

        // In-flight heavy batch carrying an outdated `chrome.theme` bottom is guarded with the latest bottom.
        val baseScript = "window.aa && window.aa.receive({\"type\":\"batch\"});"
        val unchanged = ImeCssInsetScriptBuilder.guardAgainstStaleThemeBottom(baseScript, 94.0, 94)
        assertEquals(baseScript, unchanged)
        val guarded = ImeCssInsetScriptBuilder.guardAgainstStaleThemeBottom(baseScript, 94.0, 440)
        assertTrue(guarded.endsWith("document.documentElement.style.setProperty('--aa-inset-bottom','440px');"))
    }
}
