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
 * `contracts/aa-v3/session-merge-vectors.json` and mirrored from `web-v3/lib/mesh/session-merge.ts`.
 */

enum class MergeEventSource {
    CONTROL_PLANE,
    CLIENT_TUNNEL,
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
    @SerialName("updated_at") val updatedAt: String,
)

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
            agent = session.agent.id,
            deviceId = deviceId,
            cwd = session.cwd.orEmpty(),
            state = mappedState,
            unread = session.isUnread,
            pinned = session.isPinned,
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
        return SessionMergeState(byDevice = byDevice)
    }

    fun removeDevice(state: SessionMergeState, deviceId: String): SessionMergeState {
        if (deviceId !in state.byDevice) return state
        return SessionMergeState(byDevice = state.byDevice - deviceId)
    }

    fun retainDevices(state: SessionMergeState, validDeviceIds: Set<String>): SessionMergeState {
        val filtered = state.byDevice.filterKeys { it in validDeviceIds }
        return if (filtered.size == state.byDevice.size) state else SessionMergeState(byDevice = filtered)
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
            return SessionMergeState(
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
            return SessionMergeState(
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
            return SessionMergeState(
                byDevice = state.byDevice + (
                    deviceId to DeviceMergeState(
                        status = "ok",
                        stale = false,
                        projects = result.value.projects.toList(),
                        sessions = result.value.sessions.map(::normalize),
                    )
                ),
            )
        }

        // Rule 3: Non-ok (`offline`, `timeout`, `error`, or client-side `encrypted`) preserves cached sessions as stale.
        return SessionMergeState(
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

    /** Applies a live `aap.v1.Sessions/watch_sessions` event for one device. */
    fun applyWatchEvent(
        state: SessionMergeState,
        deviceId: String,
        event: AapSessionsWatchEvent,
    ): SessionMergeState {
        val prev = state.byDevice[deviceId]
        val base = prev?.sessions.orEmpty()
        val sessions = when (event.type) {
            "sessions_snapshot" -> event.sessions.orEmpty().map { fromAapSession(deviceId, it) }
            "session_deleted" -> base.filterNot { it.id == event.sessionId }
            else -> {
                val updated = event.session?.let { fromAapSession(deviceId, it) } ?: return state
                if (base.any { it.id == updated.id }) {
                    base.map { if (it.id == updated.id) updated else it }
                } else {
                    listOf(updated) + base
                }
            }
        }
        return SessionMergeState(
            byDevice = state.byDevice + (
                deviceId to DeviceMergeState(
                    status = "ok",
                    stale = false,
                    projects = prev?.projects.orEmpty(),
                    sessions = sessions,
                )
            ),
        )
    }

    fun prependSession(state: SessionMergeState, summary: MergedSessionSummary): SessionMergeState {
        val next = normalize(summary.copy(pinned = false))
        val prev = state.byDevice[next.deviceId]
        val base = prev?.sessions.orEmpty()
        val existingProjects = prev?.projects.orEmpty()
        val projects = if (next.cwd.isNotBlank() && next.cwd !in existingProjects) {
            existingProjects + next.cwd
        } else {
            existingProjects
        }
        return SessionMergeState(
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

    /**
     * Rule 5 global sort:
     *   1. `pinned == true` before `pinned == false`
     *   2. `updated_at` descending (RFC 3339 instant; ASCII fallback)
     *   3. `device_id` ascending (ASCII)
     *   4. `id` ascending (ASCII)
     */
    fun mergedSessions(state: SessionMergeState): List<MergedSessionSummary> =
        state.byDevice.values
            .flatMap { it.sessions }
            .sortedWith { a, b ->
                if (a.pinned != b.pinned) return@sortedWith if (a.pinned) -1 else 1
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
