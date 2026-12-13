package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.SessionMerge
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class SessionMergeVectorsTest {

    @Serializable
    private data class FixturesFile(
        val contract: String,
        val version: String,
        val cases: List<Case>,
    )

    @Serializable
    private data class Case(
        val name: String,
        @SerialName("initial_cache") val initialCache: Map<String, DeviceSessionSlicePayload> = emptyMap(),
        @SerialName("local_e2ee_devices") val localE2eeDevices: List<String> = emptyList(),
        val events: List<FixtureEvent>,
        val expected: Expected,
    )

    @Serializable
    private data class FixtureEvent(
        val source: String,
        val result: MergeDeviceResult,
    )

    @Serializable
    private data class ExpectedDeviceState(
        val status: String,
        val stale: Boolean,
        @SerialName("error_code") val errorCode: String? = null,
    )

    @Serializable
    private data class Expected(
        @SerialName("session_order") val sessionOrder: List<String>,
        @SerialName("device_states") val deviceStates: Map<String, ExpectedDeviceState>,
    )

    @Test
    fun allCrossClientSessionMergeVectorsPass() {
        val contractsDir = File(System.getProperty("aa.contracts"))
        val file = File(contractsDir, "session-merge-vectors.json")
        assertTrue(file.exists(), "Expected cross-client session merge vectors at ${file.absolutePath}")

        val fixtures = AAJson.decodeFromString<FixturesFile>(file.readText())
        assertEquals("aa-v3", fixtures.contract)
        assertTrue(fixtures.cases.size >= 6)

        for (case in fixtures.cases) {
            var state = SessionMerge.createState(case.initialCache)
            val localE2ee = case.localE2eeDevices.toSet()

            for (ev in case.events) {
                val source = when (ev.source) {
                    "control_plane" -> MergeEventSource.CONTROL_PLANE
                    "client_tunnel" -> MergeEventSource.CLIENT_TUNNEL
                    else -> error("Unknown event source: ${ev.source}")
                }
                state = SessionMerge.applyEvent(state, source, ev.result, localE2ee)
            }

            val actualOrder = SessionMerge.mergedSessions(state).map { it.id }
            assertEquals(case.expected.sessionOrder, actualOrder, "${case.name}: session_order mismatch")

            for ((deviceId, expectedState) in case.expected.deviceStates) {
                val actual = assertNotNull(state.byDevice[deviceId], "${case.name}: missing device $deviceId")
                assertEquals(expectedState.status, actual.status, "${case.name}: $deviceId status")
                assertEquals(expectedState.stale, actual.stale, "${case.name}: $deviceId stale")
                assertEquals(expectedState.errorCode, actual.errorCode, "${case.name}: $deviceId error_code")
            }
        }
    }

    @Test
    fun normalizesStringifiedPythonAgentRefsAndAppliesWatchEvents() {
        assertEquals("antigravity", SessionMerge.normalizeSessionAgentId("{'id': 'antigravity', 'title': 'Antigravity'}"))
        assertEquals("claude", SessionMerge.normalizeSessionAgentId("""{"id":"claude"}"""))
        assertEquals("codex", SessionMerge.normalizeSessionAgentId("codex"))

        val session = AapSession(
            id = "claude:s1",
            agent = AapAgentRef(id = "claude", title = "Claude"),
            title = "Refactor parser",
            cwd = "/repo/app",
            status = "waiting_interaction",
            createdAt = "2026-12-10T10:00:00Z",
            updatedAt = "2026-12-10T11:00:00Z",
            ext = mapOf("aa/pinned" to JsonPrimitive(true), "aa/unread" to JsonPrimitive(true)),
        )
        var state = SessionMerge.createState()
        state = SessionMerge.applyWatchEvent(
            state,
            "dev-1",
            AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(session)),
        )
        val merged = SessionMerge.mergedSessions(state)
        assertEquals(1, merged.size)
        assertEquals("waiting", merged[0].state)
        assertTrue(merged[0].pinned)
        assertTrue(merged[0].unread)

        state = SessionMerge.applyWatchEvent(
            state,
            "dev-1",
            AapSessionsWatchEvent(type = "session_deleted", sessionId = "claude:s1"),
        )
        assertTrue(SessionMerge.mergedSessions(state).isEmpty())
    }
}
