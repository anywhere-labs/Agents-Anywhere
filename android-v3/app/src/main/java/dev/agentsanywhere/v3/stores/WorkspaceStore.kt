package dev.agentsanywhere.v3.stores

import android.os.Looper
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.core.auth.AccountLifecycleEngineSnapshot
import dev.agentsanywhere.v3.core.auth.AccountLifecycleEvent
import dev.agentsanywhere.v3.core.auth.AccountLifecycleSnapshot
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.DeviceFlowPollOutcome
import dev.agentsanywhere.v3.core.auth.MobileLoginPayload
import dev.agentsanywhere.v3.core.auth.resolveUserAvatarUrl
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.kernel.AppKernel
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageEntry
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncSnapshot
import dev.agentsanywhere.v3.core.sync.refreshAllDeviceProjects
import dev.agentsanywhere.v3.core.sync.refreshAllSessions
import dev.agentsanywhere.v3.core.sync.refreshDeviceProjects
import dev.agentsanywhere.v3.core.sync.refreshDeviceTelemetryInfo
import dev.agentsanywhere.v3.core.sync.refreshNow
import dev.agentsanywhere.v3.core.sync.updateDeviceAppearance
import dev.agentsanywhere.v3.core.sync.updateDeviceTelemetry
import dev.agentsanywhere.v3.core.topology.LanTopologySnapshot
import io.github.t4wefan.meshcall.CallOptions
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

/**
 * Pure UI reactive projection Store for account lifecycle, LAN/cloud device topology, workspace
 * sessions/projects, and subscription usage.
 *
 * 1:1 symmetric with iOS `AgentsAnywhere/Stores/WorkspaceStore.swift`.
 *
 * Invariants:
 * - Zero business state machines: subscribes exclusively to `AppKernel.accountLifecycle`,
 *   `AppKernel.lanTopology`, and `AppKernel.workspaceSyncEngine` on `kernel.appScope`.
 * - Every watcher automatically unregisters on `kernel.dispose()` with zero leaks.
 * - Zero `Application`/`AppShellAssembly` dependency — can be mounted headlessly against a Fake `AppKernel`.
 */
