package dev.agentsanywhere.v3.state

import android.content.SharedPreferences
import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointProber
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanHttpClient
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPairingCoordinator
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.lan.UnifiedDeviceReconciler
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.mesh.LanDeviceRouteResolver
import dev.agentsanywhere.v3.core.push.NotificationPolicy
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SecureStore
import dev.agentsanywhere.v3.core.sync.DeviceSync
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns LAN-only single-host mode, direct LAN peer store & probe/connect lifecycle,
 * 1-hop LAN jump relay discovery, 1-hop cloud-account relayed peer discovery,
 * and the Add LAN Device sheet state.
 */
@Stable
class LanModeCoordinator(
    private val prefs: SharedPreferences,
    secureStore: SecureStore,
    identityStore: ClientIdentityStore,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isSignedInCloud: Boolean
        val canEnterWorkspace: Boolean
        val isDebugDemoActive: Boolean
        val activeAccountScopeKey: String?
        val cloudDevices: List<ListDevicesResponseDeviceRecord>
        val devices: List<ListDevicesResponseDeviceRecord>
        val tunnelPool: DeviceTunnelPool
        fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean
        fun resolveDeviceName(deviceId: String): String
        fun onRecomputeUnifiedDevices(notifyWebViews: Boolean)
        fun onActivateLanOnlyWorkspaceScope()
        fun onCleanupRemovedDevice(deviceId: String)
        fun onCancelAllDeviceWatchers()
        fun onStopConversationWatch(clearState: Boolean)
        fun onSyncDeviceWatchers(forceRebuild: Boolean)
        suspend fun onRefreshDeviceProjects(deviceId: String)
        fun onReconnectActiveConversation(deviceId: String)
        fun onOpenDevice(deviceId: String)
        fun onResetDestinationToNewSession(deviceId: String? = null)
        fun onClearEncryptedError(deviceId: String)
        fun onResetMergeState()
        fun onCloseAllTunnels()
        fun onClearSheetsAndDrawerForLanExit()
        fun onClearMenuAndDrawerForAddLan()
        fun completeOnboarding()
        fun showToast(message: String, tone: String = "default")
    }

    val lanPeerStore = LanPeerStore(secureStore)
    val lanHttpClient = LanHttpClient()
    val lanProber = LanEndpointProber(lanHttpClient)
    val lanMeshHttpClient = LanHttpClient.defaultDirectMeshOkHttpClient()
    val lanPairingCoordinator = LanPairingCoordinator(lanHttpClient, lanProber, identityStore)

    @Volatile
    var lanRouteSnapshot: Map<String, LanDeviceRoute> = emptyMap()
        private set

    val lanRouteResolver = object : LanDeviceRouteResolver {
        override fun resolve(deviceId: String): LanDeviceRoute? = lanRouteSnapshot[deviceId]

        override fun onDirectLanConnected(
            peerDeviceId: String,
            winningEndpoint: LanEndpoint,
            latencyMs: Long,
            hello: LanHelloPayload,
            opened: LanOpenedTunnel,
        ) {
            scope.launch {
                handleDirectLanConnected(peerDeviceId, winningEndpoint, latencyMs, hello, opened)
            }
        }

        override fun onDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean) {
            scope.launch {
                handleDirectLanFailed(peerDeviceId, err, revoked)
            }
        }
    }

    var lanOnlyMode by mutableStateOf(prefs.getBoolean(PREF_LAN_ONLY_MODE, false))
        private set
    var lanDirectPeers by mutableStateOf<List<LanPeerRecord>>(lanPeerStore.all())
        private set
    var lanRuntimeById by mutableStateOf<Map<String, LanPeerRuntimeState>>(emptyMap())
        private set
    var lanRelayedByHost by mutableStateOf<Map<String, List<LanRelayedPeerEntry>>>(emptyMap())
        private set
    var cloudRelayedByHost by mutableStateOf<Map<String, List<LanRelayedPeerEntry>>>(emptyMap())
        private set
    var lanRelayedPeers by mutableStateOf<List<LanRelayedPeerEntry>>(emptyList())
        private set

    var addLanDeviceSheetOpen by mutableStateOf(false)
    var addLanFromSignIn by mutableStateOf(false)
    var pendingLanPairingUri by mutableStateOf<String?>(null)
    var debugLanConnectInitialMode by mutableStateOf<String?>(null)
        private set

    private val lanConnectJobs = ConcurrentHashMap<String, Job>()
    private val cloudLanListUnsupported = ConcurrentHashMap.newKeySet<String>()

    /** Single primary direct LAN computer in signed-out LAN-only mode (`docs/v3/lan-mode-spec.md`). */
    val primaryLanHost: LanPeerRecord?
        get() = if (host.isSignedInCloud) null else lanDirectPeers.firstOrNull()

    fun isLanDirectDevice(deviceId: String): Boolean =
        lanDirectPeers.any { it.peerDeviceId == deviceId }

    fun isLanRelayedDevice(deviceId: String): Boolean =
        lanRelayedPeers.any { it.peerDeviceId == deviceId }

    fun isCloudRelayedLanDevice(deviceId: String): Boolean =
        lanRelayedPeers.any { it.peerDeviceId == deviceId && it.viaCloud }

    fun isLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || isLanRelayedDevice(deviceId)

    /** True for direct LAN or local 1-hop LAN relayed devices (never routed through cloud servers). */
    fun isLocalLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || (isLanRelayedDevice(deviceId) && !isCloudRelayedLanDevice(deviceId))

    /**
     * True only for Cloud E2EE devices requiring zero-plaintext redaction.
     * LAN-direct local notifications & local live updates show real titles/details and session deep links.
     */
    fun requiresCloudE2eeRedaction(deviceId: String): Boolean =
        NotificationPolicy.requiresCloudE2eeRedaction(
            isLanDirect = isLanDirectDevice(deviceId),
            isLocalLanRelay = isLanRelayedDevice(deviceId) && !isCloudRelayedLanDevice(deviceId),
            requiresTunnelE2ee = host.tunnelPool.requiresE2ee(deviceId),
        )

    fun lanDeviceMeta(deviceId: String): LanDeviceMeta? {
        lanDirectPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { rec ->
            return LanDeviceMeta.Direct(
                record = rec,
                runtime = lanRuntimeById[deviceId] ?: LanPeerRuntimeState(),
            )
        }
        lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { entry ->
            return LanDeviceMeta.Relayed(entry)
        }
        return null
    }

    fun updateReconciledSnapshot(
        relayedPeers: List<LanRelayedPeerEntry>,
        routeSnapshot: Map<String, LanDeviceRoute>,
    ) {
        lanRelayedPeers = relayedPeers
        lanRouteSnapshot = routeSnapshot
    }

    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) {
        // Mobile LAN mode is strictly signed-out single-host mode; cloud sign-in uses cloud devices exclusively.
        if (host.isSignedInCloud) return
        host.onClearMenuAndDrawerForAddLan()
        pendingLanPairingUri = initialUri?.trim()?.takeIf { it.isNotEmpty() }
        addLanFromSignIn = fromSignIn
        addLanDeviceSheetOpen = true
    }

    fun closeAddLanDeviceSheet() {
        addLanDeviceSheetOpen = false
        addLanFromSignIn = false
        pendingLanPairingUri = null
        debugLanConnectInitialMode = null
    }

    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) {
        if (host.isSignedInCloud) return
        val alreadyEmpty = lanPeerStore.all().isEmpty()
        if (!lanOnlyMode) {
            lanOnlyMode = true
            prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, true).apply()
            host.onActivateLanOnlyWorkspaceScope()
        }
        if (openAddIfEmpty && alreadyEmpty) {
            openAddLanDeviceSheet(fromSignIn = true)
        }
    }

    /** Disconnects the active single primary LAN host, clears its local connection/tunnel state, and returns to SignInScreen. */
    fun disconnectLanAndReturnToSignIn() {
        if (host.isSignedInCloud) return
        val previousHostIds = lanDirectPeers.map { it.peerDeviceId }
        val previousRelayedIds = lanRelayedPeers.map { it.peerDeviceId }
        lanOnlyMode = false
        host.completeOnboarding()
        prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, false).apply()
        host.onClearSheetsAndDrawerForLanExit()
        addLanDeviceSheetOpen = false
        addLanFromSignIn = false
        pendingLanPairingUri = null
        host.onCancelAllDeviceWatchers()
        cancelAllLanConnectJobs()
        host.onStopConversationWatch(true)
        lanPeerStore.clear()
        lanDirectPeers = emptyList()
        lanRelayedByHost = emptyMap()
        lanRelayedPeers = emptyList()
        lanRuntimeById = emptyMap()
        lanRouteSnapshot = emptyMap()
        for (id in previousHostIds + previousRelayedIds) {
            host.onCleanupRemovedDevice(id)
        }
        host.onResetMergeState()
        host.onCloseAllTunnels()
        host.onRecomputeUnifiedDevices(false)
        host.onResetDestinationToNewSession(null)
    }

    /**
     * Persists a newly paired direct LAN computer (single primary host invariant) and verifies its
     * encrypted tunnel. When [activateImmediately] is `false` (default), keeps SignInScreen +
     * `AddLanDeviceSheet` mounted so the user sees the「已连接」result page and explicitly taps
     *「进入工作台」(1:1 iOS `AppModel+LAN.swift`).
     *
     * @return `null` on success, or an error message if opening the encrypted tunnel failed.
     */
    suspend fun completeLanPeerPaired(
        record: LanPeerRecord,
        endpoint: LanEndpoint,
        hello: LanHelloPayload,
        activateImmediately: Boolean = false,
    ): String? {
        if (host.isSignedInCloud) return "当前已登录云端账号"
        // Single primary host invariant: clear any previous direct LAN peer before storing the new host.
        val previousHosts = lanPeerStore.all().filter { it.peerDeviceId != record.peerDeviceId }
        if (previousHosts.isNotEmpty()) {
            host.onCancelAllDeviceWatchers()
            cancelAllLanConnectJobs()
            host.onStopConversationWatch(true)
            for (old in previousHosts) {
                lanRelayedByHost[old.peerDeviceId].orEmpty().forEach { host.onCleanupRemovedDevice(it.peerDeviceId) }
                host.onCleanupRemovedDevice(old.peerDeviceId)
            }
            lanPeerStore.clear()
            lanRelayedByHost = emptyMap()
            lanRuntimeById = emptyMap()
        }
        val saved = lanPeerStore.upsert(record)
        lanDirectPeers = listOf(saved)
        lanRuntimeById = mapOf(
            saved.peerDeviceId to LanPeerRuntimeState(
                status = LanPeerConnectionStatus.ONLINE,
                activeEndpoint = endpoint,
                latencyMs = null,
                lastError = null,
            ),
        )
        // Populate `lanRouteSnapshot` immediately so `tunnelPool.tunnel(saved.peerDeviceId)` can resolve the route.
        host.onRecomputeUnifiedDevices(activateImmediately)

        if (activateImmediately) {
            if (!lanOnlyMode) {
                lanOnlyMode = true
                prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, true).apply()
                host.onActivateLanOnlyWorkspaceScope()
            }
            closeAddLanDeviceSheet()
            host.showToast("已连接「${saved.name}」", "success")
            connectLanDirectPeer(saved.peerDeviceId, forceRefresh = true)
            host.onOpenDevice(saved.peerDeviceId)
            return null
        }

        // Verify the encrypted Noise_IK tunnel while keeping the sheet mounted on the result page.
        return try {
            host.tunnelPool.tunnel(saved.peerDeviceId, forceRefresh = true)
            lanRuntimeById = mapOf(
                saved.peerDeviceId to (lanRuntimeById[saved.peerDeviceId] ?: LanPeerRuntimeState()).copy(
                    status = LanPeerConnectionStatus.ONLINE,
                    activeEndpoint = endpoint,
                    lastError = null,
                ),
            )
            host.onRecomputeUnifiedDevices(false)
            null
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            val msg = err.message?.takeIf { it.isNotBlank() } ?: "无法建立端到端加密连接"
            lanRuntimeById = mapOf(
                saved.peerDeviceId to (lanRuntimeById[saved.peerDeviceId] ?: LanPeerRuntimeState()).copy(
                    status = LanPeerConnectionStatus.OFFLINE,
                    lastError = msg,
                ),
            )
            host.onRecomputeUnifiedDevices(false)
            msg
        }
    }

    /**
     * Enters the LAN-only workspace after the user explicitly taps「进入工作台」on the pairing success page
     * (1:1 iOS `enterLanWorkbench()`).
     */
    fun enterPairedLanWorkspace(deviceId: String? = null) {
        if (host.isSignedInCloud) return
        val targetId = deviceId ?: primaryLanHost?.peerDeviceId
        val alreadyLanOnly = lanOnlyMode && host.activeAccountScopeKey == LAN_ONLY_CACHE_SCOPE
        if (!lanOnlyMode) {
            lanOnlyMode = true
            prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, true).apply()
        }
        closeAddLanDeviceSheet()
        if (!alreadyLanOnly) {
            host.onActivateLanOnlyWorkspaceScope()
        } else {
            host.onRecomputeUnifiedDevices(true)
            if (targetId != null) {
                connectLanDirectPeer(targetId, forceRefresh = false)
            }
        }
        host.onResetDestinationToNewSession(targetId)
    }

    fun reconnectLanPeer(deviceId: String) {
        val relayed = lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }
        if (relayed != null) {
            if (relayed.viaCloud) {
                cloudLanListUnsupported.remove(relayed.relayHostDeviceId)
                scope.launch { refreshCloudRelayedPeers(relayed.relayHostDeviceId) }
            } else {
                connectLanDirectPeer(relayed.relayHostDeviceId, forceRefresh = true)
            }
            return
        }
        if (isLanDirectDevice(deviceId)) {
            connectLanDirectPeer(deviceId, forceRefresh = true)
        }
    }

    fun removeLanPeer(deviceId: String) {
        val removed = lanPeerStore.get(deviceId) ?: return
        if (!host.isSignedInCloud && lanOnlyMode) {
            disconnectLanAndReturnToSignIn()
            host.showToast("已断开「${removed.name}」的连接")
            return
        }
        lanPeerStore.remove(deviceId)
        lanConnectJobs.remove(deviceId)?.cancel()
        val relayedIds = lanRelayedByHost[deviceId].orEmpty().map { it.peerDeviceId }
        lanRelayedByHost = lanRelayedByHost - deviceId
        lanRuntimeById = lanRuntimeById - deviceId
        lanDirectPeers = lanPeerStore.all().take(1)
        host.onCleanupRemovedDevice(deviceId)
        for (rid in relayedIds) {
            if (!isLanDevice(rid) && host.cloudDevices.none { it.id == rid }) {
                host.onCleanupRemovedDevice(rid)
            }
        }
        host.onRecomputeUnifiedDevices(true)
        host.showToast("已移除内网设备「${removed.name}」")
    }

    fun cancelAllLanConnectJobs() {
        val jobs = lanConnectJobs.values.toList()
        lanConnectJobs.clear()
        jobs.forEach { it.cancel() }
    }

    fun connectAllLanDirectPeers(forceRefresh: Boolean = false) {
        if (host.isDebugDemoActive || !host.canEnterWorkspace || host.isSignedInCloud) return
        val hostPeer = primaryLanHost ?: return
        connectLanDirectPeer(hostPeer.peerDeviceId, forceRefresh = forceRefresh)
    }

    fun connectLanDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) {
        if (host.isDebugDemoActive || !host.canEnterWorkspace || host.isSignedInCloud) return
        if (!isLanDirectDevice(peerDeviceId)) return
        val peer = lanDirectPeers.firstOrNull { it.peerDeviceId == peerDeviceId } ?: return
        if (UnifiedDeviceReconciler.isShadowedByCloudDevice(peer, host.cloudDevices)) return

        lanConnectJobs.remove(peerDeviceId)?.cancel()
        val prevRuntime = lanRuntimeById[peerDeviceId]
        lanRuntimeById = lanRuntimeById + (
            peerDeviceId to (prevRuntime ?: LanPeerRuntimeState()).copy(
                status = LanPeerConnectionStatus.CONNECTING,
                lastError = null,
            )
        )
        host.onRecomputeUnifiedDevices(false)

        lanConnectJobs[peerDeviceId] = scope.launch {
            try {
                host.tunnelPool.tunnel(peerDeviceId, forceRefresh = forceRefresh)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                // `onDirectLanFailed` already updated runtime; ensure we still settle if failure occurred before hook.
                val cur = lanRuntimeById[peerDeviceId]
                if (cur == null || cur.status == LanPeerConnectionStatus.CONNECTING) {
                    val revoked = err is PairingException && err.code == PairingErrorCode.TUNNEL_REVOKED
                    handleDirectLanFailed(peerDeviceId, err, revoked)
                }
            }
        }
    }

    fun handleDirectLanConnected(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        latencyMs: Long,
        hello: LanHelloPayload,
        opened: LanOpenedTunnel,
    ) {
        if (!isLanDirectDevice(peerDeviceId)) return
        lanPeerStore.updateConnectionSuccess(
            peerDeviceId = peerDeviceId,
            winningEndpoint = winningEndpoint,
            remoteEndpoints = opened.response.endpoints.orEmpty().ifEmpty { hello.endpoints },
            hello = hello,
        )
        lanDirectPeers = lanPeerStore.all()
        val prev = lanRuntimeById[peerDeviceId]
        lanRuntimeById = lanRuntimeById + (
            peerDeviceId to LanPeerRuntimeState(
                status = LanPeerConnectionStatus.ONLINE,
                activeEndpoint = winningEndpoint,
                latencyMs = latencyMs,
                lastError = null,
                relayEnabled = prev?.relayEnabled ?: false,
            )
        )
        host.onClearEncryptedError(peerDeviceId)
        host.onRecomputeUnifiedDevices(true)
        host.onSyncDeviceWatchers(false)
        scope.launch { host.onRefreshDeviceProjects(peerDeviceId) }
        scope.launch { refreshLanJumpPeers(peerDeviceId) }
        host.onReconnectActiveConversation(peerDeviceId)
    }

    fun handleDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean) {
        if (host.isDebugDemoActive) return
        if (!isLanDirectDevice(peerDeviceId)) return
        val prev = lanRuntimeById[peerDeviceId]
        val nextStatus = if (revoked) LanPeerConnectionStatus.REVOKED else LanPeerConnectionStatus.OFFLINE
        val msg = err.message?.takeIf { it.isNotBlank() } ?: if (revoked) "这台电脑已移除本机的内网配对权限" else "无法连接到内网设备"
        lanRuntimeById = lanRuntimeById + (
            peerDeviceId to (prev ?: LanPeerRuntimeState()).copy(
                status = nextStatus,
                lastError = msg,
            )
        )
        // Mark all 1-hop relayed peers served by this jump host as offline immediately.
        lanRelayedByHost[peerDeviceId]?.let { existingRelayed ->
            if (existingRelayed.isNotEmpty()) {
                lanRelayedByHost = lanRelayedByHost + (
                    peerDeviceId to existingRelayed.map { it.copy(relayHostOnline = false) }
                )
            }
        }
        host.onRecomputeUnifiedDevices(true)
        host.onSyncDeviceWatchers(false)
        if (revoked) {
            val name = host.resolveDeviceName(peerDeviceId)
            host.showToast("「$name」已移除本机内网配对权限，请重新配对。", "warning")
        }
    }

    /**
     * Strictly 1-hop jump peer discovery (Spec §1.3 & §6.2):
     * ONLY called on directly paired LAN hosts (`isLanDirectDevice(hostDeviceId)`), NEVER on relayed peers.
     */
    suspend fun refreshLanJumpPeers(hostDeviceId: String) {
        if (host.isDebugDemoActive || !host.canEnterWorkspace) return
        if (!isLanDirectDevice(hostDeviceId)) return
        val hostRuntime = lanRuntimeById[hostDeviceId]
        if (hostRuntime?.status != LanPeerConnectionStatus.ONLINE) return
        try {
            val resp = host.tunnelPool.withDeviceClient(hostDeviceId) { it.lanListPeers() }
            val hostName = host.resolveDeviceName(hostDeviceId)
            val entries = resp.peers
                .filter { it.peerDeviceId.isNotBlank() && it.peerDeviceId != hostDeviceId }
                .map { raw ->
                    LanRelayedPeerEntry.fromGenerated(
                        raw = raw,
                        relayHostDeviceId = hostDeviceId,
                        relayHostName = hostName,
                        relayHostOnline = true,
                    )
                }
            lanRelayedByHost = if (entries.isEmpty()) {
                lanRelayedByHost - hostDeviceId
            } else {
                lanRelayedByHost + (hostDeviceId to entries)
            }
            host.onRecomputeUnifiedDevices(true)
            host.onSyncDeviceWatchers(false)
            for (relayed in lanRelayedPeers) {
                if (relayed.relayHostDeviceId == hostDeviceId && relayed.effectiveOnline) {
                    scope.launch { host.onRefreshDeviceProjects(relayed.peerDeviceId) }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                // Host Connector does not support or has disabled jump relay; cleanly clear stale entries.
                if (hostDeviceId in lanRelayedByHost) {
                    lanRelayedByHost = lanRelayedByHost - hostDeviceId
                    host.onRecomputeUnifiedDevices(true)
                }
                return
            }
            Log.d(TAG, "lan_list_peers($hostDeviceId) skipped: ${err.message}")
        }
    }

    /**
     * Strictly 1-hop cloud-account relayed peer discovery (`docs/v3/lan-mode-spec.md` §6.2 & §7.4):
     * - ONLY called when signed into a cloud account on owned, non-shared, online, accessible cloud hosts.
     * - Collaborator (shared) devices are NEVER queried.
     * - Older Connectors (`<= beta.8`) returning `unimplemented` / `method_not_found` / `PermissionDeniedException`
     *   silently degrade to `[]` without error banners.
     */
    suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null) {
        if (host.isDebugDemoActive || !host.isSignedInCloud || !host.canEnterWorkspace) return
        val candidates = if (hostDeviceId != null) {
            listOfNotNull(host.cloudDevices.firstOrNull { it.id == hostDeviceId })
        } else {
            host.cloudDevices
        }
        for (candidate in candidates) {
            if (DeviceSync.isSharedDevice(candidate)) continue
            if (candidate.id in cloudLanListUnsupported) continue
            if (candidate.presence != "online" || !host.isDeviceAccessible(candidate)) continue
            refreshCloudRelayedPeersForHost(candidate.id)
        }
    }

    private suspend fun refreshCloudRelayedPeersForHost(hostDeviceId: String) {
        if (host.isDebugDemoActive || !host.isSignedInCloud || !host.canEnterWorkspace) return
        val hostDev = host.cloudDevices.firstOrNull { it.id == hostDeviceId } ?: return
        if (DeviceSync.isSharedDevice(hostDev) || hostDev.presence != "online" || !host.isDeviceAccessible(hostDev)) return
        try {
            val resp = host.tunnelPool.withDeviceClient(hostDeviceId) { it.lanListPeers() }
            if (!host.isSignedInCloud || host.cloudDevices.none { it.id == hostDeviceId }) return
            val hostName = host.resolveDeviceName(hostDeviceId)
            val entries = resp.peers
                .filter { it.peerDeviceId.isNotBlank() && it.peerDeviceId != hostDeviceId }
                .map { raw ->
                    LanRelayedPeerEntry.fromGenerated(
                        raw = raw,
                        relayHostDeviceId = hostDeviceId,
                        relayHostName = hostName,
                        relayHostOnline = true,
                        viaCloud = true,
                    )
                }
            val prevPeerIds = cloudRelayedByHost[hostDeviceId].orEmpty().map { it.peerDeviceId }.toSet()
            cloudRelayedByHost = if (entries.isEmpty()) {
                cloudRelayedByHost - hostDeviceId
            } else {
                cloudRelayedByHost + (hostDeviceId to entries)
            }
            host.onRecomputeUnifiedDevices(true)
            val currentIds = host.devices.map { it.id }.toSet()
            for (oldPeerId in prevPeerIds) {
                if (oldPeerId !in currentIds) {
                    host.onCleanupRemovedDevice(oldPeerId)
                }
            }
            host.onSyncDeviceWatchers(false)
            for (relayed in lanRelayedPeers) {
                if (relayed.viaCloud && relayed.relayHostDeviceId == hostDeviceId && relayed.effectiveOnline) {
                    scope.launch { host.onRefreshDeviceProjects(relayed.peerDeviceId) }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                cloudLanListUnsupported.add(hostDeviceId)
                if (hostDeviceId in cloudRelayedByHost) {
                    val prevPeerIds = cloudRelayedByHost[hostDeviceId].orEmpty().map { it.peerDeviceId }
                    cloudRelayedByHost = cloudRelayedByHost - hostDeviceId
                    host.onRecomputeUnifiedDevices(true)
                    val currentIds = host.devices.map { it.id }.toSet()
                    for (oldPeerId in prevPeerIds) {
                        if (oldPeerId !in currentIds) host.onCleanupRemovedDevice(oldPeerId)
                    }
                }
                return
            }
            Log.d(TAG, "cloud lan_list_peers($hostDeviceId) skipped: ${err.message}")
        }
    }

    fun recoverLanPeersOnReconnect(prunedDeviceIds: Set<String>) {
        for (peer in lanDirectPeers) {
            val runtime = lanRuntimeById[peer.peerDeviceId]
            if (peer.peerDeviceId in prunedDeviceIds || runtime == null || runtime.status != LanPeerConnectionStatus.ONLINE) {
                connectLanDirectPeer(peer.peerDeviceId, forceRefresh = peer.peerDeviceId in prunedDeviceIds)
            } else {
                scope.launch { refreshLanJumpPeers(peer.peerDeviceId) }
            }
        }
    }

    // ── Cross-coordinator hooks used by DeviceRegistryCoordinator / AppState ──

    fun clearCloudLanListUnsupported(deviceId: String? = null) {
        if (deviceId == null) cloudLanListUnsupported.clear()
        else cloudLanListUnsupported.remove(deviceId)
    }

    fun pruneStaleCloudRelayedHosts(nextCloudIds: Set<String>): List<String> {
        val staleRelayedHosts = cloudRelayedByHost.keys.filter { it !in nextCloudIds }
        if (staleRelayedHosts.isEmpty()) return emptyList()
        val stalePeerIds = staleRelayedHosts.flatMap { cloudRelayedByHost[it].orEmpty().map { p -> p.peerDeviceId } }
        cloudRelayedByHost = cloudRelayedByHost.filterKeys { it in nextCloudIds }
        staleRelayedHosts.forEach { cloudLanListUnsupported.remove(it) }
        return stalePeerIds
    }

    fun removeCloudRelayedHost(deviceId: String): List<String> {
        val orphaned = cloudRelayedByHost[deviceId].orEmpty().map { it.peerDeviceId }
        cloudRelayedByHost = cloudRelayedByHost - deviceId
        cloudLanListUnsupported.remove(deviceId)
        return orphaned
    }

    /** Returns true if [deviceId] was handled as a LAN direct or relayed device. */
    fun patchLanDeviceInfoFromWatch(
        deviceId: String,
        info: DeviceWatchEventDeviceInfo,
        nextName: String?,
        nextColor: String?,
    ): Boolean {
        if (isLanDirectDevice(deviceId)) {
            val remoteEndpoints = info.lanEndpoints?.map(LanEndpoint::fromGenerated)
            val prevRecord = lanDirectPeers.firstOrNull { it.peerDeviceId == deviceId }
            val updated = lanPeerStore.updateAppearance(
                peerDeviceId = deviceId,
                name = nextName,
                hasColorPatch = true,
                color = nextColor,
                endpoints = remoteEndpoints,
            )
            if (updated != null && updated != prevRecord) {
                lanDirectPeers = lanPeerStore.all()
            }
            val prevRuntime = lanRuntimeById[deviceId]
            val relayFlag = info.lanRelayEnabled
            if (relayFlag != null && prevRuntime != null && prevRuntime.relayEnabled != relayFlag) {
                lanRuntimeById = lanRuntimeById + (deviceId to prevRuntime.copy(relayEnabled = relayFlag))
                scope.launch { refreshLanJumpPeers(deviceId) }
            }
            host.onRecomputeUnifiedDevices(true)
            return true
        }
        if (isLanRelayedDevice(deviceId)) {
            val patchedLanMap = lanRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(name = nextName ?: item.name, deviceColor = nextColor)
                }
            }
            val patchedCloudMap = cloudRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(name = nextName ?: item.name, deviceColor = nextColor)
                }
            }
            if (patchedLanMap != lanRelayedByHost || patchedCloudMap != cloudRelayedByHost) {
                lanRelayedByHost = patchedLanMap
                cloudRelayedByHost = patchedCloudMap
                host.onRecomputeUnifiedDevices(true)
            }
            return true
        }
        return false
    }

    /** Returns true if [deviceId] was handled as a LAN direct or relayed device. */
    fun patchLanAppearanceOptimistic(
        deviceId: String,
        trimmedName: String?,
        hasColor: Boolean,
        normalizedColor: String?,
    ): Boolean {
        if (isLanDirectDevice(deviceId)) {
            lanPeerStore.updateAppearance(
                peerDeviceId = deviceId,
                name = trimmedName,
                hasColorPatch = hasColor,
                color = normalizedColor,
            )
            lanDirectPeers = lanPeerStore.all()
            host.onRecomputeUnifiedDevices(false)
            return true
        }
        if (isLanRelayedDevice(deviceId)) {
            lanRelayedByHost = lanRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = trimmedName ?: item.name,
                        deviceColor = if (hasColor) normalizedColor else item.deviceColor,
                    )
                }
            }
            cloudRelayedByHost = cloudRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = trimmedName ?: item.name,
                        deviceColor = if (hasColor) normalizedColor else item.deviceColor,
                    )
                }
            }
            host.onRecomputeUnifiedDevices(false)
            return true
        }
        return false
    }

    fun resetForSignedOut() {
        cancelAllLanConnectJobs()
        lanDirectPeers = lanPeerStore.all()
        lanRelayedByHost = emptyMap()
        cloudRelayedByHost = emptyMap()
        lanRuntimeById = emptyMap()
        cloudLanListUnsupported.clear()
    }

    fun resetForSignedIn() {
        if (lanOnlyMode) {
            lanOnlyMode = false
            prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, false).apply()
        }
        cancelAllLanConnectJobs()
        cloudLanListUnsupported.clear()
        lanDirectPeers = emptyList()
        lanRelayedByHost = emptyMap()
        cloudRelayedByHost = emptyMap()
        lanRuntimeById = emptyMap()
    }

    fun prepareLanOnlyDirectPeers() {
        lanDirectPeers = lanPeerStore.all().take(1)
    }

    internal fun applyDebugLanState(
        lanOnlyMode: Boolean? = null,
        lanDirectPeers: List<LanPeerRecord>? = null,
        lanRuntimeById: Map<String, LanPeerRuntimeState>? = null,
        lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>? = null,
        cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>? = null,
        lanRelayedPeers: List<LanRelayedPeerEntry>? = null,
        addLanDeviceSheetOpen: Boolean? = null,
        addLanFromSignIn: Boolean? = null,
        pendingLanPairingUri: String? = null,
        clearPendingLanPairingUri: Boolean = false,
        debugLanConnectInitialMode: String? = null,
        clearDebugLanConnectInitialMode: Boolean = false,
    ) {
        if (lanOnlyMode != null) this.lanOnlyMode = lanOnlyMode
        if (lanDirectPeers != null) this.lanDirectPeers = lanDirectPeers
        if (lanRuntimeById != null) this.lanRuntimeById = lanRuntimeById
        if (lanRelayedByHost != null) this.lanRelayedByHost = lanRelayedByHost
        if (cloudRelayedByHost != null) this.cloudRelayedByHost = cloudRelayedByHost
        if (lanRelayedPeers != null) this.lanRelayedPeers = lanRelayedPeers
        if (addLanDeviceSheetOpen != null) this.addLanDeviceSheetOpen = addLanDeviceSheetOpen
        if (addLanFromSignIn != null) this.addLanFromSignIn = addLanFromSignIn
        if (clearPendingLanPairingUri) this.pendingLanPairingUri = null
        else if (pendingLanPairingUri != null) this.pendingLanPairingUri = pendingLanPairingUri
        if (clearDebugLanConnectInitialMode) this.debugLanConnectInitialMode = null
        else if (debugLanConnectInitialMode != null) this.debugLanConnectInitialMode = debugLanConnectInitialMode
    }

    companion object {
        private const val TAG = "AAv3Lan"
        const val PREF_LAN_ONLY_MODE = "lan_only_mode"
        const val LAN_ONLY_CACHE_SCOPE = "__lan__"
    }
}
