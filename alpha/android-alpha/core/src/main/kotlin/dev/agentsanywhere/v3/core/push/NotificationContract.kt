package dev.agentsanywhere.v3.core.push

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.services.ClockService

import dev.agentsanywhere.v3.core.aap.AapPendingInteractionSummary
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.auth.PushPreferencesResponse
import dev.agentsanywhere.v3.core.auth.PutPushPreferencesRequest
import java.security.MessageDigest

/**
 * Canonical notification & Live Activity contract rules aligned 1:1 with
 * `contracts/aa-v3/notifications-and-live-activity.json`:
 * - 7 canonical event types (`started`, `progress`, `approval`, `question`, `activity`, `error`, `interrupted`)
 * - Deterministic `event_id` formatting and E2EE opaque `enc:<sha256_24>` hashing
 * - Bounded cross-channel `NotificationEventDedup` (event_id TTL + legacy time window)
 * - Foreground / background / multi-client channel policy evaluator
 * - Cloud E2EE redaction constants & helper
 * - Cold-launch `PendingPushDestinationQueue`
 * - `SessionWatchNotificationTracker` consuming `ext["aa/pending_interactions"]` cleanly
 */

enum class NotificationEventType(
    val wire: String,
    val liveActivityOnly: Boolean,
    val canBanner: Boolean,
    val canSound: Boolean,
    val triggersPushToStart: Boolean,
    val suppressesOnInterrupted: Boolean,
    val preferenceKey: String?,
    val defaultEnabled: Boolean,
    val defaultSound: Boolean,
    val jpushAndroidChannel: String?,
    val jpushAndroidPriority: Int?,
    val liveActivityPhase: LiveUpdatePhase,
    val blocking: Boolean? = null,
) {
    STARTED(
        wire = "started",
        liveActivityOnly = true,
        canBanner = false,
        canSound = false,
        triggersPushToStart = true,
        suppressesOnInterrupted = false,
        preferenceKey = null,
        defaultEnabled = true,
        defaultSound = false,
        jpushAndroidChannel = null,
        jpushAndroidPriority = null,
        liveActivityPhase = LiveUpdatePhase.RUNNING,
    ),
    PROGRESS(
        wire = "progress",
        liveActivityOnly = true,
        canBanner = false,
        canSound = false,
        triggersPushToStart = true,
        suppressesOnInterrupted = false,
        preferenceKey = null,
        defaultEnabled = true,
        defaultSound = false,
        jpushAndroidChannel = null,
        jpushAndroidPriority = null,
        liveActivityPhase = LiveUpdatePhase.RUNNING,
    ),
    APPROVAL(
        wire = "approval",
        liveActivityOnly = false,
        canBanner = true,
        canSound = true,
        triggersPushToStart = true,
        suppressesOnInterrupted = false,
        preferenceKey = "notify_on_approval",
        defaultEnabled = true,
        defaultSound = true,
        jpushAndroidChannel = "aa_alerts",
        jpushAndroidPriority = 1,
        liveActivityPhase = LiveUpdatePhase.WAITING_APPROVAL,
        blocking = true,
    ),
    QUESTION(
        wire = "question",
        liveActivityOnly = false,
        canBanner = true,
        canSound = false,
        triggersPushToStart = true,
        suppressesOnInterrupted = false,
        preferenceKey = "notify_on_question",
        defaultEnabled = true,
        defaultSound = false,
        jpushAndroidChannel = "aa_activity",
        jpushAndroidPriority = 0,
        liveActivityPhase = LiveUpdatePhase.WAITING_QUESTION,
        blocking = false,
    ),
    ACTIVITY(
        wire = "activity",
        liveActivityOnly = false,
        canBanner = true,
        canSound = true,
        triggersPushToStart = false,
        suppressesOnInterrupted = true,
        preferenceKey = "notify_on_complete",
        defaultEnabled = true,
        defaultSound = true,
        jpushAndroidChannel = "aa_activity",
        jpushAndroidPriority = 0,
        liveActivityPhase = LiveUpdatePhase.COMPLETED,
    ),
    ERROR(
        wire = "error",
        liveActivityOnly = false,
        canBanner = true,
        canSound = true,
        triggersPushToStart = false,
        suppressesOnInterrupted = true,
        preferenceKey = "notify_on_error",
        defaultEnabled = true,
        defaultSound = true,
        jpushAndroidChannel = "aa_alerts",
        jpushAndroidPriority = 1,
        liveActivityPhase = LiveUpdatePhase.ERROR,
    ),
    INTERRUPTED(
        wire = "interrupted",
        liveActivityOnly = true,
        canBanner = false,
        canSound = false,
        triggersPushToStart = false,
        suppressesOnInterrupted = false,
        preferenceKey = null,
        defaultEnabled = true,
        defaultSound = false,
        jpushAndroidChannel = null,
        jpushAndroidPriority = null,
        liveActivityPhase = LiveUpdatePhase.COMPLETED,
    );

    companion object {
        val ordered: List<NotificationEventType> = entries
        val liveActivityOnlyEvents: Set<NotificationEventType> = entries.filter { it.liveActivityOnly }.toSet()
        val pushToStartTriggers: Set<NotificationEventType> = entries.filter { it.triggersPushToStart }.toSet()

        fun fromWire(raw: String?): NotificationEventType? = when (raw?.trim()?.lowercase()) {
            "started" -> STARTED
            "progress" -> PROGRESS
            "approval", "waiting_approval" -> APPROVAL
            "question", "waiting_question" -> QUESTION
            "activity", "complete", "completed" -> ACTIVITY
            "error" -> ERROR
            "interrupted" -> INTERRUPTED
            else -> null
        }

        fun classifyInteraction(interaction: AapPendingInteractionSummary): NotificationEventType? = when {
            !interaction.blocking -> if (interaction.role.equals("question", ignoreCase = true)) QUESTION else null
            else -> APPROVAL
        }
    }
}

