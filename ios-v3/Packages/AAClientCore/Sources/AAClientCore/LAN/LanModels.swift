// Domain models, wire payloads, and structured errors for Agents Anywhere v3 LAN / VPN Mode
// and Strict 1-Hop Jump Relay (`docs/v3/lan-mode-spec.md`).

import Foundation

public enum LanConstants {
    public static let defaultPort = 17420
    public static let protocolVersion = 1
    public static var mdnsServiceType: String {
        AppChannelConfig.current.lanBonjourServiceType
    }
    public static let tunnelProofDomain = "aa-lan-tunnel-v1\0"
    public static let defaultProbeTimeoutMs = 2_500
    public static let happyEyeballsStaggerMs = 250
    public static let maxParallelProbes = 8
    public static let maxDirectAttachmentBytes = 10 * 1024 * 1024
}

public enum LanEndpointKind: String, Codable, Sendable, Hashable, CaseIterable {
    case custom
    case lan
    case vpn
    case mdns

    /// Candidate sort priority per Spec §2.2: `custom > lan > vpn > mdns`.
    public var priority: Int {
        switch self {
        case .custom: return 0
        case .lan: return 1
        case .vpn: return 2
        case .mdns: return 3
        }
    }

    public var displayTitle: String {
        switch self {
        case .custom: return "自定义地址"
        case .lan: return "局域网"
        case .vpn: return "VPN / Tailscale"
        case .mdns: return "自动发现"
        }
    }

    public var shortBadge: String {
        switch self {
        case .custom: return "自定义"
        case .lan: return "局域网"
        case .vpn: return "VPN"
        case .mdns: return "局域网"
        }
    }

    public static func from(_ raw: String?) -> LanEndpointKind {
        guard let raw else { return .lan }
        return LanEndpointKind(rawValue: raw.lowercased()) ?? .lan
    }
}

/// Response payload of `GET /lan/hello` (Spec §5.1).
public struct LanHelloPayload: Codable, Sendable, Hashable {
    public var protocolVersion: Int
    public var deviceID: String
    public var cloudDeviceID: String?
    public var deviceName: String
    public var deviceColor: String?
    public var platform: String
    public var connectorVersion: String
    public var e2ePublicKey: String
    public var endpoints: [LanEndpointSpec]
    public var serverTimeMs: Int64

    public init(
        protocolVersion: Int = LanConstants.protocolVersion,
        deviceID: String,
        cloudDeviceID: String? = nil,
        deviceName: String,
        deviceColor: String? = nil,
        platform: String,
        connectorVersion: String,
        e2ePublicKey: String,
        endpoints: [LanEndpointSpec],
        serverTimeMs: Int64
    ) {
        self.protocolVersion = protocolVersion
        self.deviceID = deviceID
        self.cloudDeviceID = cloudDeviceID
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        self.platform = platform
        self.connectorVersion = connectorVersion
        self.e2ePublicKey = e2ePublicKey
        self.endpoints = endpoints
        self.serverTimeMs = serverTimeMs
    }

    enum CodingKeys: String, CodingKey {
        case protocolVersion = "protocol_version"
        case deviceID = "device_id"
        case cloudDeviceID = "cloud_device_id"
        case deviceName = "device_name"
        case deviceColor = "device_color"
        case platform
        case connectorVersion = "connector_version"
        case e2ePublicKey = "e2e_public_key"
        case endpoints
        case serverTimeMs = "server_time_ms"
    }
}

/// Decoded payload of an `aa-lan://v1?...` pairing QR code or pasted link (Spec §3).
public struct LanPairingURIPayload: Sendable, Hashable {
    public var version: Int
    public var deviceID: String
    public var e2ePublicKey: String
    public var port: Int
    public var endpoints: [LanEndpointSpec]
    public var deviceName: String?
    public var deviceColor: String?
    public var pairToken: String?

