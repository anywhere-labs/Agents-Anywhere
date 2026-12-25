// Canonical Cordis-Lite v0.3 peripheral service keys (`PeripheralKeys`) and unified mount helper
// (`mountPeripheralServices`) shared across `AAClientCore` and `AgentsAnywhere`.

import Foundation

public enum PeripheralKeys {
    public static let http = ServiceKey<any HttpService>("service:http")
    public static let secretStore = ServiceKey<any SecretStoreService>("service:secretStore")
    public static let clock = ServiceKey<any ClockService>("service:clock")
}

public struct MountedPeripheralServices: Sendable {
    public let http: any HttpService
    public let secretStore: any SecretStoreService
    public let clock: any ClockService

    public init(
        http: any HttpService,
        secretStore: any SecretStoreService,
        clock: any ClockService
    ) {
        self.http = http
        self.secretStore = secretStore
        self.clock = clock
    }
}

/// Provides `PeripheralKeys.http`, `PeripheralKeys.secretStore`, and `PeripheralKeys.clock` on
/// `scope` (typically `appScope`, or overridden on a child scope for testing/isolation).
@discardableResult
public func mountPeripheralServices(
    _ scope: Scope,
    http: any HttpService,
    secretStore: any SecretStoreService,
    clock: any ClockService
) throws -> MountedPeripheralServices {
    try scope.provide(PeripheralKeys.http, http)
    try scope.provide(PeripheralKeys.secretStore, secretStore)
    try scope.provide(PeripheralKeys.clock, clock)
    return MountedPeripheralServices(http: http, secretStore: secretStore, clock: clock)
}
