package dev.agentsanywhere.v3.core.push

import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapPendingInteractionSummary

/**
 * Android Live Updates / Ongoing Multi-Task Notification models, strict E2EE redaction,
 * 5-tier priority arbitration, alert focus spotlight, and visible-content equivalence
 * (ignoring `updatedAtEpoch` to eliminate update storms).
 *
 * Aligned 1:1 with `contracts/aa-v3/notifications-and-live-activity.json` and
 * `server-v3/aa_control/core/live_activity_merge.py`:
 * - 5-tier priority ordering: pinned > waiting_approval > waiting_question > last_opened > running
 * - Max 3 displayed tasks + overflow line (`"另有 N 个对话运行中"` / `"N more conversations running"`)
 * - Pinned A + B waiting approval/question: A stays in slot 0 with progress intact, B is spotlighted via `alertFocus`
 * - Single session completing/stopping removes ONLY that session (`update`); only last active session emits `end`
 * - Cloud E2EE devices strictly redact session ID, agent ID, title, detail, and todo counts (`"已加密"`)
 */

enum class LiveUpdatePhase(val wire: String) {
    RUNNING("running"),
    WAITING_APPROVAL("waiting_approval"),
    WAITING_QUESTION("waiting_question"),
    COMPLETED("completed"),
    ERROR("error");

    val isTerminal: Boolean get() = this == COMPLETED || this == ERROR
    val isAttentionNeeded: Boolean get() = this == WAITING_APPROVAL || this == WAITING_QUESTION

    companion object {
        fun fromWire(raw: String?): LiveUpdatePhase = when (raw?.trim()?.lowercase()) {
            "waiting_approval" -> WAITING_APPROVAL
            "waiting_question" -> WAITING_QUESTION
            "completed" -> COMPLETED
            "error" -> ERROR
            else -> RUNNING
        }

        fun fromEventType(eventType: String): LiveUpdatePhase = when (eventType.trim().lowercase()) {
            "approval" -> WAITING_APPROVAL
            "question" -> WAITING_QUESTION
            "error" -> ERROR
            "activity", "interrupted" -> COMPLETED
            else -> RUNNING
        }
    }
}

data class SessionLiveUpdateContext(
    val deviceId: String,
    val deviceName: String,
    val deviceColor: String?,
    val sessionId: String?,
    val agentId: String?,
    val agentName: String?,
    val encrypted: Boolean,
)

data class SessionLiveUpdateState(
    val phase: LiveUpdatePhase,
    val title: String,
    val detail: String? = null,
    val todoDone: Int = 0,
    val todoTotal: Int = 0,
    val updatedAtEpoch: Double = 0.0,
    val encrypted: Boolean = false,
) {
    /** Active todo progress is only shown while running with unfinished steps (`done < total`). */
    val hasTodoProgress: Boolean
        get() = !encrypted && phase == LiveUpdatePhase.RUNNING && todoTotal > 0 && todoDone < todoTotal

    val todoFraction: Float
        get() = if (todoTotal <= 0) 0f else (todoDone.toFloat() / todoTotal.toFloat()).coerceIn(0f, 1f)

    /** Compares user-visible fields while ignoring `updatedAtEpoch` (prevents 1.5s notification storms). */
    fun hasSameVisibleContent(other: SessionLiveUpdateState): Boolean =
        phase == other.phase &&
            title == other.title &&
            detail == other.detail &&
            todoDone == other.todoDone &&
            todoTotal == other.todoTotal &&
            encrypted == other.encrypted
}

/** Cached live todo progress & detail preserved across `syncLiveUpdateFromMerged` ticks. */
data class LiveUpdateProgressSnapshot(
    val todoDone: Int = 0,
    val todoTotal: Int = 0,
    val detail: String? = null,
    val agentName: String? = null,
)

