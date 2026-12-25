package dev.agentsanywhere.v3.topology

import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.generated.LanListPeersResponse
import dev.agentsanywhere.v3.core.generated.LanRelayedPeerInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.lan.LanTunnelOpenResponse
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeState
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.anywherelabs.uikit.MenuRequest
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Deterministic unit tests for [LanTopologyController] verifying per-peer `lanPeerScope` lifecycle
 * isolation on rapid reconnect/remove, `accountScope` cascade teardown on LAN-only exit/sign-out,
 * and 1-hop cloud relay anti-detour + shared-host exclusion (zero wall-clock sleeps).
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LanTopologyControllerTest {

    private class FakeLanTopologyHost(dispatcher: CoroutineDispatcher) : LanTopologyHost {
        val rootScope: Scope = Scope.root("app", dispatcher = dispatcher)
        var currentAccountScope: Scope = rootScope.fork("account:__lan__")

        override fun accountScope(): Scope = currentAccountScope
        override var debugDemoActive: Boolean = false
        override var isSignedInCloud: Boolean = false
        override var canEnterWorkspace: Boolean = true
        override val lanOnlyCacheScopeKey: String = "__lan__"
        override var activeAccountScopeKey: String? = "lan"

        override var lanOnlyMode: Boolean = true
        override var cloudDevices: List<ListDevicesResponseDeviceRecord> = emptyList()
        override var lanDirectPeers: List<LanPeerRecord> = emptyList()
        override var lanRuntimeById: Map<String, LanPeerRuntimeState> = emptyMap()
        override var lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> = emptyMap()
        override var cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> = emptyMap()
        override var lanRelayedPeers: List<LanRelayedPeerEntry> = emptyList()
        override var devices: List<ListDevicesResponseDeviceRecord> = emptyList()
        override var devicesLoaded: Boolean = true
        override var deviceInfoById: Map<String, CachedDeviceInfoState> = emptyMap()
        override var encryptedConnectionErrorByDevice: Map<String, String> = emptyMap()
        override var mergeState: SessionMergeState = SessionMerge.createState()
        override var destination: PrimaryDestination = PrimaryDestination.NewSession()

        override var activeMenu: MenuRequest? = null
        override var drawerOpen: Boolean = false
        override var settingsOpen: Boolean = false
        override var deviceSettingsRequest: DeviceSettingsRequest? = null
        override var panelSheet: PanelSheetState? = null
        override var complexWebSheet: ComplexWebSheetState? = null
        override var addLanDeviceSheetOpen: Boolean = false
        override var addLanFromSignIn: Boolean = false
        override var pendingLanPairingUri: String? = null
        override var debugLanConnectInitialMode: String? = null

        val storedPeers = LinkedHashMap<String, LanPeerRecord>()
        val cleanedDevices = mutableListOf<String>()
        val toasts = mutableListOf<Pair<String, String>>()
        val jumpQueryHosts = mutableListOf<String>()

        var onOpenPeerTunnel: suspend (String, Boolean) -> Unit = { _, _ -> }
        var onFetchLanJumpPeers: suspend (String) -> LanListPeersResponse = { LanListPeersResponse(emptyList()) }
        var onResetAccountScope: ((String) -> Unit)? = null

        override fun completeOnboarding() = Unit

        override fun enterLanMode(): Boolean {
            if (isSignedInCloud) return false
            if (!lanOnlyMode) {
                lanOnlyMode = true
                activeAccountScopeKey = "lan"
                onResetAccountScope?.invoke("lan")
                currentAccountScope.disposeAsync()
                currentAccountScope = rootScope.fork("account:lan")
            }
            return true
        }

        override fun exitLanMode(): Boolean {
            if (!lanOnlyMode) return false
            lanOnlyMode = false
            activeAccountScopeKey = null
            onResetAccountScope?.invoke("signed_out")
            currentAccountScope.disposeAsync()
            currentAccountScope = rootScope.fork("account:signed_out")
            return true
        }

        override fun allStoredLanPeers(): List<LanPeerRecord> = storedPeers.values.toList()
        override fun getStoredLanPeer(deviceId: String): LanPeerRecord? = storedPeers[deviceId]
        override fun upsertStoredLanPeer(record: LanPeerRecord): LanPeerRecord {
            storedPeers[record.peerDeviceId] = record
            return record
        }

        override fun removeStoredLanPeer(deviceId: String) {
            storedPeers.remove(deviceId)
        }

        override fun clearStoredLanPeers() {
            storedPeers.clear()
        }

        override fun updateStoredLanConnectionSuccess(
            peerDeviceId: String,
            winningEndpoint: LanEndpoint,
            remoteEndpoints: List<LanEndpoint>,
            hello: LanHelloPayload,
        ) = Unit

        override fun cancelAllDeviceWatchers() = Unit
        override fun stopConversationWatch(clearState: Boolean) = Unit
        override fun cleanupRemovedDevice(deviceId: String) {
            cleanedDevices += deviceId
        }

        override fun syncDeviceWatchers(forceRebuild: Boolean) = Unit
        override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = device.presence == "online"
        override fun resolveDeviceName(deviceId: String): String =
            devices.firstOrNull { it.id == deviceId }?.name ?: deviceId

        override fun openDevice(deviceId: String) {
            destination = PrimaryDestination.Device(deviceId)
        }

        override fun reconnectActiveConversation(force: Boolean) = Unit
        override fun showToast(message: String, tone: String) {
            toasts += message to tone
        }

        override fun updateTunnelDeviceHints(unifiedDevices: List<ListDevicesResponseDeviceRecord>) = Unit
        override fun pushDevicesToActiveWebViews() = Unit
        override fun publishPushRuntimeSnapshot() = Unit
        override fun refreshLiveUpdatesForDeviceChange() = Unit
        override fun logDebug(message: String) = Unit

        override suspend fun openPeerTunnel(peerDeviceId: String, forceRefresh: Boolean) =
            onOpenPeerTunnel(peerDeviceId, forceRefresh)

        override suspend fun fetchLanJumpPeers(hostDeviceId: String): LanListPeersResponse {
            jumpQueryHosts += hostDeviceId
            return onFetchLanJumpPeers(hostDeviceId)
        }

        override suspend fun refreshDeviceProjects(deviceId: String) = Unit
    }

    @Test
    fun rapidReconnectLanPeerDisposesPreviousPeerScopeAndBlocksStaleFailure() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeLanTopologyHost(dispatcher)
        val controller = LanTopologyController(host)
        val peer = samplePeer("lan-1")
        host.upsertStoredLanPeer(peer)
        host.lanDirectPeers = listOf(peer)

        val attempt = AtomicInteger(0)
        val attempt1Started = CompletableDeferred<Unit>()
        val attempt1Cancelled = AtomicBoolean(false)
        val attempt2Gate = CompletableDeferred<Unit>()

        host.onOpenPeerTunnel = { _, _ ->
            when (attempt.incrementAndGet()) {
                1 -> {
                    attempt1Started.complete(Unit)
                    try {
                        CompletableDeferred<Unit>().await()
                    } catch (e: CancellationException) {
                        attempt1Cancelled.set(true)
                        throw e
                    }
                }
                else -> attempt2Gate.await()
            }
        }

        // First connect attempt spawns peerScope #1.
        controller.connectLanDirectPeer("lan-1")
        val scope1 = controller.currentPeerScope("lan-1")
        assertNotNull(scope1)
        runCurrent()
        assertTrue(attempt1Started.isCompleted)

        // Rapid second reconnect synchronously disposes scope #1 and forks scope #2.
        controller.connectLanDirectPeer("lan-1", forceRefresh = true)
        val scope2 = controller.currentPeerScope("lan-1")
        assertNotNull(scope2)
        assertTrue(scope1!!.isDisposed)
        assertTrue(scope2!!.isLive)
        runCurrent()
        assertTrue(attempt1Cancelled.get())

        // Attempt #2 succeeds -> ONLINE.
        controller.handleDirectLanConnected(
            peerDeviceId = "lan-1",
            winningEndpoint = sampleEndpoint(),
            latencyMs = 5L,
            hello = sampleHello("lan-1"),
            opened = sampleOpened(),
            expectedScope = scope2,
        )
        attempt2Gate.complete(Unit)
        runCurrent()
        assertEquals(LanPeerConnectionStatus.ONLINE, host.lanRuntimeById["lan-1"]?.status)

        // Late stale failure attributed to disposed scope #1 MUST NOT overwrite ONLINE state.
        controller.handleDirectLanFailed(
            peerDeviceId = "lan-1",
            err = RuntimeException("stale timeout from attempt 1"),
            revoked = false,
            expectedScope = scope1,
        )
        assertEquals(LanPeerConnectionStatus.ONLINE, host.lanRuntimeById["lan-1"]?.status)
        assertNull(host.lanRuntimeById["lan-1"]?.lastError)

        host.rootScope.dispose()
    }

    @Test
    fun removeLanPeerDisposesPeerScopeAndIgnoresLateConnectedCallback() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeLanTopologyHost(dispatcher)
        host.lanOnlyMode = false
        val controller = LanTopologyController(host)
        val peer = samplePeer("lan-1")
        host.upsertStoredLanPeer(peer)
        host.lanDirectPeers = listOf(peer)

        val connectStarted = CompletableDeferred<Unit>()
        val connectCancelled = AtomicBoolean(false)
        host.onOpenPeerTunnel = { _, _ ->
            connectStarted.complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                connectCancelled.set(true)
                throw e
            }
        }

        controller.connectLanDirectPeer("lan-1")
        val peerScope = controller.currentPeerScope("lan-1")!!
        runCurrent()
        assertTrue(connectStarted.isCompleted)

        // Remove peer while connect is in flight -> synchronously disposes peerScope & clears route.
        controller.removeLanPeer("lan-1")
        assertTrue(peerScope.isDisposed)
        assertNull(controller.currentPeerScope("lan-1"))
        assertNull(controller.resolveRoute("lan-1"))
        assertTrue(host.lanDirectPeers.isEmpty())
        advanceUntilIdle()
        assertTrue(connectCancelled.get())
        assertEquals(ScopeState.DISPOSED, peerScope.state)

        // Late connected callback MUST NOT resurrect the removed peer.
        controller.handleDirectLanConnected(
            peerDeviceId = "lan-1",
            winningEndpoint = sampleEndpoint(),
            latencyMs = 4L,
            hello = sampleHello("lan-1"),
            opened = sampleOpened(),
            expectedScope = peerScope,
        )
        assertTrue(host.lanDirectPeers.isEmpty())
        assertNull(host.lanRuntimeById["lan-1"])

        host.rootScope.dispose()
    }

    @Test
    fun disconnectLanAndAccountSignOutCascadeCancelAllPeerScopes() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeLanTopologyHost(dispatcher)
        val controller = LanTopologyController(host)
        host.onResetAccountScope = { controller.disposeAllPeerScopes() }

        val peer = samplePeer("lan-1")
        host.upsertStoredLanPeer(peer)
        host.lanDirectPeers = listOf(peer)

        val connectStarted = CompletableDeferred<Unit>()
        val connectCancelled = AtomicBoolean(false)
        host.onOpenPeerTunnel = { _, _ ->
            connectStarted.complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                connectCancelled.set(true)
                throw e
            }
        }

        controller.connectLanDirectPeer("lan-1")
        val peerScope = controller.currentPeerScope("lan-1")!!
        runCurrent()
        assertTrue(connectStarted.isCompleted)
        assertTrue(controller.resolveRoute("lan-1") is LanDeviceRoute.Direct)

        // Exit LAN-only workspace -> cascades cancellation via accountScope & clears routes/peers.
        controller.disconnectLanAndReturnToSignIn()
        assertTrue(peerScope.isDisposed)
        assertNull(controller.currentPeerScope("lan-1"))
        assertNull(controller.resolveRoute("lan-1"))
        assertTrue(host.lanDirectPeers.isEmpty())
        advanceUntilIdle()

        assertTrue(connectCancelled.get())
        assertEquals(ScopeState.DISPOSED, peerScope.state)
        assertTrue(host.currentAccountScope.isLive)

        host.rootScope.dispose()
    }

    @Test
    fun cloudRelayedPeersSkipsSharedHostsAndAppliesAntiDetourDeduplication() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val host = FakeLanTopologyHost(dispatcher)
        host.isSignedInCloud = true
        host.lanOnlyMode = false
        val controller = LanTopologyController(host)

        val ownedHost = sampleCloudDevice("dev-owned", ownership = "owner")
        val sharedHost = sampleCloudDevice("dev-shared", ownership = "shared")
        val legacyHost = sampleCloudDevice("dev-legacy", ownership = "owner")
        host.cloudDevices = listOf(ownedHost, sharedHost, legacyHost)

        host.onFetchLanJumpPeers = { hostId ->
            when (hostId) {
                "dev-owned" -> LanListPeersResponse(
                    peers = listOf(
                        // Should appear as relayed peer (unique, not already a cloud device).
                        LanRelayedPeerInfo(
                            peerDeviceId = "lan-gpu",
                            name = "GPU Box",
                            platform = "linux",
                            status = "online",
                            relayHostDeviceId = "dev-owned",
                            relayHostName = "Owned Mac",
                            allowRelay = true,
                        ),
                        // Anti-detour: `dev-legacy` is already a cloud device, must be filtered out!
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

        controller.refreshCloudRelayedPeers()
        runCurrent()

        // Shared collaborator host was NEVER queried.
        assertEquals(listOf("dev-owned", "dev-legacy"), host.jumpQueryHosts)
        // Anti-detour filtered out `lan-dup-legacy`; only `lan-gpu` appears as relayed.
        assertEquals(listOf("lan-gpu"), host.lanRelayedPeers.map { it.peerDeviceId })
        assertTrue(host.lanRelayedPeers.single().viaCloud)
        assertTrue(controller.resolveRoute("lan-gpu") is LanDeviceRoute.Relayed)

        // Second refresh skips `dev-legacy` because it was cached in `cloudLanListUnsupported`.
        host.jumpQueryHosts.clear()
        controller.refreshCloudRelayedPeers()
        assertEquals(listOf("dev-owned"), host.jumpQueryHosts)

        host.rootScope.dispose()
    }

    private fun sampleEndpoint() = LanEndpoint("192.168.1.42", 17420, LanEndpointKind.LAN.wire)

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

    private fun sampleCloudDevice(id: String, ownership: String) = ListDevicesResponseDeviceRecord(
        id = id,
        name = "Cloud $id",
        color = "blue",
        platform = "darwin",
        connectorVersion = "3.0.1",
        modeHint = "normal",
        presence = "online",
        ownership = ownership,
        createdAt = "2026-12-25T00:00:00Z",
        lastSeenAt = "2026-12-25T00:00:00Z",
    )
}
