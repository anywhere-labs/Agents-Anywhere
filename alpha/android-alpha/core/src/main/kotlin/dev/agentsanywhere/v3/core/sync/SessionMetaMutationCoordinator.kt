/*
 * Lifecycle- and version-guarded coordinator for session metadata mutations (`renameSession`, `togglePinSession`)
 * and authoritative Watch reconciliation on Android.
 *
 * Invariants:
 * - Active conversation updates ALWAYS require BOTH `deviceId` AND `sessionId` (never `sessionId` alone),
 *   so renaming or pinning `(deviceA, S)` can never mutate an open `(deviceB, S)` conversation.
 * - Reuses `ProjectDeviceLifecycleToken` (`accountEpoch`, `accountScope`, `deviceGeneration`, device presence)
 *   AND tracks a per-device `connectionGeneration` bumped on disconnect / offline / removal plus a `resetEpoch`
 *   bumped on account / scope resets.
 * - Tracks monotonic per-`(deviceId, sessionId, field)` `requestSeq` AND authoritative `watchVersion`
 *   independently for `TITLE` and `PINNED`, so out-of-order late responses or responses from before a newer
 *   Watch update / device disconnect are ignored cleanly without clobbering newer state.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.merge.DeviceMergeState
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.WatchApplyResult
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonPrimitive

enum class SessionMetaField {
    TITLE,
    PINNED,
}

data class SessionTargetKey(
    val deviceId: String,
    val sessionId: String,
)

data class SessionMetaMutationToken(
    val deviceId: String,
    val sessionId: String,
    val field: SessionMetaField,
    val requestSeq: Long,
    val capturedWatchVersion: Long,
    val lifecycle: ProjectDeviceLifecycleToken,
    val connectionGeneration: Long,
    val resetEpoch: Long,
)

sealed interface SessionMetaMutationResult<out T> {
    data class Committed<T>(val value: T) : SessionMetaMutationResult<T>
    data object IgnoredStale : SessionMetaMutationResult<Nothing>
    data class Failed(val error: Throwable, val isCurrent: Boolean) : SessionMetaMutationResult<Nothing>
}

/**
 * Pure JVM, thread-safe coordinator guarding `renameSession`, `togglePinSession`, and live Watch
 * reconciliation against cross-device `sessionId` collisions, out-of-order RPC responses, newer
 * Watch updates, device disconnects/removals, and account switches.
 */
