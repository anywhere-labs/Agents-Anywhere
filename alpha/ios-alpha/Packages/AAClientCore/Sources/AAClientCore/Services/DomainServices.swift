// Canonical Cordis-Lite v0.3 Layer 4 domain contracts (`WorkspaceSyncDomain`,
// `ConversationSyncDomain`, `DeviceTrustDomain`, `BridgeTransportDomain`, `LocalConfigDomain`),
// service keys (`DomainKeys`), and unified core domain mount helper (`mountCoreDomainServices`).
//
// 1:1 mirror of Android `:core/services/DomainServices.kt`.
//
// ## Injection & Resolution Guide
// - **App root composition (`AppKernel` / `AppShellAssembly`)**: constructs concrete Layer 4 services
//   (`WorkspaceSyncService`, `ConversationSyncService`, `DeviceTrustService`,
//   `BridgeTransportDispatcher`, `LocalConfigService`), mounts them once onto `appScope` (or
//   `bridgeScope`) via `mountCoreDomainServices(...)` / `scope.provide(DomainKeys.bridgeTransport, ...)`,
//   and exposes them as protocol existentials (`any *Domain`) to downstream view models and coordinators.
// - **Cross-domain & feature coordinators**: depend ONLY on the minimal domain protocols below
//   (or resolve them dynamically via `scope.require(DomainKeys.*)` / `scope.get(DomainKeys.*)`)
//   so coordinators, view controllers, and behavioral tests stay decoupled from concrete wiring.

import Foundation

/// Minimal Layer 4 contract for workspace & per-device watcher orchestration.
public protocol WorkspaceSyncDomain: Sendable {
    var clock: any ClockService { get }
    var controlWatchSlot: ScopedTaskSlot { get }
    var sessionsListSlot: ScopedTaskSlot { get }
    var isControlWatchActive: Bool { get }
    var isSessionsListActive: Bool { get }

    func stopControlWatch()
    func stopSessionsList()
    func deviceSlots(for deviceID: String) -> DeviceWatchSlots?
    func ensureDeviceSlots(for deviceID: String) -> (scope: Scope, slots: DeviceWatchSlots)?
    func isDeviceWatchActive(for deviceID: String) -> Bool
    func isSessionWatchActive(for deviceID: String) -> Bool
    func isCacheSaveActive(for deviceID: String) -> Bool
    func pauseDeviceSettingsWatchers()
    func pauseAllWatchLoopsForBackground()
    func stopDeviceWatchers(for deviceID: String)
    func stopAllDeviceWatchers()

    @discardableResult
    func startDeviceWatch(
        for deviceID: String,
        retryPolicy: WatchRetryPolicy,
        jitterProvider: @escaping @Sendable (Int64) -> Int64,
        shouldContinue: @escaping @Sendable () async -> Bool,
        onAttemptStart: (@Sendable () async -> Void)?,
        classifyError: @escaping @Sendable (any Error) async -> any Error,
        onEvent: @escaping @Sendable (DeviceWatchEvent) async -> Void,
        onUnsupported: @escaping @Sendable () async -> Void,
        onTerminalError: @escaping @Sendable (any Error) async -> Void,
        onRetryableError: @escaping @Sendable (any Error) async -> Void
    ) -> Scope?
}

public extension WorkspaceSyncDomain {
    @discardableResult
    func startDeviceWatch(
        for deviceID: String,
        retryPolicy: WatchRetryPolicy = .deviceWatch,
        jitterProvider: @escaping @Sendable (Int64) -> Int64 = { maxMs in
            maxMs > 0 ? Int64.random(in: 0...maxMs) : 0
        },
        shouldContinue: @escaping @Sendable () async -> Bool = { true },
        onAttemptStart: (@Sendable () async -> Void)? = nil,
        classifyError: @escaping @Sendable (any Error) async -> any Error = { $0 },
        onEvent: @escaping @Sendable (DeviceWatchEvent) async -> Void,
        onUnsupported: @escaping @Sendable () async -> Void = {},
        onTerminalError: @escaping @Sendable (any Error) async -> Void = { _ in },
        onRetryableError: @escaping @Sendable (any Error) async -> Void = { _ in }
    ) -> Scope? {
        startDeviceWatch(
            for: deviceID,
            retryPolicy: retryPolicy,
            jitterProvider: jitterProvider,
            shouldContinue: shouldContinue,
            onAttemptStart: onAttemptStart,
            classifyError: classifyError,
            onEvent: onEvent,
            onUnsupported: onUnsupported,
            onTerminalError: onTerminalError,
            onRetryableError: onRetryableError
        )
    }
}

/// Minimal Layer 4 contract for multi-window active conversation lifecycle & sync state.
public protocol ConversationSyncDomain: Sendable {
    var clock: any ClockService { get }
    var currentConversation: ActiveConversationHandle? { get }
    var activeWindowIDs: Set<String> { get }
    var activeConversationCount: Int { get }
    var currentPhase: ConversationSyncPhase { get }
    var awaitingFreshSnapshot: Bool { get }

