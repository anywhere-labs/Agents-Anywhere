// Device Sharing models, deep-link parsing, and error mapping aligned 1:1 with
// `server-v3/aa_control/api/shares.py` (PR #1063) and `web-v3/app/share/accept/page.tsx` (PR #1067).

import Foundation

public extension ListDevicesResponseDeviceRecord {
    var isShared: Bool {
        ownership == "shared"
    }

    var trimmedOwnerDisplayName: String? {
        guard let raw = ownerDisplayName?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        return raw
    }
}

public extension DeviceRecord {
    var isShared: Bool {
        ownership == "shared"
    }
}

public struct DeviceShareMemberView: Codable, Sendable, Hashable, Identifiable {
    public var id: String { shareID }
    public var shareID: String
    public var deviceID: String
    public var guestUserID: String
    public var guestEmail: String?
    public var guestDisplayName: String
    public var guestAvatar: String?
    public var role: String
    public var status: String
    public var createdAt: String
    /// Live collaborator tunnel connection indicator (additive from newer `server-v3`; `nil` on older servers).
    public var connected: Bool?
    /// Active concurrent connections for this collaborator (additive from newer `server-v3`; `nil` on older servers).
    public var activeConnections: Int?

    enum CodingKeys: String, CodingKey {
        case shareID = "share_id"
        case deviceID = "device_id"
        case guestUserID = "guest_user_id"
        case guestEmail = "guest_email"
        case guestDisplayName = "guest_display_name"
        case guestAvatar = "guest_avatar"
        case role
        case status
        case createdAt = "created_at"
        case connected
        case activeConnections = "active_connections"
    }

    public init(
        shareID: String,
        deviceID: String,
        guestUserID: String,
        guestEmail: String? = nil,
        guestDisplayName: String,
        guestAvatar: String? = nil,
        role: String = "collaborator",
        status: String = "active",
        createdAt: String,
        connected: Bool? = nil,
        activeConnections: Int? = nil
    ) {
        self.shareID = shareID
        self.deviceID = deviceID
        self.guestUserID = guestUserID
        self.guestEmail = guestEmail
        self.guestDisplayName = guestDisplayName
        self.guestAvatar = guestAvatar
        self.role = role
        self.status = status
        self.createdAt = createdAt
        self.connected = connected
        self.activeConnections = activeConnections
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        shareID = try c.decode(String.self, forKey: .shareID)
        deviceID = try c.decode(String.self, forKey: .deviceID)
        guestUserID = try c.decode(String.self, forKey: .guestUserID)
        guestEmail = try c.decodeIfPresent(String.self, forKey: .guestEmail)
        guestDisplayName = try c.decodeIfPresent(String.self, forKey: .guestDisplayName) ?? ""
        guestAvatar = try c.decodeIfPresent(String.self, forKey: .guestAvatar)
        role = try c.decodeIfPresent(String.self, forKey: .role) ?? "collaborator"
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "active"
        createdAt = try c.decode(String.self, forKey: .createdAt)
        connected = try c.decodeIfPresent(Bool.self, forKey: .connected)
        activeConnections = try c.decodeIfPresent(Int.self, forKey: .activeConnections)
    }
}

public struct DeviceShareInviteView: Codable, Sendable, Hashable, Identifiable {
    public var id: String { inviteID }
    public var inviteID: String
    public var deviceID: String
    public var inviteeEmail: String?
    public var role: String
    public var maxUses: Int
    public var useCount: Int
    public var expiresAt: String
    public var createdAt: String

    enum CodingKeys: String, CodingKey {
        case inviteID = "invite_id"
        case deviceID = "device_id"
        case inviteeEmail = "invitee_email"
        case role
        case maxUses = "max_uses"
        case useCount = "use_count"
        case expiresAt = "expires_at"
        case createdAt = "created_at"
    }

