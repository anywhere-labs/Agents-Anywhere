package dev.agentsanywhere.v3.sync

import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceError
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.scope.ScopedKeyedRegistry
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.DeviceWatchSlots
import dev.agentsanywhere.v3.core.sync.WatchBackoffController
import dev.agentsanywhere.v3.core.sync.WatchErrorClassifier
import dev.agentsanywhere.v3.core.sync.WatchErrorKind
import dev.agentsanywhere.v3.core.sync.WatchRetryPolicy
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.concurrent.ConcurrentHashMap

/**
 * Orchestrates control-plane device watching, per-device live streams (`watch_sessions`,
 * `Device/watch`, `Agents/watch`), debounced device/slice cache persistence, project/session
 * refreshes, and device appearance/telemetry updates.
 *
 * Single authoritative `device:$deviceId` Scope ownership (1:1 iOS `AppModel+ScopedSync`):
 * - NEVER forks its own `device:$deviceId` scopes; mounts `sessionWatch`, `deviceWatch`, and
 *   `cacheSave` directly onto the authoritative per-device [Scope] owned by
 *   `DeviceTopologyService` via `WorkspaceSyncService.ensureDeviceSlots(deviceId)`.
 * - Offline, removed, untrusted, route-switched (Cloud <-> LAN), or rebuilt devices tear down
 *   watchers, pending slice writes, and mounted `CordisRpcPlugins` RPCs atomically in ONE disposal.
 * - Background pause (`stopDeviceSettingsWatchersOnly` / `stopAllWatchLoopsForBackground`) cancels
 *   ONLY watch child slots while preserving queued/in-flight `cacheSave` disk writes.
 */
