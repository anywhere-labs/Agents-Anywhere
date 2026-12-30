package dev.agentsanywhere.v3.bridge

import dev.agentsanywhere.v3.i18n.l10n

import android.annotation.SuppressLint
import android.app.Application
import android.content.Context
import android.content.MutableContextWrapper
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowInsets
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.bridge.BridgeInsets
import dev.agentsanywhere.v3.core.bridge.BridgeOutboundQueue
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTheme
import dev.agentsanywhere.v3.core.bridge.NativeBarAction
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.SendFollowBottomController
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/**
 * Android System WebView bridge speaking `aa.native/3` (byte-exact with iOS `NativeWebBridge.swift`).
 *
 * Key Android design choices (incorporating all iOS v3 sprint lessons):
 * - Web → Native prefers `WebViewCompat.addWebMessageListener("AndroidAAWebMsg", setOf(ORIGIN))`
 *   with `@JavascriptInterface window.AndroidAA.postMessage(json)` fallback.
 * - Native → Web coalesces via [BridgeOutboundQueue] (with LWW deduplication on `chrome.theme`)
 *   + [Choreographer] (~16ms), offloading heavy `aap.snapshot`/`http.response` JSON encoding onto
 *   `Dispatchers.Default` to protect 120Hz UI smoothness.
 * - Zero-Base64 binary bypass via [blobStore] (`/__aa/blob/<token>`) and [deviceFileReader]
 *   (`/__aa/device-file/<deviceId>?path=...`).
 * - Stops `OverScroller` fling inertia immediately before dispatching `scroll: bottom` so native
 *   deceleration never fights Web smooth scrolling.
 * - Strictly isolates external network via `shouldInterceptRequest` (403) + CSP.
 */
/**
 * Pure, unit-testable touch-interception policy for [NativeWebViewBridge]:
 *
 * - For `SheetWV` (`disallowParentInterceptOnTouch = true`): requests that parent `ViewGroup` /
 *   Compose `AndroidViewHolder` (`PointerInteropFilter`) NOT intercept touches landing inside the
 *   embedded WebView (`ACTION_DOWN` and `ACTION_MOVE`), and cleanly releases the disallow flag only
 *   when the full gesture terminates (`ACTION_UP` / `ACTION_CANCEL` — never on secondary-finger
 *   `ACTION_POINTER_UP`).
 * - For `MainWV` (`disallowParentInterceptOnTouch = false`): returns `null` (no-op) so the root
 *   `SidebarDrawer` edge-swipe gesture continues to work seamlessly over `MainWV`.
 */
internal object WebViewTouchInterceptPolicy {
    fun nextDisallowParentIntercept(
        disallowParentInterceptOnTouch: Boolean,
        actionMasked: Int,
    ): Boolean? {
        if (!disallowParentInterceptOnTouch) return null
        return when (actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_MOVE -> true
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> false
            else -> null
        }
    }
}

/**
 * Zero-allocation fast-path extractor for `chrome.gesture_lock` envelopes so `WebMessageListener`
 * and `JavascriptInterface` callbacks can update [HorizontalGestureLockState] immediately on the
 * callback thread (before Compose `PointerEventPass.Initial` crosses `touchSlop`), without parsing
 * unrelated large bridge payloads twice.
 */
internal object WebGestureLockFastPath {
    private const val TYPE_MARKER = "chrome.gesture_lock"
    private const val MAX_ENVELOPE_CHARS = 512

    fun extractHorizontalLockOrNull(rawJson: String): Boolean? {
        if (rawJson.length > MAX_ENVELOPE_CHARS || !rawJson.contains(TYPE_MARKER)) return null
        val msg = WebToNativeMessage.parseJson(rawJson) as? WebToNativeMessage.ChromeGestureLock ?: return null
        return msg.horizontal
    }
}

/** Viewport-pixel rectangle of an active horizontally scrolled WebView container (`scrollLeft > 1`). */
internal data class HorizontalScrollRegion(
    val leftPx: Float,
    val topPx: Float,
    val rightPx: Float,
    val bottomPx: Float,
) {
    fun contains(localX: Float, localY: Float): Boolean =
        localX >= leftPx && localX <= rightPx && localY >= topPx && localY <= bottomPx

    companion object {
        /** Parses semicolon-separated `"left,top,right,bottom"` physical-pixel rects reported by WebView. */
        fun parsePacked(packed: String): List<HorizontalScrollRegion> {
            if (packed.isBlank()) return emptyList()
            val out = ArrayList<HorizontalScrollRegion>(4)
            for (entry in packed.split(';')) {
                if (entry.isBlank()) continue
                val parts = entry.split(',')
                if (parts.size != 4) continue
                val left = parts[0].toFloatOrNull() ?: continue
                val top = parts[1].toFloatOrNull() ?: continue
                val right = parts[2].toFloatOrNull() ?: continue
                val bottom = parts[3].toFloatOrNull() ?: continue
                if (right > left && bottom > top) {
                    out.add(HorizontalScrollRegion(left, top, right, bottom))
                }
            }
            return out
        }
    }
}

/**
 * Thread-safe horizontal-scroll gesture lock state for [NativeWebViewBridge].
 *
 * Combines two complementary layers:
 * 1. `chrome.gesture_lock` (`aa.native/3` protocol signal sent on `touchstart`/`touchend`), updated
 *    synchronously on the bridge callback thread.
 * 2. Pre-touch [scrolledRegions] reported whenever a horizontal container (wide Markdown table or
 *    code block) actually scrolls right (`scrollLeft > 1`), giving 0ms synchronous hit-testing at
 *    `ACTION_DOWN` so even cold starts, 120Hz phones (8.3ms first `MOVE` frame), or busy AI
 *    streaming frames never lose the multi-process Chromium IPC race against `SidebarDrawer`.
 *
 * Unconditionally cleared on `ACTION_UP`/`ACTION_CANCEL` (touch lock) and on reload, route change,
 * destroy, renderer crash, or host detach (both touch lock and cached regions).
 */
internal class HorizontalGestureLockState {
    private val lock = Any()
    @Volatile private var locked: Boolean = false
    @Volatile private var scrolledRegions: List<HorizontalScrollRegion> = emptyList()
    private var touchActive: Boolean = false

    val isLocked: Boolean get() = locked
    val activeRegions: List<HorizontalScrollRegion> get() = scrolledRegions

    fun onTouchEvent(actionMasked: Int): Boolean = synchronized(lock) {
        when (actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                touchActive = true
                // Start every fresh touch unlocked until Web reports whether the touch landed inside
                // a horizontally scrolled container.
                locked = false
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                touchActive = false
                locked = false
            }
        }
        locked
    }

    fun onWebGestureLock(horizontal: Boolean): Boolean = synchronized(lock) {
        if (!horizontal) {
            locked = false
        } else if (touchActive) {
            locked = true
        }
        // Ignore stale `horizontal=true` arriving after `ACTION_UP`/`ACTION_CANCEL` (e.g. a fast tap)
        // so delayed IPC can never leave the drawer stuck locked for a later swipe.
        locked
    }

    fun updateScrolledRegions(packed: String) {
        scrolledRegions = HorizontalScrollRegion.parsePacked(packed)
    }

    fun isPointInScrolledRegion(localX: Float, localY: Float): Boolean {
        val snapshot = scrolledRegions
        if (snapshot.isEmpty()) return false
        for (region in snapshot) {
            if (region.contains(localX, localY)) return true
        }
        return false
    }

    fun reset(): Boolean = synchronized(lock) {
        touchActive = false
        locked = false
        scrolledRegions = emptyList()
        false
    }
}

/**
 * Pure, unit-testable policy preventing Android System WebView M139+ from double-counting soft
 * keyboard (`WindowInsets.Type.ime()`) insets when native Compose chrome ALREADY reserves IME
 * bottom clearance in `--aa-inset-bottom` (Conversation `Composer`, Terminal `TerminalExtraKeysBar`).
 *
 * Starting in Chromium M139 (and expanded in M144), `AwDisplayCutoutController` intercepts
 * `WindowInsets.Type.ime()` and shrinks the WebView visual viewport — and with
 * `interactive-widget=resizes-content`, also shrinks the layout viewport (`el.clientHeight` /
 * `100dvh`) — by `imeHeight`. Combining that shrink with `--aa-inset-bottom = imeHeight + barHeight`
 * double-counts the keyboard and pushes the entire chat thread above the top of the screen.
 */
