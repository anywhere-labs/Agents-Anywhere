package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.generated.LanEndpointSpec
import dev.agentsanywhere.v3.core.generated.LanRelayedPeerInfo
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/**
 * Pure Kotlin models for Agents Anywhere v3 LAN / VPN Direct Mode & Strict 1-Hop Jump Relay
 * (`docs/v3/lan-mode-spec.md`).
 */
object LanConstants {
    const val PROTOCOL_VERSION: Int = 1
    const val DEFAULT_PORT: Int = 17420
    const val TUNNEL_PROOF_DOMAIN: String = "aa-lan-tunnel-v1\u0000"
    const val MDNS_SERVICE_TYPE: String = "_agents-anywhere._tcp."
    val mdnsServiceType: String
        get() = dev.agentsanywhere.v3.core.AppChannelConfig.current.normalizedLanServiceType
    const val DEFAULT_PROBE_TIMEOUT_MS: Long = 2_500L
    const val HAPPY_EYEBALLS_STAGGER_MS: Long = 250L
    const val MAX_PARALLEL_PROBES: Int = 8
    const val CLOCK_SKEW_PREAPPLY_THRESHOLD_MS: Long = 60_000L
}

enum class LanEndpointKind(val wire: String, val priority: Int, val labelZh: String) {
    CUSTOM("custom", 0, l10n("自定义")),
    LAN("lan", 1, l10n("局域网")),
    VPN("vpn", 2, "VPN"),
    MDNS("mdns", 3, "mDNS");

    companion object {
        fun fromWire(raw: String?): LanEndpointKind = when (raw?.trim()?.lowercase()) {
            "custom" -> CUSTOM
            "vpn" -> VPN
            "mdns" -> MDNS
            else -> LAN
        }
    }
}

@Serializable
data class LanEndpoint(
    val host: String,
    val port: Int,
    val kind: String = LanEndpointKind.LAN.wire,
    val label: String? = null,
    @SerialName("interface_name") val interfaceName: String? = null,
) {
    val endpointKind: LanEndpointKind get() = LanEndpointKind.fromWire(kind)
    val key: String get() = LanCrypto.formatEndpointHostPort(host, port)

    fun displayBadgeLabel(): String {
        val explicit = label?.trim()?.takeIf { it.isNotEmpty() }
        if (explicit != null) return "$explicit · $key"
        val prefix = when (endpointKind) {
            LanEndpointKind.VPN -> "VPN"
            LanEndpointKind.LAN -> l10n("局域网")
            LanEndpointKind.MDNS -> "mDNS"
            LanEndpointKind.CUSTOM -> l10n("自定义")
        }
        return "$prefix · $key"
    }

    companion object {
        fun fromGenerated(spec: LanEndpointSpec): LanEndpoint = LanEndpoint(
            host = spec.host.trim().removePrefix("[").removeSuffix("]"),
            port = spec.port.toInt().coerceIn(1, 65535),
            kind = LanEndpointKind.fromWire(spec.kind).wire,
            label = spec.label,
            interfaceName = spec.interfaceName,
        )
    }
}

@Serializable
data class LanHelloPayload(
    @SerialName("protocol_version") val protocolVersion: Int,
    @SerialName("device_id") val deviceId: String,
    @SerialName("cloud_device_id") val cloudDeviceId: String? = null,
    @SerialName("device_name") val deviceName: String = "",
    @SerialName("device_color") val deviceColor: String? = null,
    val platform: String = "",
    @SerialName("connector_version") val connectorVersion: String = "",
    @SerialName("e2e_public_key") val e2ePublicKey: String,
    val endpoints: List<LanEndpoint> = emptyList(),
    @SerialName("server_time_ms") val serverTimeMs: Long = 0L,
)

@Serializable
data class LanPairStartRequest(
    @SerialName("pairing_id") val pairingId: String,
    @SerialName("client_pub") val clientPub: String,
    @SerialName("client_label") val clientLabel: String,
    val platform: String = "android",
    val commit: String,
    @SerialName("pair_token") val pairToken: String? = null,
)

@Serializable
data class LanPairStartResponse(
    @SerialName("pairing_id") val pairingId: String = "",
    @SerialName("device_id") val deviceId: String = "",
    @SerialName("e2e_public_key") val e2ePublicKey: String? = null,
    val status: String = "",
    @SerialName("expires_at") val expiresAt: String = "",
    val error: String? = null,
    val message: String? = null,
)

@Serializable
data class LanPairStatusRequest(
    @SerialName("pairing_id") val pairingId: String,
)

@Serializable
data class LanPairStatusResponse(
    @SerialName("pairing_id") val pairingId: String = "",
    @SerialName("device_id") val deviceId: String = "",
    val status: String = "",
    @SerialName("expires_at") val expiresAt: String = "",
    @SerialName("d_pub") val dPub: String? = null,
    @SerialName("nonce_d") val nonceD: String? = null,
    val error: String? = null,
    val message: String? = null,
)

@Serializable
data class LanPairRevealRequest(
    @SerialName("pairing_id") val pairingId: String,
    @SerialName("nonce_c") val nonceC: String,
)

@Serializable
data class LanTunnelOpenRequest(
    @SerialName("client_pub") val clientPub: String,
    @SerialName("timestamp_ms") val timestampMs: Long,
    val nonce: String,
    val proof: String,
)

@Serializable
data class LanTunnelOpenResponse(
    @SerialName("tunnel_id") val tunnelId: String = "",
    val credential: String = "",
    @SerialName("device_id") val deviceId: String = "",
    @SerialName("e2e_public_key") val e2ePublicKey: String = "",
    @SerialName("ws_path") val wsPath: String = "/mesh",
    @SerialName("expires_at") val expiresAt: String = "",
    val endpoints: List<LanEndpoint>? = null,
    val error: String? = null,
    val message: String? = null,
    @SerialName("server_time_ms") val serverTimeMs: Long? = null,
)

