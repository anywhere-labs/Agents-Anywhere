package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord

/**
 * Strict Anti-Detour rules (`docs/v3/lan-mode-spec.md` §1.3 & §7.3):
 *
 * Clients MUST NOT add via LAN or display via 1-hop jump relay any device that already exists
 * in the current primary device list (signed-in cloud devices OR already-paired direct LAN peers),
 * comparing BOTH `device_id` and optional opaque `cloud_device_id`.
 */
sealed interface LanAntiDetourDecision {
    data object Allowed : LanAntiDetourDecision
    data class BlockedAlreadyInList(
        val reason: String = "device_already_in_list",
        val existingDeviceId: String,
        val existingDeviceName: String?,
        val source: ExistingDeviceSource,
    ) : LanAntiDetourDecision {
        fun userMessage(): String = when (source) {
            ExistingDeviceSource.CLOUD ->
                if (!existingDeviceName.isNullOrBlank()) {
                    l10n("「{0}」已在你的云端设备列表中，无需通过内网重复添加。", existingDeviceName)
                } else {
                    l10n("这台电脑已在你的云端设备列表中，无需通过内网重复添加。")
                }
            ExistingDeviceSource.DIRECT_LAN ->
                if (!existingDeviceName.isNullOrBlank()) {
                    l10n("「{0}」已经添加到内网设备列表中。", existingDeviceName)
                } else {
                    l10n("这台电脑已经添加到内网设备列表中。")
                }
        }
    }
}

enum class ExistingDeviceSource {
    CLOUD,
    DIRECT_LAN,
}

object LanAntiDetour {
    /**
     * Checks whether a target device identified by [deviceId] / [cloudDeviceId] can be added as a new
     * direct LAN device without duplicating an existing cloud or direct LAN device.
     */
    fun checkDirectAdd(
        deviceId: String?,
        cloudDeviceId: String?,
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
        directLanPeers: List<LanPeerRecord>,
    ): LanAntiDetourDecision {
        val candidateIds = buildSet {
            deviceId?.trim()?.takeIf { it.isNotEmpty() }?.let(::add)
            cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }?.let(::add)
        }
        if (candidateIds.isEmpty()) return LanAntiDetourDecision.Allowed

        for (cloud in cloudDevices) {
            if (cloud.id in candidateIds) {
                return LanAntiDetourDecision.BlockedAlreadyInList(
                    existingDeviceId = cloud.id,
                    existingDeviceName = cloud.name.takeIf { it.isNotBlank() },
                    source = ExistingDeviceSource.CLOUD,
                )
            }
        }
        for (peer in directLanPeers) {
            val matched = peer.peerDeviceId in candidateIds ||
                (!peer.cloudDeviceId.isNullOrBlank() && peer.cloudDeviceId in candidateIds)
            if (matched) {
                return LanAntiDetourDecision.BlockedAlreadyInList(
                    existingDeviceId = peer.peerDeviceId,
                    existingDeviceName = peer.name.takeIf { it.isNotBlank() },
                    source = ExistingDeviceSource.DIRECT_LAN,
                )
            }
        }
        return LanAntiDetourDecision.Allowed
    }

    /** Convenience check for `/lan/hello` responses. */
    fun checkHelloForDirectAdd(
        hello: LanHelloPayload,
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
        directLanPeers: List<LanPeerRecord>,
    ): LanAntiDetourDecision = checkDirectAdd(
        deviceId = hello.deviceId,
        cloudDeviceId = hello.cloudDeviceId,
        cloudDevices = cloudDevices,
        directLanPeers = directLanPeers,
    )

    /** Convenience check for NSD / mDNS discovered devices (greys out already-in-list items). */
    fun checkDiscoveredForDirectAdd(
        discovered: LanDiscoveredService,
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
        directLanPeers: List<LanPeerRecord>,
    ): LanAntiDetourDecision = checkDirectAdd(
        deviceId = discovered.deviceId,
        cloudDeviceId = discovered.cloudDeviceId,
        cloudDevices = cloudDevices,
        directLanPeers = directLanPeers,
    )

    fun checkDiscoveredForDirectAdd(
        discovered: dev.agentsanywhere.v3.core.services.LanDiscoveredPeer,
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
        directLanPeers: List<LanPeerRecord>,
    ): LanAntiDetourDecision = checkDirectAdd(
        deviceId = discovered.deviceId,
        cloudDeviceId = discovered.cloudDeviceId,
        cloudDevices = cloudDevices,
        directLanPeers = directLanPeers,
    )

    /**
     * Filters 1-hop relayed peers received from direct LAN jump hosts (Spec §1.3):
     * - Drops any peer whose `peerDeviceId` OR `cloudDeviceId` already appears in [cloudDevices]
     *   or [directLanPeers] (including direct LAN peers' known `cloudDeviceId`).
     * - Deduplicates peers exposed by multiple jump hosts (preferring an online route first).
     */
    fun filterRelayedPeers(
        relayedPeers: List<LanRelayedPeerEntry>,
        cloudDevices: List<ListDevicesResponseDeviceRecord>,
        directLanPeers: List<LanPeerRecord>,
    ): List<LanRelayedPeerEntry> {
        val primaryIds = HashSet<String>(cloudDevices.size + directLanPeers.size * 2)
        for (cloud in cloudDevices) {
            primaryIds.add(cloud.id)
        }
        for (peer in directLanPeers) {
            primaryIds.add(peer.peerDeviceId)
            peer.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }?.let(primaryIds::add)
        }

        val ordered = relayedPeers.sortedWith(
            compareBy<LanRelayedPeerEntry> { if (it.effectiveOnline) 0 else 1 }
                .thenBy { it.name.lowercase() }
                .thenBy { it.peerDeviceId },
        )

        val result = ArrayList<LanRelayedPeerEntry>(ordered.size)
        val seenRelayedIds = HashSet<String>()
        for (entry in ordered) {
            if (!entry.allowRelay) continue
            if (entry.peerDeviceId in primaryIds) continue
            val cid = entry.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }
            if (cid != null && cid in primaryIds) continue
            if (entry.peerDeviceId in seenRelayedIds) continue
            if (cid != null && cid in seenRelayedIds) continue

            seenRelayedIds.add(entry.peerDeviceId)
            if (cid != null) seenRelayedIds.add(cid)
            result.add(entry)
        }
        return result
    }
}
