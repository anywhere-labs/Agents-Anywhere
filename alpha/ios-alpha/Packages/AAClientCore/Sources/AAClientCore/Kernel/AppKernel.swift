// Pure Core `AppKernel` runtime & dependency injection assembly container (Cordis-Lite Layer 1–4).
//
// 1:1 symmetric with Android `:core/kernel/AppKernel.kt`.
//
// Guarantees:
// - Lives strictly inside `AAClientCore` with ZERO UIKit / SwiftUI / Network / UserNotifications /
//   FileManager / CryptoKit / raw `Task {}` usage (passes Gates 1–4 with 0 new allowlist entries).
// - Sole production owner of process root `Scope.root("app")`, `mountPeripheralServices(...)`,
//   `mountCoreDomainServices(...)`, and all headless Core singletons.
// - Can boot 100% headlessly in Swift Testing suites using pure-memory Fake Layer 2 drivers.

import Foundation

/// Atomic bundle of account-scoped resources provisioned by `AppKernel.bindAccountResources(...)`
/// when entering a signed-in cloud workspace or local LAN-only workspace.
public struct BoundAccountResources: Sendable {
    public let accountScopeKey: String
    public let cacheNamespace: String
    public let cache: LocalCache
    public let subscriptionUsagePersistence: CacheStorageSubscriptionUsagePersistence
    public let config: any LocalConfigDomain

    public init(
        accountScopeKey: String,
        cacheNamespace: String,
        cache: LocalCache,
        subscriptionUsagePersistence: CacheStorageSubscriptionUsagePersistence,
        config: any LocalConfigDomain
    ) {
        self.accountScopeKey = accountScopeKey
        self.cacheNamespace = cacheNamespace
        self.cache = cache
        self.subscriptionUsagePersistence = subscriptionUsagePersistence
        self.config = config
    }
}

/// Pure Layer 2 driver injection container consumed by `AppKernel`.
///
/// Platform shells (`AppShellAssembly` on iOS) supply real OS-backed drivers; headless tests supply
/// pure-memory fakes (`MockHttpService`, `InMemorySecretStoreService`, `FakeClockService`, etc.).
public struct AppKernelDrivers: Sendable {
    public let http: any HttpService
    public let lanHttp: any HttpService
    public let secretStore: any SecretStoreService
    public let legacySecrets: any SecretStore
    public let clock: any ClockService
    public let kvStorage: any KvStorageService
    public let appRuntime: (any AppRuntimeService)?
    public let appRuntimeFactory: (@Sendable (Scope) -> any AppRuntimeService)?
    public let lanDiscovery: any LanDiscoveryService
    public let cacheStorage: any CacheStorageService
    public let notification: (any NotificationService)?
    public let notificationFactory: (@Sendable (Scope, AuthSession, SharedNotificationEventDedup) -> any NotificationService)?
    public let eventDedup: SharedNotificationEventDedup?
    public let configMigrations: [ConfigMigration]
    public let onScopeError: (@Sendable (any Error, String) -> Void)?
    public let onConfigError: (@Sendable (any Error, String) -> Void)?
    public let lanOpenPeerTunnel: LanTopologyEngine.OpenPeerTunnelHandler?
    public let lanFetchJumpPeers: LanTopologyEngine.FetchLanJumpPeersHandler?
    public let lanDisplayNameResolver: (@Sendable (String) -> String?)?
    public let lanIsSuspendedProvider: (@Sendable () -> Bool)?
    public let workspaceSyncTransport: (any WorkspaceSyncTransport)?
    public let pushRegistrar: (any PushTokenRegistrar)?
    public let pushFallbackRoute: IosPushRoute
    public let pushDeviceLabel: String
    public let apnsBuildEnvironment: String
    public let liveActivitiesEnabledKey: ConfigKey<Bool>
    public let liveActivityPushToStartKey: ConfigKey<Bool>
    public let liveActivityExpandOnProgressKey: ConfigKey<Bool>

