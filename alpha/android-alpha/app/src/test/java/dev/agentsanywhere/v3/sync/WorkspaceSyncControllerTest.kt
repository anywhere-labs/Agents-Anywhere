package dev.agentsanywhere.v3.sync

import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.AgentsEvent
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.ListSessionsOnceResponseDeviceSessionResult
import dev.agentsanywhere.v3.core.generated.ProjectsListResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.lan.LanTunnelOpenResponse
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.SystemClockService
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.ProjectRefreshToken
import dev.agentsanywhere.v3.core.sync.ProjectWatchToken
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncService
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DeviceEffectiveRoute
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import dev.agentsanywhere.v3.core.topology.ScopedLanDeviceRouteResolver
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Deterministic application-entry unit tests for [WorkspaceSyncController] backed by real Layer 4
 * [AccountSessionService] + [DeviceTopologyService] + [WorkspaceSyncService] (single authoritative
 * `device:$deviceId` Scope ownership, shared-fate RPC + watcher + cache teardown, Cloud <-> LAN
 * route switch recycling, background pause preserving queued & in-flight slice writes) and
 * [ScopedLanDeviceRouteResolver].
 */
@OptIn(ExperimentalCoroutinesApi::class)
class WorkspaceSyncControllerTest {

    private class FakeDeviceRpc(dispatcher: CoroutineDispatcher) : MeshCallRpc {
        override val scope: CoroutineScope = CoroutineScope(SupervisorJob() + dispatcher)
        var hangUnary: Boolean = false
        val unaryEntered = CompletableDeferred<Unit>()
        val unaryCancelled = AtomicBoolean(false)

        override suspend fun unary(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): JsonElement {
            if (hangUnary) {
                unaryEntered.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    unaryCancelled.set(true)
                    throw e
                }
            }
            return JsonObject(emptyMap())
        }

        override fun serverStream(
            service: String,
            method: String,
            request: JsonElement,
            options: CallOptions,
        ): Flow<JsonElement> = emptyFlow()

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

    private class FakeWorkspaceSyncHost(dispatcher: CoroutineDispatcher) : WorkspaceSyncHost {
        val rootScope: Scope = Scope.root("app", dispatcher = dispatcher)
        val clock = SystemClockService()
        val accountSessionService: AccountSessionService
        val deviceRpcs = ConcurrentHashMap<String, FakeDeviceRpc>()
        override val deviceTopologyService: DeviceTopologyService
        override val workspaceSyncService: WorkspaceSyncService
        val projectsStore = DeviceProjectsStore("acct-1")

        init {
            mountPeripheralServices(
                rootScope,
                http = MockHttpService(),
                secretStore = InMemorySecretStoreService(),
                clock = clock,
            )
            accountSessionService = AccountSessionService.fromScope(rootScope)
            accountSessionService.rotateAccountScope("cloud:acct-1")
            deviceTopologyService = DeviceTopologyService(rootScope, accountSessionService) { deviceId ->
                deviceRpcs.computeIfAbsent(deviceId) { FakeDeviceRpc(dispatcher) }
            }
            workspaceSyncService = WorkspaceSyncService(
                appScope = rootScope,
                accountSession = accountSessionService,
                deviceTopology = deviceTopologyService,
                clock = clock,
            )
        }

        val currentAccountScope: Scope
            get() = accountSessionService.currentAccountScope ?: rootScope

        override fun accountScope(): Scope = currentAccountScope
        override var debugDemoActive: Boolean = false
        override var isSignedIn: Boolean = true
        override var isSignedInCloud: Boolean = true
        override var canEnterWorkspace: Boolean = true
        override var isAppForegrounded: Boolean = true
        override var shouldKeepSessionWatchersAlive: Boolean = true

        override var lastError: String? = null
        override var devicesError: String? = null
        override var devicesLoaded: Boolean = true
        override var cloudDevices: List<ListDevicesResponseDeviceRecord> = emptyList()
        override var devices: List<ListDevicesResponseDeviceRecord> = emptyList()
            set(value) {
                field = value
                deviceTopologyService.setCloudDevices(
                    value.map { CloudDeviceInput(deviceId = it.id, online = isDeviceAccessible(it)) },
                )
            }
        override var lanDirectPeers: List<LanPeerRecord> = emptyList()
        override var lanRuntimeById: Map<String, LanPeerRuntimeState> = emptyMap()
        override var lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> = emptyMap()
        override var cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> = emptyMap()
        override var deviceInfoById: Map<String, CachedDeviceInfoState> = emptyMap()
        override var sortModeByDevice: Map<String, SessionSortMode> = emptyMap()
        override var encryptedConnectionErrorByDevice: Map<String, String> = emptyMap()
        override var mergeState: SessionMergeState = SessionMerge.createState()
        override var projectsByDevice: Map<String, List<SidebarProjectInput>> = emptyMap()

