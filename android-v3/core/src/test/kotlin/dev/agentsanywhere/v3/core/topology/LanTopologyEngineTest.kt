package dev.agentsanywhere.v3.core.topology

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.LanListPeersResponse
import dev.agentsanywhere.v3.core.generated.LanRelayedPeerInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.lan.LanTunnelOpenResponse
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeState
import dev.agentsanywhere.v3.core.scope.ScopedSnapshotHub
import dev.agentsanywhere.v3.core.security.DeviceTrustService
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * 100% headless JVM unit tests for pure Core [LanTopologyEngine] (migrated and expanded from
 * legacy `:app` `LanTopologyControllerTest.kt`, 1:1 symmetric with iOS `LanTopologyEngineTests.swift`).
 *
 * Zero Android SDK, zero OkHttp, zero network, zero wall-clock sleeps.
 */
class LanTopologyEngineTest {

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

    private class TestHarness(dispatcher: CoroutineDispatcher = Dispatchers.Unconfined) {
        val http = MockHttpService()
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val secureStore = InMemorySecureStore()
        val appScope = Scope.root("app", dispatcher = dispatcher)
        val accountSession: AccountSessionService
        val lanStore = LanPeerStore(secureStore, clock)
        val trustStore = TrustStore(secureStore, "test")
        val deviceTrust = DeviceTrustService(trustStore)
        val deviceTopology: DeviceTopologyService
        val jumpQueryHosts = mutableListOf<String>()

        var onOpenPeerTunnel: suspend (String, Boolean) -> Unit = { _, _ -> }
        var onFetchLanJumpPeers: suspend (String) -> LanListPeersResponse = { LanListPeersResponse(emptyList()) }

        val engine: LanTopologyEngine

        init {
            mountPeripheralServices(appScope, http, InMemorySecretStoreService(), clock)
            accountSession = AccountSessionService.fromScope(appScope, fallbackSecureStore = secureStore)
            deviceTopology = DeviceTopologyService(appScope, accountSession) { NoopRpc() }
            engine = LanTopologyEngine(
                appScope = appScope,
                accountSession = accountSession,
                lanStore = lanStore,
                deviceTrust = deviceTrust,
                deviceTopology = deviceTopology,
                clock = clock,
                openPeerTunnel = { id, force -> onOpenPeerTunnel(id, force) },
                fetchLanJumpPeers = { hostId ->
                    jumpQueryHosts += hostId
                    onFetchLanJumpPeers(hostId)
                },
            )
        }

        suspend fun signInCloud(userId: String = "user-1") {
            http.enqueue(
                HttpResponse(
                    status = 200,
                    body = """
                        {
                          "access_token": "at-$userId",
                          "refresh_token": "rt-$userId",
                          "expires_in": 300,
                          "client_id": "cid-1",
                          "user": { "id": "$userId", "email": "$userId@example.com", "display_name": "$userId", "role": "admin" }
                        }
                    """.trimIndent().encodeToByteArray(),
                ),
            )
            accountSession.signInLocal("https://control.example", "$userId@example.com", "pw")
        }
    }

    private val validPubKey = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo"

    private fun sampleEndpoint(host: String = "192.168.1.42", port: Int = 17420) =
        LanEndpoint(host, port, LanEndpointKind.LAN.wire)

    private fun samplePeer(id: String, cloudDeviceId: String? = null) = LanPeerRecord(
        peerDeviceId = id,
        cloudDeviceId = cloudDeviceId,
        name = "Studio ($id)",
        deviceColor = "emerald",
        platform = "darwin",
        e2ePublicKey = validPubKey,
        endpoints = listOf(sampleEndpoint()),
        lastGoodEndpoint = "192.168.1.42:17420",
        pinnedEndpoint = null,
        addedAt = "2026-12-25T00:00:00Z",
        lastConnectedAt = "2026-12-25T00:00:00Z",
    )

