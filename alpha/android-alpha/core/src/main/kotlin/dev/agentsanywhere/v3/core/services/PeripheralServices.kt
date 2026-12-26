/*
 * Canonical Cordis-Lite v0.3 peripheral service keys (`PeripheralKeys`) and unified mount helper
 * (`mountPeripheralServices`) shared across `:core` and `:app`.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ServiceKey

public object PeripheralKeys {
    public val http: ServiceKey<HttpService> = ServiceKey("service:http")
    public val secretStore: ServiceKey<SecretStoreService> = ServiceKey("service:secretStore")
    public val clock: ServiceKey<ClockService> = ServiceKey("service:clock")
    public val kvStorage: ServiceKey<KvStorageService> = ServiceKey("service:kvStorage")
    public val appRuntime: ServiceKey<AppRuntimeService> = ServiceKey("service:appRuntime")
    public val lanDiscovery: ServiceKey<LanDiscoveryService> = ServiceKey("service:lanDiscovery")
    public val cacheStorage: ServiceKey<CacheStorageService> = ServiceKey("service:cacheStorage")
    public val notification: ServiceKey<NotificationService> = ServiceKey("service:notification")
}

public data class MountedPeripheralServices(
    public val http: HttpService,
    public val secretStore: SecretStoreService,
    public val clock: ClockService,
    public val kvStorage: KvStorageService,
    public val appRuntime: AppRuntimeService,
    public val lanDiscovery: LanDiscoveryService,
    public val cacheStorage: CacheStorageService,
    public val notification: NotificationService,
)

/**
 * Provides all Layer 2 peripheral services ([PeripheralKeys.http], [PeripheralKeys.secretStore],
 * [PeripheralKeys.clock], [PeripheralKeys.kvStorage], [PeripheralKeys.appRuntime],
 * [PeripheralKeys.lanDiscovery], [PeripheralKeys.cacheStorage], and [PeripheralKeys.notification])
 * on [scope] (typically `appScope`, or overridden on a child scope for testing/isolation).
 */
public fun mountPeripheralServices(
    scope: Scope,
    http: HttpService,
    secretStore: SecretStoreService,
    clock: ClockService,
    kvStorage: KvStorageService = InMemoryKvStorage(),
    appRuntime: AppRuntimeService = FakeAppRuntimeService(),
    lanDiscovery: LanDiscoveryService = FakeLanDiscoveryService(),
    cacheStorage: CacheStorageService = InMemoryCacheStorage(),
    notification: NotificationService = FakeNotificationService(clock = clock),
): MountedPeripheralServices {
    scope.provide(PeripheralKeys.http, http)
    scope.provide(PeripheralKeys.secretStore, secretStore)
    scope.provide(PeripheralKeys.clock, clock)
    scope.provide(PeripheralKeys.kvStorage, kvStorage)
    scope.provide(PeripheralKeys.appRuntime, appRuntime)
    scope.provide(PeripheralKeys.lanDiscovery, lanDiscovery)
    scope.provide(PeripheralKeys.cacheStorage, cacheStorage)
    scope.provide(PeripheralKeys.notification, notification)
    return MountedPeripheralServices(
        http = http,
        secretStore = secretStore,
        clock = clock,
        kvStorage = kvStorage,
        appRuntime = appRuntime,
        lanDiscovery = lanDiscovery,
        cacheStorage = cacheStorage,
        notification = notification,
    )
}
