package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AccountLifecycleStatus
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.RpcKeys
import dev.agentsanywhere.v3.core.generated.scopeDeviceRpcPlugins
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.DeviceTrustService
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.services.BridgeTransportDomain
import dev.agentsanywhere.v3.core.services.ConversationSyncDomain
import dev.agentsanywhere.v3.core.services.DeviceTrustDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.WorkspaceSyncDomain
import dev.agentsanywhere.v3.core.services.mountCoreDomainServices
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncService
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DeviceEffectiveRoute
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import dev.agentsanywhere.v3.core.topology.RelayedLanPeerInput
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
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
 * Full-stack 0ms in-memory Layer 1 -> Layer 4 Cordis-Lite integration test suite
 * (1:1 mirror of iOS `NativeDomainIntegrationTests.swift`).
 *
 * Exercises `Scope` + `ScopedRegistry` (Layer 1) + `ScopedMeshCallRpc`/`CordisRpcPlugins` (Layer 2)
 * + `HttpService`/`SecretStoreService`/`ClockService` (Layer 3)
 * + `AccountSessionService`/`DeviceTopologyService`/`DomainKeys` (Layer 4)
 * with zero real sockets, zero Keystore, and zero real wall-clock sleeps.
 */
class NativeDomainIntegrationTest {

    private data class RecordedRpcCall(
        val deviceId: String,
        val service: String,
        val method: String,
        val instance: String?,
    )