data class LanPairingUriPayload(
    val version: Int = 1,
    val deviceId: String,
    val e2ePublicKey: String,
    val port: Int,
    val endpoints: List<LanEndpoint>,
    val deviceName: String? = null,
    val deviceColor: String? = null,
    val pairToken: String? = null,
)

enum class LanPeerConnectionStatus(val wire: String) {
    ONLINE("online"),
    OFFLINE("offline"),
    CONNECTING("connecting"),
    REVOKED("revoked"),
    ERROR("error");

    companion object {
        fun fromWire(raw: String?): LanPeerConnectionStatus = when (raw?.trim()?.lowercase()) {
            "online" -> ONLINE
            "connecting" -> CONNECTING
            "revoked" -> REVOKED
            "error" -> ERROR
            else -> OFFLINE
        }
    }
}

/**
 * Persisted direct LAN / VPN peer paired with this installation (account-independent, stored in [SecureStore]).
 */
@Serializable
data class LanPeerRecord(
    @SerialName("peer_device_id") val peerDeviceId: String,
    @SerialName("cloud_device_id") val cloudDeviceId: String? = null,
    val name: String,
    @SerialName("device_color") val deviceColor: String? = null,
    val platform: String? = null,
    @SerialName("e2e_public_key") val e2ePublicKey: String,
    val endpoints: List<LanEndpoint> = emptyList(),
    @SerialName("last_good_endpoint") val lastGoodEndpoint: String? = null,
    @SerialName("pinned_endpoint") val pinnedEndpoint: String? = null,
    @SerialName("added_at") val addedAt: String = "",
    @SerialName("last_connected_at") val lastConnectedAt: String? = null,
)

data class LanPeerRuntimeState(
    val status: LanPeerConnectionStatus = LanPeerConnectionStatus.OFFLINE,
    val activeEndpoint: LanEndpoint? = null,
    val latencyMs: Long? = null,
    val lastError: String? = null,
    val relayEnabled: Boolean = false,
)

/** Live 1-hop relayed peer discovered from a direct LAN or owned cloud host via `aa.v3.Device/lan_list_peers`. */
data class LanRelayedPeerEntry(
    val peerDeviceId: String,
    val cloudDeviceId: String? = null,
    val name: String,
    val deviceColor: String? = null,
    val platform: String? = null,
    val e2ePublicKey: String? = null,
    val status: LanPeerConnectionStatus,
    val lastError: String? = null,
    val relayHostDeviceId: String,
    val relayHostName: String,
    val relayHostOnline: Boolean = true,
    val allowRelay: Boolean = true,
    val viaCloud: Boolean = false,
    val activeEndpoint: String? = null,
    val activeEndpointKind: String? = null,
) {
    val effectiveOnline: Boolean get() = relayHostOnline && status == LanPeerConnectionStatus.ONLINE

    companion object {
        fun fromGenerated(
            raw: LanRelayedPeerInfo,
            relayHostDeviceId: String,
            relayHostName: String,
            relayHostOnline: Boolean,
            viaCloud: Boolean = false,
        ): LanRelayedPeerEntry = LanRelayedPeerEntry(
            peerDeviceId = raw.peerDeviceId,
            cloudDeviceId = raw.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() },
            name = raw.name.ifBlank { raw.peerDeviceId },
            deviceColor = raw.deviceColor?.trim()?.takeIf { it.isNotEmpty() },
            platform = raw.platform?.trim()?.takeIf { it.isNotEmpty() },
            e2ePublicKey = raw.e2ePublicKey?.trim()?.takeIf { it.isNotEmpty() },
            status = LanPeerConnectionStatus.fromWire(raw.status),
            lastError = raw.lastError?.trim()?.takeIf { it.isNotEmpty() },
            relayHostDeviceId = relayHostDeviceId,
            relayHostName = relayHostName.ifBlank { raw.relayHostName.ifBlank { relayHostDeviceId } },
            relayHostOnline = relayHostOnline,
            allowRelay = raw.allowRelay ?: true,
            viaCloud = viaCloud,
            activeEndpoint = raw.activeEndpoint?.trim()?.takeIf { it.isNotEmpty() },
            activeEndpointKind = raw.activeEndpointKind?.trim()?.takeIf { it.isNotEmpty() },
        )
    }
}

/** Discovered mDNS / NSD device advertised as `_agents-anywhere._tcp.`. */
data class LanDiscoveredService(
    val serviceName: String,
    val deviceId: String?,
    val displayName: String,
    val host: String,
    val port: Int,
    val platform: String? = null,
    val deviceColor: String? = null,
    val cloudDeviceId: String? = null,
) {
    val endpointKey: String get() = LanCrypto.formatEndpointHostPort(host, port)
    fun toEndpoint(): LanEndpoint = LanEndpoint(
        host = host,
        port = port,
        kind = LanEndpointKind.MDNS.wire,
        label = l10n("局域网发现"),
    )
}

/** UI-facing metadata distinguishing direct LAN devices from 1-hop relayed LAN devices. */
sealed interface LanDeviceMeta {
    val deviceId: String
    val isRelayed: Boolean

    data class Direct(
        val record: LanPeerRecord,
        val runtime: LanPeerRuntimeState,
    ) : LanDeviceMeta {
        override val deviceId: String get() = record.peerDeviceId
        override val isRelayed: Boolean get() = false
    }

    data class Relayed(
        val entry: LanRelayedPeerEntry,
    ) : LanDeviceMeta {
        override val deviceId: String get() = entry.peerDeviceId
        override val isRelayed: Boolean get() = true
    }
}
