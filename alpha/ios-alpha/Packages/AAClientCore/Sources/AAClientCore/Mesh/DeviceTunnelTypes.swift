// Value types and service/retry whitelists shared by `DeviceTunnelPool` and `TunnelDeviceRPC`.

import Foundation
import MeshCall

public struct DeviceTunnelInfo: Sendable, Hashable {
    public let deviceID: String
    public let encrypted: Bool
    public let tunnelID: String
    public let isLan: Bool
    public let isRelayed: Bool
    public let isCloudRelayed: Bool
    public let activeEndpoint: String?
    public let activeEndpointKind: String?
    public let relayHostDeviceID: String?

    public init(
        deviceID: String,
        encrypted: Bool,
        tunnelID: String,
        isLan: Bool = false,
        isRelayed: Bool = false,
        isCloudRelayed: Bool = false,
        activeEndpoint: String? = nil,
        activeEndpointKind: String? = nil,
        relayHostDeviceID: String? = nil
    ) {
        self.deviceID = deviceID
        self.encrypted = encrypted
        self.tunnelID = tunnelID
        self.isLan = isLan
        self.isRelayed = isRelayed
        self.isCloudRelayed = isCloudRelayed
        self.activeEndpoint = activeEndpoint
        self.activeEndpointKind = activeEndpointKind
        self.relayHostDeviceID = relayHostDeviceID
    }
}

public struct LanPeersListResult: Sendable, Hashable {
    public let supported: Bool
    public let peers: [LanRelayedPeerInfo]

    public init(supported: Bool, peers: [LanRelayedPeerInfo]) {
        self.supported = supported
        self.peers = peers
    }
}

public enum DeviceBusinessServices {
    public static let allowed: Set<String> = [
        "aap.v1.Agents",
        "aap.v1.Sessions",
        "aa.v3.Agents",
        "aa.v3.Device",
        "aa.v3.Terminals",
        "aa.v3.Logs",
        "aa.v3.Previews",
    ]

    public static func isAllowed(_ service: String) -> Bool {
        allowed.contains(service)
    }

    private static let idempotentMethodsByService: [String: Set<String>] = [
        "aap.v1.Agents": [
            "get_agents",
            "inspect_context",
        ],
        "aap.v1.Sessions": [
            "get_sessions",
            "get_session",
            "get_snapshot",
            "get_timeline",
            "get_commands",
            "get_slot",
            "rename",
            "delete",
            "cancel_queued",
            "set_selections",
        ],
        "aa.v3.Device": [
            "info",
            "list_projects",
            "ensure_project",
            "update_project",
            "reorder_project",
            "delete_project",
            "update_settings",
            "set_session_pinned",
            "reorder_session",
            "mark_session_read",
            "set_session_layout",
            "update_session_tab",
            "close_session_tabs",
            "reorder_session_tabs",
            "rename_session",
            "set_session_archived",
            "export_session_context",
            "fs_list",
            "fs_search",
            "fs_stat",
            "fs_read",
            "git_status",
            "git_diff",
            "lan_list_peers",
            "lan_set_peer_relay",
            "lan_get_info",
            "lan_list_paired_clients",
            "list_paired_clients",
        ],
        "aa.v3.Agents": [
            "list",
            "get_config",
            "subscription_usage",
            "check_updates",
            "probe_models",
        ],
        "aa.v3.Logs": [
            "list",
            "read",
            "tail",
            "get",
            "query",
        ],
        "aa.v3.Previews": [
            "list",
            "get",
        ],
        "aa.v3.Terminals": [
            "list",
            "get",
            "resize",
        ],
    ]

    /// Single source of truth for whether a generic unary device RPC is safe to auto-retry after
    /// transport dispatch on `.unavailable`. Defaults to `false` (pre-dispatch retry only) so
    /// non-idempotent mutations (`fork`, `run_action`, `run_command`, `promote_queued`, `interact`,
    /// `interrupt`, `create`, `Terminals/exec`, `Device/fs_mkdir`, etc.) are never blindly executed twice.
    public static func isPostDispatchRetrySafe(
        service: String,
        method: String,
        payload: JSONValue? = nil,
        options: CallOptions = CallOptions()
    ) -> Bool {
        if options.idempotent || options.idempotencyKey != nil {
            return true
        }
        if service == AAPServiceName.sessions && method == "send" {
            if let raw = payload?["client_msg_id"]?.stringValue,
               !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
            return false
        }
        return idempotentMethodsByService[service]?.contains(method) ?? false
    }
}