    func conversation(windowID: String) -> ActiveConversationHandle?

    @discardableResult
    func openConversation(
        deviceID: String,
        sessionID: String,
        windowID: String
    ) -> ActiveConversationHandle?

    func closeConversation(
        windowID: String,
        ifMatching: ActiveConversationHandle?
    )

    func closeAllConversations()
}

public extension ConversationSyncDomain {
    func conversation(
        windowID: String = ConversationSyncService.defaultWindowID
    ) -> ActiveConversationHandle? {
        conversation(windowID: windowID)
    }

    @discardableResult
    func openConversation(
        deviceID: String,
        sessionID: String,
        windowID: String = ConversationSyncService.defaultWindowID
    ) -> ActiveConversationHandle? {
        openConversation(deviceID: deviceID, sessionID: sessionID, windowID: windowID)
    }

    func closeConversation(
        windowID: String = ConversationSyncService.defaultWindowID,
        ifMatching: ActiveConversationHandle? = nil
    ) {
        closeConversation(windowID: windowID, ifMatching: ifMatching)
    }
}

/// Minimal Layer 4 contract for E2EE trust lookup, anti-downgrade, and accessibility policy.
public protocol DeviceTrustDomain: Sendable {
    func replaceTrustStore(_ nextStore: TrustStore)
    func record(for deviceID: String) -> DeviceTrustRecord?
    func pinnedDeviceIDs() -> Set<String>

    func evaluate(
        deviceID: String,
        presence: String,
        modeHint: String?,
        e2ePublicKeyHint: String?,
        connectionKind: DeviceTrustConnectionKind,
        lanDirectRevoked: Bool,
        lanRelayHostAccessible: Bool
    ) -> DeviceTrustDecision

    func evaluate(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind,
        lanDirectRevoked: Bool,
        lanRelayHostAccessible: Bool
    ) -> DeviceTrustDecision

    func isPaired(
        _ deviceID: String,
        connectionKind: DeviceTrustConnectionKind,
        lanDirectRevoked: Bool
    ) -> Bool

    func isDowngraded(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind
    ) -> Bool

    func isNormalDowngraded(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind
    ) -> Bool

    func isAccessible(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind,
        lanDirectRevoked: Bool,
        lanRelayHostAccessible: Bool
    ) -> Bool
}

public extension DeviceTrustDomain {
    func evaluate(
        deviceID: String,
        presence: String,
        modeHint: String?,
        e2ePublicKeyHint: String?,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false,
        lanRelayHostAccessible: Bool = true
    ) -> DeviceTrustDecision {
        evaluate(
            deviceID: deviceID,
            presence: presence,
            modeHint: modeHint,
            e2ePublicKeyHint: e2ePublicKeyHint,
            connectionKind: connectionKind,
            lanDirectRevoked: lanDirectRevoked,
            lanRelayHostAccessible: lanRelayHostAccessible
        )
    }

    func evaluate(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false,
        lanRelayHostAccessible: Bool = true
    ) -> DeviceTrustDecision {
        evaluate(
            device,
            connectionKind: connectionKind,
            lanDirectRevoked: lanDirectRevoked,
            lanRelayHostAccessible: lanRelayHostAccessible
        )
    }

    func isPaired(
        _ deviceID: String,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false
    ) -> Bool {
        isPaired(deviceID, connectionKind: connectionKind, lanDirectRevoked: lanDirectRevoked)
    }

    func isDowngraded(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud
    ) -> Bool {
        isDowngraded(device, connectionKind: connectionKind)
    }

    func isNormalDowngraded(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud
    ) -> Bool {
        isNormalDowngraded(device, connectionKind: connectionKind)
    }

    func isAccessible(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false,
        lanRelayHostAccessible: Bool = true
    ) -> Bool {
        isAccessible(
            device,
            connectionKind: connectionKind,
            lanDirectRevoked: lanDirectRevoked,
            lanRelayHostAccessible: lanRelayHostAccessible
        )
    }
}

/// Minimal Layer 4 contract for scoped `aa.native/3` WebView bridge transport dispatching.
public protocol BridgeTransportDomain: Sendable {
    func resetRouteScope()

    @discardableResult
    func handle(_ message: WebToNativeMessage) -> Bool

    func cancelAll(includeTerminals: Bool)
}

public extension BridgeTransportDomain {
    func cancelAll(includeTerminals: Bool = false) {
        cancelAll(includeTerminals: includeTerminals)
    }
}

/// Minimal Layer 4 contract for unified, scope-aware, non-sensitive client local configuration.
public protocol LocalConfigDomain: Sendable {
    var currentAccountID: String? { get }
    var scopePrefix: String? { get }
    var isDisposed: Bool { get }

    func schemaVersion(for scope: ConfigScope) -> Int
    func hydrateSync()
    func hydrate() async
    func hydrateAccount(_ accountID: String) async
    func get<T>(_ key: ConfigKey<T>) -> T
    func set<T>(_ key: ConfigKey<T>, _ value: T)
    func remove<T>(_ key: ConfigKey<T>)

