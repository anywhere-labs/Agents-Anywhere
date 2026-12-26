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
}

public data class MountedPeripheralServices(
    public val http: HttpService,
    public val secretStore: SecretStoreService,
    public val clock: ClockService,
    public val kvStorage: KvStorageService,
)

/**
 * Provides [PeripheralKeys.http], [PeripheralKeys.secretStore], [PeripheralKeys.clock], and
 * [PeripheralKeys.kvStorage] on [scope] (typically `appScope`, or overridden on a child scope for
 * testing/isolation).
 */
public fun mountPeripheralServices(
    scope: Scope,
    http: HttpService,
    secretStore: SecretStoreService,
    clock: ClockService,
    kvStorage: KvStorageService = InMemoryKvStorage(),
): MountedPeripheralServices {
    scope.provide(PeripheralKeys.http, http)
    scope.provide(PeripheralKeys.secretStore, secretStore)
    scope.provide(PeripheralKeys.clock, clock)
    scope.provide(PeripheralKeys.kvStorage, kvStorage)
    return MountedPeripheralServices(
        http = http,
        secretStore = secretStore,
        clock = clock,
        kvStorage = kvStorage,
    )
}