        val appliedWatchEvents = mutableListOf<Pair<String, AapSessionsWatchEvent>>()
        val savedSlices = mutableListOf<Pair<String, DeviceSessionSlicePayload>>()
        val savedDevicesSnapshots = mutableListOf<List<ListDevicesResponseDeviceRecord>>()
        val invalidatedTunnels = mutableListOf<Pair<String, String?>>()
        var liveUpdateSyncCount: Int = 0

        var onWatchControlDevices: () -> Flow<WatchDevicesEvent> = { emptyFlow() }
        var onOpenSessionsWatch: suspend (String) -> Pair<String, Flow<AapSessionsWatchEvent>> =
            { id -> "tun-$id" to emptyFlow() }
        var onOpenDeviceWatch: suspend (String) -> Pair<String, Flow<DeviceWatchEvent>> =
            { id -> "tun-$id" to emptyFlow() }
        var onUpdateTelemetry: suspend (String, Boolean) -> DeviceSettings = { _, enabled ->
            DeviceSettings(
                idleSleepSeconds = null,
                sortMode = "recent",
                defaultCwd = null,
                deviceName = null,
                deviceColor = null,
                telemetryEnabled = enabled,
            )
        }

        override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean =
            device.presence == "online"

        override fun isLanDevice(deviceId: String): Boolean = false
        override fun isLanDirectDevice(deviceId: String): Boolean = false
        override fun isLanRelayedDevice(deviceId: String): Boolean = false
        override fun isSharedDevice(deviceId: String): Boolean = false
        override fun localE2eeDeviceIds(): Set<String> = emptySet()
        override fun markEncryptedDeviceActivated(deviceId: String) = Unit
        override fun clearCloudLanListUnsupported() = Unit
        override fun recomputeUnifiedDevices(notifyWebViews: Boolean) = Unit
        override fun connectAllLanDirectPeers(forceRefresh: Boolean) = Unit
        override fun applyDeviceEvent(ev: WatchDevicesEvent) = Unit
        override fun applyDevicesSnapshot(list: List<ListDevicesResponseDeviceRecord>) = Unit
        override fun applyDeviceUpsert(device: ListDevicesResponseDeviceRecord) = Unit
        override fun observeWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent) = Unit

        override fun applySessionsWatchEvent(deviceId: String, ev: AapSessionsWatchEvent): Boolean {
            appliedWatchEvents += deviceId to ev
            val existing = mergeState.byDevice[deviceId]
            val nextSessions = existing?.sessions.orEmpty() + MergedSessionSummary(
                id = "sess-${appliedWatchEvents.size}",
                title = "Event ${appliedWatchEvents.size}",
                agent = "codex",
                deviceId = deviceId,
                cwd = "/tmp",
                state = "idle",
                updatedAt = "2026-12-25T12:00:00Z",
            )
            mergeState = SessionMerge.createState(
                mergeState.byDevice.mapValues { (_, slice) ->
                    DeviceSessionSlicePayload(projects = slice.projects, sessions = slice.sessions)
                } + (deviceId to DeviceSessionSlicePayload(projects = emptyList(), sessions = nextSessions)),
            )
            return true
        }

        override fun syncLiveUpdateFromMerged() {
            liveUpdateSyncCount += 1
        }

