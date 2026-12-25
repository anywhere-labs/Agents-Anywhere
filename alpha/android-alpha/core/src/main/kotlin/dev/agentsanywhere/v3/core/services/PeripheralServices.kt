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
}

public data class MountedPeripheralServices(
    public val http: HttpService,
    public val secretStore: SecretStoreService,
    public val clock: ClockService,
)

/**
 * Provides [PeripheralKeys.http], [PeripheralKeys.secretStore], and [PeripheralKeys.clock] on
 * [scope] (typically `appScope`, or overridden on a child scope for testing/isolation).
 */
public fun mountPeripheralServices(
    scope: Scope,
    http: HttpService,
    secretStore: SecretStoreService,
    clock: ClockService,
): MountedPeripheralServices {
    scope.provide(PeripheralKeys.http, http)
    scope.provide(PeripheralKeys.secretStore, secretStore)
    scope.provide(PeripheralKeys.clock, clock)
    return MountedPeripheralServices(http = http, secretStore = secretStore, clock = clock)
}
