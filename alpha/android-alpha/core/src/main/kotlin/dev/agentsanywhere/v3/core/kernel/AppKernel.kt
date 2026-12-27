/*
 * Pure Core `AppKernel` runtime & dependency injection assembly container (Cordis-Lite Layer 1–4).
 *
 * 1:1 symmetric with iOS `AAClientCore/Kernel/AppKernel.swift`.
 *
 * Guarantees:
 * - Lives strictly inside `:core` with ZERO Android SDK / Compose / UI / OkHttp / File I/O imports.
 * - Sole production owner of process root `Scope.root("app")`, `mountPeripheralServices(...)`,
 *   `mountCoreDomainServices(...)`, and all headless Core singletons.
 * - Can boot 100% headlessly in JVM unit/integration tests using pure-memory Fake Layer 2 drivers.
 */
package dev.agentsanywhere.v3.core.kernel

import dev.agentsanywhere.v3.core.auth.AccountLifecycleEngine
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.cache.CacheStore
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.composer.ComposerDraftStore
import dev.agentsanywhere.v3.core.config.ClientConfigMigrations
import dev.agentsanywhere.v3.core.config.ConfigKey
import dev.agentsanywhere.v3.core.config.ConfigMigration
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.generated.LanListPeersResponse
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.lan.LanEndpointProber
import dev.agentsanywhere.v3.core.lan.LanHttpClient
import dev.agentsanywhere.v3.core.lan.LanPairingCoordinator
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.LanDeviceRouteResolver
import dev.agentsanywhere.v3.core.push.AuthSessionPushRegistrar
import dev.agentsanywhere.v3.core.push.NoOpPushTokenProvider
import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.push.NotificationPolicyEngine
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushTokenProvider
import dev.agentsanywhere.v3.core.push.PushTokenRegistrar
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.DeviceTrustService
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.SecureStore
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.services.AppRuntimeService
import dev.agentsanywhere.v3.core.services.CacheStorageKeyValidator
import dev.agentsanywhere.v3.core.services.CacheStorageService
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.ConversationSyncDomain
import dev.agentsanywhere.v3.core.services.DeviceTrustDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.DynamicAgentMarkStore
import dev.agentsanywhere.v3.core.services.FakeAppRuntimeService
import dev.agentsanywhere.v3.core.services.FakeNotificationService
import dev.agentsanywhere.v3.core.services.HttpService
import dev.agentsanywhere.v3.core.services.KvStorageService
import dev.agentsanywhere.v3.core.services.LanDiscoveryService
import dev.agentsanywhere.v3.core.services.LocalConfigDomain
import dev.agentsanywhere.v3.core.services.MountedCoreDomains
import dev.agentsanywhere.v3.core.services.MountedPeripheralServices
import dev.agentsanywhere.v3.core.services.NotificationService
import dev.agentsanywhere.v3.core.services.SecretStoreService
import dev.agentsanywhere.v3.core.services.WorkspaceSyncDomain
import dev.agentsanywhere.v3.core.services.mountCoreDomainServices
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import dev.agentsanywhere.v3.core.sync.KernelWorkspaceSyncTransport
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncEngine
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncService
import dev.agentsanywhere.v3.core.sync.WorkspaceSyncTransport
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.LanTopologyEngine
import io.github.t4wefan.meshcall.CallOptions
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.withContext

/**
 * Context handed to an optional platform [AppKernelDrivers.tunnelPoolFactory] when constructing or
 * rotating a [DeviceTunnelPool] for an active account scope.
 */
public data class AppKernelTunnelPoolRequest(
    public val issuer: ControlPlaneClient,
    public val trustStore: TrustStore,
    public val identityStore: ClientIdentityStore,
    public val clock: ClockService,
    public val ownerScope: Scope,
    public val ioDispatcher: CoroutineDispatcher,
    public val lanHttpClient: LanHttpClient,
    public val lanProber: LanEndpointProber,
    public val lanRouteResolver: LanDeviceRouteResolver,
    public val userDisplayNameProvider: () -> String?,
)

