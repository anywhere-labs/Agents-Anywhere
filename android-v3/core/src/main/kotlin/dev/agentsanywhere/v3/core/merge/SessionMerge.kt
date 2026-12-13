package dev.agentsanywhere.v3.core.merge

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.str
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

/**
 * Cross-client multi-device session merger strictly implementing all 5 rules verified against
 * `contracts/aa-v3/session-merge-vectors.json` plus live `watch_sessions`, `prependSession`,
 * unified hide/recovery `patchSessionMeta`, and `recent` vs `manual` sorting (aligned with
 * `web-v3/lib/mesh/session-merge.ts` and iOS `e868433ff`).
 */

enum class MergeEventSource {
    CONTROL_PLANE,
    CLIENT_TUNNEL,
}

enum class SessionSortMode(val wire: String) {
    RECENT("recent"),
    MANUAL("manual");

    companion object {
        fun fromWire(raw: String?): SessionSortMode =
            if (raw.equals("manual", ignoreCase = true)) MANUAL else RECENT
    }
}

@Serializable
data class MergedSessionSummary(
    val id: String,
    val title: String,
    val agent: String,
    @SerialName("device_id") val deviceId: String,
    val cwd: String = "",
    val state: String = "idle",
    val unread: Boolean = false,
    val pinned: Boolean = false,
    val archived: Boolean = false,
    val hidden: Boolean = false,
    @SerialName("sort_key") val sortKey: String? = null,
    @SerialName("updated_at") val updatedAt: String,
) {
    /** True when explicitly hidden by user (`archived`) or internally suppressed (`hidden`). */
    val isHiddenByMeta: Boolean get() = hidden || archived
}

@Serializable
data class DeviceSessionSlicePayload(
    val projects: List<String> = emptyList(),
    val sessions: List<MergedSessionSummary> = emptyList(),
)

@Serializable
data class MergeDeviceError(
    val code: String,
    val message: String,
)

@Serializable
data class MergeDeviceResult(
    @SerialName("device_id") val deviceId: String,
    val status: String, // "ok" | "offline" | "timeout" | "error" | "encrypted"
    val value: DeviceSessionSlicePayload? = null,
    val error: MergeDeviceError? = null,
)

data class DeviceMergeState(
    val status: String,
    val stale: Boolean,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val projects: List<String> = emptyList(),
    val sessions: List<MergedSessionSummary> = emptyList(),
)

data class SessionMergeState(
    val byDevice: Map<String, DeviceMergeState> = emptyMap(),
    val liveTunnelDevices: Set<String> = emptySet(),
) {
    fun hasLiveTunnelSlice(deviceId: String): Boolean =
        deviceId in liveTunnelDevices && deviceId in byDevice
}

data class WatchApplyResult(
    val state: SessionMergeState,
    val changed: Boolean,
)

data class MergedProject(
    val deviceId: String,
    val cwd: String,
    val name: String,
)

object SessionMerge {
    private val pythonAgentIdRegex = Regex("""['"]id['"]\s*:\s*['"]([^'"]+)['"]""")

    fun normalizeSessionAgentId(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.startsWith("{")) {
            runCatching {
                val parsed = AAJson.parseToJsonElement(trimmed).asObj?.get("id").str
                if (!parsed.isNullOrEmpty()) return parsed
            }
            pythonAgentIdRegex.find(trimmed)?.groupValues?.getOrNull(1)?.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return raw
    }

    private fun normalize(summary: MergedSessionSummary): MergedSessionSummary {
        val normalizedAgent = normalizeSessionAgentId(summary.agent)
        return if (normalizedAgent == summary.agent) summary else summary.copy(agent = normalizedAgent)
    }

    fun fromAapSession(deviceId: String, session: AapSession): MergedSessionSummary {
        val mappedState = when (session.status) {
            "waiting_interaction" -> "waiting"
            else -> session.status
        }
        return MergedSessionSummary(
            id = session.id,
            title = session.title,
            agent = normalizeSessionAgentId(session.agent.id),
            deviceId = deviceId,
            cwd = session.cwd.orEmpty(),
            state = mappedState,
            unread = session.isUnread,
            pinned = session.isPinned,
            archived = session.isArchived,
            hidden = session.isHidden,
            sortKey = session.sortKey,
            updatedAt = session.updatedAt,
        )
    }

