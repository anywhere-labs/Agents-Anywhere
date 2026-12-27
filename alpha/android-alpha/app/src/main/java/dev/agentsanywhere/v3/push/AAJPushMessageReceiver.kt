package dev.agentsanywhere.v3.push

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import cn.jpush.android.api.CustomMessage
import cn.jpush.android.api.JPushInterface
import cn.jpush.android.api.NotificationMessage
import cn.jpush.android.service.JCommonService
import cn.jpush.android.service.JPushMessageReceiver
import dev.agentsanywhere.v3.MainActivity
import dev.agentsanywhere.v3.R
import dev.agentsanywhere.v3.core.push.E2eeNotificationRedaction
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationIconSpec
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushPayloadParser

/** Required companion service for JPush Android SDK (`:pushcore` process). */
class AAJPushService : JCommonService()

/**
 * Real JPush message receiver registered in `AndroidManifest.xml`:
 * - [onRegister]: forwards JPush `registrationId` to [PushRuntimeBridge] -> `PushCoordinator`.
 * - [isNeedShowNotification] / [onNotifyMessageArrived] / [onMessage]: enforces cross-channel
 *   `event_id` deduplication, foreground target suppression, `onlyWhenBackground`, category toggles,
 *   collaborator/shared-activity isolation, and silent non-blocking questions (`aa_silent` / `!notifySound`).
 * - [getNotification]: renders custom channel/silence + Agent/device-color large icon + exact deep link.
 * - [onNotifyMessageOpened]: routes via [PushRuntimeBridge.pendingDestinations] so cold-launch taps
 *   never get dropped before workspace auth finishes restoring.
 */
class AAJPushMessageReceiver : JPushMessageReceiver() {
    override fun onRegister(context: Context, registrationId: String) {
        super.onRegister(context, registrationId)
        Log.i(TAG, "JPush onRegister received (len=${registrationId.length})")
        PushRuntimeBridge.onRegistrationIdReceived(registrationId)
    }

    override fun isNeedShowNotification(
        context: Context,
        notificationMessage: NotificationMessage?,
        processName: String?,
    ): Boolean {
        val msg = notificationMessage ?: return super.isNeedShowNotification(context, notificationMessage, processName)
        val dest = parseDestination(msg) ?: return super.isNeedShowNotification(context, notificationMessage, processName)
        val decision = evaluateAndCache(context, msg.msgId, dest)
        if (!decision.allowShow) {
            Log.d(TAG, "Suppressing JPush notification msgId=${msg.msgId} reason=${decision.suppressReason}")
            return false
        }
        return true
    }

