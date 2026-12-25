package dev.agentsanywhere.v3

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.sync.DeviceProjectMutationCoordinator
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.SessionMetaField
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationCoordinator
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationResult
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression tests for P2-3: Android rename / pin races across devices with colliding `sessionId`,
 * out-of-order concurrent mutations, authoritative Watch updates, and device/account lifecycle resets.
 */
class SessionMetaMutationCoordinatorTest {

    private class Harness(
        initialAccount: String = "acct-1",
        initialDevices: Set<String> = setOf("dev-a", "dev-b"),
    ) {
        var accountScope: String = initialAccount
        val presentDevices = initialDevices.toMutableSet()
        val projectsStore = DeviceProjectsStore(initialAccount)
        val projectMutations = DeviceProjectMutationCoordinator(
            store = projectsStore,
            currentAccountScope = { accountScope },
            isDevicePresent = { it in presentDevices },
            onSnapshotChanged = {},
        )
        var mergeState: SessionMergeState = SessionMerge.createState()
        var destination: PrimaryDestination = PrimaryDestination.NewSession()
        var activeSession: AapSession? = null
        val persistedDevices = mutableListOf<String>()

        val coordinator = SessionMetaMutationCoordinator(
            captureLifecycle = { devId -> projectMutations.captureLifecycle(devId) },
            isLifecycleCurrent = { lifecycle -> projectMutations.isLifecycleCurrent(lifecycle) },
            getMergeState = { mergeState },
            setMergeState = { next -> mergeState = next },
            activeConversationTarget = { destination.asSessionTargetKey() },
            getActiveSession = { activeSession },
            setActiveSession = { next -> activeSession = next },
            onSliceMutated = { devId -> persistedDevices.add(devId) },
        )

        fun seedSession(
            deviceId: String,
            sessionId: String,
            title: String,
            pinned: Boolean = false,
            state: String = "idle",
        ) {
            val existing = mergeState.byDevice[deviceId]?.sessions.orEmpty().filterNot { it.id == sessionId }
            val summary = MergedSessionSummary(
                id = sessionId,
                title = title,
                agent = "codex",
                deviceId = deviceId,
                cwd = "/work",
                state = state,
                pinned = pinned,
                updatedAt = "2026-12-21T10:00:00Z",
            )
            mergeState = SessionMerge.applyEvent(
                mergeState,
                MergeEventSource.CLIENT_TUNNEL,
                MergeDeviceResult(
                    deviceId = deviceId,
                    status = "ok",
                    value = DeviceSessionSlicePayload(
                        projects = listOf("/work"),
                        sessions = existing + summary,
                    ),
                ),
                emptySet(),
            )
        }

        fun openConversation(deviceId: String, sessionId: String, title: String, pinned: Boolean = false) {
            destination = PrimaryDestination.Conversation(deviceId, sessionId)
            activeSession = makeAapSession(sessionId = sessionId, title = title, pinned = pinned)
        }

        fun mergedSummary(deviceId: String, sessionId: String): MergedSessionSummary? =
            mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == sessionId }