    fun createState(initialCache: Map<String, DeviceSessionSlicePayload> = emptyMap()): SessionMergeState {
        val byDevice = initialCache.mapValues { (_, payload) ->
            DeviceMergeState(
                status = "offline",
                stale = true,
                projects = payload.projects.toList(),
                sessions = payload.sessions.map(::normalize),
            )
        }
        return SessionMergeState(byDevice = byDevice, liveTunnelDevices = emptySet())
    }

    fun removeDevice(state: SessionMergeState, deviceId: String): SessionMergeState {
        if (deviceId !in state.byDevice && deviceId !in state.liveTunnelDevices) return state
        return SessionMergeState(
            byDevice = state.byDevice - deviceId,
            liveTunnelDevices = state.liveTunnelDevices - deviceId,
        )
    }

    /**
     * Marks [deviceId]'s slice `offline` & `stale = true` while preserving cached sessions/projects
     * read-only and removing [deviceId] from [SessionMergeState.liveTunnelDevices].
     */
    fun markDeviceOffline(state: SessionMergeState, deviceId: String): SessionMergeState {
        val prev = state.byDevice[deviceId]
        val nextSlice = DeviceMergeState(
            status = "offline",
            stale = true,
            errorCode = null,
            errorMessage = null,
            projects = prev?.projects.orEmpty(),
            sessions = prev?.sessions.orEmpty(),
        )
        return SessionMergeState(
            byDevice = state.byDevice + (deviceId to nextSlice),
            liveTunnelDevices = state.liveTunnelDevices - deviceId,
        )
    }

    fun retainDevices(state: SessionMergeState, validDeviceIds: Set<String>): SessionMergeState {
        val filtered = state.byDevice.filterKeys { it in validDeviceIds }
        val filteredLive = state.liveTunnelDevices.intersect(validDeviceIds)
        return if (filtered.size == state.byDevice.size && filteredLive.size == state.liveTunnelDevices.size) {
            state
        } else {
            SessionMergeState(byDevice = filtered, liveTunnelDevices = filteredLive)
        }
    }

    /**
     * Pure & immutable reducer applying one control-plane fanout result or encrypted-device client-tunnel result.
     */
    fun applyEvent(
        state: SessionMergeState,
        source: MergeEventSource,
        result: MergeDeviceResult,
        localE2eeDevices: Set<String>,
    ): SessionMergeState {
        val deviceId = result.deviceId
        val prev = state.byDevice[deviceId]
        val isLocallyLocked = deviceId in localE2eeDevices

        // Rule 4: Locally pinned E2EE device NEVER accepts plaintext control-plane results.
        if (source == MergeEventSource.CONTROL_PLANE && isLocallyLocked && result.status == "ok") {
            return state.copy(
                byDevice = state.byDevice + (
                    deviceId to DeviceMergeState(
                        status = "error",
                        stale = true,
                        errorCode = "e2e_required_locally",
                        errorMessage = "This device is locally locked to end-to-end encryption.",
                        projects = prev?.projects.orEmpty(),
                        sessions = prev?.sessions.orEmpty(),
                    )
                ),
            )
        }

        // Rule 2: Control-plane `status: "encrypted"` marker must NEVER wipe client-side tunnel data or cache.
        if (source == MergeEventSource.CONTROL_PLANE && result.status == "encrypted") {
            if (prev != null) return state
            return state.copy(
                byDevice = state.byDevice + (
                    deviceId to DeviceMergeState(
                        status = "encrypted",
                        stale = true,
                        projects = emptyList(),
                        sessions = emptyList(),
                    )
                ),
            )
        }

        // Rule 1: `status: "ok"` replaces the entire device slice (sessions + projects).
        if (result.status == "ok" && result.value != null) {
            val nextLive = if (source == MergeEventSource.CLIENT_TUNNEL) {
                state.liveTunnelDevices + deviceId
            } else {
                state.liveTunnelDevices
            }
            return SessionMergeState(
                byDevice = state.byDevice + (
                    deviceId to DeviceMergeState(
                        status = "ok",
                        stale = false,
                        projects = result.value.projects.toList(),
                        sessions = result.value.sessions.map(::normalize),
                    )
                ),
                liveTunnelDevices = nextLive,
            )
        }

        // Rule 3: Non-ok (`offline`, `timeout`, `error`, or client-side `encrypted`) preserves cached sessions as stale.
        return state.copy(
            byDevice = state.byDevice + (
                deviceId to DeviceMergeState(
                    status = result.status,
                    stale = true,
                    errorCode = result.error?.code,
                    errorMessage = result.error?.message,
                    projects = prev?.projects.orEmpty(),
                    sessions = prev?.sessions.orEmpty(),
                )
            ),
        )
    }