internal object WebViewImeViewportPolicy {
    const val OVERLAYS_CONTENT = "overlays-content"
    const val RESIZES_CONTENT = "resizes-content"

    fun interactiveWidgetDirective(suppressWebViewImeInsets: Boolean): String =
        if (suppressWebViewImeInsets) OVERLAYS_CONTENT else RESIZES_CONTENT

    fun rewriteViewportContent(currentContent: String, suppressWebViewImeInsets: Boolean): String {
        val desired = "interactive-widget=${interactiveWidgetDirective(suppressWebViewImeInsets)}"
        val tokens = currentContent
            .split(',')
            .map { it.trim() }
            .filter { it.isNotEmpty() && !it.startsWith("interactive-widget=", ignoreCase = true) }
        return (tokens + desired).joinToString(", ")
    }

    fun viewportInteractiveWidgetJs(suppressWebViewImeInsets: Boolean): String {
        val directive = interactiveWidgetDirective(suppressWebViewImeInsets)
        return "(function(){" +
            "var m=document.querySelector('meta[name=\"viewport\"]');" +
            "if(!m)return;" +
            "var c=m.getAttribute('content')||'';" +
            "var t='interactive-widget=$directive';" +
            "var parts=c.split(',').map(function(s){return s.trim();}).filter(function(s){return s&&!/^interactive-widget=/i.test(s);});" +
            "parts.push(t);" +
            "var next=parts.join(', ');" +
            "if(c!==next)m.setAttribute('content',next);" +
            "})();"
    }
}

internal fun stripPlatformImeInsets(insets: WindowInsets): WindowInsets {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return insets
    val ime = insets.getInsets(WindowInsets.Type.ime())
    val imeVisible = insets.isVisible(WindowInsets.Type.ime())
    if (ime == android.graphics.Insets.NONE && !imeVisible) return insets
    // Never call `setInsetsIgnoringVisibility(Type.ime(), ...)` — Android throws IllegalArgumentException for IME.
    return WindowInsets.Builder(insets)
        .setInsets(WindowInsets.Type.ime(), android.graphics.Insets.NONE)
        .setVisible(WindowInsets.Type.ime(), false)
        .build()
}

internal fun stripCompatImeInsets(insets: WindowInsetsCompat): WindowInsetsCompat {
    val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
    val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
    if (ime == androidx.core.graphics.Insets.NONE && !imeVisible) return insets
    val platform = insets.toWindowInsets()
    if (platform != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        return WindowInsetsCompat.toWindowInsetsCompat(stripPlatformImeInsets(platform))
    }
    return WindowInsetsCompat.Builder(insets)
        .setInsets(WindowInsetsCompat.Type.ime(), androidx.core.graphics.Insets.NONE)
        .build()
}

/**
 * Pure, unit-testable FIFO delivery gate mirroring iOS `WebViewPool.inFlight` + `pageEpoch`:
 * ensures at most ONE outbound envelope is encoding or evaluating in WebView at a time so a light
 * frame (`< 6` messages) can NEVER overtake an earlier heavy frame (`>= 6` messages, `aap.snapshot`,
 * `aap.older`) and regress streaming `item_upsert` text backwards.
 */
internal class BridgeFifoDeliveryGate {
    var inFlight: Boolean = false
        private set
    var epoch: Int = 0
        private set

    fun canDispatch(isReady: Boolean): Boolean = isReady && !inFlight

    fun beginDispatch(): Int {
        inFlight = true
        return epoch
    }

    /** Returns `true` when [completedEpoch] matches the current epoch and `inFlight` was released. */
    fun completeDispatch(completedEpoch: Int): Boolean {
        if (completedEpoch != epoch) return false
        inFlight = false
        return true
    }

    /** Invalidates any in-flight off-main encoding or JS callback (on reload, crash, Ready, destroy). */
    fun resetEpoch(): Int {
        epoch += 1
        inFlight = false
        return epoch
    }
}

/**
 * Pure, unit-testable deferral tracker for `aap.older` history prepends (1:1 iOS `WebViewPool.swift`):
 * defers inserting historical turns while the user's finger is touching WebView OR while Chromium's
 * `OverScroller` is still flinging/coasting (`onScrollChanged` fired within [SCROLL_MOTION_QUIET_MS]),
 * pre-encoding JSON off-main in the meantime so delivery runs with 0ms lag once motion settles.
 */
internal class OlderPrependDeferralTracker {
    companion object {
        const val SCROLL_MOTION_QUIET_MS: Long = 100L
        const val SETTLE_QUIET_MS: Long = 80L
        const val RECHECK_INTERVAL_MS: Long = 120L
    }

    data class PendingOlderDelivery(
        val id: Long,
        val envelope: JsonObject,
        var encodedScript: String? = null,
        var encodingStarted: Boolean = false,
    )

    private var nextId: Long = 0L
    private var touching: Boolean = false
    private var lastScrollChangeMs: Long = Long.MIN_VALUE / 2
    private val queue = ArrayDeque<PendingOlderDelivery>()

    val hasPending: Boolean get() = queue.isNotEmpty()
    val pendingCount: Int get() = queue.size
    val isTouching: Boolean get() = touching

    fun shouldDefer(nowMs: Long): Boolean {
        if (touching) return true
        val elapsed = nowMs - lastScrollChangeMs
        return elapsed in 0L until SCROLL_MOTION_QUIET_MS
    }

    fun onTouchDown() {
        touching = true
    }

    fun onTouchEnd() {
        touching = false
    }

    fun onScrollChanged(nowMs: Long) {
        lastScrollChangeMs = nowMs
    }

    fun enqueue(
        envelope: JsonObject,
        encodedScript: String? = null,
        insertAtFront: Boolean = false,
    ): PendingOlderDelivery {
        nextId += 1L
        val item = PendingOlderDelivery(
            id = nextId,
            envelope = envelope,
            encodedScript = encodedScript,
            encodingStarted = encodedScript != null,
        )
        if (insertAtFront) queue.addFirst(item) else queue.addLast(item)
        return item
    }

    fun unencodedItemsToStart(): List<PendingOlderDelivery> {
        val result = ArrayList<PendingOlderDelivery>()
        for (item in queue) {
            if (!item.encodingStarted && item.encodedScript == null) {
                item.encodingStarted = true
                result.add(item)
            }
        }
        return result
    }

    fun markEncoded(itemId: Long, script: String?): Boolean {
        val item = queue.firstOrNull { it.id == itemId } ?: return false
        if (script == null) {
            queue.remove(item)
            return false
        }
        item.encodedScript = script
        return true
    }

    fun peekNextReadyScript(nowMs: Long): PendingOlderDelivery? {
        if (queue.isEmpty() || shouldDefer(nowMs)) return null
        val head = queue.first()
        return if (head.encodedScript != null) head else null
    }

    fun popHeadIfMatches(itemId: Long): PendingOlderDelivery? {
        val head = queue.firstOrNull() ?: return null
        if (head.id != itemId) return null
        return queue.removeFirst()
    }

    fun clear() {
        queue.clear()
    }

    fun resetAll() {
        touching = false
        lastScrollChangeMs = Long.MIN_VALUE / 2
        queue.clear()
    }
}

/**
 * Pure, unit-testable builder for `--aa-inset-bottom` CSS synchronization scripts.
 *
 * Critical invariant: NEVER writes `el.scrollTop = scrollTarget / dpr` asynchronously during live
 * animation frames, because asynchronous `evaluateJavascript` executes 1–2 frames late in Blink and
 * pulls `scrollTop` BACKWARDS against main-thread `webView.scrollTo` on Frame N+1 / N+2. Only writes
 * `el.scrollTop = el.scrollHeight` on final settle (`pinToBottom = true`).
 */
internal object ImeCssInsetScriptBuilder {
    fun build(
        roundedBottomPx: Int,
        suppressScrollIntentMs: Long,
        pinToBottom: Boolean,
    ): String {
        val safeBottom = roundedBottomPx.coerceAtLeast(0)
        val safeSuppress = suppressScrollIntentMs.coerceAtLeast(0L)
        return buildString {
            append("(function(){var r=document.documentElement;")
            if (safeSuppress > 0L) {
                append("window.__aaSuppressScrollIntentUntil=Math.max(window.__aaSuppressScrollIntentUntil||0,performance.now()+")
                append(safeSuppress)
                append(");")
            }
            append("r.style.setProperty('--aa-inset-bottom','").append(safeBottom).append("px');")
            if (pinToBottom) {
                append("var el=document.scrollingElement||r;el.scrollTop=el.scrollHeight;")
            }
            append("})();")
        }
    }