object NotificationEventId {
    private const val MAX_WIRE_LENGTH = 128

    fun sha256Hex(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        val chars = CharArray(digest.size * 2)
        val hex = "0123456789abcdef"
        for (i in digest.indices) {
            val v = digest[i].toInt() and 0xFF
            chars[i * 2] = hex[v ushr 4]
            chars[i * 2 + 1] = hex[v and 0x0F]
        }
        return String(chars)
    }

    private fun compactIfNeeded(prefix: String, raw: String): String =
        if (raw.length <= MAX_WIRE_LENGTH) raw else "$prefix:h:${sha256Hex(raw).take(32)}"

    fun interactionEventId(deviceId: String, sessionId: String, interactionId: String): String =
        compactIfNeeded("int", "int:$deviceId:$sessionId:$interactionId")

    fun turnEventId(deviceId: String, sessionId: String, turnKey: String, eventType: NotificationEventType): String =
        compactIfNeeded("turn", "turn:$deviceId:$sessionId:$turnKey:${eventType.wire}")

    fun encryptedEventId(deviceSalt: String, rawEventId: String): String =
        "enc:${sha256Hex("$deviceSalt:$rawEventId").take(24)}"

    fun legacyFallbackKey(deviceId: String, sessionId: String?, eventType: NotificationEventType): String =
        "$deviceId::${sessionId ?: ""}::${eventType.wire}"
}

/**
 * Thread-safe bounded deduplication cache shared across local `watch_sessions` notifications,
 * `JPushMessageReceiver`, and Live Update alerts.
 *
 * - Events carrying a stable `event_id` deduplicate strictly by `event_id` within [eventIdTtlMs] (default 10 min).
 *   Two distinct `event_id`s (e.g. back-to-back approvals 2s apart) BOTH pass immediately.
 * - Legacy events omitting `event_id` fall back to [legacyWindowMs] (5s) keyed by `(deviceId, sessionId, eventType)`.
 * - Optional [secondaryTurnKey] allows cross-channel dedup between local watch turn transitions (which do not know
 *   the Connector's internal `turnSeq`) and JPush `activity`/`error` pushes WITHOUT ever blocking distinct approvals/questions.
 */
/**
 * Opaque rollback token returned by [NotificationEventDedup.claimWithToken] containing only the
 * `(key, recordedTimestampMs)` entries newly written by that claim so failed deliveries can
 * release their own reservation without ever deleting a previously committed or newer claim.
 */
class NotificationDedupClaimToken internal constructor(
    internal val entries: List<Pair<String, Long>>,
)

