package dev.agentsanywhere.v3.push

import android.content.Context
import androidx.core.app.NotificationManagerCompat
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.LiveActivitySyncResult
import dev.agentsanywhere.v3.core.services.LiveActivitySyncState
import dev.agentsanywhere.v3.core.services.LocalNotificationEvent
import dev.agentsanywhere.v3.core.services.NotificationDeliveryResult
import dev.agentsanywhere.v3.core.services.NotificationPermissionState
import dev.agentsanywhere.v3.core.services.NotificationService
import dev.agentsanywhere.v3.core.services.NotificationSuppressionReason
import dev.agentsanywhere.v3.core.services.PushTokenProviderKind
import dev.agentsanywhere.v3.core.services.PushTokenPublishing
import dev.agentsanywhere.v3.core.services.PushTokenUpdate
import dev.agentsanywhere.v3.core.services.PushTokenWatcherHub
import java.util.concurrent.ConcurrentHashMap

/**
 * Android production Layer 2 [NotificationService] driver encapsulating:
 * - [NotificationManagerCompat] OS notification permission & cancellation;
 * - [LiveUpdateManager] local session banners & multi-task Live Updates;
 * - Shared cross-channel [NotificationEventDedup] (`PushRuntimeBridge.dedup`);
 * - Scoped JPush registration ID observation via [PushTokenWatcherHub].
 *
 * Cold-process `AAJPushMessageReceiver` & `NotificationPrefsStore` continue to share
 * [PushRuntimeBridge.dedup] without requiring `AppState` or `Scope.root`.
 */
