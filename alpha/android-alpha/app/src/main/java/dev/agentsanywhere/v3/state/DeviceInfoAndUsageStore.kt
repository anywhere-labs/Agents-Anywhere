package dev.agentsanywhere.v3.state

import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageEntry
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import io.github.t4wefan.meshcall.CallOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Owns per-device cached metadata (`deviceInfoById`, `sortModeByDevice`), agent usage capabilities
 * (`deviceUsageSupportedAgents`, `deviceAgentMetadataLoaded`), subscription usage store observation,
 * and device appearance / telemetry RPC mutations.
 */
@Stable
class DeviceInfoAndUsageStore(
    private val control: ControlPlaneClient,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val tunnelPool: DeviceTunnelPool
        val subscriptionUsageStore: SubscriptionUsageStore
        val devices: List<ListDevicesResponseDeviceRecord>
        fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean
        fun isLanDevice(deviceId: String): Boolean
        fun onPatchLanDeviceInfoFromWatch(
            deviceId: String,
            info: DeviceWatchEventDeviceInfo,
            nextName: String?,
            nextColor: String?,
        ): Boolean
        fun onPatchLanAppearanceOptimistic(
            deviceId: String,
            trimmedName: String?,
            hasColor: Boolean,
            normalizedColor: String?,
        ): Boolean
        fun onPatchCloudDeviceAppearance(
            deviceId: String,
            name: String?,
            hasColor: Boolean,
            color: String?,
        ): Boolean
        fun onApplyModeFlipFromWatch(deviceId: String, reportedMode: String)
        fun onUpdateTrustNameHintAsync(deviceId: String, name: String?)
        fun onPushDevicesToActiveWebViews()
        fun onRefreshLiveUpdatesForDeviceChange()
    }

    var deviceInfoById by mutableStateOf<Map<String, CachedDeviceInfoState>>(emptyMap())
        private set
    var deviceUsageSupportedAgents by mutableStateOf<Map<String, Set<String>>>(emptyMap())
        private set
    var deviceAgentMetadataLoaded by mutableStateOf<Set<String>>(emptySet())
        private set
    var sortModeByDevice by mutableStateOf<Map<String, SessionSortMode>>(emptyMap())
        private set
    var subscriptionUsageRevision by mutableIntStateOf(0)
        private set

    private var subscriptionUsageObserverJob: Job? = null

    /**
     * Unified device display name fallback order (PR #1046):
     * `settings.device_name` -> control-plane `device.name` -> `status.device_name` -> cleaned `hostname` -> `device_id`.
     */
    fun resolveDeviceName(deviceId: String): String {
        val dev = host.devices.firstOrNull { it.id == deviceId }
        val info = deviceInfoById[deviceId]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName = info?.settings?.deviceName,
            deviceName = dev?.name,
            statusName = info?.status?.deviceName,
            hostname = info?.status?.hostname,
            deviceId = deviceId,
        )
    }

    fun pairedClientsRevision(deviceId: String): Int =
        deviceInfoById[deviceId]?.pairedClientsRevision ?: 0

    fun bumpPairedClientsRevision(deviceId: String) {
        val current = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        deviceInfoById = deviceInfoById + (deviceId to current.bumpPairedClients())
    }

    fun setDeviceInfoError(deviceId: String, code: String, message: String) {
        val current = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        deviceInfoById = deviceInfoById + (deviceId to current.withError(code, message))
    }

    fun clearDeviceInfoError(deviceId: String) {
        deviceInfoById[deviceId]?.let { existing ->
            deviceInfoById = deviceInfoById + (deviceId to existing.clearError())
        }
    }

    fun syncDeviceInfoAgents(deviceId: String, agents: List<AgentsListResponseAgentInfo>) {
        deviceInfoById[deviceId]?.let { existing ->
            val synced = existing.syncAgentInfos(agents)
            if (synced !== existing) {
                deviceInfoById = deviceInfoById + (deviceId to synced)
            }
        }
    }

    fun syncAppearanceFromDeviceRecords(list: List<ListDevicesResponseDeviceRecord>) {
        var nextInfoMap = deviceInfoById
        for (dev in list) {
            val currentInfo = nextInfoMap[dev.id]
            if (currentInfo != null) {
                val patched = currentInfo.patchAppearance(
                    name = dev.name,
                    hasColorPatch = true,
                    color = dev.color,
                )
                if (patched !== currentInfo) {
                    nextInfoMap = nextInfoMap + (dev.id to patched)
                }
            }
        }
        if (nextInfoMap !== deviceInfoById) {
            deviceInfoById = nextInfoMap
        }
    }

    fun applyRefreshedDeviceInfo(deviceId: String, info: DeviceInfo) {
        val dev = host.devices.firstOrNull { it.id == deviceId }
        val prevInfo = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        deviceInfoById = deviceInfoById + (deviceId to prevInfo.patchFromDeviceInfo(info, fallbackMode = dev?.modeHint))
        sortModeByDevice = sortModeByDevice + (deviceId to SessionSortMode.fromWire(info.settings.sortMode))
    }

    fun applyLiveDeviceInfo(deviceId: String, info: DeviceWatchEventDeviceInfo) {
        val currentDev = host.devices.firstOrNull { it.id == deviceId }
        val prevInfo = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        val patchedInfo = prevInfo.patchFromDeviceInfo(info, fallbackMode = currentDev?.modeHint)
        if (patchedInfo !== prevInfo) {
            deviceInfoById = deviceInfoById + (deviceId to patchedInfo)
        }
        sortModeByDevice = sortModeByDevice + (deviceId to SessionSortMode.fromWire(info.settings.sortMode))

        val nextName = info.settings.deviceName?.trim()?.takeIf { it.isNotEmpty() }
            ?: info.deviceName.trim().takeIf { it.isNotEmpty() }
        val nextColor = DeviceSync.normalizeDeviceColor(info.deviceColor ?: info.settings.deviceColor)

        if (host.onPatchLanDeviceInfoFromWatch(deviceId, info, nextName, nextColor)) return

        val appearanceChanged = host.onPatchCloudDeviceAppearance(
            deviceId = deviceId,
            name = nextName,
            hasColor = true,
            color = nextColor,
        )
        if (nextName != null) {
            host.onUpdateTrustNameHintAsync(deviceId, nextName)
        }
        if (appearanceChanged) {
            host.onPushDevicesToActiveWebViews()
            host.onRefreshLiveUpdatesForDeviceChange()
        }
        val reportedMode = info.mode?.trim()?.takeIf { it == "normal" || it == "encrypted" }
        if (reportedMode != null) {
            host.onApplyModeFlipFromWatch(deviceId, reportedMode)
        }
    }

    // ── Device Appearance & Telemetry Mutations ──

    suspend fun updateDeviceAppearance(
        deviceId: String,
        name: String? = null,
        hasColor: Boolean = false,
        color: String? = null,
    ) {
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
                host.tunnelPool.invokeWhitelistedUnary(deviceId, "aa.v3.Device", "update_settings", payload)
            }
        } else if (!isLan) {
            if (trimmedName != null) control.renameDevice(deviceId, trimmedName)
            if (hasColor) control.setDeviceColor(deviceId, normalizedColor)
        } else {
            throw IllegalStateException("设备当前离线，连接后再修改外观设置。")
        }
        if (!host.onPatchLanAppearanceOptimistic(deviceId, trimmedName, hasColor, normalizedColor)) {
            host.onPatchCloudDeviceAppearance(
                deviceId = deviceId,
                name = trimmedName,
                hasColor = hasColor,
                color = normalizedColor,
            )
        }
        deviceInfoById[deviceId]?.let { existing ->
            deviceInfoById = deviceInfoById + (
                deviceId to existing.patchAppearance(
                    name = trimmedName,
                    hasColorPatch = hasColor,
                    color = normalizedColor,
                )
            )
        }
        if (trimmedName != null) {
            host.onUpdateTrustNameHintAsync(deviceId, trimmedName)
        }
        host.onPushDevicesToActiveWebViews()
        host.onRefreshLiveUpdatesForDeviceChange()
    }

    suspend fun refreshDeviceTelemetryInfo(deviceId: String) {
        if (host.isDebugDemoActive) return
        val info = host.tunnelPool.withDeviceClient(deviceId) { it.info() }
        val dev = host.devices.firstOrNull { it.id == deviceId }
        val prev = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        deviceInfoById = deviceInfoById + (deviceId to prev.patchFromDeviceInfo(info, fallbackMode = dev?.modeHint))
    }

    suspend fun updateDeviceTelemetry(deviceId: String, enabled: Boolean) {
        val prev = deviceInfoById[deviceId]
        val optimistic = (prev ?: CachedDeviceInfoState()).patchTelemetry(telemetryEnabled = enabled)
        deviceInfoById = deviceInfoById + (deviceId to optimistic)
        if (host.isDebugDemoActive) return
        try {
            val updated = host.tunnelPool.withDeviceClient(deviceId) {
                it.updateSettings(telemetryEnabled = enabled)
            }
            val current = deviceInfoById[deviceId] ?: optimistic
            deviceInfoById = deviceInfoById + (
                deviceId to current.patchTelemetry(
                    telemetryEnabled = updated.telemetryEnabled ?: enabled,
                    telemetryEnvDisabled = updated.telemetryEnvDisabled,
                )
            )
        } catch (err: Throwable) {
            deviceInfoById = if (prev != null) deviceInfoById + (deviceId to prev) else deviceInfoById - deviceId
            throw err
        }
    }

    // ── Agent Usage Capabilities & Subscription Usage Store ──

    /**
     * Returns `true` when [agentId] on [deviceId] explicitly supports `subscription_usage`,
     * `false` when known unsupported, or `null` if agent metadata hasn't been fetched yet (`829baced9`).
     */
    fun subscriptionUsageSupported(deviceId: String, agentId: String): Boolean? {
        if (deviceId !in deviceAgentMetadataLoaded) return null
        return deviceUsageSupportedAgents[deviceId]?.contains(agentId) == true
    }

    fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) {
        val supported = agents.filter { it.usageSupported }.mapTo(LinkedHashSet()) { it.agentId }
        if (deviceUsageSupportedAgents[deviceId] != supported) {
            deviceUsageSupportedAgents = deviceUsageSupportedAgents + (deviceId to supported)
        }
        if (deviceId !in deviceAgentMetadataLoaded) {
            deviceAgentMetadataLoaded = deviceAgentMetadataLoaded + deviceId
        }
    }

    fun recordAgentUsageSupport(deviceId: String, agentId: String, supported: Boolean) {
        val current = deviceUsageSupportedAgents[deviceId].orEmpty()
        val updated = if (supported) current + agentId else current - agentId
        if (updated != current || deviceId !in deviceUsageSupportedAgents) {
            deviceUsageSupportedAgents = deviceUsageSupportedAgents + (deviceId to updated)
        }
        if (deviceId !in deviceAgentMetadataLoaded) {
            deviceAgentMetadataLoaded = deviceAgentMetadataLoaded + deviceId
        }
    }

    suspend fun ensureAgentUsageCapabilities(deviceId: String) {
        if (host.isDebugDemoActive || deviceId in deviceAgentMetadataLoaded) return
        val dev = host.devices.firstOrNull { it.id == deviceId } ?: return
        if (!host.isDeviceAccessible(dev)) return
        try {
            val resp = host.tunnelPool.withAgentsClient(deviceId) { it.list() }
            updateAgentUsageCapabilities(deviceId, resp.agents)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            // Leave unknown on transient errors; sheet stays clean without spurious usage section.
        }
    }

    fun observeSubscriptionUsageStore() {
        subscriptionUsageObserverJob?.cancel()
        val store = host.subscriptionUsageStore
        subscriptionUsageObserverJob = scope.launch {
            store.version.collect {
                subscriptionUsageRevision++
            }
        }
    }

    suspend fun fetchSubscriptionUsage(
        deviceId: String,
        agentId: String,
        refresh: Boolean = false,
    ): SubscriptionUsageResponse =
        host.tunnelPool.withAgentsClient(deviceId) {
            it.subscriptionUsage(
                agentId = agentId,
                refresh = if (refresh) true else null,
                options = CallOptions.DEFAULT.withTimeoutMs(SubscriptionUsageStore.USAGE_RPC_TIMEOUT_MS),
            )
        }

    fun subscriptionUsageEntry(deviceId: String?, agentId: String?): SubscriptionUsageEntry {
        @Suppress("UNUSED_VARIABLE")
        val rev = subscriptionUsageRevision
        return host.subscriptionUsageStore.get(deviceId, agentId)
    }

    fun loadSubscriptionUsage(deviceId: String, agentId: String, force: Boolean = false) {
        if (host.isDebugDemoActive) return
        host.subscriptionUsageStore.load(deviceId, agentId, force = force)
    }

    // ── Device Cleanup / Retention / Reset ──

    fun retainDevices(retainedIds: Set<String>) {
        deviceInfoById = deviceInfoById.filterKeys { it in retainedIds }
        sortModeByDevice = sortModeByDevice.filterKeys { it in retainedIds }
    }

    fun removeDevice(deviceId: String, invalidateUsageCache: Boolean = true) {
        deviceInfoById = deviceInfoById - deviceId
        deviceUsageSupportedAgents = deviceUsageSupportedAgents - deviceId
        deviceAgentMetadataLoaded = deviceAgentMetadataLoaded - deviceId
        sortModeByDevice = sortModeByDevice - deviceId
        if (invalidateUsageCache) {
            host.subscriptionUsageStore.invalidateDevice(deviceId)
        }
    }

    fun resetAll() {
        deviceInfoById = emptyMap()
        deviceUsageSupportedAgents = emptyMap()
        deviceAgentMetadataLoaded = emptySet()
        sortModeByDevice = emptyMap()
    }
}