    public init(
        http: any HttpService,
        lanHttp: (any HttpService)? = nil,
        secretStore: any SecretStoreService,
        legacySecrets: any SecretStore,
        clock: any ClockService,
        kvStorage: any KvStorageService,
        appRuntime: (any AppRuntimeService)? = nil,
        appRuntimeFactory: (@Sendable (Scope) -> any AppRuntimeService)? = nil,
        lanDiscovery: any LanDiscoveryService,
        cacheStorage: any CacheStorageService,
        notification: (any NotificationService)? = nil,
        notificationFactory: (@Sendable (Scope, AuthSession, SharedNotificationEventDedup) -> any NotificationService)? = nil,
        eventDedup: SharedNotificationEventDedup? = nil,
        configMigrations: [ConfigMigration] = ClientConfigMigrations.standardV0ToV1(platform: "ios"),
        onScopeError: (@Sendable (any Error, String) -> Void)? = nil,
        onConfigError: (@Sendable (any Error, String) -> Void)? = nil,
        lanOpenPeerTunnel: LanTopologyEngine.OpenPeerTunnelHandler? = nil,
        lanFetchJumpPeers: LanTopologyEngine.FetchLanJumpPeersHandler? = nil,
        lanDisplayNameResolver: (@Sendable (String) -> String?)? = nil,
        lanIsSuspendedProvider: (@Sendable () -> Bool)? = nil,
        workspaceSyncTransport: (any WorkspaceSyncTransport)? = nil,
        pushRegistrar: (any PushTokenRegistrar)? = nil,
        pushFallbackRoute: IosPushRoute = .disabled,
        pushDeviceLabel: String = "iOS",
        apnsBuildEnvironment: String = "production",
        liveActivitiesEnabledKey: ConfigKey<Bool> = NotificationPolicyEngine.defaultLiveActivitiesEnabledKey,
        liveActivityPushToStartKey: ConfigKey<Bool> = NotificationPolicyEngine.defaultLiveActivityPushToStartKey,
        liveActivityExpandOnProgressKey: ConfigKey<Bool> = NotificationPolicyEngine.defaultLiveActivityExpandOnProgressKey
    ) {
        self.http = http
        self.lanHttp = lanHttp ?? http
        self.secretStore = secretStore
        self.legacySecrets = legacySecrets
        self.clock = clock
        self.kvStorage = kvStorage
        self.appRuntime = appRuntime
        self.appRuntimeFactory = appRuntimeFactory
        self.lanDiscovery = lanDiscovery
        self.cacheStorage = cacheStorage
        self.notification = notification
        self.notificationFactory = notificationFactory
        self.eventDedup = eventDedup
        self.configMigrations = configMigrations
        self.onScopeError = onScopeError
        self.onConfigError = onConfigError
        self.lanOpenPeerTunnel = lanOpenPeerTunnel
        self.lanFetchJumpPeers = lanFetchJumpPeers
        self.lanDisplayNameResolver = lanDisplayNameResolver
        self.lanIsSuspendedProvider = lanIsSuspendedProvider
        self.workspaceSyncTransport = workspaceSyncTransport
        self.pushRegistrar = pushRegistrar
        self.pushFallbackRoute = pushFallbackRoute
        self.pushDeviceLabel = pushDeviceLabel
        self.apnsBuildEnvironment = apnsBuildEnvironment
        self.liveActivitiesEnabledKey = liveActivitiesEnabledKey
        self.liveActivityPushToStartKey = liveActivityPushToStartKey
        self.liveActivityExpandOnProgressKey = liveActivityExpandOnProgressKey
    }
}

/// Headless, platform-neutral application runtime kernel assembling:
/// - Layer 1 root lifecycle tree (`appScope`)
/// - Layer 2 peripheral services (`peripherals` mounted at `PeripheralKeys.*`)
/// - Core headless singletons (`localConfig`, `draftStore`, `identity`, `trustStore`, `lanStore`,
///   `lanPairing`, `auth`, `control`, `tunnels`, `sasPairing`, `eventDedup`, `subscriptionUsageStore`)
/// - Layer 4 domain services (`domains` mounted at `DomainKeys.*`)
public final class AppKernel: Sendable {
    /// Authoritative process root lifecycle tree (`appScope -> accountScope -> device/conversation`).
    public let appScope: Scope

    /// Backing synchronous secret store shared with `ClientIdentityStore`, `TrustStore`, and `LanDeviceStore`.
    public let legacySecrets: any SecretStore

    /// Cross-channel notification event deduplication store bound to `ClockService`.
    public let eventDedup: SharedNotificationEventDedup

    /// Persistent client X25519 identity store.
    public let identity: ClientIdentityStore