class NotificationEventDedup(
    private val clockService: ClockService,
    private val eventIdTtlMs: Long = DEFAULT_EVENT_ID_TTL_MS,
    private val legacyWindowMs: Long = DEFAULT_LEGACY_WINDOW_MS,
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
) {
    private fun clock(): Long = clockService.nowMs()
    private val lock = Any()
    private val seen = LinkedHashMap<String, Long>(64, 0.75f, false)

    fun claim(
        eventId: String?,
        fallbackKey: String? = null,
        secondaryTurnKey: String? = null,
        nowMs: Long = clock(),
    ): Boolean = claimWithToken(
        eventId = eventId,
        fallbackKey = fallbackKey,
        secondaryTurnKey = secondaryTurnKey,
        nowMs = nowMs,
    ) != null

    /**
     * Claims an event for delivery and returns a rollback token if newly seen, or `null` if
     * suppressed as a duplicate. Callers that fail to deliver the notification should invoke
     * [release] with the returned token so a subsequent retry can succeed.
     */
    fun claimWithToken(
        eventId: String?,
        fallbackKey: String? = null,
        secondaryTurnKey: String? = null,
        nowMs: Long = clock(),
    ): NotificationDedupClaimToken? = synchronized(lock) {
        pruneExpiredLocked(nowMs)
        val cleanEventId = eventId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanFallback = fallbackKey?.trim()?.takeIf { it.isNotEmpty() }
        val cleanTurnKey = secondaryTurnKey?.trim()?.takeIf { it.isNotEmpty() }

        if (cleanEventId != null) {
            val evKey = "ev:$cleanEventId"
            val prev = seen[evKey]
            if (prev != null && nowMs - prev in 0L until eventIdTtlMs) {
                return null
            }
            val recorded = ArrayList<Pair<String, Long>>(2)
            if (cleanTurnKey != null) {
                val turnSecKey = "turn:$cleanTurnKey"
                val prevTurn = seen[turnSecKey]
                if (prevTurn != null && nowMs - prevTurn in 0L until legacyWindowMs) {
                    recordLocked(evKey, nowMs)
                    return null
                }
                recordLocked(turnSecKey, nowMs)
                recorded.add(turnSecKey to nowMs)
            }
            recordLocked(evKey, nowMs)
            recorded.add(evKey to nowMs)
            return NotificationDedupClaimToken(recorded)
        }

        if (cleanFallback != null) {
            val legKey = "leg:$cleanFallback"
            val prev = seen[legKey]
            if (prev != null && nowMs - prev in 0L until legacyWindowMs) {
                return null
            }
            val recorded = ArrayList<Pair<String, Long>>(2)
            if (cleanTurnKey != null) {
                val turnSecKey = "turn:$cleanTurnKey"
                val prevTurn = seen[turnSecKey]
                if (prevTurn != null && nowMs - prevTurn in 0L until legacyWindowMs) {
                    recordLocked(legKey, nowMs)
                    return null
                }
                recordLocked(turnSecKey, nowMs)
                recorded.add(turnSecKey to nowMs)
            }
            recordLocked(legKey, nowMs)
            recorded.add(legKey to nowMs)
            return NotificationDedupClaimToken(recorded)
        }

        return NotificationDedupClaimToken(emptyList())
    }

    /**
     * Releases only the entries written by [token] whose stored timestamp still matches the token,
     * leaving any previously committed or subsequently overwritten entry untouched.
     */
    fun release(token: NotificationDedupClaimToken) = synchronized(lock) {
        for ((key, ts) in token.entries) {
            if (seen[key] == ts) {
                seen.remove(key)
            }
        }
    }

    fun hasSeenEventId(eventId: String?, nowMs: Long = clock()): Boolean = synchronized(lock) {
        val clean = eventId?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val prev = seen["ev:$clean"] ?: return false
        nowMs - prev in 0L until eventIdTtlMs
    }

    fun clear() = synchronized(lock) {
        seen.clear()
    }

    fun size(): Int = synchronized(lock) { seen.size }

    private fun recordLocked(key: String, nowMs: Long) {
        seen.remove(key)
        seen[key] = nowMs
        while (seen.size > maxEntries) {
            val oldest = seen.entries.firstOrNull()?.key ?: break
            seen.remove(oldest)
        }
    }

    private fun pruneExpiredLocked(nowMs: Long) {
        if (seen.size < maxEntries / 2) return
        val it = seen.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next()
            val ttl = if (entry.key.startsWith("ev:")) eventIdTtlMs else legacyWindowMs
            val age = nowMs - entry.value
            if (age < 0L || age >= ttl) {
                it.remove()
            }
        }
    }

    companion object {
        const val DEFAULT_EVENT_ID_TTL_MS = 10 * 60_000L // 10 min (within 5–15 min contract range)
        const val DEFAULT_LEGACY_WINDOW_MS = 5_000L // 5s server / legacy fallback window
        const val DEFAULT_MAX_ENTRIES = 1000
    }
}