    private class DeviceFakeRpc(
        val deviceId: String,
        val recorded: MutableList<RecordedRpcCall> = Collections.synchronizedList(mutableListOf()),
        val bgStreamChannel: Channel<JsonElement> = Channel(Channel.UNLIMITED),
        val bgStreamCancelled: CompletableDeferred<Unit> = CompletableDeferred(),
        val hangingUnaryStarted: CompletableDeferred<Unit> = CompletableDeferred(),
        val hangingUnaryCancelled: CompletableDeferred<Unit> = CompletableDeferred(),
        @Volatile var hangNextListProjects: Boolean = false,
        private val defaultOptions: CallOptions = CallOptions.DEFAULT,
    ) : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)

        override suspend fun unary(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): JsonElement {
            val merged = defaultOptions.merge(options)
            recorded.add(RecordedRpcCall(deviceId, service, method, merged.instance))
            if (service == "aa.v3.Device" && method == "list_projects" && hangNextListProjects) {
                hangingUnaryStarted.complete(Unit)
                try {
                    CompletableDeferred<JsonElement>().await()
                } catch (e: CancellationException) {
                    hangingUnaryCancelled.complete(Unit)
                    throw e
                }
            }
            return when (service) {
                "aa.v3.Device" -> buildJsonObject { put("projects", JsonArray(emptyList())) }
                "aa.v3.Agents" -> buildJsonObject { put("agents", JsonArray(emptyList())) }
                else -> JsonObject(emptyMap())
            }
        }

        override fun serverStream(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): Flow<JsonElement> {
            val merged = defaultOptions.merge(options)
            recorded.add(RecordedRpcCall(deviceId, service, method, merged.instance))
            return flow {
                try {
                    for (item in bgStreamChannel) {
                        emit(item)
                    }
                } catch (e: CancellationException) {
                    bgStreamCancelled.complete(Unit)
                    throw e
                }
            }
        }

        override suspend fun clientStream(
            service: String,
            method: String,
            request: JsonElement,
            items: Flow<JsonElement>,
            options: CallOptions,
        ): JsonElement = error("unused")

        override suspend fun duplex(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): DuplexCall<JsonElement, JsonElement> = error("unused")

        override fun withOptions(options: CallOptions): MeshCallRpc =
            DeviceFakeRpc(
                deviceId = deviceId,
                recorded = recorded,
                bgStreamChannel = bgStreamChannel,
                bgStreamCancelled = bgStreamCancelled,
                hangingUnaryStarted = hangingUnaryStarted,
                hangingUnaryCancelled = hangingUnaryCancelled,
                hangNextListProjects = hangNextListProjects,
                defaultOptions = defaultOptions.merge(options),
            )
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
          "client_id": "android-integration-client",
          "user": {
            "id": "$userId",
            "email": "$email",
            "display_name": "$userId",
            "role": "admin"
          }
        }
    """.trimIndent()

    @Test
    fun `1 full 7-step Layer 1 to Layer 4 lifecycle with zero real IO and zero abort listener leaks`() = runBlocking {
        // Step 1: Mount Layer 3 peripheral services onto root appScope.
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        val refreshEntered = CompletableDeferred<Unit>()
        val releaseRefresh = CompletableDeferred<Unit>()
        val refreshCount = AtomicInteger(0)
        val refreshMode = AtomicReference("single_flight_200")

        mockHttp.setHandler { req ->
            when {
                req.url.endsWith("/auth/login") ->
                    HttpResponse(
                        status = 200,
                        headers = mapOf("content-type" to "application/json"),
                        body = tokenJson("user-alice", "alice@example.com", "acc-1", "rt-1", expiresIn = 300L).toByteArray(),
                    )
                req.url.endsWith("/auth/refresh") -> {
                    val call = refreshCount.incrementAndGet()
                    when (refreshMode.get()) {
                        "single_flight_200" -> {
                            refreshEntered.complete(Unit)
                            releaseRefresh.await()
                            HttpResponse(
                                status = 200,
                                headers = mapOf("content-type" to "application/json"),
                                body = tokenJson("user-alice", "alice@example.com", "acc-2", "rt-2", expiresIn = 300L).toByteArray(),
                            )
                        }
                        "transient_503" ->
                            HttpResponse(
                                status = 503,
                                headers = mapOf("content-type" to "application/json"),
                                body = """{"code":"service_unavailable","detail":"call-$call"}""".toByteArray(),
                            )
                        else -> HttpResponse(404)
                    }
                }
                req.url.endsWith("/auth/logout") -> HttpResponse(200, body = "{}".toByteArray())
                else -> HttpResponse(404)
            }
        }

        // Step 2: Start Layer 4 AccountSessionService + DeviceTopologyService and sign in.
        val rpcsByDevice = ConcurrentHashMap<String, DeviceFakeRpc>()
        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { deviceId ->
            rpcsByDevice.computeIfAbsent(deviceId) { DeviceFakeRpc(it) }
        }
        val deviceTrust = DeviceTrustService(TrustStore(InMemorySecureStore(), "integration"))
        mountCoreDomainServices(appScope, accountSession, deviceTopology, deviceTrust)

        assertSame(accountSession, appScope.require(DomainKeys.accountSession))
        assertSame(deviceTopology, appScope.require(DomainKeys.deviceTopology))
        assertSame(deviceTrust, appScope.require(DomainKeys.deviceTrust))

        val signedOutScope = assertNotNull(accountSession.currentAccountScope)
        assertEquals("account:signed_out", signedOutScope.name)

        accountSession.signInLocal("https://control.example/", "alice@example.com", "pw")
        val aliceAccountScope = assertNotNull(accountSession.currentAccountScope)
        assertTrue(signedOutScope.isDisposed)
        assertNotSame(signedOutScope, aliceAccountScope)
        assertEquals(AccountLifecycleStatus.SignedIn, accountSession.snapshot.status)
        assertEquals(1L, accountSession.accountEpoch)
        assertEquals("https://control.example::user-alice", accountSession.accountScopeKey)

        // Step 3: Push cloud + direct LAN + relayed LAN topology and verify precedence + auto-mounted RPC plugins.
        deviceTopology.setCloudDevices(
            listOf(
                CloudDeviceInput("dev-1", online = true),
                CloudDeviceInput("dev-2", online = false),
                CloudDeviceInput("dev-3", online = true),
            ),
        )
        deviceTopology.setDirectLanDevices(
            listOf(
                DirectLanDeviceInput("host-a", reachable = true),
                DirectLanDeviceInput("dev-1", reachable = true),
            ),
        )
        deviceTopology.setRelayedLanPeers(
            listOf(
                RelayedLanPeerInput("dev-2", relayHostId = "host-a", reachable = true),
                RelayedLanPeerInput("dev-4", relayHostId = "dev-2", reachable = true), // 2-hop -> offline
            ),
        )

        assertEquals(DeviceEffectiveRoute.DirectLan, deviceTopology.effectiveRoute("dev-1"))
        assertEquals(DeviceEffectiveRoute.CloudRelay, deviceTopology.effectiveRoute("dev-3"))
        assertEquals(DeviceEffectiveRoute.RelayedLan, deviceTopology.effectiveRoute("dev-2"))
        assertEquals(DeviceEffectiveRoute.DirectLan, deviceTopology.effectiveRoute("host-a"))
        assertEquals(DeviceEffectiveRoute.Offline, deviceTopology.effectiveRoute("dev-4"))

        val dev1Scope = assertNotNull(deviceTopology.deviceScope("dev-1"))
        val dev2Scope = assertNotNull(deviceTopology.deviceScope("dev-2"))
        val dev3Scope = assertNotNull(deviceTopology.deviceScope("dev-3"))
        val hostAScope = assertNotNull(deviceTopology.deviceScope("host-a"))
        assertNull(deviceTopology.deviceScope("dev-4"))

        // Auto-mounted RpcKeys.device & RpcKeys.agents route with instance == deviceId.
        dev1Scope.require(RpcKeys.device).listProjects()
        dev1Scope.require(RpcKeys.agents).list()
        dev3Scope.require(RpcKeys.agents).list()
        assertEquals(
            listOf(
                RecordedRpcCall("dev-1", "aa.v3.Device", "list_projects", "dev-1"),
                RecordedRpcCall("dev-1", "aa.v3.Agents", "list", "dev-1"),
            ),
            rpcsByDevice.getValue("dev-1").recorded,
        )
        assertEquals(
            listOf(RecordedRpcCall("dev-3", "aa.v3.Agents", "list", "dev-3")),
            rpcsByDevice.getValue("dev-3").recorded,
        )

        // Step 4: Two-level isolation: fork pageScope from dev1Scope + scopeDeviceRpcPlugins.
        val pageScope = dev1Scope.fork("page:files")
        scopeDeviceRpcPlugins(pageScope, "dev-1")

        val dev1Rpc = rpcsByDevice.getValue("dev-1")
        val bgFirstItem = CompletableDeferred<Unit>()
        val bgSecondItem = CompletableDeferred<Unit>()
        val bgReceived = Collections.synchronizedList(mutableListOf<JsonElement>())
        val bgWatch = async {
            assertFailsWith<CancellationException> {
                dev1Scope.require(RpcKeys.mesh)
                    .serverStream("aa.v3.Device", "watch", JsonObject(emptyMap()))
                    .collect { item ->
                        bgReceived.add(item)
                        if (bgReceived.size == 1) bgFirstItem.complete(Unit)
                        if (bgReceived.size == 2) bgSecondItem.complete(Unit)
                    }
            }
        }
        dev1Rpc.bgStreamChannel.send(buildJsonObject { put("seq", 1) })
        withTimeout(3_000) { bgFirstItem.await() }

        dev1Rpc.hangNextListProjects = true
        val pageCall = async {
            assertFailsWith<CancellationException> {
                pageScope.require(RpcKeys.device).listProjects()
            }
        }
        withTimeout(3_000) { dev1Rpc.hangingUnaryStarted.await() }

        // Disposing pageScope cancels ONLY the page RPC while dev1Scope background stream stays alive.
        pageScope.dispose()
        withTimeout(3_000) {
            dev1Rpc.hangingUnaryCancelled.await()
            pageCall.await()
        }
        assertEquals(0, pageScope.abortListenerCountForTest)
        assertTrue(dev1Scope.isLive)

        dev1Rpc.bgStreamChannel.send(buildJsonObject { put("seq", 2) })
        withTimeout(3_000) { bgSecondItem.await() }
        assertEquals(2, bgReceived.size)

        // Step 5: Advance FakeClock past expiry -> 5-way single-flight refresh (1 call) + transient 503 preserves signed-in state.
        fakeClock.advanceBy(260_000L)
        val callers = (1..5).map { async { accountSession.validAccessToken() } }
        withTimeout(3_000) { refreshEntered.await() }
        releaseRefresh.complete(Unit)
        val refreshedTokens = withTimeout(3_000) { callers.awaitAll() }
        assertEquals(List(5) { "acc-2" }, refreshedTokens)
        assertEquals(1, refreshCount.get())
        assertSame(aliceAccountScope, accountSession.currentAccountScope)
        assertEquals(1L, accountSession.accountEpoch)

        // Transient 503 never signs out or tears down active deviceScopes.
        refreshMode.set("transient_503")
        fakeClock.advanceBy(260_000L)
        val err503 = assertFailsWith<ControlHttpException> { accountSession.validAccessToken() }
        assertEquals(503, err503.statusCode)
        assertTrue(accountSession.isSignedIn)
        assertSame(aliceAccountScope, accountSession.currentAccountScope)
        assertTrue(dev1Scope.isLive)

        // Step 6: Remove ONLY dev-3 from topology -> ONLY dev-3's deviceScope & in-flight RPC cancel.
        val dev3Rpc = rpcsByDevice.getValue("dev-3")
        dev3Rpc.hangNextListProjects = true
        val dev3Call = async {
            assertFailsWith<CancellationException> {
                dev3Scope.require(RpcKeys.device).listProjects()
            }
        }
        withTimeout(3_000) { dev3Rpc.hangingUnaryStarted.await() }

        deviceTopology.setCloudDevices(
            listOf(
                CloudDeviceInput("dev-1", online = true),
                CloudDeviceInput("dev-2", online = false),
            ),
        )
        withTimeout(3_000) {
            dev3Rpc.hangingUnaryCancelled.await()
            dev3Call.await()
        }
        assertTrue(dev3Scope.isDisposed)
        assertEquals(0, dev3Scope.abortListenerCountForTest)
        assertNull(deviceTopology.deviceScope("dev-3"))
        assertTrue(dev1Scope.isLive)
        assertTrue(dev2Scope.isLive)

        // Step 7: signOut() cascades disposal to all remaining deviceScopes & streams with zero leaks.
        accountSession.signOut()
        withTimeout(3_000) {
            dev1Rpc.bgStreamCancelled.await()
            bgWatch.await()
        }
        assertFalse(accountSession.isSignedIn)
        assertEquals(2L, accountSession.accountEpoch)
        assertTrue(aliceAccountScope.isDisposed)
        assertTrue(dev1Scope.isDisposed)
        assertTrue(dev2Scope.isDisposed)
        assertTrue(hostAScope.isDisposed)
        assertEquals(0, deviceTopology.activeDeviceScopeCount)
        assertNull(secretStore.get(AuthSession.DEFAULT_STORAGE_KEY))

        assertEquals(0, aliceAccountScope.abortListenerCountForTest)
        assertEquals(0, dev1Scope.abortListenerCountForTest)
        assertEquals(0, dev2Scope.abortListenerCountForTest)
        assertEquals(0, hostAScope.abortListenerCountForTest)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `2 account switch and definitive 401 refresh rotate accountScope and cascade device teardown`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        mockHttp.enqueueJson(200, tokenJson("user-alice", "alice@example.com", "acc-a", "rt-a", expiresIn = 300L))
        mockHttp.enqueueJson(200, tokenJson("user-bob", "bob@example.com", "acc-b", "rt-b", expiresIn = 300L))
        mockHttp.enqueueJson(401, """{"code":"invalid_refresh_token","detail":"revoked"}""")

        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { DeviceFakeRpc(it) }
        mountCoreDomainServices(appScope, accountSession, deviceTopology)

        accountSession.signInLocal("https://control.example", "alice@example.com", "pw")
        val aliceScope = assertNotNull(accountSession.currentAccountScope)
        deviceTopology.setCloudDevices(listOf(CloudDeviceInput("alice-dev", online = true)))
        val aliceDevScope = assertNotNull(deviceTopology.deviceScope("alice-dev"))
        assertTrue(aliceDevScope.isLive)

        // Switching directly to Bob rotates accountScope and tears down Alice's devices.
        accountSession.signInLocal("https://control.example", "bob@example.com", "pw")
        val bobScope = assertNotNull(accountSession.currentAccountScope)
        assertTrue(aliceScope.isDisposed)
        assertTrue(aliceDevScope.isDisposed)
        assertEquals(0, aliceDevScope.abortListenerCountForTest)
        assertEquals(2L, accountSession.accountEpoch)
        assertEquals("https://control.example::user-bob", accountSession.accountScopeKey)

        deviceTopology.setCloudDevices(listOf(CloudDeviceInput("bob-dev", online = true)))
        val bobDevScope = assertNotNull(deviceTopology.deviceScope("bob-dev"))

        // Definitive 401 on refresh rotates to signed_out and cascades disposal to Bob's devices.
        fakeClock.advanceBy(260_000L)
        val err401 = assertFailsWith<ControlHttpException> { accountSession.validAccessToken() }
        assertTrue(err401.isUnauthorized)
        assertFalse(accountSession.isSignedIn)
        assertEquals(3L, accountSession.accountEpoch)
        assertTrue(bobScope.isDisposed)
        assertTrue(bobDevScope.isDisposed)
        assertEquals(0, bobScope.abortListenerCountForTest)
        assertEquals(0, bobDevScope.abortListenerCountForTest)
        assertEquals(0, deviceTopology.activeDeviceScopeCount)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `3 rotateAccountScope synchronously clears DeviceTopologyService across lan cloud and signed_out transitions`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { DeviceFakeRpc(it) }
        mountCoreDomainServices(appScope, accountSession, deviceTopology)

        val observedScopes = mutableListOf<String>()
        val detach = accountSession.onAccountScopeChanged { transition ->
            observedScopes.add(transition.accountScope?.name ?: "null")
        }

        val lanScope = assertNotNull(accountSession.rotateAccountScope("lan"))
        assertEquals("account:lan", lanScope.name)
        assertSame(lanScope, accountSession.currentAccountScope)
        assertEquals(1L, accountSession.accountEpoch)
        assertEquals("lan", accountSession.accountScopeKey)

        deviceTopology.reconcileTopology(
            cloud = emptyList(),
            directLan = listOf(DirectLanDeviceInput("lan-host", reachable = true)),
            relayedLan = listOf(RelayedLanPeerInput("lan-peer", relayHostId = "lan-host", reachable = true)),
        )
        val lanHostScope = assertNotNull(deviceTopology.deviceScope("lan-host"))
        val lanPeerScope = assertNotNull(deviceTopology.deviceScope("lan-peer"))
        assertTrue(lanHostScope.isLive && lanPeerScope.isLive)

        // Synchronous rotation from LAN workbench to cloud immediately disposes LAN deviceScopes.
        val cloudScope = assertNotNull(accountSession.rotateAccountScope("cloud:user-1"))
        assertEquals("account:cloud:user-1", cloudScope.name)
        assertTrue(lanScope.isDisposed)
        assertTrue(lanHostScope.isDisposed)
        assertTrue(lanPeerScope.isDisposed)
        assertEquals(0, deviceTopology.activeDeviceScopeCount)
        assertEquals(2L, accountSession.accountEpoch)

        // Synchronous rotation to signed_out clears accountScopeKey and status.
        val signedOutScope = assertNotNull(accountSession.rotateAccountScope("signed_out"))
        assertEquals("account:signed_out", signedOutScope.name)
        assertTrue(cloudScope.isDisposed)
        assertNull(accountSession.accountScopeKey)
        assertEquals(AccountLifecycleStatus.SignedOut, accountSession.snapshot.status)
        assertEquals(listOf("account:lan", "account:cloud:user-1", "account:signed_out"), observedScopes)

        detach()
        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `4 reconcileTopology preserves unchanged routes recycles switched cloud-LAN routes and exposes typed RPC helpers`() = runBlocking {
        val appScope = Scope.root("app")
        val mockHttp = MockHttpService()
        val secretStore = InMemorySecretStoreService()
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, mockHttp, secretStore, fakeClock)

        val factoryCalls = ConcurrentHashMap<String, AtomicInteger>()
        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { deviceId ->
            factoryCalls.computeIfAbsent(deviceId) { AtomicInteger(0) }.incrementAndGet()
            DeviceFakeRpc(deviceId)
        }

        accountSession.rotateAccountScope("cloud:user-1")
        deviceTopology.reconcileTopology(
            cloud = listOf(
                CloudDeviceInput("dev-stay", online = true),
                CloudDeviceInput("dev-1", online = true),
                CloudDeviceInput("dev-2", online = false),
            ),
            directLan = emptyList(),
            relayedLan = emptyList(),
        )
        val stayScopeBefore = assertNotNull(deviceTopology.deviceScope("dev-stay"))
        val dev1ScopeBefore = assertNotNull(deviceTopology.deviceScope("dev-1"))
        assertNotNull(deviceTopology.deviceClient("dev-1"))
        assertNotNull(deviceTopology.agentsClient("dev-1"))
        assertNotNull(deviceTopology.scopedDeviceRpc("dev-1"))
        assertNull(deviceTopology.deviceClient("dev-2"))
        assertNull(deviceTopology.deviceClient("unknown"))

        // Route switch: dev-1 moves from cloud_relay -> direct_lan (recycles dev-1 scope cleanly so
        // old-route streams/RPCs tear down with 0 leaks), while unchanged dev-stay keeps the exact same scope!
        val transition = deviceTopology.reconcileTopology(
            cloud = listOf(
                CloudDeviceInput("dev-stay", online = true),
                CloudDeviceInput("dev-1", online = false),
            ),
            directLan = listOf(DirectLanDeviceInput("dev-1", reachable = true)),
            relayedLan = listOf(RelayedLanPeerInput("dev-2", relayHostId = "dev-1", reachable = true)),
        )
        assertEquals(DeviceEffectiveRoute.CloudRelay, transition.routes["dev-stay"])
        assertEquals(DeviceEffectiveRoute.DirectLan, transition.routes["dev-1"])
        assertEquals(DeviceEffectiveRoute.RelayedLan, transition.routes["dev-2"])
        val stayScopeAfter = assertNotNull(deviceTopology.deviceScope("dev-stay"))
        assertSame(stayScopeBefore, stayScopeAfter)
        assertEquals(1, factoryCalls.getValue("dev-stay").get())

        val dev1ScopeAfter = assertNotNull(deviceTopology.deviceScope("dev-1"))
        assertTrue(dev1ScopeBefore.isDisposed)
        assertEquals(0, dev1ScopeBefore.abortListenerCountForTest)
        assertNotSame(dev1ScopeBefore, dev1ScopeAfter)
        assertTrue(dev1ScopeAfter.isLive)
        assertEquals(2, factoryCalls.getValue("dev-1").get())
        assertNotNull(deviceTopology.deviceClient("dev-1"))
        assertNotNull(deviceTopology.deviceClient("dev-2"))

        // Background disposeAllDeviceScopes + foreground ensureDeviceScope re-forks and remounts plugins cleanly.
        deviceTopology.disposeAllDeviceScopes()
        assertTrue(dev1ScopeAfter.isDisposed)
        assertEquals(0, deviceTopology.activeDeviceScopeCount)
        assertNull(deviceTopology.deviceClient("dev-1"))

        val restoredDev1 = assertNotNull(deviceTopology.ensureDeviceScope("dev-1"))
        assertTrue(restoredDev1.isLive)
        assertNotSame(dev1ScopeAfter, restoredDev1)
        assertNotNull(deviceTopology.deviceClient("dev-1"))
        assertNull(deviceTopology.ensureDeviceScope("offline-unknown"))

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `5 DomainKeys deviceTrust and bridgeTransport mount on appScope and bridgeScope and cascade on account rotation`() = runBlocking {
        val appScope = Scope.root("app")
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), FakeClockService())
        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { DeviceFakeRpc(it) }
        val deviceTrust = DeviceTrustService(TrustStore(InMemorySecureStore(), "acct-1"))
        mountCoreDomainServices(appScope, accountSession, deviceTopology, deviceTrust)

        val accountScope = assertNotNull(accountSession.rotateAccountScope("cloud:u-1"))
        val bridgeScope = accountScope.fork("bridge-main")
        val dispatcher = BridgeTransportDispatcher(
            bridgeScope = bridgeScope,
            sendToWeb = {},
            invokeUnary = { _, _, _, _ -> JsonObject(emptyMap()) },
            openStream = { _, _, _, _ -> flow {} },
            proxyHttp = { _, _, _, _ -> ProxiedHttpResponse(status = 200, headers = emptyMap(), body = ByteArray(0)) },
        )
        bridgeScope.provide(DomainKeys.bridgeTransport, dispatcher)

        assertSame(deviceTrust, bridgeScope.require(DomainKeys.deviceTrust))
        assertSame(dispatcher, bridgeScope.require(DomainKeys.bridgeTransport))

        // Account rotation cascades disposal to bridgeScope and withdraws DomainKeys.bridgeTransport.
        accountSession.rotateAccountScope("signed_out")
        assertTrue(bridgeScope.isDisposed)
        accountScope.dispose()
        assertNull(bridgeScope.get(DomainKeys.bridgeTransport))

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `6 all 6 of 6 DomainKeys resolve lexically collaborate end to end and leave zero abort leaks on sign out`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { DeviceFakeRpc(it) }
        val deviceTrust = DeviceTrustService(TrustStore(InMemorySecureStore(), "acct-all-6"))
        val workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, fakeClock)
        val conversationSync = ConversationSyncService(appScope, accountSession, fakeClock)
        val mounted = mountCoreDomainServices(
            appScope = appScope,
            accountSession = accountSession,
            deviceTopology = deviceTopology,
            deviceTrust = deviceTrust,
            workspaceSync = workspaceSync,
            conversationSync = conversationSync,
        )
        assertSame(workspaceSync, mounted.workspaceSync)
        assertSame(conversationSync, mounted.conversationSync)

        val accountScope = assertNotNull(accountSession.rotateAccountScope("cloud:u-6"))
        deviceTopology.setCloudDevices(listOf(CloudDeviceInput("dev-1", online = true)))
        val (deviceScope, slots) = assertNotNull(workspaceSync.ensureDeviceSlots("dev-1"))
        val conversation = assertNotNull(conversationSync.openConversation("dev-1", "sess-1"))
        val bridgeScope = accountScope.fork("bridge-main")
        val dispatcher = BridgeTransportDispatcher(
            bridgeScope = bridgeScope,
            sendToWeb = {},
            invokeUnary = { _, _, _, _ -> JsonObject(emptyMap()) },
            openStream = { _, _, _, _ -> flow {} },
            proxyHttp = { _, _, _, _ -> ProxiedHttpResponse(status = 200, headers = emptyMap(), body = ByteArray(0)) },
        )
        bridgeScope.provide(DomainKeys.bridgeTransport, dispatcher)

        // All 6/6 DomainKeys resolve lexically across the Scope tree.
        assertSame(accountSession, bridgeScope.require(DomainKeys.accountSession))
        assertSame(deviceTopology, bridgeScope.require(DomainKeys.deviceTopology))
        assertSame(deviceTrust, bridgeScope.require(DomainKeys.deviceTrust))
        assertSame(workspaceSync, deviceScope.require(DomainKeys.workspaceSync))
        assertSame(conversationSync, conversation.scope.require(DomainKeys.conversationSync))
        assertSame(dispatcher, bridgeScope.require(DomainKeys.bridgeTransport))

        // Park tasks across workspaceSync & conversationSync via FakeClockService.
        val controlCancelled = CompletableDeferred<Unit>()
        val cacheSaveCancelled = CompletableDeferred<Unit>()
        val syncClearCount = AtomicInteger(0)

        workspaceSync.controlWatchSlot.replace(accountScope, "control") { scope ->
            try {
                fakeClock.sleep(30_000L, scope = scope)
            } catch (e: CancellationException) {
                controlCancelled.complete(Unit)
                throw e
            }
        }
        slots.cacheSave.replace(deviceScope, "cache-save") { scope ->
            try {
                fakeClock.sleep(600L, scope = scope)
            } catch (e: CancellationException) {
                cacheSaveCancelled.complete(Unit)
                throw e
            }
        }
        conversationSync.scheduleSyncClear(delayMs = 50L) { syncClearCount.incrementAndGet() }

        withTimeout(3_000L) {
            while (fakeClock.pendingSleepCount < 3) {
                yield()
            }
        }
        assertEquals(3, fakeClock.pendingSleepCount)

        // Single account rotation cascades teardown across ALL 6 domains with zero abort leaks.
        accountSession.rotateAccountScope("signed_out")
        withTimeout(3_000L) {
            controlCancelled.await()
            cacheSaveCancelled.await()
        }
        accountScope.dispose()

        assertEquals(0, fakeClock.pendingSleepCount)
        assertEquals(0, syncClearCount.get())
        assertTrue(deviceScope.isDisposed)
        assertTrue(conversation.scope.isDisposed)
        assertTrue(bridgeScope.isDisposed)
        assertFalse(workspaceSync.isControlWatchActive)
        assertNull(conversationSync.currentConversation)
        assertNull(bridgeScope.get(DomainKeys.bridgeTransport))
        assertEquals(0, deviceScope.abortListenerCountForTest)
        assertEquals(0, conversation.scope.abortListenerCountForTest)
        assertEquals(0, bridgeScope.abortListenerCountForTest)
        assertEquals(0, accountScope.abortListenerCountForTest)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `7 rapid login sign-out device churn conversation switches and bridge teardown leave zero leaks`() = runBlocking {
        val appScope = Scope.root("app-stress")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { DeviceFakeRpc(it) }
        val deviceTrust = DeviceTrustService(TrustStore(InMemorySecureStore(), "stress"))
        val workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, fakeClock)
        val conversationSync = ConversationSyncService(appScope, accountSession, fakeClock)
        mountCoreDomainServices(
            appScope = appScope,
            accountSession = accountSession,
            deviceTopology = deviceTopology,
            deviceTrust = deviceTrust,
            workspaceSync = workspaceSync,
            conversationSync = conversationSync,
        )

        val observedScopes = mutableListOf<Scope>()
        val staleSyncClearFires = AtomicInteger(0)
        val staleBridgeReplies = AtomicInteger(0)

        for (cycle in 1..12) {
            val label = if (cycle % 3 == 0) "lan" else "cloud:user-$cycle"
            val acctScope = assertNotNull(accountSession.rotateAccountScope(label))
            observedScopes += acctScope

            val devA = "dev-$cycle-a"
            val devB = "dev-$cycle-b"
            deviceTopology.reconcileTopology(
                cloud = listOf(CloudDeviceInput(devA, online = true), CloudDeviceInput(devB, online = true)),
                directLan = emptyList(),
                relayedLan = emptyList(),
            )
            val (scopeA, slotsA) = assertNotNull(workspaceSync.ensureDeviceSlots(devA))
            val (scopeB, slotsB) = assertNotNull(workspaceSync.ensureDeviceSlots(devB))
            observedScopes += scopeA
            observedScopes += scopeB

            slotsA.sessionWatch.replace(scopeA, "sess:$devA") { s ->
                try { fakeClock.sleep(60_000L, scope = s) } catch (_: CancellationException) {}
            }
            slotsB.cacheSave.replace(scopeB, "cache:$devB") { s ->
                try { fakeClock.sleep(500L, scope = s) } catch (_: CancellationException) {}
            }

            // Flip devA from cloud -> direct_lan and drop devB offline mid-cycle.
            deviceTopology.reconcileTopology(
                cloud = listOf(CloudDeviceInput(devA, online = true)),
                directLan = listOf(DirectLanDeviceInput(devA, reachable = true)),
                relayedLan = emptyList(),
            )
            observedScopes += assertNotNull(deviceTopology.deviceScope(devA))

            // Multi-window conversation switches with pending delayed banner clear.
            val primary1 = assertNotNull(conversationSync.openConversation(devA, "s1-$cycle"))
            val sheet1 = assertNotNull(conversationSync.openConversation(devA, "s2-$cycle", windowId = "sheet"))
            observedScopes += primary1.scope
            observedScopes += sheet1.scope
            primary1.scheduleSyncClear(delayMs = 50L) { staleSyncClearFires.incrementAndGet() }
            val primary2 = assertNotNull(conversationSync.openConversation(devA, "s3-$cycle"))
            observedScopes += primary2.scope
            primary2.scheduleSyncClear(delayMs = 50L) { staleSyncClearFires.incrementAndGet() }

            // Scoped bridge with hanging RPC & HTTP followed by route reset.
            val bridgeScope = acctScope.fork("bridge-$cycle")
            observedScopes += bridgeScope
            val dispatcher = BridgeTransportDispatcher(
                bridgeScope = bridgeScope,
                sendToWeb = { staleBridgeReplies.incrementAndGet() },
                invokeUnary = { _, _, _, _ -> kotlinx.coroutines.awaitCancellation() },
                openStream = { _, _, _, _ -> flow { kotlinx.coroutines.awaitCancellation() } },
                proxyHttp = { _, _, _, _ -> kotlinx.coroutines.awaitCancellation() },
            )
            bridgeScope.provide(DomainKeys.bridgeTransport, dispatcher)
            dispatcher.handle(WebToNativeMessage.RpcUnary("u-$cycle", devA, "aa.v3.Device", "list_projects", JsonObject(emptyMap())))
            dispatcher.handle(WebToNativeMessage.HttpRequest("h-$cycle", "GET", "/drive/items", emptyMap(), null))
            dispatcher.resetRouteScope()
        }

        // Final sign-out + clock advance must find ZERO live scopes, ZERO pending sleeps, and ZERO stale fires.
        accountSession.rotateAccountScope("signed_out")
        fakeClock.advanceBy(120_000L)
        yield()
        appScope.dispose()

        assertEquals(0, fakeClock.pendingSleepCount)
        assertEquals(0, deviceTopology.activeDeviceScopeCount)
        assertEquals(0, conversationSync.activeConversationCount)
        assertEquals(0, staleSyncClearFires.get())
        assertEquals(0, staleBridgeReplies.get())
        for (scope in observedScopes) {
            assertTrue(scope.isDisposed, "Scope ${scope.name} must be disposed after stress teardown")
            assertEquals(0, scope.abortListenerCountForTest, "Scope ${scope.name} leaked abort listeners")
        }
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `8 consumers interacting purely via DomainKeys interfaces drive full lifecycle without concrete casts`() = runBlocking {
        val appScope = Scope.root("app-decoupled")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val pubKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        val trustStore = TrustStore(InMemorySecureStore(), "acct-decoupled")
        trustStore.save(
            DeviceTrustRecord(
                deviceId = "dev-enc",
                devicePub = pubKey,
                requireE2ee = true,
                trustTier = "verified_app",
                pairedAt = "2026-01-01T00:00:00Z",
            ),
        )
        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { DeviceFakeRpc(it) }
        mountCoreDomainServices(
            appScope = appScope,
            accountSession = accountSession,
            deviceTopology = deviceTopology,
            deviceTrust = DeviceTrustService(trustStore),
            workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, fakeClock),
            conversationSync = ConversationSyncService(appScope, accountSession, fakeClock),
        )

        val accountScope = assertNotNull(accountSession.rotateAccountScope("cloud:u-decoupled"))
        deviceTopology.setCloudDevices(listOf(CloudDeviceInput("dev-enc", online = true)))
        val bridgeScope = accountScope.fork("bridge-decoupled")
        val emitted = Collections.synchronizedList(mutableListOf<NativeToWebMessage>())
        bridgeScope.provide(
            DomainKeys.bridgeTransport,
            BridgeTransportDispatcher(
                bridgeScope = bridgeScope,
                sendToWeb = { emitted.add(it) },
                invokeUnary = { _, _, _, _ -> JsonObject(emptyMap()) },
                openStream = { _, _, _, _ -> flow {} },
                proxyHttp = { _, _, _, _ -> ProxiedHttpResponse(status = 200, headers = emptyMap(), body = ByteArray(0)) },
            ),
        )

        // Resolve and drive ALL 4 domain contracts strictly via interface types (zero concrete casts).
        val trustDomain: DeviceTrustDomain = bridgeScope.require(DomainKeys.deviceTrust)
        val workspaceDomain: WorkspaceSyncDomain = bridgeScope.require(DomainKeys.workspaceSync)
        val conversationDomain: ConversationSyncDomain = bridgeScope.require(DomainKeys.conversationSync)
        val bridgeDomain: BridgeTransportDomain = bridgeScope.require(DomainKeys.bridgeTransport)

        val downgradedRecord = ListDevicesResponseDeviceRecord(
            id = "dev-enc",
            name = "Enc Mac",
            color = null,
            platform = "darwin",
            connectorVersion = "3.0.0",
            modeHint = "normal",
            presence = "online",
            createdAt = "2026-01-01T00:00:00Z",
            lastSeenAt = "2026-01-01T00:00:00Z",
            e2ePublicKeyHint = pubKey,
        )
        assertTrue(trustDomain.isPaired("dev-enc"))
        assertTrue(trustDomain.isNormalDowngraded(downgradedRecord))
        assertTrue(trustDomain.isDowngraded(downgradedRecord))
        assertFalse(trustDomain.isAccessible(downgradedRecord))
        assertEquals(setOf("dev-enc"), trustDomain.pinnedDeviceIds())

        val (devScope, slots) = assertNotNull(workspaceDomain.ensureDeviceSlots("dev-enc"))
        assertTrue(devScope.isLive)
        assertNotNull(workspaceDomain.deviceSlots("dev-enc"))
        slots.deviceWatch.replace(devScope, "dw") { s ->
            try { workspaceDomain.clock.sleep(10_000L, scope = s) } catch (_: CancellationException) {}
        }
        assertTrue(workspaceDomain.isDeviceWatchActive("dev-enc"))
        workspaceDomain.pauseDeviceSettingsWatchers()
        assertFalse(workspaceDomain.isDeviceWatchActive("dev-enc"))
        workspaceDomain.pauseAllWatchLoopsForBackground()

        val handle = assertNotNull(conversationDomain.openConversation("dev-enc", "sess-1"))
        assertEquals(1, conversationDomain.activeConversationCount)
        assertSame(handle, conversationDomain.conversation())
        conversationDomain.closeConversation(ifMatching = handle)
        assertEquals(0, conversationDomain.activeConversationCount)
        conversationDomain.closeAllConversations()

        assertTrue(
            bridgeDomain.handle(
                WebToNativeMessage.RpcUnary("req-1", "dev-enc", "aa.v3.Unauthorized", "x", JsonObject(emptyMap())),
            ),
        )
        assertEquals(1, emitted.size)
        bridgeDomain.resetRouteScope()
        bridgeDomain.cancelAll()
        bridgeDomain.cancelAll(includeTerminals = true)

        workspaceDomain.stopDeviceWatchers("dev-enc")
        workspaceDomain.stopAllDeviceWatchers()
        workspaceDomain.stopControlWatch()
        workspaceDomain.stopSessionsList()

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }
}