    private fun sampleHello(id: String) = LanHelloPayload(
        protocolVersion = 1,
        deviceId = id,
        deviceName = "Studio ($id)",
        e2ePublicKey = validPubKey,
    )

    private fun sampleOpened() = LanOpenedTunnel(
        response = LanTunnelOpenResponse(tunnelId = "tun-1"),
        endpoint = sampleEndpoint(),
        wsUrl = "ws://192.168.1.42:17420/mesh",
        clockOffsetMs = 0L,
    )

    private fun sampleCloudDevice(id: String, ownership: String = "owner", presence: String = "online") =
        ListDevicesResponseDeviceRecord(
            id = id,
            name = "Cloud $id",
            color = "blue",
            platform = "darwin",
            connectorVersion = "3.0.1",
            modeHint = "normal",
            presence = presence,
            ownership = ownership,
            createdAt = "2026-12-25T00:00:00Z",
            lastSeenAt = "2026-12-25T00:00:00Z",
        )

    @Test
    fun `1 direct LAN and cloud shadowing preserve unified device projection and connection kinds`() = runBlocking {
        val h = TestHarness()
        try {
            val peer = samplePeer("lan-1", cloudDeviceId = "cloud-1")
            h.lanStore.upsert(peer)
            h.accountSession.enterLanMode()
            h.engine.hydratePersistedPeers()

            assertEquals(listOf("lan-1"), h.engine.snapshot.unifiedDevices.map { it.id })
            assertTrue(h.engine.snapshot.deviceConnectionKind("lan-1") is LanDeviceConnectionKind.LanDirect)
            assertTrue(h.engine.resolveRoute("lan-1") is LanDeviceRoute.Direct)

            // Signing into cloud mode hides direct LAN peers and projects cloud devices exclusively.
            h.signInCloud()
            h.engine.setCloudDevices(listOf(sampleCloudDevice("cloud-1")))
            assertEquals(listOf("cloud-1"), h.engine.snapshot.unifiedDevices.map { it.id })
            assertTrue(h.engine.snapshot.deviceConnectionKind("cloud-1") is LanDeviceConnectionKind.Cloud)
            assertNull(h.engine.resolveRoute("lan-1"))
            assertTrue(h.engine.snapshot.isShadowedByCloudDevice(peer))
        } finally {
            h.appScope.dispose()
        }
    }

    @Test
    fun `2 rapid reconnect disposes previous lanPeerScope and blocks stale failure callback`() = runBlocking {
        val h = TestHarness(Dispatchers.Default)
        try {
            h.lanStore.upsert(samplePeer("lan-1"))
            h.accountSession.enterLanMode()
            h.engine.hydratePersistedPeers()

            val attempt = AtomicInteger(0)
            val attempt1Started = CompletableDeferred<Unit>()
            val attempt1Cancelled = CompletableDeferred<Unit>()
            val attempt2Gate = CompletableDeferred<Unit>()

            h.onOpenPeerTunnel = { _, _ ->
                when (attempt.incrementAndGet()) {
                    1 -> {
                        attempt1Started.complete(Unit)
                        try {
                            CompletableDeferred<Unit>().await()
                        } catch (e: CancellationException) {
                            attempt1Cancelled.complete(Unit)
                            throw e
                        }
                    }
                    else -> attempt2Gate.await()
                }
            }

            h.engine.connectDirectPeer("lan-1")
            val scope1 = assertNotNull(h.engine.currentPeerScope("lan-1"))
            attempt1Started.await()

            // Rapid second reconnect synchronously disposes scope #1 and forks scope #2.
            h.engine.connectDirectPeer("lan-1", forceRefresh = true)
            val scope2 = assertNotNull(h.engine.currentPeerScope("lan-1"))
            assertTrue(scope1.isDisposed)
            assertTrue(scope2.isLive)
            attempt1Cancelled.await()

            h.engine.handleDirectLanConnected(
                peerDeviceId = "lan-1",
                winningEndpoint = sampleEndpoint(),
                latencyMs = 5L,
                hello = sampleHello("lan-1"),
                opened = sampleOpened(),
                expectedScope = scope2,
            )
            attempt2Gate.complete(Unit)
            assertEquals(LanPeerConnectionStatus.ONLINE, h.engine.snapshot.lanRuntimeById["lan-1"]?.status)

            // Late failure from disposed scope #1 MUST NOT overwrite ONLINE state.
            h.engine.handleDirectLanFailed(
                peerDeviceId = "lan-1",
                err = RuntimeException("stale timeout"),
                revoked = false,
                expectedScope = scope1,
            )
            assertEquals(LanPeerConnectionStatus.ONLINE, h.engine.snapshot.lanRuntimeById["lan-1"]?.status)
            assertNull(h.engine.snapshot.lanRuntimeById["lan-1"]?.lastError)
        } finally {
            h.appScope.dispose()
        }
    }