/** One tracked session inside a multi-task Live Update stack. */
data class LiveUpdateSessionEntry(
    val deviceId: String,
    val deviceName: String,
    val deviceColor: String? = null,
    val sessionId: String? = null,
    val agentId: String? = null,
    val agentName: String? = null,
    val title: String,
    val detail: String? = null,
    val phase: LiveUpdatePhase = LiveUpdatePhase.RUNNING,
    val todoDone: Int = 0,
    val todoTotal: Int = 0,
    val startedAtEpoch: Double = 0.0,
    val updatedAtEpoch: Double = 0.0,
    val lastOpenedAtEpoch: Double? = null,
    val encrypted: Boolean = false,
    /** What the Agent is doing now (open conversation only); never set for encrypted entries. */
    val activity: LiveUpdateActivity? = null,
    /** The request the Agent is waiting on, with notification buttons (open conversation only). */
    val prompt: LiveUpdatePrompt? = null,
) {
    val canonicalKey: String
        get() = LiveUpdatePlanner.sessionKey(deviceId, sessionId, encrypted)

    val hasTodoProgress: Boolean
        get() = !encrypted && phase == LiveUpdatePhase.RUNNING && todoTotal > 0 && todoDone < todoTotal

    val todoFraction: Float
        get() = if (todoTotal <= 0) 0f else (todoDone.toFloat() / todoTotal.toFloat()).coerceIn(0f, 1f)

    fun hasSameVisibleContent(other: LiveUpdateSessionEntry): Boolean =
        deviceId == other.deviceId &&
            deviceName == other.deviceName &&
            deviceColor == other.deviceColor &&
            sessionId == other.sessionId &&
            agentId == other.agentId &&
            agentName == other.agentName &&
            title == other.title &&
            detail == other.detail &&
            phase == other.phase &&
            todoDone == other.todoDone &&
            todoTotal == other.todoTotal &&
            encrypted == other.encrypted &&
            activity == other.activity &&
            prompt == other.prompt
}

/** Transient spotlight targeting a non-primary session waiting for approval or question while another session is pinned. */
data class LiveUpdateAlertFocus(
    val deviceId: String,
    val sessionId: String?,
    val eventType: String, // "approval" | "question"
    val title: String,
    val detail: String?,
    val encrypted: Boolean,
) {
    val canonicalKey: String
        get() = LiveUpdatePlanner.sessionKey(deviceId, sessionId, encrypted)
}

/** Resolved multi-task Live Update view (top 3 visible rows + overflow + optional alert focus). */
data class LiveUpdateMultiState(
    val visibleSessions: List<LiveUpdateSessionEntry> = emptyList(),
    val trackedSessions: List<LiveUpdateSessionEntry> = emptyList(),
    val totalActiveCount: Int = 0,
    val overflowCount: Int = 0,
    val alertFocus: LiveUpdateAlertFocus? = null,
) {
    val isEmpty: Boolean get() = visibleSessions.isEmpty()
    val primary: LiveUpdateSessionEntry? get() = visibleSessions.firstOrNull()

    /** Target destination when tapping the group summary notification (prefers `alertFocus` over primary). */
    fun summaryTapTarget(): Pair<String, String?>? {
        alertFocus?.let { return it.deviceId to if (it.encrypted) null else it.sessionId }
        val head = primary ?: return null
        return head.deviceId to if (head.encrypted) null else head.sessionId
    }

    fun overflowLineZh(): String? =
        if (overflowCount > 0) "另有 $overflowCount 个对话运行中" else null

    fun overflowLineEn(): String? =
        if (overflowCount > 0) {
            if (overflowCount == 1) "1 more conversation running" else "$overflowCount more conversations running"
        } else {
            null
        }

    fun hasSameVisibleContent(other: LiveUpdateMultiState): Boolean {
        if (totalActiveCount != other.totalActiveCount ||
            overflowCount != other.overflowCount ||
            alertFocus != other.alertFocus ||
            visibleSessions.size != other.visibleSessions.size
        ) {
            return false
        }
        for (i in visibleSessions.indices) {
            if (!visibleSessions[i].hasSameVisibleContent(other.visibleSessions[i])) return false
        }
        return true
    }
}

