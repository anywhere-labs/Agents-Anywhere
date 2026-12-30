/*
 * Pure Core `LanTopologyEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
 *
 * 1:1 symmetric with iOS `AAClientCore/Topology/LanTopologyEngine.swift`.
 * Models, stateless unified projector, and zero-TOCTOU watcher hub live in `LanTopologyModels.kt`.
 */
package dev.agentsanywhere.v3.core.topology

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.auth.AccountLifecycleStatus
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.LanListPeersResponse
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.mesh.LanDeviceRouteResolver
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.scope.ScopedKeyedRegistry
import dev.agentsanywhere.v3.core.scope.ScopedSnapshotHub
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.DeviceTrustDomain
import dev.agentsanywhere.v3.core.sync.DeviceSync
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope

/** Pure Core LAN & 1-hop relay topology engine owned by `AppKernel`. */
public class LanTopologyEngine(
    private val appScope: Scope,
    private val accountSession: AccountSessionService,
    private val lanStore: LanPeerStore,
    private val deviceTrust: DeviceTrustDomain,
    private val deviceTopology: DeviceTopologyService,
    private val clock: ClockService,
    private val tunnelsProvider: () -> DeviceTunnelPool? = { null },
    private val openPeerTunnel: (suspend (peerDeviceId: String, forceRefresh: Boolean) -> Unit)? = null,
    private val fetchLanJumpPeers: (suspend (hostDeviceId: String) -> LanListPeersResponse)? = null,
    displayNameResolver: ((String) -> String?)? = null,
    isSuspendedProvider: (() -> Boolean)? = null,
    onError: ((Throwable, String) -> Unit)? = null,
    private val onDebugLog: ((String) -> Unit)? = null,
) {
    private val lock = Any()
    private val snapshotHub = ScopedSnapshotHub<LanTopologySnapshot>(
        onError = onError,
        revisionOf = { it.revision },
    )
    private val directEventHub = ScopedSnapshotHub<LanDirectConnectEvent>(onError = onError)
    private val peerScopes = ScopedKeyedRegistry<String>()
    private val cloudLanListUnsupported = LinkedHashSet<String>()

    private var cloudDevicesState: List<ListDevicesResponseDeviceRecord> = emptyList()
    private var lanDirectPeersState: List<LanPeerRecord> = lanStore.all()
    private var lanRuntimeByIdState: Map<String, LanPeerRuntimeState> = emptyMap()
    private var lanRelayedByHostState: Map<String, List<LanRelayedPeerEntry>> = emptyMap()
    private var cloudRelayedByHostState: Map<String, List<LanRelayedPeerEntry>> = emptyMap()
    private var previewModeOverride: AccountLifecycleStatus? = null
    private var revisionState: Long = 0L

    @Volatile
    private var currentSnapshot: LanTopologySnapshot = LanTopologySnapshot(lanDirectPeers = lanDirectPeersState)

    @Volatile
    private var customDisplayNameResolver: ((String) -> String?)? = displayNameResolver

    @Volatile
    private var customSuspendedProvider: (() -> Boolean)? = isSuspendedProvider

    private var lastAccountEpoch: Long = accountSession.snapshot.accountEpoch

    init {
        recomputeLockedAndPublish(syncTunnelsAndDomain = false)

        val accountSub = accountSession.onAccountScopeChanged { transition ->
            val rotated = synchronized(lock) {
                if (transition.snapshot.accountEpoch > lastAccountEpoch) {
                    lastAccountEpoch = transition.snapshot.accountEpoch
                    true
                } else {
                    false
                }
            }
            if (rotated) resetForScopeRotation() else recomputeUnifiedDevices()
        }
        appScope.onAbort {
            accountSub()
            peerScopes.disposeAll()
            synchronized(lock) { cloudLanListUnsupported.clear() }
            snapshotHub.close()
            directEventHub.close()
        }
    }

    public val snapshot: LanTopologySnapshot get() = currentSnapshot
    public val activeWatcherCount: Int get() = snapshotHub.activeCount + directEventHub.activeCount

    public fun setDisplayNameResolver(resolver: ((String) -> String?)?) {
        customDisplayNameResolver = resolver
    }

    public fun setSuspendedProvider(provider: (() -> Boolean)?) {
        customSuspendedProvider = provider
    }

    public fun watch(
        scope: Scope,
        emitCurrent: Boolean = false,
        onChange: (LanTopologySnapshot) -> Unit,
    ): Disposable = snapshotHub.watch(scope, if (emitCurrent) currentSnapshot else null, onChange)

    public fun watchDirectEvents(
        scope: Scope,
        onEvent: (LanDirectConnectEvent) -> Unit,
    ): Disposable = directEventHub.watch(scope, null, onEvent)

    public fun resolveRoute(deviceId: String): LanDeviceRoute? = currentSnapshot.routeByDeviceId[deviceId]
    public fun currentPeerScope(peerDeviceId: String): Scope? = peerScopes.scope(peerDeviceId)
    public fun disposeAllPeerScopes() = peerScopes.disposeAll()

    public fun clearCloudLanListUnsupported(deviceId: String? = null) {
        synchronized(lock) {
            if (deviceId == null) cloudLanListUnsupported.clear() else cloudLanListUnsupported.remove(deviceId)
        }
    }

    /** Creates a scope-bound [LanDeviceRouteResolver] for a `DeviceTunnelPool`. */
    public fun createRouteResolver(boundAccountScope: Scope): LanDeviceRouteResolver =
        ScopedLanDeviceRouteResolver(
            boundAccountScope = boundAccountScope,
            resolveRoute = ::resolveRoute,
            currentPeerScope = ::currentPeerScope,
            onConnected = ::handleDirectLanConnected,
            onFailed = ::handleDirectLanFailed,
        )

    /** Resets per-peer scopes & transient relay state on account/mode rotation. */
    public fun resetForScopeRotation(): LanTopologySnapshot {
        peerScopes.disposeAll()
        synchronized(lock) {
            cloudLanListUnsupported.clear()
            previewModeOverride = null
            when (accountSession.snapshot.status) {
                AccountLifecycleStatus.SignedOut, AccountLifecycleStatus.CloudPending -> {
                    cloudDevicesState = emptyList()
                    lanDirectPeersState = emptyList()
                    lanRuntimeByIdState = emptyMap()
                    lanRelayedByHostState = emptyMap()
                    cloudRelayedByHostState = emptyMap()
                }
                AccountLifecycleStatus.SignedIn -> {
                    lanDirectPeersState = emptyList()
                    lanRuntimeByIdState = emptyMap()
                    lanRelayedByHostState = emptyMap()
                    cloudRelayedByHostState = emptyMap()
                }
                AccountLifecycleStatus.Lan -> {
                    cloudDevicesState = emptyList()
                    cloudRelayedByHostState = emptyMap()
                    lanDirectPeersState = lanStore.all().take(1)
                }
            }
        }
        return recomputeLockedAndPublish(syncTunnelsAndDomain = true).first
    }

    public fun hydratePersistedPeers(takeSinglePrimary: Boolean = true): LanTopologySnapshot {
        synchronized(lock) {
            previewModeOverride = null
            val stored = lanStore.all()
            lanDirectPeersState = if (takeSinglePrimary) stored.take(1) else stored
        }
        return recomputeLockedAndPublish(syncTunnelsAndDomain = true).first
    }

    public fun setCloudDevices(devices: List<ListDevicesResponseDeviceRecord>): LanTopologyMutationResult {
        val nextIds = devices.mapTo(HashSet(devices.size)) { it.id }
        val orphaned = LinkedHashSet<String>()
        synchronized(lock) {
            previewModeOverride = null
            val staleHosts = cloudRelayedByHostState.keys.filter { it !in nextIds }
            if (staleHosts.isNotEmpty()) {
                for (hostId in staleHosts) {
                    cloudRelayedByHostState[hostId].orEmpty().forEach { orphaned.add(it.peerDeviceId) }
                    cloudLanListUnsupported.remove(hostId)
                }
                cloudRelayedByHostState = cloudRelayedByHostState.filterKeys { it in nextIds }
            }
            cloudDevicesState = devices
        }
        val (snap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        orphaned.removeAll(snap.unifiedDevices.mapTo(HashSet(snap.unifiedDevices.size)) { it.id })
        return LanTopologyMutationResult(snapshot = snap, removedDeviceIds = orphaned, devicesChanged = changed)
    }

    public fun upsertCloudDevice(device: ListDevicesResponseDeviceRecord): LanTopologySnapshot {
        synchronized(lock) {
            previewModeOverride = null
            val exists = cloudDevicesState.any { it.id == device.id }
            cloudDevicesState = if (exists) cloudDevicesState.map { if (it.id == device.id) device else it } else cloudDevicesState + device
        }
        return recomputeLockedAndPublish(syncTunnelsAndDomain = true).first
    }

    public fun removeCloudDevice(deviceId: String): LanTopologyMutationResult {
        val orphaned = LinkedHashSet<String>()
        synchronized(lock) {
            cloudRelayedByHostState[deviceId].orEmpty().forEach { orphaned.add(it.peerDeviceId) }
            cloudRelayedByHostState = cloudRelayedByHostState - deviceId
            cloudLanListUnsupported.remove(deviceId)
            cloudDevicesState = cloudDevicesState.filterNot { it.id == deviceId }
        }
        val (snap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        orphaned.removeAll(snap.unifiedDevices.mapTo(HashSet(snap.unifiedDevices.size)) { it.id })
        return LanTopologyMutationResult(snapshot = snap, removedDeviceIds = orphaned, devicesChanged = changed)
    }

    public fun patchCloudDeviceAppearance(
        deviceId: String,
        name: String? = null,
        hasColorPatch: Boolean = false,
        color: String? = null,
    ): LanTopologySnapshot {
        var mutated = false
        synchronized(lock) {
            val next = cloudDevicesState.map { d ->
                if (d.id != deviceId) d else d.copy(
                    name = name ?: d.name,
                    color = if (hasColorPatch) color else d.color,
                ).also { if (it != d) mutated = true }
            }
            if (mutated) cloudDevicesState = next
        }
        return if (mutated) recomputeLockedAndPublish(syncTunnelsAndDomain = true).first else currentSnapshot
    }

    public fun patchRelayedPeerAppearance(
        peerDeviceId: String,
        name: String? = null,
        hasColorPatch: Boolean = false,
        color: String? = null,
    ): LanTopologySnapshot {
        var mutated = false
        synchronized(lock) {
            fun patchMap(m: Map<String, List<LanRelayedPeerEntry>>) = m.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != peerDeviceId) item
                    else item.copy(name = name ?: item.name, deviceColor = if (hasColorPatch) color else item.deviceColor)
                }
            }
            val nextLan = patchMap(lanRelayedByHostState)
            val nextCloud = patchMap(cloudRelayedByHostState)
            if (nextLan != lanRelayedByHostState || nextCloud != cloudRelayedByHostState) {
                lanRelayedByHostState = nextLan
                cloudRelayedByHostState = nextCloud
                mutated = true
            }
        }
        return if (mutated) recomputeLockedAndPublish(syncTunnelsAndDomain = true).first else currentSnapshot
    }

    public fun updateDirectPeerAppearance(
        peerDeviceId: String,
        name: String? = null,
        hasColorPatch: Boolean = false,
        color: String? = null,
        endpoints: List<LanEndpoint>? = null,
        relayEnabled: Boolean? = null,
    ): Boolean {
        val prevRecord = currentSnapshot.lanDirectPeers.firstOrNull { it.peerDeviceId == peerDeviceId }
        val updated = lanStore.updateAppearance(peerDeviceId, name, hasColorPatch, color, endpoints)
        var relayChanged = false
        synchronized(lock) {
            if (updated != null && updated != prevRecord) lanDirectPeersState = lanStore.all().take(1)
            val prevRuntime = lanRuntimeByIdState[peerDeviceId]
            if (relayEnabled != null && prevRuntime != null && prevRuntime.relayEnabled != relayEnabled) {
                lanRuntimeByIdState = lanRuntimeByIdState + (peerDeviceId to prevRuntime.copy(relayEnabled = relayEnabled))
                relayChanged = true
            }
        }
        recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        return (updated != null && updated != prevRecord) || relayChanged
    }

    /** Persists a newly paired direct LAN computer (single-primary-host invariant) and optionally verifies its tunnel. */
    public suspend fun upsertPairedPeer(
        record: LanPeerRecord,
        endpoint: LanEndpoint,
        hello: LanHelloPayload,
        verifyTunnel: Boolean = true,
    ): LanTopologyMutationResult {
        if (effectiveIsSignedInCloud()) {
            return LanTopologyMutationResult(snapshot = currentSnapshot, errorMessage = l10n("当前已登录云端账号"))
        }
        val boundAccount = activeAccountScope()
        val removedIds = LinkedHashSet<String>()
        val previousHosts = lanStore.all().filter { it.peerDeviceId != record.peerDeviceId }
        if (previousHosts.isNotEmpty()) {
            peerScopes.disposeAll()
            synchronized(lock) {
                for (old in previousHosts) {
                    lanRelayedByHostState[old.peerDeviceId].orEmpty().forEach { removedIds.add(it.peerDeviceId) }
                    removedIds.add(old.peerDeviceId)
                }
                lanRelayedByHostState = emptyMap()
                lanRuntimeByIdState = emptyMap()
            }
            lanStore.clear()
        }
        val saved = lanStore.upsert(record)
        synchronized(lock) {
            previewModeOverride = null
            lanDirectPeersState = listOf(saved)
            lanRuntimeByIdState = mapOf(
                saved.peerDeviceId to LanPeerRuntimeState(
                    status = LanPeerConnectionStatus.ONLINE,
                    activeEndpoint = endpoint,
                    latencyMs = null,
                    lastError = null,
                ),
            )
        }
        val (initialSnap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        if (!verifyTunnel) {
            return LanTopologyMutationResult(snapshot = initialSnap, removedDeviceIds = removedIds, devicesChanged = changed)
        }
        return try {
            invokeOpenPeerTunnel(saved.peerDeviceId, forceRefresh = true)
            if (boundAccount.isDisposed) return LanTopologyMutationResult(snapshot = currentSnapshot, removedDeviceIds = removedIds)
            synchronized(lock) {
                val cur = lanRuntimeByIdState[saved.peerDeviceId] ?: LanPeerRuntimeState()
                lanRuntimeByIdState = mapOf(
                    saved.peerDeviceId to cur.copy(status = LanPeerConnectionStatus.ONLINE, activeEndpoint = endpoint, lastError = null),
                )
            }
            val (snap, snapChanged) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
            LanTopologyMutationResult(snapshot = snap, removedDeviceIds = removedIds, devicesChanged = changed || snapChanged)
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            val msg = err.message?.takeIf { it.isNotBlank() } ?: l10n("无法建立端到端加密连接")
            if (!boundAccount.isDisposed) {
                synchronized(lock) {
                    val cur = lanRuntimeByIdState[saved.peerDeviceId] ?: LanPeerRuntimeState()
                    lanRuntimeByIdState = mapOf(
                        saved.peerDeviceId to cur.copy(status = LanPeerConnectionStatus.OFFLINE, lastError = msg),
                    )
                }
                val (snap, snapChanged) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
                LanTopologyMutationResult(snap, removedIds, devicesChanged = changed || snapChanged, errorMessage = msg)
            } else {
                LanTopologyMutationResult(currentSnapshot, removedIds, errorMessage = msg)
            }
        }
    }

    public fun removeDirectPeer(deviceId: String): LanTopologyMutationResult {
        if (lanStore.get(deviceId) == null && !currentSnapshot.isLanDirectDevice(deviceId)) {
            return LanTopologyMutationResult(snapshot = currentSnapshot)
        }
        lanStore.remove(deviceId)
        peerScopes.dispose(deviceId)
        val removed = LinkedHashSet<String>().apply { add(deviceId) }
        synchronized(lock) {
            lanRelayedByHostState[deviceId].orEmpty().forEach { removed.add(it.peerDeviceId) }
            lanRelayedByHostState = lanRelayedByHostState - deviceId
            lanRuntimeByIdState = lanRuntimeByIdState - deviceId
            lanDirectPeersState = lanStore.all().take(1)
        }
        val (snap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        removed.removeAll(snap.unifiedDevices.mapTo(HashSet(snap.unifiedDevices.size)) { it.id })
        removed.add(deviceId)
        return LanTopologyMutationResult(snapshot = snap, removedDeviceIds = removed, devicesChanged = changed)
    }

    public fun clearAllDirectPeers(): LanTopologyMutationResult {
        val removed = LinkedHashSet<String>()
        peerScopes.disposeAll()
        lanStore.clear()
        synchronized(lock) {
            lanDirectPeersState.forEach { removed.add(it.peerDeviceId) }
            lanRelayedByHostState.values.flatten().forEach { removed.add(it.peerDeviceId) }
            currentSnapshot.lanRelayedPeers.filter { !it.viaCloud }.forEach { removed.add(it.peerDeviceId) }
            lanDirectPeersState = emptyList()
            lanRelayedByHostState = emptyMap()
            lanRuntimeByIdState = emptyMap()
        }
        val (snap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        return LanTopologyMutationResult(snapshot = snap, removedDeviceIds = removed, devicesChanged = changed)
    }

    public fun setPinnedEndpoint(deviceId: String, pinnedEndpointKey: String?): LanPeerRecord? =
        lanStore.updatePinnedEndpoint(deviceId, pinnedEndpointKey)?.also { syncDirectFromStore() }

    public fun addCustomEndpoint(deviceId: String, endpoint: LanEndpoint): LanPeerRecord? =
        lanStore.addCustomEndpoint(deviceId, endpoint)?.also { syncDirectFromStore() }

    public fun removeCustomEndpoint(deviceId: String, endpointKey: String): LanPeerRecord? =
        lanStore.removeCustomEndpoint(deviceId, endpointKey)?.also { syncDirectFromStore() }

    private fun syncDirectFromStore() {
        synchronized(lock) { lanDirectPeersState = lanStore.all().take(1) }
        recomputeLockedAndPublish(syncTunnelsAndDomain = true)
    }

    public fun connectAllDirectPeers(forceRefresh: Boolean = false) {
        if (isSuspended() || !accountSession.hasActiveWorkspace || effectiveIsSignedInCloud()) return
        val primary = currentSnapshot.primaryLanHost ?: return
        connectDirectPeer(primary.peerDeviceId, forceRefresh = forceRefresh)
    }

    public fun connectDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) {
        if (isSuspended() || !accountSession.hasActiveWorkspace || effectiveIsSignedInCloud()) return
        val snap = currentSnapshot
        val peer = snap.lanDirectPeers.firstOrNull { it.peerDeviceId == peerDeviceId } ?: return
        if (snap.isShadowedByCloudDevice(peer)) return

        val parentAccount = activeAccountScope()
        if (parentAccount.isDisposed) return
        val peerScope = peerScopes.replace(peerDeviceId, parentAccount, "lan-peer:$peerDeviceId") ?: return

        synchronized(lock) {
            val prev = lanRuntimeByIdState[peerDeviceId] ?: LanPeerRuntimeState()
            lanRuntimeByIdState = lanRuntimeByIdState + (
                peerDeviceId to prev.copy(status = LanPeerConnectionStatus.CONNECTING, lastError = null)
            )
        }
        recomputeLockedAndPublish(syncTunnelsAndDomain = true)

        launchOn(peerScope) {
            try {
                invokeOpenPeerTunnel(peerDeviceId, forceRefresh)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (peerScope.isDisposed) return@launchOn
                val cur = currentSnapshot.lanRuntimeById[peerDeviceId]
                if (cur == null || cur.status == LanPeerConnectionStatus.CONNECTING) {
                    val revoked = err is PairingException && err.code == PairingErrorCode.TUNNEL_REVOKED
                    handleDirectLanFailed(peerDeviceId, err, revoked, expectedScope = peerScope)
                }
            }
        }
    }

    public fun reconnectPeer(deviceId: String) {
        val relayed = currentSnapshot.lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }
        if (relayed != null) {
            if (relayed.viaCloud) {
                clearCloudLanListUnsupported(relayed.relayHostDeviceId)
                launchOn(activeAccountScope()) { refreshCloudRelayedPeers(relayed.relayHostDeviceId) }
            } else {
                connectDirectPeer(relayed.relayHostDeviceId, forceRefresh = true)
            }
            return
        }
        if (currentSnapshot.isLanDirectDevice(deviceId)) connectDirectPeer(deviceId, forceRefresh = true)
    }

    public fun handleDirectLanConnected(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        latencyMs: Long,
        hello: LanHelloPayload,
        opened: LanOpenedTunnel,
        expectedScope: Scope? = null,
    ) {
        if (isStalePeerCallback(peerDeviceId, expectedScope) || !currentSnapshot.isLanDirectDevice(peerDeviceId)) return
        lanStore.updateConnectionSuccess(
            peerDeviceId = peerDeviceId,
            winningEndpoint = winningEndpoint,
            remoteEndpoints = opened.response.endpoints.orEmpty().ifEmpty { hello.endpoints },
            hello = hello,
        )
        synchronized(lock) {
            lanDirectPeersState = lanStore.all().take(1)
            val prev = lanRuntimeByIdState[peerDeviceId]
            lanRuntimeByIdState = lanRuntimeByIdState + (
                peerDeviceId to LanPeerRuntimeState(
                    status = LanPeerConnectionStatus.ONLINE,
                    activeEndpoint = winningEndpoint,
                    latencyMs = latencyMs,
                    lastError = null,
                    relayEnabled = prev?.relayEnabled ?: false,
                )
            )
        }
        val (snap, _) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        directEventHub.emit(LanDirectConnectEvent.Connected(peerDeviceId, winningEndpoint, latencyMs, snap))
    }

    public fun handleDirectLanFailed(
        peerDeviceId: String,
        err: Throwable,
        revoked: Boolean,
        expectedScope: Scope? = null,
    ) {
        if (isSuspended() || isStalePeerCallback(peerDeviceId, expectedScope) || !currentSnapshot.isLanDirectDevice(peerDeviceId)) return
        val nextStatus = if (revoked) LanPeerConnectionStatus.REVOKED else LanPeerConnectionStatus.OFFLINE
        val msg = err.message?.takeIf { it.isNotBlank() }
            ?: if (revoked) l10n("这台电脑已移除本机的内网配对权限") else l10n("无法连接到内网设备")
        synchronized(lock) {
            val prev = lanRuntimeByIdState[peerDeviceId] ?: LanPeerRuntimeState()
            lanRuntimeByIdState = lanRuntimeByIdState + (peerDeviceId to prev.copy(status = nextStatus, lastError = msg))
            lanRelayedByHostState[peerDeviceId]?.takeIf { it.isNotEmpty() }?.let { existing ->
                lanRelayedByHostState = lanRelayedByHostState + (peerDeviceId to existing.map { it.copy(relayHostOnline = false) })
            }
        }
        val (snap, _) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        directEventHub.emit(LanDirectConnectEvent.Failed(peerDeviceId, msg, revoked, snap))
    }

    /** Strictly 1-hop jump peer discovery on a directly paired LAN host (NEVER called on relayed peers). */
    public suspend fun refreshLanJumpPeers(hostDeviceId: String): LanTopologyMutationResult {
        val initial = currentSnapshot
        if (isSuspended() || !accountSession.hasActiveWorkspace || !initial.isLanDirectDevice(hostDeviceId) ||
            initial.lanRuntimeById[hostDeviceId]?.status != LanPeerConnectionStatus.ONLINE
        ) return LanTopologyMutationResult(snapshot = initial)
        val boundScope = activeAccountScope()
        if (boundScope.isDisposed) return LanTopologyMutationResult(snapshot = currentSnapshot)
        return try {
            val resp = invokeFetchLanJumpPeers(hostDeviceId)
            if (boundScope.isDisposed || !currentSnapshot.isLanDirectDevice(hostDeviceId)) {
                return LanTopologyMutationResult(snapshot = currentSnapshot)
            }
            val hostName = resolveHostDisplayName(hostDeviceId)
            val entries = resp.peers
                .filter { it.peerDeviceId.isNotBlank() && it.peerDeviceId != hostDeviceId }
                .map { LanRelayedPeerEntry.fromGenerated(it, hostDeviceId, hostName, relayHostOnline = true) }
            val prevIds = currentSnapshot.lanRelayedByHost[hostDeviceId].orEmpty().mapTo(HashSet()) { it.peerDeviceId }
            synchronized(lock) {
                lanRelayedByHostState = if (entries.isEmpty()) lanRelayedByHostState - hostDeviceId
                else lanRelayedByHostState + (hostDeviceId to entries)
            }
            val (snap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
            prevIds.removeAll(snap.unifiedDevices.mapTo(HashSet(snap.unifiedDevices.size)) { it.id })
            val online = snap.lanRelayedPeers
                .filter { !it.viaCloud && it.relayHostDeviceId == hostDeviceId && it.effectiveOnline }
                .mapTo(LinkedHashSet()) { it.peerDeviceId }
            LanTopologyMutationResult(snap, prevIds, online, changed)
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (boundScope.isDisposed) return LanTopologyMutationResult(snapshot = currentSnapshot)
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                return clearUnsupportedRelayHost(hostDeviceId, viaCloud = false)
            }
            onDebugLog?.invoke("lan_list_peers($hostDeviceId) skipped: ${err.message}")
            LanTopologyMutationResult(snapshot = currentSnapshot)
        }
    }

    /** Strictly 1-hop cloud-account relayed peer discovery on owned, non-shared, online, accessible cloud hosts. */
    public suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null): LanTopologyMutationResult {
        if (isSuspended() || !effectiveIsSignedInCloud() || !accountSession.hasActiveWorkspace) {
            return LanTopologyMutationResult(snapshot = currentSnapshot)
        }
        val candidates = synchronized(lock) {
            val base = if (hostDeviceId != null) listOfNotNull(cloudDevicesState.firstOrNull { it.id == hostDeviceId }) else cloudDevicesState
            base.filter { dev ->
                !DeviceSync.isSharedDevice(dev) && dev.id !in cloudLanListUnsupported &&
                    dev.presence == "online" && isCloudHostAccessible(dev)
            }
        }
        val removedAll = LinkedHashSet<String>()
        val onlineAll = LinkedHashSet<String>()
        var anyChanged = false
        for (cloudHost in candidates) {
            val res = refreshCloudRelayedPeersForHost(cloudHost.id)
            removedAll.addAll(res.removedDeviceIds)
            onlineAll.addAll(res.newlyOnlineRelayedIds)
            if (res.devicesChanged) anyChanged = true
        }
        return LanTopologyMutationResult(currentSnapshot, removedAll, onlineAll, anyChanged)
    }

    private suspend fun refreshCloudRelayedPeersForHost(hostDeviceId: String): LanTopologyMutationResult {
        val cloudHost = currentSnapshot.cloudDevices.firstOrNull { it.id == hostDeviceId }
            ?: return LanTopologyMutationResult(snapshot = currentSnapshot)
        if (isSuspended() || !effectiveIsSignedInCloud() || !accountSession.hasActiveWorkspace ||
            DeviceSync.isSharedDevice(cloudHost) || cloudHost.presence != "online" || !isCloudHostAccessible(cloudHost)
        ) return LanTopologyMutationResult(snapshot = currentSnapshot)
        val boundScope = activeAccountScope()
        if (boundScope.isDisposed) return LanTopologyMutationResult(snapshot = currentSnapshot)
        return try {
            val resp = invokeFetchLanJumpPeers(hostDeviceId)
            if (boundScope.isDisposed || !effectiveIsSignedInCloud() || currentSnapshot.cloudDevices.none { it.id == hostDeviceId }) {
                return LanTopologyMutationResult(snapshot = currentSnapshot)
            }
            val hostName = resolveHostDisplayName(hostDeviceId)
            val entries = resp.peers
                .filter { it.peerDeviceId.isNotBlank() && it.peerDeviceId != hostDeviceId }
                .map { LanRelayedPeerEntry.fromGenerated(it, hostDeviceId, hostName, relayHostOnline = true, viaCloud = true) }
            val prevIds = currentSnapshot.cloudRelayedByHost[hostDeviceId].orEmpty().mapTo(HashSet()) { it.peerDeviceId }
            synchronized(lock) {
                cloudRelayedByHostState = if (entries.isEmpty()) cloudRelayedByHostState - hostDeviceId
                else cloudRelayedByHostState + (hostDeviceId to entries)
            }
            val (snap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
            prevIds.removeAll(snap.unifiedDevices.mapTo(HashSet(snap.unifiedDevices.size)) { it.id })
            val online = snap.lanRelayedPeers
                .filter { it.viaCloud && it.relayHostDeviceId == hostDeviceId && it.effectiveOnline }
                .mapTo(LinkedHashSet()) { it.peerDeviceId }
            LanTopologyMutationResult(snap, prevIds, online, changed)
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (boundScope.isDisposed) return LanTopologyMutationResult(snapshot = currentSnapshot)
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                return clearUnsupportedRelayHost(hostDeviceId, viaCloud = true)
            }
            onDebugLog?.invoke("cloud lan_list_peers($hostDeviceId) skipped: ${err.message}")
            LanTopologyMutationResult(snapshot = currentSnapshot)
        }
    }

    private fun clearUnsupportedRelayHost(hostDeviceId: String, viaCloud: Boolean): LanTopologyMutationResult {
        val removed = LinkedHashSet<String>()
        val hadEntries = synchronized(lock) {
            if (viaCloud) cloudLanListUnsupported.add(hostDeviceId)
            val prev = if (viaCloud) cloudRelayedByHostState[hostDeviceId] else lanRelayedByHostState[hostDeviceId]
            if (prev != null) {
                prev.forEach { removed.add(it.peerDeviceId) }
                if (viaCloud) cloudRelayedByHostState = cloudRelayedByHostState - hostDeviceId
                else lanRelayedByHostState = lanRelayedByHostState - hostDeviceId
                true
            } else {
                false
            }
        }
        if (!hadEntries) return LanTopologyMutationResult(snapshot = currentSnapshot)
        val (snap, changed) = recomputeLockedAndPublish(syncTunnelsAndDomain = true)
        removed.removeAll(snap.unifiedDevices.mapTo(HashSet(snap.unifiedDevices.size)) { it.id })
        return LanTopologyMutationResult(snap, removed, devicesChanged = changed)
    }

    public fun reconcileRelayedPeers(): LanTopologySnapshot = recomputeUnifiedDevices()
    public fun recomputeUnifiedDevices(): LanTopologySnapshot = recomputeLockedAndPublish(syncTunnelsAndDomain = true).first

    /** In-memory-only override for visual debug/demo previews (never writes to [lanStore]). */
    public fun applyPreviewSnapshot(
        modeOverride: AccountLifecycleStatus? = null,
        cloudDevices: List<ListDevicesResponseDeviceRecord>? = null,
        lanDirectPeers: List<LanPeerRecord>? = null,
        lanRuntimeById: Map<String, LanPeerRuntimeState>? = null,
        lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>? = null,
        cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>? = null,
    ): LanTopologySnapshot {
        synchronized(lock) {
            previewModeOverride = modeOverride
            if (cloudDevices != null) cloudDevicesState = cloudDevices
            if (lanDirectPeers != null) lanDirectPeersState = lanDirectPeers
            if (lanRuntimeById != null) lanRuntimeByIdState = lanRuntimeById
            if (lanRelayedByHost != null) lanRelayedByHostState = lanRelayedByHost
            if (cloudRelayedByHost != null) cloudRelayedByHostState = cloudRelayedByHost
        }
        return recomputeLockedAndPublish(syncTunnelsAndDomain = true).first
    }

    public fun clearPreviewOverride() {
        synchronized(lock) { previewModeOverride = null }
    }

    private fun isSuspended(): Boolean = customSuspendedProvider?.invoke() == true
    private fun activeAccountScope(): Scope = accountSession.currentAccountScope ?: appScope
    private fun effectiveIsSignedInCloud(): Boolean =
        (synchronized(lock) { previewModeOverride } ?: accountSession.snapshot.status) == AccountLifecycleStatus.SignedIn

    private fun isCloudHostAccessible(device: ListDevicesResponseDeviceRecord): Boolean =
        deviceTrust.isAccessible(device, DeviceTrustConnectionKind.Cloud, lanDirectRevoked = false, lanRelayHostAccessible = true)

    private fun isCloudDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean =
        deviceTrust.isDowngraded(device, DeviceTrustConnectionKind.Cloud)

    private fun resolveHostDisplayName(hostDeviceId: String): String =
        customDisplayNameResolver?.invoke(hostDeviceId)?.takeIf { it.isNotBlank() }
            ?: currentSnapshot.unifiedDevices.firstOrNull { it.id == hostDeviceId }?.name?.takeIf { it.isNotBlank() }
            ?: currentSnapshot.lanDirectPeers.firstOrNull { it.peerDeviceId == hostDeviceId }?.name?.takeIf { it.isNotBlank() }
            ?: hostDeviceId

    private fun recomputeLockedAndPublish(syncTunnelsAndDomain: Boolean): Pair<LanTopologySnapshot, Boolean> {
        val signedIn = effectiveIsSignedInCloud()
        val resolver = customDisplayNameResolver
        val (projected, changed) = synchronized(lock) {
            revisionState += 1L
            val out = LanTopologyProjector.project(
                cloudDevices = cloudDevicesState,
                lanDirectPeers = lanDirectPeersState,
                lanRuntimeById = lanRuntimeByIdState,
                lanRelayedByHost = lanRelayedByHostState,
                cloudRelayedByHost = cloudRelayedByHostState,
                signedInCloud = signedIn,
                revision = revisionState,
                displayNameResolver = resolver,
                isCloudHostAccessible = ::isCloudHostAccessible,
                isCloudDeviceDowngraded = ::isCloudDeviceDowngraded,
            )
            val diff = out.snapshot.unifiedDevices != currentSnapshot.unifiedDevices
            currentSnapshot = out.snapshot
            out to diff
        }
        if (syncTunnelsAndDomain) {
            tunnelsProvider()?.updateDeviceHints(projected.snapshot.unifiedDevices)
            deviceTopology.reconcileTopology(
                cloud = projected.cloudInputs,
                directLan = projected.directLanInputs,
                relayedLan = projected.relayedLanInputs,
                antiDetourBlocked = projected.antiDetourBlocked,
            )
        }
        snapshotHub.emit(projected.snapshot)
        return projected.snapshot to changed
    }

    private suspend fun invokeOpenPeerTunnel(peerDeviceId: String, forceRefresh: Boolean) {
        val custom = openPeerTunnel
        if (custom != null) {
            custom(peerDeviceId, forceRefresh)
            return
        }
        tunnelsProvider()?.tunnel(peerDeviceId, forceRefresh = forceRefresh)
    }

    private suspend fun invokeFetchLanJumpPeers(hostDeviceId: String): LanListPeersResponse {
        val custom = fetchLanJumpPeers
        if (custom != null) return custom(hostDeviceId)
        val pool = tunnelsProvider() ?: return LanListPeersResponse(emptyList())
        return pool.withDeviceClient(hostDeviceId) { it.lanListPeers() }
    }

    private fun isStalePeerCallback(peerDeviceId: String, expectedScope: Scope?): Boolean {
        if (expectedScope != null && expectedScope.isDisposed) return true
        val activePeer = peerScopes.scope(peerDeviceId)
        if (activePeer != null && expectedScope != null && activePeer !== expectedScope && expectedScope !== activeAccountScope()) {
            return true
        }
        return activeAccountScope().isDisposed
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