    public init(
        version: Int = 1,
        deviceID: String,
        e2ePublicKey: String,
        port: Int,
        endpoints: [LanEndpointSpec],
        deviceName: String? = nil,
        deviceColor: String? = nil,
        pairToken: String? = nil
    ) {
        self.version = version
        self.deviceID = deviceID
        self.e2ePublicKey = e2ePublicKey
        self.port = port
        self.endpoints = endpoints
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        self.pairToken = pairToken
    }
}

/// Persisted directly paired LAN / VPN host record stored locally on the client device.
public struct LanDirectDeviceRecord: Codable, Sendable, Hashable, Identifiable {
    public var id: String { deviceID }
    public var deviceID: String
    public var cloudDeviceID: String?
    public var name: String
    public var color: String?
    public var platform: String
    public var e2ePublicKey: String
    public var endpoints: [LanEndpointSpec]
    public var lastGoodEndpoint: String?
    public var pinnedEndpoint: String?
    public var addedAt: String
    public var lastConnectedAt: String?

    public init(
        deviceID: String,
        cloudDeviceID: String? = nil,
        name: String,
        color: String? = nil,
        platform: String,
        e2ePublicKey: String,
        endpoints: [LanEndpointSpec],
        lastGoodEndpoint: String? = nil,
        pinnedEndpoint: String? = nil,
        addedAt: String = ISO8601DateFormatter().string(from: Date()),
        lastConnectedAt: String? = nil
    ) {
        self.deviceID = deviceID
        self.cloudDeviceID = cloudDeviceID
        self.name = name
        self.color = color
        self.platform = platform
        self.e2ePublicKey = e2ePublicKey
        self.endpoints = endpoints
        self.lastGoodEndpoint = lastGoodEndpoint
        self.pinnedEndpoint = pinnedEndpoint
        self.addedAt = addedAt
        self.lastConnectedAt = lastConnectedAt
    }

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case cloudDeviceID = "cloud_device_id"
        case name
        case color
        case platform
        case e2ePublicKey = "e2e_public_key"
        case endpoints
        case lastGoodEndpoint = "last_good_endpoint"
        case pinnedEndpoint = "pinned_endpoint"
        case addedAt = "added_at"
        case lastConnectedAt = "last_connected_at"
    }
}

/// Runtime metadata for a strictly 1-hop relayed device exposed by either a direct LAN jump host
/// (`viaCloud == false`) or an owned cloud account host (`viaCloud == true`).
public struct LanRelayedDeviceMeta: Sendable, Hashable, Identifiable {
    public var id: String { peerDeviceID }
    public var peerDeviceID: String
    public var cloudDeviceID: String?
    public var name: String
    public var color: String?
    public var platform: String
    public var e2ePublicKey: String?
    public var status: String
    public var lastError: String?
    public var relayHostDeviceID: String
    public var relayHostName: String
    public var activeEndpoint: String?
    public var activeEndpointKind: String?
    public var viaCloud: Bool
    public var allowRelay: Bool

    public init(
        peerDeviceID: String,
        cloudDeviceID: String? = nil,
        name: String,
        color: String? = nil,
        platform: String,
        e2ePublicKey: String? = nil,
        status: String,
        lastError: String? = nil,
        relayHostDeviceID: String,
        relayHostName: String,
        activeEndpoint: String? = nil,
        activeEndpointKind: String? = nil,
        viaCloud: Bool = false,
        allowRelay: Bool = true
    ) {
        self.peerDeviceID = peerDeviceID
        self.cloudDeviceID = cloudDeviceID
        self.name = name
        self.color = color
        self.platform = platform
        self.e2ePublicKey = e2ePublicKey
        self.status = status
        self.lastError = lastError
        self.relayHostDeviceID = relayHostDeviceID
        self.relayHostName = relayHostName
        self.activeEndpoint = activeEndpoint
        self.activeEndpointKind = activeEndpointKind
        self.viaCloud = viaCloud
        self.allowRelay = allowRelay
    }