/** Incoming single-session event merged into a multi-session Live Update state. */
data class LiveUpdateIncomingEvent(
    val deviceId: String,
    val deviceName: String,
    val deviceColor: String? = null,
    val sessionId: String? = null,
    val eventType: String,
    val title: String? = null,
    val detail: String? = null,
    val agentId: String? = null,
    val agentName: String? = null,
    val todoDone: Int? = null,
    val todoTotal: Int? = null,
    val encrypted: Boolean = false,
    val nowEpoch: Double = 0.0,
)

/** Outcome of merging one incoming event into tracked multi-session Live Update state. */
data class LiveUpdateMergeResult(
    val state: LiveUpdateMultiState,
    val lifecycleEvent: String, // "update" | "end"
    val isTerminalEmpty: Boolean,
)

object LiveUpdatePrivacy {
    const val MAX_TITLE_LENGTH = 80
    const val MAX_COMPACT_TITLE_LENGTH = 48
    const val MAX_DETAIL_LENGTH = 100
    const val POST_COMPLETION_RETENTION_MS = 5 * 60 * 1000L
    const val ENCRYPTED_LIVE_ACTIVITY_TITLE = "已加密"

    fun truncate(raw: String, limit: Int): String {
        val cleaned = raw.replace("\r\n", "\n").lines().joinToString(" ").replace(Regex("\\s+"), " ").trim()
        return if (cleaned.length <= limit) cleaned else cleaned.take(maxOf(1, limit - 1)) + "…"
    }

    fun stripRedundantRunningDetail(phase: LiveUpdatePhase, rawDetail: String?): String? {
        val cleaned = rawDetail?.trim().orEmpty()
        if (cleaned.isEmpty()) return null
        if (phase == LiveUpdatePhase.RUNNING && cleaned in setOf("正在运行", "正在运行…", "正在运行...")) {
            return null
        }
        return truncate(cleaned, MAX_DETAIL_LENGTH)
    }

    /** Legacy single-session builder retained for existing callers & backward-compat tests. */
    fun buildSanitized(
        deviceId: String,
        deviceName: String,
        deviceColor: String?,
        sessionId: String,
        agentId: String?,
        agentName: String?,
        encrypted: Boolean,
        phase: LiveUpdatePhase,
        rawTitle: String?,
        rawDetail: String?,
        todoDone: Int,
        todoTotal: Int,
        updatedAtEpoch: Double,
    ): Pair<SessionLiveUpdateContext, SessionLiveUpdateState> {
        val safeDevice = truncate(deviceName.ifBlank { "工作设备" }, 40)
        val ctx = SessionLiveUpdateContext(
            deviceId = deviceId,
            deviceName = safeDevice,
            deviceColor = deviceColor,
            sessionId = if (encrypted) null else sessionId,
            agentId = if (encrypted) null else agentId,
            agentName = if (encrypted) null else agentName,
            encrypted = encrypted,
        )

        if (encrypted) {
            val genericDetail = when (phase) {
                LiveUpdatePhase.WAITING_APPROVAL -> "您有一条待处理的审批请求，请打开客户端查看。"
                LiveUpdatePhase.WAITING_QUESTION -> "您有一条待查看的 Agent 提问，请打开客户端查看。"
                LiveUpdatePhase.COMPLETED -> "加密设备有新动态，请打开客户端查看。"
                LiveUpdatePhase.ERROR -> "加密设备有状态提醒，请打开客户端查看。"
                LiveUpdatePhase.RUNNING -> "有新动态时自动提醒，轻点打开查看"
            }
            return ctx to SessionLiveUpdateState(
                phase = phase,
                title = "加密设备 · $safeDevice",
                detail = genericDetail,
                todoDone = 0,
                todoTotal = 0,
                updatedAtEpoch = updatedAtEpoch,
                encrypted = true,
            )
        }

        val displayTitle = truncate(rawTitle?.trim().orEmpty().ifEmpty { "正在处理对话" }, MAX_TITLE_LENGTH)
        val keepActiveTodos = phase == LiveUpdatePhase.RUNNING && todoTotal > 0 && todoDone < todoTotal
        val detailValue: String? = stripRedundantRunningDetail(phase, rawDetail) ?: when (phase) {
            LiveUpdatePhase.WAITING_APPROVAL -> "Agent 等待你的确认 · 轻点前往审批"
            LiveUpdatePhase.WAITING_QUESTION -> "Agent 有个问题 · 轻点查看并回复"
            LiveUpdatePhase.COMPLETED -> if (todoTotal > 0) "全部 $todoTotal 项步骤已完成 · 轻点查看回复" else "回复已完成 · 轻点查看结果"
            LiveUpdatePhase.ERROR -> "执行出错 · 轻点查看详情"
            LiveUpdatePhase.RUNNING -> null
        }
        return ctx to SessionLiveUpdateState(
            phase = phase,
            title = displayTitle,
            detail = detailValue,
            todoDone = if (keepActiveTodos) maxOf(0, todoDone) else 0,
            todoTotal = if (keepActiveTodos) maxOf(0, todoTotal) else 0,
            updatedAtEpoch = updatedAtEpoch,
            encrypted = false,
        )
    }