class SessionMetaMutationCoordinator(
    private val captureLifecycle: (deviceId: String) -> ProjectDeviceLifecycleToken,
    private val isLifecycleCurrent: (ProjectDeviceLifecycleToken) -> Boolean,
    private val getMergeState: () -> SessionMergeState,
    private val setMergeState: (SessionMergeState) -> Unit,
    private val activeConversationTarget: () -> SessionTargetKey?,
    private val getActiveSession: () -> AapSession?,
    private val setActiveSession: (AapSession?) -> Unit,
    private val onSliceMutated: (deviceId: String) -> Unit = {},
) {
    private data class FieldKey(
        val deviceId: String,
        val sessionId: String,
        val field: SessionMetaField,
    )

    private val lock = Any()
    private var resetEpoch: Long = 1L
    private val connectionGenerationByDevice = HashMap<String, Long>()
    private val requestSeqByField = HashMap<FieldKey, Long>()
    private val watchVersionByField = HashMap<FieldKey, Long>()

    /**
     * Synchronously captures a mutation token for `(deviceId, sessionId, field)` BEFORE launching
     * an async RPC so back-to-back mutations on the same target are strictly ordered even if their
     * coroutines are scheduled out of order.
     */
    fun beginMutation(
        deviceId: String,
        sessionId: String,
        field: SessionMetaField,
    ): SessionMetaMutationToken? {
        val lifecycle = captureLifecycle(deviceId)
        if (!isLifecycleCurrent(lifecycle)) return null
        return synchronized(lock) {
            val key = FieldKey(deviceId, sessionId, field)
            val nextSeq = (requestSeqByField[key] ?: 0L) + 1L
            requestSeqByField[key] = nextSeq
            val watchVersion = watchVersionByField[key] ?: 0L
            val connGen = connectionGenerationByDevice[deviceId] ?: 0L
            SessionMetaMutationToken(
                deviceId = deviceId,
                sessionId = sessionId,
                field = field,
                requestSeq = nextSeq,
                capturedWatchVersion = watchVersion,
                lifecycle = lifecycle,
                connectionGeneration = connGen,
                resetEpoch = resetEpoch,
            )
        }
    }

    /**
     * Returns `true` iff [token]'s account/device lifecycle, connection generation, per-field
     * request sequence, and authoritative watch version are all still current.
     */
    fun isTokenCurrent(token: SessionMetaMutationToken): Boolean {
        if (!isLifecycleCurrent(token.lifecycle)) return false
        return synchronized(lock) {
            if (token.resetEpoch != resetEpoch) return@synchronized false
            val currentConnGen = connectionGenerationByDevice[token.deviceId] ?: 0L
            if (token.connectionGeneration != currentConnGen) return@synchronized false
            val key = FieldKey(token.deviceId, token.sessionId, token.field)
            val latestSeq = requestSeqByField[key] ?: 0L
            if (token.requestSeq != latestSeq) return@synchronized false
            val currentWatchVersion = watchVersionByField[key] ?: 0L
            token.capturedWatchVersion == currentWatchVersion
        }
    }

    suspend fun renameSession(
        deviceId: String,
        sessionId: String,
        newTitle: String,
        performRpc: suspend () -> String?,
    ): SessionMetaMutationResult<String> {
        val trimmed = newTitle.trim()
        if (trimmed.isEmpty()) return SessionMetaMutationResult.IgnoredStale
        val token = beginMutation(deviceId, sessionId, SessionMetaField.TITLE)
            ?: return SessionMetaMutationResult.IgnoredStale
        return completeRenameMutation(token, trimmed, performRpc)
    }

    suspend fun completeRenameMutation(
        token: SessionMetaMutationToken,
        requestedTitle: String,
        performRpc: suspend () -> String?,
    ): SessionMetaMutationResult<String> {
        require(token.field == SessionMetaField.TITLE) { "Expected TITLE token" }
        val trimmed = requestedTitle.trim()
        if (trimmed.isEmpty()) return SessionMetaMutationResult.IgnoredStale
        return try {
            val serverTitle = performRpc()?.trim()?.takeIf { it.isNotEmpty() } ?: trimmed
            if (!isTokenCurrent(token)) {
                return SessionMetaMutationResult.IgnoredStale
            }
            setMergeState(
                SessionMerge.patchSessionMeta(
                    getMergeState(),
                    token.deviceId,
                    token.sessionId,
                    title = serverTitle,
                ),
            )
            patchActiveSessionIfExactMatch(
                deviceId = token.deviceId,
                sessionId = token.sessionId,
                title = serverTitle,
            )
            onSliceMutated(token.deviceId)
            SessionMetaMutationResult.Committed(serverTitle)
        } catch (err: Throwable) {
            if (err is CancellationException) throw err
            SessionMetaMutationResult.Failed(err, isCurrent = isTokenCurrent(token))
        }
    }

    suspend fun togglePinSession(
        deviceId: String,
        sessionId: String,
        pinned: Boolean,
        performRpc: suspend () -> Boolean?,
    ): SessionMetaMutationResult<Boolean> {
        val token = beginMutation(deviceId, sessionId, SessionMetaField.PINNED)
            ?: return SessionMetaMutationResult.IgnoredStale
        return completePinMutation(token, pinned, performRpc)
    }

    suspend fun completePinMutation(
        token: SessionMetaMutationToken,
        requestedPinned: Boolean,
        performRpc: suspend () -> Boolean?,
    ): SessionMetaMutationResult<Boolean> {
        require(token.field == SessionMetaField.PINNED) { "Expected PINNED token" }
        return try {
            val serverPinned = performRpc() ?: requestedPinned
            if (!isTokenCurrent(token)) {
                return SessionMetaMutationResult.IgnoredStale
            }
            setMergeState(
                SessionMerge.patchSessionMeta(
                    getMergeState(),
                    token.deviceId,
                    token.sessionId,
                    pinned = serverPinned,
                ),
            )
            patchActiveSessionIfExactMatch(
                deviceId = token.deviceId,
                sessionId = token.sessionId,
                pinned = serverPinned,
            )
            onSliceMutated(token.deviceId)
            SessionMetaMutationResult.Committed(serverPinned)
        } catch (err: Throwable) {
            if (err is CancellationException) throw err
            SessionMetaMutationResult.Failed(err, isCurrent = isTokenCurrent(token))
        }
    }

    /**
     * Applies a live `watch_sessions` event to `mergeState`, advances authoritative per-field
     * watch versions so older in-flight rename/pin responses cannot clobber Watch state, and
     * keeps `activeSession` title/pin aligned ONLY when BOTH `deviceId` and `sessionId` match.
     */
    fun applySessionsWatchEvent(
        deviceId: String,
        event: AapSessionsWatchEvent,
    ): WatchApplyResult {
        val prevMerge = getMergeState()
        val prevSlice = prevMerge.byDevice[deviceId]
        val res = SessionMerge.applyWatchEventTracked(prevMerge, deviceId, event)
        setMergeState(res.state)
        recordSessionsWatchVersions(deviceId, prevSlice, event)

        when (event.type) {
            "sessions_snapshot" -> {
                val activeTarget = activeConversationTarget()
                if (activeTarget != null && activeTarget.deviceId == deviceId) {
                    val matched = event.sessions.orEmpty().firstOrNull { it.id == activeTarget.sessionId }
                    if (matched != null) {
                        patchActiveSessionIfExactMatch(
                            deviceId = deviceId,
                            sessionId = matched.id,
                            title = matched.title,
                            pinned = matched.isPinned,
                        )
                    }
                }
            }

            "session_upsert" -> {
                val updated = event.session
                if (updated != null) {
                    val prevSession = prevSlice?.sessions?.firstOrNull { it.id == updated.id }
                    val titlePatch = if (prevSession == null || prevSession.title != updated.title) updated.title else null
                    val pinnedPatch = if (prevSession == null || prevSession.pinned != updated.isPinned) updated.isPinned else null
                    if (titlePatch != null || pinnedPatch != null) {
                        patchActiveSessionIfExactMatch(
                            deviceId = deviceId,
                            sessionId = updated.id,
                            title = titlePatch,
                            pinned = pinnedPatch,
                        )
                    }
                }
            }
        }
        return res
    }

    /**
     * Records an authoritative single-session watch update (`openAapSessionWatchStream` `env.session`)
     * for `(deviceId, next.id)` so late rename/pin responses from before this update are discarded.
     */
    fun recordActiveSessionWatchUpdate(
        deviceId: String,
        previous: AapSession?,
        next: AapSession,
        isSnapshot: Boolean,
    ) {
        val mergedSummary = if (previous == null) {
            getMergeState().byDevice[deviceId]?.sessions?.firstOrNull { it.id == next.id }
        } else {
            null
        }
        val knownTitle = previous?.title ?: mergedSummary?.title
        val knownPinned = previous?.isPinned ?: mergedSummary?.pinned
        val reconnectSnapshot = isSnapshot && previous != null

        val bumpTitle = reconnectSnapshot || knownTitle == null || knownTitle != next.title
        val bumpPinned = reconnectSnapshot || knownPinned == null || knownPinned != next.isPinned

        synchronized(lock) {
            if (bumpTitle) {
                bumpWatchVersionLocked(deviceId, next.id, SessionMetaField.TITLE)
            }
            if (bumpPinned) {
                bumpWatchVersionLocked(deviceId, next.id, SessionMetaField.PINNED)
            }
        }
    }

    /** Records an external authoritative local mutation (e.g. `hideSession` / `restoreSession` updating pin). */
    fun recordAuthoritativeFieldChange(
        deviceId: String,
        sessionId: String,
        field: SessionMetaField,
    ) = synchronized(lock) {
        bumpWatchVersionLocked(deviceId, sessionId, field)
    }

    /** Invalidates all in-flight session metadata mutations for [deviceId] after disconnect / offline / downgrade. */
    fun onDeviceDisconnected(deviceId: String) = synchronized(lock) {
        connectionGenerationByDevice[deviceId] = (connectionGenerationByDevice[deviceId] ?: 0L) + 1L
    }

    /** Invalidates in-flight mutations and prunes per-session tracking for a removed/unpaired [deviceId]. */
    fun onDeviceRemoved(deviceId: String) = synchronized(lock) {
        connectionGenerationByDevice[deviceId] = (connectionGenerationByDevice[deviceId] ?: 0L) + 1L
        pruneDeviceFieldsLocked(deviceId)
    }

    /** Invalidates and prunes tracking for any device not present in [retainedDeviceIds]. */
    fun retainDevices(retainedDeviceIds: Set<String>) = synchronized(lock) {
        val trackedDevices = HashSet<String>()
        trackedDevices.addAll(connectionGenerationByDevice.keys)
        requestSeqByField.keys.forEach { trackedDevices.add(it.deviceId) }
        watchVersionByField.keys.forEach { trackedDevices.add(it.deviceId) }
        for (devId in trackedDevices) {
            if (devId !in retainedDeviceIds) {
                connectionGenerationByDevice[devId] = (connectionGenerationByDevice[devId] ?: 0L) + 1L
                pruneDeviceFieldsLocked(devId)
            }
        }
    }

    /** Clears all tracked state and bumps [resetEpoch] on sign-out, account switch, or demo mode reset. */
    fun resetAll() = synchronized(lock) {
        resetEpoch += 1L
        connectionGenerationByDevice.clear()
        requestSeqByField.clear()
        watchVersionByField.clear()
    }

    // ── Internals ──

    private fun recordSessionsWatchVersions(
        deviceId: String,
        prevSlice: DeviceMergeState?,
        event: AapSessionsWatchEvent,
    ) = synchronized(lock) {
        when (event.type) {
            "sessions_snapshot" -> {
                val touchedSessionIds = HashSet<String>()
                for (session in event.sessions.orEmpty()) {
                    touchedSessionIds.add(session.id)
                }
                for (key in requestSeqByField.keys) {
                    if (key.deviceId == deviceId) touchedSessionIds.add(key.sessionId)
                }
                for (key in watchVersionByField.keys) {
                    if (key.deviceId == deviceId) touchedSessionIds.add(key.sessionId)
                }
                for (sid in touchedSessionIds) {
                    bumpWatchVersionLocked(deviceId, sid, SessionMetaField.TITLE)
                    bumpWatchVersionLocked(deviceId, sid, SessionMetaField.PINNED)
                }
            }

            "session_upsert" -> {
                val updated = event.session ?: return@synchronized
                val prevSession = prevSlice?.sessions?.firstOrNull { it.id == updated.id }
                if (prevSession == null || prevSession.title != updated.title) {
                    bumpWatchVersionLocked(deviceId, updated.id, SessionMetaField.TITLE)
                }
                if (prevSession == null || prevSession.pinned != updated.isPinned) {
                    bumpWatchVersionLocked(deviceId, updated.id, SessionMetaField.PINNED)
                }
            }

            "session_deleted" -> {
                val sid = event.sessionId ?: return@synchronized
                bumpWatchVersionLocked(deviceId, sid, SessionMetaField.TITLE)
                bumpWatchVersionLocked(deviceId, sid, SessionMetaField.PINNED)
            }
        }
    }

    private fun bumpWatchVersionLocked(
        deviceId: String,
        sessionId: String,
        field: SessionMetaField,
    ) {
        val key = FieldKey(deviceId, sessionId, field)
        watchVersionByField[key] = (watchVersionByField[key] ?: 0L) + 1L
    }

    private fun pruneDeviceFieldsLocked(deviceId: String) {
        requestSeqByField.keys.removeAll { it.deviceId == deviceId }
        watchVersionByField.keys.removeAll { it.deviceId == deviceId }
    }

    private fun patchActiveSessionIfExactMatch(
        deviceId: String,
        sessionId: String,
        title: String? = null,
        pinned: Boolean? = null,
    ) {
        val activeTarget = activeConversationTarget() ?: return
        if (activeTarget.deviceId != deviceId || activeTarget.sessionId != sessionId) return
        val current = getActiveSession() ?: return
        if (current.id != sessionId) return

        var next = current
        if (title != null && next.title != title) {
            next = next.copy(title = title)
        }
        if (pinned != null && next.isPinned != pinned) {
            val nextExt = (next.ext ?: emptyMap()) + ("aa/pinned" to JsonPrimitive(pinned))
            next = next.copy(ext = nextExt)
        }
        if (next !== current) {
            setActiveSession(next)
        }
    }
}
