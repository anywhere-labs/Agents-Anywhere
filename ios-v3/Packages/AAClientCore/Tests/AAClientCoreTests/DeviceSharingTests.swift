import Foundation
import Testing
@testable import AAClientCore

@Suite("Device Sharing models, deep links, error mapping, and tunnel metadata")
struct DeviceSharingTests {
    @Test("DeviceRecord.isShared distinguishes owned vs shared ownership cleanly")
    func ownershipClassification() {
        let owned = ListDevicesResponseDeviceRecord(
            id: "dev-1",
            name: "My Mac",
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-13T00:00:00Z",
            ownership: "owned"
        )
        #expect(!owned.isShared)
        #expect(owned.trimmedOwnerDisplayName == nil)

        let shared = ListDevicesResponseDeviceRecord(
            id: "dev-2",
            name: "Alice Mac",
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "encrypted",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-13T00:00:00Z",
            ownership: "shared",
            shareID: "shr_123",
            shareRole: "collaborator",
            ownerDisplayName: "  Alice  "
        )
        #expect(shared.isShared)
        #expect(shared.trimmedOwnerDisplayName == "Alice")
    }

    @Test("ShareInviteDeepLink parses Universal Links, hash tokens, custom schemes, and pasted tokens")
    func deepLinkParsing() {
        let queryURL = URL(string: "https://aa.example.com/share/accept?token=tok_query_123")!
        let parsedQuery = ShareInviteDeepLink.parse(queryURL)
        #expect(parsedQuery?.token == "tok_query_123")
        #expect(parsedQuery?.serverOrigin == "https://aa.example.com")

        let hashURL = URL(string: "https://aa.example.com:8443/share/accept#token=tok_hash_456")!
        let parsedHash = ShareInviteDeepLink.parse(hashURL)
        #expect(parsedHash?.token == "tok_hash_456")
        #expect(parsedHash?.serverOrigin == "https://aa.example.com:8443")

        let schemeURL = URL(string: "agents-anywhere://share/accept?token=tok_scheme_789")!
        let parsedScheme = ShareInviteDeepLink.parse(schemeURL)
        #expect(parsedScheme?.token == "tok_scheme_789")
        #expect(parsedScheme?.serverOrigin == nil)

        let schemeHashURL = URL(string: "agents-anywhere://share/accept#token=tok_scheme_hash")!
        #expect(ShareInviteDeepLink.parse(schemeHashURL)?.token == "tok_scheme_hash")

        let rawToken = ShareInviteDeepLink.parseRawInput("  shr_tok_abcdef123456  ")
        #expect(rawToken?.token == "shr_tok_abcdef123456")

        let nonShareURL = URL(string: "https://aa.example.com/devices/dev-1")!
        #expect(ShareInviteDeepLink.parse(nonShareURL) == nil)
    }

    @Test("MappedShareInviteError maps all 6 server-v3 share error codes and account-switch flags")
    func shareErrorMapping() {
        let selfErr = MappedShareInviteError.map(ControlHTTPError.serverError(status: 400, code: "cannot_share_self", message: ""))
        #expect(selfErr.allowAccountSwitch == true)
        #expect(selfErr.message.contains("自己"))

        let emailErr = MappedShareInviteError.map(ControlHTTPError.forbidden("", code: "invite_email_mismatch"))
        #expect(emailErr.allowAccountSwitch == true)
        #expect(emailErr.message.contains("邮箱"))

        let revokedErr = MappedShareInviteError.map(ControlHTTPError.serverError(status: 410, code: "share_invite_revoked", message: ""))
        #expect(revokedErr.allowAccountSwitch == false)
        #expect(revokedErr.message.contains("撤销"))

        let expiredErr = MappedShareInviteError.map(ControlHTTPError.serverError(status: 410, code: "share_invite_expired", message: ""))
        #expect(expiredErr.allowAccountSwitch == false)
        #expect(expiredErr.message.contains("过期"))

        let exhaustedErr = MappedShareInviteError.map(ControlHTTPError.serverError(status: 410, code: "share_invite_exhausted", message: ""))
        #expect(exhaustedErr.allowAccountSwitch == false)
        #expect(exhaustedErr.message.contains("上限"))

        let notFoundErr = MappedShareInviteError.map(ControlHTTPError.notFound("", code: "share_invite_not_found"))
        #expect(notFoundErr.allowAccountSwitch == false)
        #expect(notFoundErr.message.contains("找不到"))
    }