        fun makeAapSession(
            sessionId: String,
            title: String,
            pinned: Boolean = false,
            status: String = "idle",
        ): AapSession = AapSession(
            id = sessionId,
            agent = AapAgentRef(id = "codex", title = "Codex"),
            title = title,
            cwd = "/work",
            status = status,
            createdAt = "2026-12-21T09:00:00Z",
            updatedAt = "2026-12-21T10:00:00Z",
            ext = mapOf("aa/pinned" to JsonPrimitive(pinned)),
        )
    }

    @Test
    fun renameAndPinOnDeviceADoNotOverwriteActiveConversationOnDeviceBWithSameSessionId() = runBlocking {
        val sharedSessionId = "codex:shared-copy"
        val h = Harness()
        h.seedSession("dev-a", sharedSessionId, title = "DevA Old", pinned = false)
        h.seedSession("dev-b", sharedSessionId, title = "DevB Original", pinned = false)

        // Start on Device A's copy of `sharedSessionId`.
        h.openConversation("dev-a", sharedSessionId, title = "DevA Old", pinned = false)

        val renameGate = CompletableDeferred<String>()
        val pinGate = CompletableDeferred<Boolean>()
        val renameToken = h.coordinator.beginMutation("dev-a", sharedSessionId, SessionMetaField.TITLE)!!
        val pinToken = h.coordinator.beginMutation("dev-a", sharedSessionId, SessionMetaField.PINNED)!!

        val renameJob = async {
            h.coordinator.completeRenameMutation(renameToken, "DevA Renamed") { renameGate.await() }
        }
        val pinJob = async {
            h.coordinator.completePinMutation(pinToken, true) { pinGate.await() }
        }
        yield()

        // While Device A's rename & pin are in flight, user switches to Device B's copy of the SAME sessionId!
        h.openConversation("dev-b", sharedSessionId, title = "DevB Original", pinned = false)
        assertEquals("dev-b", h.destination.asSessionTargetKey()?.deviceId)
        assertEquals(sharedSessionId, h.destination.asSessionTargetKey()?.sessionId)

        // Device A's RPCs complete.
        renameGate.complete("DevA Renamed")
        pinGate.complete(true)
        assertEquals(SessionMetaMutationResult.Committed("DevA Renamed"), renameJob.await())
        assertEquals(SessionMetaMutationResult.Committed(true), pinJob.await())

        // Device A's sidebar slice updated accurately.
        assertEquals("DevA Renamed", h.mergedSummary("dev-a", sharedSessionId)?.title)
        assertEquals(true, h.mergedSummary("dev-a", sharedSessionId)?.pinned)

        // Device B's sidebar slice AND active conversation MUST remain completely untouched!
        assertEquals("DevB Original", h.mergedSummary("dev-b", sharedSessionId)?.title)
        assertEquals(false, h.mergedSummary("dev-b", sharedSessionId)?.pinned)
        assertEquals("DevB Original", h.activeSession?.title)
        assertEquals(false, h.activeSession?.isPinned)

        // Non-conversation destinations map to null target key.
        assertNull(PrimaryDestination.NewSession().asSessionTargetKey())
        assertNull(PrimaryDestination.Device("dev-a").asSessionTargetKey())
        assertNull(PrimaryDestination.Drive().asSessionTargetKey())
        assertNull(PrimaryDestination.Orches.asSessionTargetKey())
    }

    @Test
    fun consecutiveOutOfOrderRenamesAndPinsOnSameSessionKeepNewerValue() = runBlocking {
        val sid = "claude:s1"
        val h = Harness()
        h.seedSession("dev-a", sid, title = "Initial", pinned = false)
        h.openConversation("dev-a", sid, title = "Initial", pinned = false)

        // 1) Two consecutive renames returning out of order: #2 finishes BEFORE #1.
        val rename1Gate = CompletableDeferred<String>()
        val rename2Gate = CompletableDeferred<String>()
        val r1Token = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val r2Token = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!

        val r1Job = async { h.coordinator.completeRenameMutation(r1Token, "Title 1") { rename1Gate.await() } }
        val r2Job = async { h.coordinator.completeRenameMutation(r2Token, "Title 2") { rename2Gate.await() } }
        yield()

        rename2Gate.complete("Title 2")
        assertEquals(SessionMetaMutationResult.Committed("Title 2"), r2Job.await())
        assertEquals("Title 2", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Title 2", h.activeSession?.title)

        rename1Gate.complete("Title 1")
        assertEquals(SessionMetaMutationResult.IgnoredStale, r1Job.await())
        assertEquals("Title 2", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Title 2", h.activeSession?.title)

        // 2) Two consecutive pins returning out of order: #2 (false) finishes BEFORE #1 (true).
        val pin1Gate = CompletableDeferred<Boolean>()
        val pin2Gate = CompletableDeferred<Boolean>()
        val p1Token = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.PINNED)!!
        val p2Token = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.PINNED)!!

        val p1Job = async { h.coordinator.completePinMutation(p1Token, true) { pin1Gate.await() } }
        val p2Job = async { h.coordinator.completePinMutation(p2Token, false) { pin2Gate.await() } }
        yield()

        pin2Gate.complete(false)
        assertEquals(SessionMetaMutationResult.Committed(false), p2Job.await())
        assertEquals(false, h.mergedSummary("dev-a", sid)?.pinned)
        assertEquals(false, h.activeSession?.isPinned)

        pin1Gate.complete(true)
        assertEquals(SessionMetaMutationResult.IgnoredStale, p1Job.await())
        assertEquals(false, h.mergedSummary("dev-a", sid)?.pinned)
        assertEquals(false, h.activeSession?.isPinned)

        // 3) Independent fields (TITLE vs PINNED) running concurrently do NOT invalidate each other.
        val titleGate = CompletableDeferred<String>()
        val pinGate = CompletableDeferred<Boolean>()
        val tTok = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val pTok = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.PINNED)!!
        val tJob = async { h.coordinator.completeRenameMutation(tTok, "Independent Title") { titleGate.await() } }
        val pJob = async { h.coordinator.completePinMutation(pTok, true) { pinGate.await() } }
        yield()

        pinGate.complete(true)
        titleGate.complete("Independent Title")
        assertEquals(SessionMetaMutationResult.Committed(true), pJob.await())
        assertEquals(SessionMetaMutationResult.Committed("Independent Title"), tJob.await())
        assertEquals("Independent Title", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Independent Title", h.activeSession?.title)
        assertEquals(true, h.mergedSummary("dev-a", sid)?.pinned)
        assertEquals(true, h.activeSession?.isPinned)
    }

    @Test
    fun watchAuthoritativeUpdatePreventsLateRenameAndPinFromClobberingWatchState() = runBlocking {
        val sid = "claude:s2"
        val h = Harness()
        h.seedSession("dev-a", sid, title = "Initial", pinned = false)
        h.openConversation("dev-a", sid, title = "Initial", pinned = false)

        // (c1) watch_sessions `session_upsert` changes title & pin while older mutations are in flight.
        val staleRenameGate = CompletableDeferred<String>()
        val stalePinGate = CompletableDeferred<Boolean>()
        val renameToken = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val pinToken = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.PINNED)!!

        val renameJob = async {
            h.coordinator.completeRenameMutation(renameToken, "Stale Local Rename") { staleRenameGate.await() }
        }
        val pinJob = async {
            h.coordinator.completePinMutation(pinToken, false) { stalePinGate.await() }
        }
        yield()

        h.coordinator.applySessionsWatchEvent(
            deviceId = "dev-a",
            event = AapSessionsWatchEvent(
                type = "session_upsert",
                session = h.makeAapSession(sessionId = sid, title = "Watch Authoritative Title", pinned = true),
            ),
        )
        assertEquals("Watch Authoritative Title", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Watch Authoritative Title", h.activeSession?.title)
        assertEquals(true, h.mergedSummary("dev-a", sid)?.pinned)
        assertEquals(true, h.activeSession?.isPinned)

        // Late responses return -> MUST be ignored!
        staleRenameGate.complete("Stale Local Rename")
        stalePinGate.complete(false)
        assertEquals(SessionMetaMutationResult.IgnoredStale, renameJob.await())
        assertEquals(SessionMetaMutationResult.IgnoredStale, pinJob.await())
        assertEquals("Watch Authoritative Title", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Watch Authoritative Title", h.activeSession?.title)
        assertEquals(true, h.mergedSummary("dev-a", sid)?.pinned)
        assertEquals(true, h.activeSession?.isPinned)

        // (c2) watch_sessions `sessions_snapshot` invalidates older in-flight rename & pin even if snapshot keeps prior value.
        val snapRenameGate = CompletableDeferred<String>()
        val snapPinGate = CompletableDeferred<Boolean>()
        val snapRenameTok = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val snapPinTok = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.PINNED)!!
        val snapRenameJob = async {
            h.coordinator.completeRenameMutation(snapRenameTok, "Pre-Snapshot Rename") { snapRenameGate.await() }
        }
        val snapPinJob = async {
            h.coordinator.completePinMutation(snapPinTok, false) { snapPinGate.await() }
        }
        yield()

        h.coordinator.applySessionsWatchEvent(
            deviceId = "dev-a",
            event = AapSessionsWatchEvent(
                type = "sessions_snapshot",
                sessions = listOf(
                    h.makeAapSession(sessionId = sid, title = "Snapshot Authoritative", pinned = true),
                ),
            ),
        )
        snapRenameGate.complete("Pre-Snapshot Rename")
        snapPinGate.complete(false)
        assertEquals(SessionMetaMutationResult.IgnoredStale, snapRenameJob.await())
        assertEquals(SessionMetaMutationResult.IgnoredStale, snapPinJob.await())
        assertEquals("Snapshot Authoritative", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Snapshot Authoritative", h.activeSession?.title)
        assertEquals(true, h.mergedSummary("dev-a", sid)?.pinned)

        // (c3) Active conversation single-session watch (`env.session`) also blocks late rename from clobbering.
        val streamRenameGate = CompletableDeferred<String>()
        val streamRenameTok = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val streamRenameJob = async {
            h.coordinator.completeRenameMutation(streamRenameTok, "Stale Before Stream") { streamRenameGate.await() }
        }
        yield()

        val prevActive = h.activeSession
        val incomingActive = h.makeAapSession(sessionId = sid, title = "Single-Session Stream Title", pinned = true)
        h.activeSession = incomingActive
        h.coordinator.recordActiveSessionWatchUpdate(
            deviceId = "dev-a",
            previous = prevActive,
            next = incomingActive,
            isSnapshot = false,
        )

        streamRenameGate.complete("Stale Before Stream")
        assertEquals(SessionMetaMutationResult.IgnoredStale, streamRenameJob.await())
        assertEquals("Single-Session Stream Title", h.activeSession?.title)
        assertEquals("Snapshot Authoritative", h.mergedSummary("dev-a", sid)?.title)

        // (c4) Unrelated status-only `session_upsert` (title unchanged) MUST NOT falsely kill an in-flight rename.
        val statusGate = CompletableDeferred<String>()
        val validRenameTok = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val validRenameJob = async {
            h.coordinator.completeRenameMutation(validRenameTok, "Fresh User Rename") { statusGate.await() }
        }
        yield()

        h.coordinator.applySessionsWatchEvent(
            deviceId = "dev-a",
            event = AapSessionsWatchEvent(
                type = "session_upsert",
                session = h.makeAapSession(
                    sessionId = sid,
                    title = "Snapshot Authoritative",
                    pinned = true,
                    status = "running",
                ),
            ),
        )
        statusGate.complete("Fresh User Rename")
        assertEquals(SessionMetaMutationResult.Committed("Fresh User Rename"), validRenameJob.await())
        assertEquals("Fresh User Rename", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Fresh User Rename", h.activeSession?.title)
    }

    @Test
    fun deviceDisconnectRemovalAndAccountSwitchIgnoreLateMutationResponsesAndErrors() = runBlocking {
        val sid = "pi:s9"
        val h = Harness()
        h.seedSession("dev-a", sid, title = "Before Disconnect", pinned = false)
        h.openConversation("dev-a", sid, title = "Before Disconnect", pinned = false)

        // 1) Device goes offline while rename is in flight -> late response & error are ignored cleanly.
        val offlineGate = CompletableDeferred<String>()
        val offlineToken = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val offlineJob = async {
            h.coordinator.completeRenameMutation(offlineToken, "After Offline") { offlineGate.await() }
        }
        yield()

        h.coordinator.onDeviceDisconnected("dev-a")
        offlineGate.complete("After Offline")
        assertEquals(SessionMetaMutationResult.IgnoredStale, offlineJob.await())
        assertEquals("Before Disconnect", h.mergedSummary("dev-a", sid)?.title)
        assertEquals("Before Disconnect", h.activeSession?.title)

        // 2) Device removed & re-added while pin is in flight -> old deviceGeneration rejected.
        val removeGate = CompletableDeferred<Boolean>()
        val removeToken = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.PINNED)!!
        val removeJob = async {
            h.coordinator.completePinMutation(removeToken, true) { removeGate.await() }
        }
        yield()

        h.projectsStore.removeDevice(h.accountScope, "dev-a")
        h.coordinator.onDeviceRemoved("dev-a")
        h.seedSession("dev-a", sid, title = "Re-Paired Fresh", pinned = false)
        removeGate.complete(true)
        assertEquals(SessionMetaMutationResult.IgnoredStale, removeJob.await())
        assertEquals(false, h.mergedSummary("dev-a", sid)?.pinned)

        // 3) Account switch A -> B -> A invalidates old accountEpoch token, including error reporting.
        val acctGate = CompletableDeferred<String>()
        val acctToken = h.coordinator.beginMutation("dev-a", sid, SessionMetaField.TITLE)!!
        val acctJob = async {
            h.coordinator.completeRenameMutation(acctToken, "Old Account Title") { acctGate.await() }
        }
        yield()

        h.accountScope = "acct-2"
        h.projectsStore.switchAccount("acct-2")
        h.coordinator.resetAll()
        h.accountScope = "acct-1"
        h.projectsStore.switchAccount("acct-1")
        h.coordinator.resetAll()

        acctGate.completeExceptionally(IllegalStateException("network dropped"))
        val failed = acctJob.await()
        assertTrue(failed is SessionMetaMutationResult.Failed)
        assertFalse((failed as SessionMetaMutationResult.Failed).isCurrent)
    }
}