    /// Persistent E2EE device trust store.
    public let trustStore: TrustStore

    /// Persistent direct-LAN peer store.
    public let lanStore: LanDeviceStore

    /// Direct-LAN QR & SAS pairing coordinator.
    public let lanPairing: LanPairingCoordinator

    /// Authenticated session & single-flight token refresh manager.
    public let auth: AuthSession

    /// All 8 Layer 2 peripheral services mounted onto `appScope`.
    public let peripherals: MountedPeripheralServices

    /// Unified, scope-aware, versioned local configuration service (hydrated synchronously on boot).
    public let localConfig: LocalConfigService

    /// Composer draft persistence backed by `localConfig`.
    public let draftStore: ComposerDraftStore

    /// Authoritative 4-state account & workspace lifecycle service.
    public let accountSession: AccountSessionService

    /// Control-plane WebSocket/RPC client bound to `appScope`.
    public let control: ControlPlaneClient

    /// Pooled MeshCall device tunnel manager bound to `appScope`.
    public let tunnels: DeviceTunnelPool

    /// SAS device pairing coordinator.
    public let sasPairing: SASPairingCoordinator

    /// Layer 4 authoritative device topology & per-device scope owner.
    public let deviceTopology: DeviceTopologyService

    /// Layer 4 pure Core LAN direct & 1-hop relay topology engine.
    public let lanTopology: LanTopologyEngine

    /// Layer 4 E2EE trust & anti-downgrade evaluation service.
    public let deviceTrust: any DeviceTrustDomain

    /// Layer 4 workspace watch & backoff coordinator.
    public let workspaceSync: any WorkspaceSyncDomain

    /// Layer 4 pure Core workspace sync, persistence, and optimistic mutations engine.
    public let workspaceSyncEngine: WorkspaceSyncEngine

    /// Layer 4 multi-window active conversation lifecycle coordinator.
    public let conversationSync: any ConversationSyncDomain

    /// Layer 4 dual-channel mobile push token coordinator (APNs + JPush).
    public let pushCoordinator: PushCoordinator

    /// Layer 4 pure Core notification policy, preferences, badge, and Live Activity engine.
    public let notificationEngine: NotificationPolicyEngine

    /// Layer 4 pure Core account & workspace lifecycle orchestration engine.
    public let accountLifecycle: AccountLifecycleEngine

    /// All Layer 4 domain services mounted onto `appScope`.
    public let domains: MountedCoreDomains

