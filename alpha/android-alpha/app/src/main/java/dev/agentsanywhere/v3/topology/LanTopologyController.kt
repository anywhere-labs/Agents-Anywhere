package dev.agentsanywhere.v3.topology

import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanAntiDetour
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.sync.DeviceSync
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns LAN direct peer connections, strict 1-hop LAN & cloud jump-relay discovery,
 * anti-detour route resolution, and unified device list projection.
 *
 * Replaces the legacy `lanConnectJobs: ConcurrentHashMap<String, Job>` with per-peer
 * `cordis-lite` child scopes (`accountScope.fork("lan-peer:$peerDeviceId")`), so:
 * - Reconnecting or removing a peer atomically disposes its previous `lanPeerScope`,
 *   immediately rejecting any late callbacks or stale error writes.
 * - Signing out or exiting LAN-only mode cascades disposal automatically through `accountScope`.
 */
internal class LanTopologyController(
    private val host: LanTopologyHost,
) {
    @Volatile
    private var lanRouteSnapshot: Map<String, LanDeviceRoute> = emptyMap()

    private val peerScopes = ConcurrentHashMap<String, Scope>()
    private val cloudLanListUnsupported = ConcurrentHashMap.newKeySet<String>()

    fun resolveRoute(deviceId: String): LanDeviceRoute? = lanRouteSnapshot[deviceId]

    fun currentPeerScope(peerDeviceId: String): Scope? = peerScopes[peerDeviceId]

    fun disposeAllPeerScopes() {
        val snapshot = peerScopes.values.toList()
        peerScopes.clear()
        snapshot.forEach { it.disposeAsync() }
    }

    fun clearCloudLanListUnsupported(deviceId: String? = null) {
        if (deviceId == null) {
            cloudLanListUnsupported.clear()
        } else {
            cloudLanListUnsupported.remove(deviceId)
        }
    }

    fun isLanDirectDevice(deviceId: String): Boolean =
        host.lanDirectPeers.any { it.peerDeviceId == deviceId }

    fun isLanRelayedDevice(deviceId: String): Boolean =
        host.lanRelayedPeers.any { it.peerDeviceId == deviceId }

    fun isCloudRelayedLanDevice(deviceId: String): Boolean =
        host.lanRelayedPeers.any { it.peerDeviceId == deviceId && it.viaCloud }

    fun isLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || isLanRelayedDevice(deviceId)

    /** True for direct LAN or local 1-hop LAN relayed devices (never routed through cloud servers). */
    fun isLocalLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || (isLanRelayedDevice(deviceId) && !isCloudRelayedLanDevice(deviceId))

    fun lanDeviceMeta(deviceId: String): LanDeviceMeta? {
        host.lanDirectPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { rec ->
            return LanDeviceMeta.Direct(
                record = rec,
                runtime = host.lanRuntimeById[deviceId] ?: LanPeerRuntimeState(),
            )
        }
        host.lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { entry ->
            return LanDeviceMeta.Relayed(entry)
        }
        return null
    }

    /** Single primary direct LAN computer in signed-out LAN-only mode (`docs/v3/lan-mode-spec.md`). */
    val primaryLanHost: LanPeerRecord?
        get() = if (host.isSignedInCloud) null else host.lanDirectPeers.firstOrNull()

    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) {
        // Mobile LAN mode is strictly signed-out single-host mode; cloud sign-in uses cloud devices exclusively.
        if (host.isSignedInCloud) return
        host.activeMenu = null
        host.drawerOpen = false
        host.pendingLanPairingUri = initialUri?.trim()?.takeIf { it.isNotEmpty() }
        host.addLanFromSignIn = fromSignIn
        host.addLanDeviceSheetOpen = true
    }

    fun closeAddLanDeviceSheet() {
        host.addLanDeviceSheetOpen = false
        host.addLanFromSignIn = false
        host.pendingLanPairingUri = null
        host.debugLanConnectInitialMode = null
    }

    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) {
        if (host.isSignedInCloud) return
        val alreadyEmpty = host.allStoredLanPeers().isEmpty()
        if (!host.lanOnlyMode) {
            host.lanOnlyMode = true
            host.persistLanOnlyMode(true)
            host.activateLanOnlyWorkspaceScope()
        }
        if (openAddIfEmpty && alreadyEmpty) {
            openAddLanDeviceSheet(fromSignIn = true)
        }
    }

    /** Disconnects the active single primary LAN host, clears its local connection/tunnel state, and returns to SignInScreen. */
    fun disconnectLanAndReturnToSignIn() {
        if (host.isSignedInCloud) return
        val previousHostIds = host.lanDirectPeers.map { it.peerDeviceId }
        val previousRelayedIds = host.lanRelayedPeers.map { it.peerDeviceId }
        host.lanOnlyMode = false
        host.completeOnboarding()
        host.persistLanOnlyMode(false)
        host.settingsOpen = false
        host.deviceSettingsRequest = null
        host.panelSheet = null
        host.complexWebSheet = null
        host.drawerOpen = false
        host.addLanDeviceSheetOpen = false
        host.addLanFromSignIn = false
        host.pendingLanPairingUri = null
        // Disposes LAN conversationScope, device watchers, per-peer LAN scopes, bridge streams, and closes LAN tunnelPool.
        host.activeAccountScopeKey = null
        host.resetAccountScope("signed_out")
        host.clearStoredLanPeers()
        host.lanDirectPeers = emptyList()
        host.lanRelayedByHost = emptyMap()
        host.lanRelayedPeers = emptyList()
        host.lanRuntimeById = emptyMap()
        lanRouteSnapshot = emptyMap()
        for (id in previousHostIds + previousRelayedIds) {
            host.cleanupRemovedDevice(id)
        }
        host.mergeState = SessionMerge.createState()
        recomputeUnifiedDevices(notifyWebViews = false)
        host.destination = PrimaryDestination.NewSession()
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
        val boundAccount = host.accountScope()
        // Single primary host invariant: clear any previous direct LAN peer before storing the new host.
        val previousHosts = host.allStoredLanPeers().filter { it.peerDeviceId != record.peerDeviceId }
        if (previousHosts.isNotEmpty()) {
            host.cancelAllDeviceWatchers()
            disposeAllPeerScopes()
            host.stopConversationWatch(clearState = true)
            for (old in previousHosts) {
                host.lanRelayedByHost[old.peerDeviceId].orEmpty().forEach { host.cleanupRemovedDevice(it.peerDeviceId) }
                host.cleanupRemovedDevice(old.peerDeviceId)
            }
            host.clearStoredLanPeers()
            host.lanRelayedByHost = emptyMap()
            host.lanRuntimeById = emptyMap()
        }
        val saved = host.upsertStoredLanPeer(record)
        host.lanDirectPeers = listOf(saved)
        host.lanRuntimeById = mapOf(
            saved.peerDeviceId to LanPeerRuntimeState(
                status = LanPeerConnectionStatus.ONLINE,
                activeEndpoint = endpoint,
                latencyMs = null,
                lastError = null,
            ),
        )
        // Populate `lanRouteSnapshot` immediately so `tunnelPool.tunnel(saved.peerDeviceId)` can resolve the route.
        recomputeUnifiedDevices(notifyWebViews = activateImmediately)

        if (activateImmediately) {
            if (!host.lanOnlyMode) {
                host.lanOnlyMode = true
                host.persistLanOnlyMode(true)
                host.activateLanOnlyWorkspaceScope()
            }
            closeAddLanDeviceSheet()
            host.showToast("已连接「${saved.name}」", "success")
            connectLanDirectPeer(saved.peerDeviceId, forceRefresh = true)
            host.openDevice(saved.peerDeviceId)
            return null
        }

        // Verify the encrypted Noise_IK tunnel while keeping the sheet mounted on the result page.
        return try {
            host.openPeerTunnel(saved.peerDeviceId, forceRefresh = true)
            if (boundAccount.isDisposed) return null
            host.lanRuntimeById = mapOf(
                saved.peerDeviceId to (host.lanRuntimeById[saved.peerDeviceId] ?: LanPeerRuntimeState()).copy(
                    status = LanPeerConnectionStatus.ONLINE,
                    activeEndpoint = endpoint,
                    lastError = null,
                ),
            )
            recomputeUnifiedDevices(notifyWebViews = false)
            null
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            val msg = err.message?.takeIf { it.isNotBlank() } ?: "无法建立端到端加密连接"
            if (!boundAccount.isDisposed) {
                host.lanRuntimeById = mapOf(
                    saved.peerDeviceId to (host.lanRuntimeById[saved.peerDeviceId] ?: LanPeerRuntimeState()).copy(
                        status = LanPeerConnectionStatus.OFFLINE,
                        lastError = msg,
                    ),
                )
                recomputeUnifiedDevices(notifyWebViews = false)
            }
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
        val alreadyLanOnly = host.lanOnlyMode && host.activeAccountScopeKey == host.lanOnlyCacheScopeKey
        if (!host.lanOnlyMode) {
            host.lanOnlyMode = true
            host.persistLanOnlyMode(true)
        }
        closeAddLanDeviceSheet()
        if (!alreadyLanOnly) {
            host.activateLanOnlyWorkspaceScope()
        } else {
            recomputeUnifiedDevices(notifyWebViews = true)
            if (targetId != null) {
                connectLanDirectPeer(targetId, forceRefresh = false)
            }
        }
        host.destination = PrimaryDestination.NewSession(targetId)
    }

    fun reconnectLanPeer(deviceId: String) {
        val relayed = host.lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }
        if (relayed != null) {
            if (relayed.viaCloud) {
                cloudLanListUnsupported.remove(relayed.relayHostDeviceId)
                launchOn(host.accountScope()) { refreshCloudRelayedPeers(relayed.relayHostDeviceId) }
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
        val removed = host.getStoredLanPeer(deviceId) ?: return
        if (!host.isSignedInCloud && host.lanOnlyMode) {
            disconnectLanAndReturnToSignIn()
            host.showToast("已断开「${removed.name}」的连接")
            return
        }
        host.removeStoredLanPeer(deviceId)
        peerScopes.remove(deviceId)?.disposeAsync()
        val relayedIds = host.lanRelayedByHost[deviceId].orEmpty().map { it.peerDeviceId }
        host.lanRelayedByHost = host.lanRelayedByHost - deviceId
        host.lanRuntimeById = host.lanRuntimeById - deviceId
        host.lanDirectPeers = host.allStoredLanPeers().take(1)
        host.cleanupRemovedDevice(deviceId)
        for (rid in relayedIds) {
            if (!isLanDevice(rid) && host.cloudDevices.none { it.id == rid }) {
                host.cleanupRemovedDevice(rid)
            }
        }
        recomputeUnifiedDevices(notifyWebViews = true)
        host.showToast("已移除内网设备「${removed.name}」")
    }

    fun connectAllLanDirectPeers(forceRefresh: Boolean = false) {
        if (host.debugDemoActive || !host.canEnterWorkspace || host.isSignedInCloud) return
        val hostPeer = primaryLanHost ?: return
        connectLanDirectPeer(hostPeer.peerDeviceId, forceRefresh = forceRefresh)
    }

    fun connectLanDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) {
        if (host.debugDemoActive || !host.canEnterWorkspace || host.isSignedInCloud) return
        if (!isLanDirectDevice(peerDeviceId)) return
        val peer = host.lanDirectPeers.firstOrNull { it.peerDeviceId == peerDeviceId } ?: return
        if (isShadowedByCloudDevice(peer)) return

        peerScopes.remove(peerDeviceId)?.disposeAsync()
        val parentAccount = host.accountScope()
        if (parentAccount.isDisposed) return
        val peerScope = try {
            parentAccount.fork("lan-peer:$peerDeviceId")
        } catch (_: ScopeDisposedException) {
            return
        }
        peerScopes[peerDeviceId] = peerScope
        peerScope.effect { peerScopes.remove(peerDeviceId, peerScope) }

        val prevRuntime = host.lanRuntimeById[peerDeviceId]
        host.lanRuntimeById = host.lanRuntimeById + (
            peerDeviceId to (prevRuntime ?: LanPeerRuntimeState()).copy(
                status = LanPeerConnectionStatus.CONNECTING,
                lastError = null,
            )
        )
        recomputeUnifiedDevices(notifyWebViews = false)

        launchOn(peerScope) {
            try {
                host.openPeerTunnel(peerDeviceId, forceRefresh = forceRefresh)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (peerScope.isDisposed) return@launchOn
                // `onDirectLanFailed` already updated runtime; ensure we still settle if failure occurred before hook.
                val cur = host.lanRuntimeById[peerDeviceId]
                if (cur == null || cur.status == LanPeerConnectionStatus.CONNECTING) {
                    val revoked = err is PairingException && err.code == PairingErrorCode.TUNNEL_REVOKED
                    handleDirectLanFailed(peerDeviceId, err, revoked, expectedScope = peerScope)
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
        expectedScope: Scope? = null,
    ) {
        if (isStalePeerCallback(peerDeviceId, expectedScope)) return
        if (!isLanDirectDevice(peerDeviceId)) return
        host.updateStoredLanConnectionSuccess(
            peerDeviceId = peerDeviceId,
            winningEndpoint = winningEndpoint,
            remoteEndpoints = opened.response.endpoints.orEmpty().ifEmpty { hello.endpoints },
            hello = hello,
        )
        host.lanDirectPeers = host.allStoredLanPeers()
        val prev = host.lanRuntimeById[peerDeviceId]
        host.lanRuntimeById = host.lanRuntimeById + (
            peerDeviceId to LanPeerRuntimeState(
                status = LanPeerConnectionStatus.ONLINE,
                activeEndpoint = winningEndpoint,
                latencyMs = latencyMs,
                lastError = null,
                relayEnabled = prev?.relayEnabled ?: false,
            )
        )
        host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice - peerDeviceId
        recomputeUnifiedDevices(notifyWebViews = true)
        host.syncDeviceWatchers(forceRebuild = false)
        val targetScope = host.accountScope()
        launchOn(targetScope) { host.refreshDeviceProjects(peerDeviceId) }
        launchOn(targetScope) { refreshLanJumpPeers(peerDeviceId) }
        val conv = host.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == peerDeviceId) {
            host.reconnectActiveConversation(force = false)
        }
    }

    fun handleDirectLanFailed(
        peerDeviceId: String,
        err: Throwable,
        revoked: Boolean,
        expectedScope: Scope? = null,
    ) {
        if (host.debugDemoActive) return
        if (isStalePeerCallback(peerDeviceId, expectedScope)) return
        if (!isLanDirectDevice(peerDeviceId)) return
        val prev = host.lanRuntimeById[peerDeviceId]
        val nextStatus = if (revoked) LanPeerConnectionStatus.REVOKED else LanPeerConnectionStatus.OFFLINE
        val msg = err.message?.takeIf { it.isNotBlank() } ?: if (revoked) "这台电脑已移除本机的内网配对权限" else "无法连接到内网设备"
        host.lanRuntimeById = host.lanRuntimeById + (
            peerDeviceId to (prev ?: LanPeerRuntimeState()).copy(
                status = nextStatus,
                lastError = msg,
            )
        )
        // Mark all 1-hop relayed peers served by this jump host as offline immediately.
        host.lanRelayedByHost[peerDeviceId]?.let { existingRelayed ->
            if (existingRelayed.isNotEmpty()) {
                host.lanRelayedByHost = host.lanRelayedByHost + (
                    peerDeviceId to existingRelayed.map { it.copy(relayHostOnline = false) }
                )
            }
        }
        recomputeUnifiedDevices(notifyWebViews = true)
        host.syncDeviceWatchers(forceRebuild = false)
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
        if (host.debugDemoActive || !host.canEnterWorkspace) return
        if (!isLanDirectDevice(hostDeviceId)) return
        val hostRuntime = host.lanRuntimeById[hostDeviceId]
        if (hostRuntime?.status != LanPeerConnectionStatus.ONLINE) return
        val boundScope = host.accountScope()
        if (boundScope.isDisposed) return
        try {
            val resp = host.fetchLanJumpPeers(hostDeviceId)
            if (boundScope.isDisposed || !isLanDirectDevice(hostDeviceId)) return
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
            host.lanRelayedByHost = if (entries.isEmpty()) {
                host.lanRelayedByHost - hostDeviceId
            } else {
                host.lanRelayedByHost + (hostDeviceId to entries)
            }
            recomputeUnifiedDevices(notifyWebViews = true)
            host.syncDeviceWatchers(forceRebuild = false)
            for (relayed in host.lanRelayedPeers) {
                if (relayed.relayHostDeviceId == hostDeviceId && relayed.effectiveOnline) {
                    launchOn(boundScope) { host.refreshDeviceProjects(relayed.peerDeviceId) }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (boundScope.isDisposed) return
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                // Host Connector does not support or has disabled jump relay; cleanly clear stale entries.
                if (hostDeviceId in host.lanRelayedByHost) {
                    host.lanRelayedByHost = host.lanRelayedByHost - hostDeviceId
                    recomputeUnifiedDevices(notifyWebViews = true)
                }
                return
            }
            host.logDebug("lan_list_peers($hostDeviceId) skipped: ${err.message}")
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
        if (host.debugDemoActive || !host.isSignedInCloud || !host.canEnterWorkspace) return
        val candidates = if (hostDeviceId != null) {
            listOfNotNull(host.cloudDevices.firstOrNull { it.id == hostDeviceId })
        } else {
            host.cloudDevices
        }
        for (cloudHost in candidates) {
            if (DeviceSync.isSharedDevice(cloudHost)) continue
            if (cloudHost.id in cloudLanListUnsupported) continue
            if (cloudHost.presence != "online" || !host.isDeviceAccessible(cloudHost)) continue
            refreshCloudRelayedPeersForHost(cloudHost.id)
        }
    }

    private suspend fun refreshCloudRelayedPeersForHost(hostDeviceId: String) {
        if (host.debugDemoActive || !host.isSignedInCloud || !host.canEnterWorkspace) return
        val cloudHost = host.cloudDevices.firstOrNull { it.id == hostDeviceId } ?: return
        if (DeviceSync.isSharedDevice(cloudHost) || cloudHost.presence != "online" || !host.isDeviceAccessible(cloudHost)) return
        val boundScope = host.accountScope()
        if (boundScope.isDisposed) return
        try {
            val resp = host.fetchLanJumpPeers(hostDeviceId)
            if (boundScope.isDisposed || !host.isSignedInCloud || host.cloudDevices.none { it.id == hostDeviceId }) return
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
            val prevPeerIds = host.cloudRelayedByHost[hostDeviceId].orEmpty().map { it.peerDeviceId }.toSet()
            host.cloudRelayedByHost = if (entries.isEmpty()) {
                host.cloudRelayedByHost - hostDeviceId
            } else {
                host.cloudRelayedByHost + (hostDeviceId to entries)
            }
            recomputeUnifiedDevices(notifyWebViews = true)
            val currentIds = host.devices.map { it.id }.toSet()
            for (oldPeerId in prevPeerIds) {
                if (oldPeerId !in currentIds) {
                    host.cleanupRemovedDevice(oldPeerId)
                }
            }
            host.syncDeviceWatchers(forceRebuild = false)
            for (relayed in host.lanRelayedPeers) {
                if (relayed.viaCloud && relayed.relayHostDeviceId == hostDeviceId && relayed.effectiveOnline) {
                    launchOn(boundScope) { host.refreshDeviceProjects(relayed.peerDeviceId) }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (boundScope.isDisposed) return
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                cloudLanListUnsupported.add(hostDeviceId)
                if (hostDeviceId in host.cloudRelayedByHost) {
                    val prevPeerIds = host.cloudRelayedByHost[hostDeviceId].orEmpty().map { it.peerDeviceId }
                    host.cloudRelayedByHost = host.cloudRelayedByHost - hostDeviceId
                    recomputeUnifiedDevices(notifyWebViews = true)
                    val currentIds = host.devices.map { it.id }.toSet()
                    for (oldPeerId in prevPeerIds) {
                        if (oldPeerId !in currentIds) host.cleanupRemovedDevice(oldPeerId)
                    }
                }
                return
            }
            host.logDebug("cloud lan_list_peers($hostDeviceId) skipped: ${err.message}")
        }
    }

    fun isShadowedByCloudDevice(peer: LanPeerRecord): Boolean {
        val cloudIds = host.cloudDevices.map { it.id }.toSet()
        if (peer.peerDeviceId in cloudIds) return true
        val cid = peer.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }
        return cid != null && cid in cloudIds
    }

    fun recomputeUnifiedDevices(notifyWebViews: Boolean) {
        // Signed-in cloud mode: owned cloud devices + 1-hop cloud-account relayed peers (`viaCloud = true`).
        // Signed-out LAN-only mode: single primary direct LAN host + its 1-hop relayed peers (`viaCloud = false`).
        val visibleDirect = if (host.isSignedInCloud) emptyList() else host.lanDirectPeers.take(1).filterNot(::isShadowedByCloudDevice)
        val filteredRelayed = if (host.isSignedInCloud) {
            val cloudById = host.cloudDevices.associateBy { it.id }
            val rawCloudRelayed = host.cloudRelayedByHost.flatMap { (hostId, list) ->
                val cloudHost = cloudById[hostId] ?: return@flatMap emptyList()
                if (DeviceSync.isSharedDevice(cloudHost)) return@flatMap emptyList()
                val info = host.deviceInfoById[hostId]
                val hostName = DeviceSync.resolveDeviceDisplayName(
                    settingsName = info?.settings?.deviceName,
                    deviceName = cloudHost.name,
                    statusName = info?.status?.deviceName,
                    hostname = info?.status?.hostname,
                    deviceId = hostId,
                )
                val hostOnline = cloudHost.presence == "online" && host.isDeviceAccessible(cloudHost)
                list.map { item ->
                    item.copy(
                        relayHostName = hostName,
                        relayHostOnline = hostOnline,
                        viaCloud = true,
                    )
                }
            }
            LanAntiDetour.filterRelayedPeers(
                relayedPeers = rawCloudRelayed,
                cloudDevices = host.cloudDevices,
                directLanPeers = emptyList(),
            )
        } else {
            val activeHostId = visibleDirect.firstOrNull()?.peerDeviceId
            val rawRelayed = if (activeHostId != null) host.lanRelayedByHost[activeHostId].orEmpty() else emptyList()
            LanAntiDetour.filterRelayedPeers(
                relayedPeers = rawRelayed,
                cloudDevices = host.cloudDevices,
                directLanPeers = visibleDirect,
            )
        }
        host.lanRelayedPeers = filteredRelayed

        val nextRoutes = LinkedHashMap<String, LanDeviceRoute>(visibleDirect.size + filteredRelayed.size)
        for (peer in visibleDirect) {
            nextRoutes[peer.peerDeviceId] = LanDeviceRoute.Direct(peer)
        }
        for (relayed in filteredRelayed) {
            if (relayed.peerDeviceId !in nextRoutes) {
                nextRoutes[relayed.peerDeviceId] = LanDeviceRoute.Relayed(relayed)
            }
        }
        lanRouteSnapshot = nextRoutes

        val directRecords = visibleDirect.map { peer ->
            val runtime = host.lanRuntimeById[peer.peerDeviceId]
            val presence = if (runtime?.status == LanPeerConnectionStatus.ONLINE) "online" else "offline"
            ListDevicesResponseDeviceRecord(
                id = peer.peerDeviceId,
                name = peer.name,
                color = peer.deviceColor,
                platform = peer.platform.orEmpty(),
                connectorVersion = "",
                modeHint = "encrypted",
                e2ePublicKeyHint = peer.e2ePublicKey,
                presence = presence,
                createdAt = peer.addedAt.ifBlank { "1970-01-01T00:00:00Z" },
                lastSeenAt = peer.lastConnectedAt ?: peer.addedAt.ifBlank { "1970-01-01T00:00:00Z" },
            )
        }
        val relayedRecords = filteredRelayed.map { entry ->
            ListDevicesResponseDeviceRecord(
                id = entry.peerDeviceId,
                name = entry.name,
                color = entry.deviceColor,
                platform = entry.platform.orEmpty(),
                connectorVersion = "",
                modeHint = "encrypted",
                e2ePublicKeyHint = entry.e2ePublicKey,
                presence = if (entry.effectiveOnline) "online" else "offline",
                createdAt = "1970-01-01T00:00:00Z",
                lastSeenAt = "1970-01-01T00:00:00Z",
            )
        }

        val nextUnified = host.cloudDevices + directRecords + relayedRecords
        val changed = nextUnified != host.devices
        host.devices = nextUnified
        host.updateTunnelDeviceHints(nextUnified)
        host.reconcileDeviceTopologyDomain()
        if (host.lanOnlyMode && !host.isSignedInCloud) {
            host.devicesLoaded = true
        }
        if (notifyWebViews && changed) {
            host.pushDevicesToActiveWebViews()
            host.publishPushRuntimeSnapshot()
            host.refreshLiveUpdatesForDeviceChange()
        } else if (changed) {
            host.publishPushRuntimeSnapshot()
        }
    }

    private fun isStalePeerCallback(peerDeviceId: String, expectedScope: Scope?): Boolean {
        if (expectedScope != null && expectedScope.isDisposed) return true
        val activePeer = peerScopes[peerDeviceId]
        if (activePeer != null && expectedScope != null && activePeer !== expectedScope && expectedScope !== host.accountScope()) {
            return true
        }
        return host.accountScope().isDisposed
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit) {
        if (scope.isDisposed) return
        try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            // Scope disposed concurrently; ignore safely.
        }
    }
}