    @Test
    fun `3 removing direct peer disposes peerScope, cascades relayed peers, and rejects late connect`() = runBlocking {
        val h = TestHarness(Dispatchers.Default)
        try {
            h.lanStore.upsert(samplePeer("lan-1"))
            h.accountSession.enterLanMode()
            h.engine.hydratePersistedPeers()

            val started = CompletableDeferred<Unit>()
            val cancelled = CompletableDeferred<Unit>()
            h.onOpenPeerTunnel = { _, _ ->
                started.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    cancelled.complete(Unit)
                    throw e
                }
            }
            h.onFetchLanJumpPeers = {
                LanListPeersResponse(
                    peers = listOf(
                        LanRelayedPeerInfo(
                            peerDeviceId = "lan-gpu",
                            name = "GPU",
                            platform = "linux",
                            status = "online",
                            relayHostDeviceId = "lan-1",
                            relayHostName = "Studio (lan-1)",
                            allowRelay = true,
                        ),
                    ),
                )
            }

            h.engine.connectDirectPeer("lan-1")
            val peerScope = assertNotNull(h.engine.currentPeerScope("lan-1"))
            started.await()
            h.engine.handleDirectLanConnected("lan-1", sampleEndpoint(), 4L, sampleHello("lan-1"), sampleOpened(), peerScope)
            h.engine.refreshLanJumpPeers("lan-1")
            assertEquals(listOf("lan-gpu"), h.engine.snapshot.lanRelayedPeers.map { it.peerDeviceId })

            // Removing direct host disposes peerScope & cascades removal of 1-hop relayed peer.
            val removed = h.engine.removeDirectPeer("lan-1")
            assertTrue(peerScope.isDisposed)
            assertNull(h.engine.currentPeerScope("lan-1"))
            assertNull(h.engine.resolveRoute("lan-1"))
            assertNull(h.engine.resolveRoute("lan-gpu"))
            assertTrue(removed.removedDeviceIds.containsAll(setOf("lan-1", "lan-gpu")))
            assertTrue(h.engine.snapshot.lanDirectPeers.isEmpty())
            assertTrue(h.engine.snapshot.lanRelayedPeers.isEmpty())
            cancelled.await()

            // Late connected callback MUST NOT resurrect removed peer.
            h.engine.handleDirectLanConnected("lan-1", sampleEndpoint(), 4L, sampleHello("lan-1"), sampleOpened(), peerScope)
            assertTrue(h.engine.snapshot.lanDirectPeers.isEmpty())
            assertNull(h.engine.snapshot.lanRuntimeById["lan-1"])
        } finally {
            h.appScope.dispose()
        }
    }

    @Test
    fun `4 host failure marks 1-hop relayed peers offline and account exit cascades all peerScopes`() = runBlocking {
        val h = TestHarness(Dispatchers.Default)
        try {
            h.lanStore.upsert(samplePeer("lan-1"))
            h.accountSession.enterLanMode()
            h.engine.hydratePersistedPeers()

            val started = CompletableDeferred<Unit>()
            val cancelled = CompletableDeferred<Unit>()
            h.onOpenPeerTunnel = { _, _ ->
                started.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    cancelled.complete(Unit)
                    throw e
                }
            }
            h.onFetchLanJumpPeers = {
                LanListPeersResponse(
                    peers = listOf(
                        LanRelayedPeerInfo(
                            peerDeviceId = "lan-gpu",
                            name = "GPU",
                            platform = "linux",
                            status = "online",
                            relayHostDeviceId = "lan-1",
                            relayHostName = "Studio (lan-1)",
                            allowRelay = true,
                        ),
                    ),
                )
            }

            h.engine.connectDirectPeer("lan-1")
            val peerScope = assertNotNull(h.engine.currentPeerScope("lan-1"))
            started.await()
            h.engine.handleDirectLanConnected("lan-1", sampleEndpoint(), 3L, sampleHello("lan-1"), sampleOpened(), peerScope)
            h.engine.refreshLanJumpPeers("lan-1")
            assertTrue(h.engine.snapshot.lanRelayedPeers.single().effectiveOnline)

            // Jump host fails -> relayed peer immediately becomes offline.
            h.engine.handleDirectLanFailed("lan-1", RuntimeException("link down"), revoked = false, expectedScope = peerScope)
            assertFalse(h.engine.snapshot.lanRelayedPeers.single().effectiveOnline)
            assertEquals("offline", h.engine.snapshot.unifiedDevices.first { it.id == "lan-gpu" }.presence)

            // Exiting LAN mode via accountSession automatically cascades peerScope disposal & clears routes.
            h.accountSession.exitLanMode()
            assertTrue(peerScope.isDisposed)
            assertNull(h.engine.currentPeerScope("lan-1"))
            assertNull(h.engine.resolveRoute("lan-1"))
            cancelled.await()
            peerScope.dispose()
            assertEquals(ScopeState.DISPOSED, peerScope.state)
        } finally {
            h.appScope.dispose()
        }
    }

    @Test
    fun `5 cloud relay skips shared hosts, applies anti-detour, and caches unsupported hosts`() = runBlocking {
        val h = TestHarness()
        try {
            h.signInCloud()
            val ownedHost = sampleCloudDevice("dev-owned", ownership = "owner")
            val sharedHost = sampleCloudDevice("dev-shared", ownership = "shared")
            val legacyHost = sampleCloudDevice("dev-legacy", ownership = "owner")
            h.engine.setCloudDevices(listOf(ownedHost, sharedHost, legacyHost))

            h.onFetchLanJumpPeers = { hostId ->
                when (hostId) {
                    "dev-owned" -> LanListPeersResponse(
                        peers = listOf(
                            LanRelayedPeerInfo(
                                peerDeviceId = "lan-gpu",
                                name = "GPU Box",
                                platform = "linux",
                                status = "online",
                                relayHostDeviceId = "dev-owned",
                                relayHostName = "Owned Mac",
                                allowRelay = true,
                            ),
                            LanRelayedPeerInfo(
                                peerDeviceId = "lan-dup-legacy",
                                cloudDeviceId = "dev-legacy",
                                name = "Legacy Duplicate",
                                platform = "darwin",
                                status = "online",
                                relayHostDeviceId = "dev-owned",
                                relayHostName = "Owned Mac",
                                allowRelay = true,
                            ),
                        ),
                    )
                    "dev-legacy" -> throw PermissionDeniedException("relay disabled")
                    else -> error("Shared host must never be queried: $hostId")
                }
            }

            val firstRes = h.engine.refreshCloudRelayedPeers()
            assertEquals(listOf("dev-owned", "dev-legacy"), h.jumpQueryHosts)
            assertEquals(listOf("lan-gpu"), h.engine.snapshot.lanRelayedPeers.map { it.peerDeviceId })
            assertTrue(h.engine.snapshot.lanRelayedPeers.single().viaCloud)
            assertEquals(setOf("lan-gpu"), firstRes.newlyOnlineRelayedIds)
            assertTrue(h.engine.resolveRoute("lan-gpu") is LanDeviceRoute.Relayed)

            // Second refresh skips cached unsupported host `dev-legacy`.
            h.jumpQueryHosts.clear()
            h.engine.refreshCloudRelayedPeers()
            assertEquals(listOf("dev-owned"), h.jumpQueryHosts)

            // Clearing cache allows re-querying `dev-legacy`.
            h.engine.clearCloudLanListUnsupported("dev-legacy")
            h.jumpQueryHosts.clear()
            h.engine.refreshCloudRelayedPeers()
            assertEquals(listOf("dev-owned", "dev-legacy"), h.jumpQueryHosts)

            // Removing cloud host cascades removal of its relayed peer.
            val removed = h.engine.removeCloudDevice("dev-owned")
            assertTrue("lan-gpu" in removed.removedDeviceIds)
            assertTrue(h.engine.snapshot.lanRelayedPeers.isEmpty())
        } finally {
            h.appScope.dispose()
        }
    }

    @Test
    fun `6 upsertPairedPeer enforces single primary host and endpoint mutations persist`() = runBlocking {
        val h = TestHarness()
        try {
            h.accountSession.enterLanMode()
            val peerA = samplePeer("lan-a")
            val resA = h.engine.upsertPairedPeer(peerA, sampleEndpoint(), sampleHello("lan-a"), verifyTunnel = true)
            assertNull(resA.errorMessage)
            assertEquals(listOf("lan-a"), h.engine.snapshot.lanDirectPeers.map { it.peerDeviceId })

            // Pin + custom endpoint round-trip.
            assertNotNull(h.engine.addCustomEndpoint("lan-a", LanEndpoint("100.88.1.9", 17420, "custom")))
            assertNotNull(h.engine.setPinnedEndpoint("lan-a", "100.88.1.9:17420"))
            assertEquals("100.88.1.9:17420", h.engine.snapshot.primaryLanHost?.pinnedEndpoint)
            assertNotNull(h.engine.removeCustomEndpoint("lan-a", "100.88.1.9:17420"))
            assertNull(h.engine.snapshot.primaryLanHost?.pinnedEndpoint)

            // Pairing a new host B replaces host A cleanly.
            val peerB = samplePeer("lan-b")
            val resB = h.engine.upsertPairedPeer(peerB, sampleEndpoint("192.168.1.50"), sampleHello("lan-b"), verifyTunnel = true)
            assertTrue("lan-a" in resB.removedDeviceIds)
            assertEquals(listOf("lan-b"), h.engine.snapshot.lanDirectPeers.map { it.peerDeviceId })
        } finally {
            h.appScope.dispose()
        }
    }

    @Test
    fun `7 concurrent watch and scope dispose has zero TOCTOU callbacks after dispose returns`() = runBlocking {
        val h = TestHarness()
        try {
            val childScope = h.appScope.fork("ui-observer")
            val enteredCallback = CountDownLatch(1)
            val allowCallbackFinish = CountDownLatch(1)
            val disposed = AtomicBoolean(false)
            val lateCallbacks = AtomicInteger(0)
            val deliveries = AtomicInteger(0)

            h.engine.watch(childScope) { _ ->
                if (disposed.get()) lateCallbacks.incrementAndGet()
                if (deliveries.incrementAndGet() == 1) {
                    enteredCallback.countDown()
                    allowCallbackFinish.await(5, TimeUnit.SECONDS)
                }
            }
            assertEquals(1, h.engine.activeWatcherCount)

            val emitter = launch(Dispatchers.Default) {
                h.engine.recomputeUnifiedDevices()
            }
            assertTrue(enteredCallback.await(5, TimeUnit.SECONDS))

            // Start disposing childScope while delivery #1 is in flight; dispose() MUST drain before returning.
            val disposeJob = launch(Dispatchers.Default) {
                childScope.dispose()
                disposed.set(true)
            }
            // Release in-flight delivery #1, wait for both jobs.
            allowCallbackFinish.countDown()
            emitter.join()
            disposeJob.join()

            assertEquals(0, h.engine.activeWatcherCount)
            // Post-dispose mutations MUST NOT invoke callback.
            repeat(5) { h.engine.recomputeUnifiedDevices() }
            assertEquals(0, lateCallbacks.get())
        } finally {
            h.appScope.dispose()
        }
    }

    @Test
    fun `8 concurrent multi-thread emits with re-entrant dispose stay deadlock-free, monotonic, and zero-late`() =
        runBlocking {
            val h = TestHarness()
            try {
                // Phase A: 30 rounds of 4-thread concurrent high-frequency recomputes + re-entrant
                // synchronous scope.dispose() inside the watcher callback.
                repeat(30) { round ->
                    val childScope = h.appScope.fork("reentrant-stress-$round", Dispatchers.Default)
                    val seenLock = Any()
                    val seenRevisions = ArrayList<Long>()
                    val disposedReturned = AtomicBoolean(false)
                    val reentrantTriggered = AtomicBoolean(false)
                    val postDisposeCallbacks = AtomicInteger(0)
                    val deliveries = AtomicInteger(0)

                    h.engine.watch(childScope, emitCurrent = true) { snap ->
                        if (disposedReturned.get()) {
                            postDisposeCallbacks.incrementAndGet()
                        }
                        synchronized(seenLock) {
                            seenRevisions.add(snap.revision)
                        }
                        // Callback #1 is the synchronous emitCurrent; callback #2 executes under
                        // real 4-thread contention on entry.serialLock. Re-entrantly disposing
                        // synchronously on the delivering thread MUST NOT deadlock.
                        if (deliveries.incrementAndGet() == 2 && reentrantTriggered.compareAndSet(false, true)) {
                            runBlocking { childScope.dispose() }
                            disposedReturned.set(true)
                        }
                    }

                    val threadCount = 4
                    val ready = CountDownLatch(threadCount)
                    val startGate = CountDownLatch(1)
                    val threads = List(threadCount) {
                        Thread {
                            ready.countDown()
                            startGate.await(5, TimeUnit.SECONDS)
                            repeat(25) {
                                h.engine.recomputeUnifiedDevices()
                            }
                        }.apply { start() }
                    }

                    assertTrue(ready.await(5, TimeUnit.SECONDS))
                    startGate.countDown()
                    for (t in threads) {
                        t.join(5_000L)
                        assertFalse(t.isAlive, "Round $round: emitter thread deadlocked")
                    }

                    withTimeout(5_000L) {
                        childScope.dispose()
                    }
                    disposedReturned.set(true)
                    repeat(5) { h.engine.recomputeUnifiedDevices() }

                    val snapshotRevs = synchronized(seenLock) { seenRevisions.toList() }
                    assertTrue(snapshotRevs.isNotEmpty(), "Round $round: expected at least one delivery")
                    for (i in 1 until snapshotRevs.size) {
                        assertTrue(
                            snapshotRevs[i] > snapshotRevs[i - 1],
                            "Round $round: revisions must be strictly increasing, got $snapshotRevs",
                        )
                    }
                    assertEquals(0, postDisposeCallbacks.get(), "Round $round: callback ran after dispose() returned")
                    assertEquals(0, h.engine.activeWatcherCount, "Round $round: watcher leaked")
                }

                // Phase B: Direct out-of-order & duplicate revision filtering on ScopedSnapshotHub.
                val hub = ScopedSnapshotHub<LanTopologySnapshot>(revisionOf = { it.revision })
                val monoScope = h.appScope.fork("mono-check", Dispatchers.Default)
                val received = mutableListOf<Long>()
                hub.watch(monoScope) { received.add(it.revision) }
                for (rev in listOf(5L, 3L, 5L, 8L, 7L, 10L, 9L, 10L)) {
                    hub.emit(LanTopologySnapshot(revision = rev))
                }
                assertEquals(listOf(5L, 8L, 10L), received)
                monoScope.dispose()
                hub.emit(LanTopologySnapshot(revision = 11L))
                assertEquals(listOf(5L, 8L, 10L), received)
                assertEquals(0, hub.activeCount)
            } finally {
                h.appScope.dispose()
            }
        }

    @Test
    fun `9 ScopedLanDeviceRouteResolver blocks late callbacks from disposed accountScope`() = runBlocking {
        val root = Scope.root("app", dispatcher = Dispatchers.Unconfined)
        try {
            val account1 = root.fork("account:__lan__#1")
            val peer1Old = account1.fork("lan-peer:lan-1")

            var currentPeerScope: Scope? = peer1Old
            val deliveredConnectedScopes = mutableListOf<Scope>()
            val deliveredFailedScopes = mutableListOf<Scope>()
            val route = LanDeviceRoute.Direct(samplePeer("lan-1"))

            val resolver1 = ScopedLanDeviceRouteResolver(
                boundAccountScope = account1,
                resolveRoute = { route },
                currentPeerScope = { currentPeerScope },
                onConnected = { _, _, _, _, _, expectedScope -> deliveredConnectedScopes += expectedScope },
                onFailed = { _, _, _, expectedScope -> deliveredFailedScopes += expectedScope },
            )

            assertNotNull(resolver1.resolve("lan-1"))
            resolver1.onDirectLanConnected("lan-1", sampleEndpoint(), 4L, sampleHello("lan-1"), sampleOpened())
            assertEquals(1, deliveredConnectedScopes.size)
            assertSame(peer1Old, deliveredConnectedScopes.single())

            account1.dispose()
            val account2 = root.fork("account:__lan__#2")
            val peer1New = account2.fork("lan-peer:lan-1")
            currentPeerScope = peer1New

            assertNull(resolver1.resolve("lan-1"))
            resolver1.onDirectLanConnected("lan-1", sampleEndpoint(), 6L, sampleHello("lan-1"), sampleOpened())
            resolver1.onDirectLanFailed("lan-1", RuntimeException("stale disconnect"), revoked = true)
            assertEquals(1, deliveredConnectedScopes.size)
            assertEquals(0, deliveredFailedScopes.size)

            val resolver2 = ScopedLanDeviceRouteResolver(
                boundAccountScope = account2,
                resolveRoute = { route },
                currentPeerScope = { currentPeerScope },
                onConnected = { _, _, _, _, _, expectedScope -> deliveredConnectedScopes += expectedScope },
                onFailed = { _, _, _, expectedScope -> deliveredFailedScopes += expectedScope },
            )
            resolver2.onDirectLanFailed("lan-1", RuntimeException("real disconnect"), revoked = false)
            assertEquals(1, deliveredFailedScopes.size)
            assertSame(peer1New, deliveredFailedScopes.single())
        } finally {
            root.dispose()
        }
    }

    @Test
    fun `10 ScopedLanDeviceRouteResolver never crosses into another account peerScope`() = runBlocking {
        val root = Scope.root("app", dispatcher = Dispatchers.Unconfined)
        try {
            val account1 = root.fork("account:1")
            val account2 = root.fork("account:2")
            val foreignPeerScope = account2.fork("lan-peer:lan-1")

            val deliveredScopes = mutableListOf<Scope>()
            val resolver1 = ScopedLanDeviceRouteResolver(
                boundAccountScope = account1,
                resolveRoute = { null },
                currentPeerScope = { foreignPeerScope },
                onConnected = { _, _, _, _, _, expectedScope -> deliveredScopes += expectedScope },
                onFailed = { _, _, _, expectedScope -> deliveredScopes += expectedScope },
            )

            resolver1.onDirectLanFailed("lan-1", RuntimeException("err"), revoked = false)
            assertEquals(1, deliveredScopes.size)
            assertSame(account1, deliveredScopes.single(), "Must fall back to boundAccountScope, never foreign peerScope")
        } finally {
            root.dispose()
        }
    }
}
