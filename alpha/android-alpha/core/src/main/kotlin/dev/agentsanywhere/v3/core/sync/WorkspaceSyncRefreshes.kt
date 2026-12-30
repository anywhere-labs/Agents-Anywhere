/*
 * Device live-info application, appearance/telemetry updates, and workspace/session/project
 * refreshes for `WorkspaceSyncEngine` (1:1 symmetric with iOS `WorkspaceSyncRefreshes.swift`).
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceError
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.services.DynamicAgentRegistration
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

internal fun WorkspaceSyncEngine.applyLiveDeviceInfo(deviceId: String, info: DeviceWatchEventDeviceInfo) {
    val lanSnap = lanTopology.snapshot
    val currentDev = lanSnap.unifiedDevices.firstOrNull { it.id == deviceId }
    patchDeviceInfoAndSortMode(
        deviceId = deviceId,
        sortMode = SessionSortMode.fromWire(info.settings.sortMode),
    ) { prev ->
        (prev ?: CachedDeviceInfoState()).patchFromDeviceInfo(info, fallbackMode = currentDev?.modeHint)
    }

    val nextName = info.settings.deviceName?.trim()?.takeIf { it.isNotEmpty() }
        ?: info.deviceName.trim().takeIf { it.isNotEmpty() }
    val nextColor = DeviceSync.normalizeDeviceColor(info.deviceColor ?: info.settings.deviceColor)

    if (lanSnap.isLanDirectDevice(deviceId)) {
        val remoteEndpoints = info.lanEndpoints?.map(LanEndpoint::fromGenerated)
        val prevRelay = lanSnap.lanRuntimeById[deviceId]?.relayEnabled
        lanTopology.updateDirectPeerAppearance(
            peerDeviceId = deviceId,
            name = nextName,
            hasColorPatch = true,
            color = nextColor,
            endpoints = remoteEndpoints,
            relayEnabled = info.lanRelayEnabled,
        )
        if (info.lanRelayEnabled != null && prevRelay != null && prevRelay != info.lanRelayEnabled) {
            emitEvent(WorkspaceSyncEvent.RelayedPeersRefreshRequested(deviceId, isLanDirect = true))
        }
        emitEvent(WorkspaceSyncEvent.DeviceAppearanceChanged(deviceId, nextName, notifyWebViews = true))
        return
    }

    if (lanSnap.isLanRelayedDevice(deviceId)) {
        val beforeRev = lanTopology.snapshot.revision
        val afterRev = lanTopology.patchRelayedPeerAppearance(deviceId, nextName, hasColorPatch = true, color = nextColor).revision
        if (afterRev != beforeRev) {
            emitEvent(WorkspaceSyncEvent.DeviceAppearanceChanged(deviceId, nextName, notifyWebViews = true))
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
            val updatedSnap = lanTopology.patchCloudDeviceAppearance(deviceId, resolvedName, hasColorPatch = true, color = nextColor)
            scheduleDevicesPersist(updatedSnap.cloudDevices)
        }
    }
    if (appearanceChanged || nextName != null) {
        emitEvent(WorkspaceSyncEvent.DeviceAppearanceChanged(deviceId, nextName, notifyWebViews = appearanceChanged))
    }
    val reportedMode = info.mode?.trim()?.takeIf { it == "normal" || it == "encrypted" }
    val latestDev = lanTopology.snapshot.cloudDevices.firstOrNull { it.id == deviceId }
    if (reportedMode != null && latestDev != null && latestDev.modeHint != reportedMode) {
        emitEvent(WorkspaceSyncEvent.DeviceModeHintFlipped(latestDev.copy(modeHint = reportedMode)))
    }
}

public suspend fun WorkspaceSyncEngine.updateDeviceAppearance(
    deviceId: String,
    name: String? = null,
    hasColor: Boolean = false,
    color: String? = null,
) {
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed) return
    val trimmedName = name?.trim()?.takeIf { it.isNotEmpty() }
    val normalizedColor = if (hasColor) DeviceSync.normalizeDeviceColor(color) else null
    val lanSnap = lanTopology.snapshot
    val dev = lanSnap.unifiedDevices.firstOrNull { it.id == deviceId }
    val isLan = lanSnap.isLanDevice(deviceId)
    if (dev != null && isDeviceAccessible(dev)) {
        val payload = buildJsonObject {
            if (trimmedName != null) put("device_name", trimmedName)
            if (hasColor) {
                if (normalizedColor != null) put("device_color", normalizedColor) else put("device_color", JsonNull)
            }
        }
        if (payload.isNotEmpty()) transport.invokeDeviceUpdateSettings(deviceId, payload)
    } else if (!isLan) {
        if (trimmedName != null) transport.renameControlDevice(deviceId, trimmedName)
        if (hasColor) transport.setControlDeviceColor(deviceId, normalizedColor)
    } else {
        throw IllegalStateException(l10n("设备当前离线，连接后再修改外观设置。"))
    }
    if (boundAccount.isDisposed) return
    when {
        lanSnap.isLanDirectDevice(deviceId) -> {
            lanTopology.updateDirectPeerAppearance(
                peerDeviceId = deviceId,
                name = trimmedName,
                hasColorPatch = hasColor,
                color = normalizedColor,
            )
        }
        lanSnap.isLanRelayedDevice(deviceId) -> {
            lanTopology.patchRelayedPeerAppearance(
                peerDeviceId = deviceId,
                name = trimmedName,
                hasColorPatch = hasColor,
                color = normalizedColor,
            )
        }
        else -> {
            val updated = lanTopology.patchCloudDeviceAppearance(
                deviceId = deviceId,
                name = trimmedName,
                hasColorPatch = hasColor,
                color = normalizedColor,
            )
            scheduleDevicesPersist(updated.cloudDevices)
        }
    }
    patchDeviceInfo(deviceId) { existing ->
        existing?.patchAppearance(name = trimmedName, hasColorPatch = hasColor, color = normalizedColor)
    }
    emitEvent(WorkspaceSyncEvent.DeviceAppearanceChanged(deviceId, trimmedName, notifyWebViews = true))
}

public suspend fun WorkspaceSyncEngine.refreshDeviceTelemetryInfo(deviceId: String) {
    if (isSuspended()) return
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed) return
    val info = transport.fetchDeviceInfo(deviceId)
    if (boundAccount.isDisposed) return
    val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }
    patchDeviceInfo(deviceId) { (it ?: CachedDeviceInfoState()).patchFromDeviceInfo(info, fallbackMode = dev?.modeHint) }
}

public suspend fun WorkspaceSyncEngine.updateDeviceTelemetry(deviceId: String, enabled: Boolean) {
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed) return
    val prev = snapshot.deviceInfoById[deviceId]
    val optimistic = (prev ?: CachedDeviceInfoState()).patchTelemetry(telemetryEnabled = enabled)
    patchDeviceInfo(deviceId) { optimistic }
    if (isSuspended()) return
    try {
        val updated = transport.updateDeviceTelemetrySetting(deviceId, enabled)
        if (boundAccount.isDisposed) return
        patchDeviceInfo(deviceId) { cur ->
            (cur ?: optimistic).patchTelemetry(
                telemetryEnabled = updated.telemetryEnabled ?: enabled,
                telemetryEnvDisabled = updated.telemetryEnvDisabled,
            )
        }
    } catch (err: Throwable) {
        if (!boundAccount.isDisposed) {
            patchDeviceInfo(deviceId) { prev }
        }
        throw err
    }
}

public fun WorkspaceSyncEngine.refreshNow() {
    if (isSuspended()) return
    val accountScope = activeAccountScope()
    launchOn(accountScope) {
        if (accountSession.isSignedIn) {
            lanTopology.clearCloudLanListUnsupported()
            runCatching {
                val list = transport.listControlDevices()
                if (accountScope.isDisposed) return@launchOn
                setDevicesLoaded(true, null)
                emitEvent(WorkspaceSyncEvent.ControlDevicesSnapshot(list))
                refreshAllSessions()
            }.onFailure { err ->
                if (err is CancellationException) throw err
                if (!accountScope.isDisposed) {
                    setDevicesError(UiErrorFormatter.formatUserMessage(err, l10n("刷新设备失败")))
                }
            }
        } else {
            setDevicesLoaded(true, null)
            lanTopology.recomputeUnifiedDevices()
        }
        if (!accountScope.isDisposed) {
            lanTopology.connectAllDirectPeers(forceRefresh = true)
        }
    }
}

public suspend fun WorkspaceSyncEngine.refreshAllSessions() {
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed) return
    if (accountSession.isSignedIn) {
        val localE2ee = deviceTrust.pinnedDeviceIds()
        try {
            val results = transport.listControlSessionsOnce()
            if (boundAccount.isDisposed) return
            for (r in results) {
                if (snapshot.mergeState.hasLiveTunnelSlice(r.deviceId) && !(r.deviceId in localE2ee && r.status == "ok")) {
                    continue
                }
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
                patchMergeState { cur ->
                    SessionMerge.applyEvent(cur, MergeEventSource.CONTROL_PLANE, merged, localE2ee)
                }
                if (r.status == "ok" && payload != null && r.deviceId !in localE2ee) {
                    scheduleSlicePersist(r.deviceId)
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            logWarn("Control plane listSessionsOnce failed: ${err.message}")
        }
    }
    if (boundAccount.isDisposed) return
    syncDeviceWatchers(forceRebuild = false)
    refreshAllDeviceProjects()
    emitEvent(WorkspaceSyncEvent.LiveUpdateSyncRequested)
}

public suspend fun WorkspaceSyncEngine.refreshEncryptedDeviceSessions(deviceId: String) {
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed || isSuspended()) return
    try {
        val sessions = transport.getDeviceSessions(deviceId)
        if (boundAccount.isDisposed) return
        val summaries = sessions.map { SessionMerge.fromAapSession(deviceId, it) }
        val projects = summaries.mapNotNull { it.cwd.takeIf(String::isNotBlank) }.distinct().sorted()
        val payload = DeviceSessionSlicePayload(projects = projects, sessions = summaries)
        patchMergeState { cur ->
            SessionMerge.applyEvent(
                cur,
                MergeEventSource.CLIENT_TUNNEL,
                MergeDeviceResult(deviceId = deviceId, status = "ok", value = payload),
                deviceTrust.pinnedDeviceIds(),
            )
        }
        scheduleSlicePersist(deviceId)
        emitEvent(WorkspaceSyncEvent.LiveUpdateSyncRequested)
    } catch (e: CancellationException) {
        throw e
    } catch (_: Throwable) {
        // Preserve cached offline slice if handshake/network fails.
    }
}

public fun WorkspaceSyncEngine.refreshAllDeviceProjects() {
    val accountScope = activeAccountScope()
    for (dev in lanTopology.snapshot.unifiedDevices) {
        if (isDeviceAccessible(dev)) {
            launchOn(accountScope) { refreshDeviceProjects(dev.id) }
        }
    }
}

public suspend fun WorkspaceSyncEngine.refreshDeviceProjects(deviceId: String) {
    if (isSuspended()) return
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed) return
    val refreshToken = projectsStore.beginRefresh(currentProjectAccountScope(), deviceId)
    runCatching {
        val resp = transport.listDeviceProjects(deviceId)
        if (boundAccount.isDisposed) return
        if (projectsStore.commitRefresh(refreshToken, resp.projects.map(SidebarProjectInput::fromRecord))) {
            syncProjectsSnapshotFromStore()
        }
        val info = runCatching { transport.fetchDeviceInfo(deviceId) }.getOrNull()
        if (info != null && !boundAccount.isDisposed && projectsStore.isCurrentDeviceLifecycle(refreshToken)) {
            val dev = lanTopology.snapshot.unifiedDevices.firstOrNull { it.id == deviceId }
            patchDeviceInfoAndSortMode(
                deviceId = deviceId,
                sortMode = SessionSortMode.fromWire(info.settings.sortMode),
            ) { prev ->
                (prev ?: CachedDeviceInfoState()).patchFromDeviceInfo(info, fallbackMode = dev?.modeHint)
            }
        }
        if (!boundAccount.isDisposed && projectsStore.isCurrentDeviceLifecycle(refreshToken)) {
            ensureAgentUsageCapabilities(deviceId)
        }
    }
}

public fun WorkspaceSyncEngine.syncDynamicAgentIcons(
    deviceId: String,
    agents: List<AgentsListResponseAgentInfo>,
) {
    val registrations = agents.map {
        DynamicAgentRegistration(
            agentId = it.agentId,
            name = it.name,
            iconHash = it.iconHash,
        )
    }
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed) {
        agentMarkStore.registerAgents(deviceId, registrations)
        return
    }
    agentMarkStore.registerAgents(
        deviceId = deviceId,
        items = registrations,
        scope = boundAccount,
        fetcher = { ids -> transport.getAgentIcons(deviceId, ids) },
    )
}