    /// Assembles the full Core runtime graph from `drivers`.
    ///
    /// An optional non-escaping `notificationFactory` parameter allows `@MainActor` platform shells
    /// (such as `AppShellAssembly.init`) to construct `LiveActivityCoordinator` and `IOSNotificationService`
    /// synchronously with `auth` and `eventDedup` in scope without downcasting concrete drivers.
    public init(
        drivers: AppKernelDrivers,
        notificationFactory: ((Scope, AuthSession, SharedNotificationEventDedup) -> any NotificationService)? = nil
    ) throws {
        let rootScope = Scope.root("app", onError: drivers.onScopeError)
        let dedup = drivers.eventDedup ?? SharedNotificationEventDedup(clock: drivers.clock)
        let identityStore = ClientIdentityStore(store: drivers.legacySecrets)
        let trust = TrustStore(store: drivers.legacySecrets)
        let lanDeviceStore = LanDeviceStore(store: drivers.legacySecrets)
        let lanPairingCoordinator = LanPairingCoordinator(
            httpService: drivers.lanHttp,
            clock: drivers.clock,
            identity: identityStore,
            trust: trust,
            lanStore: lanDeviceStore
        )
        let authSession = AuthSession(
            ownerScope: rootScope,
            store: drivers.legacySecrets,
            identity: identityStore,
            httpService: drivers.http,
            clock: drivers.clock,
            secretStoreService: drivers.secretStore
        )
        let activeRuntime = drivers.appRuntime
            ?? drivers.appRuntimeFactory?(rootScope)
            ?? FakeAppRuntimeService()
        let activeNotification = notificationFactory?(rootScope, authSession, dedup)
            ?? drivers.notification
            ?? drivers.notificationFactory?(rootScope, authSession, dedup)
            ?? FakeNotificationService(clock: drivers.clock)

        let mountedPeripherals = try mountPeripheralServices(
            rootScope,
            http: drivers.http,
            secretStore: drivers.secretStore,
            clock: drivers.clock,
            kvStorage: drivers.kvStorage,
            appRuntime: activeRuntime,
            lanDiscovery: drivers.lanDiscovery,
            cacheStorage: drivers.cacheStorage,
            notification: activeNotification
        )

        let configService = try LocalConfigService(
            storage: mountedPeripherals.kvStorage,
            appScope: rootScope,
            migrations: drivers.configMigrations,
            onError: drivers.onConfigError
        )
        configService.hydrateSync()

        let accountSessionService = AccountSessionService(
            appScope: rootScope,
            auth: authSession,
            clock: mountedPeripherals.clock
        )
        let controlClient = ControlPlaneClient(
            ownerScope: rootScope,
            auth: authSession,
            clock: mountedPeripherals.clock
        ) { [accountSessionService] forceRefresh in
            try await accountSessionService.validAccessToken(forceRefresh: forceRefresh)
        }
        let tunnelPool = DeviceTunnelPool(
            ownerScope: rootScope,
            issuer: controlClient,
            trust: trust,
            identity: identityStore,
            lanHttpService: drivers.lanHttp,
            clock: mountedPeripherals.clock
        )
        let topologyService = DeviceTopologyService(
            appScope: rootScope,
            accountSession: accountSessionService
        ) { tunnelPool.deviceRPC(for: $0) }
        let trustService = DeviceTrustService(trustStore: trust)
        let lanTopologyEngine = LanTopologyEngine(
            appScope: rootScope,
            accountSession: accountSessionService,
            lanStore: lanDeviceStore,
            deviceTrust: trustService,
            deviceTopology: topologyService,
            tunnels: tunnelPool,
            clock: mountedPeripherals.clock,
            openPeerTunnel: drivers.lanOpenPeerTunnel,
            fetchLanJumpPeers: drivers.lanFetchJumpPeers,
            displayNameResolver: drivers.lanDisplayNameResolver,
            isSuspendedProvider: drivers.lanIsSuspendedProvider
        )
        let workspaceSyncService = WorkspaceSyncService(
            appScope: rootScope,
            accountSession: accountSessionService,
            deviceTopology: topologyService,
            clock: mountedPeripherals.clock
        )
        let conversationSyncService = ConversationSyncService(
            appScope: rootScope,
            accountSession: accountSessionService,
            clock: mountedPeripherals.clock
        )
        let mountedDomains = try mountCoreDomainServices(
            rootScope,
            accountSession: accountSessionService,
            deviceTopology: topologyService,
            deviceTrust: trustService,
            workspaceSync: workspaceSyncService,
            conversationSync: conversationSyncService,
            localConfig: configService
        )
        let defaultSyncTransport = KernelWorkspaceSyncTransport(
            control: controlClient,
            tunnels: tunnelPool,
            deviceTopology: topologyService,
            accountScopeProvider: { [accountSessionService, rootScope] in
                accountSessionService.currentAccountScope ?? rootScope
            }
        )
        let activeSyncTransport: any WorkspaceSyncTransport = drivers.workspaceSyncTransport ?? defaultSyncTransport
        let syncEngine = WorkspaceSyncEngine(
            appScope: rootScope,
            accountSession: accountSessionService,
            deviceTopology: topologyService,
            lanTopology: lanTopologyEngine,
            deviceTrust: trustService,
            trustStore: trust,
            workspaceSync: workspaceSyncService,
            appRuntime: mountedPeripherals.appRuntime,
            clock: mountedPeripherals.clock,
            transport: activeSyncTransport,
            onCacheBound: { [defaultSyncTransport] cache in
                defaultSyncTransport.bindCache(cache)
            }
        )
        let sasCoordinator = SASPairingCoordinator(
            relay: controlClient,
            identity: identityStore,
            trust: trust,
            clock: mountedPeripherals.clock
        )
        let pushCoord = PushCoordinator(
            registrar: drivers.pushRegistrar ?? AuthSessionPushRegistrar(auth: authSession),
            fallbackRoute: drivers.pushFallbackRoute,
            deviceLabel: drivers.pushDeviceLabel
        )
        let notifEngine = NotificationPolicyEngine(
            appScope: rootScope,
            accountSession: accountSessionService,
            auth: authSession,
            pushCoordinator: pushCoord,
            localConfig: configService,
            lanTopology: lanTopologyEngine,
            workspaceSyncEngine: syncEngine,
            notificationService: mountedPeripherals.notification,
            appRuntime: mountedPeripherals.appRuntime,
            eventDedup: dedup,
            clock: mountedPeripherals.clock,
            apnsBuildEnvironment: drivers.apnsBuildEnvironment,
            liveActivitiesEnabledKey: drivers.liveActivitiesEnabledKey,
            liveActivityPushToStartKey: drivers.liveActivityPushToStartKey,
            liveActivityExpandOnProgressKey: drivers.liveActivityExpandOnProgressKey
        )
        let cacheStorageRef = mountedPeripherals.cacheStorage
        let bindResourcesClosure: @Sendable (String?, String, Scope) -> BoundAccountResources = {
            [configService, cacheStorageRef, syncEngine] accountID, accountScopeKey, targetScope in
            let configView: any LocalConfigDomain
            if let accountID, !accountID.isEmpty {
                if configService.currentAccountID == accountID, let existing = targetScope.get(DomainKeys.localConfig) {
                    configView = existing
                } else {
                    configView = configService.bindAccountScope(accountID: accountID, accountScope: targetScope)
                }
            } else {
                if configService.currentAccountID != nil {
                    configService.unbindAccountScope()
                }
                configView = configService
            }
            let namespace = CacheStorageKeyValidator.accountNamespace(for: accountScopeKey)
            let cache = LocalCache(storage: cacheStorageRef, namespace: namespace)
            syncEngine.bindAccountCache(cache)
            let persistence = CacheStorageSubscriptionUsagePersistence(
                storage: cacheStorageRef,
                namespace: namespace
            )
            return BoundAccountResources(
                accountScopeKey: accountScopeKey,
                cacheNamespace: namespace,
                cache: cache,
                subscriptionUsagePersistence: persistence,
                config: configView
            )
        }
        let lifecycleEngine = AccountLifecycleEngine(
            appScope: rootScope,
            accountSession: accountSessionService,
            auth: authSession,
            control: controlClient,
            tunnels: tunnelPool,
            trustStore: trust,
            localConfig: configService,
            lanTopology: lanTopologyEngine,
            workspaceSyncEngine: syncEngine,
            notificationService: mountedPeripherals.notification,
            notificationEngine: notifEngine,
            httpService: mountedPeripherals.http,
            clock: mountedPeripherals.clock,
            bindAccountResources: bindResourcesClosure,
            bindAccountConfig: { [configService] accountID, targetScope in
                configService.bindAccountScope(accountID: accountID, accountScope: targetScope)
            },
            unbindAccountConfig: { [configService] in
                configService.unbindAccountScope()
            }
        )

        self.appScope = rootScope
        self.legacySecrets = drivers.legacySecrets
        self.eventDedup = dedup
        self.identity = identityStore
        self.trustStore = trust
        self.lanStore = lanDeviceStore
        self.lanPairing = lanPairingCoordinator
        self.auth = authSession
        self.peripherals = mountedPeripherals
        self.localConfig = configService
        self.draftStore = ComposerDraftStore(config: configService)
        self.accountSession = accountSessionService
        self.control = controlClient
        self.tunnels = tunnelPool
        self.sasPairing = sasCoordinator
        self.deviceTopology = topologyService
        self.lanTopology = lanTopologyEngine
        self.deviceTrust = trustService
        self.workspaceSync = workspaceSyncService
        self.workspaceSyncEngine = syncEngine
        self.conversationSync = conversationSyncService
        self.pushCoordinator = pushCoord
        self.notificationEngine = notifEngine
        self.accountLifecycle = lifecycleEngine
        self.domains = mountedDomains

        // Ensure kernel disposal cleanly shuts down active tunnels & control-plane socket.
        _ = rootScope.effect { [tunnelPool, controlClient] in
            await tunnelPool.closeAll()
            await controlClient.close()
        }
    }