    /** Strictly sanitizes one multi-task entry in exact compliance with `contracts/aa-v3/notifications-and-live-activity.json`. */
    fun sanitizeEntry(
        entry: LiveUpdateSessionEntry,
        forceEncrypted: Boolean = false,
    ): LiveUpdateSessionEntry {
        val effEnc = forceEncrypted || entry.encrypted
        val safeDeviceName = truncate(entry.deviceName.trim().ifEmpty { "工作设备" }, 40)
        val safeColor = entry.deviceColor?.trim()?.takeIf { it.isNotEmpty() }
        val started = if (entry.startedAtEpoch > 0.0) entry.startedAtEpoch else 0.0
        val updated = if (entry.updatedAtEpoch > 0.0) entry.updatedAtEpoch else started

        if (effEnc) {
            return LiveUpdateSessionEntry(
                deviceId = entry.deviceId.trim(),
                deviceName = safeDeviceName,
                deviceColor = safeColor,
                sessionId = null,
                agentId = null,
                agentName = null,
                title = ENCRYPTED_LIVE_ACTIVITY_TITLE,
                detail = null,
                phase = entry.phase,
                todoDone = 0,
                todoTotal = 0,
                startedAtEpoch = started,
                updatedAtEpoch = updated,
                lastOpenedAtEpoch = entry.lastOpenedAtEpoch,
                encrypted = true,
            )
        }

        val safeSessionId = entry.sessionId?.trim()?.takeIf { it.isNotEmpty() }
        val safeAgentId = entry.agentId?.trim()?.takeIf { it.isNotEmpty() }
        val safeAgentName = entry.agentName?.trim()?.takeIf { it.isNotEmpty() }?.let { truncate(it, 32) }
        val safeTitle = truncate(entry.title.trim().ifEmpty { "正在处理对话" }, MAX_TITLE_LENGTH)
        val safeDetail = stripRedundantRunningDetail(entry.phase, entry.detail)
        val safeTotal = maxOf(0, entry.todoTotal)
        val safeDone = if (safeTotal > 0) entry.todoDone.coerceIn(0, safeTotal) else 0
        return LiveUpdateSessionEntry(
            deviceId = entry.deviceId.trim(),
            deviceName = safeDeviceName,
            deviceColor = safeColor,
            sessionId = safeSessionId,
            agentId = safeAgentId,
            agentName = safeAgentName,
            title = safeTitle,
            detail = safeDetail,
            phase = entry.phase,
            todoDone = safeDone,
            todoTotal = safeTotal,
            startedAtEpoch = started,
            updatedAtEpoch = updated,
            lastOpenedAtEpoch = entry.lastOpenedAtEpoch,
            encrypted = false,
            activity = entry.activity.takeIf { entry.phase == LiveUpdatePhase.RUNNING },
            prompt = entry.prompt.takeIf { entry.phase.isAttentionNeeded },
        )
    }
}