    /**
     * Guards an already-encoded envelope script that embedded a `chrome.theme` with an outdated
     * `insets.bottom` (e.g. a heavy `batch` encoded off-main while an IME glide changed `--aa-inset-bottom`)
     * by re-applying the authoritative [currentBottomPx] atomically inside the same JS turn.
     */
    fun guardAgainstStaleThemeBottom(
        script: String,
        envelopeThemeBottomDp: Double?,
        currentBottomPx: Int,
    ): String {
        if (envelopeThemeBottomDp == null) return script
        val sentPx = Math.round(envelopeThemeBottomDp).toInt().coerceAtLeast(0)
        val safeCurrent = currentBottomPx.coerceAtLeast(0)
        if (sentPx == safeCurrent) return script
        return script + "document.documentElement.style.setProperty('--aa-inset-bottom','${safeCurrent}px');"
    }
}

/**
 * [WebView] subclass that strips `WindowInsets.Type.ime()` BEFORE dispatching insets into Chromium's
 * internal `AwDisplayCutoutController` listener (and from `getRootWindowInsets()`) whenever native
 * chrome owns IME spacing (`suppressImeInsets = true`). Preserves `statusBars`, `navigationBars`,
 * and `displayCutout`, and never overwrites Chromium's `OnApplyWindowInsetsListener`.
 */
internal class ImeFilteredWebView(context: Context) : WebView(context) {
    @Volatile var suppressImeInsets: Boolean = false
    @Volatile var onScrollChangedCallback: ((l: Int, t: Int, oldl: Int, oldt: Int) -> Unit)? = null

    fun setSuppressImeInsetsAndRefresh(suppress: Boolean) {
        if (suppressImeInsets == suppress) return
        suppressImeInsets = suppress
        if (isAttachedToWindow) {
            requestApplyInsets()
        }
    }

    override fun onScrollChanged(l: Int, t: Int, oldl: Int, oldt: Int) {
        super.onScrollChanged(l, t, oldl, oldt)
        onScrollChangedCallback?.invoke(l, t, oldl, oldt)
    }

    override fun dispatchApplyWindowInsets(insets: WindowInsets): WindowInsets {
        if (!suppressImeInsets) return super.dispatchApplyWindowInsets(insets)
        val stripped = stripPlatformImeInsets(insets)
        val result = super.dispatchApplyWindowInsets(stripped)
        return if (result.isConsumed) result else insets
    }

    override fun getRootWindowInsets(): WindowInsets? {
        val raw = super.getRootWindowInsets() ?: return null
        return if (suppressImeInsets) stripPlatformImeInsets(raw) else raw
    }
}