    /// Active workspace/account lifecycle scope, falling back to `appScope` when signed out.
    public var accountScope: Scope {
        domains.accountSession.currentAccountScope ?? appScope
    }

    /// Lexical account-scoped configuration view (falling back to device root `localConfig`).
    public var currentAccountConfig: any LocalConfigDomain {
        accountScope.get(DomainKeys.localConfig) ?? localConfig
    }

    /// Runs full asynchronous hydration & pending migrations on `localConfig`.
    public func hydrateConfig() async {
        await localConfig.hydrate()
    }

    /// Collision-free, cross-platform identical cache namespace for `accountScopeKey`.
    public func accountCacheNamespace(for accountScopeKey: String) -> String {
        CacheStorageKeyValidator.accountNamespace(for: accountScopeKey)
    }

    /// Offline `LocalCache` bound strictly to `accountScopeKey`'s isolated namespace.
    public func accountCache(for accountScopeKey: String) -> LocalCache {
        LocalCache(storage: peripherals.cacheStorage, namespace: accountCacheNamespace(for: accountScopeKey))
    }

    /// Account-scoped subscription usage cache persistence backed by `peripherals.cacheStorage`.
    public func accountSubscriptionUsagePersistence(
        for accountScopeKey: String
    ) -> CacheStorageSubscriptionUsagePersistence {
        CacheStorageSubscriptionUsagePersistence(
            storage: peripherals.cacheStorage,
            namespace: accountCacheNamespace(for: accountScopeKey)
        )
    }

