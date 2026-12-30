package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.i18n.l10n

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.util.Log
import cn.jiguang.api.utils.JCollectionAuth
import cn.jpush.android.api.JPushInterface
import dev.agentsanywhere.v3.BuildConfig
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushPayloadParser
import dev.agentsanywhere.v3.core.push.PushTokenProvider

/**
 * Registers Android notification channels matching `server-v3/aa_control/infra/push/payload.py`
 * and `contracts/aa-v3/notifications-and-live-activity.json`:
 * - `aa_alerts`: high-priority approval requests & errors (audible)
 * - `aa_activity`: default-priority completion updates (audible)
 * - `aa_quiet`: low-intrusion silent channel for non-blocking Agent questions and muted alerts
 */
object NotificationChannels {
    const val CHANNEL_ALERTS = "aa_alerts"
    const val CHANNEL_ACTIVITY = "aa_activity"
    const val CHANNEL_QUIET = "aa_quiet"

    fun resolveChannelId(eventType: NotificationEventType, playSound: Boolean): String {
        if (!playSound) return CHANNEL_QUIET
        return when (eventType) {
            NotificationEventType.APPROVAL,
            NotificationEventType.ERROR -> CHANNEL_ALERTS
            NotificationEventType.QUESTION,
            NotificationEventType.ACTIVITY,
            NotificationEventType.STARTED,
            NotificationEventType.PROGRESS,
            NotificationEventType.INTERRUPTED -> CHANNEL_ACTIVITY
        }
    }

    fun ensureCreated(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val alerts = NotificationChannel(
            CHANNEL_ALERTS,
            l10n("审批与异常提醒"),
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = l10n("Agent 等待确认审批或任务出错时的高优先级提醒")
        }
        val activity = NotificationChannel(
            CHANNEL_ACTIVITY,
            l10n("任务动态"),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = l10n("Agent 任务完成与一般活动通知")
        }
        val quiet = NotificationChannel(
            CHANNEL_QUIET,
            l10n("静默提醒与提问"),
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = l10n("Agent 非阻塞提问或关闭提示音时的静默横幅提醒")
            setSound(null, null)
            enableVibration(false)
        }
        manager.createNotificationChannel(alerts)
        manager.createNotificationChannel(activity)
        manager.createNotificationChannel(quiet)
    }
}

/**
 * Pluggable, privacy-consent-gated JPush adapter.
 *
 * Compliance invariant: JPush SDK is NEVER initialized inside `Application.onCreate()`.
 * [activateAfterConsent] is only invoked by [dev.agentsanywhere.v3.core.push.PushCoordinator]
 * after the user accepts privacy terms, signs in, and `GET /push/config` reports `android_route == "jpush"`.
 * When `BuildConfig.JPUSH_APP_KEY` is blank, degrades cleanly to NoOp.
 */
class AndroidJPushTokenProvider(private val appContext: Context) : PushTokenProvider {
    @Volatile private var initialized = false

    override val isConfigured: Boolean
        get() = BuildConfig.JPUSH_APP_KEY.isNotBlank()

    @Synchronized
    override fun activateAfterConsent(): String? {
        if (!isConfigured) return null
        return try {
            if (!initialized) {
                // Disable optional background wakeups/dynamic loading and grant collection auth ONLY after consent.
                runCatching { JCollectionAuth.enableAutoWakeup(appContext, false) }
                runCatching { JCollectionAuth.enableDynamicLoad(appContext, false) }
                runCatching { JCollectionAuth.setAuth(appContext, true) }
                JPushInterface.init(appContext)
                initialized = true
                Log.i(TAG, "JPush initialized after privacy consent")
            }
            currentRegistrationId()
        } catch (err: Throwable) {
            Log.w(TAG, "Failed to initialize JPush SDK: ${err.message}")
            null
        }
    }

    override fun currentRegistrationId(): String? {
        val fromReceiver = PushRuntimeBridge.lastRegistrationId?.trim()?.takeIf { it.isNotEmpty() }
        if (!initialized) return fromReceiver
        return runCatching {
            JPushInterface.getRegistrationID(appContext)?.trim()?.takeIf { it.isNotEmpty() }
        }.getOrNull() ?: fromReceiver
    }

    companion object {
        private const val TAG = "AAv3Push"

        /**
         * Extracts deep-link target from a notification launch [Intent] (supports direct `aa_*` extras,
         * local multi-task Live Update intents, and JPush `cn.jpush.android.EXTRA` / `JMessageExtra` JSON strings).
         */
        fun parseIntent(intent: Intent?): PushNotificationDestination? {
            val bundle = intent?.extras ?: return null
            val map = buildMap<String, Any?> {
                for (key in bundle.keySet()) {
                    @Suppress("DEPRECATION")
                    put(key, bundle.get(key))
                }
            }
            PushPayloadParser.parse(map)?.let { return it }

            // Fallback: JPush vendor / notification click intents often embed extras JSON under EXTRA_EXTRA or JMessageExtra.
            for (jsonKey in listOf(JPushInterface.EXTRA_EXTRA, "cn.jpush.android.EXTRA", "JMessageExtra")) {
                val raw = bundle.getString(jsonKey) ?: continue
                PushPayloadParser.parseJsonExtras(raw)?.let { return it }
                val decoded = PushPayloadParser.decodeExtrasJsonToMap(raw) ?: continue
                @Suppress("UNCHECKED_CAST")
                val nestedExtras = decoded["n_extras"] as? Map<String, Any?>
                if (nestedExtras != null) {
                    PushPayloadParser.parse(nestedExtras)?.let { return it }
                }
            }
            return null
        }
    }
}
