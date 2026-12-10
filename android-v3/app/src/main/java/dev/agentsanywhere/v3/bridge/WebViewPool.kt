package dev.agentsanywhere.v3.bridge

import android.app.Application
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * Manages the dual WebView pool tailored for Android memory realities:
 * - [main]: resident WebView with hardware layer enabled for Kyant Liquid Glass backdrop sampling
 *   (SPA-switches between Conversation, Device Detail, and Cloud Drive with zero white flash).
 * - [sheet]: lazy-created auxiliary WebView for Conversation Panel Sheet (files/diff/xterm/slots)
 *   and complex multi-field form Sheets (Agent Settings / Drive Move). Automatically evicted after
 *   [SHEET_IDLE_EVICT_MS] once closed unless an active terminal session keeps it pinned.
 */
class WebViewPool(private val app: Application) {
    val main: NativeWebViewBridge = NativeWebViewBridge(
        app = app,
        hardwareLayerForBackdrop = true,
        tag = "AAv3MainWV",
    )

    private var _sheet: NativeWebViewBridge? = null
    private val handler = Handler(Looper.getMainLooper())
    private var attachedActivity: Context? = null
    private var evictRunnable: Runnable? = null

    val sheetIfCreated: NativeWebViewBridge? get() = _sheet

    fun startMain() {
        main.ensureStarted()
    }

    /** Lazily creates (or cancels pending eviction of) the auxiliary Sheet WebView. */
    fun acquireSheet(): NativeWebViewBridge {
        cancelSheetEviction()
        val existing = _sheet
        if (existing != null) {
            existing.ensureStarted()
            return existing
        }
        val created = NativeWebViewBridge(
            app = app,
            // Sheets use opaque semantic backgrounds (no nested backdrop blur), saving GPU texture memory.
            hardwareLayerForBackdrop = false,
            tag = "AAv3SheetWV",
        )
        created.attachActivity(attachedActivity)
        created.ensureStarted()
        _sheet = created
        return created
    }

    /**
     * Marks the auxiliary Sheet closed. If no active terminal session is running inside it,
     * schedules automatic destruction after [delayMs] to keep mid-range Android memory pressure low.
     */
    fun releaseSheet(hasActiveTerminal: Boolean, delayMs: Long = SHEET_IDLE_EVICT_MS) {
        cancelSheetEviction()
        if (hasActiveTerminal || _sheet == null) return
        val task = Runnable {
            val target = _sheet ?: return@Runnable
            Log.i(TAG, "Evicting idle Sheet WebView after ${delayMs}ms")
            _sheet = null
            target.destroy()
        }
        evictRunnable = task
        handler.postDelayed(task, delayMs)
    }

    fun evictSheetNow() {
        cancelSheetEviction()
        val target = _sheet ?: return
        _sheet = null
        target.destroy()
    }

    fun attachActivity(activityContext: Context?) {
        attachedActivity = activityContext
        main.attachActivity(activityContext)
        _sheet?.attachActivity(activityContext)
    }

    private fun cancelSheetEviction() {
        evictRunnable?.let(handler::removeCallbacks)
        evictRunnable = null
    }

    companion object {
        private const val TAG = "AAv3WebPool"
        const val SHEET_IDLE_EVICT_MS = 45_000L
    }
}