        override fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) = Unit
        override fun updateLanDirectPeerAppearance(
            peerDeviceId: String,
            name: String?,
            hasColorPatch: Boolean,
            color: String?,
            endpoints: List<LanEndpoint>?,
            relayEnabled: Boolean?,
        ): Boolean = false

        override fun updateTrustNameHintAsync(deviceId: String, name: String?) = Unit
        override fun pushDevicesToActiveWebViews() = Unit
        override fun refreshLiveUpdatesForDeviceChange() = Unit
        override fun beginProjectsWatchStream(deviceId: String): ProjectWatchToken =
            projectsStore.beginWatchStream("acct-1", deviceId)

        override fun isProjectsWatchCurrent(token: ProjectWatchToken): Boolean =
            projectsStore.isCurrentDeviceLifecycle(token)

        override fun applyProjectsWatchSnapshot(
            token: ProjectWatchToken,
            list: List<SidebarProjectInput>,
        ): Boolean = projectsStore.applyWatchSnapshot(token, list)

        override fun applyProjectsWatchUpdated(
            token: ProjectWatchToken,
            list: List<SidebarProjectInput>,
        ): Boolean = projectsStore.applyWatchProjectsUpdated(token, list)

        override fun beginProjectsRefresh(deviceId: String): ProjectRefreshToken =
            projectsStore.beginRefresh("acct-1", deviceId)

        override fun commitProjectsRefresh(
            token: ProjectRefreshToken,
            list: List<SidebarProjectInput>,
        ): Boolean = projectsStore.commitRefresh(token, list)

        override fun isProjectsRefreshCurrent(token: ProjectRefreshToken): Boolean =
            projectsStore.isCurrentDeviceLifecycle(token)

        override fun snapshotProjectsByDevice(): Map<String, List<SidebarProjectInput>> =
            projectsStore.snapshotMap()

        override fun logInfo(message: String) = Unit
        override fun logWarn(message: String) = Unit

        override fun watchControlDevices(): Flow<WatchDevicesEvent> = onWatchControlDevices()
        override suspend fun listControlDevices(): List<ListDevicesResponseDeviceRecord> = devices
        override suspend fun listControlSessionsOnce(): List<ListSessionsOnceResponseDeviceSessionResult> = emptyList()
        override suspend fun renameControlDevice(deviceId: String, name: String) = Unit
        override suspend fun setControlDeviceColor(deviceId: String, color: String?) = Unit
        override suspend fun openAapSessionsWatchStream(deviceId: String) = onOpenSessionsWatch(deviceId)
        override suspend fun openDeviceWatchStream(deviceId: String) = onOpenDeviceWatch(deviceId)
        override suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>> =
            "tun-$deviceId" to emptyFlow()

        override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {
            invalidatedTunnels += deviceId to ifMatching
        }

        override suspend fun invokeDeviceUpdateSettings(deviceId: String, payload: JsonObject) = Unit
        override suspend fun fetchDeviceInfo(deviceId: String): DeviceInfo =
            error("Unexpected fetchDeviceInfo($deviceId)")

        override suspend fun updateDeviceTelemetrySetting(deviceId: String, enabled: Boolean): DeviceSettings =
            onUpdateTelemetry(deviceId, enabled)

        override suspend fun listDeviceProjects(deviceId: String): ProjectsListResponse =
            ProjectsListResponse(emptyList())

        override suspend fun refreshCloudRelayedPeers(hostDeviceId: String) = Unit
        override suspend fun refreshLanJumpPeers(hostDeviceId: String) = Unit

        var onSaveCachedSessionSlice: (suspend (String, DeviceSessionSlicePayload) -> Unit)? = null

        override suspend fun saveCachedDevices(snapshot: List<ListDevicesResponseDeviceRecord>) {
            savedDevicesSnapshots += snapshot
        }

        override suspend fun saveCachedSessionSlice(deviceId: String, payload: DeviceSessionSlicePayload) {
            onSaveCachedSessionSlice?.invoke(deviceId, payload)
            savedSlices += deviceId to payload
        }
    }

    @Test
    fun deviceOfflineCancelsWatchStreamsAndPendingSlicePersistAndBlocksStaleEvents() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(host, ioDispatcher = dispatcher, slicePersistDebounceMs = 600L)
        host.devices = listOf(sampleDevice("dev-1", presence = "online"))

        val sessionEvents = MutableSharedFlow<AapSessionsWatchEvent>(extraBufferCapacity = 4)
        val sessionsWatchStarted = CompletableDeferred<Unit>()
        val sessionsWatchCancelled = AtomicBoolean(false)
        val deviceWatchStarted = CompletableDeferred<Unit>()
        val deviceWatchCancelled = AtomicBoolean(false)

        host.onOpenSessionsWatch = {
            "tun-1" to flow {
                sessionsWatchStarted.complete(Unit)
                try {
                    sessionEvents.collect { emit(it) }
                } catch (e: CancellationException) {
                    sessionsWatchCancelled.set(true)
                    throw e
                }
            }
        }
        host.onOpenDeviceWatch = {
            "tun-1" to flow {
                deviceWatchStarted.complete(Unit)
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    deviceWatchCancelled.set(true)
                    throw e
                }
            }
        }

        controller.syncDeviceWatchers(forceRebuild = false)
        val devScope = controller.currentDeviceScope("dev-1")
        assertNotNull(devScope)
        assertTrue(devScope!!.isLive)
        runCurrent()
        assertTrue(sessionsWatchStarted.isCompleted)
        assertTrue(deviceWatchStarted.isCompleted)

        // Emit one live event -> updates mergeState and arms the 600ms debounced slicePersist.
        sessionEvents.tryEmit(AapSessionsWatchEvent(type = "sessions_snapshot"))
        runCurrent()
        assertEquals(1, host.appliedWatchEvents.size)
        assertEquals(0, host.savedSlices.size)

        // Device goes offline before debounce finishes -> syncDeviceWatchers disposes deviceScope atomically.
        host.devices = listOf(sampleDevice("dev-1", presence = "offline"))
        controller.syncDeviceWatchers(forceRebuild = false)

        assertTrue("deviceScope must synchronously mark disposed", devScope.isDisposed)
        assertNull(controller.currentDeviceScope("dev-1"))
        runCurrent()
        assertTrue("watch_sessions loop must cancel", sessionsWatchCancelled.get())
        assertTrue("Device/watch loop must cancel", deviceWatchCancelled.get())

        // Even if a stale event fires on the old flow and time advances past debounce, nothing mutates or persists.
        sessionEvents.tryEmit(AapSessionsWatchEvent(type = "sessions_snapshot"))
        advanceTimeBy(1_000L)
        runCurrent()
        assertEquals(1, host.appliedWatchEvents.size)
        assertEquals(0, host.savedSlices.size)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun forceRebuildReplacesDeviceScopeAndPreventsOldStreamFromPollutingState() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(host, ioDispatcher = dispatcher, slicePersistDebounceMs = 600L)
        host.devices = listOf(sampleDevice("dev-1", presence = "online"))

        val streamCount = AtomicInteger(0)
        val stream1Events = MutableSharedFlow<AapSessionsWatchEvent>(extraBufferCapacity = 4)
        val stream2Events = MutableSharedFlow<AapSessionsWatchEvent>(extraBufferCapacity = 4)
        val stream1Cancelled = AtomicBoolean(false)
        val stream2Started = CompletableDeferred<Unit>()

        host.onOpenSessionsWatch = {
            when (streamCount.incrementAndGet()) {
                1 -> "tun-old" to flow {
                    try {
                        stream1Events.collect { emit(it) }
                    } catch (e: CancellationException) {
                        stream1Cancelled.set(true)
                        throw e
                    }
                }
                else -> "tun-new" to flow {
                    stream2Started.complete(Unit)
                    stream2Events.collect { emit(it) }
                }
            }
        }
        host.onOpenDeviceWatch = {
            "tun-dev" to flow { CompletableDeferred<Unit>().await() }
        }

        controller.syncDeviceWatchers(forceRebuild = false)
        val scope1 = controller.currentDeviceScope("dev-1")
        assertNotNull(scope1)
        runCurrent()

        // Force rebuild synchronously disposes scope1 and forks a fresh scope2.
        controller.syncDeviceWatchers(forceRebuild = true)
        val scope2 = controller.currentDeviceScope("dev-1")
        assertNotNull(scope2)
        assertNotSame(scope1, scope2)
        assertTrue(scope1!!.isDisposed)
        assertTrue(scope2!!.isLive)
        runCurrent()
        assertTrue(stream1Cancelled.get())
        assertTrue(stream2Started.isCompleted)

        // Late event on old stream #1 is ignored; event on stream #2 applies and persists after debounce.
        stream1Events.tryEmit(AapSessionsWatchEvent(type = "sessions_snapshot"))
        runCurrent()
        assertEquals(0, host.appliedWatchEvents.size)

        stream2Events.tryEmit(AapSessionsWatchEvent(type = "sessions_snapshot"))
        runCurrent()
        assertEquals(1, host.appliedWatchEvents.size)
        advanceTimeBy(650L)
        runCurrent()
        assertEquals(1, host.savedSlices.size)
        assertEquals("dev-1", host.savedSlices.single().first)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun accountScopeDisposeCascadesToAllPerDeviceScopesAndCancelsPendingPersists() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(
            host,
            ioDispatcher = dispatcher,
            slicePersistDebounceMs = 600L,
            devicesPersistDebounceMs = 250L,
        )
        host.devices = listOf(
            sampleDevice("dev-1", presence = "online"),
            sampleDevice("dev-2", presence = "online"),
        )

        val cancelledStreams = AtomicInteger(0)
        val startedStreams = AtomicInteger(0)
        val controlCancelled = AtomicBoolean(false)

        host.onWatchControlDevices = {
            flow {
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    controlCancelled.set(true)
                    throw e
                }
            }
        }
        host.onOpenSessionsWatch = { id ->
            "tun-$id" to flow {
                startedStreams.incrementAndGet()
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    cancelledStreams.incrementAndGet()
                    throw e
                }
            }
        }
        host.onOpenDeviceWatch = { id ->
            "tun-$id" to flow {
                startedStreams.incrementAndGet()
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    cancelledStreams.incrementAndGet()
                    throw e
                }
            }
        }

        controller.startControlPlaneSync()
        runCurrent()
        val scope1 = controller.currentDeviceScope("dev-1")
        val scope2 = controller.currentDeviceScope("dev-2")
        assertNotNull(scope1)
        assertNotNull(scope2)
        assertEquals(4, startedStreams.get())

        // Arm both debounced slice persists and devices persist before account teardown.
        host.mergeState = SessionMerge.createState(
            mapOf(
                "dev-1" to DeviceSessionSlicePayload(emptyList(), emptyList()),
                "dev-2" to DeviceSessionSlicePayload(emptyList(), emptyList()),
            ),
        )
        controller.scheduleSlicePersist("dev-1")
        controller.scheduleSlicePersist("dev-2")
        controller.scheduleDevicesPersist(host.devices)
        runCurrent()

        // Account switch / sign-out disposes accountScope directly — cascades to all deviceScopes.
        val oldAccount = host.currentAccountScope
        oldAccount.disposeAsync()

        assertTrue(scope1!!.isDisposed)
        assertTrue(scope2!!.isDisposed)
        runCurrent()
        assertTrue("Control watch must cancel on accountScope dispose", controlCancelled.get())
        assertEquals("All 4 per-device watch streams must cancel", 4, cancelledStreams.get())
        assertNull(controller.currentDeviceScope("dev-1"))
        assertNull(controller.currentDeviceScope("dev-2"))

        // Advancing virtual time past both debounce intervals must trigger zero cache writes.
        advanceTimeBy(1_000L)
        runCurrent()
        assertEquals(0, host.savedSlices.size)
        assertEquals(0, host.savedDevicesSnapshots.size)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun backgroundWatchStopHelpersPreserveQueuedSlicePersist() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(host, ioDispatcher = dispatcher, slicePersistDebounceMs = 600L)
        host.devices = listOf(sampleDevice("dev-1", presence = "online"))

        val sessionsCancelled = AtomicBoolean(false)
        val deviceWatchCancelled = AtomicBoolean(false)
        host.onOpenSessionsWatch = {
            "tun-1" to flow {
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    sessionsCancelled.set(true)
                    throw e
                }
            }
        }
        host.onOpenDeviceWatch = {
            "tun-1" to flow {
                try {
                    CompletableDeferred<Unit>().await()
                } catch (e: CancellationException) {
                    deviceWatchCancelled.set(true)
                    throw e
                }
            }
        }

        controller.syncDeviceWatchers(forceRebuild = false)
        host.mergeState = SessionMerge.createState(
            mapOf("dev-1" to DeviceSessionSlicePayload(emptyList(), emptyList())),
        )
        controller.scheduleSlicePersist("dev-1")
        runCurrent()

        // Step 1: FGS keep-alive background stops only low-priority Device/watch.
        controller.stopDeviceSettingsWatchersOnly()
        runCurrent()
        assertTrue(deviceWatchCancelled.get())
        assertFalse(sessionsCancelled.get())

        // Step 2: Idle background stops watch_sessions too, while queued slicePersist still flushes.
        controller.stopAllWatchLoopsForBackground()
        runCurrent()
        assertTrue(sessionsCancelled.get())

        advanceTimeBy(650L)
        runCurrent()
        assertEquals(1, host.savedSlices.size)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun scopedLanDeviceRouteResolverBlocksLateCallbacksFromDisposedAccountScope() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = Scope.root("app", dispatcher = dispatcher)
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

        // While account1 is live, resolve works and callbacks run inside peer1Old.
        assertNotNull(resolver1.resolve("lan-1"))
        resolver1.onDirectLanConnected("lan-1", sampleEndpoint(), 4L, sampleHello("lan-1"), sampleOpened())
        runCurrent()
        assertEquals(1, deliveredConnectedScopes.size)
        assertSame(peer1Old, deliveredConnectedScopes.single())

        // Exit & re-enter LAN-only mode: dispose account1, fork fresh account2 + peer1New.
        account1.disposeAsync()
        val account2 = root.fork("account:__lan__#2")
        val peer1New = account2.fork("lan-peer:lan-1")
        currentPeerScope = peer1New

        // Late callbacks from old tunnel pool #1 must be dropped completely.
        assertNull(resolver1.resolve("lan-1"))
        resolver1.onDirectLanConnected("lan-1", sampleEndpoint(), 6L, sampleHello("lan-1"), sampleOpened())
        resolver1.onDirectLanFailed("lan-1", RuntimeException("stale disconnect"), revoked = true)
        runCurrent()
        assertEquals(1, deliveredConnectedScopes.size)
        assertEquals(0, deliveredFailedScopes.size)

        // Fresh resolver #2 bound to account2 delivers normally into peer1New.
        val resolver2 = ScopedLanDeviceRouteResolver(
            boundAccountScope = account2,
            resolveRoute = { route },
            currentPeerScope = { currentPeerScope },
            onConnected = { _, _, _, _, _, expectedScope -> deliveredConnectedScopes += expectedScope },
            onFailed = { _, _, _, expectedScope -> deliveredFailedScopes += expectedScope },
        )
        resolver2.onDirectLanFailed("lan-1", RuntimeException("real disconnect"), revoked = false)
        runCurrent()
        assertEquals(1, deliveredFailedScopes.size)
        assertSame(peer1New, deliveredFailedScopes.single())

        root.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun scopedLanDeviceRouteResolverNeverCrossesIntoAnotherAccountsPeerScope() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = Scope.root("app", dispatcher = dispatcher)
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
        runCurrent()
        assertEquals(1, deliveredScopes.size)
        assertSame("Must fall back to boundAccountScope, never foreign peerScope", account1, deliveredScopes.single())

        root.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun updateDeviceTelemetryDoesNotClobberNewAccountOnFailureAfterAccountSwitch() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(host, ioDispatcher = dispatcher)
        val gate = CompletableDeferred<Unit>()

        host.deviceInfoById = mapOf("dev-1" to CachedDeviceInfoState().patchTelemetry(telemetryEnabled = true))
        host.onUpdateTelemetry = { _, _ ->
            gate.await()
            throw RuntimeException("rpc failed after account switch")
        }

        val job = launch(dispatcher) {
            runCatching { controller.updateDeviceTelemetry("dev-1", enabled = false) }
        }
        runCurrent()
        assertEquals(false, host.deviceInfoById["dev-1"]?.settings?.telemetryEnabled)

        // Account switches while RPC is in flight -> old accountScope rotates and new account clears state.
        host.accountSessionService.rotateAccountScope("cloud:acct-2")
        host.deviceInfoById = emptyMap()

        gate.complete(Unit)
        job.join()
        // Old failure must NOT restore acct-1's previous entry into acct-2's deviceInfoById.
        assertTrue(host.deviceInfoById.isEmpty())

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun rpcWatchersAndCacheSaveShareSingleAuthoritativeDeviceScopeAndDieTogether() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(host, ioDispatcher = dispatcher, slicePersistDebounceMs = 600L)
        host.devices = listOf(sampleDevice("dev-1", presence = "online"))

        val sessionsCancelled = AtomicBoolean(false)
        val deviceWatchCancelled = AtomicBoolean(false)
        host.onOpenSessionsWatch = {
            "tun-1" to flow {
                try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                    sessionsCancelled.set(true); throw e
                }
            }
        }
        host.onOpenDeviceWatch = {
            "tun-1" to flow {
                try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                    deviceWatchCancelled.set(true); throw e
                }
            }
        }

        controller.syncDeviceWatchers(forceRebuild = false)
        val topologyScope = host.deviceTopologyService.deviceScope("dev-1")
        val controllerScope = controller.currentDeviceScope("dev-1")
        assertNotNull(topologyScope)
        assertSame("Controller and DeviceTopologyService must share the exact same deviceScope", topologyScope, controllerScope)

        // Start a hanging RPC on DeviceTopologyService's mounted DeviceClient + a queued slice persist.
        val rpc = host.deviceRpcs.getValue("dev-1")
        rpc.hangUnary = true
        val rpcClient = host.deviceTopologyService.deviceClient("dev-1")!!
        val rpcCancelledInCaller = AtomicBoolean(false)
        val rpcJob = launch(dispatcher) {
            try {
                rpcClient.listProjects()
            } catch (_: CancellationException) {
                rpcCancelledInCaller.set(true)
            }
        }
        host.mergeState = SessionMerge.createState(
            mapOf("dev-1" to DeviceSessionSlicePayload(emptyList(), emptyList())),
        )
        controller.scheduleSlicePersist("dev-1")
        runCurrent()
        assertTrue(rpc.unaryEntered.isCompleted)
        assertTrue(host.workspaceSyncService.isSessionWatchActive("dev-1"))
        assertTrue(host.workspaceSyncService.isDeviceWatchActive("dev-1"))
        assertTrue(host.workspaceSyncService.isCacheSaveActive("dev-1"))

        // Single authoritative disposal via DeviceTopologyService cancels RPC + both watchers + cacheSave atomically!
        host.deviceTopologyService.disposeDeviceScope("dev-1")
        assertTrue(topologyScope!!.isDisposed)
        assertNull(controller.currentDeviceScope("dev-1"))
        runCurrent()
        rpcJob.join()

        assertTrue("Mounted RPC must cancel on single deviceScope dispose", rpc.unaryCancelled.get())
        assertTrue(rpcCancelledInCaller.get())
        assertTrue("watch_sessions must cancel on single deviceScope dispose", sessionsCancelled.get())
        assertTrue("Device/watch must cancel on single deviceScope dispose", deviceWatchCancelled.get())
        advanceTimeBy(1_000L)
        runCurrent()
        assertEquals("Queued slicePersist must cancel on single deviceScope dispose", 0, host.savedSlices.size)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun cloudToLanRouteSwitchRecyclesOnlySwitchedDeviceScopeAndCancelsOldRouteCoroutines() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(host, ioDispatcher = dispatcher, slicePersistDebounceMs = 600L)
        host.devices = listOf(
            sampleDevice("dev-stay", presence = "online"),
            sampleDevice("dev-switch", presence = "online"),
        )

        val staySessionsCancelled = AtomicBoolean(false)
        val switchOldSessionsCancelled = AtomicBoolean(false)
        val switchNewSessionsStarted = CompletableDeferred<Unit>()
        val switchOpenCount = AtomicInteger(0)

        host.onOpenSessionsWatch = { id ->
            when (id) {
                "dev-stay" -> "tun-stay" to flow {
                    try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                        staySessionsCancelled.set(true); throw e
                    }
                }
                else -> when (switchOpenCount.incrementAndGet()) {
                    1 -> "tun-cloud" to flow {
                        try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                            switchOldSessionsCancelled.set(true); throw e
                        }
                    }
                    else -> "tun-lan" to flow {
                        switchNewSessionsStarted.complete(Unit)
                        CompletableDeferred<Unit>().await()
                    }
                }
            }
        }
        host.onOpenDeviceWatch = { id -> "tun-$id" to flow { CompletableDeferred<Unit>().await() } }

        controller.syncDeviceWatchers(forceRebuild = false)
        val stayScope1 = host.deviceTopologyService.deviceScope("dev-stay")!!
        val switchScope1 = host.deviceTopologyService.deviceScope("dev-switch")!!
        val switchRpc = host.deviceRpcs.getValue("dev-switch")
        switchRpc.hangUnary = true
        val switchRpcJob = launch(dispatcher) {
            runCatching { host.deviceTopologyService.deviceClient("dev-switch")!!.listProjects() }
        }
        host.mergeState = SessionMerge.createState(
            mapOf("dev-switch" to DeviceSessionSlicePayload(emptyList(), emptyList())),
        )
        controller.scheduleSlicePersist("dev-switch")
        runCurrent()
        assertTrue(switchRpc.unaryEntered.isCompleted)

        // Switch dev-switch from Cloud -> Direct LAN while dev-stay stays Cloud.
        val transition = host.deviceTopologyService.reconcileTopology(
            cloud = listOf(
                CloudDeviceInput("dev-stay", online = true),
                CloudDeviceInput("dev-switch", online = true),
            ),
            directLan = listOf(DirectLanDeviceInput("dev-switch", reachable = true)),
            relayedLan = emptyList(),
        )
        assertEquals(DeviceEffectiveRoute.CloudRelay, transition.routes["dev-stay"])
        assertEquals(DeviceEffectiveRoute.DirectLan, transition.routes["dev-switch"])
        val stayScope2 = host.deviceTopologyService.deviceScope("dev-stay")!!
        val switchScope2 = host.deviceTopologyService.deviceScope("dev-switch")!!

        assertSame("Unchanged dev-stay must keep exact same scope", stayScope1, stayScope2)
        assertTrue("Switched dev-switch old scope must dispose", switchScope1.isDisposed)
        assertNotSame(switchScope1, switchScope2)
        assertTrue(switchScope2.isLive)

        runCurrent()
        switchRpcJob.join()
        assertFalse(staySessionsCancelled.get())
        assertTrue("Old Cloud watch_sessions must cancel on LAN handoff", switchOldSessionsCancelled.get())
        assertTrue("Old Cloud RPC must cancel on LAN handoff", switchRpc.unaryCancelled.get())

        // Reconciling watchers attaches fresh streams onto dev-switch's new LAN scope without disturbing dev-stay.
        controller.syncDeviceWatchers(forceRebuild = false)
        runCurrent()
        assertTrue(switchNewSessionsStarted.isCompleted)
        assertEquals(2, switchOpenCount.get())

        // Old Cloud-route slicePersist was cancelled on route switch; advancing clock causes zero stale writes.
        advanceTimeBy(1_000L)
        runCurrent()
        assertEquals(0, host.savedSlices.size)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    @Test
    fun backgroundPausePreservesInFlightDiskWriteWhileCancellingWatchLoops() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeWorkspaceSyncHost(dispatcher)
        val controller = WorkspaceSyncController(host, ioDispatcher = dispatcher, slicePersistDebounceMs = 600L)
        host.devices = listOf(sampleDevice("dev-1", presence = "online"))

        val sessionsCancelled = AtomicBoolean(false)
        val deviceWatchCancelled = AtomicBoolean(false)
        val diskWriteStarted = CompletableDeferred<Unit>()
        val diskWriteGate = CompletableDeferred<Unit>()
        val diskWriteCancelled = AtomicBoolean(false)

        host.onOpenSessionsWatch = {
            "tun-1" to flow {
                try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                    sessionsCancelled.set(true); throw e
                }
            }
        }
        host.onOpenDeviceWatch = {
            "tun-1" to flow {
                try { CompletableDeferred<Unit>().await() } catch (e: CancellationException) {
                    deviceWatchCancelled.set(true); throw e
                }
            }
        }
        host.onSaveCachedSessionSlice = { _, _ ->
            diskWriteStarted.complete(Unit)
            try {
                diskWriteGate.await()
            } catch (e: CancellationException) {
                diskWriteCancelled.set(true)
                throw e
            }
        }

        controller.syncDeviceWatchers(forceRebuild = false)
        host.mergeState = SessionMerge.createState(
            mapOf("dev-1" to DeviceSessionSlicePayload(emptyList(), emptyList())),
        )
        controller.scheduleSlicePersist("dev-1")
        // Advance past debounce so saveCachedSessionSlice is actively in-flight on ioDispatcher!
        advanceTimeBy(600L)
        runCurrent()
        assertTrue(diskWriteStarted.isCompleted)

        // App enters background -> pauses both watch loops, MUST NOT cancel the in-flight disk write!
        controller.stopAllWatchLoopsForBackground()
        runCurrent()
        assertTrue(sessionsCancelled.get())
        assertTrue(deviceWatchCancelled.get())
        assertFalse(diskWriteCancelled.get())
        assertTrue(host.deviceTopologyService.deviceScope("dev-1")!!.isLive)

        // Release disk write -> completes and commits cleanly.
        diskWriteGate.complete(Unit)
        runCurrent()
        assertEquals(1, host.savedSlices.size)
        assertEquals("dev-1", host.savedSlices.single().first)

        host.rootScope.disposeAsync()
        advanceUntilIdle()
    }

    private fun sampleDevice(id: String, presence: String = "online") = ListDevicesResponseDeviceRecord(
        id = id,
        name = "Host $id",
        color = "blue",
        platform = "darwin",
        connectorVersion = "3.0.1",
        modeHint = "normal",
        presence = presence,
        ownership = "owner",
        createdAt = "2026-12-25T00:00:00Z",
        lastSeenAt = "2026-12-25T00:00:00Z",
    )

    private fun sampleEndpoint() = LanEndpoint(
        host = "192.168.1.42",
        port = 17420,
        kind = LanEndpointKind.LAN.wire,
    )

    private fun samplePeer(id: String) = LanPeerRecord(
        peerDeviceId = id,
        name = "Studio ($id)",
        deviceColor = "emerald",
        platform = "darwin",
        e2ePublicKey = "pub_$id",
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
        e2ePublicKey = "pub_$id",
    )

    private fun sampleOpened() = LanOpenedTunnel(
        response = LanTunnelOpenResponse(tunnelId = "tun-1"),
        endpoint = sampleEndpoint(),
        wsUrl = "ws://192.168.1.42:17420/mesh",
        clockOffsetMs = 0L,
    )
}
