package dev.agentsanywhere.v3.push

import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import dev.agentsanywhere.v3.MainActivity
import dev.agentsanywhere.v3.core.push.ChannelPolicyEvaluator
import dev.agentsanywhere.v3.core.push.ChannelPolicyInput
import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationPolicy
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PendingPushDestinationQueue
import dev.agentsanywhere.v3.core.push.PushNotificationDestination

/**
 * Snapshot of live app state & notification preferences consulted by [AAJPushMessageReceiver]
 * and local `watch_sessions` notification dispatchers.
 */
data class PushRuntimeSnapshot(
    val isAppForegrounded: Boolean = false,
    val activeDeviceId: String? = null,
    val activeSessionId: String? = null,
    val sharedDeviceIds: Set<String> = emptySet(),
    val preferences: NotificationPreferences = NotificationPreferences(),
)

data class JPushIncomingDecision(
    val allowShow: Boolean,
    val playSound: Boolean,
    val suppressReason: String? = null,
)

/**
 * Pure JVM-testable incoming JPush filtering & deduplication policy matching
 * `contracts/aa-v3/notifications-and-live-activity.json`.
 */
object JPushIncomingPolicy {
    fun evaluate(
        dest: PushNotificationDestination,
        snapshot: PushRuntimeSnapshot,
        dedup: NotificationEventDedup,
        nowMs: Long = System.currentTimeMillis(),
    ): JPushIncomingDecision {
        val eventType = dest.canonicalEventType
            ?: return JPushIncomingDecision(allowShow = false, playSound = false, suppressReason = "unknown_event")
        if (eventType.liveActivityOnly) {
            return JPushIncomingDecision(allowShow = false, playSound = false, suppressReason = "live_activity_only")
        }

        val isSharedDevice = dest.deviceId in snapshot.sharedDeviceIds
        if (
            NotificationPolicy.shouldSuppressForSharedPreference(
                notifySharedActivity = snapshot.preferences.notifySharedActivity,
                isSharedDevice = isSharedDevice,
                lastActorRole = dest.actorRole,
            )
        ) {
            return JPushIncomingDecision(allowShow = false, playSound = false, suppressReason = "shared_suppressed")
        }

        val viewingTarget = !dest.encryptedDevice &&
            !dest.sessionId.isNullOrBlank() &&
            snapshot.activeDeviceId == dest.deviceId &&
            snapshot.activeSessionId == dest.sessionId

        val channelDecision = ChannelPolicyEvaluator.evaluate(
            ChannelPolicyInput(
                eventType = eventType,
                appInForeground = snapshot.isAppForegrounded,
                viewingTargetSession = viewingTarget,
                onlyWhenBackground = snapshot.preferences.onlyWhenBackground,
                notificationsEnabled = snapshot.preferences.pushEnabled,
                categoryEnabled = snapshot.preferences.isCategoryEnabled(eventType),
                soundEnabled = snapshot.preferences.notifySound && !dest.silent,
                questionSoundEnabled = snapshot.preferences.questionSoundEnabled && !dest.silent,
            ),
        )
        if (!channelDecision.showBanner) {
            val reason = when {
                !snapshot.preferences.pushEnabled -> "push_disabled"
                !snapshot.preferences.isCategoryEnabled(eventType) -> "category_disabled"
                snapshot.isAppForegrounded && viewingTarget -> "viewing_target_foreground"
                snapshot.isAppForegrounded && snapshot.preferences.onlyWhenBackground -> "only_when_background"
                else -> "channel_policy"
            }
            return JPushIncomingDecision(allowShow = false, playSound = false, suppressReason = reason)
        }

        val fallbackKey = NotificationEventId.legacyFallbackKey(dest.deviceId, dest.sessionId, eventType)
        val secondaryTurnKey = if (eventType == NotificationEventType.ACTIVITY || eventType == NotificationEventType.ERROR) {
            fallbackKey
        } else {
            null
        }
        val claimed = dedup.claim(
            eventId = dest.eventId,
            fallbackKey = fallbackKey,
            secondaryTurnKey = secondaryTurnKey,
            nowMs = nowMs,
        )
        if (!claimed) {
            return JPushIncomingDecision(allowShow = false, playSound = false, suppressReason = "duplicate_event")
        }

        return JPushIncomingDecision(
            allowShow = true,
            playSound = channelDecision.playSound,
        )
    }
}

/** SharedPreferences read/write helper ensuring `AppState` and cold-process `AAJPushMessageReceiver` share one source of truth. */
object NotificationPrefsStore {
    const val PREFS_NAME = "aa.v3.prefs"
    const val KEY_PUSH_ENABLED = "push_enabled"
    const val KEY_LIVE_UPDATES_ENABLED = "live_updates_enabled"
    const val KEY_NOTIFY_ON_APPROVAL = "notify_on_approval"
    const val KEY_NOTIFY_ON_QUESTION = "notify_on_question"
    const val KEY_NOTIFY_ON_COMPLETE = "notify_on_complete"
    const val KEY_NOTIFY_ON_ERROR = "notify_on_error"
    const val KEY_NOTIFY_SOUND = "notify_sound"
    const val KEY_QUESTION_SOUND_ENABLED = "question_sound_enabled"
    const val KEY_ONLY_WHEN_BACKGROUND = "only_when_background"
    const val KEY_NOTIFY_SHARED_LATEST = "notify_shared_activity_latest"

    fun sharedPrefKey(accountScope: String): String = "notify_shared_activity:$accountScope"

