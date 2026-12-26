@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.agentsanywhere.v3.core.scope

import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.ProxiedHttpResponse
import dev.agentsanywhere.v3.core.auth.RouterTokenEntry
import dev.agentsanywhere.v3.core.cache.InMemoryCacheStore
import dev.agentsanywhere.v3.core.generated.OpenTunnelResponse
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelInfo
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.DriveControlHttpTransport
import dev.agentsanywhere.v3.core.mesh.ThrottledDriveProgressReporter
import dev.agentsanywhere.v3.core.mesh.TunnelIssuer
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.HttpRequest
import dev.agentsanywhere.v3.core.services.HttpResponse
import dev.agentsanywhere.v3.core.services.HttpService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.telemetry.InMemoryTelemetryStore
import dev.agentsanywhere.v3.core.telemetry.RotatingAnonIdProvider
import dev.agentsanywhere.v3.core.telemetry.TelemetryReporter
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull

/**
 * Deterministic `ownerScope.dispose()` leak & cancellation regression tests for all `:core`
 * background/long-lived task owners (1:1 mirror of iOS `CoreTaskLifecycleDisposeTests.swift`).
 */
class CoreTaskLifecycleDisposeTest {

    private class DummyMeshCallRpc(override val scope: CoroutineScope) : MeshCallRpc {
        override suspend fun unary(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): JsonElement = JsonObject(emptyMap())

        override fun serverStream(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): Flow<JsonElement> = flowOf()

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
        ): DuplexCall<JsonElement, JsonElement> = throw UnsupportedOperationException("unused")

