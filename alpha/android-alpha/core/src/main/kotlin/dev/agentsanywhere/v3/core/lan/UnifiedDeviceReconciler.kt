package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.AAJsonExplicitNulls
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Result of reconciling cloud devices, directly paired LAN peers, and 1-hop relayed peers
 * into a unified device list plus the corresponding tunnel route snapshot.
 */
data class UnifiedDeviceSnapshot(
    val devices: List<ListDevicesResponseDeviceRecord>,
    val lanRelayedPeers: List<LanRelayedPeerEntry>,
    val lanRouteSnapshot: Map<String, LanDeviceRoute>,
)

/**
 * Pure JVM reconciler unifying cloud devices, single-host LAN direct peers, and 1-hop relayed peers,
 * plus building the explicit-nulls WebView bridge `devices` JSON payload.
 *
 * Invariants:
 * - Signed-in cloud mode shows owned/shared cloud devices + 1-hop cloud-account relayed peers (`viaCloud = true`)
 *   and excludes local signed-out direct LAN peers.
 * - Signed-out LAN-only mode enforces the single primary direct LAN host invariant (`take(1)`)
 *   plus its 1-hop relayed peers (`viaCloud = false`).
 * - Collaborator (shared) cloud hosts never contribute relayed peers.
 * - Bridge serialization always emits explicit `"color": null` so WebView clears stale cached device colors.
 */
object UnifiedDeviceReconciler {

    fun isShadowedByCloudDevice(
        peer: LanPeerRecord,
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
    ): Boolean {
        val cloudIds = cloudDevices.map { it.id }.toSet()
        if (peer.peerDeviceId in cloudIds) return true
        val cid = peer.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }
        return cid != null && cid in cloudIds
    }

    fun reconcile(
        isSignedInCloud: Boolean,
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
        lanDirectPeers: List<LanPeerRecord>,
        lanRuntimeById: Map<String, LanPeerRuntimeState>,
        lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>,
        cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>,
        deviceInfoById: Map<String, CachedDeviceInfoState>,
        isDeviceAccessible: (ListDevicesResponseDeviceRecord) -> Boolean,
    ): UnifiedDeviceSnapshot {
        val visibleDirect = if (isSignedInCloud) {
            emptyList()
        } else {
            lanDirectPeers.take(1).filterNot { isShadowedByCloudDevice(it, cloudDevices) }
        }

        val filteredRelayed = if (isSignedInCloud) {
            val cloudById = cloudDevices.associateBy { it.id }
            val rawCloudRelayed = cloudRelayedByHost.flatMap { (hostId, list) ->
                val host = cloudById[hostId] ?: return@flatMap emptyList()
                if (DeviceSync.isSharedDevice(host)) return@flatMap emptyList()
                val info = deviceInfoById[hostId]
                val hostName = DeviceSync.resolveDeviceDisplayName(
                    settingsName = info?.settings?.deviceName,
                    deviceName = host.name,
                    statusName = info?.status?.deviceName,
                    hostname = info?.status?.hostname,
                    deviceId = hostId,
                )
                val hostOnline = host.presence == "online" && isDeviceAccessible(host)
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
                cloudDevices = cloudDevices,
                directLanPeers = emptyList(),
            )
        } else {
            val activeHostId = visibleDirect.firstOrNull()?.peerDeviceId
            val rawRelayed = if (activeHostId != null) lanRelayedByHost[activeHostId].orEmpty() else emptyList()
            LanAntiDetour.filterRelayedPeers(
                relayedPeers = rawRelayed,
                cloudDevices = cloudDevices,
                directLanPeers = visibleDirect,
            )
        }

        val nextRoutes = LinkedHashMap<String, LanDeviceRoute>(visibleDirect.size + filteredRelayed.size)
        for (peer in visibleDirect) {
            nextRoutes[peer.peerDeviceId] = LanDeviceRoute.Direct(peer)
        }
        for (relayed in filteredRelayed) {
            if (relayed.peerDeviceId !in nextRoutes) {
                nextRoutes[relayed.peerDeviceId] = LanDeviceRoute.Relayed(relayed)
            }
        }

        val directRecords = visibleDirect.map { peer ->
            val runtime = lanRuntimeById[peer.peerDeviceId]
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

        return UnifiedDeviceSnapshot(
            devices = cloudDevices + directRecords + relayedRecords,
            lanRelayedPeers = filteredRelayed,
            lanRouteSnapshot = nextRoutes,
        )
    }

    /**
     * Serializes [devices] with explicit `"color": null` so WebView `MobileEmbedProviders` clears stale cached colors,
     * plus optional `is_lan` / `lan_*` fields so embedded `web-v3` Device pages hide `Previews` and show jump-host info.
     */
    fun buildDevicesBridgeJson(
        devices: List<ListDevicesResponseDeviceRecord>,
        resolveEffectiveColor: (String) -> String?,
        lanMetaForDevice: (String) -> LanDeviceMeta?,
    ): JsonElement {
        val elements = devices.map { rawDev ->
            val dev = if (DeviceSync.isSharedDevice(rawDev)) {
                rawDev.copy(color = resolveEffectiveColor(rawDev.id))
            } else {
                rawDev
            }
            val baseObj = AAJsonExplicitNulls.encodeToJsonElement(
                ListDevicesResponseDeviceRecord.serializer(),
                dev,
            ) as? JsonObject
            val meta = lanMetaForDevice(dev.id)
            if (baseObj == null || meta == null) {
                baseObj ?: JsonNull
            } else {
                buildJsonObject {
                    for ((k, v) in baseObj) put(k, v)
                    put("is_lan", true)
                    when (meta) {
                        is LanDeviceMeta.Direct -> {
                            val activeEp = meta.runtime.activeEndpoint
                            val epKey = activeEp?.key ?: meta.record.pinnedEndpoint ?: meta.record.lastGoodEndpoint
                            if (epKey != null) put("lan_endpoint", epKey)
                            activeEp?.kind?.let { put("lan_endpoint_kind", it) }
                            meta.record.pinnedEndpoint?.let { put("lan_pinned_endpoint", it) }
                            meta.record.cloudDeviceId?.let { put("lan_cloud_device_id", it) }
                        }
                        is LanDeviceMeta.Relayed -> {
                            meta.entry.activeEndpoint?.let { put("lan_endpoint", it) }
                            meta.entry.activeEndpointKind?.let { put("lan_endpoint_kind", it) }
                            put("lan_relay_host_id", meta.entry.relayHostDeviceId)
                            put("lan_relay_host_name", meta.entry.relayHostName)
                            put("lan_via_cloud", meta.entry.viaCloud)
                            meta.entry.cloudDeviceId?.let { put("lan_cloud_device_id", it) }
                        }
                    }
                }
            }
        }
        return JsonArray(elements)
    }
}
