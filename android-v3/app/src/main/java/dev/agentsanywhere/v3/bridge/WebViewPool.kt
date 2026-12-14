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
class WebViewPool(private val app: Application) {
    val sharedBlobStore: BinaryBlobStore = BinaryBlobStore()

    val main: NativeWebViewBridge = NativeWebViewBridge(
        app = app,
        hardwareLayerForBackdrop = true,
        tag = "AAv3MainWV",
        blobStore = sharedBlobStore,
    )

    private var _sheet: NativeWebViewBridge? = null
    private var attachedActivity: Context? = null
    @Volatile private var deviceFileReader: (suspend (deviceId: String, path: String) -> ByteArray?)? = null

    val sheetIfCreated: NativeWebViewBridge? get() = _sheet
    val currentActivityOrApp: Context get() = attachedActivity ?: app

    fun setDeviceFileReader(reader: (suspend (deviceId: String, path: String) -> ByteArray?)?) {
        deviceFileReader = reader
        main.deviceFileReader = reader
        _sheet?.deviceFileReader = reader
    }

    fun startMain() {
        main.ensureStarted()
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
            // Hardware layer lets Kyant Liquid Glass ([+ ×] pill & TerminalExtraKeysBar) refract cleanly over the panel WebView.
            hardwareLayerForBackdrop = true,
            tag = "AAv3SheetWV",
            blobStore = sharedBlobStore,
        )
        created.deviceFileReader = deviceFileReader
        created.attachActivity(attachedActivity)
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
