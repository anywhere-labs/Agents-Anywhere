package dev.agentsanywhere.v3.push

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Play-Store-compliant on-demand Foreground Service (`dataSync`) that keeps active conversation
 * tunnels and remote terminals alive across background transitions while work is actively running.
 *
 * Key platform guarantees:
 * 1. Reuses [LiveUpdateManager.NOTIFICATION_ID] & [LiveUpdateManager.CHANNEL_LIVE_UPDATES] so the
 *    user NEVER sees two separate status notifications.
 * 2. Always calls [ServiceCompat.startForeground] synchronously in [onStartCommand] to avoid
 *    `ForegroundServiceDidNotStartInTimeException`.
 * 3. Implements Android 15+ [onTimeout] so reaching the 6h/24h `dataSync` quota cleanly stops
 *    the service and falls back to JPush + 3-stage reconnect instead of crashing with
 *    `RemoteServiceException`.
 * 4. Guards [start] defensively against Android 12+ background start restrictions.
 */
class LiveKeepAliveService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        promoteForeground()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelfCleanly()
            return START_NOT_STICKY
        }
        promoteForeground()
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        Log.w(TAG, "Android dataSync foreground service quota reached (fgsType=$fgsType); stepping down cleanly.")
        onSystemTimeout?.invoke()
        stopSelfCleanly(startId)
    }

    @Deprecated("Fallback for Android 14 signature")
    override fun onTimeout(startId: Int) {
        Log.w(TAG, "Foreground service timeout reached; stepping down cleanly.")
        onSystemTimeout?.invoke()
        stopSelfCleanly(startId)
    }

    override fun onDestroy() {
        markRunning(false)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    private fun promoteForeground() {
        val notification = notificationProvider?.invoke()
            ?: LiveUpdateManager(applicationContext).currentForegroundNotification(hasActiveTerminal = false)
        try {
            val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            } else {
                0
            }
            ServiceCompat.startForeground(this, LiveUpdateManager.NOTIFICATION_ID, notification, fgsType)
            markRunning(true)
        } catch (err: Throwable) {
            Log.w(TAG, "Failed to promote LiveKeepAliveService to foreground: ${err.message}")
            markRunning(false)
            stopSelf()
        }
    }

    private fun stopSelfCleanly(startId: Int? = null) {
        markRunning(false)
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        if (startId != null) {
            stopSelf(startId)
        } else {
            stopSelf()
        }
    }

    companion object {
        private const val TAG = "AALiveKeepAlive"
        private const val ACTION_START = "dev.agentsanywhere.v3.action.KEEP_ALIVE_START"
        private const val ACTION_STOP = "dev.agentsanywhere.v3.action.KEEP_ALIVE_STOP"

        private val running = AtomicBoolean(false)
        private val startRequested = AtomicBoolean(false)

        /** True once start has been accepted or while the foreground service is actively running. */
        val isActive: Boolean get() = running.get() || startRequested.get()
        val isRunning: Boolean get() = running.get()

        @Volatile var notificationProvider: (() -> Notification)? = null
        @Volatile var onRunningChanged: ((Boolean) -> Unit)? = null
        @Volatile var onSystemTimeout: (() -> Unit)? = null

        private fun markRunning(next: Boolean) {
            if (!next) startRequested.set(false)
            if (running.getAndSet(next) != next) {
                onRunningChanged?.invoke(next)
            }
        }

        fun start(context: Context): Boolean {
            if (isActive) return true
            return try {
                val intent = Intent(context, LiveKeepAliveService::class.java).apply {
                    action = ACTION_START
                }
                startRequested.set(true)
                ContextCompat.startForegroundService(context, intent)
                true
            } catch (err: Throwable) {
                // Covers Android 12+ ForegroundServiceStartNotAllowedException & OEM background blocks.
                startRequested.set(false)
                Log.w(TAG, "Unable to start LiveKeepAliveService: ${err.message}")
                false
            }
        }

        fun stop(context: Context) {
            val wasActive = isActive
            startRequested.set(false)
            markRunning(false)
            if (wasActive) {
                runCatching {
                    context.stopService(Intent(context, LiveKeepAliveService::class.java))
                }
            }
        }
    }
}
