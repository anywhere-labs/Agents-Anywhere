package dev.agentsanywhere.v3.core.merge

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.aap.AapPendingInteractionSummary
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
    @SerialName("last_actor_role") val lastActorRole: String? = null,
    @SerialName("last_actor_user_id") val lastActorUserId: String? = null,
    @SerialName("last_interrupted_at") val lastInterruptedAt: String? = null,
    @SerialName("pending_interactions") val pendingInteractions: List<AapPendingInteractionSummary> = emptyList(),
    @SerialName("project_root") val projectRoot: String? = null,
    @SerialName("project_name") val projectName: String? = null,
    @SerialName("updated_at") val updatedAt: String,
) {
    /** True when explicitly hidden by user (`archived`) or internally suppressed (`hidden`). */
    val isHiddenByMeta: Boolean get() = hidden || archived
    val projectCwd: String get() = SidebarTree.projectCwdOf(projectRoot?.takeIf { it.isNotBlank() } ?: cwd)
    val projectDisplayName: String get() = projectName?.takeIf { it.isNotBlank() } ?: SidebarTree.projectName(projectCwd)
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

/**
 * In-memory-only first-message title preview (PR #1074).
 * Intentionally NOT `@Serializable` and never written into [DeviceSessionSlicePayload] or offline cache.
 */
data class TitlePreview(
    val placeholder: String,
    val preview: String,
)

data class DeviceMergeState(
    val status: String,
    val stale: Boolean,
    val errorCode: String? = null,
    val errorMessage: String? = null,
    val projects: List<String> = emptyList(),
    val sessions: List<MergedSessionSummary> = emptyList(),
    val titlePreviews: Map<String, TitlePreview> = emptyMap(),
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
            lastActorRole = session.lastActorRole,
            lastActorUserId = session.lastActorUserId,
            lastInterruptedAt = session.lastInterruptedAt,
            pendingInteractions = session.pendingInteractions,
            projectRoot = session.projectRoot,
            projectName = session.projectName,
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

    private fun retainTitlePreviews(
        prev: DeviceMergeState?,
        sessions: List<MergedSessionSummary>,
    ): Map<String, TitlePreview> {
        val existing = prev?.titlePreviews
        if (existing.isNullOrEmpty()) return emptyMap()
        val retained = LinkedHashMap<String, TitlePreview>()
        for (session in sessions) {
            val entry = existing[session.id]
            if (entry != null && session.title == entry.placeholder) {
                retained[session.id] = entry
            }
        }
        return retained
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
            titlePreviews = prev?.titlePreviews.orEmpty(),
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
                        titlePreviews = prev?.titlePreviews.orEmpty(),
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
            val normalizedSessions = result.value.sessions.map(::normalize)
            return SessionMergeState(
                byDevice = state.byDevice + (
                    deviceId to DeviceMergeState(
                        status = "ok",
                        stale = false,
                        projects = result.value.projects.toList(),
                        sessions = normalizedSessions,
                        titlePreviews = retainTitlePreviews(prev, normalizedSessions),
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
                    titlePreviews = prev?.titlePreviews.orEmpty(),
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
            titlePreviews = retainTitlePreviews(prev, nextSessions),
        )
        val changed = prev == null ||
            prev.projects != nextDeviceState.projects ||
            prev.sessions != nextDeviceState.sessions ||
            prev.titlePreviews != nextDeviceState.titlePreviews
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

    /**
     * Immediately inserts a newly created session at the head of its device slice (0-frame sidebar latency).
     * When [summary.title] is still an adapter placeholder and no live real title arrived before `create`
     * returned, records [previewTitle] in memory-only `titlePreviews` until the Agent replaces the placeholder.
     */
    fun prependSession(
        state: SessionMergeState,
        summary: MergedSessionSummary,
        previewTitle: String? = null,
    ): SessionMergeState {
        var next = normalize(summary)
        val prev = state.byDevice[next.deviceId]
        val base = prev?.sessions.orEmpty()
        val titlePreviews = prev?.titlePreviews.orEmpty().toMutableMap()
        titlePreviews.remove(next.id)
        val cleanPreview = previewTitle?.takeIf { it.isNotEmpty() }
        if (SessionTitles.isInitialTitle(next.title)) {
            // A fast agent can publish its real title via watch_sessions before the create RPC returns.
            val known = base.firstOrNull { it.id == next.id }
            if (known != null && !SessionTitles.isInitialTitle(known.title)) {
                next = next.copy(title = known.title)
            } else if (cleanPreview != null) {
                titlePreviews[next.id] = TitlePreview(placeholder = next.title, preview = cleanPreview)
            }
        }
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
                    titlePreviews = titlePreviews,
                )
            ),
        )
    }

    /** Optimistically patches `archived` / `pinned` / `title` / `unread` / `sortKey` / `updatedAt` metadata for a single conversation in memory. */
    fun patchSessionMeta(
        state: SessionMergeState,
        deviceId: String,
        sessionId: String,
        archived: Boolean? = null,
        pinned: Boolean? = null,
        title: String? = null,
        unread: Boolean? = null,
        sortKey: String? = null,
        updatedAt: String? = null,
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
            sortKey = sortKey ?: current.sortKey,
            updatedAt = updatedAt ?: current.updatedAt,
        )
        if (patched == current) return state
        val updated = prev.sessions.toMutableList().apply { this[idx] = patched }
        val nextPreviews = retainTitlePreviews(prev, updated)
        return state.copy(
            byDevice = state.byDevice + (deviceId to prev.copy(sessions = updated, titlePreviews = nextPreviews)),
        )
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
    ): List<MergedSessionSummary> {
        val raw = ArrayList<MergedSessionSummary>()
        for (slice in state.byDevice.values) {
            if (slice.titlePreviews.isEmpty()) {
                raw.addAll(slice.sessions)
            } else {
                for (session in slice.sessions) {
                    val preview = slice.titlePreviews[session.id]?.preview
                    raw.add(if (preview != null) session.copy(title = preview) else session)
                }
            }
        }
        if (raw.size <= 1) return raw
        // Pre-parse RFC-3339 timestamps ONCE in O(N) instead of O(N log N) inside TimSort comparator
        // (eliminates thousands of `Instant.parse` calls on the main thread during startup & watch updates!).
        val indexed = Array(raw.size) { i ->
            val s = raw[i]
            IndexedMergedSession(s, parseInstantEpochMillisFast(s.updatedAt))
        }
        java.util.Arrays.sort(indexed) { a, b ->
            val sa = a.session
            val sb = b.session
            if (sa.pinned != sb.pinned) return@sort if (sa.pinned) -1 else 1
            val useManualKey = (sortMode == SessionSortMode.MANUAL) || sa.pinned
            if (useManualKey) {
                val lk = sa.sortKey.orEmpty()
                val rk = sb.sortKey.orEmpty()
                if (lk.isNotEmpty() && rk.isNotEmpty() && lk != rk) {
                    return@sort lk.compareTo(rk)
                }
                if (lk.isNotEmpty() && rk.isEmpty()) return@sort -1
                if (lk.isEmpty() && rk.isNotEmpty()) return@sort 1
            }
            val ta = a.epochMillis
            val tb = b.epochMillis
            if (ta != Long.MIN_VALUE && tb != Long.MIN_VALUE && ta != tb) {
                return@sort tb.compareTo(ta)
            }
            val isoCmp = sb.updatedAt.compareTo(sa.updatedAt)
            if (isoCmp != 0) return@sort isoCmp
            val devCmp = sa.deviceId.compareTo(sb.deviceId)
            if (devCmp != 0) return@sort devCmp
            sa.id.compareTo(sb.id)
        }
        return ArrayList<MergedSessionSummary>(indexed.size).apply {
            for (entry in indexed) add(entry.session)
        }
    }

    private class IndexedMergedSession(
        val session: MergedSessionSummary,
        val epochMillis: Long,
    )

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

    /**
     * Zero-allocation fast parser for standard RFC-3339 instants (`YYYY-MM-DDTHH:MM:SS[.frac](Z|+HH:MM|-HH:MM)`),
     * falling back to `Instant.parse` only for non-standard inputs. Returns [Long.MIN_VALUE] if unparseable.
     */
    private fun parseInstantEpochMillisFast(raw: String): Long {
        val n = raw.length
        if (n >= 20 && raw[4] == '-' && raw[7] == '-' && (raw[10] == 'T' || raw[10] == 't') && raw[13] == ':' && raw[16] == ':') {
            val year = parseDigits(raw, 0, 4)
            val month = parseDigits(raw, 5, 2)
            val day = parseDigits(raw, 8, 2)
            val hour = parseDigits(raw, 11, 2)
            val minute = parseDigits(raw, 14, 2)
            val second = parseDigits(raw, 17, 2)
            if (year >= 0 && month in 1..12 && day in 1..31 && hour in 0..23 && minute in 0..59 && second in 0..59) {
                var idx = 19
                var millis = 0
                if (idx < n && raw[idx] == '.') {
                    idx++
                    var scale = 100
                    var fracDigits = 0
                    while (idx < n) {
                        val d = raw[idx] - '0'
                        if (d !in 0..9) break
                        if (scale > 0) {
                            millis += d * scale
                            scale /= 10
                        }
                        fracDigits++
                        idx++
                    }
                    if (fracDigits == 0) idx = -1
                }
                if (idx in 19 until n) {
                    val tzChar = raw[idx]
                    var tzOffsetSeconds = Int.MIN_VALUE
                    if ((tzChar == 'Z' || tzChar == 'z') && idx + 1 == n) {
                        tzOffsetSeconds = 0
                    } else if ((tzChar == '+' || tzChar == '-') && idx + 6 == n && raw[idx + 3] == ':') {
                        val offH = parseDigits(raw, idx + 1, 2)
                        val offM = parseDigits(raw, idx + 4, 2)
                        if (offH in 0..18 && offM in 0..59) {
                            val sign = if (tzChar == '+') 1 else -1
                            tzOffsetSeconds = sign * (offH * 3600 + offM * 60)
                        }
                    }
                    if (tzOffsetSeconds != Int.MIN_VALUE) {
                        val epochDays = daysFromCivil(year, month, day)
                        val epochSeconds = epochDays * 86_400L + hour * 3600L + minute * 60L + second - tzOffsetSeconds
                        return epochSeconds * 1000L + millis
                    }
                }
            }
        }
        return runCatching { Instant.parse(raw).toEpochMilli() }.getOrDefault(Long.MIN_VALUE)
    }

    private fun parseDigits(s: String, start: Int, len: Int): Int {
        var acc = 0
        for (i in start until start + len) {
            val d = s[i] - '0'
            if (d !in 0..9) return -1
            acc = acc * 10 + d
        }
        return acc
    }

    /** Howard Hinnant's branchless civil-date to Unix epoch-day conversion (exact for Gregorian calendar). */
    private fun daysFromCivil(yRaw: Int, m: Int, d: Int): Long {
        val y = (if (m <= 2) yRaw - 1 else yRaw).toLong()
        val era = (if (y >= 0) y else y - 399) / 400
        val yoe = y - era * 400
        val mp = m + (if (m > 2) -3 else 9)
        val doy = (153 * mp + 2) / 5 + d - 1
        val doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }
}