    fun load(prefs: SharedPreferences, accountScope: String? = null): NotificationPreferences {
        val sharedEnabled = if (!accountScope.isNullOrBlank()) {
            prefs.getBoolean(sharedPrefKey(accountScope), false)
        } else {
            prefs.getBoolean(KEY_NOTIFY_SHARED_LATEST, false)
        }
        return NotificationPreferences(
            pushEnabled = prefs.getBoolean(KEY_PUSH_ENABLED, true),
            liveUpdatesEnabled = prefs.getBoolean(KEY_LIVE_UPDATES_ENABLED, true),
            notifyOnApproval = prefs.getBoolean(KEY_NOTIFY_ON_APPROVAL, true),
            notifyOnQuestion = prefs.getBoolean(KEY_NOTIFY_ON_QUESTION, true),
            notifyOnComplete = prefs.getBoolean(KEY_NOTIFY_ON_COMPLETE, true),
            notifyOnError = prefs.getBoolean(KEY_NOTIFY_ON_ERROR, true),
            notifySound = prefs.getBoolean(KEY_NOTIFY_SOUND, true),
            questionSoundEnabled = prefs.getBoolean(KEY_QUESTION_SOUND_ENABLED, false),
            notifySharedActivity = sharedEnabled,
            onlyWhenBackground = prefs.getBoolean(KEY_ONLY_WHEN_BACKGROUND, false),
        )
    }

    fun save(prefs: SharedPreferences, value: NotificationPreferences, accountScope: String? = null) {
        prefs.edit().apply {
            putBoolean(KEY_PUSH_ENABLED, value.pushEnabled)
            putBoolean(KEY_LIVE_UPDATES_ENABLED, value.liveUpdatesEnabled)
            putBoolean(KEY_NOTIFY_ON_APPROVAL, value.notifyOnApproval)
            putBoolean(KEY_NOTIFY_ON_QUESTION, value.notifyOnQuestion)
            putBoolean(KEY_NOTIFY_ON_COMPLETE, value.notifyOnComplete)
            putBoolean(KEY_NOTIFY_ON_ERROR, value.notifyOnError)
            putBoolean(KEY_NOTIFY_SOUND, value.notifySound)
            putBoolean(KEY_QUESTION_SOUND_ENABLED, value.questionSoundEnabled)
            putBoolean(KEY_ONLY_WHEN_BACKGROUND, value.onlyWhenBackground)
            putBoolean(KEY_NOTIFY_SHARED_LATEST, value.notifySharedActivity)
            if (!accountScope.isNullOrBlank()) {
                putBoolean(sharedPrefKey(accountScope), value.notifySharedActivity)
            }
        }.apply()
    }
}

/**
 * Process-wide bridge connecting `AAJPushMessageReceiver`, `MainActivity`, `LiveUpdateManager`, and `AppState`.
 */
object PushRuntimeBridge {
    val dedup = NotificationEventDedup()
    val pendingDestinations = PendingPushDestinationQueue()

    @Volatile private var attachedSnapshot: PushRuntimeSnapshot? = null
    @Volatile var lastRegistrationId: String? = null; private set
    @Volatile private var registrationListener: ((String) -> Unit)? = null
    @Volatile private var destinationListener: ((PushNotificationDestination) -> Unit)? = null

    fun attach(
        onRegistrationId: (String) -> Unit,
        onDestinationOpened: (PushNotificationDestination) -> Unit,
    ) {
        registrationListener = onRegistrationId
        destinationListener = onDestinationOpened
        lastRegistrationId?.let(onRegistrationId)
    }

    fun updateSnapshot(snapshot: PushRuntimeSnapshot) {
        attachedSnapshot = snapshot
    }

    fun snapshotFor(context: Context): PushRuntimeSnapshot {
        attachedSnapshot?.let { return it }
        val prefs = context.applicationContext.getSharedPreferences(NotificationPrefsStore.PREFS_NAME, Context.MODE_PRIVATE)
        return PushRuntimeSnapshot(
            isAppForegrounded = false,
            activeDeviceId = null,
            activeSessionId = null,
            sharedDeviceIds = emptySet(),
            preferences = NotificationPrefsStore.load(prefs),
        )
    }

    fun onRegistrationIdReceived(registrationId: String) {
        val clean = registrationId.trim()
        if (clean.isEmpty()) return
        lastRegistrationId = clean
        registrationListener?.invoke(clean)
    }

    /**
     * Routes a tapped push notification into [pendingDestinations] (guaranteeing cold-launch survival)
     * and launches [MainActivity] with matching `aa_*` extras.
     */
    fun onNotificationOpened(context: Context, destination: PushNotificationDestination) {
        val listener = destinationListener
        if (listener != null) {
            listener.invoke(destination)
        } else {
            pendingDestinations.enqueue(destination)
        }
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra("aa_device_id", destination.deviceId)
            if (!destination.encryptedDevice && !destination.sessionId.isNullOrBlank()) {
                putExtra("aa_session_id", destination.sessionId)
            }
            putExtra("aa_encrypted", destination.encryptedDevice)
            putExtra("aa_event_type", destination.eventType)
            destination.eventId?.let { putExtra("aa_event_id", it) }
            putExtra(EXTRA_ALREADY_ENQUEUED, true)
        }
        runCatching { context.startActivity(launchIntent) }
    }

    const val EXTRA_ALREADY_ENQUEUED = "aa_push_already_enqueued"
}
