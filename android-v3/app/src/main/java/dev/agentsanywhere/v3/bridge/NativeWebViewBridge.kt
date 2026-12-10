package dev.agentsanywhere.v3.bridge

import android.annotation.SuppressLint
import android.app.Application
import android.content.Context
import android.content.MutableContextWrapper
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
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
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.bridge.BridgeInsets
import dev.agentsanywhere.v3.core.bridge.BridgeOutboundQueue
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTheme
import dev.agentsanywhere.v3.core.bridge.NativeBarAction
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage

/**
 * Android System WebView bridge speaking `aa.native/3` (byte-exact with iOS `NativeWebBridge.swift`).
 *
 * Key Android design choices:
 * - Web → Native prefers `WebViewCompat.addWebMessageListener("AndroidAAWebMsg", setOf(ORIGIN))` when
 *   supported, and also exposes `@JavascriptInterface window.AndroidAA.postMessage(json)` for older
 *   WebViews while keeping navigation + network strictly locked to the local static origin.
 * - Native → Web coalesces messages via [BridgeOutboundQueue] + [Choreographer] (~16ms per frame)
 *   into `window.aa && window.aa.receive(<json>);`.
 * - Eliminates web-wrapper tells: transparent background, hardware layer (optional for backdrop
 *   recording), `offscreenPreRaster`, suppressed JS alert/confirm/prompt dialogs, and automatic
 *   recreation + state replay on `onRenderProcessGone`.
 */
class NativeWebViewBridge(
    private val app: Application,
    private val hardwareLayerForBackdrop: Boolean = true,
    private val tag: String = "AAv3Bridge",
) {
    sealed interface Phase {
        data object Loading : Phase
        data object Ready : Phase
        data class Failed(val message: String) : Phase
    }

    var phase by mutableStateOf<Phase>(Phase.Loading); private set
    var atBottom by mutableStateOf(true); private set
    var canGoBack by mutableStateOf(false); private set
    var barTitle by mutableStateOf<String?>(null); private set
    var barSubtitle by mutableStateOf<String?>(null); private set
    var barActions by mutableStateOf<List<NativeBarAction>>(emptyList()); private set
    var webView by mutableStateOf<WebView?>(null); private set
    var generation by mutableIntStateOf(0); private set
    var host by mutableStateOf<Any?>(null)

    var onMessage: (WebToNativeMessage) -> Unit = {}
    var onReady: () -> Unit = {}

    private val outbox = BridgeOutboundQueue()
    private val contextWrapper = MutableContextWrapper(app)
    private val main = Handler(Looper.getMainLooper())
    private var frameScheduled = false

    @Volatile private var lastTheme: BridgeTheme = BridgeTheme(scheme = "light")
    @Volatile private var lastLocale: String = "zh-CN"
    @Volatile private var lastRoute: BridgeRoute? = null

    private val assets = MobileEmbedAssets(app) { buildInitialBootScript() }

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
            val view = webView ?: return@post
            webView = null
            host = null
            phase = Phase.Loading
            outbox.reset(dropPending = true)
            (view.parent as? ViewGroup)?.removeView(view)
            runCatching { view.stopLoading() }
            runCatching { view.destroy() }
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun create() {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        val view = WebView(contextWrapper)
        view.setBackgroundColor(Color.TRANSPARENT)
        if (hardwareLayerForBackdrop) {
            // Kyant backdrop records the WebView as a single hardware texture (0 flicker, 0 tile errors).
            view.setLayerType(View.LAYER_TYPE_HARDWARE, null)
        }
        view.isHorizontalScrollBarEnabled = false
        view.overScrollMode = View.OVER_SCROLL_IF_CONTENT_SCROLLS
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
            // Page never accesses external network; all data arrives through aa.native/3.
            blockNetworkLoads = true
        }

        // Preferred origin-bound channel (AndroidX WebKit, aligned with mobile-bridge-v3.md §2) + @JavascriptInterface fallback.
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

    fun load() {
        val view = webView ?: return
        phase = Phase.Loading
        outbox.reset(dropPending = true)
        view.loadUrl(assets.entryUrl)
        val expectedGen = generation
        main.postDelayed({
            if (expectedGen == generation && phase == Phase.Loading) {
                phase = Phase.Failed("页面加载超时，请重试。")
            }
        }, READY_TIMEOUT_MS)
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
        lastRoute = route
        barActions = emptyList()
        canGoBack = false
        send(NativeToWebMessage.ChromeRoute(route))
    }

    fun triggerAction(actionId: String) = send(NativeToWebMessage.ChromeActionTrigger(actionId))

    fun scrollToBottom() = send(NativeToWebMessage.Scroll("bottom"))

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
        val script = BridgeOutboundQueue.javaScriptDispatchCall(envelope)
        view.evaluateJavascript(script, null)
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
                phase = Phase.Ready
                outbox.reset(dropPending = true)
                outbox.enqueue(NativeToWebMessage.ChromeTheme(lastTheme))
                outbox.enqueue(NativeToWebMessage.ChromeLocale(lastLocale))
                lastRoute?.let { outbox.enqueue(NativeToWebMessage.ChromeRoute(it)) }
                val initial = outbox.markReady()
                if (initial != null) {
                    webView?.evaluateJavascript(BridgeOutboundQueue.javaScriptDispatchCall(initial), null)
                }
                onReady()
            }
            is WebToNativeMessage.ScrollState -> {
                atBottom = msg.atBottom || msg.distance < 24.0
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
            append("r.style.setProperty('--aa-inset-top','").append(theme.insets.top.toInt()).append("px');")
            append("r.style.setProperty('--aa-inset-bottom','").append(theme.insets.bottom.toInt()).append("px');")
            append("r.style.setProperty('--aa-inset-left','").append(theme.insets.left.toInt()).append("px');")
            append("r.style.setProperty('--aa-inset-right','").append(theme.insets.right.toInt()).append("px');")
            append("})();")
        }
    }

    private inner class BridgeWebViewClient : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            assets.intercept(request.url)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            // Never allow WebView to navigate away from local static origin; open externally via Chrome Custom Tabs.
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

        // Suppress native ugly JS alert/confirm/prompt dialogs; web-v3 uses aa.native/3 ui.* overlays.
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
        private const val READY_TIMEOUT_MS = 10_000L
    }
}
