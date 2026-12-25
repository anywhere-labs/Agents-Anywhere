package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncService
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * Behavioral regression suite for the unified 4-state `AccountSessionService`
 * (`signed_out` | `cloud_pending` | `signed_in` | `lan`), mirroring iOS `AccountSessionServiceTests.swift` 1:1.
 */
class AccountSessionServiceTest {

    private class NoopRpc : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        override suspend fun unary(service: String, method: String, request: JsonElement, options: CallOptions): JsonElement =
            JsonObject(emptyMap())
        override fun serverStream(service: String, method: String, request: JsonElement, options: CallOptions): Flow<JsonElement> =
            emptyFlow()
        override suspend fun clientStream(
            service: String,
            method: String,
            request: JsonElement,
            items: Flow<JsonElement>,
            options: CallOptions,
        ): JsonElement = JsonObject(emptyMap())
        override suspend fun duplex(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): DuplexCall<JsonElement, JsonElement> = error("unused")
        override fun withOptions(options: CallOptions): MeshCallRpc = this
    }

    private fun tokenJson(
        userId: String,
        email: String,
        accessToken: String,
        refreshToken: String,
        expiresIn: Long = 300L,
    ): String = """
        {
          "access_token": "$accessToken",
          "refresh_token": "$refreshToken",
          "expires_in": $expiresIn,
          "client_id": "android-test-client",
          "user": {
            "id": "$userId",
            "email": "$email",
            "display_name": "$userId",
            "role": "admin"
          }
        }
    """.trimIndent()

    @Test
    fun `1 cold-start restore handles persisted cloud, persisted LAN, and cloud precedence over LAN`() = runBlocking {
        // Case A: Persisted cloud credentials restore directly into signed_in (even if LAN flag was true).
        val persistedStore = InMemorySecureStore()
        val persistedRecord = """
            {
              "server_url": "https://control.example",
              "refresh_token": "rt-persisted",
              "client_id": "cid-1",
              "user": { "id": "u-alice", "email": "alice@example.com", "display_name": "Alice", "role": "admin" }
            }
        """.trimIndent()
        persistedStore.put(AuthSession.DEFAULT_STORAGE_KEY, persistedRecord)

        val appScope1 = Scope.root("app-1")
        mountPeripheralServices(appScope1, MockHttpService(), InMemorySecretStoreService(), FakeClockService())
        val svc1 = AccountSessionService.fromScope(appScope1, fallbackSecureStore = persistedStore)
        val restored1 = svc1.restorePersistedSession(lanWorkbenchPersisted = true)
        assertEquals(AccountLifecycleStatus.SignedIn, restored1.status)
        assertTrue(svc1.isSignedIn)
        assertFalse(svc1.isLanMode)
        assertTrue(svc1.hasActiveWorkspace)
        assertEquals("https://control.example::u-alice", svc1.accountScopeKey)
        assertEquals("account:https://control.example::u-alice", svc1.currentAccountScope?.name)
        appScope1.dispose()

        // Case B: Signed-out with persisted LAN flag restores into `lan`.
        val appScope2 = Scope.root("app-2")
        mountPeripheralServices(appScope2, MockHttpService(), InMemorySecretStoreService(), FakeClockService())
        val svc2 = AccountSessionService.fromScope(appScope2, fallbackSecureStore = InMemorySecureStore())
        assertEquals(AccountLifecycleStatus.SignedOut, svc2.status)
        val restored2 = svc2.restorePersistedSession(lanWorkbenchPersisted = true)
        assertEquals(AccountLifecycleStatus.Lan, restored2.status)
        assertTrue(svc2.isLanMode)
        assertTrue(svc2.hasActiveWorkspace)
        assertFalse(svc2.isSignedIn)
        assertEquals("lan", svc2.accountScopeKey)
        assertEquals("account:lan", svc2.currentAccountScope?.name)
        appScope2.dispose()
    }

    @Test
    fun `2 cloud login with activateImmediately=false enters cloud_pending then activates to signed_in`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.enqueueJson(200, tokenJson("u-alice", "alice@example.com", "acc-pending", "rt-pending", expiresIn = 300L))
        val svc = AccountSessionService.fromScope(appScope)

        svc.signInLocal("https://control.example/", "alice@example.com", "pw", activateImmediately = false)
        val pendingScope = assertNotNull(svc.currentAccountScope)
        assertEquals(AccountLifecycleStatus.CloudPending, svc.status)
        assertTrue(svc.isCloudPending)
        assertFalse(svc.isSignedIn)
        assertFalse(svc.hasActiveWorkspace)
        assertEquals("https://control.example::u-alice", svc.accountScopeKey)
        assertEquals("account:cloud-pending:https://control.example::u-alice", pendingScope.name)
        assertEquals(AuthState.SignedOut, svc.auth.state.value)

        // Token access works while in cloud_pending; entering LAN is blocked.
        assertEquals("acc-pending", svc.validAccessToken())
        val lanBlocked = svc.enterLanMode()
        assertEquals(AccountLifecycleAction.Noop, lanBlocked.action)
        assertEquals(AccountLifecycleStatus.CloudPending, svc.status)

        // Explicit workspace entry transitions cloud_pending -> signed_in and disposes pending scope.
        val entered = svc.enterSignedInWorkspace()
        assertEquals(AccountLifecycleAction.RotateAccountScope, entered.action)
        assertEquals(AccountLifecycleStatus.SignedIn, svc.status)
        assertTrue(svc.isSignedIn)
        assertTrue(svc.hasActiveWorkspace)
        assertTrue(pendingScope.isDisposed)
        assertEquals(0, pendingScope.abortListenerCountForTest)
        assertTrue(svc.auth.state.value is AuthState.SignedIn)
        assertEquals("account:https://control.example::u-alice", svc.currentAccountScope?.name)
        assertEquals("acc-pending", svc.validAccessToken())

        // Idempotent second call is a noop.
        assertEquals(AccountLifecycleAction.Noop, svc.enterSignedInWorkspace().action)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `3 rapid sign-in sign-out and sequential account switching cascade-dispose all child scopes and effects`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/login") -> {
                    val bodyText = String(req.body ?: ByteArray(0))
                    if (bodyText.contains("bob@")) {
                        HttpResponse(200, mapOf("content-type" to "application/json"), tokenJson("u-bob", "bob@example.com", "acc-b", "rt-b").toByteArray())
                    } else {
                        HttpResponse(200, mapOf("content-type" to "application/json"), tokenJson("u-alice", "alice@example.com", "acc-a", "rt-a").toByteArray())
                    }
                }
                req.url.endsWith("/auth/logout") -> HttpResponse(200, body = "{}".toByteArray())
                else -> HttpResponse(404)
            }
        }

        val svc = AccountSessionService.fromScope(appScope)
        val topology = DeviceTopologyService(appScope, svc) { NoopRpc() }
        val workspaceSync = WorkspaceSyncService(appScope, svc, topology, fakeClock)
        val conversationSync = ConversationSyncService(appScope, svc, fakeClock)

        // Rapid sign-in -> sign-out cycle.
        svc.signInLocal("https://control.example", "alice@example.com", "pw")
        val aliceScope1 = assertNotNull(svc.currentAccountScope)
        val effect1Ran = AtomicBoolean(false)
        aliceScope1.effect { effect1Ran.set(true) }
        topology.setCloudDevices(listOf(CloudDeviceInput("dev-a", online = true)))
        val devAScope = assertNotNull(topology.deviceScope("dev-a"))
        val conv1 = assertNotNull(conversationSync.openConversation("dev-a", "sess-1"))

        svc.signOut()
        assertTrue(aliceScope1.isDisposed)
        assertTrue(devAScope.isDisposed)
        assertTrue(conv1.scope.isDisposed)
        assertTrue(effect1Ran.get())
        assertEquals(AccountLifecycleStatus.SignedOut, svc.status)
        assertEquals(0, topology.activeDeviceScopeCount)
        assertNull(secretStore.get(AuthSession.DEFAULT_STORAGE_KEY))
        assertEquals(0, aliceScope1.abortListenerCountForTest)

        // Sequential account switch: Alice -> Bob directly without explicit signOut.
        svc.signInLocal("https://control.example", "alice@example.com", "pw")
        val aliceScope2 = assertNotNull(svc.currentAccountScope)
        val bgStarted = CompletableDeferred<Unit>()
        val bgCancelled = CompletableDeferred<Unit>()
        workspaceSync.controlWatchSlot.replace(aliceScope2, "control-watch") { scope ->
            bgStarted.complete(Unit)
            try {
                fakeClock.sleep(60_000L, scope = scope)
            } catch (e: CancellationException) {
                bgCancelled.complete(Unit)
                throw e
            }
        }
        withTimeout(3_000L) {
            bgStarted.await()
            while (fakeClock.pendingSleepCount < 1) {
                kotlinx.coroutines.yield()
            }
        }
        topology.setCloudDevices(listOf(CloudDeviceInput("alice-dev", online = true)))
        val aliceDevScope = assertNotNull(topology.deviceScope("alice-dev"))

        svc.signInLocal("https://control.example", "bob@example.com", "pw")
        val bobScope = assertNotNull(svc.currentAccountScope)
        withTimeout(3_000L) { bgCancelled.await() }
        assertTrue(aliceScope2.isDisposed)
        assertTrue(aliceDevScope.isDisposed)
        assertNotSame(aliceScope2, bobScope)
        assertEquals(AccountLifecycleStatus.SignedIn, svc.status)
        assertEquals("https://control.example::u-bob", svc.accountScopeKey)
        assertEquals(0, aliceScope2.abortListenerCountForTest)
        assertEquals(0, aliceDevScope.abortListenerCountForTest)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `4 definitive 401 rotates to signed_out from both AccountSessionService and out-of-band AuthSession while 503 and network errors preserve state`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        val refreshBehavior = AtomicReference("503")
        mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/login") ->
                    HttpResponse(200, mapOf("content-type" to "application/json"), tokenJson("u-alice", "alice@example.com", "acc-1", "rt-1", 300L).toByteArray())
                req.url.endsWith("/auth/refresh") -> when (refreshBehavior.get()) {
                    "503" -> HttpResponse(503, mapOf("content-type" to "application/json"), """{"code":"unavailable"}""".toByteArray())
                    "network" -> throw IOException("offline")
                    "200" -> HttpResponse(200, mapOf("content-type" to "application/json"), tokenJson("u-alice", "alice@example.com", "acc-2", "rt-2", 300L).toByteArray())
                    "401" -> HttpResponse(401, mapOf("content-type" to "application/json"), """{"code":"invalid_refresh_token"}""".toByteArray())
                    else -> HttpResponse(404)
                }
                else -> HttpResponse(404)
            }
        }

        val svc = AccountSessionService.fromScope(appScope)
        val topology = DeviceTopologyService(appScope, svc) { NoopRpc() }
        val transitions = mutableListOf<AccountScopeTransition>()
        val detach = svc.onAccountScopeChanged { transitions.add(it) }

        svc.signInLocal("https://control.example", "alice@example.com", "pw")
        val scope1 = assertNotNull(svc.currentAccountScope)
        topology.setCloudDevices(listOf(CloudDeviceInput("dev-1", online = true)))
        val dev1Scope = assertNotNull(topology.deviceScope("dev-1"))

        // Transient 503 preserves signed_in state & live scopes.
        fakeClock.advanceBy(260_000L)
        refreshBehavior.set("503")
        val err503 = assertFailsWith<ControlHttpException> { svc.validAccessToken() }
        assertEquals(503, err503.statusCode)
        assertTrue(svc.isSignedIn)
        assertSame(scope1, svc.currentAccountScope)
        assertTrue(dev1Scope.isLive)

        // Transient network IOException (mapped by ControlHttpClient to retryable ControlHttpException) also preserves signed_in state & live scopes.
        refreshBehavior.set("network")
        val errNet = assertFailsWith<ControlHttpException> { svc.validAccessToken() }
        assertFalse(errNet.isUnauthorized)
        assertTrue(svc.isSignedIn)
        assertSame(scope1, svc.currentAccountScope)
        assertTrue(dev1Scope.isLive)

        // Subsequent 200 refresh recovers cleanly on the same accountScope.
        refreshBehavior.set("200")
        assertEquals("acc-2", svc.validAccessToken())
        assertSame(scope1, svc.currentAccountScope)
        assertEquals(1L, svc.accountEpoch)

        // Out-of-band 401 via direct `svc.auth.validAccessToken(forceRefresh = true)` (as called by ControlPlaneClient / AuthSession helpers)
        // MUST rotate AccountSessionService to signed_out and dispose scope1 & dev1Scope without double-rotation!
        val epochBefore401 = svc.accountEpoch
        refreshBehavior.set("401")
        val err401 = assertFailsWith<ControlHttpException> { svc.auth.validAccessToken(forceRefresh = true) }
        assertTrue(err401.isUnauthorized)
        assertEquals(AccountLifecycleStatus.SignedOut, svc.status)
        assertFalse(svc.isSignedIn)
        assertEquals(epochBefore401 + 1L, svc.accountEpoch)
        assertTrue(scope1.isDisposed)
        assertTrue(dev1Scope.isDisposed)
        assertEquals(AccountLifecycleAction.SignedOut401, transitions.last().action)
        assertEquals(0, scope1.abortListenerCountForTest)

        // Direct 401 through `svc.validAccessToken()` also rotates exactly once with deterministic dispose.
        svc.signInLocal("https://control.example", "alice@example.com", "pw")
        val scope2 = assertNotNull(svc.currentAccountScope)
        val epochBeforeDirect401 = svc.accountEpoch
        fakeClock.advanceBy(260_000L)
        refreshBehavior.set("401")
        assertFailsWith<ControlHttpException> { svc.validAccessToken() }
        assertEquals(AccountLifecycleStatus.SignedOut, svc.status)
        assertEquals(epochBeforeDirect401 + 1L, svc.accountEpoch)
        assertTrue(scope2.isDisposed)
        assertEquals(0, scope2.abortListenerCountForTest)

        detach()
        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `5 cloud and LAN single-hop transitions and rotateScope status alignment`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/login") ->
                    HttpResponse(200, mapOf("content-type" to "application/json"), tokenJson("u-alice", "alice@example.com", "acc-1", "rt-1").toByteArray())
                req.url.endsWith("/auth/logout") -> HttpResponse(200, body = "{}".toByteArray())
                else -> HttpResponse(404)
            }
        }

        val svc = AccountSessionService.fromScope(appScope)
        val topology = DeviceTopologyService(appScope, svc) { NoopRpc() }

        // Enter LAN mode from signed_out.
        val lanDecision = svc.enterLanMode()
        assertEquals(AccountLifecycleAction.RotateAccountScope, lanDecision.action)
        assertEquals(AccountLifecycleStatus.Lan, svc.status)
        assertTrue(svc.isLanMode)
        assertTrue(svc.hasActiveWorkspace)
        val lanScope = assertNotNull(svc.currentAccountScope)
        topology.setDirectLanDevices(listOf(DirectLanDeviceInput("lan-host", reachable = true)))
        val lanHostScope = assertNotNull(topology.deviceScope("lan-host"))

        // Single-hop LAN -> Cloud sign-in disposes LAN scope & devices atomically.
        svc.signInLocal("https://control.example", "alice@example.com", "pw", activateImmediately = true)
        assertTrue(lanScope.isDisposed)
        assertTrue(lanHostScope.isDisposed)
        assertEquals(AccountLifecycleStatus.SignedIn, svc.status)
        assertFalse(svc.isLanMode)
        assertEquals(0, topology.activeDeviceScopeCount)

        // LAN enter/exit blocked while signed_in.
        assertEquals(AccountLifecycleAction.Noop, svc.enterLanMode().action)
        assertEquals(AccountLifecycleAction.Noop, svc.exitLanMode().action)
        assertEquals(AccountLifecycleStatus.SignedIn, svc.status)

        // Sign out -> enter LAN -> exit LAN -> signed_out.
        svc.signOut()
        assertEquals(AccountLifecycleStatus.SignedOut, svc.status)
        assertEquals(AccountLifecycleAction.RotateAccountScope, svc.enterLanMode().action)
        val lanScope2 = assertNotNull(svc.currentAccountScope)
        assertEquals(AccountLifecycleAction.RotateToSignedOut, svc.exitLanMode().action)
        assertTrue(lanScope2.isDisposed)
        assertEquals(AccountLifecycleStatus.SignedOut, svc.status)

        // P0 #1 regression: rotateAccountScope("cloud:sample") MUST align status to SignedIn (NOT SignedOut!).
        val cloudSampleScope = assertNotNull(svc.rotateAccountScope("cloud:sample"))
        assertEquals(AccountLifecycleStatus.SignedIn, svc.status)
        assertTrue(svc.isSignedIn)
        assertEquals("cloud:sample", svc.accountScopeKey)
        assertEquals("account:cloud:sample", cloudSampleScope.name)

        // Verify state machine after rotateScope("cloud:sample") asks for refresh rather than require_sign_in.
        val sm = AccountSessionStateMachine()
        val rot = sm.rotateScope("cloud:sample")
        assertEquals(AccountLifecycleStatus.SignedIn, rot.snapshot.status)
        assertEquals(AccountLifecycleAction.StartRefresh, sm.requestAccessToken(nowMs = 1_000L).action)

        svc.rotateAccountScope("cloud-pending:u-2")
        assertEquals(AccountLifecycleStatus.CloudPending, svc.status)
        svc.rotateAccountScope("__lan__")
        assertEquals(AccountLifecycleStatus.Lan, svc.status)
        assertEquals("lan", svc.accountScopeKey)
        svc.rotateAccountScope("signed_out")
        assertEquals(AccountLifecycleStatus.SignedOut, svc.status)
        assertNull(svc.accountScopeKey)

        // P1 #6 regression: once appScope is disposed, rotateAccountScope refuses to mint an orphan Scope.root.
        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
        assertNull(svc.rotateAccountScope("cloud:orphan"))
        assertNull(svc.currentAccountScope)
    }
}
