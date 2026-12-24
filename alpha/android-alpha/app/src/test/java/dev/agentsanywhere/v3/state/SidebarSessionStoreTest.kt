package dev.agentsanywhere.v3.state

import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.cache.InMemoryCacheStore
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Unit tests for [SidebarSessionStore]: verifies slice retention, offline read-only preservation,
 * unread visibility filtering on `markAllSessionsRead`, and account-switch isolation.
 */
class SidebarSessionStoreTest {

    private class Harness {
        val secureStore = InMemorySecureStore()
        val auth = AuthSession(secureStore)
        val control = ControlPlaneClient(auth)
        val cache = LocalCache(InMemoryCacheStore())
        val trustStore = TrustStore(secureStore, "acct-1")
        val tunnelPool = DeviceTunnelPool(
            issuer = control,
            trustStore = trustStore,
            identityStore = ClientIdentityStore(secureStore),
        )
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        var accountScope = "acct-1"
        var silencedDeviceIds: Set<String> = emptySet()

        val store = SidebarSessionStore(
            scope = scope,
            ioScope = scope,
            host = object : SidebarSessionStore.Host {
                override val isDebugDemoActive: Boolean get() = true
                override val cache: LocalCache get() = this@Harness.cache
                override val tunnelPool: DeviceTunnelPool get() = this@Harness.tunnelPool
                override val devices: List<ListDevicesResponseDeviceRecord> get() = emptyList()
                override val sortMode: String get() = "recent"
                override val sortModeByDevice: Map<String, SessionSortMode> get() = emptyMap()
                override val destination: PrimaryDestination get() = PrimaryDestination.NewSession()
                override val activeSession: AapSession? get() = null
                override fun setActiveSession(next: AapSession?) {}
                override fun currentAccountScope(): String = accountScope
                override fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean =
                    session.unread && session.deviceId !in silencedDeviceIds
                override fun onCloseHiddenActiveConversation() {}
                override fun showToast(message: String, tone: String, actionLabel: String?, onAction: (() -> Unit)?) {}
            },
        )
    }

    @Test
    fun markAllSessionsReadOnlyClearsVisibleUnreadSessionsAndOfflinePreservesReadOnlySlices() {
        val h = Harness()
        h.silencedDeviceIds = setOf("dev-shared")

        h.store.applyControlPlaneResult(
            MergeDeviceResult(
                deviceId = "dev-mine",
                status = "ok",
                value = DeviceSessionSlicePayload(
                    projects = listOf("/work"),
                    sessions = listOf(
                        MergedSessionSummary(
                            id = "s-1",
                            title = "Mine",
                            agent = "claude",
                            deviceId = "dev-mine",
                            cwd = "/work",
                            state = "idle",
                            unread = true,
                            updatedAt = "2026-12-20T10:00:00Z",
                        ),
                    ),
                ),
            ),
            localE2eeIds = emptySet(),
        )
        h.store.applyControlPlaneResult(
            MergeDeviceResult(
                deviceId = "dev-shared",
                status = "ok",
                value = DeviceSessionSlicePayload(
                    projects = listOf("/shared"),
                    sessions = listOf(
                        MergedSessionSummary(
                            id = "s-2",
                            title = "Shared",
                            agent = "codex",
                            deviceId = "dev-shared",
                            cwd = "/shared",
                            state = "idle",
                            unread = true,
                            updatedAt = "2026-12-20T10:00:00Z",
                        ),
                    ),
                ),
            ),
            localE2eeIds = emptySet(),
        )

        h.store.markAllSessionsRead()
        val mine = h.store.mergedSessions.first { it.id == "s-1" }
        val shared = h.store.mergedSessions.first { it.id == "s-2" }
        assertFalse(mine.unread)
        assertTrue(shared.unread)

        // Marking device offline keeps cached read-only sessions intact.
        h.store.onDeviceDisconnected("dev-mine", markOffline = true)
        assertEquals(2, h.store.mergedSessions.size)

        // Retaining only `dev-mine` purges `dev-shared`.
        h.store.retainDevices(setOf("dev-mine"))
        assertEquals(listOf("s-1"), h.store.mergedSessions.map { it.id })

        // Account switch resets mergeState cleanly when requested.
        h.accountScope = "acct-2"
        h.store.switchAccount("acct-2", resetMergeState = true)
        assertTrue(h.store.mergedSessions.isEmpty())
    }
}