/**
 * Pure multi-session Live Update planner implementing the 5-tier priority ordering, overflow count,
 * pinned-session preservation + `alertFocus` spotlight, and non-terminal single-session removal
 * defined in `contracts/aa-v3/notifications-and-live-activity.json`.
 */
object LiveUpdatePlanner {
    const val MAX_VISIBLE_ROWS = 3
    const val MAX_TRACKED_SESSIONS = 12

    val PRIORITY_TIERS: List<String> = listOf(
        "pinned",
        "waiting_approval",
        "waiting_question",
        "last_opened",
        "running",
    )

    fun sessionKey(deviceId: String, sessionId: String?, encrypted: Boolean = false): String =
        if (encrypted || sessionId.isNullOrBlank()) "${deviceId.trim()}:encrypted" else "${deviceId.trim()}:${sessionId.trim()}"

    /**
     * Resolves a session's Live Update phase from its status and pending/active interactions.
     * Blocking interactions take precedence over non-blocking questions, which take precedence over running.
     */
    fun resolvePhase(
        status: String?,
        pendingInteractions: List<AapPendingInteractionSummary> = emptyList(),
        activeInteractions: List<AapInteraction> = emptyList(),
        suppressedError: Boolean = false,
    ): LiveUpdatePhase {
        val hasBlocking = activeInteractions.any { it.blocking } || pendingInteractions.any { it.blocking }
        if (hasBlocking) return LiveUpdatePhase.WAITING_APPROVAL
        val hasQuestion = activeInteractions.any { !it.blocking && it.role.equals("question", ignoreCase = true) } ||
            pendingInteractions.any { !it.blocking && it.role.equals("question", ignoreCase = true) }
        if (hasQuestion) return LiveUpdatePhase.WAITING_QUESTION
        return when (NotificationPolicy.normalizeState(status)) {
            "waiting" -> LiveUpdatePhase.WAITING_APPROVAL
            "running" -> LiveUpdatePhase.RUNNING
            "error" -> if (suppressedError) LiveUpdatePhase.COMPLETED else LiveUpdatePhase.ERROR
            else -> LiveUpdatePhase.COMPLETED
        }
    }

    fun buildAlertFocus(entry: LiveUpdateSessionEntry): LiveUpdateAlertFocus {
        val eventType = if (entry.phase == LiveUpdatePhase.WAITING_APPROVAL) "approval" else "question"
        if (entry.encrypted) {
            return LiveUpdateAlertFocus(
                deviceId = entry.deviceId,
                sessionId = null,
                eventType = eventType,
                title = LiveUpdatePrivacy.ENCRYPTED_LIVE_ACTIVITY_TITLE,
                detail = null,
                encrypted = true,
            )
        }
        val defaultTitle = if (eventType == "approval") "待处理审批" else "Agent 提问"
        return LiveUpdateAlertFocus(
            deviceId = entry.deviceId,
            sessionId = entry.sessionId,
            eventType = eventType,
            title = LiveUpdatePrivacy.truncate(entry.title.trim().ifEmpty { defaultTitle }, LiveUpdatePrivacy.MAX_TITLE_LENGTH),
            detail = entry.detail?.trim()?.takeIf { it.isNotEmpty() }?.let { LiveUpdatePrivacy.truncate(it, LiveUpdatePrivacy.MAX_DETAIL_LENGTH) },
            encrypted = false,
        )
    }