        override fun withOptions(options: CallOptions): MeshCallRpc = this
    }

    @Test
    fun telemetryReporterStopsPeriodicFlushesImmediatelyOnOwnerScopeDispose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val ownerScope = Scope.root("telemetry-dispose", dispatcher = dispatcher)
        val fakeClock = FakeClockService(initialNowMs = 1_775_000_000_000L)
        val mockHttp = MockHttpService().apply {
            repeat(5) {
                enqueueJson(200, """{"ok":true,"accepted":1,"dropped":0,"bucket_date":"2026-12-19"}""")
            }
        }
        val anonIds = RotatingAnonIdProvider(InMemoryTelemetryStore())
        val reporter = TelemetryReporter(
            isEnabledProvider = { true },
            serverUrlProvider = { "https://control.example.test/api/control" },
            anonIdProvider = { anonIds.getOrRotate(it) },
            httpService = mockHttp,
            clock = fakeClock,
            ownerScope = ownerScope,
            ioDispatcher = dispatcher,
            envProvider = { emptyMap() },
            flushIntervalMs = 60_000L,
        )

        reporter.recordFeatureUsed("terminal")
        reporter.start()
        advanceUntilIdle()
        assertEquals(1, fakeClock.pendingSleepCount, "Periodic flush loop must suspend on FakeClock")

        // Advance one interval -> exactly 1 HTTP POST.
        fakeClock.advanceBy(60_000L)
        advanceUntilIdle()
        assertEquals(1, mockHttp.recordedRequests.size)
        assertEquals(1, fakeClock.pendingSleepCount)

        // Dispose ownerScope -> periodic sleep cancels immediately, 0 pending sleeps, 0 further requests.
        ownerScope.dispose()
        advanceUntilIdle()
        assertEquals(0, fakeClock.pendingSleepCount, "Disposing ownerScope must cancel FakeClock sleep")
        assertEquals(0, ownerScope.abortListenerCountForTest)

        reporter.recordFeatureUsed("files")
        fakeClock.advanceBy(600_000L)
        reporter.flushAsync()
        assertFalse(reporter.flushNow())
        advanceUntilIdle()
        assertEquals(1, mockHttp.recordedRequests.size, "Zero network requests permitted after ownerScope.dispose()")
    }

    @Test
    fun controlPlaneClientCancelsInFlightHandshakeOnOwnerScopeDispose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val ownerScope = Scope.root("control-dispose", dispatcher = dispatcher)
        val clock = FakeClockService()
        val secrets = InMemorySecureStore()
        val auth = AuthSession(
            secureStore = secrets,
            httpService = MockHttpService(),
            clock = clock,
        )

        val issuerEntered = CompletableDeferred<Unit>()
        val issuerCancelled = CompletableDeferred<Unit>()
        val issuerCalls = AtomicInteger(0)

        val control = ControlPlaneClient(
            auth = auth,
            clock = clock,
            ownerScope = ownerScope,
            ioDispatcher = dispatcher,
            tokenIssuer = {
                issuerCalls.incrementAndGet()
                issuerEntered.complete(Unit)
                try {
                    CompletableDeferred<List<RouterTokenEntry>>().await()
                } catch (err: CancellationException) {
                    issuerCancelled.complete(Unit)
                    throw err
                }
            },
        )

        val callDeferred = async(dispatcher, start = CoroutineStart.UNDISPATCHED) {
            control.listDevices()
        }
        advanceUntilIdle()
        issuerEntered.await()
        assertEquals(1, issuerCalls.get())

        ownerScope.dispose()
        advanceUntilIdle()

        issuerCancelled.await()
        assertFailsWith<CancellationException> { callDeferred.await() }
        assertFailsWith<CancellationException> { control.listDevices() }
        assertEquals(1, issuerCalls.get(), "Disposed ControlPlaneClient must fail fast without redialing")
    }

    @Test
    fun deviceTunnelPoolIsolatesSingleCallerCancelButAbortsImmediatelyOnOwnerScopeDispose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val clock = FakeClockService(initialNowMs = 1_750_000_000_000L)
        val secrets = InMemorySecureStore()
        val connectionCallbacks = AtomicInteger(0)

        // Part A: Single-flight caller cancellation isolation.
        val scopeA = Scope.root("pool-single-flight", dispatcher = dispatcher)
        val handshakeStartedA = CompletableDeferred<Unit>()
        val releaseHandshakeA = CompletableDeferred<Unit>()
        val openCountA = AtomicInteger(0)

        val poolA = DeviceTunnelPool(
            issuer = object : TunnelIssuer {
                override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse =
                    error("unused")
            },
            trustStore = TrustStore(secrets, "acct-a"),
            identityStore = ClientIdentityStore(secrets),
            clock = clock,
            ownerScope = scopeA,
            ioDispatcher = dispatcher,
        )
        poolA.tunnelOpenerForTest = { deviceId ->
            val idx = openCountA.incrementAndGet()
            handshakeStartedA.complete(Unit)
            releaseHandshakeA.await()
            DeviceTunnelPool.PooledTunnel(
                rpc = DummyMeshCallRpc(scopeA.coroutineScope),
                info = DeviceTunnelInfo(
                    deviceId = deviceId,
                    encrypted = false,
                    tunnelId = "tun-$idx",
                    expiresAtMs = clock.nowMs() + 3_600_000L,
                ),
            )
        }

        val caller1 = async(dispatcher) { poolA.tunnel("dev-1") }
        val caller2 = async(dispatcher) { poolA.tunnel("dev-1") }
        advanceUntilIdle()
        handshakeStartedA.await()

        caller1.cancel()
        advanceUntilIdle()
        releaseHandshakeA.complete(Unit)
        advanceUntilIdle()

        val tunnel2 = caller2.await()
        assertEquals("tun-1", tunnel2.info.tunnelId)
        assertEquals(1, openCountA.get())
        scopeA.dispose()

        // Part B: Disposing ownerScope immediately aborts the shared handshake and fires 0 late callbacks.
        val scopeB = Scope.root("pool-dispose", dispatcher = dispatcher)
        val handshakeStartedB = CompletableDeferred<Unit>()
        val handshakeCancelledB = CompletableDeferred<Unit>()
        val openCountB = AtomicInteger(0)

        val poolB = DeviceTunnelPool(
            issuer = object : TunnelIssuer {
                override suspend fun openTunnel(deviceId: String, e2eKey: String?): OpenTunnelResponse =
                    error("unused")
            },
            trustStore = TrustStore(secrets, "acct-b"),
            identityStore = ClientIdentityStore(secrets),
            clock = clock,
            ownerScope = scopeB,
            ioDispatcher = dispatcher,
            onConnectionResult = { _, _, _, _ -> connectionCallbacks.incrementAndGet() },
        )
        poolB.tunnelOpenerForTest = { _ ->
            openCountB.incrementAndGet()
            handshakeStartedB.complete(Unit)
            try {
                CompletableDeferred<DeviceTunnelPool.PooledTunnel>().await()
            } catch (err: CancellationException) {
                handshakeCancelledB.complete(Unit)
                throw err
            }
        }

        val waiter = async(dispatcher) { poolB.tunnel("dev-2") }
        advanceUntilIdle()
        handshakeStartedB.await()

        scopeB.dispose()
        advanceUntilIdle()

        handshakeCancelledB.await()
        assertFailsWith<CancellationException> { waiter.await() }
        assertEquals(0, connectionCallbacks.get(), "Disposing ownerScope must emit 0 late onConnectionResult callbacks")
        assertFailsWith<CancellationException> { poolB.tunnel("dev-2") }
        assertEquals(1, openCountB.get(), "Disposed DeviceTunnelPool must not start new handshakes")
    }

    @Test
    fun subscriptionUsageStoreCancelsInFlightFetchWithoutMutatingErrorOnOwnerScopeDispose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val ownerScope = Scope.root("usage-dispose", dispatcher = dispatcher)
        val clock = FakeClockService(initialNowMs = 1_750_000_000_000L)
        val fetchStarted = CompletableDeferred<Unit>()
        val fetchCancelled = CompletableDeferred<Unit>()

        val store = SubscriptionUsageStore(
            scope = ownerScope.coroutineScope,
            cacheStore = InMemoryCacheStore(),
            clockService = clock,
            fetcher = { _, _, _ ->
                fetchStarted.complete(Unit)
                try {
                    CompletableDeferred<SubscriptionUsageResponse>().await()
                } catch (err: CancellationException) {
                    fetchCancelled.complete(Unit)
                    throw err
                }
            },
        )

        store.load(deviceId = "dev-1", agentId = "claude", force = true)
        advanceUntilIdle()
        fetchStarted.await()
        val versionBeforeDispose = store.version.value

        ownerScope.dispose()
        advanceUntilIdle()

        fetchCancelled.await()
        val entry = store.get("dev-1", "claude")
        assertNull(entry.error, "Scope cancellation must not write a fake error into SubscriptionUsageStore")
        assertEquals(versionBeforeDispose, store.version.value, "Scope cancellation must not bump version after dispose")
    }

    @Test
    fun attachmentTransferAndProgressReporterStopCleanlyOnOwnerScopeDispose() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val ownerScope = Scope.root("attachment-dispose", dispatcher = dispatcher)
        val clock = FakeClockService(initialNowMs = 10_000L, initialMonotonicMs = 10_000L)

        // 1. ThrottledDriveProgressReporter bound to ownerScope cancels in-flight progress cleanly.
        val progressStarted = CompletableDeferred<Unit>()
        val progressCancelled = CompletableDeferred<Unit>()
        val progressCalls = AtomicInteger(0)
        val reporter = ThrottledDriveProgressReporter(
            totalBytes = 10_000L,
            scope = ownerScope.coroutineScope,
            clock = clock,
            intervalMs = 1_000L,
            send = { _ ->
                progressCalls.incrementAndGet()
                progressStarted.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (err: CancellationException) {
                    progressCancelled.complete(Unit)
                    throw err
                }
            },
        )
        clock.advanceBy(1_000L)
        reporter.report(2_000L)
        advanceUntilIdle()
        progressStarted.await()

        // 2. AttachmentTransferService presigned PUT bound to ownerScope cancels immediately on dispose.
        val uploadStarted = CompletableDeferred<Unit>()
        val uploadCancelled = CompletableDeferred<Unit>()
        val suspendingHttp = object : HttpService {
            override suspend fun request(req: HttpRequest, scope: Scope?): HttpResponse =
                error("unexpected request")

            override suspend fun upload(
                req: HttpRequest,
                chunkSizeBytes: Int,
                onBytesSent: ((sentBytes: Long, totalBytes: Long) -> Unit)?,
                scope: Scope?,
            ): HttpResponse {
                uploadStarted.complete(Unit)
                val gate = CompletableDeferred<HttpResponse>()
                val detach = scope?.onAbort {
                    gate.cancel(CancellationException("scope disposed"))
                }
                return try {
                    gate.await()
                } catch (err: CancellationException) {
                    uploadCancelled.complete(Unit)
                    throw err
                } finally {
                    detach?.invoke()
                }
            }
        }
        val controlHttp = DriveControlHttpTransport { method, path, _, _ ->
            if (method == "POST" && path == "/drive/uploads") {
                ProxiedHttpResponse(
                    status = 200,
                    headers = emptyMap(),
                    body = """{"file":{"id":"file-1"},"upload":{"url":"https://s3.example.test/put","headers":{}}}""".toByteArray(),
                )
            } else {
                ProxiedHttpResponse(status = 200, headers = emptyMap(), body = """{"ok":true}""".toByteArray())
            }
        }
        val transfer = AttachmentTransferService(
            controlHttp = controlHttp,
            tunnels = null,
            httpService = suspendingHttp,
            clock = clock,
            ownerScope = ownerScope,
        )

        val uploadJob = launch(dispatcher) {
            runCatching {
                transfer.uploadToDriveFolder(
                    filename = "big.bin",
                    mimeType = "application/octet-stream",
                    data = ByteArray(1024),
                    folder = "/Transfers",
                )
            }
        }
        advanceUntilIdle()
        uploadStarted.await()

        ownerScope.dispose()
        advanceUntilIdle()

        progressCancelled.await()
        uploadCancelled.await()
        uploadJob.join()
        assertEquals(0, ownerScope.abortListenerCountForTest)

        clock.advanceBy(10_000L)
        reporter.report(8_000L)
        advanceUntilIdle()
        assertEquals(1, progressCalls.get(), "Zero late progress sends permitted after ownerScope.dispose()")
    }
}