/**
 * Atomic bundle of account-scoped resources provisioned by [AppKernel.bindAccountResources]
 * when entering a signed-in cloud workspace or local LAN-only workspace.
 */
public data class BoundAccountResources(
    public val accountScopeKey: String,
    public val cacheNamespace: String,
    public val cacheStore: CacheStore,
    public val cache: LocalCache,
    public val trustStore: TrustStore,
    public val tunnelPool: DeviceTunnelPool,
    public val subscriptionUsageStore: SubscriptionUsageStore,
    public val config: LocalConfigDomain,
)

/**
 * Pure Layer 2 driver injection container consumed by [AppKernel].
 *
 * Platform shells (`AppShellAssembly` on Android) supply real OS-backed drivers; headless tests supply
 * pure-memory fakes (`MockHttpService`, `InMemorySecretStoreService`, `FakeClockService`, etc.).
 */
public class AppKernelDrivers(
    public val http: HttpService,
    public val lanHttp: HttpService = http,
    public val secretStore: SecretStoreService,
    public val secureStore: SecureStore,
    public val clock: ClockService,
    public val kvStorage: KvStorageService,
    public val appRuntime: AppRuntimeService? = null,
    public val appRuntimeFactory: ((Scope) -> AppRuntimeService)? = null,
    public val lanDiscovery: LanDiscoveryService,
    public val cacheStorage: CacheStorageService,
    public val notification: NotificationService? = null,
    public val notificationFactory: ((Scope, AuthSession, NotificationEventDedup) -> NotificationService)? = null,
    public val eventDedup: NotificationEventDedup? = null,
    public val configMigrations: List<ConfigMigration> = ClientConfigMigrations.standardV0ToV1(platform = "android"),
    public val mainDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    public val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    public val onScopeError: ((Throwable, String) -> Unit)? = null,
    public val onConfigError: ((Throwable, String) -> Unit)? = null,
    public val tunnelPoolFactory: ((AppKernelTunnelPoolRequest) -> DeviceTunnelPool)? = null,
    public val subscriptionUsageFetcher: (suspend (deviceId: String, agentId: String, refresh: Boolean) -> SubscriptionUsageResponse)? = null,
    public val lanOpenPeerTunnel: (suspend (peerDeviceId: String, forceRefresh: Boolean) -> Unit)? = null,
    public val lanFetchJumpPeers: (suspend (hostDeviceId: String) -> LanListPeersResponse)? = null,
    public val lanDisplayNameResolver: ((String) -> String?)? = null,
    public val lanIsSuspendedProvider: (() -> Boolean)? = null,
    public val onLanDebugLog: ((String) -> Unit)? = null,
    public val workspaceSyncTransport: WorkspaceSyncTransport? = null,
    public val onWorkspaceSyncInfoLog: ((String) -> Unit)? = null,
    public val onWorkspaceSyncWarnLog: ((String) -> Unit)? = null,
    public val pushRegistrar: PushTokenRegistrar? = null,
    public val pushTokenProvider: PushTokenProvider = NoOpPushTokenProvider,
    public val pushDeviceLabel: String = "Android",
    public val liveUpdatesEnabledConfigKey: ConfigKey<Boolean> = NotificationPolicyEngine.DEFAULT_LIVE_UPDATES_KEY,
    public val notifySharedActivityLatestConfigKey: ConfigKey<Boolean> = NotificationPolicyEngine.DEFAULT_SHARED_LATEST_KEY,
    public val onAccountDebugLog: ((String) -> Unit)? = null,
    public val onNotificationDebugLog: ((String) -> Unit)? = null,
    public val onNotificationWarnLog: ((String) -> Unit)? = null,
)

/**
 * Headless, platform-neutral application runtime kernel assembling:
 * - Layer 1 root lifecycle tree (`appScope`, `ioScope`, `usageScope`)
 * - Layer 2 peripheral services (`peripherals` mounted at `PeripheralKeys.*`)
 * - Core headless singletons (`localConfig`, `draftStore`, `identityStore`, `auth`, `control`,
 *   `tunnels`, `lanStore`, `lanPairing`, `sasPairing`, `eventDedup`, `subscriptionUsageStore`)
 * - Layer 4 domain services (`domains` mounted at `DomainKeys.*`)
 */