    /**
     * 1:1 port of `applyDeviceSessionsWatchEvent` / iOS `SessionMerger.applyWatchEvent` (`e868433ff`):
     * applies `sessions_snapshot` / `session_upsert` / `session_deleted` directly to [deviceId]'s slice
     * and returns `changed = false` when the resulting slice is structurally identical (preventing redundant UI churn).
     */
    fun applyWatchEventTracked(
        state: SessionMergeState,
        deviceId: String,
        event: AapSessionsWatchEvent,
    ): WatchApplyResult {
        val prev = state.byDevice[deviceId]
        val prevSessions = prev?.sessions.orEmpty()
        var nextProjects = prev?.projects.orEmpty()
        val nextSessions: List<MergedSessionSummary> = when (event.type) {
            "sessions_snapshot" -> {
                val mapped = event.sessions.orEmpty().map { fromAapSession(deviceId, it) }
                nextProjects = mapped.mapNotNull { it.cwd.takeIf(String::isNotBlank) }.distinct().sorted()
                mapped
            }
            "session_upsert" -> {
                val updated = event.session?.let { fromAapSession(deviceId, it) }
                    ?: return WatchApplyResult(state, changed = false)
                if (updated.cwd.isNotBlank() && updated.cwd !in nextProjects) {
                    nextProjects = (nextProjects + updated.cwd).sorted()
                }
                if (prevSessions.any { it.id == updated.id }) {
                    prevSessions.map { if (it.id == updated.id) updated else it }
                } else {
                    listOf(updated) + prevSessions
                }
            }
            "session_deleted" -> {
                val sid = event.sessionId ?: return WatchApplyResult(state, changed = false)
                prevSessions.filterNot { it.id == sid }
            }
            else -> return WatchApplyResult(state, changed = false)
        }

        val nextDeviceState = DeviceMergeState(
            status = "ok",
            stale = false,
            projects = nextProjects,
            sessions = nextSessions,
        )
        val changed = prev == null || prev.projects != nextDeviceState.projects || prev.sessions != nextDeviceState.sessions
        val nextState = SessionMergeState(
            byDevice = state.byDevice + (deviceId to nextDeviceState),
            liveTunnelDevices = state.liveTunnelDevices + deviceId,
        )
        return WatchApplyResult(nextState, changed)
    }

    /** Convenience overload matching existing callers/tests. */
    fun applyWatchEvent(
        state: SessionMergeState,
        deviceId: String,
        event: AapSessionsWatchEvent,
    ): SessionMergeState = applyWatchEventTracked(state, deviceId, event).state

    /** Immediately inserts a newly created session at the head of its device slice (0-frame sidebar latency). */
    fun prependSession(state: SessionMergeState, summary: MergedSessionSummary): SessionMergeState {
        val next = normalize(summary)
        val prev = state.byDevice[next.deviceId]
        val base = prev?.sessions.orEmpty()
        val existingProjects = prev?.projects.orEmpty()
        val projects = if (next.cwd.isNotBlank() && next.cwd !in existingProjects) {
            (existingProjects + next.cwd).sorted()
        } else {
            existingProjects
        }
        return state.copy(
            byDevice = state.byDevice + (
                next.deviceId to DeviceMergeState(
                    status = prev?.status ?: "ok",
                    stale = prev?.stale ?: false,
                    errorCode = prev?.errorCode,
                    errorMessage = prev?.errorMessage,
                    projects = projects,
                    sessions = listOf(next) + base.filterNot { it.id == next.id },
                )
            ),
        )
    }

