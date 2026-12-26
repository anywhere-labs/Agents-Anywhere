/*
 * Canonical Cordis-Lite v0.3 Layer 4 domain contracts (`WorkspaceSyncDomain`,
 * `ConversationSyncDomain`, `DeviceTrustDomain`, `BridgeTransportDomain`, `LocalConfigDomain`),
 * service keys (`DomainKeys`), and unified core domain mount helper (`mountCoreDomainServices`).
 *
 * 1:1 mirror of iOS `AAClientCore/Services/DomainServices.swift`.
 *
 * ## Injection & Resolution Guide
 * - **App root composition (`AppState` / `AppModel`)**: constructs the concrete Layer 4 service
 *   implementations (`WorkspaceSyncService`, `ConversationSyncService`, `DeviceTrustService`,
 *   `BridgeTransportDispatcher`, `LocalConfigService`), mounts them once onto `appScope` (or
 *   `bridgeScope`) via `mountCoreDomainServices(...)` / `scope.provide(DomainKeys.bridgeTransport, ...)`,
 *   and exposes them as domain interface types to downstream coordinators.
 * - **Cross-domain & feature coordinators**: depend ONLY on the minimal domain interfaces below
 *   (or resolve them dynamically via `scope.require(DomainKeys.*)` / `scope.get(DomainKeys.*)`)
 *   so coordinators, hosts, and behavioral tests remain decoupled from concrete service wiring.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.config.AnyConfigKey
import dev.agentsanywhere.v3.core.config.ConfigKey
import dev.agentsanywhere.v3.core.config.ConfigScope
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopedTaskSlot
import dev.agentsanywhere.v3.core.scope.ServiceKey
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.security.DeviceTrustDecision
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.ActiveConversationHandle
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import dev.agentsanywhere.v3.core.sync.DeviceWatchSlots
import dev.agentsanywhere.v3.core.sync.WatchRetryPolicy
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import kotlin.random.Random

/** Minimal Layer 4 contract for workspace & per-device watcher orchestration. */
public interface WorkspaceSyncDomain {
    public val clock: ClockService
    public val controlWatchSlot: ScopedTaskSlot
    public val sessionsListSlot: ScopedTaskSlot
    public val isControlWatchActive: Boolean
    public val isSessionsListActive: Boolean

    public fun stopControlWatch()
    public fun stopSessionsList()
    public fun deviceSlots(deviceId: String): DeviceWatchSlots?
    public fun ensureDeviceSlots(deviceId: String): Pair<Scope, DeviceWatchSlots>?
    public fun isDeviceWatchActive(deviceId: String): Boolean
    public fun isSessionWatchActive(deviceId: String): Boolean
    public fun isCacheSaveActive(deviceId: String): Boolean
    public fun pauseDeviceSettingsWatchers()
    public fun pauseAllWatchLoopsForBackground()
    public fun stopDeviceWatchers(deviceId: String)
    public fun stopAllDeviceWatchers()

    public fun startDeviceWatch(
        deviceId: String,
        retryPolicy: WatchRetryPolicy = WatchRetryPolicy.DeviceWatch,
        jitterProvider: (Long) -> Long = { maxMs ->
            if (maxMs <= 0L) 0L else Random.nextLong(0L, maxMs + 1L)
        },
        shouldContinue: () -> Boolean = { true },
        onAttemptStart: (() -> Unit)? = null,
        classifyError: suspend (Throwable) -> Throwable = { it },
        onEvent: suspend (DeviceWatchEvent) -> Unit,
        onUnsupported: suspend () -> Unit = {},
        onTerminalError: suspend (Throwable) -> Unit = {},
        onRetryableError: suspend (Throwable) -> Unit = {},
    ): Scope?
}

/** Minimal Layer 4 contract for multi-window active conversation lifecycle & sync state. */
public interface ConversationSyncDomain {
    public val clock: ClockService
    public val currentConversation: ActiveConversationHandle?
    public val activeWindowIds: Set<String>
    public val activeConversationCount: Int
    public val currentPhase: ConversationSyncPhase
    public val awaitingFreshSnapshot: Boolean

    public fun conversation(
        windowId: String = ConversationSyncService.DEFAULT_WINDOW_ID,
    ): ActiveConversationHandle?

    public fun openConversation(
        deviceId: String,
        sessionId: String,
        windowId: String = ConversationSyncService.DEFAULT_WINDOW_ID,
    ): ActiveConversationHandle?

