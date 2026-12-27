package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.AgentIconEntry
import dev.agentsanywhere.v3.core.generated.AgentMark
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
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.DeviceTrustService
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncEngine
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncService
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncTransport
import dev.agentsanywhere.v3.core.sync.refreshDeviceProjects
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.LanTopologyEngine
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class DynamicAgentMarkStoreTest {
    private companion object {
        val LENIENT_JSON = Json { ignoreUnknownKeys = true }
    }

    private fun sampleAgentInfo(
        id: String,
        name: String,
        iconHash: String? = null,
    ): AgentsListResponseAgentInfo = AgentsListResponseAgentInfo(
        agentId = id,
        name = name,
        kind = "plugin",
        protocol = "aap",
        enabled = true,
        status = "running",
        sleeping = false,
        restartRequired = false,
        lastError = null,
        protocolVersion = 1,
        startedAt = null,
        providerId = null,
        sessionCount = 0,
        installed = true,
        program = null,
        missing = null,
        version = null,
        website = null,
        login = null,
        installMethods = emptyList(),
        installJob = null,
        customized = false,
        canSignOut = false,
        scratchDirs = emptyList(),
        defaultScratchDirs = emptyList(),
        agyAppDataDir = null,
        usageSupported = false,
        ccSwitchSupported = false,
        iconHash = iconHash,
    )

    private fun validWireMark(
        viewBox: String = "0 0 24 24",
        path: String = "M4 4 H20 V20 H4 Z",
    ): AgentMark = AgentMark(
        viewBox = viewBox,
        shapes = listOf(
            JsonPrimitive(path),
            buildJsonObject {
                put("d", JsonPrimitive("M8 8 L16 16"))
                put("stroke", JsonPrimitive(2.0))
                put("opacity", JsonPrimitive(0.75))
            },
            buildJsonObject {
                put("d", JsonPrimitive("M6 6 H18 V18 H6 Z M9 9 H15 V15 H9 Z"))
                put("evenOdd", JsonPrimitive(true))
            },
        ),
    )

    @Test
    fun `geometry validation accepts valid shapes and rejects malformed or malicious payloads`() {
        val valid = DynamicAgentMarkStore.validateWireMark(validWireMark(viewBox = "-2 -4 28 32"))
        assertNotNull(valid)
        assertEquals("-2 -4 28 32", valid.viewBox)
        assertEquals(-2f, valid.viewBoxX)
        assertEquals(-4f, valid.viewBoxY)
        assertEquals(28f, valid.viewBoxWidth)
        assertEquals(32f, valid.viewBoxHeight)
        assertEquals(3, valid.shapes.size)
        assertEquals(2f, valid.shapes[1].stroke)
        assertEquals(0.75f, valid.shapes[1].opacity)
        assertTrue(valid.shapes[2].evenOdd)

        // Malformed viewBox
        assertNull(DynamicAgentMarkStore.validate("0 0 24", listOf(JsonPrimitive("M0 0 L10 10"))))
        assertNull(DynamicAgentMarkStore.validate("0 0 0 24", listOf(JsonPrimitive("M0 0 L10 10"))))
        assertNull(DynamicAgentMarkStore.validate("0 0 24 -1", listOf(JsonPrimitive("M0 0 L10 10"))))
        assertNull(DynamicAgentMarkStore.validate("0 0 NaN 24", listOf(JsonPrimitive("M0 0 L10 10"))))

        // Empty or > 64 shapes
        assertNull(DynamicAgentMarkStore.validate("0 0 24 24", emptyList()))
        assertNull(DynamicAgentMarkStore.validate("0 0 24 24", List(65) { JsonPrimitive("M0 0 L1 1") }))

        // Malicious / non-ASCII path strings
        assertNull(DynamicAgentMarkStore.validate("0 0 24 24", listOf(JsonPrimitive("M0 0; alert(1)"))))
        assertNull(DynamicAgentMarkStore.validate("0 0 24 24", listOf(JsonPrimitive("<script>M0 0</script>"))))
        assertNull(DynamicAgentMarkStore.validate("0 0 24 24", listOf(JsonPrimitive("url(#evil)"))))

        // Invalid stroke / opacity / evenOdd
        assertNull(
            DynamicAgentMarkStore.validate(
                "0 0 24 24",
                listOf(buildJsonObject { put("d", JsonPrimitive("M0 0 L10 10")); put("stroke", JsonPrimitive(0.0)) }),
            ),
        )
        assertNull(
            DynamicAgentMarkStore.validate(
                "0 0 24 24",
                listOf(buildJsonObject { put("d", JsonPrimitive("M0 0 L10 10")); put("stroke", JsonPrimitive(65.0)) }),
            ),
        )
        assertNull(
            DynamicAgentMarkStore.validate(
                "0 0 24 24",
                listOf(buildJsonObject { put("d", JsonPrimitive("M0 0 L10 10")); put("opacity", JsonPrimitive(0.0)) }),
            ),
        )
        assertNull(
            DynamicAgentMarkStore.validate(
                "0 0 24 24",
                listOf(buildJsonObject { put("d", JsonPrimitive("M0 0 L10 10")); put("opacity", JsonPrimitive(1.5)) }),
            ),
        )
        assertNull(
            DynamicAgentMarkStore.validate(
                "0 0 24 24",
                listOf(buildJsonObject { put("d", JsonPrimitive("M0 0 L10 10")); put("evenOdd", JsonPrimitive(false)) }),
            ),
        )

        // Oversized (> 8192 bytes)
        val hugePath = "M0 0 " + "L10 10 ".repeat(1400)
        assertNull(DynamicAgentMarkStore.validate("0 0 24 24", listOf(JsonPrimitive(hugePath))))
    }

    @Test
    fun `cache storage persistence hydrates cleanly and enforces 256 KiB LRU eviction`() {
        val storage = InMemoryCacheStorage()
        val writer = DynamicAgentMarkStore(cacheStorage = storage)
        for (i in 0 until 25) {
            val path = "M0 0 " + "L${i % 9 + 1} ${i % 7 + 1} ".repeat(90)
            assertTrue(
                writer.putMark(
                    iconHash = "hash-$i",
                    mark = AgentMark(viewBox = "0 0 24 24", shapes = listOf(JsonPrimitive(path))),
                    agentId = "agent-$i",
                    deviceId = "dev-cache",
                ),
            )
        }

        // Compact 4 KiB budget evicts oldest marks while keeping newest
        val compact = writer.encodeSnapshotBytes(maxBytes = 4_096)
        assertNotNull(compact)
        assertTrue(compact.size <= 4_096)
        val compactReader = DynamicAgentMarkStore()
        assertTrue(compactReader.importSnapshotBytes(compact) > 0)
        assertNotNull(compactReader.markForHash("hash-24"))
        assertNull(compactReader.markForHash("hash-0"))

        // Cold restart hydrateSync recovers persisted marks from CacheStorageService
        val coldReader = DynamicAgentMarkStore(cacheStorage = storage)
        val restored = coldReader.hydrateSync()
        assertTrue(restored > 0)
        assertNotNull(coldReader.resolveMark("agent-24", deviceId = "dev-cache"))
        assertEquals("hash-24", coldReader.resolveLoadedIconHash("agent-24", deviceId = "dev-cache"))
    }

    @Test
    fun `deduplicates shared hashes and releases old hash if agent hash changes in flight`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = Scope.root("test-dedup", dispatcher = dispatcher)
        val store = DynamicAgentMarkStore(ioDispatcher = dispatcher)
        val gate = CompletableDeferred<Unit>()
        val fetchedCalls = mutableListOf<List<String>>()

        val missing = store.registerAgents(
            deviceId = "dev-1",
            items = listOf(
                DynamicAgentRegistration("plugin-a", name = "Plugin A", iconHash = "shared-hash"),
                DynamicAgentRegistration("plugin-b", name = "Plugin B", iconHash = "shared-hash"),
            ),
            scope = scope,
            fetcher = { ids ->
                fetchedCalls += ids
                gate.await()
                error("simulated offline failure")
            },
        )
        assertEquals(listOf("plugin-a"), missing)
        assertEquals("Plugin A", store.displayName("plugin-a"))
        assertEquals("Plugin B", store.displayName("plugin-b"))
        runCurrent()
        assertEquals(listOf(listOf("plugin-a")), fetchedCalls)

        // Agent hash changes while first request is still in flight
        val duringFlight = store.registerAgents(
            deviceId = "dev-1",
            items = listOf(DynamicAgentRegistration("plugin-a", name = "Plugin A", iconHash = "hash-v2")),
            scope = scope,
            fetcher = { emptyMap() },
        )
        assertTrue(duringFlight.isEmpty())

        // Release gate -> failure clears inFlightDeviceAgentHash without leaking "shared-hash"
        gate.complete(Unit)
        advanceUntilIdle()

        val retryOld = store.registerAgents(
            deviceId = "dev-1",
            items = listOf(DynamicAgentRegistration("plugin-b", name = "Plugin B", iconHash = "shared-hash")),
        )
        assertEquals(listOf("plugin-b"), retryOld)

        scope.dispose()
        advanceUntilIdle()
    }

    @Test
    fun `backward compatibility decodes legacy AgentsListResponseAgentInfo without icon_hash or capabilities`() {
        val legacyJson = """
            {
              "agent_id": "codex",
              "name": "Codex",
              "kind": "builtin",
              "protocol": "aap",
              "enabled": true,
              "status": "running",
              "sleeping": false,
              "restart_required": false,
              "last_error": null,
              "protocol_version": 1,
              "started_at": null,
              "provider_id": null,
              "session_count": 1,
              "installed": true,
              "program": null,
              "missing": null,
              "version": null,
              "website": null,
              "login": null,
              "install_methods": [],
              "customized": false,
              "can_sign_out": true,
              "scratch_dirs": [],
              "default_scratch_dirs": [],
              "agy_app_data_dir": null,
              "usage_supported": true,
              "cc_switch_supported": false
            }
        """.trimIndent()
        val decoded = LENIENT_JSON.decodeFromString(
            AgentsListResponseAgentInfo.serializer(),
            legacyJson,
        )
        assertEquals("codex", decoded.agentId)
        assertNull(decoded.iconHash)
        assertNull(decoded.capabilities)
    }

    @Test
    fun `WorkspaceSyncEngine refreshDeviceProjects auto-fetches agents and batches getAgentIcons at 64`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val appScope = Scope.root("app", dispatcher = dispatcher)
        val http = MockHttpService()
        val clock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val secureStore = InMemorySecureStore()
        val cacheStorage = InMemoryCacheStorage()
        mountPeripheralServices(
            scope = appScope,
            http = http,
            secretStore = InMemorySecretStoreService(),
            clock = clock,
            cacheStorage = cacheStorage,
        )
        val accountSession = AccountSessionService.fromScope(appScope, fallbackSecureStore = secureStore)
        accountSession.rotateAccountScope("cloud:acct-icons")
        val deviceTopology = DeviceTopologyService(appScope, accountSession) { NoopIconRpc() }
        val deviceTrust = DeviceTrustService(TrustStore(secureStore, "acct-icons"))
        val lanTopology = LanTopologyEngine(
            appScope = appScope,
            accountSession = accountSession,
            lanStore = LanPeerStore(secureStore, clock),
            deviceTrust = deviceTrust,
            deviceTopology = deviceTopology,
            clock = clock,
        )
        lanTopology.setCloudDevices(
            listOf(
                ListDevicesResponseDeviceRecord(
                    id = "dev-icons",
                    name = "Mac",
                    platform = "darwin",
                    connectorVersion = "3.0.2",
                    modeHint = "normal",
                    presence = "online",
                    createdAt = "2026-12-25T00:00:00Z",
                    lastSeenAt = "2026-12-25T00:00:00Z",
                ),
            ),
        )
        val workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, clock)
        val store = DynamicAgentMarkStore(cacheStorage = cacheStorage, ioDispatcher = dispatcher)
        val requestedBatches = mutableListOf<List<String>>()
        val transport = IconSyncTransport(
            agents = (0 until 70).map { i -> sampleAgentInfo("ext-agent-$i", "Ext $i", iconHash = "h-$i") },
            onGetIcons = { ids ->
                requestedBatches += ids
                ids.associateWith { id ->
                    val idx = id.removePrefix("ext-agent-")
                    AgentIconEntry(
                        iconHash = "h-$idx",
                        mark = AgentMark(viewBox = "0 0 24 24", shapes = listOf(JsonPrimitive("M4 4 H20 V20 H4 Z"))),
                    )
                }
            },
        )
        val engine = WorkspaceSyncEngine(
            appScope = appScope,
            accountSession = accountSession,
            deviceTopology = deviceTopology,
            lanTopology = lanTopology,
            deviceTrust = deviceTrust,
            workspaceSync = workspaceSync,
            appRuntime = FakeAppRuntimeService(AppLifecycleState.FOREGROUND, NetworkConnectivityState.WIFI),
            clock = clock,
            transport = transport,
            ioDispatcher = dispatcher,
            agentMarkStore = store,
        )

        engine.refreshDeviceProjects("dev-icons")
        advanceUntilIdle()

        assertEquals(listOf(64, 6), requestedBatches.map { it.size })
        assertNotNull(store.resolveMark("ext-agent-0", deviceId = "dev-icons"))
        assertNotNull(store.resolveMark("ext-agent-69", deviceId = "dev-icons"))
        assertEquals("Ext 69", store.displayName("ext-agent-69"))
        assertTrue(store.revision.value > 0L)

        // Persisted automatically to Layer 2 CacheStorageService
        val reloaded = DynamicAgentMarkStore(cacheStorage = cacheStorage, ioDispatcher = dispatcher)
        assertTrue(reloaded.hydrateSync() >= 70)
        assertNotNull(reloaded.resolveMark("ext-agent-69", deviceId = "dev-icons"))

        appScope.dispose()
        advanceUntilIdle()
    }

    private class NoopIconRpc : MeshCallRpc {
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

    private class IconSyncTransport(
        private val agents: List<AgentsListResponseAgentInfo>,
        private val onGetIcons: suspend (List<String>) -> Map<String, AgentIconEntry>,
    ) : WorkspaceSyncTransport {
        override fun watchControlDevices(): Flow<WatchDevicesEvent> = emptyFlow()
        override suspend fun listControlDevices(): List<ListDevicesResponseDeviceRecord> = emptyList()
        override suspend fun listControlSessionsOnce(): List<ListSessionsOnceResponseDeviceSessionResult> = emptyList()
        override suspend fun renameControlDevice(deviceId: String, name: String) {}
        override suspend fun setControlDeviceColor(deviceId: String, color: String?) {}
        override suspend fun openAapSessionsWatchStream(deviceId: String): Pair<String, Flow<AapSessionsWatchEvent>> =
            "tun" to emptyFlow()
        override suspend fun openDeviceWatchStream(deviceId: String): Pair<String?, Flow<DeviceWatchEvent>> =
            null to emptyFlow()
        override suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>> =
            "tun" to emptyFlow()
        override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {}
        override suspend fun invokeDeviceUpdateSettings(deviceId: String, payload: JsonObject) {}
        override suspend fun fetchDeviceInfo(deviceId: String): DeviceInfo = DeviceInfo(
            deviceId = deviceId,
            deviceName = "Mac",
            deviceColor = null,
            platform = "darwin",
            arch = "arm64",
            hostname = "mac",
            osRelease = "15.0",
            nodeVersion = "22.5.0",
            uptimeSeconds = 10L,
            maxRpcFileBytes = 10_485_760L,
            connectorVersion = "3.0.2",
            mode = "normal",
            allowMcp = true,
            scratchRoot = "/tmp",
            settings = DeviceInfoDeviceSettings(null, "recent", null, "Mac", null),
        )
        override suspend fun updateDeviceSortMode(deviceId: String, sortMode: String): DeviceSettings =
            DeviceSettings(null, sortMode, null, null, null)
        override suspend fun updateDeviceTelemetrySetting(deviceId: String, enabled: Boolean): DeviceSettings =
            DeviceSettings(null, "recent", null, null, null, telemetryEnabled = enabled)
        override suspend fun listDeviceProjects(deviceId: String): ProjectsListResponse =
            ProjectsListResponse(emptyList())
        override suspend fun listDeviceAgents(deviceId: String): List<AgentsListResponseAgentInfo> = agents
        override suspend fun getAgentIcons(deviceId: String, agentIds: List<String>): Map<String, AgentIconEntry> =
            onGetIcons(agentIds)
        override suspend fun getDeviceSessions(deviceId: String): List<AapSession> = emptyList()
        override suspend fun ensureProject(deviceId: String, cwd: String, name: String?): ProjectRecord = error("unused")
        override suspend fun updateProject(deviceId: String, id: String, name: String?, pinned: Boolean?, archived: Boolean?): ProjectRecord = error("unused")
        override suspend fun reorderProject(deviceId: String, id: String, prevId: String?, nextId: String?): ProjectRecord = error("unused")
        override suspend fun deleteProject(deviceId: String, id: String) {}
        override suspend fun setSessionPinned(deviceId: String, sessionId: String, pinned: Boolean): WorkbenchSessionMeta = error("unused")
        override suspend fun reorderSession(deviceId: String, sessionId: String, prevId: String?, nextId: String?): WorkbenchSessionMeta = error("unused")
        override suspend fun markSessionRead(deviceId: String, sessionId: String, unread: Boolean): WorkbenchSessionMeta = error("unused")
        override suspend fun renameSession(deviceId: String, sessionId: String, title: String): WorkbenchSessionMeta = error("unused")
        override suspend fun setSessionArchived(deviceId: String, sessionId: String, archived: Boolean): WorkbenchSessionMeta = error("unused")
        override suspend fun deleteSession(deviceId: String, sessionId: String) {}
        override suspend fun refreshCloudRelayedPeers(hostDeviceId: String) {}
        override suspend fun refreshLanJumpPeers(hostDeviceId: String) {}
        override suspend fun saveCachedDevices(snapshot: List<ListDevicesResponseDeviceRecord>) {}
        override suspend fun saveCachedSessionSlice(deviceId: String, payload: DeviceSessionSlicePayload) {}
        override suspend fun removeCachedSessionSlice(deviceId: String) {}
    }
}