    fun orderSessions(
        sessions: List<LiveUpdateSessionEntry>,
        pinnedDeviceId: String? = null,
        pinnedSessionId: String? = null,
        pinnedKeyOverride: String? = null,
        forceEncrypted: Boolean = false,
        maxVisible: Int = MAX_VISIBLE_ROWS,
    ): LiveUpdateMultiState {
        val pinnedKey: String? = when {
            !pinnedKeyOverride.isNullOrBlank() -> pinnedKeyOverride.trim()
            !pinnedDeviceId.isNullOrBlank() -> sessionKey(
                pinnedDeviceId,
                pinnedSessionId,
                encrypted = forceEncrypted || pinnedSessionId.isNullOrBlank(),
            )
            else -> null
        }

        val sanitized = sessions
            .filter { it.deviceId.isNotBlank() }
            .map { LiveUpdatePrivacy.sanitizeEntry(it, forceEncrypted = forceEncrypted) }

        val eligible = sanitized.filter { entry ->
            !entry.phase.isTerminal || (pinnedKey != null && entry.canonicalKey == pinnedKey)
        }

        // Deduplicate by canonical session key, preferring the higher-priority copy.
        val bestByKey = LinkedHashMap<String, LiveUpdateSessionEntry>()
        for (item in eligible) {
            val key = item.canonicalKey
            val existing = bestByKey[key]
            if (existing == null || compareEntries(item, existing, pinnedKey) < 0) {
                bestByKey[key] = item
            }
        }

        val ordered = bestByKey.values.sortedWith { a, b -> compareEntries(a, b, pinnedKey) }
        val cappedTracked = ordered.take(MAX_TRACKED_SESSIONS)
        val totalActive = bestByKey.size
        val visible = cappedTracked.take(maxOf(0, maxVisible))
        val overflow = maxOf(0, totalActive - visible.size)

        var alertFocus: LiveUpdateAlertFocus? = null
        if (pinnedKey != null && visible.isNotEmpty() && visible[0].canonicalKey == pinnedKey) {
            val candidate = cappedTracked.drop(1).firstOrNull { it.phase.isAttentionNeeded }
            if (candidate != null) {
                alertFocus = buildAlertFocus(candidate)
            }
        }

        return LiveUpdateMultiState(
            visibleSessions = visible,
            trackedSessions = cappedTracked,
            totalActiveCount = totalActive,
            overflowCount = overflow,
            alertFocus = alertFocus,
        )
    }

