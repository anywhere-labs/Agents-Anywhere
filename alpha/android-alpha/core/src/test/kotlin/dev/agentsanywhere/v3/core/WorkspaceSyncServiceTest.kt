package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.mountCoreDomainServices
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.WatchErrorClassifier
import dev.agentsanywhere.v3.core.sync.WatchErrorKind
import dev.agentsanywhere.v3.core.sync.WatchRetryPolicy
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncService
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import io.github.t4wefan.meshcall.MethodNotFoundException
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * 0ms deterministic unit tests for Layer 4 [WorkspaceSyncService]
 * (1:1 mirror of iOS `WorkspaceSyncServiceTests.swift`).
 */
class WorkspaceSyncServiceTest {

    private class WatchFakeRpc(
        private val onWatch: (Int) -> Flow<JsonElement>,
    ) : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val watchAttempts = AtomicInteger(0)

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
        ): Flow<JsonElement> {
            val attempt = watchAttempts.incrementAndGet()
            return onWatch(attempt)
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

        override fun withOptions(options: CallOptions): MeshCallRpc = this
    }

    private suspend fun awaitCondition(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!predicate()) {
                yield()
            }
        }
    }

    @Test
    fun `1 startDeviceWatch receives events and backs off 1s 2s 4s in 0ms then resets after 10s healthy`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L, initialMonotonicMs = 0L)
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val attempt4Events = Channel<JsonElement>(Channel.UNLIMITED)
        val attempt4Opened = CompletableDeferred<Unit>()
        val attempt5Opened = CompletableDeferred<Unit>()
        val receivedEvents = Collections.synchronizedList(mutableListOf<DeviceWatchEvent>())
        val retryableCount = AtomicInteger(0)

        val rpc = WatchFakeRpc { attempt ->
            flow {
                when (attempt) {
                    1, 2, 3 -> throw UnavailableException("transient-$attempt")
                    4 -> {
                        attempt4Opened.complete(Unit)
                        for (item in attempt4Events) {
                            emit(item)
                        }
                        throw UnavailableException("post-healthy-drop")
                    }
                    else -> {
                        attempt5Opened.complete(Unit)
                        CompletableDeferred<Unit>().await()
                    }
                }
            }
        }

        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { rpc }
        val workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, fakeClock)
        mountCoreDomainServices(appScope, accountSession, deviceTopology, workspaceSync = workspaceSync)

        accountSession.rotateAccountScope("cloud:user-1")
        deviceTopology.setCloudDevices(listOf(CloudDeviceInput("dev-1", online = true)))

        val watchScope = assertNotNull(
            workspaceSync.startDeviceWatch(
                deviceId = "dev-1",
                retryPolicy = WatchRetryPolicy(
                    initialBackoffMs = 1_000L,
                    maxBackoffMs = 15_000L,
                    healthyResetMs = 10_000L,
                    maxJitterMs = 0L,
                ),
                onEvent = { ev -> receivedEvents.add(ev) },
                onRetryableError = { retryableCount.incrementAndGet() },
            ),
        )
        assertTrue(watchScope.isLive)

        // Attempt 1 fails immediately -> parks in 1,000ms FakeClock sleep.
        awaitCondition { retryableCount.get() == 1 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(999L)
        yield()
        assertEquals(1, rpc.watchAttempts.get())
        fakeClock.advanceBy(1L)

        // Attempt 2 fails immediately -> parks in 2,000ms FakeClock sleep.
        awaitCondition { retryableCount.get() == 2 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(1_999L)
        yield()
        assertEquals(2, rpc.watchAttempts.get())
        fakeClock.advanceBy(1L)

        // Attempt 3 fails immediately -> parks in 4,000ms FakeClock sleep.
        awaitCondition { retryableCount.get() == 3 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(3_999L)
        yield()
        assertEquals(3, rpc.watchAttempts.get())
        fakeClock.advanceBy(1L)

        // Attempt 4 stays healthy >= 10s, delivers events, then drops -> backoff resets back to 1,000ms!
        withTimeout(3_000L) { attempt4Opened.await() }
        attempt4Events.send(buildJsonObject { put("type", "snapshot") })
        awaitCondition { receivedEvents.size == 1 }
        assertEquals("snapshot", receivedEvents[0].type)

        fakeClock.advanceBy(10_000L)
        attempt4Events.send(buildJsonObject { put("type", "paired_clients_updated") })
        awaitCondition { receivedEvents.size == 2 }
        assertEquals("paired_clients_updated", receivedEvents[1].type)

        attempt4Events.close()
        awaitCondition { retryableCount.get() == 4 && fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(999L)
        yield()
        assertEquals(4, rpc.watchAttempts.get())
        fakeClock.advanceBy(1L)

        // Attempt 5 starts right at 1,000ms (proving backoff reset from 4s -> 1s).
        withTimeout(3_000L) { attempt5Opened.await() }
        assertEquals(5, rpc.watchAttempts.get())

        appScope.dispose()
        assertEquals(0, fakeClock.pendingSleepCount)
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `2 terminal errors method_not_found permission_denied and tunnelRevoked stop immediately with zero retries`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val errorsByDevice = mapOf<String, Throwable>(
            "dev-old" to MethodNotFoundException("aa.v3.Device/watch missing"),
            "dev-denied" to PermissionDeniedException("not authorized"),
            "dev-revoked" to UnavailableException("transport closed"),
        )
        val rpcs = ConcurrentHashMap<String, WatchFakeRpc>()
        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { id ->
            rpcs.computeIfAbsent(id) {
                WatchFakeRpc { flow { throw errorsByDevice.getValue(id) } }
            }
        }
        val workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, fakeClock)
        accountSession.rotateAccountScope("cloud:user-1")
        deviceTopology.setCloudDevices(
            listOf(
                CloudDeviceInput("dev-old", online = true),
                CloudDeviceInput("dev-denied", online = true),
                CloudDeviceInput("dev-revoked", online = true),
            ),
        )

        val unsupportedFired = CompletableDeferred<Unit>()
        val deniedFired = CompletableDeferred<Throwable>()
        val revokedFired = CompletableDeferred<Throwable>()
        val retryableFired = AtomicInteger(0)

        workspaceSync.startDeviceWatch(
            deviceId = "dev-old",
            onEvent = {},
            onUnsupported = { unsupportedFired.complete(Unit) },
            onRetryableError = { retryableFired.incrementAndGet() },
        )
        workspaceSync.startDeviceWatch(
            deviceId = "dev-denied",
            onEvent = {},
            onTerminalError = { deniedFired.complete(it) },
            onRetryableError = { retryableFired.incrementAndGet() },
        )
        workspaceSync.startDeviceWatch(
            deviceId = "dev-revoked",
            classifyError = { PairingException(PairingErrorCode.TUNNEL_REVOKED, "client revoked") },
            onEvent = {},
            onTerminalError = { revokedFired.complete(it) },
            onRetryableError = { retryableFired.incrementAndGet() },
        )

        withTimeout(3_000L) {
            unsupportedFired.await()
            val deniedErr = deniedFired.await()
            assertTrue(deniedErr is PermissionDeniedException)
            val revokedErr = revokedFired.await()
            assertTrue(revokedErr is PairingException && revokedErr.code == PairingErrorCode.TUNNEL_REVOKED)
        }

        assertEquals(0, retryableFired.get())
        assertEquals(0, fakeClock.pendingSleepCount)
        assertEquals(1, rpcs.getValue("dev-old").watchAttempts.get())
        assertEquals(1, rpcs.getValue("dev-denied").watchAttempts.get())
        assertEquals(1, rpcs.getValue("dev-revoked").watchAttempts.get())
        assertEquals(WatchErrorKind.Unsupported, WatchErrorClassifier.classify(MethodNotFoundException("x")))
        assertEquals(WatchErrorKind.Terminal, WatchErrorClassifier.classify(PermissionDeniedException("x")))
        assertEquals(
            WatchErrorKind.Terminal,
            WatchErrorClassifier.classify(PairingException(PairingErrorCode.TUNNEL_REVOKED, "x")),
        )

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `3 device removal and accountScope rotation cancel watches and FakeClock sleeps with zero abort listener leaks`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) {
            WatchFakeRpc { flow { throw UnavailableException("drop") } }
        }
        val workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, fakeClock)
        val accountScope = assertNotNull(accountSession.rotateAccountScope("cloud:user-1"))
        deviceTopology.setCloudDevices(
            listOf(
                CloudDeviceInput("dev-1", online = true),
                CloudDeviceInput("dev-2", online = true),
            ),
        )

        val dev1Scope = assertNotNull(deviceTopology.deviceScope("dev-1"))
        val dev2Scope = assertNotNull(deviceTopology.deviceScope("dev-2"))
        val controlCancelled = CompletableDeferred<Unit>()
        val sessionsCancelled = CompletableDeferred<Unit>()

        val controlScope = assertNotNull(
            workspaceSync.controlWatchSlot.replace(accountScope, "control-watch") { scope ->
                try {
                    fakeClock.sleep(60_000L, scope = scope)
                } catch (e: CancellationException) {
                    controlCancelled.complete(Unit)
                    throw e
                }
            },
        )
        val sessionsScope = assertNotNull(
            workspaceSync.sessionsListSlot.replace(accountScope, "sessions-list") { scope ->
                try {
                    fakeClock.sleep(60_000L, scope = scope)
                } catch (e: CancellationException) {
                    sessionsCancelled.complete(Unit)
                    throw e
                }
            },
        )

        val dev1Watch = assertNotNull(
            workspaceSync.startDeviceWatch("dev-1", retryPolicy = WatchRetryPolicy(maxJitterMs = 0L), onEvent = {}),
        )
        val dev2Watch = assertNotNull(
            workspaceSync.startDeviceWatch("dev-2", retryPolicy = WatchRetryPolicy(maxJitterMs = 0L), onEvent = {}),
        )

        // All 4 tasks (control, sessions, dev-1 backoff sleep, dev-2 backoff sleep) parked in FakeClock.
        awaitCondition { fakeClock.pendingSleepCount == 4 }
        assertTrue(workspaceSync.isControlWatchActive)
        assertTrue(workspaceSync.isSessionsListActive)
        assertTrue(workspaceSync.isDeviceWatchActive("dev-1"))
        assertTrue(workspaceSync.isDeviceWatchActive("dev-2"))

        // Removing ONLY dev-1 disposes dev1Scope and cancels ONLY dev-1's backoff sleep.
        deviceTopology.setCloudDevices(listOf(CloudDeviceInput("dev-2", online = true)))
        assertTrue(dev1Scope.isDisposed)
        assertTrue(dev1Watch.isDisposed)
        awaitCondition { fakeClock.pendingSleepCount == 3 }
        assertEquals(0, dev1Scope.abortListenerCountForTest)
        assertEquals(0, dev1Watch.abortListenerCountForTest)
        assertTrue(dev2Scope.isLive && dev2Watch.isLive)

        // Rotating accountScope tears down dev-2, controlWatchSlot, and sessionsListSlot atomically.
        accountSession.rotateAccountScope("signed_out")
        withTimeout(3_000L) {
            controlCancelled.await()
            sessionsCancelled.await()
        }
        awaitCondition { fakeClock.pendingSleepCount == 0 }
        assertFalse(workspaceSync.isControlWatchActive)
        assertFalse(workspaceSync.isSessionsListActive)
        assertTrue(dev2Scope.isDisposed)
        assertTrue(dev2Watch.isDisposed)
        assertTrue(controlScope.isDisposed)
        assertTrue(sessionsScope.isDisposed)
        assertEquals(0, dev2Scope.abortListenerCountForTest)
        assertEquals(0, dev2Watch.abortListenerCountForTest)
        assertEquals(0, controlScope.abortListenerCountForTest)
        assertEquals(0, sessionsScope.abortListenerCountForTest)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `5 background pause preserves cacheSave while route switch and disposal cancel all slots cleanly`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val deviceTopology = DeviceTopologyService(appScope, accountSession) {
            WatchFakeRpc { flow { throw UnavailableException("drop") } }
        }
        val workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, fakeClock)
        accountSession.rotateAccountScope("cloud:user-1")
        deviceTopology.setCloudDevices(listOf(CloudDeviceInput("dev-1", online = true)))

        val (devScope, slots) = assertNotNull(workspaceSync.ensureDeviceSlots("dev-1"))
        val sessionCancelled = CompletableDeferred<Unit>()
        val cacheFlushCount = AtomicInteger(0)

        slots.sessionWatch.replace(devScope, "sessions-watch:dev-1") { s ->
            try { fakeClock.sleep(60_000L, scope = s) } catch (e: CancellationException) {
                sessionCancelled.complete(Unit); throw e
            }
        }
        workspaceSync.startDeviceWatch("dev-1", retryPolicy = WatchRetryPolicy(maxJitterMs = 0L), onEvent = {})
        slots.cacheSave.replace(devScope, "cache-save:dev-1") { s ->
            fakeClock.sleep(600L, scope = s)
            if (!s.isDisposed && !devScope.isDisposed) cacheFlushCount.incrementAndGet()
        }
        awaitCondition { fakeClock.pendingSleepCount == 3 }

        // Step 1: pauseDeviceSettingsWatchers cancels ONLY deviceWatch.
        workspaceSync.pauseDeviceSettingsWatchers()
        awaitCondition { fakeClock.pendingSleepCount == 2 }
        assertFalse(workspaceSync.isDeviceWatchActive("dev-1"))
        assertTrue(workspaceSync.isSessionWatchActive("dev-1"))
        assertTrue(workspaceSync.isCacheSaveActive("dev-1"))
        assertTrue(devScope.isLive)

        // Step 2: pauseAllWatchLoopsForBackground cancels sessionWatch too, preserving cacheSave.
        workspaceSync.pauseAllWatchLoopsForBackground()
        withTimeout(3_000L) { sessionCancelled.await() }
        awaitCondition { fakeClock.pendingSleepCount == 1 }
        assertFalse(workspaceSync.isSessionWatchActive("dev-1"))
        assertTrue(workspaceSync.isCacheSaveActive("dev-1"))
        assertTrue(devScope.isLive)

        fakeClock.advanceBy(600L)
        awaitCondition { cacheFlushCount.get() == 1 }
        assertEquals(0, fakeClock.pendingSleepCount)

        // Step 3: Cloud -> Direct LAN route switch recycles devScope and cancels queued cacheSave.
        val cacheSaveCancelledOnRouteSwitch = CompletableDeferred<Unit>()
        slots.cacheSave.replace(devScope, "cache-save:dev-1") { s ->
            try { fakeClock.sleep(600L, scope = s) } catch (e: CancellationException) {
                cacheSaveCancelledOnRouteSwitch.complete(Unit); throw e
            }
        }
        awaitCondition { fakeClock.pendingSleepCount == 1 }

        deviceTopology.reconcileTopology(
            cloud = listOf(CloudDeviceInput("dev-1", online = true)),
            directLan = listOf(dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput("dev-1", reachable = true)),
            relayedLan = emptyList(),
        )
        withTimeout(3_000L) { cacheSaveCancelledOnRouteSwitch.await() }
        assertTrue(devScope.isDisposed)
        assertEquals(0, devScope.abortListenerCountForTest)
        assertEquals(0, fakeClock.pendingSleepCount)
        assertTrue(assertNotNull(deviceTopology.deviceScope("dev-1")).isLive)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }
}