/** Unified notification preferences synced with `GET/PUT /push/preferences` & `PUT /push/token`. */
data class NotificationPreferences(
    val pushEnabled: Boolean = true,
    val liveUpdatesEnabled: Boolean = true,
    val notifyOnApproval: Boolean = true,
    val notifyOnQuestion: Boolean = true,
    val notifyOnComplete: Boolean = true,
    val notifyOnError: Boolean = true,
    val notifySound: Boolean = true,
    val questionSoundEnabled: Boolean = false,
    val notifySharedActivity: Boolean = false,
    val onlyWhenBackground: Boolean = false,
) {
    fun isCategoryEnabled(eventType: NotificationEventType): Boolean {
        if (eventType.liveActivityOnly) return false
        if (!pushEnabled) return false
        return when (eventType) {
            NotificationEventType.APPROVAL -> notifyOnApproval
            NotificationEventType.QUESTION -> notifyOnQuestion
            NotificationEventType.ACTIVITY -> notifyOnComplete
            NotificationEventType.ERROR -> notifyOnError
            NotificationEventType.STARTED,
            NotificationEventType.PROGRESS,
            NotificationEventType.INTERRUPTED -> false
        }
    }

    fun toPutPushPreferencesRequest(): PutPushPreferencesRequest = PutPushPreferencesRequest(
        notifySharedActivity = notifySharedActivity,
        notifyOnApproval = notifyOnApproval,
        notifyOnQuestion = notifyOnQuestion,
        notifyOnComplete = notifyOnComplete,
        notifyOnError = notifyOnError,
        notifySound = notifySound,
    )

    fun mergeFromServer(remote: PushPreferencesResponse): NotificationPreferences = copy(
        notifySharedActivity = remote.notifySharedActivity,
        notifyOnApproval = remote.notifyOnApproval,
        notifyOnQuestion = remote.notifyOnQuestion,
        notifyOnComplete = remote.notifyOnComplete,
        notifyOnError = remote.notifyOnError,
        notifySound = remote.notifySound,
    )
}

data class ChannelPolicyInput(
    val eventType: NotificationEventType,
    val appInForeground: Boolean,
    val viewingTargetSession: Boolean,
    val onlyWhenBackground: Boolean,
    val notificationsEnabled: Boolean,
    val categoryEnabled: Boolean,
    val soundEnabled: Boolean,
    val questionSoundEnabled: Boolean = false,
    val hasActiveLiveActivity: Boolean = false,
    val liveActivityExpandEnabled: Boolean = false,
)

data class ChannelPolicyDecision(
    val showBanner: Boolean,
    val playSound: Boolean,
    val expandLiveActivity: Boolean,
    val allowSilentStatusUpdate: Boolean,
    val fallbackNormalPush: Boolean = false,
)

data class MultiClientPolicyTarget(
    val clientId: String,
    val platform: String,
    val hasActiveExpandingLa: Boolean,
    val notificationsEnabled: Boolean,
    val categoryEnabled: Boolean,
)

data class MultiClientPolicyOutcome(
    val liveActivityAlertClients: List<String>,
    val normalPushClients: List<String>,
    val fallbackAttachedForClients: List<String>,
)