    /**
     * Merges a single incoming event into tracked sessions (1:1 aligned with `merge_live_activity_sessions`).
     * - Active events (`started`, `progress`, `approval`, `question`): upsert target session while keeping
     *   other sessions (e.g. pinned A and its progress) completely intact.
     * - Terminal events (`activity`, `error`, `interrupted`): remove ONLY the target session; emit `"update"`
     *   while other active sessions remain, and emit `"end"` ONLY when `remaining == 0`.
     */
    fun mergeEvent(
        trackedSessions: List<LiveUpdateSessionEntry>,
        event: LiveUpdateIncomingEvent,
        pinnedDeviceId: String? = null,
        pinnedSessionId: String? = null,
        forceEncrypted: Boolean = false,
    ): LiveUpdateMergeResult {
        val effectiveEventEncrypted = forceEncrypted || event.encrypted
        val effPinnedSessionId = if (forceEncrypted) null else pinnedSessionId?.trim()?.takeIf { it.isNotEmpty() }
        val effPinnedDeviceId = pinnedDeviceId?.trim()?.takeIf { it.isNotEmpty() }

        val byKey = LinkedHashMap<String, LiveUpdateSessionEntry>()
        for (row in trackedSessions) {
            if (row.deviceId.isBlank()) continue
            val clean = LiveUpdatePrivacy.sanitizeEntry(row, forceEncrypted = forceEncrypted)
            byKey[clean.canonicalKey] = clean
        }

        val targetKey = sessionKey(
            event.deviceId,
            if (effectiveEventEncrypted) null else event.sessionId,
            encrypted = effectiveEventEncrypted,
        )
        val normalizedEventType = event.eventType.trim().lowercase()

        if (normalizedEventType in setOf("activity", "error", "interrupted")) {
            byKey.remove(targetKey)
            var remainingPinnedDev = effPinnedDeviceId
            var remainingPinnedSess = effPinnedSessionId
            if (effPinnedDeviceId != null) {
                val pKey = sessionKey(
                    effPinnedDeviceId,
                    effPinnedSessionId,
                    encrypted = forceEncrypted || effPinnedSessionId.isNullOrBlank(),
                )
                if (pKey == targetKey) {
                    remainingPinnedDev = null
                    remainingPinnedSess = null
                }
            }
            val ordered = orderSessions(
                sessions = byKey.values.toList(),
                pinnedDeviceId = remainingPinnedDev,
                pinnedSessionId = remainingPinnedSess,
                forceEncrypted = forceEncrypted,
            )
            val isEmpty = ordered.totalActiveCount == 0
            return LiveUpdateMergeResult(
                state = ordered,
                lifecycleEvent = if (isEmpty) "end" else "update",
                isTerminalEmpty = isEmpty,
            )
        }

        val prev = byKey[targetKey]
        val newPhase = LiveUpdatePhase.fromEventType(normalizedEventType)
        val prevStarted = prev?.startedAtEpoch ?: 0.0
        val prevDone = prev?.todoDone ?: 0
        val prevTotal = prev?.todoTotal ?: 0

        val mergedEntry = if (effectiveEventEncrypted) {
            LiveUpdateSessionEntry(
                deviceId = event.deviceId,
                deviceName = event.deviceName.ifBlank { prev?.deviceName ?: "工作设备" },
                deviceColor = event.deviceColor ?: prev?.deviceColor,
                sessionId = null,
                agentId = null,
                agentName = null,
                title = LiveUpdatePrivacy.ENCRYPTED_LIVE_ACTIVITY_TITLE,
                detail = null,
                phase = newPhase,
                todoDone = 0,
                todoTotal = 0,
                startedAtEpoch = if (prevStarted > 0.0) prevStarted else event.nowEpoch,
                updatedAtEpoch = event.nowEpoch,
                lastOpenedAtEpoch = prev?.lastOpenedAtEpoch,
                encrypted = true,
            )
        } else {
            val (mergedDone, mergedTotal) = when {
                normalizedEventType == "started" -> 0 to 0
                event.todoTotal != null -> {
                    val total = maxOf(0, event.todoTotal)
                    val rawDone = event.todoDone ?: prevDone
                    val done = if (total > 0) rawDone.coerceIn(0, total) else 0
                    done to total
                }
                event.todoDone != null -> {
                    val done = maxOf(0, event.todoDone)
                    val total = maxOf(prevTotal, done)
                    done to total
                }
                else -> prevDone to prevTotal
            }
            val mergedTitle = event.title?.trim()?.takeIf { it.isNotEmpty() }
                ?: prev?.title?.trim()?.takeIf { it.isNotEmpty() }
                ?: "正在处理对话"
            val mergedDetail = event.detail?.trim()?.takeIf { it.isNotEmpty() }
                ?: if (normalizedEventType != "started") prev?.detail?.trim()?.takeIf { it.isNotEmpty() } else null
            LiveUpdateSessionEntry(
                deviceId = event.deviceId,
                deviceName = event.deviceName.ifBlank { prev?.deviceName ?: "工作设备" },
                deviceColor = event.deviceColor ?: prev?.deviceColor,
                sessionId = event.sessionId,
                agentId = event.agentId?.trim()?.takeIf { it.isNotEmpty() } ?: prev?.agentId,
                agentName = event.agentName?.trim()?.takeIf { it.isNotEmpty() } ?: prev?.agentName,
                title = mergedTitle,
                detail = mergedDetail,
                phase = newPhase,
                todoDone = mergedDone,
                todoTotal = mergedTotal,
                startedAtEpoch = if (prevStarted > 0.0) prevStarted else event.nowEpoch,
                updatedAtEpoch = event.nowEpoch,
                lastOpenedAtEpoch = prev?.lastOpenedAtEpoch,
                encrypted = false,
            )
        }

        val clean = LiveUpdatePrivacy.sanitizeEntry(mergedEntry, forceEncrypted = forceEncrypted)
        byKey[clean.canonicalKey] = clean

        val ordered = orderSessions(
            sessions = byKey.values.toList(),
            pinnedDeviceId = effPinnedDeviceId,
            pinnedSessionId = effPinnedSessionId,
            forceEncrypted = forceEncrypted,
        )
        return LiveUpdateMergeResult(
            state = ordered,
            lifecycleEvent = "update",
            isTerminalEmpty = false,
        )
    }