public class AppKernel(
    private val drivers: AppKernelDrivers,
) {
    /** Authoritative process root lifecycle tree (`appScope -> accountScope -> device/conversation`). */
    public val appScope: Scope = Scope.root(
        name = "app",
        dispatcher = drivers.mainDispatcher,
        onError = drivers.onScopeError,
    )

    /** Child I/O lifecycle scope tethered to [appScope]. */
    public val ioScope: Scope = appScope.fork("io", dispatcher = drivers.ioDispatcher)

    /** Child usage-cache lifecycle scope detached from transient sheets but tethered to [appScope]. */
    public val usageScope: Scope = appScope.fork("usage", dispatcher = drivers.ioDispatcher)

    /** Cross-channel notification event deduplication store bound to [ClockService]. */
    public val eventDedup: NotificationEventDedup =
        drivers.eventDedup ?: NotificationEventDedup(clockService = drivers.clock)

    /** Persistent client X25519 identity store. */
    public val identityStore: ClientIdentityStore = ClientIdentityStore(drivers.secureStore)

    /** Authenticated session & single-flight token refresh manager. */
    public val auth: AuthSession = AuthSession(
        secureStore = drivers.secureStore,
        httpService = drivers.http,
        clock = drivers.clock,
        secretStoreService = drivers.secretStore,
    )

    /** All 8 Layer 2 peripheral services mounted onto [appScope]. */
    public val peripherals: MountedPeripheralServices

    /** Unified, scope-aware, versioned local configuration service (hydrated synchronously on boot). */
    public val localConfig: LocalConfigService

    /** Dynamic third-party plugin AgentMark icon cache backed by Layer 2 [CacheStorageService]. */
    public val agentMarkStore: DynamicAgentMarkStore

    /** Composer draft persistence backed by [localConfig]. */
    public val draftStore: ComposerDraftStore

    /** Authoritative 4-state account & workspace lifecycle service. */
    public val accountSession: AccountSessionService

    /** Control-plane WebSocket/RPC client bound to [appScope]. */
    public val control: ControlPlaneClient

    /** Persistent direct-LAN peer store. */
    public val lanStore: LanPeerStore

    /** Direct-LAN HTTPS client. */
    public val lanHttpClient: LanHttpClient

    /** Direct-LAN endpoint prober. */
    public val lanProber: LanEndpointProber

    /** Direct-LAN QR & SAS pairing coordinator. */
    public val lanPairing: LanPairingCoordinator

    /** Active account's E2EE TrustStore (rotatable on account switch). */
    @Volatile
    public var trustStore: TrustStore
        internal set

    /** Layer 4 E2EE trust & anti-downgrade evaluation service. */
    public val deviceTrust: DeviceTrustDomain

    /** Active account's SAS pairing coordinator (rotatable on account switch). */
    @Volatile
    public var sasPairing: SasPairingCoordinator
        internal set

    @Volatile
    private var tunnelsReady: Boolean = false

    /** Active device tunnel pool (rotatable on account switch). */
    @Volatile
    public var tunnels: DeviceTunnelPool
        internal set

    /** Layer 4 authoritative device topology & per-device scope owner. */
    public val deviceTopology: DeviceTopologyService

    /** Layer 4 pure Core LAN direct & 1-hop relay topology engine. */
    public val lanTopology: LanTopologyEngine

    /** Layer 4 workspace watch & backoff coordinator. */
    public val workspaceSync: WorkspaceSyncDomain

    /** Layer 4 pure Core workspace sync, persistence, and optimistic mutations engine. */
    public val workspaceSyncEngine: WorkspaceSyncEngine

    /** Layer 4 push token registration & preference coordinator. */
    public val pushCoordinator: PushCoordinator

    /** Layer 4 pure Core notification preference, watch-banner, and Live Updates policy engine. */
    public val notificationEngine: NotificationPolicyEngine

    /** Layer 4 pure Core account authentication & workspace lifecycle engine. */
    public val accountLifecycle: AccountLifecycleEngine

    /** Layer 4 multi-window active conversation lifecycle coordinator. */
    public val conversationSync: ConversationSyncDomain

    /** All Layer 4 domain services mounted onto [appScope]. */
    public val domains: MountedCoreDomains

    /** Detached subscription-usage cache & SWR store. */
    @Volatile
    public var subscriptionUsageStore: SubscriptionUsageStore
        internal set

    init {
        val activeRuntime = drivers.appRuntime
            ?: drivers.appRuntimeFactory?.invoke(appScope)
            ?: FakeAppRuntimeService()
        val activeNotification = drivers.notification
            ?: drivers.notificationFactory?.invoke(appScope, auth, eventDedup)
            ?: FakeNotificationService(clock = drivers.clock)

        peripherals = mountPeripheralServices(
            scope = appScope,
            http = drivers.http,
            secretStore = drivers.secretStore,
            clock = drivers.clock,
            kvStorage = drivers.kvStorage,
            appRuntime = activeRuntime,
            lanDiscovery = drivers.lanDiscovery,
            cacheStorage = drivers.cacheStorage,
            notification = activeNotification,
        )

        localConfig = LocalConfigService(
            storage = peripherals.kvStorage,
            appScope = appScope,
            migrations = drivers.configMigrations,
            ioDispatcher = drivers.ioDispatcher,
            onError = drivers.onConfigError,
        ).also { it.hydrateSync() }
        agentMarkStore = DynamicAgentMarkStore(
            cacheStorage = peripherals.cacheStorage,
            ioDispatcher = drivers.ioDispatcher,
        ).also {
            it.hydrateSync()
            DynamicAgentMarkStore.installShared(it)
        }
        draftStore = ComposerDraftStore(localConfig)

        accountSession = AccountSessionService(appScope, auth, peripherals.clock)
        control = ControlPlaneClient(
            auth = auth,
            clock = peripherals.clock,
            ownerScope = appScope,
            ioDispatcher = drivers.ioDispatcher,
        ) { force ->
            accountSession.validAccessToken(forceRefresh = force)
        }

        lanStore = LanPeerStore(drivers.secureStore, peripherals.clock)
        lanHttpClient = LanHttpClient(drivers.lanHttp, peripherals.clock)
        lanProber = LanEndpointProber(lanHttpClient)
        lanPairing = LanPairingCoordinator(lanHttpClient, lanProber, identityStore, peripherals.clock)

        val initialAccountKey = auth.accountScopeKey()
        trustStore = accountTrustStore(initialAccountKey)
        deviceTrust = DeviceTrustService(trustStore)
        sasPairing = createSasPairingCoordinator(trustStore)

        deviceTopology = DeviceTopologyService(appScope, accountSession) { id ->
            tunnels.deviceRpc(id)
        }
        lanTopology = LanTopologyEngine(
            appScope = appScope,
            accountSession = accountSession,
            lanStore = lanStore,
            deviceTrust = deviceTrust,
            deviceTopology = deviceTopology,
            clock = peripherals.clock,
            tunnelsProvider = { if (tunnelsReady) tunnels else null },
            openPeerTunnel = drivers.lanOpenPeerTunnel,
            fetchLanJumpPeers = drivers.lanFetchJumpPeers,
            displayNameResolver = drivers.lanDisplayNameResolver,
            isSuspendedProvider = drivers.lanIsSuspendedProvider,
            onError = drivers.onScopeError,
            onDebugLog = drivers.onLanDebugLog,
        )
        tunnels = createTunnelPool(trustStore, accountSession.currentAccountScope ?: appScope)
        tunnelsReady = true

        workspaceSync = WorkspaceSyncService(appScope, accountSession, deviceTopology, peripherals.clock)
        conversationSync = ConversationSyncService(appScope, accountSession, peripherals.clock)
        domains = mountCoreDomainServices(
            appScope = appScope,
            accountSession = accountSession,
            deviceTopology = deviceTopology,
            deviceTrust = deviceTrust,
            workspaceSync = workspaceSync,
            conversationSync = conversationSync,
            localConfig = localConfig,
        )

        var activeWorkspaceCache: LocalCache = accountCache(initialAccountKey)
        val syncTransport = drivers.workspaceSyncTransport ?: KernelWorkspaceSyncTransport(
            control = control,
            tunnelsProvider = { if (tunnelsReady) tunnels else null },
            deviceTopology = deviceTopology,
            lanTopology = lanTopology,
            accountScopeProvider = { accountScope },
            cacheProvider = { activeWorkspaceCache },
            ioDispatcher = drivers.ioDispatcher,
        )
        workspaceSyncEngine = WorkspaceSyncEngine(
            appScope = appScope,
            accountSession = accountSession,
            deviceTopology = deviceTopology,
            lanTopology = lanTopology,
            deviceTrust = deviceTrust,
            workspaceSync = workspaceSync,
            appRuntime = peripherals.appRuntime,
            clock = peripherals.clock,
            transport = syncTransport,
            ioDispatcher = drivers.ioDispatcher,
            agentMarkStore = agentMarkStore,
            cacheFactory = { key -> accountCache(key) },
            onCacheBound = { next -> activeWorkspaceCache = next },
            onError = drivers.onScopeError,
            onInfoLog = drivers.onWorkspaceSyncInfoLog,
            onWarnLog = drivers.onWorkspaceSyncWarnLog,
        )

        subscriptionUsageStore = createSubscriptionUsageStore(accountCacheStore(initialAccountKey))

        pushCoordinator = PushCoordinator(
            registrar = drivers.pushRegistrar ?: AuthSessionPushRegistrar(auth),
            tokenProvider = drivers.pushTokenProvider,
            deviceLabel = drivers.pushDeviceLabel,
        )
        notificationEngine = NotificationPolicyEngine(
            appScope = appScope,
            accountSession = accountSession,
            auth = auth,
            localConfig = localConfig,
            lanTopology = lanTopology,
            workspaceSyncEngine = workspaceSyncEngine,
            notificationService = peripherals.notification,
            appRuntime = peripherals.appRuntime,
            clock = peripherals.clock,
            pushCoordinator = pushCoordinator,
            tunnelsProvider = { if (tunnelsReady) tunnels else null },
            liveUpdatesEnabledKey = drivers.liveUpdatesEnabledConfigKey,
            notifySharedActivityLatestKey = drivers.notifySharedActivityLatestConfigKey,
            onError = drivers.onScopeError,
            onDebugLog = drivers.onNotificationDebugLog,
            onWarnLog = drivers.onNotificationWarnLog,
        )
        accountLifecycle = AccountLifecycleEngine(
            appScope = appScope,
            accountSession = accountSession,
            auth = auth,
            localConfig = localConfig,
            lanTopology = lanTopology,
            workspaceSyncEngine = workspaceSyncEngine,
            notificationEngine = notificationEngine,
            control = control,
            tunnelsProvider = { if (tunnelsReady) tunnels else null },
            notificationService = peripherals.notification,
            identityStore = identityStore,
            clock = peripherals.clock,
            ioDispatcher = drivers.ioDispatcher,
            bindAccountResources = ::bindAccountResources,
            unbindAccountConfig = ::unbindAccountConfig,
            onError = drivers.onScopeError,
            onDebugLog = drivers.onAccountDebugLog,
        )

        // Ensure kernel disposal cleanly shuts down active tunnels & control-plane socket on IO.
        appScope.effect {
            withContext(drivers.ioDispatcher) {
                runCatching { tunnels.closeAll() }
                runCatching { control.close() }
            }
        }
    }

    /** Active workspace/account lifecycle scope, falling back to [appScope] when signed out. */
    public val accountScope: Scope
        get() = accountSession.currentAccountScope ?: appScope

    /** Lexical account-scoped configuration view (falling back to device root [localConfig]). */
    public val currentAccountConfig: LocalConfigDomain
        get() = accountScope.get(DomainKeys.localConfig) ?: localConfig

    /** Runs full asynchronous hydration & pending migrations on [localConfig]. */
    public suspend fun hydrateConfig() {
        localConfig.hydrate()
    }

    /** Collision-free, cross-platform identical cache namespace for [accountScopeKey]. */
    public fun accountCacheNamespace(accountScopeKey: String): String =
        CacheStorageKeyValidator.accountNamespace(accountScopeKey)

    /** Scoped [CacheStore] for [accountScopeKey] backed by [peripherals.cacheStorage]. */
    public fun accountCacheStore(accountScopeKey: String): CacheStore =
        peripherals.cacheStorage
            .forNamespace(accountCacheNamespace(accountScopeKey))
            .asCacheStore()

    /** Offline [LocalCache] bound strictly to [accountScopeKey]'s isolated namespace. */
    public fun accountCache(accountScopeKey: String): LocalCache =
        LocalCache(accountCacheStore(accountScopeKey))

    /** Account-scoped E2EE [TrustStore] backed by injected [SecureStore]. */
    public fun accountTrustStore(accountScopeKey: String): TrustStore =
        TrustStore(drivers.secureStore, accountScopeKey)

    /** Creates a [SasPairingCoordinator] bound to [targetTrustStore]. */
    public fun createSasPairingCoordinator(targetTrustStore: TrustStore): SasPairingCoordinator =
        SasPairingCoordinator(control, identityStore, targetTrustStore, peripherals.clock)

    /**
     * Constructs a [DeviceTunnelPool] for [targetTrustStore] & [boundAccountScope], delegating to
     * [AppKernelDrivers.tunnelPoolFactory] when supplied or using the pure Core default otherwise.
     */
    public fun createTunnelPool(
        targetTrustStore: TrustStore,
        boundAccountScope: Scope,
    ): DeviceTunnelPool {
        val req = AppKernelTunnelPoolRequest(
            issuer = control,
            trustStore = targetTrustStore,
            identityStore = identityStore,
            clock = peripherals.clock,
            ownerScope = boundAccountScope,
            ioDispatcher = drivers.ioDispatcher,
            lanHttpClient = lanHttpClient,
            lanProber = lanProber,
            lanRouteResolver = lanTopology.createRouteResolver(boundAccountScope),
            userDisplayNameProvider = ::currentUserDisplayName,
        )
        return drivers.tunnelPoolFactory?.invoke(req) ?: DeviceTunnelPool(
            issuer = req.issuer,
            trustStore = req.trustStore,
            identityStore = req.identityStore,
            clock = req.clock,
            ownerScope = req.ownerScope,
            ioDispatcher = req.ioDispatcher,
            userDisplayNameProvider = req.userDisplayNameProvider,
            lanRouteResolver = req.lanRouteResolver,
            lanHttpClient = req.lanHttpClient,
            lanProber = req.lanProber,
        )
    }

    /** Creates a [SubscriptionUsageStore] backed by [cacheStore] and [usageScope]. */
    public fun createSubscriptionUsageStore(
        cacheStore: CacheStore,
        fetcher: (suspend (deviceId: String, agentId: String, refresh: Boolean) -> SubscriptionUsageResponse)? = null,
    ): SubscriptionUsageStore {
        val activeFetcher = fetcher ?: drivers.subscriptionUsageFetcher ?: { deviceId, agentId, refresh ->
            tunnels.withAgentsClient(deviceId) {
                it.subscriptionUsage(
                    agentId = agentId,
                    refresh = if (refresh) true else null,
                    options = CallOptions.DEFAULT.withTimeoutMs(SubscriptionUsageStore.USAGE_RPC_TIMEOUT_MS),
                )
            }
        }
        return SubscriptionUsageStore(
            ownerScope = usageScope,
            cacheStore = cacheStore,
            clockService = peripherals.clock,
            fetcher = activeFetcher,
        )
    }

    /** Updates the active account's [trustStore] and synchronizes [deviceTrust] + [sasPairing]. */
    public fun replaceTrustStore(nextTrustStore: TrustStore) {
        trustStore = nextTrustStore
        deviceTrust.replaceTrustStore(nextTrustStore)
        sasPairing = createSasPairingCoordinator(nextTrustStore)
    }

    /** Replaces the active [tunnels] reference (used during account scope rotation). */
    public fun replaceTunnelPool(nextPool: DeviceTunnelPool): DeviceTunnelPool {
        val previous = tunnels
        tunnels = nextPool
        return previous
    }

    /** Replaces the active [subscriptionUsageStore] reference (used during account scope rotation). */
    public fun replaceSubscriptionUsageStore(nextStore: SubscriptionUsageStore) {
        subscriptionUsageStore = nextStore
    }

    /**
     * Centralizes account-scoped resource rotation when entering a cloud workspace
     * (`accountId != null`) or a LAN-only workspace (`accountId == null`):
     * - binds or unbinds lexical `DomainKeys.localConfig` on [accountScope],
     * - rotates `trustStore`, `deviceTrust`, and `sasPairing` to [accountScopeKey],
     * - constructs and installs a fresh [DeviceTunnelPool] (closing the prior pool on [ioScope]
     *   and registering an [accountScope] disposal effect to close the new pool on [ioDispatcher]),
     * - rotates [subscriptionUsageStore] onto [accountScopeKey]'s isolated cache namespace.
     */
    public fun bindAccountResources(
        accountId: String?,
        accountScopeKey: String,
        accountScope: Scope,
    ): BoundAccountResources {
        val configView: LocalConfigDomain = if (!accountId.isNullOrBlank()) {
            val existing = accountScope.get(DomainKeys.localConfig)
            if (localConfig.currentAccountId == accountId && existing != null) {
                existing
            } else {
                bindAccountConfig(accountId, accountScope)
            }
        } else {
            if (localConfig.currentAccountId != null) {
                unbindAccountConfig()
            }
            localConfig
        }
        val namespace = accountCacheNamespace(accountScopeKey)
        val nextCacheStore = accountCacheStore(accountScopeKey)
        val nextCache = LocalCache(nextCacheStore)
        val nextTrustStore = accountTrustStore(accountScopeKey)
        replaceTrustStore(nextTrustStore)

        val nextTunnelPool = createTunnelPool(nextTrustStore, accountScope)
        val previousPool = replaceTunnelPool(nextTunnelPool)
        if (previousPool !== nextTunnelPool && !ioScope.isDisposed) {
            runCatching { ioScope.launch { previousPool.closeAll() } }
        }
        if (!accountScope.isDisposed) {
            accountScope.effect {
                withContext(drivers.ioDispatcher) {
                    runCatching { nextTunnelPool.closeAll() }
                }
            }
        }

        val nextUsageStore = createSubscriptionUsageStore(nextCacheStore)
        replaceSubscriptionUsageStore(nextUsageStore)
        workspaceSyncEngine.bindAccountCache(accountScopeKey, nextCache)

        return BoundAccountResources(
            accountScopeKey = accountScopeKey,
            cacheNamespace = namespace,
            cacheStore = nextCacheStore,
            cache = nextCache,
            trustStore = nextTrustStore,
            tunnelPool = nextTunnelPool,
            subscriptionUsageStore = nextUsageStore,
            config = configView,
        )
    }

    /**
     * Binds [accountId] onto [accountScope] via Cordis lexical shadowing (`DomainKeys.localConfig`),
     * automatically flushing on [accountScope] disposal.
     */
    public fun bindAccountConfig(accountId: String, accountScope: Scope): LocalConfigDomain =
        localConfig.bindAccountScope(accountId, accountScope)

    /** Unbinds the active account configuration view on sign-out / pending transitions. */
    public fun unbindAccountConfig() {
        localConfig.unbindAccountScope()
    }

    /** Idempotently disposes [appScope] and awaits full teardown (watchers, tasks, effects, config flush). */
    public suspend fun dispose() {
        appScope.dispose()
    }

    /** Synchronously marks [appScope] disposing/cancelled and schedules async teardown. */
    public fun disposeAsync(): Job = appScope.disposeAsync()

    private fun currentUserDisplayName(): String? =
        auth.currentUser?.displayName?.trim()?.takeIf { it.isNotEmpty() } ?: auth.currentUser?.label
}