    /** Optimistically patches `archived` / `pinned` / `title` / `unread` metadata for a single conversation in memory. */
    fun patchSessionMeta(
        state: SessionMergeState,
        deviceId: String,
        sessionId: String,
        archived: Boolean? = null,
        pinned: Boolean? = null,
        title: String? = null,
        unread: Boolean? = null,
    ): SessionMergeState {
        val prev = state.byDevice[deviceId] ?: return state
        val idx = prev.sessions.indexOfFirst { it.id == sessionId }
        if (idx < 0) return state
        val current = prev.sessions[idx]
        val patched = current.copy(
            archived = archived ?: current.archived,
            pinned = pinned ?: current.pinned,
            title = title ?: current.title,
            unread = unread ?: current.unread,
        )
        if (patched == current) return state
        val updated = prev.sessions.toMutableList().apply { this[idx] = patched }
        return state.copy(byDevice = state.byDevice + (deviceId to prev.copy(sessions = updated)))
    }

    /** Optimistically bumps `updatedAt` on a single conversation in memory. */
    fun touchSession(
        state: SessionMergeState,
        deviceId: String,
        sessionId: String,
        updatedAt: String,
    ): SessionMergeState {
        val prev = state.byDevice[deviceId] ?: return state
        val idx = prev.sessions.indexOfFirst { it.id == sessionId }
        if (idx < 0) return state
        val updated = prev.sessions.toMutableList().apply {
            this[idx] = this[idx].copy(updatedAt = updatedAt)
        }
        return state.copy(byDevice = state.byDevice + (deviceId to prev.copy(sessions = updated)))
    }

    /**
     * Rule 5 global sort (`recent` vs `manual`):
     *   1. `pinned == true` before `pinned == false`
     *   2. `sort_key` ascending when `manual` mode or pinned (if both non-null and distinct)
     *   3. `updated_at` descending (RFC 3339 instant; ASCII fallback)
     *   4. `device_id` ascending (ASCII)
     *   5. `id` ascending (ASCII)
     */
    fun mergedSessions(
        state: SessionMergeState,
        sortMode: SessionSortMode = SessionSortMode.RECENT,
    ): List<MergedSessionSummary> =
        state.byDevice.values
            .flatMap { it.sessions }
            .sortedWith { a, b ->
                if (a.pinned != b.pinned) return@sortedWith if (a.pinned) -1 else 1
                val useManualKey = (sortMode == SessionSortMode.MANUAL) || a.pinned
                if (useManualKey && !a.sortKey.isNullOrEmpty() && !b.sortKey.isNullOrEmpty() && a.sortKey != b.sortKey) {
                    return@sortedWith a.sortKey.compareTo(b.sortKey)
                }
                val ta = parseInstantEpochMillis(a.updatedAt)
                val tb = parseInstantEpochMillis(b.updatedAt)
                if (ta != null && tb != null && ta != tb) {
                    return@sortedWith tb.compareTo(ta)
                }
                val isoCmp = b.updatedAt.compareTo(a.updatedAt)
                if (isoCmp != 0) return@sortedWith isoCmp
                val devCmp = a.deviceId.compareTo(b.deviceId)
                if (devCmp != 0) return@sortedWith devCmp
                a.id.compareTo(b.id)
            }

    fun mergedProjects(state: SessionMergeState): List<MergedProject> {
        val seen = HashSet<String>()
        val out = mutableListOf<MergedProject>()
        for ((deviceId, slice) in state.byDevice) {
            for (cwd in slice.projects) {
                val key = "$deviceId::$cwd"
                if (seen.add(key)) {
                    val name = cwd.split('/', '\\').lastOrNull { it.isNotEmpty() } ?: cwd
                    out.add(MergedProject(deviceId = deviceId, cwd = cwd, name = name))
                }
            }
        }
        return out.sortedWith(compareBy<MergedProject> { it.name }.thenBy { it.deviceId })
    }

    private fun parseInstantEpochMillis(raw: String): Long? =
        runCatching { Instant.parse(raw).toEpochMilli() }.getOrNull()
}