    override fun getNotification(context: Context, notificationMessage: NotificationMessage?): Notification? {
        val msg = notificationMessage ?: return null
        val dest = parseDestination(msg) ?: return null
        val eventType = dest.canonicalEventType ?: return null
        val cached = decisionForMsg(msg.msgId)
        val playSound = cached?.playSound ?: (!dest.silent && PushRuntimeBridge.snapshotFor(context).preferences.notifySound && eventType != NotificationEventType.QUESTION)

        NotificationChannels.ensureCreated(context)
        val channelId = NotificationChannels.resolveChannelId(eventType, playSound)
        val notifId = if (msg.notificationId != 0) {
            msg.notificationId
        } else {
            LiveUpdateNotificationPlanner.eventNotificationId(dest.deviceId, dest.sessionId.orEmpty(), dest.interactionId ?: dest.eventId)
        }

        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("aa_device_id", dest.deviceId)
            if (!dest.encryptedDevice && !dest.sessionId.isNullOrBlank()) {
                putExtra("aa_session_id", dest.sessionId)
            }
            putExtra("aa_encrypted", dest.encryptedDevice)
            putExtra("aa_event_type", eventType.wire)
            dest.eventId?.let { putExtra("aa_event_id", it) }
            putExtra("aa_silent", !playSound)
        }
        val pending = PendingIntent.getActivity(
            context,
            notifId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val title = if (dest.encryptedDevice) {
            E2eeNotificationRedaction.PUSH_TITLE
        } else {
            msg.notificationTitle?.trim()?.takeIf { it.isNotEmpty() } ?: E2eeNotificationRedaction.PUSH_TITLE
        }
        val content = if (dest.encryptedDevice) {
            E2eeNotificationRedaction.genericAlertFor(eventType)
        } else {
            msg.notificationContent?.trim()?.takeIf { it.isNotEmpty() } ?: title
        }

        val largeIcon = NotificationIconBitmapRenderer.render(
            NotificationIconSpec(
                agent = if (dest.encryptedDevice) null else dest.agentId,
                agentName = if (dest.encryptedDevice) null else dest.agentName,
                deviceId = dest.deviceId,
                deviceColor = dest.deviceColor,
            ),
            context = context,
        )

        val priority = when {
            !playSound -> NotificationCompat.PRIORITY_LOW
            eventType == NotificationEventType.APPROVAL || eventType == NotificationEventType.ERROR -> NotificationCompat.PRIORITY_HIGH
            else -> NotificationCompat.PRIORITY_DEFAULT
        }
        val category = if (eventType == NotificationEventType.APPROVAL || eventType == NotificationEventType.QUESTION) {
            NotificationCompat.CATEGORY_MESSAGE
        } else {
            NotificationCompat.CATEGORY_STATUS
        }

        return NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_stat_agents_anywhere)
            .setLargeIcon(largeIcon)
            .setContentTitle(title)
            .setContentText(content)
            .setStyle(NotificationCompat.BigTextStyle().bigText(content))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setSilent(!playSound)
            .setCategory(category)
            .setPriority(priority)
            .build()
    }

    override fun onNotifyMessageArrived(context: Context, message: NotificationMessage?) {
        super.onNotifyMessageArrived(context, message)
        val msg = message ?: return
        val dest = parseDestination(msg) ?: return
        val decision = decisionForMsg(msg.msgId) ?: evaluateAndCache(context, msg.msgId, dest)
        if (!decision.allowShow && msg.notificationId != 0) {
            // Belt-and-suspenders cancellation if the OEM/JPush path bypassed `isNeedShowNotification`.
            runCatching { JPushInterface.clearNotificationById(context, msg.notificationId) }
            runCatching {
                val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                mgr?.cancel(msg.notificationId)
            }
        }
    }

    override fun onMessage(context: Context, customMessage: CustomMessage?) {
        super.onMessage(context, customMessage)
        val msg = customMessage ?: return
        val dest = PushPayloadParser.parseJsonExtras(msg.extra)
            ?: PushPayloadParser.parseJsonExtras(msg.message)
            ?: return
        val decision = JPushIncomingPolicy.evaluate(
            dest = dest,
            snapshot = PushRuntimeBridge.snapshotFor(context),
            dedup = PushRuntimeBridge.dedup,
        )
        if (!decision.allowShow) {
            Log.d(TAG, "Suppressing JPush custom message msgId=${msg.messageId} reason=${decision.suppressReason}")
            return
        }
        val eventType = dest.canonicalEventType ?: return
        val kind = LocalSessionNotificationKind.fromEventType(eventType) ?: return
        val liveManager = LiveUpdateManager(context.applicationContext)
        liveManager.notifySessionEvent(
            deviceId = dest.deviceId,
            deviceName = "",
            deviceColor = dest.deviceColor,
            sessionId = dest.sessionId.orEmpty(),
            agentId = dest.agentId,
            agentName = dest.agentName,
            encrypted = dest.encryptedDevice,
            kind = kind,
            rawTitle = msg.title?.takeIf { it.isNotBlank() },
            rawBody = msg.message?.takeIf { it.isNotBlank() && !it.trimStart().startsWith("{") },
            interactionId = dest.interactionId ?: dest.eventId,
            playSound = decision.playSound,
        )
    }

    override fun onNotifyMessageOpened(context: Context, message: NotificationMessage?) {
        val dest = message?.let(::parseDestination)
        if (dest != null) {
            PushRuntimeBridge.onNotificationOpened(context, dest)
            return
        }
        super.onNotifyMessageOpened(context, message)
    }

    private fun parseDestination(msg: NotificationMessage): PushNotificationDestination? =
        PushPayloadParser.parseJsonExtras(msg.notificationExtras)

    private fun evaluateAndCache(
        context: Context,
        msgId: String?,
        dest: PushNotificationDestination,
    ): JPushIncomingDecision {
        val decision = JPushIncomingPolicy.evaluate(
            dest = dest,
            snapshot = PushRuntimeBridge.snapshotFor(context),
            dedup = PushRuntimeBridge.dedup,
        )
        val key = msgId?.trim()?.takeIf { it.isNotEmpty() }
        if (key != null) {
            synchronized(decisionCacheLock) {
                recentDecisions.remove(key)
                recentDecisions[key] = decision
                while (recentDecisions.size > MAX_CACHED_DECISIONS) {
                    val oldest = recentDecisions.entries.firstOrNull()?.key ?: break
                    recentDecisions.remove(oldest)
                }
            }
        }
        return decision
    }

    private fun decisionForMsg(msgId: String?): JPushIncomingDecision? {
        val key = msgId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return synchronized(decisionCacheLock) { recentDecisions[key] }
    }

    companion object {
        private const val TAG = "AAJPushReceiver"
        private const val MAX_CACHED_DECISIONS = 128
        private val decisionCacheLock = Any()
        private val recentDecisions = LinkedHashMap<String, JPushIncomingDecision>(32, 0.75f, false)
    }
}