    public init(
        inviteID: String,
        deviceID: String,
        inviteeEmail: String? = nil,
        role: String = "collaborator",
        maxUses: Int = 1,
        useCount: Int = 0,
        expiresAt: String,
        createdAt: String
    ) {
        self.inviteID = inviteID
        self.deviceID = deviceID
        self.inviteeEmail = inviteeEmail
        self.role = role
        self.maxUses = maxUses
        self.useCount = useCount
        self.expiresAt = expiresAt
        self.createdAt = createdAt
    }
}

public struct DeviceSharesListResponse: Codable, Sendable, Hashable {
    public var deviceID: String
    public var shares: [DeviceShareMemberView]
    public var invites: [DeviceShareInviteView]

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case shares
        case invites
    }

    public init(deviceID: String, shares: [DeviceShareMemberView], invites: [DeviceShareInviteView]) {
        self.deviceID = deviceID
        self.shares = shares
        self.invites = invites
    }
}

public struct CreateShareInviteRequest: Codable, Sendable, Hashable {
    public var inviteeEmail: String?
    public var expiresInHours: Int?
    public var maxUses: Int?

    enum CodingKeys: String, CodingKey {
        case inviteeEmail = "invitee_email"
        case expiresInHours = "expires_in_hours"
        case maxUses = "max_uses"
    }

    public init(inviteeEmail: String? = nil, expiresInHours: Int? = nil, maxUses: Int? = nil) {
        self.inviteeEmail = inviteeEmail
        self.expiresInHours = expiresInHours
        self.maxUses = maxUses
    }
}

/// Pure UI/business policy helpers for Owner-side Device Sharing (`设备设置 › 分享`),
/// aligned 1:1 with Web/Desktop v3 PR #1068 (`device-share-panel.tsx`).
public enum DeviceSharingPolicy {
    /// Matches `server-v3`'s `MAX_ACTIVE_SHARES_PER_DEVICE` so links remain reusable
    /// throughout their validity window without exposing a confusing use-count selector.
    public static let reusableInviteMaxUses = 20
    public static let defaultInviteExpiryHours = 168
    public static let expiryHourOptions: [Int] = [1, 24, 168, 720]

    /// Builds an expiry-only reusable invite request (`invitee_email` is intentionally omitted).
    public static func makeReusableInviteRequest(expiresInHours: Int) -> CreateShareInviteRequest {
        let validHours = expiresInHours > 0 ? expiresInHours : defaultInviteExpiryHours
        return CreateShareInviteRequest(
            inviteeEmail: nil,
            expiresInHours: validHours,
            maxUses: reusableInviteMaxUses
        )
    }

    /// Derives the master toggle state from live server lists plus explicit user activation
    /// so an idle device with zero collaborators/invites always starts OFF.
    public static func isSharingEnabled(sharesCount: Int, invitesCount: Int, userEnabled: Bool) -> Bool {
        (sharesCount > 0 || invitesCount > 0) || userEnabled
    }

    /// Turning sharing OFF only requires destructive confirmation when active collaborators or links exist.
    public static func toggleOffRequiresConfirmation(sharesCount: Int, invitesCount: Int) -> Bool {
        sharesCount > 0 || invitesCount > 0
    }

    public static func inviteAcceptanceSummary(useCount: Int) -> String {
        useCount > 0 ? "已有 \(useCount) 人接受" : "尚无人接受"
    }

    public static func inviteTitle(expiresAtText: String, inviteeEmail: String?) -> String {
        let base = "有效期至 \(expiresAtText)"
        if let email = inviteeEmail?.trimmingCharacters(in: .whitespacesAndNewlines), !email.isEmpty {
            return "\(base) · 仅限 \(email)"
        }
        return base
    }
}

public struct CreateShareInviteResponse: Codable, Sendable, Hashable {
    public var invite: DeviceShareInviteView
    public var token: String
    public var shareURL: String

    enum CodingKeys: String, CodingKey {
        case invite
        case token
        case shareURL = "share_url"
    }