object ChannelPolicyEvaluator {
    fun evaluate(input: ChannelPolicyInput): ChannelPolicyDecision {
        if (input.eventType.liveActivityOnly) {
            return ChannelPolicyDecision(
                showBanner = false,
                playSound = false,
                expandLiveActivity = false,
                allowSilentStatusUpdate = true,
                fallbackNormalPush = false,
            )
        }
        if (!input.notificationsEnabled || !input.categoryEnabled) {
            return ChannelPolicyDecision(
                showBanner = false,
                playSound = false,
                expandLiveActivity = false,
                allowSilentStatusUpdate = true,
                fallbackNormalPush = false,
            )
        }
        if (input.appInForeground && input.viewingTargetSession) {
            return ChannelPolicyDecision(
                showBanner = false,
                playSound = false,
                expandLiveActivity = false,
                allowSilentStatusUpdate = true,
                fallbackNormalPush = false,
            )
        }
        if (input.appInForeground && input.onlyWhenBackground) {
            return ChannelPolicyDecision(
                showBanner = false,
                playSound = false,
                expandLiveActivity = false,
                allowSilentStatusUpdate = true,
                fallbackNormalPush = false,
            )
        }

        val wantSound = if (input.eventType == NotificationEventType.QUESTION) {
            input.questionSoundEnabled && input.soundEnabled
        } else {
            input.soundEnabled
        }
        if (input.hasActiveLiveActivity && input.liveActivityExpandEnabled) {
            return ChannelPolicyDecision(
                showBanner = false,
                playSound = wantSound,
                expandLiveActivity = true,
                allowSilentStatusUpdate = true,
                fallbackNormalPush = true,
            )
        }
        return ChannelPolicyDecision(
            showBanner = true,
            playSound = wantSound,
            expandLiveActivity = false,
            allowSilentStatusUpdate = true,
            fallbackNormalPush = false,
        )
    }

    fun evaluateMultiClient(
        eventType: NotificationEventType,
        clients: List<MultiClientPolicyTarget>,
    ): MultiClientPolicyOutcome {
        if (eventType.liveActivityOnly) {
            return MultiClientPolicyOutcome(emptyList(), emptyList(), emptyList())
        }
        val laAlert = mutableListOf<String>()
        val normalPush = mutableListOf<String>()
        val fallback = mutableListOf<String>()
        for (c in clients) {
            if (!c.notificationsEnabled || !c.categoryEnabled) continue
            if (c.hasActiveExpandingLa) {
                laAlert.add(c.clientId)
                fallback.add(c.clientId)
            } else {
                normalPush.add(c.clientId)
            }
        }
        return MultiClientPolicyOutcome(laAlert, normalPush, fallback)
    }

    fun shouldFallbackOnLiveActivityFailure(
        eventType: NotificationEventType,
        laDeliveryFailed: Boolean,
        notificationsEnabled: Boolean,
        categoryEnabled: Boolean,
    ): Boolean = laDeliveryFailed && !eventType.liveActivityOnly && notificationsEnabled && categoryEnabled
}

data class RedactedNotificationPayload(
    val pushTitle: String,
    val pushBody: String,
    val liveActivityTitle: String,
    val eventId: String?,
    val deepLinkScope: String,
    val deviceId: String,
    val sessionId: String? = null,
)

object E2eeNotificationRedaction {
    const val PUSH_TITLE = "Agents Anywhere"
    val LIVE_ACTIVITY_TITLE = l10n("已加密")
    const val DEEP_LINK_SCOPE_DEVICE = "device"

    val GENERIC_ALERTS: Map<NotificationEventType, String> = mapOf(
        NotificationEventType.STARTED to l10n("加密设备有新动态，请打开客户端查看。"),
        NotificationEventType.PROGRESS to l10n("加密设备有新动态，请打开客户端查看。"),
        NotificationEventType.APPROVAL to l10n("您有一条待处理的审批请求，请打开客户端查看。"),
        NotificationEventType.QUESTION to l10n("您有一条待查看的 Agent 提问，请打开客户端查看。"),
        NotificationEventType.ACTIVITY to l10n("加密设备有新动态，请打开客户端查看。"),
        NotificationEventType.ERROR to l10n("加密设备有状态提醒，请打开客户端查看。"),
        NotificationEventType.INTERRUPTED to l10n("加密设备有新动态，请打开客户端查看。"),
    )

    fun genericAlertFor(eventType: NotificationEventType): String =
        GENERIC_ALERTS[eventType] ?: l10n("加密设备有新动态，请打开客户端查看。")

    fun redactPush(
        deviceId: String,
        eventType: NotificationEventType,
        rawEventId: String?,
        deviceSalt: String,
    ): RedactedNotificationPayload = RedactedNotificationPayload(
        pushTitle = PUSH_TITLE,
        pushBody = genericAlertFor(eventType),
        liveActivityTitle = LIVE_ACTIVITY_TITLE,
        eventId = rawEventId?.trim()?.takeIf { it.isNotEmpty() }?.let {
            if (it.startsWith("enc:")) it else NotificationEventId.encryptedEventId(deviceSalt, it)
        },
        deepLinkScope = DEEP_LINK_SCOPE_DEVICE,
        deviceId = deviceId,
        sessionId = null,
    )
}