    /// Creates a `@MainActor` `SubscriptionUsageStore` tethered to `appScope` and `peripherals.clock`.
    @MainActor
    public func makeSubscriptionUsageStore(
        persistence: (any SubscriptionUsagePersisting)? = nil
    ) -> SubscriptionUsageStore {
        SubscriptionUsageStore(
            ownerScope: appScope,
            clock: peripherals.clock,
            persistence: persistence
        )
    }

    /// Centralizes account-scoped resource provisioning when entering a signed-in cloud workspace
    /// (`accountID != nil`) or a local LAN-only workspace (`accountID == nil`):
    /// - binds or unbinds lexical `DomainKeys.localConfig` on `accountScope`,
    /// - builds isolated `LocalCache` and `CacheStorageSubscriptionUsagePersistence` under the
    ///   collision-free `accountCacheNamespace(for: accountScopeKey)`.
    public func bindAccountResources(
        accountID: String?,
        accountScopeKey: String,
        accountScope: Scope
    ) -> BoundAccountResources {
        let configView: any LocalConfigDomain
        if let accountID, !accountID.isEmpty {
            if localConfig.currentAccountID == accountID, let existing = accountScope.get(DomainKeys.localConfig) {
                configView = existing
            } else {
                configView = bindAccountConfig(accountID: accountID, accountScope: accountScope)
            }
        } else {
            if localConfig.currentAccountID != nil {
                unbindAccountConfig()
            }
            configView = localConfig
        }
        let namespace = accountCacheNamespace(for: accountScopeKey)
        let cache = LocalCache(storage: peripherals.cacheStorage, namespace: namespace)
        workspaceSyncEngine.bindAccountCache(cache)
        let persistence = CacheStorageSubscriptionUsagePersistence(
            storage: peripherals.cacheStorage,
            namespace: namespace
        )
        return BoundAccountResources(
            accountScopeKey: accountScopeKey,
            cacheNamespace: namespace,
            cache: cache,
            subscriptionUsagePersistence: persistence,
            config: configView
        )
    }

    /// Creates a `TrustStore` backed by `legacySecrets`.
    public func accountTrustStore() -> TrustStore {
        TrustStore(store: legacySecrets)
    }

    /// Binds `accountID` onto `accountScope` via Cordis lexical shadowing (`DomainKeys.localConfig`),
    /// automatically flushing on `accountScope` disposal.
    @discardableResult
    public func bindAccountConfig(accountID: String, accountScope: Scope) -> any LocalConfigDomain {
        localConfig.bindAccountScope(accountID: accountID, accountScope: accountScope)
    }

    /// Unbinds the active account configuration view on sign-out / pending transitions.
    public func unbindAccountConfig() {
        localConfig.unbindAccountScope()
    }

    /// Idempotently disposes `appScope` and awaits full teardown (watchers, tasks, effects, config flush).
    public func dispose() async {
        await appScope.dispose()
    }

    /// Synchronously marks `appScope` disposing/cancelled and schedules async teardown.
    public func disposeAsync() {
        appScope.disposeAsync()
    }
}