    @Test("DeviceTunnelPool default metadata attaches aa-client-platform and truncates aa-client-user-name to 64 chars")
    func tunnelUserNameMetadata() {
        let empty = DeviceTunnelPool.makeDefaultMetadata(userName: "   ")
        #expect(empty[DeviceTunnelPool.clientPlatformMetadataKey] == "ios")
        #expect(empty[DeviceTunnelPool.clientUserNameMetadataKey] == nil)

        let normal = DeviceTunnelPool.makeDefaultMetadata(userName: "  Alice Chen  ")
        #expect(normal[DeviceTunnelPool.clientPlatformMetadataKey] == "ios")
        #expect(normal[DeviceTunnelPool.clientUserNameMetadataKey] == "Alice Chen")

        let longName = String(repeating: "A", count: 80)
        let truncated = DeviceTunnelPool.makeDefaultMetadata(userName: longName)
        #expect(truncated[DeviceTunnelPool.clientUserNameMetadataKey]?.count == 64)
    }

    @Test("DeviceSharingPolicy derives master switch, disable confirm, reusable link request, and invite copy")
    func sharingPolicyAlignment() throws {
        // Master toggle defaults OFF when both lists are empty and user has not turned it on.
        #expect(!DeviceSharingPolicy.isSharingEnabled(sharesCount: 0, invitesCount: 0, userEnabled: false))
        #expect(DeviceSharingPolicy.isSharingEnabled(sharesCount: 0, invitesCount: 0, userEnabled: true))
        #expect(DeviceSharingPolicy.isSharingEnabled(sharesCount: 1, invitesCount: 0, userEnabled: false))
        #expect(DeviceSharingPolicy.isSharingEnabled(sharesCount: 0, invitesCount: 1, userEnabled: false))

        // Disable confirmation is skipped only when both lists are empty.
        #expect(!DeviceSharingPolicy.toggleOffRequiresConfirmation(sharesCount: 0, invitesCount: 0))
        #expect(DeviceSharingPolicy.toggleOffRequiresConfirmation(sharesCount: 1, invitesCount: 0))
        #expect(DeviceSharingPolicy.toggleOffRequiresConfirmation(sharesCount: 0, invitesCount: 2))

        // Expiry-only reusable invite payload omits invitee_email and pins max_uses=20.
        let req = DeviceSharingPolicy.makeReusableInviteRequest(expiresInHours: 24)
        #expect(req.inviteeEmail == nil)
        #expect(req.expiresInHours == 24)
        #expect(req.maxUses == 20)
        let encoded = try JSONEncoder().encode(req)
        let json = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        #expect(json?["invitee_email"] == nil)
        #expect(json?["expires_in_hours"] as? Int == 24)
        #expect(json?["max_uses"] as? Int == 20)

        let fallbackReq = DeviceSharingPolicy.makeReusableInviteRequest(expiresInHours: 0)
        #expect(fallbackReq.expiresInHours == 168)
        #expect(fallbackReq.maxUses == 20)

        // Active invite row labels & legacy email compatibility.
        #expect(DeviceSharingPolicy.inviteAcceptanceSummary(useCount: 0) == "尚无人接受")
        #expect(DeviceSharingPolicy.inviteAcceptanceSummary(useCount: 3) == "已有 3 人接受")
        #expect(DeviceSharingPolicy.inviteTitle(expiresAtText: "12月20日 21:00", inviteeEmail: nil) == "有效期至 12月20日 21:00")
        #expect(DeviceSharingPolicy.inviteTitle(expiresAtText: "12月20日 21:00", inviteeEmail: "  ") == "有效期至 12月20日 21:00")
        #expect(
            DeviceSharingPolicy.inviteTitle(expiresAtText: "12月20日 21:00", inviteeEmail: "bob@example.com")
                == "有效期至 12月20日 21:00 · 仅限 bob@example.com"
        )
    }
}