    private fun tierOf(entry: LiveUpdateSessionEntry, pinnedKey: String?): Int = when {
        pinnedKey != null && entry.canonicalKey == pinnedKey -> 0
        entry.phase == LiveUpdatePhase.WAITING_APPROVAL -> 1
        entry.phase == LiveUpdatePhase.WAITING_QUESTION -> 2
        entry.lastOpenedAtEpoch != null -> 3
        else -> 4
    }

    private fun primaryTimestampOf(entry: LiveUpdateSessionEntry, tier: Int): Double =
        if (tier == 3) entry.lastOpenedAtEpoch ?: entry.updatedAtEpoch else entry.updatedAtEpoch

    private fun compareEntries(
        a: LiveUpdateSessionEntry,
        b: LiveUpdateSessionEntry,
        pinnedKey: String?,
    ): Int {
        val tierA = tierOf(a, pinnedKey)
        val tierB = tierOf(b, pinnedKey)
        if (tierA != tierB) return tierA.compareTo(tierB)

        val tsA = primaryTimestampOf(a, tierA)
        val tsB = primaryTimestampOf(b, tierB)
        val primaryCmp = tsB.compareTo(tsA) // descending
        if (primaryCmp != 0) return primaryCmp

        val updCmp = b.updatedAtEpoch.compareTo(a.updatedAtEpoch) // descending
        if (updCmp != 0) return updCmp

        return a.canonicalKey.compareTo(b.canonicalKey) // ascending
    }
}

/** Legacy candidate/arbitrator preserved for backward compatibility with existing tests. */
data class LiveUpdateCandidate(
    val deviceId: String,
    val sessionId: String,
    val phase: LiveUpdatePhase,
    val updatedAtEpoch: Double,
    val isForegroundObserved: Boolean = false,
) {
    val key: String get() = "$deviceId:$sessionId"
}

object LiveUpdateArbitrator {
    fun selectPrimary(
        candidates: List<LiveUpdateCandidate>,
        pinnedKey: String? = null,
    ): LiveUpdateCandidate? {
        if (!pinnedKey.isNullOrEmpty()) {
            candidates.firstOrNull { it.key == pinnedKey }?.let { return it }
        }
        val active = candidates.filterNot { it.phase.isTerminal }
        if (active.isEmpty()) return null
        return active.maxWithOrNull(
            compareBy<LiveUpdateCandidate> { rank(it) }.thenBy { it.updatedAtEpoch },
        )
    }

    private fun rank(c: LiveUpdateCandidate): Int = when (c.phase) {
        LiveUpdatePhase.WAITING_APPROVAL -> 300 + if (c.isForegroundObserved) 10 else 0
        LiveUpdatePhase.WAITING_QUESTION -> 250 + if (c.isForegroundObserved) 10 else 0
        LiveUpdatePhase.RUNNING -> 200 + if (c.isForegroundObserved) 10 else 0
        LiveUpdatePhase.COMPLETED, LiveUpdatePhase.ERROR -> 100
    }
}