/**
 * Thread-safe queue holding notification tap destinations received during cold start before
 * `canEnterWorkspace` becomes true (fixing dropped notification deep links on cold launch).
 */
class PendingPushDestinationQueue(private val maxSize: Int = 8) {
    private val lock = Any()
    private val queue = ArrayDeque<PushNotificationDestination>()

    fun enqueue(destination: PushNotificationDestination) {
        synchronized(lock) {
            // Deduplicate consecutive identical destination taps while preserving order.
            if (queue.lastOrNull() == destination) return
            while (queue.size >= maxSize) {
                queue.removeFirst()
            }
            queue.addLast(destination)
        }
    }

    fun drainIfReady(canEnterWorkspace: Boolean): List<PushNotificationDestination> = synchronized(lock) {
        if (!canEnterWorkspace || queue.isEmpty()) return emptyList()
        val drained = queue.toList()
        queue.clear()
        drained
    }

    fun peek(): PushNotificationDestination? = synchronized(lock) { queue.firstOrNull() }

    fun size(): Int = synchronized(lock) { queue.size }

    fun clear() = synchronized(lock) { queue.clear() }
}

/** One candidate alert emitted by [SessionWatchNotificationTracker] for local notification delivery. */
data class SessionWatchAlertCandidate(
    val deviceId: String,
    val sessionId: String,
    val eventType: NotificationEventType,
    val eventId: String?,
    val interactionId: String? = null,
    val interactionTitle: String? = null,
    val blocking: Boolean? = null,
)

/**
 * Stateful, pure-JVM watch_sessions alert detector that:
 * - Seeds seen interaction IDs & session states from `"sessions_snapshot"` without alerting
 * - Detects non-blocking questions (`blocking == false && role == "question"`) as `QUESTION`
 * - Detects back-to-back blocking approvals with distinct `interaction.id` as separate `APPROVAL` alerts
 * - Suppresses reconnect replay, history replay (`seedFromHistoryReplay`), and forked-session inherited interactions
 * - Suppresses `ACTIVITY`/`ERROR` alerts after manual interruption
 * - Falls back cleanly to status-transition `APPROVAL` for legacy Connectors omitting `ext["aa/pending_interactions"]`
 */
