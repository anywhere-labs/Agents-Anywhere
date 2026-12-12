package dev.agentsanywhere.v3.core.push

/**
 * Android Live Updates / Ongoing Notification models, strict E2EE redaction, priority arbitration,
 * and visible-content equivalence (ignoring `updatedAtEpoch` to eliminate update storms).
 *
 * 1:1 Kotlin port of iOS `LiveActivityModels.swift` adapted to Android Live Updates principles
 * (`mobile-v3-lessons-and-android-playbook.md` §5.3):
 * - Minimal icon-only compact state; NEVER display inaccurate stopwatch timers.
 * - Expanded view NEVER duplicates "正在运行" in both status chip and detail line.
 * - Encrypted devices strictly redact session ID, agent ID, title, and todo counts.
 */

enum class LiveUpdatePhase(val wire: String) {
    RUNNING("running"),
    WAITING_APPROVAL("waiting_approval"),
    COMPLETED("completed"),
    ERROR("error");

    val isTerminal: Boolean get() = this == COMPLETED || this == ERROR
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

object LiveUpdatePrivacy {
    const val MAX_TITLE_LENGTH = 80
    const val MAX_DETAIL_LENGTH = 100
    const val POST_COMPLETION_RETENTION_MS = 5 * 60 * 1000L

    fun truncate(raw: String, limit: Int): String {
        val cleaned = raw.replace("\r\n", " ").replace('\n', ' ').trim()
        return if (cleaned.length <= limit) cleaned else cleaned.take(maxOf(1, limit - 1)) + "…"
    }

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
                LiveUpdatePhase.WAITING_APPROVAL -> "有待处理的确认请求，轻点打开查看"
                LiveUpdatePhase.COMPLETED -> "对话已完成，轻点打开查看"
                LiveUpdatePhase.ERROR -> "对话运行遇到异常，轻点打开查看"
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
        val detailValue: String? = run {
            val cleaned = rawDetail?.trim().orEmpty()
            if (cleaned.isNotEmpty()) {
                // Never duplicate "正在运行" in both header status and detail line.
                if (phase == LiveUpdatePhase.RUNNING && cleaned in setOf("正在运行", "正在运行…", "正在运行...")) {
                    null
                } else {
                    truncate(cleaned, MAX_DETAIL_LENGTH)
                }
            } else {
                when (phase) {
                    LiveUpdatePhase.WAITING_APPROVAL -> "Agent 等待你的确认 · 轻点前往审批"
                    LiveUpdatePhase.COMPLETED -> if (todoTotal > 0) "全部 $todoTotal 项步骤已完成 · 轻点查看回复" else "回复已完成 · 轻点查看结果"
                    LiveUpdatePhase.ERROR -> "执行出错 · 轻点查看详情"
                    LiveUpdatePhase.RUNNING -> null
                }
            }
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
}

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
        LiveUpdatePhase.RUNNING -> 200 + if (c.isForegroundObserved) 10 else 0
        LiveUpdatePhase.COMPLETED, LiveUpdatePhase.ERROR -> 100
    }
}