    public init(invite: DeviceShareInviteView, token: String, shareURL: String) {
        self.invite = invite
        self.token = token
        self.shareURL = shareURL
    }
}

public struct ShareInvitePreviewResponse: Codable, Sendable, Hashable {
    public var inviteID: String
    public var deviceID: String
    public var deviceName: String
    public var devicePlatform: String
    public var deviceModeHint: String
    public var devicePresence: String
    public var ownerDisplayName: String
    public var inviteeEmail: String?
    public var role: String
    public var expiresAt: String
    public var requiresHostPairing: Bool
    public var alreadyAccepted: Bool

    enum CodingKeys: String, CodingKey {
        case inviteID = "invite_id"
        case deviceID = "device_id"
        case deviceName = "device_name"
        case devicePlatform = "device_platform"
        case deviceModeHint = "device_mode_hint"
        case devicePresence = "device_presence"
        case ownerDisplayName = "owner_display_name"
        case inviteeEmail = "invitee_email"
        case role
        case expiresAt = "expires_at"
        case requiresHostPairing = "requires_host_pairing"
        case alreadyAccepted = "already_accepted"
    }

    public init(
        inviteID: String,
        deviceID: String,
        deviceName: String,
        devicePlatform: String,
        deviceModeHint: String,
        devicePresence: String,
        ownerDisplayName: String,
        inviteeEmail: String? = nil,
        role: String = "collaborator",
        expiresAt: String,
        requiresHostPairing: Bool,
        alreadyAccepted: Bool
    ) {
        self.inviteID = inviteID
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.devicePlatform = devicePlatform
        self.deviceModeHint = deviceModeHint
        self.devicePresence = devicePresence
        self.ownerDisplayName = ownerDisplayName
        self.inviteeEmail = inviteeEmail
        self.role = role
        self.expiresAt = expiresAt
        self.requiresHostPairing = requiresHostPairing
        self.alreadyAccepted = alreadyAccepted
    }
}

public struct AcceptShareInviteResponse: Codable, Sendable, Hashable {
    public var share: DeviceShareMemberView
    public var device: ListDevicesResponseDeviceRecord
    public var requiresHostPairing: Bool

    enum CodingKeys: String, CodingKey {
        case share
        case device
        case requiresHostPairing = "requires_host_pairing"
    }

    public init(share: DeviceShareMemberView, device: ListDevicesResponseDeviceRecord, requiresHostPairing: Bool) {
        self.share = share
        self.device = device
        self.requiresHostPairing = requiresHostPairing
    }
}

public struct RevokeShareResponse: Codable, Sendable, Hashable {
    public var ok: Bool
    public var revokedTunnels: Int
    public var deviceNotified: Bool

    enum CodingKeys: String, CodingKey {
        case ok
        case revokedTunnels = "revoked_tunnels"
        case deviceNotified = "device_notified"
    }

    public init(ok: Bool, revokedTunnels: Int = 0, deviceNotified: Bool = false) {
        self.ok = ok
        self.revokedTunnels = revokedTunnels
        self.deviceNotified = deviceNotified
    }
}

public struct ShareInviteDeepLink: Sendable, Hashable, Identifiable {
    public var id: String { token }
    public let token: String
    /// Optional server origin extracted from Universal Links (e.g. `https://aa.example.com`).
    public let serverOrigin: String?

    public init(token: String, serverOrigin: String? = nil) {
        self.token = token
        self.serverOrigin = serverOrigin
    }

    /// Parses both Universal Links (`https://<host>/share/accept?token=...` or `#token=...`) and
    /// custom URL schemes (`agents-anywhere://share/accept?token=...`, `agents-anywhere-alpha://...`, or `#token=...`).
    public static func parse(
        _ url: URL,
        channelConfig: AppChannelConfig = .current
    ) -> ShareInviteDeepLink? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
        let scheme = components.scheme?.lowercased() ?? ""
        let isCustom = channelConfig.acceptsURLScheme(scheme)
        let isWeb = scheme == "https" || scheme == "http"
        guard isCustom || isWeb else { return nil }

