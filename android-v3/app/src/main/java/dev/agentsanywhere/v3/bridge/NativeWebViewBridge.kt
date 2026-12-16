package dev.agentsanywhere.v3.bridge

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
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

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
 * [WebView] subclass that strips `WindowInsets.Type.ime()` BEFORE dispatching insets into Chromium's
 * internal `AwDisplayCutoutController` listener (and from `getRootWindowInsets()`) whenever native
 * chrome owns IME spacing (`suppressImeInsets = true`). Preserves `statusBars`, `navigationBars`,
 * and `displayCutout`, and never overwrites Chromium's `OnApplyWindowInsetsListener`.
 */
internal class ImeFilteredWebView(context: Context) : WebView(context) {
    @Volatile var suppressImeInsets: Boolean = false

    fun setSuppressImeInsetsAndRefresh(suppress: Boolean) {
        if (suppressImeInsets == suppress) return
        suppressImeInsets = suppress
        if (isAttachedToWindow) {
            requestApplyInsets()
        }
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
    @Volatile var deviceFileReader: (suspend (deviceId: String, path: String) -> ByteArray?)? = null

    private val outbox = BridgeOutboundQueue()
    private val sendFollow = SendFollowBottomController()
    private val contextWrapper = MutableContextWrapper(app)
    private val main = Handler(Looper.getMainLooper())
    private val encodeScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var frameScheduled = false
    private var sendFollowTickRunnable: Runnable? = null
    private val scrollVisibility = ScrollToBottomVisibilityMachine()
    private var pendingScrollShowRunnable: Runnable? = null
    private var lastSuppressIntentSentMs: Long = 0L
    @Volatile private var suppressWebViewImeInsets: Boolean = false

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
    }

