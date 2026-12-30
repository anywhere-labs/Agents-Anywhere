package dev.agentsanywhere.v3.bridge

import android.app.Application
import android.content.Context
import android.util.Log

/**
 * Single-persistent-WebView manager adhering strictly to iOS v3 thermal & memory lessons
 * (`mobile-v3-lessons-and-android-playbook.md` §2 坑 3 & 坑 4):
 *
 * - [main]: the ONE persistent hardware-layer WebView across the entire app (reparented across
 *   compact Drawer ↔ expanded Split layouts with zero recreation, SPA-routing across Chat / Device / Drive).
 * - [sheet]: NEVER pre-warmed and NEVER kept alive in a background pool; instantiated strictly on
 *   demand when opening a Panel Sheet or headless Device Settings WebView subpage, and destroyed
 *   immediately on dismiss (unless an active interactive terminal explicitly keeps it open).
 */
/** Immutable configuration profile separating `MainWV` (live glass backdrop + drawer edge-swipe) from `SheetWV` (pure inner-div scrolling inside `AASheet`). */
internal data class WebViewBridgeProfile(
    val hardwareLayerForBackdrop: Boolean,
    val disallowParentInterceptOnTouch: Boolean,
    val tag: String,
)

internal object WebViewBridgeProfiles {
    val Main = WebViewBridgeProfile(
        hardwareLayerForBackdrop = true,
        disallowParentInterceptOnTouch = false,
        tag = "AAv3MainWV",
    )

    val Sheet = WebViewBridgeProfile(
        // Keep SheetWV on default View.LAYER_TYPE_NONE (no offscreen FBO texture layer): sheet panels
        // scroll inner `div.overflow-y-auto` on Chromium's cc compositor while `WebView.scrollY` stays 0,
        // so avoiding `LAYER_TYPE_HARDWARE` prevents GPU texture-cache stalls on Adreno / OEM drivers
        // and saves an extra full-sheet offscreen buffer while floating `[+ ×]` / `TerminalExtraKeysBar`
        // sample a disjoint static monochrome canvas backdrop.
        hardwareLayerForBackdrop = false,
        // Prevent AASheet's outer nestedScroll / AndroidViewHolder from intercepting slow or slightly
        // diagonal drags inside SheetWV (never enabled on MainWV so SidebarDrawer edge-swipe works).
        disallowParentInterceptOnTouch = true,
        tag = "AAv3SheetWV",
    )
}

class WebViewPool(private val app: Application) {
    val sharedBlobStore: BinaryBlobStore = BinaryBlobStore()

    val main: NativeWebViewBridge = NativeWebViewBridge(
        app = app,
        hardwareLayerForBackdrop = WebViewBridgeProfiles.Main.hardwareLayerForBackdrop,
        disallowParentInterceptOnTouch = WebViewBridgeProfiles.Main.disallowParentInterceptOnTouch,
        tag = WebViewBridgeProfiles.Main.tag,
        blobStore = sharedBlobStore,
    )

    private var _sheet: NativeWebViewBridge? = null
    private var attachedActivity: Context? = null
    @Volatile private var localeTag: String = "zh-CN"
    @Volatile private var deviceFileReader: (suspend (deviceId: String, path: String) -> ByteArray?)? = null
    @Volatile private var renderProcessCrashListener: (() -> Unit)? = null

    val sheetIfCreated: NativeWebViewBridge? get() = _sheet
    val currentActivityOrApp: Context get() = attachedActivity ?: app

    fun setDeviceFileReader(reader: (suspend (deviceId: String, path: String) -> ByteArray?)?) {
        deviceFileReader = reader
        main.deviceFileReader = reader
        _sheet?.deviceFileReader = reader
    }

    fun setOnRenderProcessCrash(listener: (() -> Unit)?) {
        renderProcessCrashListener = listener
        main.onRenderProcessCrash = listener
        _sheet?.onRenderProcessCrash = listener
    }

    fun startMain() {
        main.ensureStarted()
    }

    /**
     * Applies the current app locale to the persistent main WebView and to any live sheet, and
     * remembers it so sheets created later (for example Settings > Model Gateway / Sync Encryption)
     * inherit Portuguese instead of falling back to the WebView's default Chinese catalog.
     */
    fun setLocale(languageTag: String) {
        localeTag = languageTag
        main.setLocale(languageTag)
        _sheet?.setLocale(languageTag)
    }

    /** Creates the auxiliary Sheet WebView strictly on demand when a Sheet opens. */
    fun acquireSheet(): NativeWebViewBridge {
        val existing = _sheet
        if (existing != null) {
            existing.ensureStarted()
            return existing
        }
        val created = NativeWebViewBridge(
            app = app,
            hardwareLayerForBackdrop = WebViewBridgeProfiles.Sheet.hardwareLayerForBackdrop,
            disallowParentInterceptOnTouch = WebViewBridgeProfiles.Sheet.disallowParentInterceptOnTouch,
            tag = WebViewBridgeProfiles.Sheet.tag,
            blobStore = sharedBlobStore,
        )
        created.deviceFileReader = deviceFileReader
        created.onRenderProcessCrash = renderProcessCrashListener
        created.attachActivity(attachedActivity)
        created.setLocale(localeTag)
        created.ensureStarted()
        _sheet = created
        return created
    }

    /** Destroys the auxiliary Sheet WebView immediately on dismiss (zero zombie renderer processes). */
    fun releaseSheet(hasActiveTerminal: Boolean) {
        if (hasActiveTerminal) return
        evictSheetNow()
    }

    fun evictSheetNow() {
        val target = _sheet ?: return
        Log.i(TAG, "Destroying on-demand Sheet WebView immediately on dismiss")
        _sheet = null
        target.destroy()
    }

    fun attachActivity(activityContext: Context?) {
        attachedActivity = activityContext
        main.attachActivity(activityContext)
        _sheet?.attachActivity(activityContext)
    }

    companion object {
        private const val TAG = "AAv3WebPool"
    }
}