        let pathSegments = components.path
            .split(separator: "/")
            .map { $0.lowercased() }
        let hostLower = components.host?.lowercased() ?? ""

        let isShareAcceptRoute: Bool
        if isCustom {
            isShareAcceptRoute =
                (hostLower == "share" && pathSegments == ["accept"])
                || (hostLower.isEmpty && pathSegments == ["share", "accept"])
        } else {
            isShareAcceptRoute = pathSegments.suffix(2) == ["share", "accept"]
        }
        guard isShareAcceptRoute else { return nil }

        let queryToken = components.queryItems?
            .first(where: { $0.name == "token" })?
            .value?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let fragmentToken: String? = {
            guard let rawFragment = components.fragment, !rawFragment.isEmpty else { return nil }
            var fake = URLComponents()
            fake.percentEncodedQuery = rawFragment
            return fake.queryItems?
                .first(where: { $0.name == "token" })?
                .value?
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }()

        let resolvedToken = (queryToken?.isEmpty == false ? queryToken : nil)
            ?? (fragmentToken?.isEmpty == false ? fragmentToken : nil)
        guard let resolvedToken, !resolvedToken.isEmpty else { return nil }

        let origin: String?
        if isWeb, let host = components.host, !host.isEmpty {
            if let port = components.port {
                origin = "\(scheme)://\(host):\(port)"
            } else {
                origin = "\(scheme)://\(host)"
            }
        } else {
            origin = nil
        }
        return ShareInviteDeepLink(token: resolvedToken, serverOrigin: origin)
    }

    /// Accepts either a full invite URL or a raw share token pasted by the user.
    public static func parseRawInput(
        _ raw: String,
        channelConfig: AppChannelConfig = .current
    ) -> ShareInviteDeepLink? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let url = URL(string: trimmed), let parsed = parse(url, channelConfig: channelConfig) {
            return parsed
        }
        if !trimmed.contains("://") && !trimmed.contains("/") && !trimmed.contains(where: \.isWhitespace) && trimmed.count >= 8 {
            return ShareInviteDeepLink(token: trimmed, serverOrigin: nil)
        }
        return nil
    }
}

public struct MappedShareInviteError: Sendable, Hashable {
    public let message: String
    public let allowAccountSwitch: Bool

    public init(message: String, allowAccountSwitch: Bool) {
        self.message = message
        self.allowAccountSwitch = allowAccountSwitch
    }

    public static func map(_ error: Error) -> MappedShareInviteError {
        if let http = error as? ControlHTTPError, let code = http.errorCode {
            switch code {
            case "cannot_share_self":
                return MappedShareInviteError(
                    message: "不能接受自己发出的设备共享邀请。",
                    allowAccountSwitch: true
                )
            case "invite_email_mismatch":
                return MappedShareInviteError(
                    message: "此邀请限定其他邮箱接收，请切换至对应账号后重试。",
                    allowAccountSwitch: true
                )
            case "share_invite_revoked":
                return MappedShareInviteError(
                    message: "此邀请链接已被设备所有者撤销。",
                    allowAccountSwitch: false
                )
            case "share_invite_expired":
                return MappedShareInviteError(
                    message: "此邀请链接已过期，请向设备所有者重新获取。",
                    allowAccountSwitch: false
                )
            case "share_invite_exhausted":
                return MappedShareInviteError(
                    message: "此邀请链接已达到使用上限，请向设备所有者重新获取。",
                    allowAccountSwitch: false
                )
            case "share_invite_not_found":
                return MappedShareInviteError(
                    message: "找不到此邀请链接，请检查链接是否完整。",
                    allowAccountSwitch: false
                )
            default:
                break
            }
        }
        let msg = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        return MappedShareInviteError(
            message: msg.isEmpty ? "找不到此邀请链接，请检查链接是否完整。" : msg,
            allowAccountSwitch: false
        )
    }
}