class AndroidNotificationService(
    private val context: Context,
    private val liveUpdates: LiveUpdateManager,
    private val dedup: NotificationEventDedup = PushRuntimeBridge.dedup,
) : NotificationService, PushTokenPublishing {
    private val tokenHub = PushTokenWatcherHub()
    private val postedNotificationIdsByEventId = ConcurrentHashMap<String, Int>()
    private val managerCompat: NotificationManagerCompat by lazy {
        NotificationManagerCompat.from(context.applicationContext)
    }

    init {
        PushRuntimeBridge.lastRegistrationId?.let { regId ->
            tokenHub.publish(PushTokenUpdate(PushTokenProviderKind.JPUSH, regId))
        }
    }

    override fun publishPushToken(update: PushTokenUpdate) {
        tokenHub.publish(update)
    }

    fun close() {
        tokenHub.close()
    }

    override suspend fun permissionState(): NotificationPermissionState = currentPermissionStateSync()

    /** Synchronous helper for Compose UI resume checks without blocking main thread. */
    fun currentPermissionStateSync(): NotificationPermissionState {
        val runtimeGranted = liveUpdates.hasNotificationPermission()
        val osEnabled = runCatching { managerCompat.areNotificationsEnabled() }.getOrDefault(runtimeGranted)
        return if (runtimeGranted && osEnabled) {
            NotificationPermissionState.AUTHORIZED
        } else {
            NotificationPermissionState.DENIED
        }
    }

    override suspend fun requestPermission(): NotificationPermissionState {
        // Android runtime POST_NOTIFICATIONS requires an Activity permission launcher;
        // honestly report current OS state without faking AUTHORIZED.
        return permissionState()
    }

    override suspend fun deliverLocal(event: LocalNotificationEvent): NotificationDeliveryResult {
        val perm = permissionState()
        if (!perm.canDeliverAlerts) {
            return NotificationDeliveryResult.Denied
        }

        val eventType = NotificationEventType.fromWire(event.eventType) ?: NotificationEventType.ACTIVITY
        val kind = LocalSessionNotificationKind.fromEventType(eventType)
            ?: return NotificationDeliveryResult.Unsupported

        if (!event.skipDedup) {
            val fallbackKey = event.dedupFallbackKey
                ?: NotificationEventId.legacyFallbackKey(event.deviceId, event.sessionId, eventType)
            val secondaryTurnKey = event.secondaryTurnKey ?: if (
                eventType == NotificationEventType.ACTIVITY || eventType == NotificationEventType.ERROR
            ) {
                fallbackKey
            } else {
                null
            }
            val claimed = dedup.claim(
                eventId = event.eventId,
                fallbackKey = fallbackKey,
                secondaryTurnKey = secondaryTurnKey,
            )
            if (!claimed) {
                return NotificationDeliveryResult.Suppressed(NotificationSuppressionReason.DUPLICATE_EVENT)
            }
        }

        val sessionId = event.sessionId.orEmpty()
        return try {
            liveUpdates.notifySessionEvent(
                deviceId = event.deviceId,
                deviceName = event.deviceName,
                deviceColor = event.deviceColor,
                sessionId = sessionId,
                agentId = event.agentId,
                agentName = event.agentName,
                encrypted = event.encryptedDevice,
                kind = kind,
                rawTitle = event.title,
                rawBody = event.body.takeIf { it.isNotBlank() },
                interactionId = event.interactionId,
                interactionTitle = event.interactionTitle,
                playSound = event.playSound,
            )
            val resolvedId = event.eventId?.trim()?.takeIf { it.isNotEmpty() }
                ?: "${event.deviceId}::$sessionId"
            val notifId = LiveUpdateNotificationPlanner.eventNotificationId(
                event.deviceId,
                sessionId,
                event.interactionId,
            )
            postedNotificationIdsByEventId[resolvedId] = notifId
            NotificationDeliveryResult.Delivered(resolvedId)
        } catch (err: Throwable) {
            NotificationDeliveryResult.Failed(err.message ?: "Failed to deliver Android local notification")
        }
    }

    override suspend fun dismiss(eventIds: List<String>) {
        for (rawId in eventIds) {
            val id = rawId.trim()
            if (id.isEmpty()) continue
            val mapped = postedNotificationIdsByEventId.remove(id)
            if (mapped != null) {
                runCatching { managerCompat.cancel(mapped) }
                continue
            }
            val sep = id.indexOf("::")
            if (sep > 0 && sep + 2 < id.length) {
                val deviceId = id.substring(0, sep)
                val sessionId = id.substring(sep + 2)
                liveUpdates.cancelSessionEvent(deviceId, sessionId)
            }
        }
    }

    override suspend fun dismissAll(clearBadge: Boolean) {
        postedNotificationIdsByEventId.clear()
        runCatching { managerCompat.cancelAll() }
        liveUpdates.dismiss()
    }

    override suspend fun syncLiveActivity(state: LiveActivitySyncState): LiveActivitySyncResult {
        if (!state.enabled) {
            return dismissLiveActivity(
                keepForegroundNotification = state.keepForegroundNotification,
                hasActiveTerminal = state.hasActiveTerminal,
            )
        }
        val multi = state.multiState ?: return LiveActivitySyncResult.Unsupported
        if (multi.isEmpty) {
            return dismissLiveActivity(
                keepForegroundNotification = state.keepForegroundNotification,
                hasActiveTerminal = state.hasActiveTerminal,
            )
        }
        val canNotify = liveUpdates.hasNotificationPermission() || LiveKeepAliveService.isActive
        if (!canNotify) {
            return LiveActivitySyncResult.Denied
        }
        return try {
            liveUpdates.updateMulti(
                state = multi,
                keepForegroundNotification = state.keepForegroundNotification,
                hasActiveTerminal = state.hasActiveTerminal,
            )
            LiveActivitySyncResult.Updated
        } catch (err: Throwable) {
            LiveActivitySyncResult.Failed(err.message ?: "Failed to update Android Live Updates")
        }
    }

    override suspend fun dismissLiveActivity(
        keepForegroundNotification: Boolean,
        hasActiveTerminal: Boolean,
    ): LiveActivitySyncResult {
        return try {
            liveUpdates.dismiss(
                keepForegroundNotification = keepForegroundNotification,
                hasActiveTerminal = hasActiveTerminal,
            )
            LiveActivitySyncResult.Updated
        } catch (err: Throwable) {
            LiveActivitySyncResult.Failed(err.message ?: "Failed to dismiss Android Live Updates")
        }
    }

    override fun watchPushToken(scope: Scope, onChange: (PushTokenUpdate) -> Unit): Disposable =
        tokenHub.watch(scope, onChange)
}