class NativeWebViewBridge(
    private val app: Application,
    private val hardwareLayerForBackdrop: Boolean = true,
    private val disallowParentInterceptOnTouch: Boolean = false,
    private val tag: String = "AAv3Bridge",
    val blobStore: BinaryBlobStore = BinaryBlobStore(),
) {
    sealed interface Phase {
        data object Loading : Phase
        data object Ready : Phase
        data class Failed(val message: String) : Phase
    }

    var phase by mutableStateOf<Phase>(Phase.Loading); private set
    var atBottom by mutableStateOf(true); private set
    var sendCollapseForecastActive by mutableStateOf(false); private set
    var canGoBack by mutableStateOf(false); private set
    var chromeModalOpen by mutableStateOf(false); private set
    /**
     * Low-latency lock set by Web's `chrome.gesture_lock` when an active touch starts inside a
     * horizontally scrolled container (e.g., wide Markdown table or fenced code block with
     * `scrollLeft > 1`). Updated directly on the bridge callback thread so `SidebarDrawer` sees it
     * before Compose crosses `touchSlop`, and unconditionally cleared on `ACTION_UP`/`ACTION_CANCEL`,
     * route change, reload, destroy, crash, or host detach.
     */
    @Volatile var horizontalGestureLocked: Boolean = false; private set
    var barTitle by mutableStateOf<String?>(null); private set
    var barSubtitle by mutableStateOf<String?>(null); private set
    var barActions by mutableStateOf<List<NativeBarAction>>(emptyList()); private set
    var activeRoute by mutableStateOf<BridgeRoute?>(null); private set
    var webView by mutableStateOf<WebView?>(null); private set
    var generation by mutableIntStateOf(0); private set
    var host by mutableStateOf<Any?>(null)
    /** Root-window pixel origin of the active [WebViewHost] container so WebView CSS anchors map cleanly to root overlays. */
    @Volatile var hostOriginInRootPx: Pair<Float, Float> = 0f to 0f

    var onMessage: (WebToNativeMessage) -> Unit = {}
    var onReady: () -> Unit = {}
    /** Passive notification when the user drags the WebView vertically (never consumes touches). */
    var onUserTouchDrag: (() -> Unit)? = null
    @Volatile var onRenderProcessCrash: (() -> Unit)? = null
    @Volatile var deviceFileReader: (suspend (deviceId: String, path: String) -> ByteArray?)? = null

    private val outbox = BridgeOutboundQueue()
    private val deliveryGate = BridgeFifoDeliveryGate()
    private val olderDeferral = OlderPrependDeferralTracker()
    private val gestureLockState = HorizontalGestureLockState()
    private val sendFollow = SendFollowBottomController()
    private val contextWrapper = MutableContextWrapper(app)
    private val main = Handler(Looper.getMainLooper())
    @OptIn(ExperimentalCoroutinesApi::class)
    private val encodeScope = CoroutineScope(SupervisorJob() + Dispatchers.Default.limitedParallelism(1))
    private var frameScheduled = false
    private var pendingOlderSettleRunnable: Runnable? = null
    private var pendingOlderRecheckRunnable: Runnable? = null
    private var jsNativeScrollActive: Boolean = false
    private var jsNativeTouchHeld: Boolean = false
    private var nativeScrollIdleRunnable: Runnable? = null
    private val scrollVisibility = ScrollToBottomVisibilityMachine()
    private var pendingScrollShowRunnable: Runnable? = null
    private var lastSuppressIntentSentMs: Long = 0L
    @Volatile private var suppressWebViewImeInsets: Boolean = false
    /** True while ConversationScreen's IME WindowInsetsAnimationCompat transition is in progress. */
    @Volatile var imeTransitionActive: Boolean = false

    val isSendFollowActive: Boolean get() = sendFollow.isFollowing(SystemClock.uptimeMillis())

    private fun runOnMainSyncOrPost(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
        } else {
            main.post(block)
        }
    }

    private fun cancelPendingOlderTimers() {
        pendingOlderSettleRunnable?.let { main.removeCallbacks(it) }
        pendingOlderSettleRunnable = null
        pendingOlderRecheckRunnable?.let { main.removeCallbacks(it) }
        pendingOlderRecheckRunnable = null
    }

    private fun clearPendingOlderDeliveries() {
        cancelPendingOlderTimers()
        olderDeferral.clear()
    }

    private fun cancelNativeScrollIdleCheck() {
        nativeScrollIdleRunnable?.let { main.removeCallbacks(it) }
        nativeScrollIdleRunnable = null
    }

    private fun resetNativeScrollActivityState(notifyJS: Boolean) {
        cancelNativeScrollIdleCheck()
        val wasActive = jsNativeScrollActive
        val wasHeld = jsNativeTouchHeld
        jsNativeScrollActive = false
        jsNativeTouchHeld = false
        if (notifyJS && (wasActive || wasHeld) && isReady) {
            webView?.evaluateJavascript(
                "window.__aaNativeScrollActive=false;window.__aaNativeTouchHeld=false;window.dispatchEvent(new Event('aa:native-scroll-idle'));",
                null,
            )
        }
    }

    private fun syncNativeScrollActiveToJS(active: Boolean, touchHeld: Boolean? = null) {
        val view = webView
        if (!isReady || view == null) {
            jsNativeScrollActive = false
            jsNativeTouchHeld = false
            return
        }
        val nextHeld = if (active) (touchHeld ?: jsNativeTouchHeld) else false
        if (jsNativeScrollActive == active && jsNativeTouchHeld == nextHeld) return
        jsNativeScrollActive = active
        jsNativeTouchHeld = nextHeld
        val js = if (active) {
            "window.__aaNativeScrollActive=true;window.__aaNativeTouchHeld=$nextHeld;"
        } else {
            "window.__aaNativeScrollActive=false;window.__aaNativeTouchHeld=false;window.dispatchEvent(new Event('aa:native-scroll-idle'));"
        }
        view.evaluateJavascript(js, null)
    }

    private fun scheduleNativeScrollIdleCheck(delayMs: Long = 140L) {
        if (!jsNativeScrollActive) return
        cancelNativeScrollIdleCheck()
        val r = Runnable {
            nativeScrollIdleRunnable = null
            if (!jsNativeScrollActive) return@Runnable
            if (olderDeferral.shouldDefer(SystemClock.uptimeMillis())) {
                scheduleNativeScrollIdleCheck(120L)
            } else {
                syncNativeScrollActiveToJS(false)
            }
        }
        nativeScrollIdleRunnable = r
        main.postDelayed(r, delayMs)
    }

    private fun cancelPendingScrollShow() {
        pendingScrollShowRunnable?.let { main.removeCallbacks(it) }
        pendingScrollShowRunnable = null
    }

    private fun applyScrollDecision(decision: ScrollToBottomDecision) {
        if (decision.cancelPendingShow) {
            cancelPendingScrollShow()
        }
        if (atBottom != decision.isAtBottom) {
            atBottom = decision.isAtBottom
        }
        val delayMs = decision.scheduleShowDelayMs
        if (delayMs != null && delayMs > 0L) {
            cancelPendingScrollShow()
            val r = Runnable {
                pendingScrollShowRunnable = null
                val next = scrollVisibility.onDebounceTimerFired(SystemClock.uptimeMillis())
                applyScrollDecision(next)
            }
            pendingScrollShowRunnable = r
            main.postDelayed(r, delayMs)
        }
    }

    @Volatile private var lastTheme: BridgeTheme = BridgeTheme(scheme = "light", fontScale = BODY_ANCHORED_DEFAULT_SCALE)
    @Volatile private var lastLocale: String = "zh-CN"
    @Volatile private var lastRoute: BridgeRoute? = null

    private val assets = MobileEmbedAssets(
        context = app,
        blobStore = blobStore,
        deviceFileReader = { deviceFileReader },
        initialBootScriptProvider = { buildInitialBootScript() },
    )

    val isReady: Boolean get() = phase == Phase.Ready
    val hasNextBundle: Boolean get() = assets.hasNextEmbedBundle

    fun ensureStarted() {
        if (webView == null) create()
    }

    fun attachActivity(activityContext: Context?) {
        contextWrapper.baseContext = activityContext ?: app
        if (activityContext == null) {
            resetHorizontalGestureLock()
        }
    }

    private fun resetHorizontalGestureLock() {
        horizontalGestureLocked = gestureLockState.reset()
    }

    /**
     * Returns `true` if a left-edge right-swipe starting at root window pixel `(rootX, rootY)`
     * should yield to WebView horizontal scrolling (either because `chrome.gesture_lock` already
     * armed [horizontalGestureLocked] for the active touch, or because `(rootX, rootY)` lands inside
     * a pre-tracked scrolled horizontal table/code-block viewport band with `scrollLeft > 1`).
     */
    fun isHorizontalGestureLockedAt(rootX: Float, rootY: Float): Boolean {
        if (horizontalGestureLocked) return true
        val (ox, oy) = hostOriginInRootPx
        return gestureLockState.isPointInScrolledRegion(rootX - ox, rootY - oy)
    }

    private fun handleIncomingGestureLockFastPath(rawJson: String) {
        val horizontal = WebGestureLockFastPath.extractHorizontalLockOrNull(rawJson) ?: return
        horizontalGestureLocked = gestureLockState.onWebGestureLock(horizontal)
    }

    fun destroy() {
        resetHorizontalGestureLock()
        main.post {
            resetHorizontalGestureLock()
            cancelSendFollowToBottom()
            cancelPendingScrollShow()
            clearPendingOlderDeliveries()
            resetNativeScrollActivityState(notifyJS = false)
            olderDeferral.resetAll()
            deliveryGate.resetEpoch()
            readyTimeoutRunnable?.let { main.removeCallbacks(it) }
            readyTimeoutRunnable = null
            val view = webView ?: return@post
            webView = null
            host = null
            phase = Phase.Loading
            chromeModalOpen = false
            outbox.reset(dropPending = true)
            (view.parent as? ViewGroup)?.removeView(view)
            runCatching { view.stopLoading() }
            runCatching { view.destroy() }
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface", "ClickableViewAccessibility")
    private fun create() {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        val view = ImeFilteredWebView(contextWrapper)
        view.suppressImeInsets = suppressWebViewImeInsets
        view.setBackgroundColor(Color.TRANSPARENT)
        if (hardwareLayerForBackdrop) {
            // Kyant backdrop records the WebView as a single hardware texture (0 flicker, 0 tile errors).
            view.setLayerType(View.LAYER_TYPE_HARDWARE, null)
        }
        view.isHorizontalScrollBarEnabled = false
        // Disable Android 12+ Stretch EdgeEffect on WebView so hitting top/bottom never vertically
        // stretches & shrinks the thread or warps pixels behind floating Liquid Glass TopEdge / Composer.
        view.overScrollMode = View.OVER_SCROLL_NEVER
        // Passive vertical-drag detector (always returns false) so manual user scrolling while the
        // keyboard is open immediately clears `appliedLiftPx` (iOS Invariant 3).
        val touchSlop = ViewConfiguration.get(app).scaledTouchSlop.toFloat()
        var downY = Float.NaN
        var dragNotified = false
        view.onScrollChangedCallback = { _, t, _, oldt ->
            if (t != oldt) {
                olderDeferral.onScrollChanged(SystemClock.uptimeMillis())
                syncNativeScrollActiveToJS(true, touchHeld = olderDeferral.isTouching)
                scheduleNativeScrollIdleCheck(140L)
                if (olderDeferral.hasPending) {
                    pendingOlderSettleRunnable?.let { main.removeCallbacks(it) }
                    pendingOlderSettleRunnable = null
                    schedulePendingOlderRecheck()
                }
            }
        }
        view.setOnTouchListener { v, ev ->
            horizontalGestureLocked = gestureLockState.onTouchEvent(ev.actionMasked)
            WebViewTouchInterceptPolicy.nextDisallowParentIntercept(
                disallowParentInterceptOnTouch = disallowParentInterceptOnTouch,
                actionMasked = ev.actionMasked,
            )?.let { disallow ->
                v.parent?.requestDisallowInterceptTouchEvent(disallow)
            }
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downY = ev.y
                    dragNotified = false
                    olderDeferral.onTouchDown()
                    cancelNativeScrollIdleCheck()
                    syncNativeScrollActiveToJS(true, touchHeld = true)
                    if (olderDeferral.hasPending) {
                        pendingOlderSettleRunnable?.let { main.removeCallbacks(it) }
                        pendingOlderSettleRunnable = null
                    }
                    cancelSendFollowToBottom()
                }
                MotionEvent.ACTION_MOVE -> {
                    if (!dragNotified && !downY.isNaN() && kotlin.math.abs(ev.y - downY) > touchSlop) {
                        dragNotified = true
                        onUserTouchDrag?.invoke()
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    downY = Float.NaN
                    dragNotified = false
                    olderDeferral.onTouchEnd()
                    if (jsNativeScrollActive) {
                        syncNativeScrollActiveToJS(true, touchHeld = false)
                    }
                    scheduleNativeScrollIdleCheck(140L)
                    if (olderDeferral.hasPending) {
                        schedulePendingOlderRecheck()
                        if (!olderDeferral.shouldDefer(SystemClock.uptimeMillis())) {
                            schedulePendingOlderSettleFlush()
                        }
                    }
                }
            }
            false
        }
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            setSupportMultipleWindows(false)
            javaScriptCanOpenWindowsAutomatically = false
            mediaPlaybackRequiresUserGesture = true
            setGeolocationEnabled(false)
            offscreenPreRaster = true
            // External network is strictly blocked in `shouldInterceptRequest` (403) + CSP;
            // keeping `blockNetworkLoads = false` ensures same-origin `/_next/static`, `/fonts`,
            // `/__aa/blob`, and `/__aa/device-file` subresources resolve cleanly on every WebView version.
            blockNetworkLoads = false
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            runCatching {
                WebViewCompat.addDocumentStartJavaScript(
                    view,
                    buildInitialBootScript(),
                    setOf(MobileEmbedAssets.ORIGIN),
                )
            }
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(
                view,
                "AndroidAAWebMsg",
                setOf(MobileEmbedAssets.ORIGIN),
            ) { _, message, _, isMainFrame, _ ->
                if (!isMainFrame) return@addWebMessageListener
                val raw = message.data ?: return@addWebMessageListener
                handleIncomingGestureLockFastPath(raw)
                main.post { receiveRaw(raw) }
            }
        }
        view.addJavascriptInterface(LegacyJsInterface(), "AndroidAA")
        view.webViewClient = BridgeWebViewClient()
        view.webChromeClient = BridgeWebChromeClient()

        webView = view
        generation += 1
        load()
    }

    private var readyTimeoutRunnable: Runnable? = null
    private var renderingPaused: Boolean = false

    fun load() {
        val view = webView ?: return
        resetHorizontalGestureLock()
        cancelSendFollowToBottom()
        clearPendingOlderDeliveries()
        resetNativeScrollActivityState(notifyJS = false)
        olderDeferral.resetAll()
        deliveryGate.resetEpoch()
        readyTimeoutRunnable?.let { main.removeCallbacks(it) }
        readyTimeoutRunnable = null
        renderingPaused = false
        view.onResume()
        phase = Phase.Loading
        chromeModalOpen = false
        applyScrollDecision(scrollVisibility.resetToBottom())
        outbox.reset(dropPending = true)
        view.loadUrl(assets.entryUrl)
        if (view.isAttachedToWindow) {
            armReadyTimeout()
        }
    }

    /** Called by [WebViewHost] once the underlying WebView is attached into a visible window. */
    fun onHostAttached() {
        resetHorizontalGestureLock()
        val view = webView ?: return
        when (phase) {
            Phase.Ready -> Unit
            Phase.Loading -> armReadyTimeout()
            is Phase.Failed -> load()
        }
        renderingPaused = false
        view.onResume()
    }

    /** Called by [WebViewHost] when the active host leaves composition so no gesture lock lingers. */
    fun onHostDetached() {
        resetHorizontalGestureLock()
        if (renderingPaused) {
            renderingPaused = false
            webView?.onResume()
        }
    }

    /**
     * Pauses/resumes per-instance Chromium rendering (`WebView.onPause` / `onResume`, never the
     * process-global `pauseTimers`) while an opaque modal overlay covers this WebView. Prevents
     * active CSS/streaming animations in the background conversation thread from pumping 60/120fps
     * `layerBackdrop` re-records and RenderThread functor stalls into foreground sheet transitions.
     * Never pauses before [isReady] so initial page load cannot time out.
     */
    fun setRenderingPaused(paused: Boolean) {
        runOnMainSyncOrPost {
            val effective = paused && isReady
            if (renderingPaused == effective) return@runOnMainSyncOrPost
            renderingPaused = effective
            val view = webView ?: return@runOnMainSyncOrPost
            if (effective) view.onPause() else view.onResume()
        }
    }

    private fun armReadyTimeout() {
        readyTimeoutRunnable?.let { main.removeCallbacks(it) }
        val expectedGen = generation
        val r = Runnable {
            val view = webView
            if (expectedGen == generation && phase == Phase.Loading && view?.isAttachedToWindow == true) {
                phase = Phase.Failed(l10n("页面加载超时，请重试。"))
            }
        }
        readyTimeoutRunnable = r
        main.postDelayed(r, READY_TIMEOUT_MS)
    }

    // ── Native → Web ──

    fun send(message: NativeToWebMessage) {
        if (message is NativeToWebMessage.AapOlder) {
            val envelope = message.toJsonObject()
            if (BridgeOutboundQueue.envelopeContainsOlderPrepend(envelope)) {
                runOnMainSyncOrPost {
                    val nowMs = SystemClock.uptimeMillis()
                    if (olderDeferral.shouldDefer(nowMs) || olderDeferral.hasPending) {
                        enqueueDeferredOlder(envelope = envelope, preEncodedScript = null, insertAtFront = false)
                    } else if (outbox.enqueue(message)) {
                        scheduleFlush()
                    }
                }
                return
            }
        }
        if (outbox.enqueue(message)) {
            scheduleFlush()
        }
    }

    fun setTheme(
        dark: Boolean,
        topDp: Float,
        bottomDp: Float,
        fontScale: Float,
        reduceMotion: Boolean,
        highContrast: Boolean,
    ) {
        val next = BridgeTheme(
            scheme = if (dark) "dark" else "light",
            insets = BridgeInsets(
                top = Math.round(topDp).toDouble(),
                bottom = Math.round(bottomDp).toDouble(),
            ),
            fontScale = Math.round(fontScale * 100.0) / 100.0,
            reduceMotion = reduceMotion,
            highContrast = highContrast,
        )
        if (next == lastTheme && isReady) return
        lastTheme = next
        send(NativeToWebMessage.ChromeTheme(next))
    }

    fun setLocale(languageTag: String) {
        val normalized = when {
            languageTag.startsWith("zh", ignoreCase = true) -> "zh-CN"
            languageTag.startsWith("pt", ignoreCase = true) -> "pt-BR"
            else -> "en"
        }
        if (normalized == lastLocale && isReady) return
        lastLocale = normalized
        send(NativeToWebMessage.ChromeLocale(normalized))
    }

    fun navigate(route: BridgeRoute) {
        val isSameChat = lastRoute?.kind == "chat" &&
            route.kind == "chat" &&
            lastRoute?.deviceId == route.deviceId &&
            lastRoute?.sessionId == route.sessionId
        if (!isSameChat) {
            cancelSendFollowToBottom()
            runOnMainSyncOrPost {
                clearPendingOlderDeliveries()
                resetNativeScrollActivityState(notifyJS = true)
            }
        }
        lastRoute = route
        activeRoute = route
        barTitle = null
        barSubtitle = null
        barActions = emptyList()
        canGoBack = false
        chromeModalOpen = false
        resetHorizontalGestureLock()
        applyScrollDecision(scrollVisibility.resetToBottom())
        send(NativeToWebMessage.ChromeRoute(route))
    }

    /** Refreshes route metadata (e.g. late-arriving `isShared` / `sharedOwnerName`) without resetting scroll or bar state. */
    fun syncRouteMetadata(route: BridgeRoute) {
        lastRoute = route
        activeRoute = route
        send(NativeToWebMessage.ChromeRoute(route))
    }

    /** Current live physical vertical scroll offset (`px`) of the underlying Chromium WebView. */
    fun currentScrollYPx(): Int = webView?.scrollY ?: 0

    /**
     * Controls whether Chromium's internal `AwDisplayCutoutController` and `<meta name="viewport">`
     * should ignore soft-keyboard (`Type.ime()`) resizing (`true` on Conversation & Terminal views
     * where native Compose chrome reserves IME height in `--aa-inset-bottom`, `false` on HTML form
     * views such as Drive / Device Settings).
     */
    fun setSuppressWebViewImeInsets(suppress: Boolean) {
        val changed = suppressWebViewImeInsets != suppress
        suppressWebViewImeInsets = suppress
        val view = webView as? ImeFilteredWebView
        view?.setSuppressImeInsetsAndRefresh(suppress)
        if (changed && view != null && isReady) {
            view.evaluateJavascript(WebViewImeViewportPolicy.viewportInteractiveWidgetJs(suppress), null)
        }
    }

    /**
     * Executes a synchronous 120Hz [ImeGlideAction] produced by [WebViewImeGlideEngine]:
     * - `scrollToYPx` runs directly on the Android UI thread (`webView.scrollTo`) with 0ms JS IPC lag.
     * - CSS `--aa-inset-bottom` updates run ONLY at animation start (pre-expand) and animation end
     *   (deferred shrink), never per frame.
     * - Pure `__aaSuppressScrollIntentUntil` refreshes are throttled to <= 5Hz so 29/30 VSYNC frames
     *   perform zero `evaluateJavascript` allocations.
     */
    fun applyImeGlideAction(action: ImeGlideAction) {
        val view = webView
        val scrollTarget = action.scrollToYPx
        if (scrollTarget != null && view != null && isReady) {
            view.scrollTo(view.scrollX, scrollTarget.coerceAtLeast(0))
        }

        val cssBottom = action.setCssBottomDp
        val nowMs = SystemClock.uptimeMillis()
        if (cssBottom != null) {
            val roundedPx = Math.round(cssBottom).coerceAtLeast(0)
            lastTheme = lastTheme.copy(insets = lastTheme.insets.copy(bottom = roundedPx.toDouble()))
            outbox.patchPendingChromeThemeBottom(roundedPx.toDouble())
            if (action.pinToBottom) {
                applyScrollDecision(scrollVisibility.onScrollState(reportedAtBottom = true, distancePx = 0.0, nowMs = nowMs))
            }
            if (view != null && isReady) {
                val suppressMs = (action.suppressScrollIntentMs ?: 240L).coerceAtLeast(0L)
                lastSuppressIntentSentMs = nowMs
                val js = ImeCssInsetScriptBuilder.build(
                    roundedBottomPx = roundedPx,
                    suppressScrollIntentMs = suppressMs,
                    pinToBottom = action.pinToBottom,
                )
                view.evaluateJavascript(js, null)
            }
            return
        }

        val suppressMs = action.suppressScrollIntentMs
        if (suppressMs != null && suppressMs > 0L && view != null && isReady && (nowMs - lastSuppressIntentSentMs) >= 220L) {
            lastSuppressIntentSentMs = nowMs
            view.evaluateJavascript(
                "window.__aaSuppressScrollIntentUntil=Math.max(window.__aaSuppressScrollIntentUntil||0,performance.now()+$suppressMs);",
                null,
            )
        }
    }

    /**
     * Atomically updates CSS `--aa-inset-bottom`, `window.__aaSuppressScrollIntentUntil`, and optional
     * bottom-lift/lower `scrollTop` adjustment inside ONE JS turn before paint — preventing 1-frame
     * layout flashes, mid-transition shrink clamps, and `[↓ 到底部]` flicker during IME/Composer changes.
     */
    fun applyConversationBottomInset(plan: BottomInsetScrollPlan) {
        val roundedPx = Math.round(plan.nextBottomDp).coerceAtLeast(0)
        val updated = lastTheme.copy(
            insets = lastTheme.insets.copy(bottom = roundedPx.toDouble()),
        )
        lastTheme = updated
        outbox.patchPendingChromeThemeBottom(roundedPx.toDouble())
        if (plan.pinToBottom) {
            applyScrollDecision(scrollVisibility.onScrollState(reportedAtBottom = true, distancePx = 0.0, nowMs = SystemClock.uptimeMillis()))
        }
        main.post {
            val view = webView ?: return@post
            if (!isReady) return@post
            val suppressMs = plan.suppressScrollIntentMs.coerceAtLeast(0L)
            val deltaRounded = Math.round(plan.scrollDeltaDp)
            val js = buildString {
                append("(function(){var r=document.documentElement;var el=document.scrollingElement||r;")
                if (suppressMs > 0L) {
                    append("window.__aaSuppressScrollIntentUntil=Math.max(window.__aaSuppressScrollIntentUntil||0,performance.now()+")
                    append(suppressMs)
                    append(");")
                }
                append("r.style.setProperty('--aa-inset-bottom','").append(roundedPx).append("px');")
                if (plan.pinToBottom) {
                    append("el.scrollTop=el.scrollHeight;")
                } else if (deltaRounded != 0) {
                    append("el.scrollTop=Math.max(0,el.scrollTop+(").append(deltaRounded).append("));")
                }
                append("})();")
            }
            view.evaluateJavascript(js, null)
        }
    }

    fun triggerAction(actionId: String) = send(NativeToWebMessage.ChromeActionTrigger(actionId))

    /** Syncs `--aa-safe-top` so centered Web modal dialogs never sit under Android's status bar. */
    fun setSafeTop(safeTopDp: Float) {
        val px = Math.round(safeTopDp).coerceAtLeast(0)
        main.post {
            val view = webView ?: return@post
            if (!isReady) return@post
            view.evaluateJavascript(
                "document.documentElement.style.setProperty('--aa-safe-top','${px}px');",
                null,
            )
        }
    }

    /**
     * Synchronizes `--aa-inset-top`, `--aa-panel-tabbar-height`, and `--aa-panel-controls-clearance`
     * with the measured native top-right `[+ ×]` Liquid Glass capsule so `<SidePanel>`'s tab strip
     * aligns pixel-for-pixel with native controls (1:1 `ConversationPanelSheet.swift`).
     */
    fun setPanelHeaderMetrics(topDp: Float, heightDp: Float, clearanceDp: Float) {
        val top = Math.round(topDp).coerceAtLeast(0)
        val height = Math.round(heightDp).coerceAtLeast(44)
        val clearance = Math.round(clearanceDp).coerceAtLeast(4)
        main.post {
            val view = webView ?: return@post
            if (!isReady) return@post
            val js = "document.documentElement.style.setProperty('--aa-inset-top','${top}px');" +
                "document.documentElement.style.setProperty('--aa-panel-tabbar-height','${height}px');" +
                "document.documentElement.style.setProperty('--aa-panel-controls-clearance','${clearance}px');"
            view.evaluateJavascript(js, null)
        }
    }

    /**
     * Stops native `OverScroller` fling inertia BEFORE sending `scroll: bottom` so decelerating
     * momentum never overrides the Web scroll-to-bottom jump (`mobile-v3-lessons-and-android-playbook.md` §2 坑 3).
     */
    fun scrollToBottom() {
        main.post {
            applyScrollDecision(scrollVisibility.onUserTappedScrollToBottom(SystemClock.uptimeMillis()))
            webView?.let { v ->
                runCatching { v.flingScroll(0, 0) }
                runCatching { v.stopNestedScroll() }
            }
            send(NativeToWebMessage.Scroll("bottom"))
        }
    }

    /**
     * Arms send follow-to-bottom upon tapping Send: stops fling inertia, suppresses transient
     * `[↓ 到底部]` flicker during keyboard dismissal + initial bubble arrival, and dispatches the
     * official bridge `scroll: bottom` command so Web locks `stickRef = true` and scrolls smoothly
     * to the bottom (without a 120ms JS polling loop fighting keyboard close or streaming `settle()`).
     */
    fun beginSendFollowToBottom(durationMs: Long = SendFollowBottomController.DEFAULT_FOLLOW_DURATION_MS) {
        runOnMainSyncOrPost {
            val nowMs = SystemClock.uptimeMillis()
            sendFollow.beginSend(nowMs, durationMs)
            sendCollapseForecastActive = true
            applyScrollDecision(scrollVisibility.onUserTappedScrollToBottom(nowMs))
            webView?.let { v ->
                runCatching { v.flingScroll(0, 0) }
                runCatching { v.stopNestedScroll() }
                if (isReady) {
                    v.evaluateJavascript(
                        "window.__aaSuppressScrollIntentUntil=Math.max(window.__aaSuppressScrollIntentUntil||0,performance.now()+450);",
                        null,
                    )
                }
            }
            send(NativeToWebMessage.Scroll("bottom"))
        }
    }

    fun extendSendFollowToBottomIfActive(extendMs: Long = SendFollowBottomController.EXTEND_AFTER_SEND_SUCCESS_MS) {
        runOnMainSyncOrPost {
            val nowMs = SystemClock.uptimeMillis()
            sendFollow.extendAfterSendSuccess(nowMs, extendMs)
            if (sendFollow.isFollowing(nowMs) && !imeTransitionActive && isReady) {
                send(NativeToWebMessage.Scroll("bottom"))
            }
        }
    }

    fun cancelSendFollowToBottom() {
        runOnMainSyncOrPost {
            sendFollow.cancel()
            sendCollapseForecastActive = false
        }
    }

    fun effectiveConversationBottomInsetDp(
        measuredChromeDp: Float,
        restingCollapsedChromeDp: Float,
        imeVisible: Boolean,
    ): Float {
        val nowMs = SystemClock.uptimeMillis()
        val effective = sendFollow.effectiveBottomInsetDp(
            measuredChromeDp = measuredChromeDp,
            restingCollapsedChromeDp = restingCollapsedChromeDp,
            imeVisible = imeVisible,
            nowMs = nowMs,
        )
        val forecastStillActive = sendFollow.isCollapseForecastActive(nowMs)
        if (sendCollapseForecastActive != forecastStillActive) {
            sendCollapseForecastActive = forecastStillActive
        }
        return effective
    }

    // ── Deferred `aap.older` Prepend Delivery (1:1 iOS `WebViewPool.swift`) ──

    private fun enqueueDeferredOlder(
        envelope: JsonObject,
        preEncodedScript: String?,
        insertAtFront: Boolean,
    ) {
        olderDeferral.enqueue(envelope = envelope, encodedScript = preEncodedScript, insertAtFront = insertAtFront)
        preEncodePendingOlderIfNeeded()
        schedulePendingOlderRecheck()
        if (!olderDeferral.shouldDefer(SystemClock.uptimeMillis())) {
            schedulePendingOlderSettleFlush()
        }
    }

    private fun preEncodePendingOlderIfNeeded() {
        val toEncode = olderDeferral.unencodedItemsToStart()
        if (toEncode.isEmpty()) return
        val epoch = deliveryGate.epoch
        val expectedGen = generation
        for (item in toEncode) {
            encodeScope.launch {
                val script = runCatching { BridgeOutboundQueue.javaScriptDispatchCall(item.envelope) }.getOrNull()
                main.post {
                    if (deliveryGate.epoch != epoch || generation != expectedGen) return@post
                    if (olderDeferral.markEncoded(item.id, script) && !olderDeferral.shouldDefer(SystemClock.uptimeMillis())) {
                        schedulePendingOlderSettleFlush()
                    }
                }
            }
        }
    }

    private fun schedulePendingOlderRecheck() {
        if (pendingOlderRecheckRunnable != null || !olderDeferral.hasPending) return
        val r = object : Runnable {
            override fun run() {
                if (!olderDeferral.hasPending) {
                    pendingOlderRecheckRunnable = null
                    return
                }
                if (!olderDeferral.shouldDefer(SystemClock.uptimeMillis())) {
                    pendingOlderRecheckRunnable = null
                    schedulePendingOlderSettleFlush()
                } else {
                    main.postDelayed(this, OlderPrependDeferralTracker.RECHECK_INTERVAL_MS)
                }
            }
        }
        pendingOlderRecheckRunnable = r
        main.postDelayed(r, OlderPrependDeferralTracker.RECHECK_INTERVAL_MS)
    }

    private fun schedulePendingOlderSettleFlush() {
        if (!olderDeferral.hasPending || !isReady || pendingOlderSettleRunnable != null) return
        if (olderDeferral.shouldDefer(SystemClock.uptimeMillis())) return
        val r = Runnable {
            pendingOlderSettleRunnable = null
            flushOnePendingOlderNow()
        }
        pendingOlderSettleRunnable = r
        main.postDelayed(r, OlderPrependDeferralTracker.SETTLE_QUIET_MS)
    }

    private fun flushOnePendingOlderNow() {
        val view = webView ?: return
        if (!deliveryGate.canDispatch(isReady)) return
        val nowMs = SystemClock.uptimeMillis()
        val readyItem = olderDeferral.peekNextReadyScript(nowMs)
        if (readyItem == null) {
            if (olderDeferral.hasPending) {
                preEncodePendingOlderIfNeeded()
                schedulePendingOlderRecheck()
            }
            return
        }
        val script = readyItem.encodedScript ?: return
        olderDeferral.popHeadIfMatches(readyItem.id) ?: return
        if (!olderDeferral.hasPending) {
            pendingOlderRecheckRunnable?.let { main.removeCallbacks(it) }
            pendingOlderRecheckRunnable = null
        }
        val guardedScript = ImeCssInsetScriptBuilder.guardAgainstStaleThemeBottom(
            script = script,
            envelopeThemeBottomDp = BridgeOutboundQueue.envelopeChromeThemeBottomDp(readyItem.envelope),
            currentBottomPx = Math.round(lastTheme.insets.bottom).toInt(),
        )
        val epoch = deliveryGate.beginDispatch()
        deliverEncodedScript(script = guardedScript, view = view, epoch = epoch, expectedGen = generation)
    }

    // ── Strict FIFO Outbound Dispatch (1:1 iOS `WebViewPool.pump/dispatch`) ──

    private fun scheduleFlush() {
        runOnMainSyncOrPost {
            if (!deliveryGate.canDispatch(isReady) || !outbox.hasPending) return@runOnMainSyncOrPost
            if (frameScheduled) return@runOnMainSyncOrPost
            frameScheduled = true
            Choreographer.getInstance().postFrameCallback {
                frameScheduled = false
                flushNow()
            }
        }
    }

    private fun flushNow() {
        val view = webView ?: return
        if (!deliveryGate.canDispatch(isReady)) return
        val envelope = outbox.flushIfReady() ?: return
        dispatchEnvelope(envelope, view)
    }

    private fun dispatchEnvelope(envelope: JsonObject, view: WebView) {
        val epoch = deliveryGate.beginDispatch()
        val expectedGen = generation
        val envelopeThemeBottomDp = BridgeOutboundQueue.envelopeChromeThemeBottomDp(envelope)
        if (BridgeOutboundQueue.isHeavyEnvelope(envelope)) {
            encodeScope.launch {
                val script = BridgeOutboundQueue.javaScriptDispatchCall(envelope)
                main.post {
                    if (deliveryGate.epoch != epoch || generation != expectedGen || webView !== view) return@post
                    // Re-check touch/fling state after off-main JSON encoding: if the user began
                    // touching or flinging while encoding an `aap.older` prepend, defer delivery
                    // until motion rests cleanly (reusing the already-encoded script).
                    if (BridgeOutboundQueue.envelopeContainsOlderPrepend(envelope) &&
                        olderDeferral.shouldDefer(SystemClock.uptimeMillis())
                    ) {
                        enqueueDeferredOlder(envelope = envelope, preEncodedScript = script, insertAtFront = true)
                        if (deliveryGate.completeDispatch(epoch) && outbox.hasPending) {
                            scheduleFlush()
                        }
                        return@post
                    }
                    val guardedScript = ImeCssInsetScriptBuilder.guardAgainstStaleThemeBottom(
                        script = script,
                        envelopeThemeBottomDp = envelopeThemeBottomDp,
                        currentBottomPx = Math.round(lastTheme.insets.bottom).toInt(),
                    )
                    deliverEncodedScript(guardedScript, view, epoch, expectedGen)
                }
            }
        } else {
            val script = BridgeOutboundQueue.javaScriptDispatchCall(envelope)
            val guardedScript = ImeCssInsetScriptBuilder.guardAgainstStaleThemeBottom(
                script = script,
                envelopeThemeBottomDp = envelopeThemeBottomDp,
                currentBottomPx = Math.round(lastTheme.insets.bottom).toInt(),
            )
            deliverEncodedScript(guardedScript, view, epoch, expectedGen)
        }
    }

    private fun deliverEncodedScript(
        script: String,
        view: WebView,
        epoch: Int,
        expectedGen: Int,
    ) {
        view.evaluateJavascript(script) {
            if (generation != expectedGen || webView !== view) return@evaluateJavascript
            if (!deliveryGate.completeDispatch(epoch)) return@evaluateJavascript
            if (olderDeferral.hasPending && !olderDeferral.shouldDefer(SystemClock.uptimeMillis())) {
                schedulePendingOlderSettleFlush()
            }
            if (outbox.hasPending) {
                scheduleFlush()
            }
        }
    }

    // ── Web → Native ──

    private inner class LegacyJsInterface {
        @JavascriptInterface
        fun postMessage(json: String) {
            handleIncomingGestureLockFastPath(json)
            main.post { receiveRaw(json) }
        }

        @JavascriptInterface
        fun setHorizontalScrollRegions(packed: String) {
            gestureLockState.updateScrolledRegions(packed)
        }
    }

    private fun receiveRaw(rawJson: String) {
        val msg = WebToNativeMessage.parseJson(rawJson) ?: return
        when (msg) {
            is WebToNativeMessage.Ready -> {
                Log.i(tag, "bridge ready: protocol=${msg.protocolName} bundle=${msg.version} caps=${msg.capabilities.size}")
                resetHorizontalGestureLock()
                clearPendingOlderDeliveries()
                resetNativeScrollActivityState(notifyJS = false)
                deliveryGate.resetEpoch()
                phase = Phase.Ready
                if (olderDeferral.shouldDefer(SystemClock.uptimeMillis())) {
                    syncNativeScrollActiveToJS(true, touchHeld = olderDeferral.isTouching)
                    scheduleNativeScrollIdleCheck(140L)
                }
                outbox.reset(dropPending = true)
                outbox.enqueue(NativeToWebMessage.Hello())
                outbox.enqueue(NativeToWebMessage.ChromeTheme(lastTheme))
                outbox.enqueue(NativeToWebMessage.ChromeLocale(lastLocale))
                lastRoute?.let { outbox.enqueue(NativeToWebMessage.ChromeRoute(it)) }
                val initial = outbox.markReady()
                val view = webView
                view?.evaluateJavascript(
                    "document.documentElement.style.setProperty('--reading-size','1rem');" +
                        WebViewImeViewportPolicy.viewportInteractiveWidgetJs(suppressWebViewImeInsets),
                    null,
                )
                if (initial != null && view != null) {
                    val epoch = deliveryGate.beginDispatch()
                    deliverEncodedScript(
                        script = BridgeOutboundQueue.javaScriptDispatchCall(initial),
                        view = view,
                        epoch = epoch,
                        expectedGen = generation,
                    )
                }
                onReady()
            }
            is WebToNativeMessage.ScrollState -> {
                val nowMs = SystemClock.uptimeMillis()
                val suppressed = sendFollow.shouldSuppressScrollToBottomButton(nowMs)
                applyScrollDecision(
                    scrollVisibility.onScrollState(
                        reportedAtBottom = suppressed || msg.atBottom,
                        distancePx = if (suppressed) 0.0 else msg.distance,
                        nowMs = nowMs,
                    ),
                )
            }
            is WebToNativeMessage.ChromeModal -> {
                chromeModalOpen = msg.open
                onMessage(msg)
            }
            is WebToNativeMessage.ChromeGestureLock -> {
                // `horizontalGestureLocked` was already updated synchronously via
                // `handleIncomingGestureLockFastPath` before `main.post`; avoid clobbering a newer
                // `ACTION_UP` / `ACTION_CANCEL` reset with a delayed Looper message.
                onMessage(msg)
            }
            is WebToNativeMessage.ChromeActions -> {
                barTitle = msg.title
                barSubtitle = msg.subtitle
                barActions = msg.actions
                msg.canGoBack?.let { canGoBack = it }
                onMessage(msg)
            }
            is WebToNativeMessage.ChromeNavState -> {
                canGoBack = msg.canGoBack
                msg.title?.let { barTitle = it }
                msg.subtitle?.let { barSubtitle = it }
                onMessage(msg)
            }
            else -> onMessage(msg)
        }
    }

    private fun buildInitialBootScript(): String {
        val theme = lastTheme
        val isDark = theme.scheme == "dark"
        return buildString {
            append("(function(){var r=document.documentElement;")
            append("window.aaNative=true;window.aaPlatform='android';")
            append("r.dataset.mobileEmbed='true';r.dataset.aaPlatform='android';")
            append("r.style.colorScheme='").append(if (isDark) "dark" else "light").append("';")
            append("if(").append(isDark).append("){r.classList.add('dark');}else{r.classList.remove('dark');}")
            append("r.style.setProperty('--reading-size','1rem');")
            append("r.style.setProperty('--aa-font-scale','").append(theme.fontScale).append("');")
            append("r.style.setProperty('--aa-inset-top','").append(theme.insets.top.toInt()).append("px');")
            append("r.style.setProperty('--aa-inset-bottom','").append(theme.insets.bottom.toInt()).append("px');")
            append("r.style.setProperty('--aa-inset-left','").append(theme.insets.left.toInt()).append("px');")
            append("r.style.setProperty('--aa-inset-right','").append(theme.insets.right.toInt()).append("px');")
            // Pre-touch scrolled horizontal-region tracker: mirrors viewport pixel rects of any
            // horizontally scrolled container (`scrollLeft > 1`) onto `AndroidAA.setHorizontalScrollRegions`
            // so left-edge drawer arbitration has 0ms latency even when Blink IPC lags on cold start
            // or 120Hz frames. Zero layout/IPC overhead when no container is scrolled right.
            append("if(!window.__aaHScrollTrackerInstalled){window.__aaHScrollTrackerInstalled=true;")
            append("var tr=new Set(),raf=0,last='';")
            append("function isHS(el){if(!el||el.nodeType!==1||el===document.body||el===document.documentElement)return false;")
            append("if(el.scrollWidth<=el.clientWidth+1)return false;")
            append("if(el.dataset&&el.dataset.aaHscroll==='true')return true;")
            append("var ox=getComputedStyle(el).overflowX;return ox==='auto'||ox==='scroll';}")
            append("function push(){raf=0;var dpr=window.devicePixelRatio||1,vh=window.innerHeight||0,vw=window.innerWidth||0,out=[];")
            append("tr.forEach(function(el){if(!el.isConnected||el.scrollLeft<=1||el.scrollWidth<=el.clientWidth+1){tr.delete(el);return;}")
            append("var b=el.getBoundingClientRect();if(b.width<=0||b.height<=0||b.bottom<=0||b.top>=vh||b.right<=0||b.left>=vw)return;")
            append("out.push(Math.round(b.left*dpr)+','+Math.round(b.top*dpr)+','+Math.round(b.right*dpr)+','+Math.round(b.bottom*dpr));});")
            append("var p=out.join(';');if(p!==last){last=p;try{window.AndroidAA&&window.AndroidAA.setHorizontalScrollRegions&&window.AndroidAA.setHorizontalScrollRegions(p);}catch(e){}}}")
            append("function sched(){if(!raf)raf=requestAnimationFrame(push);}")
            append("document.addEventListener('scroll',function(ev){var t=ev.target;")
            append("if(t&&t.nodeType===1&&t!==document.body&&t!==document.documentElement){")
            append("if(t.scrollLeft>1&&isHS(t)){if(!tr.has(t)){tr.add(t);last='';}sched();return;}")
            append("if(tr.has(t)){if(t.scrollLeft<=1)tr.delete(t);sched();return;}}")
            append("if(tr.size>0)sched();},{capture:true,passive:true});")
            append("window.addEventListener('resize',function(){if(tr.size>0)sched();},{passive:true});}")
            append("})();")
        }
    }

    private inner class BridgeWebViewClient : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
            assets.intercept(request.url)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val url = request.url.toString()
            if (url.startsWith(MobileEmbedAssets.ORIGIN)) return false
            onMessage(WebToNativeMessage.NavOpenLink(url))
            return true
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(tag, "WebView render process gone (didCrash=${detail.didCrash()}); auto-recreating")
            runCatching { onRenderProcessCrash?.invoke() }
            (view.parent as? ViewGroup)?.removeView(view)
            runCatching { view.destroy() }
            if (view === webView) {
                webView = null
                phase = Phase.Loading
                chromeModalOpen = false
                resetHorizontalGestureLock()
                clearPendingOlderDeliveries()
                olderDeferral.resetAll()
                deliveryGate.resetEpoch()
                outbox.reset(dropPending = true)
                main.post { create() }
            }
            return true
        }
    }

    private inner class BridgeWebChromeClient : WebChromeClient() {
        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
            if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR ||
                message.messageLevel() == ConsoleMessage.MessageLevel.WARNING
            ) {
                Log.w(
                    tag,
                    "js ${message.messageLevel().name.lowercase()}: ${message.message()} @${message.sourceId()?.takeLast(40)}:${message.lineNumber()}",
                )
            }
            return true
        }

        override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
            result?.confirm()
            if (!message.isNullOrBlank()) onMessage(WebToNativeMessage.UiToast(message, "default"))
            return true
        }

        override fun onJsConfirm(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
            result?.cancel()
            return true
        }

        override fun onJsPrompt(
            view: WebView?,
            url: String?,
            message: String?,
            defaultValue: String?,
            result: JsPromptResult?,
        ): Boolean {
            result?.cancel()
            return true
        }
    }

    companion object {
        private const val READY_TIMEOUT_MS = 15_000L
        /** Default `17 / 16 = 1.0625` rounded to 3 decimals, matching iOS `WebViewPool.bodyAnchoredWebFontScale`. */
        private const val BODY_ANCHORED_DEFAULT_SCALE = 1.063

        /**
         * 1:1 Android counterpart to iOS `NativeWebViewHost.bodyAnchoredWebFontScale`:
         * Anchors Web's `1rem` (`16px` at scale `1.0`) to native `AAFonts.body` (`17sp`) so
         * conversation body text (`--reading-size: 1rem`) matches native Sidebar, Composer, and
         * Settings body text pixel-for-pixel (`17.0sp` at standard 100%).
         */
        fun bodyAnchoredWebFontScale(
            systemFontScale: Float,
            multiplier: Float = 1f,
        ): Float {
            val sys = if (systemFontScale.isFinite() && systemFontScale > 0f) systemFontScale else 1f
            val mult = multiplier.coerceIn(0.75f, 1.6f)
            val scaled = (17.0 / 16.0) * sys * mult
            return (Math.round(scaled * 1000.0) / 1000.0).toFloat()
        }
    }
}