    @discardableResult
    func forAccount(accountID: String, accountScope: Scope) -> any LocalConfigDomain

    @discardableResult
    func bindAccountScope(accountID: String, accountScope: Scope) -> any LocalConfigDomain

    func unbindAccountScope()

    func scoped(prefix: String, scope: Scope) -> any LocalConfigDomain
    func clearScoped()

    @discardableResult
    func watch<T>(
        _ key: ConfigKey<T>,
        scope: Scope?,
        onChange: @escaping @Sendable (T) -> Void
    ) -> Disposable

    @discardableResult
    func watchGroup(
        _ keys: [AnyConfigKey],
        scope: Scope?,
        onChange: @escaping @Sendable (Set<String>) -> Void
    ) -> Disposable

    func flush() async throws
}

public extension LocalConfigDomain {
    func schemaVersion(for scope: ConfigScope = .device) -> Int {
        schemaVersion(for: scope)
    }

    @discardableResult
    func watch<T>(
        _ key: ConfigKey<T>,
        scope: Scope? = nil,
        onChange: @escaping @Sendable (T) -> Void
    ) -> Disposable {
        watch(key, scope: scope, onChange: onChange)
    }

    @discardableResult
    func watchGroup(
        _ keys: [AnyConfigKey],
        scope: Scope? = nil,
        onChange: @escaping @Sendable (Set<String>) -> Void
    ) -> Disposable {
        watchGroup(keys, scope: scope, onChange: onChange)
    }
}

/// Canonical Cordis-Lite service keys for Layer 4 domain services shared across iOS (`AAClientCore`)
/// and Android (`:core`).
public enum DomainKeys {
    public static let accountSession = ServiceKey<AccountSessionService>("domain:accountSession")
    public static let deviceTopology = ServiceKey<DeviceTopologyService>("domain:deviceTopology")
    public static let workspaceSync = ServiceKey<any WorkspaceSyncDomain>("domain:workspaceSync")
    public static let conversationSync = ServiceKey<any ConversationSyncDomain>("domain:conversationSync")
    public static let deviceTrust = ServiceKey<any DeviceTrustDomain>("domain:deviceTrust")
    public static let bridgeTransport = ServiceKey<any BridgeTransportDomain>("domain:bridgeTransport")
    public static let localConfig = ServiceKey<any LocalConfigDomain>("domain:localConfig")
}

/// Bundle of core Layer 4 domain services mounted onto `appScope`.
public struct MountedCoreDomains: Sendable {
    public let accountSession: AccountSessionService
    public let deviceTopology: DeviceTopologyService
    public let deviceTrust: (any DeviceTrustDomain)?
    public let workspaceSync: (any WorkspaceSyncDomain)?
    public let conversationSync: (any ConversationSyncDomain)?
    public let localConfig: (any LocalConfigDomain)?

    public init(
        accountSession: AccountSessionService,
        deviceTopology: DeviceTopologyService,
        deviceTrust: (any DeviceTrustDomain)? = nil,
        workspaceSync: (any WorkspaceSyncDomain)? = nil,
        conversationSync: (any ConversationSyncDomain)? = nil,
        localConfig: (any LocalConfigDomain)? = nil
    ) {
        self.accountSession = accountSession
        self.deviceTopology = deviceTopology
        self.deviceTrust = deviceTrust
        self.workspaceSync = workspaceSync
        self.conversationSync = conversationSync
        self.localConfig = localConfig
    }
}

/// Provides all `appScope`-level Layer 4 domain services (`accountSession`, `deviceTopology`,
/// and optional `deviceTrust`, `workspaceSync`, `conversationSync`, `localConfig`) onto `appScope`.
@discardableResult
public func mountCoreDomainServices(
    _ appScope: Scope,
    accountSession: AccountSessionService,
    deviceTopology: DeviceTopologyService,
    deviceTrust: (any DeviceTrustDomain)? = nil,
    workspaceSync: (any WorkspaceSyncDomain)? = nil,
    conversationSync: (any ConversationSyncDomain)? = nil,
    localConfig: (any LocalConfigDomain)? = nil
) throws -> MountedCoreDomains {
    try appScope.provide(DomainKeys.accountSession, accountSession)
    try appScope.provide(DomainKeys.deviceTopology, deviceTopology)
    if let deviceTrust {
        try appScope.provide(DomainKeys.deviceTrust, deviceTrust)
    }
    if let workspaceSync {
        try appScope.provide(DomainKeys.workspaceSync, workspaceSync)
    }
    if let conversationSync {
        try appScope.provide(DomainKeys.conversationSync, conversationSync)
    }
    if let localConfig {
        try appScope.provide(DomainKeys.localConfig, localConfig)
    }
    return MountedCoreDomains(
        accountSession: accountSession,
        deviceTopology: deviceTopology,
        deviceTrust: deviceTrust,
        workspaceSync: workspaceSync,
        conversationSync: conversationSync,
        localConfig: localConfig
    )
}