    fun destroy() {
        main.post {
            cancelSendFollowToBottom()
            cancelPendingScrollShow()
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
        view.setOnTouchListener { v, ev ->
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

    fun load() {
        val view = webView ?: return
        cancelSendFollowToBottom()
        readyTimeoutRunnable?.let { main.removeCallbacks(it) }
        readyTimeoutRunnable = null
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
        val view = webView ?: return
        when (phase) {
            Phase.Ready -> Unit
            Phase.Loading -> armReadyTimeout()
            is Phase.Failed -> load()
        }
        view.onResume()
    }

    private fun armReadyTimeout() {
        readyTimeoutRunnable?.let { main.removeCallbacks(it) }
        val expectedGen = generation
        val r = Runnable {
            val view = webView
            if (expectedGen == generation && phase == Phase.Loading && view?.isAttachedToWindow == true) {
                phase = Phase.Failed("页面加载超时，请重试。")
            }
        }
        readyTimeoutRunnable = r
        main.postDelayed(r, READY_TIMEOUT_MS)
    }

    // ── Native → Web ──

    fun send(message: NativeToWebMessage) {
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
        val normalized = if (languageTag.startsWith("zh", ignoreCase = true)) "zh-CN" else "en"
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
        }
        lastRoute = route
        activeRoute = route
        barTitle = null
        barSubtitle = null
        barActions = emptyList()
        canGoBack = false
        chromeModalOpen = false
        applyScrollDecision(scrollVisibility.resetToBottom())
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
            if (action.pinToBottom) {
                applyScrollDecision(scrollVisibility.onScrollState(reportedAtBottom = true, distancePx = 0.0, nowMs = nowMs))
            }
            if (view != null && isReady) {
                val suppressMs = (action.suppressScrollIntentMs ?: 240L).coerceAtLeast(0L)
                lastSuppressIntentSentMs = nowMs
                val js = buildString {
                    append("(function(){var r=document.documentElement;var el=document.scrollingElement||r;")
                    if (suppressMs > 0L) {
                        append("window.__aaSuppressScrollIntentUntil=Math.max(window.__aaSuppressScrollIntentUntil||0,performance.now()+")
                        append(suppressMs)
                        append(");")
                    }
                    append("r.style.setProperty('--aa-inset-bottom','").append(roundedPx).append("px');")
                    if (action.pinToBottom) {
                        append("el.scrollTop=el.scrollHeight;")
                    } else if (scrollTarget != null) {
                        append("el.scrollTop=Math.max(0,Math.round(").append(scrollTarget.coerceAtLeast(0))
                            .append("/(window.devicePixelRatio||1)));")
                    }
                    append("})();")
                }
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
     * Arms frame-0 collapsed bottom-inset forecasting + 2.2s smooth follow-to-bottom retargeting
     * upon sending a message (1:1 iOS PR #1121). Cancelled immediately if the user touches the thread,
     * switches routes, or if sending fails.
     */
    fun beginSendFollowToBottom(durationMs: Long = SendFollowBottomController.DEFAULT_FOLLOW_DURATION_MS) {
        main.post {
            val nowMs = SystemClock.uptimeMillis()
            sendFollow.beginSend(nowMs, durationMs)
            sendCollapseForecastActive = true
            atBottom = true
            webView?.let { v ->
                runCatching { v.flingScroll(0, 0) }
                runCatching { v.stopNestedScroll() }
                if (isReady) {
                    v.evaluateJavascript(
                        "(function(){var e=document.scrollingElement||document.documentElement;window.__aaSendFollowLastH=e?e.scrollHeight:0;window.__aaSuppressScrollIntentUntil=Math.max(window.__aaSuppressScrollIntentUntil||0,performance.now()+360);})();",
                        null,
                    )
                }
            }
            send(NativeToWebMessage.Scroll("bottom"))
            scheduleSendFollowTick()
        }
    }

    fun extendSendFollowToBottomIfActive(extendMs: Long = SendFollowBottomController.EXTEND_AFTER_SEND_SUCCESS_MS) {
        main.post {
            val nowMs = SystemClock.uptimeMillis()
            sendFollow.extendAfterSendSuccess(nowMs, extendMs)
            if (sendFollow.isFollowing(nowMs)) {
                scheduleSendFollowTick()
            }
        }
    }

    fun cancelSendFollowToBottom() {
        main.post {
            sendFollow.cancel()
            sendCollapseForecastActive = false
            sendFollowTickRunnable?.let { main.removeCallbacks(it) }
            sendFollowTickRunnable = null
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

    private fun scheduleSendFollowTick() {
        sendFollowTickRunnable?.let { main.removeCallbacks(it) }
        val tick = object : Runnable {
            override fun run() {
                val nowMs = SystemClock.uptimeMillis()
                if (!sendFollow.isFollowing(nowMs)) {
                    sendFollowTickRunnable = null
                    sendCollapseForecastActive = false
                    // Re-arm JS `stickRef = true` once the 2.2s follow window settles.
                    if (isReady) {
                        send(NativeToWebMessage.Scroll("bottom"))
                    }
                    return
                }
                val view = webView
                if (view != null && isReady) {
                    view.evaluateJavascript(
                        "(function(){var e=document.scrollingElement||document.documentElement;if(!e)return;var h=e.scrollHeight;var ch=e.clientHeight||window.innerHeight||800;var gap=h-ch-e.scrollTop;var prev=window.__aaSendFollowLastH||0;if(h>prev+1||gap>2){window.__aaSendFollowLastH=h;if(gap<=ch*3.5){window.scrollTo({top:h,behavior:'smooth'});}else{window.scrollTo(0,h);}}})();",
                        null,
                    )
                }
                main.postDelayed(this, SEND_FOLLOW_TICK_MS)
            }
        }
        sendFollowTickRunnable = tick
        main.postDelayed(tick, SEND_FOLLOW_TICK_MS)
    }

    private fun scheduleFlush() {
        main.post {
            if (frameScheduled) return@post
            frameScheduled = true
            Choreographer.getInstance().postFrameCallback {
                frameScheduled = false
                flushNow()
            }
        }
    }

    private fun flushNow() {
        val view = webView ?: return
        val envelope = outbox.flushIfReady() ?: return
        if (BridgeOutboundQueue.isHeavyEnvelope(envelope)) {
            val expectedGen = generation
            encodeScope.launch {
                val script = BridgeOutboundQueue.javaScriptDispatchCall(envelope)
                main.post {
                    if (generation == expectedGen && webView === view) {
                        view.evaluateJavascript(script, null)
                    }
                }
            }
        } else {
            val script = BridgeOutboundQueue.javaScriptDispatchCall(envelope)
            view.evaluateJavascript(script, null)
        }
    }

    // ── Web → Native ──

    private inner class LegacyJsInterface {
        @JavascriptInterface
        fun postMessage(json: String) {
            main.post { receiveRaw(json) }
        }
    }

    private fun receiveRaw(rawJson: String) {
        val msg = WebToNativeMessage.parseJson(rawJson) ?: return
        when (msg) {
            is WebToNativeMessage.Ready -> {
                Log.i(tag, "bridge ready: protocol=${msg.protocolName} bundle=${msg.version} caps=${msg.capabilities.size}")
                phase = Phase.Ready
                outbox.reset(dropPending = true)
                outbox.enqueue(NativeToWebMessage.ChromeTheme(lastTheme))
                outbox.enqueue(NativeToWebMessage.ChromeLocale(lastLocale))
                lastRoute?.let { outbox.enqueue(NativeToWebMessage.ChromeRoute(it)) }
                val initial = outbox.markReady()
                webView?.evaluateJavascript(
                    "document.documentElement.style.setProperty('--reading-size','1rem');" +
                        WebViewImeViewportPolicy.viewportInteractiveWidgetJs(suppressWebViewImeInsets),
                    null,
                )
                if (initial != null) {
                    webView?.evaluateJavascript(BridgeOutboundQueue.javaScriptDispatchCall(initial), null)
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
            (view.parent as? ViewGroup)?.removeView(view)
            runCatching { view.destroy() }
            if (view === webView) {
                webView = null
                phase = Phase.Loading
                chromeModalOpen = false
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
        private const val SEND_FOLLOW_TICK_MS = 120L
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