    public fun closeConversation(
        windowId: String = ConversationSyncService.DEFAULT_WINDOW_ID,
        ifMatching: ActiveConversationHandle? = null,
    )

    public fun closeAllConversations()
}

/** Minimal Layer 4 contract for E2EE trust lookup, anti-downgrade, and accessibility policy. */
public interface DeviceTrustDomain {
    public fun replaceTrustStore(nextStore: TrustStore)
    public fun record(deviceId: String): DeviceTrustRecord?
    public fun pinnedDeviceIds(): Set<String>

    public fun evaluate(
        deviceId: String,
        presence: String,
        modeHint: String?,
        e2ePublicKeyHint: String?,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
        lanRelayHostAccessible: Boolean = true,
    ): DeviceTrustDecision

    public fun evaluate(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
        lanRelayHostAccessible: Boolean = true,
    ): DeviceTrustDecision

    public fun isPaired(
        deviceId: String,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
    ): Boolean

    public fun isDowngraded(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
    ): Boolean

    public fun isNormalDowngraded(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
    ): Boolean

    public fun isAccessible(
        device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = DeviceTrustConnectionKind.Cloud,
        lanDirectRevoked: Boolean = false,
        lanRelayHostAccessible: Boolean = true,
    ): Boolean
}

/** Minimal Layer 4 contract for scoped `aa.native/3` WebView bridge transport dispatching. */
public interface BridgeTransportDomain {
    public fun resetRouteScope()
    public fun handle(message: WebToNativeMessage): Boolean
    public fun cancelAll(includeTerminals: Boolean = false)
}

/** Minimal Layer 4 contract for unified, scope-aware, non-sensitive client local configuration. */
public interface LocalConfigDomain {
    public val currentAccountId: String?
    public val scopePrefix: String?
    public val isDisposed: Boolean

    public fun schemaVersion(scope: ConfigScope = ConfigScope.Device): Int
    public fun hydrateSync()
    public suspend fun hydrate()
    public suspend fun hydrateAccount(accountId: String)
    public fun <T> get(key: ConfigKey<T>): T
    public fun <T> set(key: ConfigKey<T>, value: T)
    public fun <T> remove(key: ConfigKey<T>)

    public fun forAccount(accountId: String, accountScope: Scope): LocalConfigDomain
    public fun bindAccountScope(accountId: String, accountScope: Scope): LocalConfigDomain
    public fun unbindAccountScope()

    public fun scoped(prefix: String, scope: Scope): LocalConfigDomain
    public fun clearScoped()

    public fun <T> watch(
        key: ConfigKey<T>,
        scope: Scope? = null,
        onChange: (T) -> Unit,
    ): Disposable

    public fun watchGroup(
        keys: Collection<AnyConfigKey>,
        scope: Scope? = null,
        onChange: (Set<String>) -> Unit,
    ): Disposable

    public suspend fun flush()
}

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
    public val localConfig: ServiceKey<LocalConfigDomain> = ServiceKey("domain:localConfig")
}

/** Bundle of core Layer 4 domain services mounted onto `appScope`. */
public data class MountedCoreDomains(
    public val accountSession: AccountSessionService,
    public val deviceTopology: DeviceTopologyService,
    public val deviceTrust: DeviceTrustDomain? = null,
    public val workspaceSync: WorkspaceSyncDomain? = null,
    public val conversationSync: ConversationSyncDomain? = null,
    public val localConfig: LocalConfigDomain? = null,
)

/**
 * Provides all `appScope`-level Layer 4 domain services (`accountSession`, `deviceTopology`,
 * and optional `deviceTrust`, `workspaceSync`, `conversationSync`, `localConfig`) onto [appScope].
 */
public fun mountCoreDomainServices(
    appScope: Scope,
    accountSession: AccountSessionService,
    deviceTopology: DeviceTopologyService,
    deviceTrust: DeviceTrustDomain? = null,
    workspaceSync: WorkspaceSyncDomain? = null,
    conversationSync: ConversationSyncDomain? = null,
    localConfig: LocalConfigDomain? = null,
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
    if (localConfig != null) {
        appScope.provide(DomainKeys.localConfig, localConfig)
    }
    return MountedCoreDomains(
        accountSession = accountSession,
        deviceTopology = deviceTopology,
        deviceTrust = deviceTrust,
        workspaceSync = workspaceSync,
        conversationSync = conversationSync,
        localConfig = localConfig,
    )
}
