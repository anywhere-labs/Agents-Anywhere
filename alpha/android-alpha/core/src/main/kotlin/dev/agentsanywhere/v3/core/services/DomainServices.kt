/*
 * Canonical Cordis-Lite v0.3 Layer 4 domain service keys (`DomainKeys`), forward-compatible
 * marker contracts, and unified core domain mount helper (`mountCoreDomainServices`).
 *
 * 1:1 mirror of iOS `AAClientCore/Services/DomainServices.swift`.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ServiceKey
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService

/** Marker contract for the Layer 4 workspace & sidebar sync domain service. */
public interface WorkspaceSyncDomain

/** Marker contract for the Layer 4 active conversation sync domain service. */
public interface ConversationSyncDomain

/** Marker contract for the Layer 4 SAS pairing, device trust, and share domain service. */
public interface DeviceTrustDomain

/** Marker contract for the Layer 4 native WebView bridge transport domain service. */
public interface BridgeTransportDomain

/**
 * Canonical Cordis-Lite service keys for Layer 4 domain services shared across Android (`:core`)
 * and iOS (`AAClientCore`).
 */
public object DomainKeys {
    public val accountSession: ServiceKey<AccountSessionService> = ServiceKey("domain:accountSession")
    public val deviceTopology: ServiceKey<DeviceTopologyService> = ServiceKey("domain:deviceTopology")
    public val workspaceSync: ServiceKey<WorkspaceSyncDomain> = ServiceKey("domain:workspaceSync")
    public val conversationSync: ServiceKey<ConversationSyncDomain> = ServiceKey("domain:conversationSync")
    public val deviceTrust: ServiceKey<DeviceTrustDomain> = ServiceKey("domain:deviceTrust")
    public val bridgeTransport: ServiceKey<BridgeTransportDomain> = ServiceKey("domain:bridgeTransport")
}

/** Bundle of core Layer 4 domain services mounted onto `appScope`. */
public data class MountedCoreDomains(
    public val accountSession: AccountSessionService,
    public val deviceTopology: DeviceTopologyService,
    public val deviceTrust: DeviceTrustDomain? = null,
    public val workspaceSync: WorkspaceSyncDomain? = null,
    public val conversationSync: ConversationSyncDomain? = null,
)

/**
 * Provides all `appScope`-level Layer 4 domain services (`accountSession`, `deviceTopology`,
 * and optional `deviceTrust`, `workspaceSync`, `conversationSync`) onto [appScope].
 */
public fun mountCoreDomainServices(
    appScope: Scope,
    accountSession: AccountSessionService,
    deviceTopology: DeviceTopologyService,
    deviceTrust: DeviceTrustDomain? = null,
    workspaceSync: WorkspaceSyncDomain? = null,
    conversationSync: ConversationSyncDomain? = null,
): MountedCoreDomains {
    appScope.provide(DomainKeys.accountSession, accountSession)
    appScope.provide(DomainKeys.deviceTopology, deviceTopology)
    if (deviceTrust != null) {
        appScope.provide(DomainKeys.deviceTrust, deviceTrust)
    }
    if (workspaceSync != null) {
        appScope.provide(DomainKeys.workspaceSync, workspaceSync)
    }
    if (conversationSync != null) {
        appScope.provide(DomainKeys.conversationSync, conversationSync)
    }
    return MountedCoreDomains(
        accountSession = accountSession,
        deviceTopology = deviceTopology,
        deviceTrust = deviceTrust,
        workspaceSync = workspaceSync,
        conversationSync = conversationSync,
    )
}