class SessionWatchNotificationTracker(
    private val maxSeenPerSession: Int = 500,
) {
    private val lock = Any()
    private val lastStateByKey = HashMap<String, String>()
    private val seenInteractionIdsByKey = HashMap<String, LinkedHashSet<String>>()

    private fun sessionKey(deviceId: String, sessionId: String): String = "$deviceId::$sessionId"

    fun clearAll() = synchronized(lock) {
        lastStateByKey.clear()
        seenInteractionIdsByKey.clear()
    }

    fun onSessionsSnapshot(deviceId: String, sessions: List<AapSession>): List<SessionWatchAlertCandidate> =
        synchronized(lock) {
            val prefix = "$deviceId::"
            val activeKeys = HashSet<String>(sessions.size)
            for (session in sessions) {
                val key = sessionKey(deviceId, session.id)
                activeKeys.add(key)
                lastStateByKey[key] = NotificationPolicy.normalizeState(session.status) ?: session.status
                val seen = seenInteractionIdsByKey.getOrPut(key) { LinkedHashSet() }
                for (interaction in session.pendingInteractions) {
                    addSeenBounded(seen, interaction.id)
                }
            }
            lastStateByKey.keys.removeIf { it.startsWith(prefix) && it !in activeKeys }
            seenInteractionIdsByKey.keys.removeIf { it.startsWith(prefix) && it !in activeKeys }
            emptyList()
        }

    fun onSessionDeleted(deviceId: String, sessionId: String) = synchronized(lock) {
        val key = sessionKey(deviceId, sessionId)
        lastStateByKey.remove(key)
        seenInteractionIdsByKey.remove(key)
    }

    /** Seeds already-seen interaction IDs from a conversation snapshot / history replay without firing alerts. */
    fun seedFromHistoryReplay(deviceId: String, sessionId: String, interactionIds: Collection<String>) {
        synchronized(lock) {
            if (interactionIds.isEmpty()) return
            val key = sessionKey(deviceId, sessionId)
            val seen = seenInteractionIdsByKey.getOrPut(key) { LinkedHashSet() }
            for (id in interactionIds) {
                val clean = id.trim()
                if (clean.isNotEmpty()) addSeenBounded(seen, clean)
            }
        }
    }

    fun onSessionUpsert(
        deviceId: String,
        session: AapSession,
        locallyInterrupted: Boolean = false,
        onFreshTurnStarted: (() -> Unit)? = null,
    ): List<SessionWatchAlertCandidate> = synchronized(lock) {
        val key = sessionKey(deviceId, session.id)
        val nextState = NotificationPolicy.normalizeState(session.status) ?: session.status
        val prevState = lastStateByKey.put(key, nextState)
        val wasActive = prevState == "running" || prevState == "waiting"
        val isActive = nextState == "running" || nextState == "waiting"
        if (!wasActive && isActive) {
            onFreshTurnStarted?.invoke()
        }

        val seen = seenInteractionIdsByKey.getOrPut(key) { LinkedHashSet() }
        val pending = session.pendingInteractions

        // Forked session observed for the first time: inherit parent's seen IDs + seed any inherited pending interactions silently.
        if (prevState == null && session.forkedFrom != null) {
            val parentKey = sessionKey(deviceId, session.forkedFrom.sessionId)
            seenInteractionIdsByKey[parentKey]?.forEach { addSeenBounded(seen, it) }
            for (interaction in pending) {
                addSeenBounded(seen, interaction.id)
            }
            return emptyList()
        }

        val emitted = ArrayList<SessionWatchAlertCandidate>()
        var emittedBlockingApproval = false
        for (interaction in pending) {
            if (!addSeenBounded(seen, interaction.id)) continue
            val eventType = NotificationEventType.classifyInteraction(interaction) ?: continue
            if (eventType == NotificationEventType.APPROVAL) {
                emittedBlockingApproval = true
            }
            emitted.add(
                SessionWatchAlertCandidate(
                    deviceId = deviceId,
                    sessionId = session.id,
                    eventType = eventType,
                    eventId = NotificationEventId.interactionEventId(deviceId, session.id, interaction.id),
                    interactionId = interaction.id,
                    interactionTitle = interaction.title.takeIf { it.isNotBlank() },
                    blocking = interaction.blocking,
                ),
            )
        }

        // Status transition alerts (complete, error, and legacy approval fallback when pending_interactions absent).
        val transitionKind = NotificationPolicy.detectSessionTransition(prevState, nextState)
        if (transitionKind != null) {
            val suppressedByInterrupt = locallyInterrupted || !session.lastInterruptedAt.isNullOrBlank()
            when (transitionKind) {
                LocalSessionNotificationKind.APPROVAL -> {
                    // Only fire status-based fallback approval for legacy connectors without pending_interactions.
                    if (!emittedBlockingApproval && pending.none { it.blocking }) {
                        emitted.add(
                            SessionWatchAlertCandidate(
                                deviceId = deviceId,
                                sessionId = session.id,
                                eventType = NotificationEventType.APPROVAL,
                                eventId = null,
                                blocking = true,
                            ),
                        )
                    }
                }
                LocalSessionNotificationKind.QUESTION -> Unit // Questions come exclusively from pending_interactions.
                LocalSessionNotificationKind.COMPLETE -> {
                    if (!suppressedByInterrupt) {
                        emitted.add(
                            SessionWatchAlertCandidate(
                                deviceId = deviceId,
                                sessionId = session.id,
                                eventType = NotificationEventType.ACTIVITY,
                                eventId = null,
                            ),
                        )
                    }
                }
                LocalSessionNotificationKind.ERROR -> {
                    if (!suppressedByInterrupt) {
                        emitted.add(
                            SessionWatchAlertCandidate(
                                deviceId = deviceId,
                                sessionId = session.id,
                                eventType = NotificationEventType.ERROR,
                                eventId = null,
                            ),
                        )
                    }
                }
            }
        }

        emitted
    }

    private fun addSeenBounded(set: LinkedHashSet<String>, id: String): Boolean {
        if (!set.add(id)) return false
        while (set.size > maxSeenPerSession) {
            val oldest = set.firstOrNull() ?: break
            set.remove(oldest)
        }
        return true
    }
}
