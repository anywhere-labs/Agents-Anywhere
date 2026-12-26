package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.AgentsEvent
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfoDeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.ListSessionsOnceResponseDeviceSessionResult
import dev.agentsanywhere.v3.core.generated.ProjectRecord
import dev.agentsanywhere.v3.core.generated.ProjectsListResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.generated.WorkbenchSessionMeta
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopedSnapshotHub
import dev.agentsanywhere.v3.core.security.DeviceTrustService
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.services.AppLifecycleState
import dev.agentsanywhere.v3.core.services.FakeAppRuntimeService
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.NetworkConnectivityState
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import dev.agentsanywhere.v3.core.topology.LanTopologyEngine
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * 100% headless JVM unit tests for pure Core [WorkspaceSyncEngine] and shared Layer 1
 * [ScopedSnapshotHub] (migrated and expanded from legacy `:app` `WorkspaceSyncControllerTest.kt`,
 * 1:1 symmetric with iOS `AAClientCoreTests/WorkspaceSyncEngineTests.swift`).
 *
 * Zero Android SDK, zero OkHttp, zero network, zero wall-clock sleeps.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class WorkspaceSyncEngineTest {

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

    private class FakeWorkspaceSyncTransport : WorkspaceSyncTransport {
        var onWatchControlDevices: () -> Flow<WatchDevicesEvent> = { emptyFlow() }
        var onOpenSessionsWatch: suspend (String) -> Pair<String, Flow<AapSessionsWatchEvent>> =
            { "tun-$it" to emptyFlow() }
        var onOpenDeviceWatch: suspend (String) -> Pair<String?, Flow<DeviceWatchEvent>> =
            { "tun-$it" to emptyFlow() }
        var onOpenAgentsWatch: suspend (String) -> Pair<String, Flow<AgentsEvent>> =
            { "tun-$it" to emptyFlow() }
        var onSaveCachedSlice: suspend (String, DeviceSessionSlicePayload) -> Unit = { _, _ -> }
        var onUpdateTelemetry: suspend (String, Boolean) -> DeviceSettings =
            { _, enabled -> sampleDeviceSettings(telemetryEnabled = enabled) }
        var onEnsureProject: suspend (String, String, String?) -> ProjectRecord = { _, cwd, name ->
            sampleProjectRecord(id = "proj-1", cwd = cwd, name = name ?: "App")
        }
        var onUpdateProject: suspend (String, String, String?, Boolean?, Boolean?) -> ProjectRecord =
            { _, id, name, pinned, archived ->
                sampleProjectRecord(
                    id = id,
                    cwd = "/repo",
                    name = name ?: "App",
                    pinned = pinned ?: false,
                    archived = archived ?: false,
                )
            }
        var onDeleteProject: suspend (String, String) -> Unit = { _, _ -> }
        var onSetSessionPinned: suspend (String, String, Boolean) -> WorkbenchSessionMeta =
            { _, sessionId, pinned -> sampleSessionMeta(id = sessionId, pinned = pinned) }
        var onRenameSession: suspend (String, String, String) -> WorkbenchSessionMeta =
            { _, sessionId, title -> sampleSessionMeta(id = sessionId, title = title) }
        var onMarkSessionRead: suspend (String, String, Boolean) -> WorkbenchSessionMeta =
            { _, sessionId, unread -> sampleSessionMeta(id = sessionId, unread = unread) }
        var onDeleteSession: suspend (String, String) -> Unit = { _, _ -> }
        var onListDeviceProjects: suspend (String) -> ProjectsListResponse = { ProjectsListResponse(emptyList()) }
        var onListDeviceAgents: suspend (String) -> List<AgentsListResponseAgentInfo> = { emptyList() }

        val savedSlices = mutableListOf<Pair<String, DeviceSessionSlicePayload>>()
        val removedSlices = mutableListOf<String>()
        val invalidatedTunnels = mutableListOf<Pair<String, String?>>()

        override fun watchControlDevices(): Flow<WatchDevicesEvent> = onWatchControlDevices()
        override suspend fun listControlDevices(): List<ListDevicesResponseDeviceRecord> = emptyList()
        override suspend fun listControlSessionsOnce(): List<ListSessionsOnceResponseDeviceSessionResult> = emptyList()
        override suspend fun renameControlDevice(deviceId: String, name: String) {}
        override suspend fun setControlDeviceColor(deviceId: String, color: String?) {}

        override suspend fun openAapSessionsWatchStream(deviceId: String): Pair<String, Flow<AapSessionsWatchEvent>> =
            onOpenSessionsWatch(deviceId)
        override suspend fun openDeviceWatchStream(deviceId: String): Pair<String?, Flow<DeviceWatchEvent>> =
            onOpenDeviceWatch(deviceId)
        override suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>> =
            onOpenAgentsWatch(deviceId)
        override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {
            invalidatedTunnels += deviceId to ifMatching
        }

        override suspend fun invokeDeviceUpdateSettings(deviceId: String, payload: JsonObject) {}
        override suspend fun fetchDeviceInfo(deviceId: String): DeviceInfo = DeviceInfo(
            deviceId = deviceId,
            deviceName = "Dev $deviceId",
            deviceColor = null,
            platform = "darwin",
            arch = "arm64",
            hostname = "mac",
            osRelease = "15.0",
            nodeVersion = "22.5.0",
            uptimeSeconds = 100L,
            maxRpcFileBytes = 10_485_760L,
            connectorVersion = "3.0.1",
            mode = "normal",
            allowMcp = true,
            scratchRoot = "/tmp",
            settings = DeviceInfoDeviceSettings(
                idleSleepSeconds = null,
                sortMode = "recent",
                defaultCwd = null,
                deviceName = "Dev $deviceId",
                deviceColor = null,
            ),
        )
        override suspend fun updateDeviceSortMode(deviceId: String, sortMode: String): DeviceSettings =
            sampleDeviceSettings(sortMode = sortMode)
        override suspend fun updateDeviceTelemetrySetting(deviceId: String, enabled: Boolean): DeviceSettings =
            onUpdateTelemetry(deviceId, enabled)
        override suspend fun listDeviceProjects(deviceId: String): ProjectsListResponse = onListDeviceProjects(deviceId)
        override suspend fun listDeviceAgents(deviceId: String): List<AgentsListResponseAgentInfo> =
            onListDeviceAgents(deviceId)
        override suspend fun getDeviceSessions(deviceId: String): List<AapSession> = emptyList()

        override suspend fun ensureProject(deviceId: String, cwd: String, name: String?): ProjectRecord =
            onEnsureProject(deviceId, cwd, name)
        override suspend fun updateProject(
            deviceId: String,
            id: String,
            name: String?,
            pinned: Boolean?,
            archived: Boolean?,
        ): ProjectRecord = onUpdateProject(deviceId, id, name, pinned, archived)
        override suspend fun reorderProject(
            deviceId: String,
            id: String,
            prevId: String?,
            nextId: String?,
        ): ProjectRecord = sampleProjectRecord(id = id, cwd = "/repo", name = "App")
        override suspend fun deleteProject(deviceId: String, id: String) = onDeleteProject(deviceId, id)

        override suspend fun setSessionPinned(deviceId: String, sessionId: String, pinned: Boolean): WorkbenchSessionMeta =
            onSetSessionPinned(deviceId, sessionId, pinned)
        override suspend fun reorderSession(
            deviceId: String,
            sessionId: String,
            prevId: String?,
            nextId: String?,
        ): WorkbenchSessionMeta = sampleSessionMeta(id = sessionId)
        override suspend fun markSessionRead(deviceId: String, sessionId: String, unread: Boolean): WorkbenchSessionMeta =
            onMarkSessionRead(deviceId, sessionId, unread)
        override suspend fun renameSession(deviceId: String, sessionId: String, title: String): WorkbenchSessionMeta =
            onRenameSession(deviceId, sessionId, title)
        override suspend fun setSessionArchived(deviceId: String, sessionId: String, archived: Boolean): WorkbenchSessionMeta =
            sampleSessionMeta(id = sessionId, archived = archived)
        override suspend fun deleteSession(deviceId: String, sessionId: String) = onDeleteSession(deviceId, sessionId)

        override suspend fun refreshCloudRelayedPeers(hostDeviceId: String) {}
        override suspend fun refreshLanJumpPeers(hostDeviceId: String) {}

        override suspend fun saveCachedDevices(snapshot: List<ListDevicesResponseDeviceRecord>) {}
        override suspend fun saveCachedSessionSlice(deviceId: String, payload: DeviceSessionSlicePayload) {
            savedSlices += deviceId to payload
            onSaveCachedSlice(deviceId, payload)
        }
        override suspend fun removeCachedSessionSlice(deviceId: String) {
            removedSlices += deviceId
        }
    }

    private class Harness(
        dispatcher: CoroutineDispatcher,
        slicePersistDebounceMs: Long = 600L,
    ) {
        val http = MockHttpService()
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val secureStore = InMemorySecureStore()
        val appScope = Scope.root("app", dispatcher = dispatcher)
        val accountSession: AccountSessionService
        val lanStore = LanPeerStore(secureStore, clock)
        val trustStore = TrustStore(secureStore, "test")
        val deviceTrust = DeviceTrustService(trustStore)
        val deviceTopology: DeviceTopologyService
        val lanTopology: LanTopologyEngine
        val workspaceSync: WorkspaceSyncService
        val appRuntime = FakeAppRuntimeService(
            initialLifecycle = AppLifecycleState.FOREGROUND,
            initialNetwork = NetworkConnectivityState.WIFI,
        )
        val transport = FakeWorkspaceSyncTransport()
        val engine: WorkspaceSyncEngine

        init {
            mountPeripheralServices(appScope, http, InMemorySecretStoreService(), clock)
            accountSession = AccountSessionService.fromScope(appScope, fallbackSecureStore = secureStore)
            accountSession.rotateAccountScope("cloud:acct-1")
            deviceTopology = DeviceTopologyService(appScope, accountSession) { NoopRpc() }
            lanTopology = LanTopologyEngine(
                appScope = appScope,
                accountSession = accountSession,
                lanStore = lanStore,
                deviceTrust = deviceTrust,
                deviceTopology = deviceTopology,
                clock = clock,
            )
            workspaceSync = WorkspaceSyncService(
                appScope = appScope,
                accountSession = accountSession,
                deviceTopology = deviceTopology,
                clock = clock,
            )
            engine = WorkspaceSyncEngine(
                appScope = appScope,
                accountSession = accountSession,
                deviceTopology = deviceTopology,
                lanTopology = lanTopology,
                deviceTrust = deviceTrust,
                workspaceSync = workspaceSync,
                appRuntime = appRuntime,
                clock = clock,
                transport = transport,
                ioDispatcher = dispatcher,
                slicePersistDebounceMs = slicePersistDebounceMs,
            )
        }

        fun setOnlineCloudDevices(vararg ids: String, modeHint: String = "normal") {
            val records = ids.map { sampleDevice(it, presence = "online", modeHint = modeHint) }
            lanTopology.setCloudDevices(records)
        }
    }

    private companion object {
        fun sampleDeviceSettings(
            sortMode: String = "recent",
            telemetryEnabled: Boolean? = null,
        ): DeviceSettings = DeviceSettings(
            idleSleepSeconds = null,
            sortMode = sortMode,
            defaultCwd = null,
            deviceName = null,
            deviceColor = null,
            telemetryEnabled = telemetryEnabled,
        )

        fun sampleProjectRecord(
            id: String,
            cwd: String,
            name: String,
            pinned: Boolean = false,
            archived: Boolean = false,
        ): ProjectRecord = ProjectRecord(
            id = id,
            cwd = cwd,
            name = name,
            pinned = pinned,
            sortKey = "a0",
            archived = archived,
            manual = true,
            createdAt = "2026-12-25T10:00:00Z",
            updatedAt = "2026-12-25T10:00:00Z",
        )

        fun sampleSessionMeta(
            id: String,
            title: String = "Title",
            pinned: Boolean = false,
            unread: Boolean = false,
            archived: Boolean = false,
        ): WorkbenchSessionMeta = WorkbenchSessionMeta(
            id = id,
            nativeSessionId = id,
            agentId = "codex",
            cwd = "/repo",
            title = title,
            pinned = pinned,
            sortKey = "a0",
            unread = unread,
            archived = archived,
            hidden = archived,
            createdAt = "2026-12-25T10:00:00Z",
            updatedAt = "2026-12-25T10:00:00Z",
            selections = emptyMap(),
            layout = null,
        )

        fun sampleDevice(
            id: String,
            presence: String = "online",
            modeHint: String = "normal",
        ): ListDevicesResponseDeviceRecord = ListDevicesResponseDeviceRecord(
            id = id,
            name = "Device $id",
            platform = "darwin",
            connectorVersion = "3.0.1",
            modeHint = modeHint,
            presence = presence,
            createdAt = "2026-12-25T00:00:00Z",
            lastSeenAt = "2026-12-25T00:00:00Z",
        )

        fun sampleSession(
            id: String,
            title: String = "Title $id",
            cwd: String = "/repo",
            pinned: Boolean = false,
            unread: Boolean = false,
        ): AapSession = AapSession(
            id = id,
            agent = AapAgentRef(id = "codex", title = "Codex"),
            title = title,
            cwd = cwd,
            status = "idle",
            createdAt = "2026-12-25T09:00:00Z",
            updatedAt = "2026-12-25T10:00:00Z",
            ext = buildMap {
                put("aa/pinned", JsonPrimitive(pinned))
                put("aa/unread", JsonPrimitive(unread))
            },
        )
    }

    @Test
    fun `1 device offline cancels watch streams and pending slice persist and blocks stale events`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.setOnlineCloudDevices("dev-1")

        val sessionsCancelled = AtomicBoolean(false)
        val deviceWatchCancelled = AtomicBoolean(false)
        val staleEventGate = CompletableDeferred<Unit>()
        val staleEventBlocked = AtomicBoolean(false)

        h.transport.onOpenSessionsWatch = {
            "tun-1" to flow {
                emit(AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleSession("s-1", "Before Offline"))))
                try {
                    staleEventGate.await()
                    emit(AapSessionsWatchEvent(type = "session_upsert", session = sampleSession("s-stale", "Stale")))
                } catch (e: CancellationException) {
                    sessionsCancelled.set(true)
                    staleEventBlocked.set(true)
                    throw e
                }
            }
        }
        h.transport.onOpenDeviceWatch = {
            "tun-1" to flow {
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    deviceWatchCancelled.set(true)
                    throw e
                }
            }
        }

        h.engine.syncDeviceWatchers()
        runCurrent()

        assertEquals(listOf("s-1"), h.engine.snapshot.mergedSessions.map { it.id })
        assertTrue(h.transport.savedSlices.isEmpty(), "Debounced slice persist must not have fired yet")
        val initialDeviceScope = assertNotNull(h.deviceTopology.deviceScope("dev-1"))

        // Device goes offline before debounce expires -> authoritative deviceScope disposes.
        h.lanTopology.setCloudDevices(listOf(sampleDevice("dev-1", presence = "offline")))
        h.engine.syncDeviceWatchers()
        staleEventGate.complete(Unit)
        h.clock.advanceBy(1_000L)
        advanceTimeBy(1_000L)
        runCurrent()

        assertTrue(initialDeviceScope.isDisposed, "Offline device scope must dispose")
        assertTrue(sessionsCancelled.get(), "Sessions watch stream must be cancelled")
        assertTrue(deviceWatchCancelled.get(), "Device watch stream must be cancelled")
        assertTrue(staleEventBlocked.get(), "Stale event must be blocked by cancellation")
        assertTrue(h.transport.savedSlices.isEmpty(), "Pending slice persist must be cancelled when device goes offline")
        assertFalse(h.engine.snapshot.mergedSessions.any { it.id == "s-stale" })

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `2 forceRebuild replaces deviceScope and prevents old stream from polluting state`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.setOnlineCloudDevices("dev-1")

        val streamCounter = AtomicInteger(0)
        val firstCancelled = AtomicBoolean(false)
        val firstGate = CompletableDeferred<Unit>()

        h.transport.onOpenSessionsWatch = {
            val gen = streamCounter.incrementAndGet()
            "tun-$gen" to flow {
                if (gen == 1) {
                    emit(AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleSession("s-old", "Old"))))
                    try {
                        firstGate.await()
                        emit(AapSessionsWatchEvent(type = "session_upsert", session = sampleSession("s-pollute", "Pollute")))
                    } catch (e: CancellationException) {
                        firstCancelled.set(true)
                        throw e
                    }
                } else {
                    emit(AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleSession("s-new", "New"))))
                    CompletableDeferred<Unit>().await()
                }
            }
        }

        h.engine.syncDeviceWatchers()
        runCurrent()
        val scope1 = assertNotNull(h.deviceTopology.deviceScope("dev-1"))
        assertEquals(listOf("s-old"), h.engine.snapshot.mergedSessions.map { it.id })

        h.engine.syncDeviceWatchers(forceRebuild = true)
        firstGate.complete(Unit)
        runCurrent()

        val scope2 = assertNotNull(h.deviceTopology.deviceScope("dev-1"))
        assertNotSame(scope1, scope2)
        assertTrue(scope1.isDisposed)
        assertFalse(scope2.isDisposed)
        assertTrue(firstCancelled.get())
        assertEquals(listOf("s-new"), h.engine.snapshot.mergedSessions.map { it.id })

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `3 accountScope rotation cascades all per-device scopes and cancels pending persists`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.setOnlineCloudDevices("dev-1", "dev-2")

        val cancelledCount = AtomicInteger(0)
        h.transport.onOpenSessionsWatch = { devId ->
            "tun-$devId" to flow {
                emit(AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleSession("s-$devId"))))
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    cancelledCount.incrementAndGet()
                    throw e
                }
            }
        }

        h.engine.syncDeviceWatchers()
        runCurrent()
        val dev1Scope = assertNotNull(h.deviceTopology.deviceScope("dev-1"))
        val dev2Scope = assertNotNull(h.deviceTopology.deviceScope("dev-2"))
        assertEquals(2, h.engine.snapshot.mergedSessions.size)

        // Rotating accountScope triggers WorkspaceSyncEngine's automatic rotation reset.
        h.accountSession.rotateAccountScope("cloud:acct-2")
        h.clock.advanceBy(1_000L)
        advanceTimeBy(1_000L)
        runCurrent()

        assertTrue(dev1Scope.isDisposed)
        assertTrue(dev2Scope.isDisposed)
        assertEquals(2, cancelledCount.get())
        assertTrue(h.transport.savedSlices.isEmpty(), "Pending slice persists from old account must be cancelled")
        assertTrue(h.engine.snapshot.mergedSessions.isEmpty(), "Snapshot must reset cleanly on account rotation")

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `4 background pause cancels live watch loops while preserving queued and in-flight cacheSave`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher, slicePersistDebounceMs = 300L)
        h.setOnlineCloudDevices("dev-1")

        val sessionsCancelled = AtomicBoolean(false)
        val writeEntered = CompletableDeferred<Unit>()
        val allowWriteFinish = CompletableDeferred<Unit>()
        val writeCompleted = AtomicBoolean(false)

        h.transport.onOpenSessionsWatch = {
            "tun-1" to flow {
                emit(AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleSession("s-bg"))))
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    sessionsCancelled.set(true)
                    throw e
                }
            }
        }
        h.transport.onSaveCachedSlice = { _, _ ->
            writeEntered.complete(Unit)
            allowWriteFinish.await()
            writeCompleted.set(true)
        }

        h.engine.syncDeviceWatchers()
        runCurrent()

        // Advance FakeClockService past debounce so disk write enters in-flight state.
        h.clock.advanceBy(350L)
        runCurrent()
        assertTrue(writeEntered.isCompleted, "Debounced cacheSave must have started")

        // Background pause cancels watch loops ONLY — must NOT cancel in-flight cacheSave.
        h.engine.stopAllWatchLoopsForBackground()
        runCurrent()
        assertTrue(sessionsCancelled.get(), "Watch stream must cancel on background pause")
        assertFalse(writeCompleted.get())

        allowWriteFinish.complete(Unit)
        runCurrent()
        assertTrue(writeCompleted.get(), "In-flight cacheSave must complete cleanly after background pause")
        assertEquals(1, h.transport.savedSlices.size)

        // Also test queued (pre-debounce) slice persist surviving background pause.
        h.transport.onSaveCachedSlice = { _, _ -> }
        h.engine.scheduleSlicePersist("dev-1")
        runCurrent()
        h.engine.stopAllWatchLoopsForBackground()
        runCurrent()
        h.clock.advanceBy(400L)
        runCurrent()
        assertEquals(2, h.transport.savedSlices.size, "Queued cacheSave must flush despite background watch pause")

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `5 updateDeviceTelemetry failure after account switch never clobbers new account`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.setOnlineCloudDevices("dev-1")

        val gate = CompletableDeferred<Unit>()
        h.engine.patchDeviceInfoAndSortMode("dev-1", sortMode = SessionSortMode.RECENT) {
            CachedDeviceInfoState().patchTelemetry(telemetryEnabled = true)
        }
        h.transport.onUpdateTelemetry = { _, _ ->
            gate.await()
            throw RuntimeException("rpc failed after account switch")
        }

        val job = launch(dispatcher) {
            runCatching { h.engine.updateDeviceTelemetry("dev-1", enabled = false) }
        }
        runCurrent()
        assertEquals(false, h.engine.snapshot.deviceInfoById["dev-1"]?.settings?.telemetryEnabled)

        // Switch account while telemetry RPC is in flight.
        h.accountSession.rotateAccountScope("cloud:acct-2")
        runCurrent()
        assertTrue(h.engine.snapshot.deviceInfoById.isEmpty())

        gate.complete(Unit)
        job.join()
        assertTrue(
            h.engine.snapshot.deviceInfoById.isEmpty(),
            "Old telemetry RPC failure must NOT restore acct-1 device info into acct-2",
        )

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `6 RPC watchers and cacheSave share single authoritative deviceScope and die together`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher, slicePersistDebounceMs = 500L)
        h.setOnlineCloudDevices("dev-1")

        val sessionsCancelled = AtomicBoolean(false)
        val deviceWatchCancelled = AtomicBoolean(false)
        h.transport.onOpenSessionsWatch = {
            "tun-1" to flow {
                emit(AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleSession("s-1"))))
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    sessionsCancelled.set(true)
                    throw e
                }
            }
        }
        h.transport.onOpenDeviceWatch = {
            "tun-1" to flow {
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    deviceWatchCancelled.set(true)
                    throw e
                }
            }
        }

        h.engine.syncDeviceWatchers()
        runCurrent()
        val deviceScope = assertNotNull(h.deviceTopology.deviceScope("dev-1"))
        val rpcChildCancelled = AtomicBoolean(false)
        deviceScope.launch {
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                rpcChildCancelled.set(true)
                throw e
            }
        }
        runCurrent()

        // Disposing authoritative deviceScope cancels RPC child, watch loops, AND pending cacheSave together.
        h.deviceTopology.disposeDeviceScope("dev-1")
        h.clock.advanceBy(1_000L)
        advanceTimeBy(1_000L)
        runCurrent()

        assertTrue(deviceScope.isDisposed)
        assertTrue(rpcChildCancelled.get())
        assertTrue(sessionsCancelled.get())
        assertTrue(deviceWatchCancelled.get())
        assertTrue(h.transport.savedSlices.isEmpty())

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `7 cloud-to-LAN route switch recycles only switched deviceScope and keeps neighbor alive`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.setOnlineCloudDevices("dev-1", "dev-2")

        val dev1Cancelled = AtomicBoolean(false)
        val dev2Cancelled = AtomicBoolean(false)
        h.transport.onOpenSessionsWatch = { devId ->
            "tun-$devId" to flow {
                emit(AapSessionsWatchEvent(type = "sessions_snapshot", sessions = listOf(sampleSession("s-$devId"))))
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    if (devId == "dev-1") dev1Cancelled.set(true) else dev2Cancelled.set(true)
                    throw e
                }
            }
        }

        h.engine.syncDeviceWatchers()
        runCurrent()
        val dev1ScopeBefore = assertNotNull(h.deviceTopology.deviceScope("dev-1"))
        val dev2ScopeBefore = assertNotNull(h.deviceTopology.deviceScope("dev-2"))

        // Switch dev-1 from cloud to LAN direct while dev-2 remains unchanged on cloud.
        h.deviceTopology.setDirectLanDevices(
            listOf(DirectLanDeviceInput(deviceId = "dev-1", reachable = true)),
        )
        runCurrent()

        val dev1ScopeAfter = assertNotNull(h.deviceTopology.deviceScope("dev-1"))
        val dev2ScopeAfter = assertNotNull(h.deviceTopology.deviceScope("dev-2"))
        assertTrue(dev1ScopeBefore.isDisposed, "Switched device scope must be recycled")
        assertNotSame(dev1ScopeBefore, dev1ScopeAfter)
        assertTrue(dev1Cancelled.get(), "Switched device stream must be cancelled")
        assertSame(dev2ScopeBefore, dev2ScopeAfter, "Neighbor device scope must remain untouched")
        assertFalse(dev2Cancelled.get(), "Neighbor device stream must NOT be interrupted")

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `8 optimistic project and session mutations update immediately and roll back narrowly on failure`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val h = Harness(dispatcher)
        h.setOnlineCloudDevices("dev-1")

        // Seed initial session via snapshot event.
        h.transport.onOpenSessionsWatch = {
            "tun-1" to flow {
                emit(
                    AapSessionsWatchEvent(
                        type = "sessions_snapshot",
                        sessions = listOf(sampleSession("s-1", title = "Original", pinned = false, unread = true)),
                    ),
                )
                CompletableDeferred<Unit>().await()
            }
        }
        h.engine.syncDeviceWatchers()
        runCurrent()

        // 1) Session pin mutation -> commits atomically on RPC success.
        val pinGate = CompletableDeferred<Unit>()
        h.transport.onSetSessionPinned = { _, sessionId, pinned ->
            pinGate.await()
            sampleSessionMeta(id = sessionId, pinned = pinned)
        }
        val pinJob = launch(dispatcher) {
            h.engine.toggleSessionPinned("dev-1", "s-1", pinned = true)
        }
        runCurrent()
        pinGate.complete(Unit)
        pinJob.join()
        assertTrue(h.engine.snapshot.mergedSessions.single().pinned, "Pin must commit cleanly after RPC succeeds")

        // 2) Rename mutation -> fails and leaves title unchanged while preserving pinned == true.
        val renameGate = CompletableDeferred<Unit>()
        h.transport.onRenameSession = { _, _, _ ->
            renameGate.await()
            throw RuntimeException("rename boom")
        }
        val renameJob = launch(dispatcher) {
            h.engine.renameSession("dev-1", "s-1", "New Title")
        }
        runCurrent()
        renameGate.complete(Unit)
        renameJob.join()
        assertEquals("Original", h.engine.snapshot.mergedSessions.single().title, "Failed rename must preserve original title")
        assertTrue(h.engine.snapshot.mergedSessions.single().pinned, "Failed rename must NOT clobber pinned state")

        // 3) Optimistic project creation + hide -> failure rollback preserves clean project store.
        val created = h.engine.createProject("dev-1", cwd = "/repo/a", name = "Repo A")
        val committed = created as? ProjectMutationResult.Committed
        assertNotNull(committed)
        val createdId = committed.value.id
        assertEquals(listOf("Repo A"), h.engine.snapshot.projectsByDevice["dev-1"]?.map { it.name })

        val hideGate = CompletableDeferred<Unit>()
        h.transport.onUpdateProject = { _, _, _, _, _ ->
            hideGate.await()
            throw RuntimeException("hide failed")
        }
        val hideJob = launch(dispatcher) {
            h.engine.hideProject("dev-1", projectId = createdId, cwd = "/repo/a", name = "Repo A")
        }
        runCurrent()
        assertTrue(h.engine.snapshot.projectsByDevice["dev-1"]?.single()?.archived == true, "Hide must apply optimistically")
        hideGate.complete(Unit)
        hideJob.join()
        assertTrue(h.engine.snapshot.projectsByDevice["dev-1"]?.single()?.archived == false, "Failed hide must roll back")

        h.appScope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `9 ScopedSnapshotHub concurrent multi-thread emits with re-entrant dispose stay deadlock-free and monotonic`() =
        runBlocking {
            val appScope = Scope.root("hub-stress", dispatcher = Dispatchers.Default)
            try {
                val hub = ScopedSnapshotHub<WorkspaceSyncSnapshot>(revisionOf = { it.revision })
                repeat(12) { round ->
                    val childScope = appScope.fork("round-$round", Dispatchers.Default)
                    val disposedReturned = AtomicBoolean(false)
                    val postDisposeCallbacks = AtomicInteger(0)
                    val seenLock = Any()
                    val seenRevisions = mutableListOf<Long>()
                    val triggerDispose = AtomicBoolean(false)
                    val seq = AtomicInteger(0)

                    hub.watch(childScope) { snap ->
                        if (disposedReturned.get()) {
                            postDisposeCallbacks.incrementAndGet()
                        }
                        synchronized(seenLock) { seenRevisions.add(snap.revision) }
                        if (triggerDispose.compareAndSet(false, true)) {
                            childScope.disposeAsync()
                        }
                    }

                    val threadCount = 4
                    val ready = CountDownLatch(threadCount)
                    val startGate = CountDownLatch(1)
                    val threads = (0 until threadCount).map {
                        Thread {
                            ready.countDown()
                            startGate.await(5, TimeUnit.SECONDS)
                            repeat(25) {
                                val rev = seq.incrementAndGet().toLong()
                                hub.emit(WorkspaceSyncSnapshot(revision = rev))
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
                    hub.emit(WorkspaceSyncSnapshot(revision = 99_999L))

                    val revs = synchronized(seenLock) { seenRevisions.toList() }
                    assertTrue(revs.isNotEmpty(), "Round $round: expected at least one delivery")
                    for (i in 1 until revs.size) {
                        assertTrue(revs[i] > revs[i - 1], "Round $round: non-monotonic revisions $revs")
                    }
                    assertEquals(0, postDisposeCallbacks.get(), "Round $round: late callback after dispose()")
                    assertEquals(0, hub.activeCount, "Round $round: watcher leaked")
                }

                // Direct out-of-order & duplicate revision filtering check.
                val monoScope = appScope.fork("mono-filter", Dispatchers.Default)
                val received = mutableListOf<Long>()
                hub.watch(monoScope) { received.add(it.revision) }
                for (rev in listOf(4L, 2L, 4L, 7L, 6L, 9L, 9L)) {
                    hub.emit(WorkspaceSyncSnapshot(revision = rev))
                }
                assertEquals(listOf(4L, 7L, 9L), received)
                monoScope.dispose()
                hub.emit(WorkspaceSyncSnapshot(revision = 10L))
                assertEquals(listOf(4L, 7L, 9L), received)
                assertEquals(0, hub.activeCount)
            } finally {
                appScope.dispose()
            }
        }
}