    public init(
        peer: LanRelayedPeerInfo,
        hostDeviceIDOverride: String? = nil,
        hostNameOverride: String? = nil,
        viaCloud: Bool = false
    ) {
        self.peerDeviceID = peer.peerDeviceID
        self.cloudDeviceID = peer.cloudDeviceID
        self.name = peer.name
        self.color = peer.deviceColor
        self.platform = peer.platform ?? "unknown"
        self.e2ePublicKey = peer.e2ePublicKey
        self.status = peer.status
        self.lastError = peer.lastError
        self.relayHostDeviceID = hostDeviceIDOverride ?? peer.relayHostDeviceID
        self.relayHostName = hostNameOverride ?? peer.relayHostName
        self.activeEndpoint = peer.activeEndpoint
        self.activeEndpointKind = peer.activeEndpointKind
        self.viaCloud = viaCloud
        self.allowRelay = peer.allowRelay ?? true
    }
}

/// Active transport status for a directly connected LAN host.
public struct LanDirectConnectionStatus: Sendable, Hashable {
    public var activeEndpoint: String?
    public var activeEndpointKind: String?
    public var latencyMs: Int?
    public var lastError: String?

    public init(
        activeEndpoint: String? = nil,
        activeEndpointKind: String? = nil,
        latencyMs: Int? = nil,
        lastError: String? = nil
    ) {
        self.activeEndpoint = activeEndpoint
        self.activeEndpointKind = activeEndpointKind
        self.latencyMs = latencyMs
        self.lastError = lastError
    }
}

/// Discovered host surfaced by Bonjour (`_agents-anywhere._tcp`).
public struct LanDiscoveredHost: Sendable, Hashable, Identifiable {
    public var id: String { deviceID }
    public var deviceID: String
    public var name: String
    public var port: Int
    public var platform: String
    public var color: String?
    public var endpoints: [LanEndpointSpec]
    public var alreadyInList: Bool

    public init(
        deviceID: String,
        name: String,
        port: Int,
        platform: String = "unknown",
        color: String? = nil,
        endpoints: [LanEndpointSpec],
        alreadyInList: Bool = false
    ) {
        self.deviceID = deviceID
        self.name = name
        self.port = port
        self.platform = platform
        self.color = color
        self.endpoints = endpoints
        self.alreadyInList = alreadyInList
    }
}

public enum LanErrorCode: String, Codable, Sendable, Hashable {
    case invalidPairingURI = "invalid_pairing_uri"
    case invalidEndpoints = "invalid_endpoints"
    case unreachable = "unreachable"
    case invalidHello = "invalid_hello_payload"
    case deviceIDMismatch = "device_id_mismatch"
    case e2ePublicKeyMismatch = "e2e_public_key_mismatch"
    case deviceAlreadyInList = "device_already_in_list"
    case cannotAddSelf = "cannot_add_self"
    case invalidPairToken = "invalid_pair_token"
    case clientNotPaired = "client_not_paired"
    case timestampSkew = "timestamp_skew"
    case nonceReplayed = "nonce_replayed"
    case invalidProof = "invalid_proof"
    case relayHopLimit = "lan_relay_hop_limit"
    case relayHostOffline = "lan_relay_host_offline"
    case lanScopeForbidden = "lan_scope_forbidden"
    case httpError = "http_error"
}

public struct LanError: Error, LocalizedError, Sendable, Hashable {
    public let code: LanErrorCode
    public let message: String
    public let serverTimeMs: Int64?
    public let httpStatus: Int?

    public init(
        _ code: LanErrorCode,
        _ message: String,
        serverTimeMs: Int64? = nil,
        httpStatus: Int? = nil
    ) {
        self.code = code
        self.message = message
        self.serverTimeMs = serverTimeMs
        self.httpStatus = httpStatus
    }

    public var errorDescription: String? { message }
}