internal class WorkspaceSyncController(
    private val host: WorkspaceSyncHost,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val nowMs: (() -> Long)? = null,
    private val slicePersistDebounceMs: Long = SLICE_PERSIST_DEBOUNCE_MS,
    private val devicesPersistDebounceMs: Long = DEVICES_PERSIST_DEBOUNCE_MS,
) {
    private val deviceWatchUnsupported = ConcurrentHashMap.newKeySet<String>()
    private val devicesPersistSlot = ScopedTaskSlot()
    private val offlineSlicePersistSlots = ScopedKeyedRegistry<String>()

    private val retryClock: ClockService
        get() {
            val baseClock = host.workspaceSyncService.clock
            val customNow = nowMs ?: return baseClock
            return object : ClockService {
                override fun nowMs(): Long = customNow()
                override fun monotonicMs(): Long = customNow()
                override suspend fun sleep(ms: Long, scope: Scope?) = baseClock.sleep(ms, scope)
            }
        }

    val isControlWatchActive: Boolean
        get() = host.workspaceSyncService.isControlWatchActive

    fun currentDeviceScope(deviceId: String): Scope? =
        host.deviceTopologyService.deviceScope(deviceId)

    fun onAccountScopeReset() {
        host.workspaceSyncService.stopControlWatch()
        devicesPersistSlot.clear()
        offlineSlicePersistSlots.disposeAll()
        deviceWatchUnsupported.clear()
    }

    fun stopControlPlaneWatch() {
        host.workspaceSyncService.stopControlWatch()
    }

    fun clearDeviceWatchUnsupported(deviceId: String? = null) {
        if (deviceId == null) {
            deviceWatchUnsupported.clear()
        } else {
            deviceWatchUnsupported.remove(deviceId)
        }
    }

    fun cancelOfflineSlicePersist(deviceId: String) {
        offlineSlicePersistSlots.dispose(deviceId)
    }

    fun cancelAllOfflineSlicePersists() {
        offlineSlicePersistSlots.disposeAll()
    }

    /** Stops low-priority `Device/watch` loops in background while keeping live session streams & persists active. */
    fun stopDeviceSettingsWatchersOnly() {
        host.workspaceSyncService.pauseDeviceSettingsWatchers()
    }

    /** Stops both `Device/watch` and `watch_sessions` loops in background without cancelling queued slice persists. */
    fun stopAllWatchLoopsForBackground() {
        host.workspaceSyncService.pauseAllWatchLoopsForBackground()
    }

    // ── Control Plane Watch ──

    fun startControlPlaneSync() {
        val accountScope = host.accountScope()
        if (accountScope.isDisposed) return
        host.workspaceSyncService.controlWatchSlot.replace(
            parent = accountScope,
            name = "control-watch",
        ) { watchScope ->
            val backoff = WatchBackoffController(retryClock, CONTROL_WATCH_RETRY_POLICY)
            while (watchScope.coroutineScope.isActive && !watchScope.isDisposed && host.isSignedIn) {
                try {
                    host.watchControlDevices().collect { ev ->
                        if (watchScope.isDisposed) return@collect
                        backoff.reset()
                        host.lastError = null
                        host.devicesError = null
                        host.devicesLoaded = true
                        host.applyDeviceEvent(ev)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    if (watchScope.isDisposed) return@replace
                    val msg = UiErrorFormatter.formatUserMessage(err, "无法连接到服务器")
                    host.lastError = msg
                    host.devicesError = msg
                    retryClock.sleep(backoff.nextDelayMs(), scope = watchScope)
                }
            }
        }
        launchOn(accountScope) { refreshAllSessions() }
    }

    // ── Per-Device Scope Watchers (`watch_sessions` + `Device/watch`) ──

    fun restartWatchersForDevice(deviceId: String) {
        if (host.debugDemoActive || !host.shouldKeepSessionWatchersAlive) return
        val dev = host.devices.firstOrNull { it.id == deviceId } ?: return
        if (!host.isDeviceAccessible(dev)) return
        offlineSlicePersistSlots.dispose(deviceId)
        host.deviceTopologyService.replaceDeviceScope(deviceId) ?: return
        val (devScope, slots) = host.workspaceSyncService.ensureDeviceSlots(deviceId) ?: return
        startDeviceSessionWatchSlot(deviceId, devScope, slots)
        if (host.isAppForegrounded && deviceId !in deviceWatchUnsupported) {
            startDeviceWatchSlot(deviceId, devScope, slots)
        }
    }

    fun syncDeviceWatchers(forceRebuild: Boolean) {
        if (host.debugDemoActive || !host.shouldKeepSessionWatchersAlive) return
        val desired = host.devices.filter(host::isDeviceAccessible).map { it.id }.toSet()
        for (existingId in host.deviceTopologyService.activeDeviceScopeIds) {
            val slots = host.workspaceSyncService.deviceSlots(existingId)
            val hasWatch = slots?.sessionWatch?.isActive == true || slots?.deviceWatch?.isActive == true
            if (forceRebuild || (existingId !in desired && hasWatch)) {
                host.deviceTopologyService.disposeDeviceScope(existingId)
            } else if (existingId in desired && !host.isAppForegrounded) {
                slots?.deviceWatch?.clear()
            }
        }
        for (deviceId in desired) {
            val (devScope, slots) = host.workspaceSyncService.ensureDeviceSlots(deviceId) ?: continue
            if (!slots.sessionWatch.isActive) {
                startDeviceSessionWatchSlot(deviceId, devScope, slots)
            }
            if (host.isAppForegrounded && deviceId !in deviceWatchUnsupported && !slots.deviceWatch.isActive) {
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
        val backoff = WatchBackoffController(retryClock, SESSIONS_WATCH_RETRY_POLICY)
        while (
            watchScope.coroutineScope.isActive &&
            !watchScope.isDisposed &&
            !devScope.isDisposed &&
            host.canEnterWorkspace &&
            host.shouldKeepSessionWatchersAlive
        ) {
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev == null || !host.isDeviceAccessible(dev)) return
            backoff.markStreamStarted()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = host.openAapSessionsWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (dev.modeHint == "encrypted") {
                    host.markEncryptedDeviceActivated(deviceId)
                    host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice - deviceId
                }
                flow.collect { ev ->
                    if (watchScope.isDisposed || devScope.isDisposed) return@collect
                    backoff.onEventReceived()
                    host.observeWatchSessionNotification(deviceId, ev)
                    if (host.applySessionsWatchEvent(deviceId, ev)) {
                        scheduleSlicePersist(deviceId)
                        host.syncLiveUpdateFromMerged()
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (err is PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice + (deviceId to err.message)
                    }
                    return
                }
                when (WatchErrorClassifier.classify(err)) {
                    WatchErrorKind.Unsupported, WatchErrorKind.Terminal -> return
                    WatchErrorKind.Retryable -> Unit
                }
                host.logWarn("watch_sessions($deviceId) dropped: ${err.message}")
                tunnelId?.let { idToInvalidate ->
                    withContext(ioDispatcher) { host.invalidateTunnel(deviceId, idToInvalidate) }
                }
            }
            if (watchScope.isDisposed || devScope.isDisposed || !host.canEnterWorkspace || !host.shouldKeepSessionWatchersAlive) return
            retryClock.sleep(backoff.nextDelayMs(), scope = watchScope)
        }
    }

    /**
     * Live `aa.v3.Device/watch` stream per accessible online device (PR #1046):
     * - `snapshot` / `projects_updated`: refreshes persistent projects.
     * - `snapshot` / `settings_updated`: patches `deviceInfoById`, `sortModeByDevice`, authoritative
     *   device name/color, `trustStore` name hint, WebViews, and Live Updates.
     * - `paired_clients_updated`: bumps `pairedClientsRevision`.
     * - Legacy Connector `method_not_found`: exits gracefully without busy-looping.
     */
    private suspend fun runDeviceWatchLoop(devScope: Scope, watchScope: Scope, deviceId: String) {
        val backoff = WatchBackoffController(retryClock, DEVICE_WATCH_RETRY_POLICY)
        while (
            watchScope.coroutineScope.isActive &&
            !watchScope.isDisposed &&
            !devScope.isDisposed &&
            host.canEnterWorkspace &&
            host.isAppForegrounded
        ) {
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev == null || !host.isDeviceAccessible(dev)) return
            backoff.markStreamStarted()
            var tunnelId: String? = null
            val watchToken = host.beginProjectsWatchStream(deviceId)
            try {
                val (openedTunnelId, flow) = host.openDeviceWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (dev.modeHint == "encrypted") {
                    host.markEncryptedDeviceActivated(deviceId)
                    host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice - deviceId
                }
                flow.collect { ev ->
                    if (watchScope.isDisposed || devScope.isDisposed || !host.isProjectsWatchCurrent(watchToken)) return@collect
                    backoff.onEventReceived()
                    when (ev.type) {
                        "snapshot", "projects_updated" -> {
                            ev.projects?.let { list ->
                                val mapped = list.map(SidebarProjectInput::fromRecord)
                                val applied = if (ev.type == "snapshot") {
                                    host.applyProjectsWatchSnapshot(watchToken, mapped)
                                } else {
                                    host.applyProjectsWatchUpdated(watchToken, mapped)
                                }
                                if (applied) {
                                    host.projectsByDevice = host.snapshotProjectsByDevice()
                                }
                            }
                            if (ev.type == "snapshot") {
                                ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                                if (host.isSignedInCloud && !host.isLanDevice(deviceId) && !host.isSharedDevice(deviceId)) {
                                    launchOn(devScope) { host.refreshCloudRelayedPeers(deviceId) }
                                }
                            }
                        }
                        "settings_updated" -> {
                            ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                            if (host.isLanDirectDevice(deviceId)) {
                                launchOn(devScope) { host.refreshLanJumpPeers(deviceId) }
                            } else if (host.isSignedInCloud && !host.isLanDevice(deviceId) && !host.isSharedDevice(deviceId)) {
                                launchOn(devScope) { host.refreshCloudRelayedPeers(deviceId) }
                            }
                        }
                        "paired_clients_updated" -> {
                            val current = host.deviceInfoById[deviceId] ?: CachedDeviceInfoState()
                            host.deviceInfoById = host.deviceInfoById + (deviceId to current.bumpPairedClients())
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (watchScope.isDisposed || devScope.isDisposed) return
                if (err is PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        val current = host.deviceInfoById[deviceId] ?: CachedDeviceInfoState()
                        host.deviceInfoById = host.deviceInfoById + (deviceId to current.withError(err.code.wire, err.message))
                        host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice + (deviceId to err.message)
                    }
                    return
                }
                when (WatchErrorClassifier.classify(err)) {
                    WatchErrorKind.Unsupported -> {
                        deviceWatchUnsupported.add(deviceId)
                        host.logInfo("Device/watch($deviceId) not supported by older Connector; using fallback polling")
                        return
                    }
                    WatchErrorKind.Terminal -> return
                    WatchErrorKind.Retryable -> Unit
                }
                host.logWarn("Device/watch($deviceId) dropped: ${err.message}")
                withContext(ioDispatcher) { host.invalidateTunnel(deviceId, tunnelId) }
            }
            if (watchScope.isDisposed || devScope.isDisposed || !host.canEnterWorkspace || !host.isAppForegrounded) return
            retryClock.sleep(backoff.nextDelayMs(), scope = watchScope)
        }
    }

    private fun applyLiveDeviceInfo(deviceId: String, info: DeviceWatchEventDeviceInfo) {
        val currentDev = host.devices.firstOrNull { it.id == deviceId }
        val prevInfo = host.deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        val patchedInfo = prevInfo.patchFromDeviceInfo(info, fallbackMode = currentDev?.modeHint)
        if (patchedInfo !== prevInfo) {
            host.deviceInfoById = host.deviceInfoById + (deviceId to patchedInfo)
        }
        host.sortModeByDevice = host.sortModeByDevice + (deviceId to SessionSortMode.fromWire(info.settings.sortMode))

        val nextName = info.settings.deviceName?.trim()?.takeIf { it.isNotEmpty() }
            ?: info.deviceName.trim().takeIf { it.isNotEmpty() }
        val nextColor = DeviceSync.normalizeDeviceColor(info.deviceColor ?: info.settings.deviceColor)

        if (host.isLanDirectDevice(deviceId)) {
            val remoteEndpoints = info.lanEndpoints?.map(LanEndpoint::fromGenerated)
            host.updateLanDirectPeerAppearance(
                peerDeviceId = deviceId,
                name = nextName,
                hasColorPatch = true,
                color = nextColor,
                endpoints = remoteEndpoints,
            )
            val prevRuntime = host.lanRuntimeById[deviceId]
            val relayFlag = info.lanRelayEnabled
            if (relayFlag != null && prevRuntime != null && prevRuntime.relayEnabled != relayFlag) {
                host.lanRuntimeById = host.lanRuntimeById + (deviceId to prevRuntime.copy(relayEnabled = relayFlag))
                launchOn(host.accountScope()) { host.refreshLanJumpPeers(deviceId) }
            }
            host.recomputeUnifiedDevices(notifyWebViews = true)
            return
        }

        if (host.isLanRelayedDevice(deviceId)) {
            val patchedLanMap = host.lanRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(name = nextName ?: item.name, deviceColor = nextColor)
                }
            }
            val patchedCloudMap = host.cloudRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(name = nextName ?: item.name, deviceColor = nextColor)
                }
            }
            if (patchedLanMap != host.lanRelayedByHost || patchedCloudMap != host.cloudRelayedByHost) {
                host.lanRelayedByHost = patchedLanMap
                host.cloudRelayedByHost = patchedCloudMap
                host.recomputeUnifiedDevices(notifyWebViews = true)
            }
            return
        }

        var appearanceChanged = false
        if (currentDev != null) {
            val resolvedName = nextName ?: currentDev.name
            val colorChanged = DeviceSync.normalizeDeviceColor(currentDev.color) != nextColor
            val nameChanged = currentDev.name != resolvedName
            if (nameChanged || colorChanged) {
                appearanceChanged = true
                host.cloudDevices = host.cloudDevices.map { d ->
                    if (d.id == deviceId) d.copy(name = resolvedName, color = nextColor) else d
                }
                host.recomputeUnifiedDevices(notifyWebViews = false)
                scheduleDevicesPersist(host.cloudDevices)
            }
        }
        if (nextName != null) {
            host.updateTrustNameHintAsync(deviceId, nextName)
        }
        if (appearanceChanged) {
            host.pushDevicesToActiveWebViews()
            host.refreshLiveUpdatesForDeviceChange()
        }
        // If `Device/watch` reports a protection mode flip before `Control/watch_devices` upsert arrives,
        // apply the exact same lifecycle transition immediately so E2EE downgrade/upgrade never lags.
        val reportedMode = info.mode?.trim()?.takeIf { it == "normal" || it == "encrypted" }
        val latestDev = host.cloudDevices.firstOrNull { it.id == deviceId }
        if (reportedMode != null && latestDev != null && latestDev.modeHint != reportedMode) {
            host.applyDeviceUpsert(latestDev.copy(modeHint = reportedMode))
        }
    }

    /**
     * Subscribes to `aa.v3.Agents/watch` for [deviceId] (used by `NewSessionScreen` for live available agents).
     * Gracefully exits on older Connectors returning `method_not_found`.
     */
    suspend fun watchAgentsForDevice(
        deviceId: String,
        onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit,
    ) {
        val boundScope = host.deviceTopologyService.deviceScope(deviceId) ?: host.accountScope()
        val backoff = WatchBackoffController(retryClock, AGENTS_WATCH_RETRY_POLICY)
        val byId = LinkedHashMap<String, AgentsListResponseAgentInfo>()
        while (!boundScope.isDisposed && host.canEnterWorkspace && host.isAppForegrounded) {
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev == null || !host.isDeviceAccessible(dev)) return
            backoff.markStreamStarted()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = host.openAgentsWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (boundScope.isDisposed) return
                flow.collect { ev ->
                    if (boundScope.isDisposed) return@collect
                    backoff.onEventReceived()
                    val updated = DeviceSync.applyAgentsWatchEvent(byId, ev)
                    byId.clear()
                    byId.putAll(updated)
                    val list = byId.values.toList()
                    host.updateAgentUsageCapabilities(deviceId, list)
                    host.deviceInfoById[deviceId]?.let { existing ->
                        val synced = existing.syncAgentInfos(list)
                        if (synced !== existing) {
                            host.deviceInfoById = host.deviceInfoById + (deviceId to synced)
                        }
                    }
                    onAgentsUpdated(list)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (boundScope.isDisposed) return
                if (err is PairingException || WatchErrorClassifier.classify(err) != WatchErrorKind.Retryable) {
                    return
                }
                tunnelId?.let { idToInvalidate ->
                    withContext(ioDispatcher) { host.invalidateTunnel(deviceId, idToInvalidate) }
                }
            }
            if (boundScope.isDisposed || !host.canEnterWorkspace || !host.isAppForegrounded) return
            retryClock.sleep(backoff.nextDelayMs(), scope = boundScope)
        }
    }

    // ── Device Appearance & Telemetry Updates ──

    /** Updates device name and/or color (passing `hasColor = true, color = null` clears color) with optimistic sync. */
    suspend fun updateDeviceAppearance(
        deviceId: String,
        name: String? = null,
        hasColor: Boolean = false,
        color: String? = null,
    ) {
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        val trimmedName = name?.trim()?.takeIf { it.isNotEmpty() }
        val normalizedColor = if (hasColor) DeviceSync.normalizeDeviceColor(color) else null
        val dev = host.devices.firstOrNull { it.id == deviceId }
        val isLan = host.isLanDevice(deviceId)
        if (dev != null && host.isDeviceAccessible(dev)) {
            val payload = buildJsonObject {
                if (trimmedName != null) put("device_name", trimmedName)
                if (hasColor) {
                    if (normalizedColor != null) put("device_color", normalizedColor)
                    else put("device_color", JsonNull)
                }
            }
            if (payload.isNotEmpty()) {
                host.invokeDeviceUpdateSettings(deviceId, payload)
            }
        } else if (!isLan) {
            if (trimmedName != null) host.renameControlDevice(deviceId, trimmedName)
            if (hasColor) host.setControlDeviceColor(deviceId, normalizedColor)
        } else {
            throw IllegalStateException("设备当前离线，连接后再修改外观设置。")
        }
        if (boundAccount.isDisposed) return
        if (host.isLanDirectDevice(deviceId)) {
            host.updateLanDirectPeerAppearance(
                peerDeviceId = deviceId,
                name = trimmedName,
                hasColorPatch = hasColor,
                color = normalizedColor,
            )
            host.recomputeUnifiedDevices(notifyWebViews = false)
        } else if (host.isLanRelayedDevice(deviceId)) {
            host.lanRelayedByHost = host.lanRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = trimmedName ?: item.name,
                        deviceColor = if (hasColor) normalizedColor else item.deviceColor,
                    )
                }
            }
            host.cloudRelayedByHost = host.cloudRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = trimmedName ?: item.name,
                        deviceColor = if (hasColor) normalizedColor else item.deviceColor,
                    )
                }
            }
            host.recomputeUnifiedDevices(notifyWebViews = false)
        } else {
            host.cloudDevices = host.cloudDevices.map { d ->
                if (d.id != deviceId) d
                else d.copy(
                    name = trimmedName ?: d.name,
                    color = if (hasColor) normalizedColor else d.color,
                )
            }
            host.recomputeUnifiedDevices(notifyWebViews = false)
            scheduleDevicesPersist(host.cloudDevices)
        }
        host.deviceInfoById[deviceId]?.let { existing ->
            host.deviceInfoById = host.deviceInfoById + (
                deviceId to existing.patchAppearance(
                    name = trimmedName,
                    hasColorPatch = hasColor,
                    color = normalizedColor,
                )
            )
        }
        if (trimmedName != null) {
            host.updateTrustNameHintAsync(deviceId, trimmedName)
        }
        host.pushDevicesToActiveWebViews()
        host.refreshLiveUpdatesForDeviceChange()
    }

    suspend fun refreshDeviceTelemetryInfo(deviceId: String) {
        if (host.debugDemoActive) return
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        val info = host.fetchDeviceInfo(deviceId)
        if (boundAccount.isDisposed) return
        val dev = host.devices.firstOrNull { it.id == deviceId }
        val prev = host.deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        host.deviceInfoById = host.deviceInfoById + (deviceId to prev.patchFromDeviceInfo(info, fallbackMode = dev?.modeHint))
    }

    suspend fun updateDeviceTelemetry(deviceId: String, enabled: Boolean) {
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        val prev = host.deviceInfoById[deviceId]
        val optimistic = (prev ?: CachedDeviceInfoState()).patchTelemetry(telemetryEnabled = enabled)
        host.deviceInfoById = host.deviceInfoById + (deviceId to optimistic)
        if (host.debugDemoActive) return
        try {
            val updated = host.updateDeviceTelemetrySetting(deviceId, enabled)
            if (boundAccount.isDisposed) return
            val current = host.deviceInfoById[deviceId] ?: optimistic
            host.deviceInfoById = host.deviceInfoById + (
                deviceId to current.patchTelemetry(
                    telemetryEnabled = updated.telemetryEnabled ?: enabled,
                    telemetryEnvDisabled = updated.telemetryEnvDisabled,
                )
            )
        } catch (err: Throwable) {
            if (!boundAccount.isDisposed) {
                host.deviceInfoById = if (prev != null) host.deviceInfoById + (deviceId to prev) else host.deviceInfoById - deviceId
            }
            throw err
        }
    }

    // ── Debounced Persistence & Workspace Refreshes ──

    fun scheduleDevicesPersist(snapshot: List<ListDevicesResponseDeviceRecord>) {
        val accountScope = host.accountScope()
        if (accountScope.isDisposed) return
        devicesPersistSlot.replace(parent = accountScope, name = "devices-persist") { persistScope ->
            retryClock.sleep(devicesPersistDebounceMs, scope = persistScope)
            if (persistScope.isDisposed || accountScope.isDisposed) return@replace
            withContext(ioDispatcher) { host.saveCachedDevices(snapshot) }
        }
    }

    fun scheduleSlicePersist(deviceId: String) {
        val activePair = host.workspaceSyncService.ensureDeviceSlots(deviceId)
        if (activePair != null) {
            offlineSlicePersistSlots.dispose(deviceId)
            val (devScope, slots) = activePair
            slots.cacheSave.replace(parent = devScope, name = "cache-save:$deviceId") { saveScope ->
                retryClock.sleep(slicePersistDebounceMs, scope = saveScope)
                if (saveScope.isDisposed || devScope.isDisposed) return@replace
                val slice = host.mergeState.byDevice[deviceId] ?: return@replace
                withContext(ioDispatcher) {
                    host.saveCachedSessionSlice(
                        deviceId,
                        DeviceSessionSlicePayload(projects = slice.projects, sessions = slice.sessions),
                    )
                }
            }
            return
        }
        val accountScope = host.accountScope()
        if (accountScope.isDisposed) return
        offlineSlicePersistSlots.launch(
            key = deviceId,
            parent = accountScope,
            name = "offline-cache-save:$deviceId",
        ) { saveScope ->
            retryClock.sleep(slicePersistDebounceMs, scope = saveScope)
            if (saveScope.isDisposed || accountScope.isDisposed) return@launch
            val slice = host.mergeState.byDevice[deviceId] ?: return@launch
            withContext(ioDispatcher) {
                host.saveCachedSessionSlice(
                    deviceId,
                    DeviceSessionSlicePayload(projects = slice.projects, sessions = slice.sessions),
                )
            }
        }
    }

    fun refreshNow() {
        if (host.debugDemoActive) return
        val accountScope = host.accountScope()
        launchOn(accountScope) {
            if (host.isSignedInCloud) {
                host.clearCloudLanListUnsupported()
                runCatching {
                    val list = host.listControlDevices()
                    if (accountScope.isDisposed) return@launchOn
                    host.devicesLoaded = true
                    host.devicesError = null
                    host.applyDevicesSnapshot(list)
                    refreshAllSessions()
                }.onFailure { err ->
                    if (err is CancellationException) throw err
                    if (!accountScope.isDisposed) {
                        host.devicesError = UiErrorFormatter.formatUserMessage(err, "刷新设备失败")
                    }
                }
            } else {
                host.devicesLoaded = true
                host.devicesError = null
                host.recomputeUnifiedDevices(notifyWebViews = true)
            }
            if (!accountScope.isDisposed) {
                host.connectAllLanDirectPeers(forceRefresh = true)
            }
        }
    }

    suspend fun refreshAllSessions() {
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        if (host.isSignedInCloud) {
            val localE2ee = host.localE2eeDeviceIds()
            try {
                val results = host.listControlSessionsOnce()
                if (boundAccount.isDisposed) return
                for (r in results) {
                    // Never overwrite a device already fed by a live direct `watch_sessions` stream (`e868433ff`),
                    // EXCEPT when a locally pinned E2EE device reports plaintext `ok` (Rule 4 anti-downgrade).
                    if (host.mergeState.hasLiveTunnelSlice(r.deviceId) && !(r.deviceId in localE2ee && r.status == "ok")) continue
                    val payload = r.value?.let { v ->
                        DeviceSessionSlicePayload(
                            projects = v.projects.orEmpty(),
                            sessions = v.sessions.orEmpty().map { s ->
                                MergedSessionSummary(
                                    id = s.id,
                                    title = s.title,
                                    agent = s.agent,
                                    deviceId = s.deviceId,
                                    cwd = s.cwd,
                                    state = s.state,
                                    unread = s.unread == true,
                                    pinned = s.pinned == true,
                                    updatedAt = s.updatedAt,
                                )
                            },
                        )
                    }
                    val merged = MergeDeviceResult(
                        deviceId = r.deviceId,
                        status = r.status,
                        value = payload,
                        error = r.error?.let { MergeDeviceError(it.code, it.message) },
                    )
                    host.mergeState = SessionMerge.applyEvent(host.mergeState, MergeEventSource.CONTROL_PLANE, merged, localE2ee)
                    if (r.status == "ok" && payload != null && r.deviceId !in localE2ee) {
                        scheduleSlicePersist(r.deviceId)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                host.logWarn("Control plane listSessionsOnce failed: ${err.message}")
            }
        }

        if (boundAccount.isDisposed) return
        syncDeviceWatchers(forceRebuild = false)
        refreshAllDeviceProjects()
        host.syncLiveUpdateFromMerged()
    }

    fun refreshAllDeviceProjects() {
        val accountScope = host.accountScope()
        for (dev in host.devices) {
            if (host.isDeviceAccessible(dev)) {
                launchOn(accountScope) { refreshDeviceProjects(dev.id) }
            }
        }
    }

    suspend fun refreshDeviceProjects(deviceId: String) {
        if (host.debugDemoActive) return
        val boundAccount = host.accountScope()
        if (boundAccount.isDisposed) return
        val refreshToken = host.beginProjectsRefresh(deviceId)
        runCatching {
            val resp = host.listDeviceProjects(deviceId)
            if (boundAccount.isDisposed) return
            if (host.commitProjectsRefresh(refreshToken, resp.projects.map(SidebarProjectInput::fromRecord))) {
                host.projectsByDevice = host.snapshotProjectsByDevice()
            }
            val info = runCatching { host.fetchDeviceInfo(deviceId) }.getOrNull()
            if (info != null && !boundAccount.isDisposed && host.isProjectsRefreshCurrent(refreshToken)) {
                val dev = host.devices.firstOrNull { it.id == deviceId }
                val prevInfo = host.deviceInfoById[deviceId] ?: CachedDeviceInfoState()
                host.deviceInfoById = host.deviceInfoById + (deviceId to prevInfo.patchFromDeviceInfo(info, fallbackMode = dev?.modeHint))
                host.sortModeByDevice = host.sortModeByDevice + (deviceId to SessionSortMode.fromWire(info.settings.sortMode))
            }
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

    companion object {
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