@Stable
class WorkspaceStore(
    val kernel: AppKernel,
    private val onDriveProgressError: (Throwable) -> Unit = {},
) {
    private var attached = false
    private var subscriptionUsageObserverJob: Job? = null
    private var accountLifecycleEventHandler: ((AccountLifecycleEvent) -> Unit)? = null
    private var lanDevicesChangedHandler: (() -> Unit)? = null

    var accountLifecycleSnapshot by mutableStateOf<AccountLifecycleEngineSnapshot>(kernel.accountLifecycle.snapshot)
        internal set
    var lanTopologySnapshot by mutableStateOf<LanTopologySnapshot>(kernel.lanTopology.snapshot)
        internal set
    var workspaceSyncSnapshot by mutableStateOf<WorkspaceSyncSnapshot>(kernel.workspaceSyncEngine.snapshot)
        internal set

    private val _sharedDeviceColors = mutableStateOf<Map<String, String>>(emptyMap())
    var sharedDeviceColors: Map<String, String>
        get() = _sharedDeviceColors.value
        set(value) {
            _sharedDeviceColors.value = value
            kernel.notificationEngine.setSharedDeviceColors(value)
        }

    var subscriptionUsageRevision by mutableIntStateOf(0)
    var trustStoreRevision by mutableIntStateOf(0)
    var connectivityEpoch by mutableIntStateOf(0)
    var lastError by mutableStateOf<String?>(null)

    private val _debugDemoActive = mutableStateOf(false)
    var debugDemoActive: Boolean
        get() = _debugDemoActive.value
        set(value) {
            _debugDemoActive.value = value
            kernel.accountLifecycle.setSuspended(value)
            kernel.notificationEngine.setSuspended(value)
        }

    val activatedEncryptedDevices: MutableSet<String> = ConcurrentHashMap.newKeySet()

    @Volatile var cache: LocalCache = LocalCache(kernel.accountCacheStore(kernel.auth.accountScopeKey()))
        internal set

    @Volatile var attachmentTransfer: AttachmentTransferService = buildAttachmentTransfer(kernel.accountScope)
        internal set

    // ── Account Lifecycle Projections ──
    val authResolved: Boolean get() = accountLifecycleSnapshot.hasResolvedAuth
    val accountLifecycle: AccountLifecycleSnapshot get() = accountLifecycleSnapshot.lifecycle
    val authState: AuthState get() = accountLifecycleSnapshot.authState
    val isSignedInCloud: Boolean get() = accountLifecycleSnapshot.isSignedInCloud
    val isCloudPending: Boolean get() = accountLifecycleSnapshot.isCloudPending
    val lanOnlyMode: Boolean get() = accountLifecycleSnapshot.lanOnlyMode
    val canEnterWorkspace: Boolean get() = accountLifecycleSnapshot.canEnterWorkspace
    val activeAccountScopeKey: String? get() = accountLifecycleSnapshot.activeAccountScopeKey
    val serverWebOrigin: String? get() = accountLifecycleSnapshot.serverWebOrigin
    val currentUserAvatarUrl: String?
        get() = (authState as? AuthState.SignedIn)?.let { it.user.resolvedAvatarUrl(it.serverUrl) }

    // ── Device Topology Projections ──
    val cloudDevices: List<ListDevicesResponseDeviceRecord> get() = lanTopologySnapshot.cloudDevices
    val lanDirectPeers: List<LanPeerRecord> get() = lanTopologySnapshot.lanDirectPeers
    val lanRuntimeById: Map<String, LanPeerRuntimeState> get() = lanTopologySnapshot.lanRuntimeById
    val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = lanTopologySnapshot.lanRelayedByHost
    val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = lanTopologySnapshot.cloudRelayedByHost
    val lanRelayedPeers: List<LanRelayedPeerEntry> get() = lanTopologySnapshot.lanRelayedPeers
    val devices: List<ListDevicesResponseDeviceRecord> get() = lanTopologySnapshot.unifiedDevices
    val primaryLanHost: LanPeerRecord? get() = lanTopologySnapshot.primaryLanHost

    // ── Workspace Sync Projections ──
    val devicesLoaded: Boolean get() = workspaceSyncSnapshot.devicesLoaded
    val devicesError: String? get() = workspaceSyncSnapshot.devicesError
    val deviceInfoById: Map<String, CachedDeviceInfoState> get() = workspaceSyncSnapshot.deviceInfoById
    val deviceUsageSupportedAgents: Map<String, Set<String>> get() = workspaceSyncSnapshot.deviceUsageSupportedAgents
    val deviceAgentMetadataLoaded: Set<String> get() = workspaceSyncSnapshot.deviceAgentMetadataLoaded
    val encryptedConnectionErrorByDevice: Map<String, String> get() = workspaceSyncSnapshot.encryptedConnectionErrorByDevice
    val mergeState: SessionMergeState get() = workspaceSyncSnapshot.mergeState
    val projectsByDevice: Map<String, List<SidebarProjectInput>> get() = workspaceSyncSnapshot.projectsByDevice
    val sortModeByDevice: Map<String, SessionSortMode> get() = workspaceSyncSnapshot.sortModeByDevice

    val mergedSessions: List<MergedSessionSummary> by derivedStateOf {
        SessionMerge.mergedSessions(mergeState)
    }
    val visibleMergedSessions: List<MergedSessionSummary> by derivedStateOf {
        SidebarTree.filterVisibleSessions(mergedSessions, projectsByDevice)
    }
    val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord> by derivedStateOf {
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        devices.filter { dev ->
            val kind = when {
                isLanDirectDevice(dev.id) -> DeviceTrustConnectionKind.LanDirect
                isLanRelayedDevice(dev.id) -> DeviceTrustConnectionKind.LanRelayed
                else -> DeviceTrustConnectionKind.Cloud
            }
            kernel.deviceTrust.isNormalDowngraded(dev, kind)
        }
    }

    /** Subscribes this store to `AppKernel`'s lifecycle, topology, and workspace sync hubs on `appScope`. */
    fun attach(
        onAccountLifecycleEvent: ((AccountLifecycleEvent) -> Unit)? = null,
        onLanDevicesChanged: (() -> Unit)? = null,
    ) {
        if (onAccountLifecycleEvent != null) accountLifecycleEventHandler = onAccountLifecycleEvent
        if (onLanDevicesChanged != null) lanDevicesChangedHandler = onLanDevicesChanged
        if (attached || kernel.appScope.isDisposed) return
        attached = true

        kernel.accountLifecycle.watch(kernel.appScope, emitCurrent = true) { snap ->
            runOnMain {
                if (accountLifecycleSnapshot.revision <= snap.revision) {
                    accountLifecycleSnapshot = snap
                }
            }
        }
        kernel.accountLifecycle.watchEvents(kernel.appScope) { event ->
            runOnMain {
                applyAccountLifecycleEventState(event)
                accountLifecycleEventHandler?.invoke(event)
            }
        }
        kernel.lanTopology.watch(kernel.appScope, emitCurrent = true) { next ->
            applyLanSnapshot(next)
        }
        kernel.workspaceSyncEngine.watch(kernel.appScope, emitCurrent = true) { next ->
            runOnMain {
                if (workspaceSyncSnapshot.revision <= next.revision) {
                    workspaceSyncSnapshot = next
                    if (next.lastError != lastError && next.lastError != null) {
                        lastError = next.lastError
                    } else if (next.lastError == null && next.devicesError == null && next.devicesLoaded) {
                        lastError = null
                    }
                }
            }
        }
    }

    fun applyLanSnapshot(next: LanTopologySnapshot) {
        runOnMain {
            if (lanTopologySnapshot.revision <= next.revision) {
                val prevDevices = lanTopologySnapshot.unifiedDevices
                lanTopologySnapshot = next
                if (lanOnlyMode && !isSignedInCloud) {
                    kernel.workspaceSyncEngine.setDevicesLoaded(true, null)
                }
                if (next.unifiedDevices != prevDevices) {
                    lanDevicesChangedHandler?.invoke()
                }
            }
        }
    }

    private fun applyAccountLifecycleEventState(event: AccountLifecycleEvent) {
        when (event) {
            AccountLifecycleEvent.ResetTransientControllers -> onAccountScopeReset()
            is AccountLifecycleEvent.EnteredSignedOut -> {
                sharedDeviceColors = emptyMap()
                activatedEncryptedDevices.clear()
                trustStoreRevision += 1
            }
            is AccountLifecycleEvent.EnteredSignedIn -> {
                activatedEncryptedDevices.clear()
                trustStoreRevision += 1
            }
            is AccountLifecycleEvent.EncryptedDevicesWarmed -> {
                if (activeAccountScopeKey == event.accountKey) {
                    activatedEncryptedDevices.addAll(event.localE2eeDeviceIds)
                    trustStoreRevision += 1
                }
            }
            AccountLifecycleEvent.ClearUiOverlays -> debugDemoActive = false
            else -> Unit
        }
    }

    fun onAccountScopeReset() {
        subscriptionUsageObserverJob?.cancel()
        subscriptionUsageObserverJob = null
    }

    fun rebindAccountResources(localCache: LocalCache, boundScope: Scope) {
        cache = localCache
        attachmentTransfer = buildAttachmentTransfer(boundScope)
        observeSubscriptionUsageStore()
    }

    fun syncAccountProfile(force: Boolean = false) {
        if (force) {
            dev.agentsanywhere.v3.design.AvatarImageCache.clearFailureCooldown(currentUserAvatarUrl)
        }
        kernel.accountLifecycle.syncAccountProfile(force = force)
    }

    private fun buildAttachmentTransfer(ownerScope: Scope): AttachmentTransferService = AttachmentTransferService(
        auth = kernel.auth,
        tunnels = kernel.tunnels,
        httpService = kernel.peripherals.http,
        clock = kernel.peripherals.clock,
        ownerScope = ownerScope,
        onProgressError = onDriveProgressError,
    )

    fun observeSubscriptionUsageStore() {
        subscriptionUsageObserverJob?.cancel()
        val store = kernel.subscriptionUsageStore
        val boundAccount = kernel.accountScope
        subscriptionUsageObserverJob = launchOn(boundAccount) {
            store.version.collect { subscriptionUsageRevision++ }
        }
    }

    fun subscriptionUsageEntry(deviceId: String?, agentId: String?): SubscriptionUsageEntry {
        @Suppress("UNUSED_VARIABLE")
        val rev = subscriptionUsageRevision
        return kernel.subscriptionUsageStore.get(deviceId, agentId)
    }

    fun loadSubscriptionUsage(deviceId: String, agentId: String, force: Boolean = false) {
        if (debugDemoActive) return
        kernel.subscriptionUsageStore.load(deviceId, agentId, force = force)
    }

    suspend fun fetchSubscriptionUsage(
        deviceId: String,
        agentId: String,
        refresh: Boolean = false,
    ): SubscriptionUsageResponse = kernel.tunnels.withAgentsClient(deviceId) {
        it.subscriptionUsage(
            agentId = agentId,
            refresh = if (refresh) true else null,
            options = CallOptions.DEFAULT.withTimeoutMs(SubscriptionUsageStore.USAGE_RPC_TIMEOUT_MS),
        )
    }

    fun subscriptionUsageSupported(deviceId: String, agentId: String): Boolean? =
        kernel.workspaceSyncEngine.subscriptionUsageSupported(deviceId, agentId)

    fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) =
        kernel.workspaceSyncEngine.updateAgentUsageCapabilities(deviceId, agents)

    fun recordAgentUsageSupport(deviceId: String, agentId: String, supported: Boolean) =
        kernel.workspaceSyncEngine.recordAgentUsageSupport(deviceId, agentId, supported)

    suspend fun ensureAgentUsageCapabilities(deviceId: String) =
        kernel.workspaceSyncEngine.ensureAgentUsageCapabilities(deviceId)

    // ── Thin Core Forwarders ──
    fun resolveAvatarUrl(raw: String?): String? =
        resolveUserAvatarUrl(raw, (authState as? AuthState.SignedIn)?.serverUrl)

    fun recordServerWebOrigin(serverUrl: String, webOrigin: String?) =
        kernel.accountLifecycle.recordServerWebOrigin(serverUrl, webOrigin)

    suspend fun ensureServerWebOriginLoaded(serverUrl: String) =
        kernel.accountLifecycle.ensureServerWebOriginLoaded(serverUrl)

    fun resolveHelpCenterUrl(slug: String? = null): String =
        kernel.accountLifecycle.resolveHelpCenterUrl(slug)

    suspend fun signInLocal(serverUrl: String, email: String, password: String, activateImmediately: Boolean = true) {
        kernel.accountLifecycle.signInLocal(serverUrl, email, password, activateImmediately)
    }

    suspend fun exchangeMobileQrLogin(payload: MobileLoginPayload, requestSecret: String, activateImmediately: Boolean = false) {
        kernel.accountLifecycle.exchangeMobileQrLogin(payload, requestSecret, activateImmediately)
    }

    suspend fun pollDeviceFlow(serverUrl: String, deviceCode: String, activateImmediately: Boolean = false): DeviceFlowPollOutcome =
        kernel.accountLifecycle.pollDeviceFlow(serverUrl, deviceCode, activateImmediately)

    suspend fun enterSignedInWorkspace() {
        kernel.accountLifecycle.enterSignedInWorkspace()
    }

    fun signOut() {
        if (kernel.appScope.isDisposed) return
        runCatching { kernel.appScope.launch { kernel.accountLifecycle.signOut() } }
    }

    fun isLanDirectDevice(deviceId: String): Boolean = lanTopologySnapshot.isLanDirectDevice(deviceId)
    fun isLanRelayedDevice(deviceId: String): Boolean = lanTopologySnapshot.isLanRelayedDevice(deviceId)
    fun isCloudRelayedLanDevice(deviceId: String): Boolean = lanTopologySnapshot.isCloudRelayedLanDevice(deviceId)
    fun isLanDevice(deviceId: String): Boolean = lanTopologySnapshot.isLanDevice(deviceId)
    fun isLocalLanDevice(deviceId: String): Boolean = lanTopologySnapshot.isLocalLanDevice(deviceId)
    fun lanDeviceMeta(deviceId: String): LanDeviceMeta? = lanTopologySnapshot.lanDeviceMeta(deviceId)
    fun isShadowedByCloudDevice(peer: LanPeerRecord): Boolean = lanTopologySnapshot.isShadowedByCloudDevice(peer)
    fun pairedClientsRevision(deviceId: String): Int = deviceInfoById[deviceId]?.pairedClientsRevision ?: 0
    fun reconnectLanPeer(deviceId: String) = kernel.lanTopology.reconnectPeer(deviceId)
    fun connectAllLanDirectPeers(forceRefresh: Boolean = false) = kernel.lanTopology.connectAllDirectPeers(forceRefresh)
    fun connectLanDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) = kernel.lanTopology.connectDirectPeer(peerDeviceId, forceRefresh)
    fun refreshNow() = kernel.workspaceSyncEngine.refreshNow()
    suspend fun refreshAllSessions() = kernel.workspaceSyncEngine.refreshAllSessions()
    suspend fun refreshDeviceProjects(deviceId: String) = kernel.workspaceSyncEngine.refreshDeviceProjects(deviceId)
    suspend fun updateDeviceAppearance(deviceId: String, name: String? = null, hasColor: Boolean = false, color: String? = null) =
        kernel.workspaceSyncEngine.updateDeviceAppearance(deviceId, name, hasColor, color)
    suspend fun refreshDeviceTelemetryInfo(deviceId: String) = kernel.workspaceSyncEngine.refreshDeviceTelemetryInfo(deviceId)
    suspend fun updateDeviceTelemetry(deviceId: String, enabled: Boolean) = kernel.workspaceSyncEngine.updateDeviceTelemetry(deviceId, enabled)
    suspend fun watchAgentsForDevice(deviceId: String, onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit) =
        kernel.workspaceSyncEngine.watchAgentsForDevice(deviceId, onAgentsUpdated)

    private fun runOnMain(block: () -> Unit) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            block()
        } else if (!kernel.appScope.isDisposed) {
            runCatching { kernel.appScope.launch { block() } }
        }
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit): Job? {
        if (scope.isDisposed) return null
        return try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            null
        }
    }
}
