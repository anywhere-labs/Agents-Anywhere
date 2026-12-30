/*
 * Pure Core `WorkspaceSyncEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
 *
 * 1:1 symmetric with iOS `AAClientCore/Sync/WorkspaceSyncEngine.swift`.
 * Models & transport live in `WorkspaceSyncModels.kt`; optimistic project/session mutations live
 * in `WorkspaceSyncMutations.kt`.
 *
 * Guarantees:
 * - Zero Android SDK, zero Compose, zero reverse shell Host callback interfaces.
 * - Authoritative `WorkspaceSyncSnapshot` + typed `WorkspaceSyncEvent` published through shared
 *   Layer 1 `ScopedSnapshotHub<T>` (strict acyclic lock order, monotonic revision, zero TOCTOU).
 * - Single authoritative `device:<id>` Scope ownership via `DeviceTopologyService` +
 *   `WorkspaceSyncService.ensureDeviceSlots(deviceId)` so offline/removal/route-switch disposes
 *   RPCs, watchers, and pending cache writes atomically while background pause preserves cacheSave.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.scope.ScopedKeyedRegistry
import dev.agentsanywhere.v3.core.scope.ScopedSnapshotHub
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.AppRuntimeService
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.DeviceTrustDomain
import dev.agentsanywhere.v3.core.services.DynamicAgentMarkStore
import dev.agentsanywhere.v3.core.services.WorkspaceSyncDomain
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.LanTopologyEngine
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

public class WorkspaceSyncEngine(
    internal val appScope: Scope,
    internal val accountSession: AccountSessionService,
    internal val deviceTopology: DeviceTopologyService,
    internal val lanTopology: LanTopologyEngine,
    internal val deviceTrust: DeviceTrustDomain,
    internal val workspaceSync: WorkspaceSyncDomain,
    internal val appRuntime: AppRuntimeService,
    internal val clock: ClockService,
    internal val transport: WorkspaceSyncTransport,
    internal val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    internal val agentMarkStore: DynamicAgentMarkStore = DynamicAgentMarkStore.shared,
    private val cacheFactory: ((String) -> LocalCache)? = null,
    private val onCacheBound: ((LocalCache) -> Unit)? = null,
    private val slicePersistDebounceMs: Long = SLICE_PERSIST_DEBOUNCE_MS,
    private val devicesPersistDebounceMs: Long = DEVICES_PERSIST_DEBOUNCE_MS,
    private val onError: ((Throwable, String) -> Unit)? = null,
    private val onInfoLog: ((String) -> Unit)? = null,
    private val onWarnLog: ((String) -> Unit)? = null,
) {
    internal val lock = Any()
    private val snapshotHub = ScopedSnapshotHub<WorkspaceSyncSnapshot>(
        onError = onError,
        revisionOf = { it.revision },
    )
    private val eventHub = ScopedSnapshotHub<WorkspaceSyncEvent>(onError = onError)

    private val deviceWatchUnsupported = ConcurrentHashMap.newKeySet<String>()
    private val devicesPersistSlot = ScopedTaskSlot()
    private val offlineSlicePersistSlots = ScopedKeyedRegistry<String>()

    private var mergeStateInternal: SessionMergeState = SessionMerge.createState()
    private var projectsByDeviceInternal: Map<String, List<SidebarProjectInput>> = emptyMap()
    private var sortModeByDeviceInternal: Map<String, SessionSortMode> = emptyMap()
    private var deviceInfoByIdInternal: Map<String, CachedDeviceInfoState> = emptyMap()
    private var deviceUsageSupportedAgentsInternal: Map<String, Set<String>> = emptyMap()
    private var deviceAgentMetadataLoadedInternal: Set<String> = emptySet()
    private var encryptedConnectionErrorByDeviceInternal: Map<String, String> = emptyMap()
    private var devicesLoadedInternal: Boolean = false
    private var devicesErrorInternal: String? = null
    private var lastErrorInternal: String? = null
    private var revisionInternal: Long = 0L
    private var lastAccountEpoch: Long = accountSession.snapshot.accountEpoch

    @Volatile
    private var currentSnapshot: WorkspaceSyncSnapshot = WorkspaceSyncSnapshot()

    @Volatile
    private var suspendedProvider: () -> Boolean = { false }

    @Volatile
    private var foregroundProvider: () -> Boolean = { appRuntime.snapshot.isForeground }

    @Volatile
    private var keepWatchersAliveProvider: () -> Boolean = { foregroundProvider() }

    @Volatile
    private var activeConversationTargetProvider: () -> SessionTargetKey? = { null }

    @Volatile
    private var getActiveSessionProvider: () -> AapSession? = { null }

    @Volatile
    private var setActiveSessionHandler: (AapSession?) -> Unit = {}

    internal val projectsStore: DeviceProjectsStore = DeviceProjectsStore(currentProjectAccountScope())

    internal val projectMutations: DeviceProjectMutationCoordinator = DeviceProjectMutationCoordinator(
        store = projectsStore,
        currentAccountScope = ::currentProjectAccountScope,
        isDevicePresent = { devId -> lanTopology.snapshot.unifiedDevices.any { it.id == devId } },
        onSnapshotChanged = { nextProjects ->
            mutateAndPublish { projectsByDeviceInternal = nextProjects }
        },
    )

    internal val sessionMetaMutations: SessionMetaMutationCoordinator = SessionMetaMutationCoordinator(
        captureLifecycle = { devId -> projectMutations.captureLifecycle(devId) },
        isLifecycleCurrent = { lifecycle -> projectMutations.isLifecycleCurrent(lifecycle) },
        getMergeState = { synchronized(lock) { mergeStateInternal } },
        setMergeState = { next -> mutateAndPublish { mergeStateInternal = next } },
        activeConversationTarget = { activeConversationTargetProvider() },
        getActiveSession = { getActiveSessionProvider() },
        setActiveSession = { next -> setActiveSessionHandler(next) },
        onSliceMutated = { devId -> scheduleSlicePersist(devId) },
    )

    init {
        val accountSub = accountSession.onAccountScopeChanged { transition ->
            val rotated = synchronized(lock) {
                if (transition.snapshot.accountEpoch > lastAccountEpoch) {
                    lastAccountEpoch = transition.snapshot.accountEpoch
                    true
                } else {
                    false
                }
            }
            if (rotated) {
                resetForAccountScopeRotation(
                    nextScopeKey = transition.snapshot.accountScopeKey
                        ?: if (transition.snapshot.isLanMode) LAN_ONLY_CACHE_SCOPE else DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE,
                )
            }
        }
        appScope.onAbort {
            accountSub()
            workspaceSync.stopControlWatch()
            devicesPersistSlot.clear()
            offlineSlicePersistSlots.disposeAll()
            deviceWatchUnsupported.clear()
            snapshotHub.close()
            eventHub.close()
        }
    }

    // ── Public Observable State & Watchers ──

    public val snapshot: WorkspaceSyncSnapshot get() = currentSnapshot
    public val activeWatcherCount: Int get() = snapshotHub.activeCount + eventHub.activeCount
    public val isControlWatchActive: Boolean get() = workspaceSync.isControlWatchActive

    public fun watch(
        scope: Scope,
        emitCurrent: Boolean = false,
        onChange: (WorkspaceSyncSnapshot) -> Unit,
    ): Disposable = snapshotHub.watch(scope, if (emitCurrent) currentSnapshot else null, onChange)

    public fun watchEvents(
        scope: Scope,
        onEvent: (WorkspaceSyncEvent) -> Unit,
    ): Disposable = eventHub.watch(scope, null, onEvent)

    public fun setSuspendedProvider(provider: () -> Boolean) {
        suspendedProvider = provider
    }

    public fun setForegroundProvider(provider: () -> Boolean) {
        foregroundProvider = provider
    }

    public fun setKeepSessionWatchersAliveProvider(provider: () -> Boolean) {
        keepWatchersAliveProvider = provider
    }

    public fun setActiveSessionHooks(
        targetProvider: () -> SessionTargetKey?,
        getActiveSession: () -> AapSession?,
        setActiveSession: (AapSession?) -> Unit,
    ) {
        activeConversationTargetProvider = targetProvider
        getActiveSessionProvider = getActiveSession
        setActiveSessionHandler = setActiveSession
    }

    internal fun isSuspended(): Boolean = suspendedProvider()
    internal fun isForegrounded(): Boolean = foregroundProvider()
    internal fun shouldKeepSessionWatchersAlive(): Boolean = keepWatchersAliveProvider()
    internal fun activeAccountScope(): Scope = accountSession.currentAccountScope ?: appScope

    public fun currentProjectAccountScope(): String {
        val snap = accountSession.snapshot
        val scopeKey = snap.accountScopeKey
        return when {
            snap.isLanMode -> LAN_ONLY_CACHE_SCOPE
            !scopeKey.isNullOrBlank() -> scopeKey
            else -> DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE
        }
    }

    public fun currentDeviceScope(deviceId: String): Scope? = deviceTopology.deviceScope(deviceId)

    public fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean {
        val lanSnap = lanTopology.snapshot
        val kind = when {
            lanSnap.isLanDirectDevice(device.id) -> DeviceTrustConnectionKind.LanDirect
            lanSnap.isLanRelayedDevice(device.id) -> DeviceTrustConnectionKind.LanRelayed
            else -> DeviceTrustConnectionKind.Cloud
        }
        val lanDirectRevoked = lanSnap.lanRuntimeById[device.id]?.status == LanPeerConnectionStatus.REVOKED
        val relayHostAccessible = lanSnap.lanRelayedPeers.firstOrNull { it.peerDeviceId == device.id }?.relayHostOnline ?: true
        return deviceTrust.isAccessible(
            device = device,
            connectionKind = kind,
            lanDirectRevoked = lanDirectRevoked,
            lanRelayHostAccessible = relayHostAccessible,
        )
    }

    // ── Account Rotation, Cache Hydration & Atomic State Mutations ──

    public fun bindAccountCache(accountScopeKey: String, cache: LocalCache) {
        onCacheBound?.invoke(cache)
        projectsStore.switchAccount(accountScopeKey)
        mutateAndPublish { projectsByDeviceInternal = projectsStore.snapshotMap() }
    }

    public fun resetForAccountScopeRotation(nextScopeKey: String = currentProjectAccountScope()) {
        workspaceSync.stopControlWatch()
        devicesPersistSlot.clear()
        offlineSlicePersistSlots.disposeAll()
        deviceWatchUnsupported.clear()
        cacheFactory?.invoke(nextScopeKey)?.let { onCacheBound?.invoke(it) }
        projectsStore.switchAccount(nextScopeKey)
        sessionMetaMutations.resetAll()
        mutateAndPublish {
            mergeStateInternal = SessionMerge.createState()
            projectsByDeviceInternal = projectsStore.snapshotMap()
            sortModeByDeviceInternal = emptyMap()
            deviceInfoByIdInternal = emptyMap()
            deviceUsageSupportedAgentsInternal = emptyMap()
            deviceAgentMetadataLoadedInternal = emptySet()
            encryptedConnectionErrorByDeviceInternal = emptyMap()
            devicesLoadedInternal = false
            devicesErrorInternal = null
            lastErrorInternal = null
        }
    }

    public fun hydrateCachedSessions(slices: Map<String, DeviceSessionSlicePayload>) {
        mutateAndPublish { mergeStateInternal = SessionMerge.createState(slices) }
    }

    public fun applyDebugPreviewState(
        devicesLoaded: Boolean,
        projectsByDevice: Map<String, List<SidebarProjectInput>>,
        mergeState: SessionMergeState,
    ) {
        projectsStore.replaceAllForDebugDemo(projectsByDevice)
        sessionMetaMutations.resetAll()
        mutateAndPublish {
            devicesLoadedInternal = devicesLoaded
            devicesErrorInternal = null
            lastErrorInternal = null
            projectsByDeviceInternal = projectsStore.snapshotMap()
            mergeStateInternal = mergeState
        }
    }

    public fun setDevicesLoaded(loaded: Boolean, error: String? = null) {
        mutateAndPublish {
            devicesLoadedInternal = loaded
            devicesErrorInternal = error
        }
    }

    public fun setDevicesError(error: String?) {
        mutateAndPublish { devicesErrorInternal = error }
    }

    public fun setLastError(error: String?) {
        mutateAndPublish { lastErrorInternal = error }
    }

    public fun setEncryptedConnectionError(deviceId: String, message: String?) {
        mutateAndPublish {
            encryptedConnectionErrorByDeviceInternal = if (message == null) {
                encryptedConnectionErrorByDeviceInternal - deviceId
            } else {
                encryptedConnectionErrorByDeviceInternal + (deviceId to message)
            }
        }
    }

    public fun replaceEncryptedConnectionErrors(next: Map<String, String>) {
        mutateAndPublish { encryptedConnectionErrorByDeviceInternal = next }
    }

    public fun replaceDeviceInfoMap(next: Map<String, CachedDeviceInfoState>) {
        mutateAndPublish { deviceInfoByIdInternal = next }
    }

    public fun patchDeviceInfo(
        deviceId: String,
        transform: (CachedDeviceInfoState?) -> CachedDeviceInfoState?,
    ) {
        mutateAndPublish {
            val next = transform(deviceInfoByIdInternal[deviceId])
            deviceInfoByIdInternal = if (next == null) {
                deviceInfoByIdInternal - deviceId
            } else {
                deviceInfoByIdInternal + (deviceId to next)
            }
        }
    }

    public fun syncDeviceInfoAppearance(devices: List<ListDevicesResponseDeviceRecord>) {
        mutateAndPublish {
            var nextMap = deviceInfoByIdInternal
            for (dev in devices) {
                val cur = nextMap[dev.id] ?: continue
                val patched = cur.patchAppearance(name = dev.name, hasColorPatch = true, color = dev.color)
                if (patched !== cur) nextMap = nextMap + (dev.id to patched)
            }
            deviceInfoByIdInternal = nextMap
        }
    }

    public fun retainDevices(
        retainedIds: Set<String>,
        downgradedErrors: Map<String, String> = emptyMap(),
    ) {
        projectsStore.retainDevices(currentProjectAccountScope(), retainedIds)
        sessionMetaMutations.retainDevices(retainedIds)
        mutateAndPublish {
            mergeStateInternal = SessionMerge.retainDevices(mergeStateInternal, retainedIds)
            projectsByDeviceInternal = projectsStore.snapshotMap()
            deviceInfoByIdInternal = deviceInfoByIdInternal.filterKeys { it in retainedIds }
            sortModeByDeviceInternal = sortModeByDeviceInternal.filterKeys { it in retainedIds }
            deviceUsageSupportedAgentsInternal = deviceUsageSupportedAgentsInternal.filterKeys { it in retainedIds }
            deviceAgentMetadataLoadedInternal = deviceAgentMetadataLoadedInternal.intersect(retainedIds)
            encryptedConnectionErrorByDeviceInternal =
                encryptedConnectionErrorByDeviceInternal.filterKeys { it in retainedIds } + downgradedErrors
        }
    }

    public fun markDeviceOffline(deviceId: String) {
        sessionMetaMutations.onDeviceDisconnected(deviceId)
        mutateAndPublish {
            encryptedConnectionErrorByDeviceInternal = encryptedConnectionErrorByDeviceInternal - deviceId
            deviceInfoByIdInternal[deviceId]?.let { existing ->
                deviceInfoByIdInternal = deviceInfoByIdInternal + (deviceId to existing.clearError())
            }
            mergeStateInternal = SessionMerge.markDeviceOffline(mergeStateInternal, deviceId)
        }
    }

    public fun clearDeviceState(deviceId: String) {
        projectsStore.removeDevice(currentProjectAccountScope(), deviceId)
        sessionMetaMutations.onDeviceRemoved(deviceId)
        mutateAndPublish {
            deviceInfoByIdInternal = deviceInfoByIdInternal - deviceId
            deviceUsageSupportedAgentsInternal = deviceUsageSupportedAgentsInternal - deviceId
            deviceAgentMetadataLoadedInternal = deviceAgentMetadataLoadedInternal - deviceId
            projectsByDeviceInternal = projectsStore.snapshotMap()
            sortModeByDeviceInternal = sortModeByDeviceInternal - deviceId
            encryptedConnectionErrorByDeviceInternal = encryptedConnectionErrorByDeviceInternal - deviceId
            mergeStateInternal = SessionMerge.removeDevice(mergeStateInternal, deviceId)
        }
        removeSessionSliceAsync(deviceId)
    }

    public fun onDeviceDisconnected(deviceId: String) {
        sessionMetaMutations.onDeviceDisconnected(deviceId)
    }

    public fun recordActiveSessionWatchUpdate(
        deviceId: String,
        previous: AapSession?,
        next: AapSession,
        isSnapshot: Boolean,
    ) {
        sessionMetaMutations.recordActiveSessionWatchUpdate(
            deviceId = deviceId,
            previous = previous,
            next = next,
            isSnapshot = isSnapshot,
        )
    }

    public fun prependSession(
        deviceId: String,
        session: AapSession,
        previewTitle: String? = null,
    ) {
        val summary = SessionMerge.fromAapSession(deviceId, session)
        mutateAndPublish {
            mergeStateInternal = SessionMerge.prependSession(mergeStateInternal, summary, previewTitle = previewTitle)
        }
        scheduleSlicePersist(deviceId)
    }

    public fun clearMergeState() {
        mutateAndPublish { mergeStateInternal = SessionMerge.createState() }
    }

    public fun subscriptionUsageSupported(deviceId: String, agentId: String): Boolean? {
        val snap = currentSnapshot
        if (deviceId !in snap.deviceAgentMetadataLoaded) return null
        return snap.deviceUsageSupportedAgents[deviceId]?.contains(agentId) == true
    }

    public fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) {
        val supported = agents.filter { it.usageSupported }.mapTo(LinkedHashSet()) { it.agentId }
        mutateAndPublish {
            if (deviceUsageSupportedAgentsInternal[deviceId] != supported) {
                deviceUsageSupportedAgentsInternal = deviceUsageSupportedAgentsInternal + (deviceId to supported)
            }
            if (deviceId !in deviceAgentMetadataLoadedInternal) {
                deviceAgentMetadataLoadedInternal = deviceAgentMetadataLoadedInternal + deviceId
            }
        }
        syncDynamicAgentIcons(deviceId, agents)
    }

    public fun recordAgentUsageSupport(deviceId: String, agentId: String, supported: Boolean) {
        mutateAndPublish {
            val current = deviceUsageSupportedAgentsInternal[deviceId].orEmpty()
            val updated = if (supported) current + agentId else current - agentId
            if (updated != current || deviceId !in deviceUsageSupportedAgentsInternal) {
                deviceUsageSupportedAgentsInternal = deviceUsageSupportedAgentsInternal + (deviceId to updated)
            }
            if (deviceId !in deviceAgentMetadataLoadedInternal) {
                deviceAgentMetadataLoadedInternal = deviceAgentMetadataLoadedInternal + deviceId
            }
        }
    }

    public suspend fun ensureAgentUsageCapabilities(deviceId: String) {
        if (isSuspended() || deviceId in currentSnapshot.deviceAgentMetadataLoaded) return
        val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId } ?: return
        if (!isDeviceAccessible(dev)) return
        val boundAccount = activeAccountScope()
        if (boundAccount.isDisposed) return
        try {
            val agents = transport.listDeviceAgents(deviceId)
            if (boundAccount.isDisposed) return
            updateAgentUsageCapabilities(deviceId, agents)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            // Leave unknown on transient error.
        }
    }

    // ── Watcher Controls & Background Pause ──

    public fun stopControlPlaneWatch() {
        workspaceSync.stopControlWatch()
    }

    public fun clearDeviceWatchUnsupported(deviceId: String? = null) {
        if (deviceId == null) deviceWatchUnsupported.clear() else deviceWatchUnsupported.remove(deviceId)
    }

    public fun cancelOfflineSlicePersist(deviceId: String) {
        offlineSlicePersistSlots.dispose(deviceId)
    }

    public fun cancelAllOfflineSlicePersists() {
        offlineSlicePersistSlots.disposeAll()
    }

    public fun disposeDeviceScope(deviceId: String, clearUnsupported: Boolean = false) {
        if (clearUnsupported) deviceWatchUnsupported.remove(deviceId)
        offlineSlicePersistSlots.dispose(deviceId)
        deviceTopology.disposeDeviceScope(deviceId)
    }

    public fun cancelAllDeviceWatchers() {
        offlineSlicePersistSlots.disposeAll()
        deviceTopology.disposeAllDeviceScopes()
    }

    public fun stopDeviceSettingsWatchersOnly() {
        workspaceSync.pauseDeviceSettingsWatchers()
    }

    public fun stopAllWatchLoopsForBackground() {
        workspaceSync.pauseAllWatchLoopsForBackground()
    }

    // ── Control Plane Watch ──

    public fun startControlPlaneSync() {
        val accountScope = activeAccountScope()
        if (accountScope.isDisposed) return
        workspaceSync.controlWatchSlot.replace(
            parent = accountScope,
            name = "control-watch",
        ) { watchScope ->
            val backoff = WatchBackoffController(clock, CONTROL_WATCH_RETRY_POLICY)
            while (watchScope.coroutineScope.isActive && !watchScope.isDisposed && accountSession.isSignedIn) {
                try {
                    transport.watchControlDevices().collect { ev ->
                        if (watchScope.isDisposed) return@collect
                        backoff.reset()
                        mutateAndPublish {
                            lastErrorInternal = null
                            devicesErrorInternal = null
                            devicesLoadedInternal = true
                        }
                        emitEvent(WorkspaceSyncEvent.ControlDevicesEvent(ev))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    if (watchScope.isDisposed) return@replace
                    val msg = UiErrorFormatter.formatUserMessage(err, l10n("无法连接到服务器"))
                    mutateAndPublish {
                        lastErrorInternal = msg
                        devicesErrorInternal = msg
                    }
                    clock.sleep(backoff.nextDelayMs(), scope = watchScope)
                }
            }
        }
        launchOn(accountScope) { refreshAllSessions() }
    }

    // ── Per-Device Scope Watchers (`watch_sessions` + `Device/watch`) ──

    public fun restartWatchersForDevice(deviceId: String) {
        if (isSuspended() || !shouldKeepSessionWatchersAlive()) return
        lanTopology.recomputeUnifiedDevices()
        val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId } ?: return
        if (!isDeviceAccessible(dev)) return
        offlineSlicePersistSlots.dispose(deviceId)
        deviceTopology.replaceDeviceScope(deviceId) ?: return
        val (devScope, slots) = workspaceSync.ensureDeviceSlots(deviceId) ?: return
        startDeviceSessionWatchSlot(deviceId, devScope, slots)
        if (isForegrounded() && deviceId !in deviceWatchUnsupported) {
            startDeviceWatchSlot(deviceId, devScope, slots)
        }
    }

    public fun syncDeviceWatchers(forceRebuild: Boolean = false) {
        if (isSuspended() || !shouldKeepSessionWatchersAlive()) return
        lanTopology.recomputeUnifiedDevices()
        val desired = lanTopology.snapshot.unifiedDevices.filter(::isDeviceAccessible).map { it.id }.toSet()
        for (existingId in deviceTopology.activeDeviceScopeIds) {
            val slots = workspaceSync.deviceSlots(existingId)
            val hasWatch = slots?.sessionWatch?.isActive == true || slots?.deviceWatch?.isActive == true
            if (forceRebuild || (existingId !in desired && hasWatch)) {
                deviceTopology.disposeDeviceScope(existingId)
            } else if (existingId in desired && !isForegrounded()) {
                slots?.deviceWatch?.clear()
            }
        }
        for (deviceId in desired) {
            val (devScope, slots) = workspaceSync.ensureDeviceSlots(deviceId) ?: continue
            if (!slots.sessionWatch.isActive) {
                startDeviceSessionWatchSlot(deviceId, devScope, slots)
            }
            if (isForegrounded() && deviceId !in deviceWatchUnsupported && !slots.deviceWatch.isActive) {
                startDeviceWatchSlot(deviceId, devScope, slots)
            }
        }
    }

    private fun startDeviceSessionWatchSlot(deviceId: String, devScope: Scope, slots: DeviceWatchSlots) {
        slots.sessionWatch.replace(parent = devScope, name = "sessions-watch:$deviceId") { watchScope ->
            runDeviceSessionsWatchLoop(devScope, watchScope, deviceId)
        }
    }

    private fun startDeviceWatchSlot(deviceId: String, devScope: Scope, slots: DeviceWatchSlots) {
        slots.deviceWatch.replace(parent = devScope, name = "device-watch:$deviceId") { watchScope ->
            runDeviceWatchLoop(devScope, watchScope, deviceId)
        }
    }

    private suspend fun runDeviceSessionsWatchLoop(devScope: Scope, watchScope: Scope, deviceId: String) {
        val backoff = WatchBackoffController(clock, SESSIONS_WATCH_RETRY_POLICY)
        while (
            watchScope.coroutineScope.isActive &&
            !watchScope.isDisposed &&
            !devScope.isDisposed &&
            accountSession.snapshot.hasActiveWorkspace &&
            shouldKeepSessionWatchersAlive()
        ) {
            val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }
            if (dev == null || !isDeviceAccessible(dev)) return
            backoff.markStreamStarted()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = transport.openAapSessionsWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (dev.modeHint == "encrypted") {
                    emitEvent(WorkspaceSyncEvent.EncryptedDeviceActivated(deviceId))
                    setEncryptedConnectionError(deviceId, null)
                }
                flow.collect { ev ->
                    if (watchScope.isDisposed || devScope.isDisposed) return@collect
                    backoff.onEventReceived()
                    val changed = sessionMetaMutations.applySessionsWatchEvent(deviceId, ev).changed
                    emitEvent(WorkspaceSyncEvent.SessionWatchEventReceived(deviceId, ev, changed))
                    if (changed) {
                        scheduleSlicePersist(deviceId)
                        emitEvent(WorkspaceSyncEvent.LiveUpdateSyncRequested)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (err is PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        setEncryptedConnectionError(deviceId, err.message)
                    }
                    return
                }
                when (WatchErrorClassifier.classify(err)) {
                    WatchErrorKind.Unsupported, WatchErrorKind.Terminal -> return
                    WatchErrorKind.Retryable -> Unit
                }
                onWarnLog?.invoke("watch_sessions($deviceId) dropped: ${err.message}")
                tunnelId?.let { idToInvalidate ->
                    withContext(ioDispatcher) { transport.invalidateTunnel(deviceId, idToInvalidate) }
                }
            }
            if (watchScope.isDisposed || devScope.isDisposed || !accountSession.snapshot.hasActiveWorkspace || !shouldKeepSessionWatchersAlive()) return
            clock.sleep(backoff.nextDelayMs(), scope = watchScope)
        }
    }

    private suspend fun runDeviceWatchLoop(devScope: Scope, watchScope: Scope, deviceId: String) {
        val backoff = WatchBackoffController(clock, DEVICE_WATCH_RETRY_POLICY)
        while (
            watchScope.coroutineScope.isActive &&
            !watchScope.isDisposed &&
            !devScope.isDisposed &&
            accountSession.snapshot.hasActiveWorkspace &&
            isForegrounded()
        ) {
            val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }
            if (dev == null || !isDeviceAccessible(dev)) return
            backoff.markStreamStarted()
            var tunnelId: String? = null
            val watchToken = projectsStore.beginWatchStream(currentProjectAccountScope(), deviceId)
            try {
                val (openedTunnelId, flow) = transport.openDeviceWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (dev.modeHint == "encrypted") {
                    emitEvent(WorkspaceSyncEvent.EncryptedDeviceActivated(deviceId))
                    setEncryptedConnectionError(deviceId, null)
                }
                flow.collect { ev ->
                    if (watchScope.isDisposed || devScope.isDisposed || !projectsStore.isCurrentDeviceLifecycle(watchToken)) {
                        return@collect
                    }
                    backoff.onEventReceived()
                    when (ev.type) {
                        "snapshot", "projects_updated" -> {
                            ev.projects?.let { list ->
                                val mapped = list.map(SidebarProjectInput::fromRecord)
                                val applied = if (ev.type == "snapshot") {
                                    projectsStore.applyWatchSnapshot(watchToken, mapped)
                                } else {
                                    projectsStore.applyWatchProjectsUpdated(watchToken, mapped)
                                }
                                if (applied) {
                                    mutateAndPublish { projectsByDeviceInternal = projectsStore.snapshotMap() }
                                }
                            }
                            if (ev.type == "snapshot") {
                                ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                                if (accountSession.isSignedIn && !lanTopology.snapshot.isLanDevice(deviceId) && !DeviceSync.isSharedDevice(dev)) {
                                    emitEvent(WorkspaceSyncEvent.RelayedPeersRefreshRequested(deviceId, isLanDirect = false))
                                }
                            }
                        }
                        "settings_updated" -> {
                            ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                            val lanSnap = lanTopology.snapshot
                            if (lanSnap.isLanDirectDevice(deviceId)) {
                                emitEvent(WorkspaceSyncEvent.RelayedPeersRefreshRequested(deviceId, isLanDirect = true))
                            } else if (accountSession.isSignedIn && !lanSnap.isLanDevice(deviceId) && !DeviceSync.isSharedDevice(dev)) {
                                emitEvent(WorkspaceSyncEvent.RelayedPeersRefreshRequested(deviceId, isLanDirect = false))
                            }
                        }
                        "paired_clients_updated" -> {
                            patchDeviceInfo(deviceId) { (it ?: CachedDeviceInfoState()).bumpPairedClients() }
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (err is PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        patchDeviceInfo(deviceId) { (it ?: CachedDeviceInfoState()).withError(err.code.wire, err.message) }
                        setEncryptedConnectionError(deviceId, err.message)
                    }
                    return
                }
                when (WatchErrorClassifier.classify(err)) {
                    WatchErrorKind.Unsupported -> {
                        deviceWatchUnsupported.add(deviceId)
                        onInfoLog?.invoke("Device/watch($deviceId) not supported by older Connector; using fallback polling")
                        return
                    }
                    WatchErrorKind.Terminal -> return
                    WatchErrorKind.Retryable -> Unit
                }
                onWarnLog?.invoke("Device/watch($deviceId) dropped: ${err.message}")
                withContext(ioDispatcher) { transport.invalidateTunnel(deviceId, tunnelId) }
            }
            if (watchScope.isDisposed || devScope.isDisposed || !accountSession.snapshot.hasActiveWorkspace || !isForegrounded()) return
            clock.sleep(backoff.nextDelayMs(), scope = watchScope)
        }
    }

    public suspend fun watchAgentsForDevice(
        deviceId: String,
        onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit,
    ) {
        val boundScope = deviceTopology.deviceScope(deviceId) ?: activeAccountScope()
        val backoff = WatchBackoffController(clock, AGENTS_WATCH_RETRY_POLICY)
        val byId = LinkedHashMap<String, AgentsListResponseAgentInfo>()
        while (!boundScope.isDisposed && accountSession.snapshot.hasActiveWorkspace && isForegrounded()) {
            val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }
            if (dev == null || !isDeviceAccessible(dev)) return
            backoff.markStreamStarted()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = transport.openAgentsWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (boundScope.isDisposed) return
                flow.collect { ev ->
                    if (boundScope.isDisposed) return@collect
                    backoff.onEventReceived()
                    val updated = DeviceSync.applyAgentsWatchEvent(byId, ev)
                    byId.clear()
                    byId.putAll(updated)
                    val list = byId.values.toList()
                    updateAgentUsageCapabilities(deviceId, list)
                    patchDeviceInfo(deviceId) { existing -> existing?.syncAgentInfos(list) }
                    onAgentsUpdated(list)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (boundScope.isDisposed) return
                if (err is PairingException || WatchErrorClassifier.classify(err) != WatchErrorKind.Retryable) return
                tunnelId?.let { idToInvalidate ->
                    withContext(ioDispatcher) { transport.invalidateTunnel(deviceId, idToInvalidate) }
                }
            }
            if (boundScope.isDisposed || !accountSession.snapshot.hasActiveWorkspace || !isForegrounded()) return
            clock.sleep(backoff.nextDelayMs(), scope = boundScope)
        }
    }

    // ── Debounced Persistence ──

    public fun scheduleDevicesPersist(snapshot: List<ListDevicesResponseDeviceRecord>) {
        val accountScope = activeAccountScope()
        if (accountScope.isDisposed) return
        devicesPersistSlot.replace(parent = accountScope, name = "devices-persist") { persistScope ->
            clock.sleep(devicesPersistDebounceMs, scope = persistScope)
            if (persistScope.isDisposed || accountScope.isDisposed) return@replace
            withContext(ioDispatcher) { transport.saveCachedDevices(snapshot) }
        }
    }

    public fun scheduleSlicePersist(deviceId: String) {
        val activePair = workspaceSync.ensureDeviceSlots(deviceId)
        if (activePair != null) {
            offlineSlicePersistSlots.dispose(deviceId)
            val (devScope, slots) = activePair
            slots.cacheSave.replace(parent = devScope, name = "cache-save:$deviceId") { saveScope ->
                clock.sleep(slicePersistDebounceMs, scope = saveScope)
                if (saveScope.isDisposed || devScope.isDisposed) return@replace
                val slice = currentSnapshot.mergeState.byDevice[deviceId] ?: return@replace
                withContext(ioDispatcher) {
                    transport.saveCachedSessionSlice(
                        deviceId,
                        DeviceSessionSlicePayload(projects = slice.projects, sessions = slice.sessions),
                    )
                }
            }
            return
        }
        val accountScope = activeAccountScope()
        if (accountScope.isDisposed) return
        offlineSlicePersistSlots.launch(
            key = deviceId,
            parent = accountScope,
            name = "offline-cache-save:$deviceId",
        ) { saveScope ->
            clock.sleep(slicePersistDebounceMs, scope = saveScope)
            if (saveScope.isDisposed || accountScope.isDisposed) return@launch
            val slice = currentSnapshot.mergeState.byDevice[deviceId] ?: return@launch
            withContext(ioDispatcher) {
                transport.saveCachedSessionSlice(
                    deviceId,
                    DeviceSessionSlicePayload(projects = slice.projects, sessions = slice.sessions),
                )
            }
        }
    }

    public fun removeSessionSliceAsync(deviceId: String) {
        if (appScope.isDisposed) return
        try {
            appScope.launch(ioDispatcher) { transport.removeCachedSessionSlice(deviceId) }
        } catch (_: ScopeDisposedException) {
            // App scope disposed; ignore safely.
        }
    }

    // ── Internal Snapshot & Launch Helpers (shared with `WorkspaceSyncRefreshes.kt` & `WorkspaceSyncMutations.kt`) ──

    internal inline fun mutateAndPublish(crossinline block: () -> Unit): WorkspaceSyncSnapshot {
        val next = synchronized(lock) {
            block()
            revisionInternal += 1L
            WorkspaceSyncSnapshot(
                mergeState = mergeStateInternal,
                projectsByDevice = projectsByDeviceInternal,
                sortModeByDevice = sortModeByDeviceInternal,
                deviceInfoById = deviceInfoByIdInternal,
                deviceUsageSupportedAgents = deviceUsageSupportedAgentsInternal,
                deviceAgentMetadataLoaded = deviceAgentMetadataLoadedInternal,
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDeviceInternal,
                devicesLoaded = devicesLoadedInternal,
                devicesError = devicesErrorInternal,
                lastError = lastErrorInternal,
                revision = revisionInternal,
            ).also { currentSnapshot = it }
        }
        snapshotHub.emit(next)
        return next
    }

    internal fun emitEvent(event: WorkspaceSyncEvent) {
        eventHub.emit(event)
    }

    internal fun syncProjectsSnapshotFromStore() {
        mutateAndPublish { projectsByDeviceInternal = projectsStore.snapshotMap() }
    }

    internal fun patchDeviceInfoAndSortMode(
        deviceId: String,
        sortMode: SessionSortMode,
        transform: (CachedDeviceInfoState?) -> CachedDeviceInfoState,
    ) {
        mutateAndPublish {
            deviceInfoByIdInternal = deviceInfoByIdInternal + (deviceId to transform(deviceInfoByIdInternal[deviceId]))
            sortModeByDeviceInternal = sortModeByDeviceInternal + (deviceId to sortMode)
        }
    }

    internal fun logWarn(message: String) {
        onWarnLog?.invoke(message)
    }

    internal fun setSortModeState(deviceId: String, mode: SessionSortMode) {
        mutateAndPublish { sortModeByDeviceInternal = sortModeByDeviceInternal + (deviceId to mode) }
    }

    internal fun patchMergeState(transform: (SessionMergeState) -> SessionMergeState) {
        mutateAndPublish { mergeStateInternal = transform(mergeStateInternal) }
    }

    internal fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit): Job? {
        if (scope.isDisposed) return null
        return try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    public companion object {
        public const val LAN_ONLY_CACHE_SCOPE: String = "__lan__"
        private const val SLICE_PERSIST_DEBOUNCE_MS = 600L
        private const val DEVICES_PERSIST_DEBOUNCE_MS = 250L
        private val CONTROL_WATCH_RETRY_POLICY = WatchRetryPolicy(
            initialBackoffMs = 1_500L,
            maxBackoffMs = 20_000L,
            healthyResetMs = 0L,
            maxJitterMs = 0L,
        )
        private val SESSIONS_WATCH_RETRY_POLICY = WatchRetryPolicy.SessionsWatch.copy(maxJitterMs = 0L)
        private val DEVICE_WATCH_RETRY_POLICY = WatchRetryPolicy.DeviceWatch.copy(maxJitterMs = 0L)
        private val AGENTS_WATCH_RETRY_POLICY = WatchRetryPolicy(
            initialBackoffMs = 2_000L,
            maxBackoffMs = 15_000L,
            healthyResetMs = 10_000L,
            maxJitterMs = 0L,
        )
    }
}
