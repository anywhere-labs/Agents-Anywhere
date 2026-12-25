// Canonical Cordis-Lite v0.3 Layer 4 domain service keys (`DomainKeys`), forward-compatible
// marker contracts, and unified core domain mount helper (`mountCoreDomainServices`).
//
// 1:1 mirror of Android `:core/services/DomainServices.kt`.

import Foundation

/// Marker contract for the Layer 4 workspace & sidebar sync domain service.
public protocol WorkspaceSyncDomain: Sendable {}

/// Marker contract for the Layer 4 active conversation sync domain service.
public protocol ConversationSyncDomain: Sendable {}

/// Marker contract for the Layer 4 SAS pairing, device trust, and share domain service.
public protocol DeviceTrustDomain: Sendable {}

/// Marker contract for the Layer 4 native WebView bridge transport domain service.
public protocol BridgeTransportDomain: Sendable {}

/// Canonical Cordis-Lite service keys for Layer 4 domain services shared across iOS (`AAClientCore`)
/// and Android (`:core`).
public enum DomainKeys {
    public static let accountSession = ServiceKey<AccountSessionService>("domain:accountSession")
    public static let deviceTopology = ServiceKey<DeviceTopologyService>("domain:deviceTopology")
    public static let workspaceSync = ServiceKey<any WorkspaceSyncDomain>("domain:workspaceSync")
    public static let conversationSync = ServiceKey<any ConversationSyncDomain>("domain:conversationSync")
    public static let deviceTrust = ServiceKey<any DeviceTrustDomain>("domain:deviceTrust")
    public static let bridgeTransport = ServiceKey<any BridgeTransportDomain>("domain:bridgeTransport")
}

/// Bundle of core Layer 4 domain services mounted onto `appScope`.
public struct MountedCoreDomains: Sendable {
    public let accountSession: AccountSessionService
    public let deviceTopology: DeviceTopologyService

    public init(
        accountSession: AccountSessionService,
        deviceTopology: DeviceTopologyService
    ) {
        self.accountSession = accountSession
        self.deviceTopology = deviceTopology
    }
}

/// Provides `DomainKeys.accountSession` and `DomainKeys.deviceTopology` on `appScope`.
@discardableResult
public func mountCoreDomainServices(
    _ appScope: Scope,
    accountSession: AccountSessionService,
    deviceTopology: DeviceTopologyService
) throws -> MountedCoreDomains {
    try appScope.provide(DomainKeys.accountSession, accountSession)
    try appScope.provide(DomainKeys.deviceTopology, deviceTopology)
    return MountedCoreDomains(
        accountSession: accountSession,
        deviceTopology: deviceTopology
    )
}
