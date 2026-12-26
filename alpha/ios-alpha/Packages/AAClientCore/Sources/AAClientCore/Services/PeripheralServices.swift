// Canonical Cordis-Lite v0.3 peripheral service keys (`PeripheralKeys`) and unified mount helper
// (`mountPeripheralServices`) shared across `AAClientCore` and `AgentsAnywhere`.

import Foundation

public enum PeripheralKeys {
    public static let http = ServiceKey<any HttpService>("service:http")
    public static let secretStore = ServiceKey<any SecretStoreService>("service:secretStore")
    public static let clock = ServiceKey<any ClockService>("service:clock")
    public static let kvStorage = ServiceKey<any KvStorageService>("service:kvStorage")
    public static let appRuntime = ServiceKey<any AppRuntimeService>("service:appRuntime")
    public static let lanDiscovery = ServiceKey<any LanDiscoveryService>("service:lanDiscovery")
}

public struct MountedPeripheralServices: Sendable {
    public let http: any HttpService
    public let secretStore: any SecretStoreService
    public let clock: any ClockService
    public let kvStorage: any KvStorageService
    public let appRuntime: any AppRuntimeService
    public let lanDiscovery: any LanDiscoveryService

    public init(
        http: any HttpService,
        secretStore: any SecretStoreService,
        clock: any ClockService,
        kvStorage: any KvStorageService = InMemoryKvStorage(),
        appRuntime: any AppRuntimeService = FakeAppRuntimeService(),
        lanDiscovery: any LanDiscoveryService = FakeLanDiscoveryService()
    ) {
        self.http = http
        self.secretStore = secretStore
        self.clock = clock
        self.kvStorage = kvStorage
        self.appRuntime = appRuntime
        self.lanDiscovery = lanDiscovery
    }
}

/// Provides all Layer 2 peripheral services (`http`, `secretStore`, `clock`, `kvStorage`,
/// `appRuntime`, and `lanDiscovery`) on `scope` (typically `appScope`, or overridden on a child
/// scope for testing/isolation).
@discardableResult
public func mountPeripheralServices(
    _ scope: Scope,
    http: any HttpService,
    secretStore: any SecretStoreService,
    clock: any ClockService,
    kvStorage: any KvStorageService = InMemoryKvStorage(),
    appRuntime: any AppRuntimeService = FakeAppRuntimeService(),
    lanDiscovery: any LanDiscoveryService = FakeLanDiscoveryService()
) throws -> MountedPeripheralServices {
    try scope.provide(PeripheralKeys.http, http)
    try scope.provide(PeripheralKeys.secretStore, secretStore)
    try scope.provide(PeripheralKeys.clock, clock)
    try scope.provide(PeripheralKeys.kvStorage, kvStorage)
    try scope.provide(PeripheralKeys.appRuntime, appRuntime)
    try scope.provide(PeripheralKeys.lanDiscovery, lanDiscovery)
    return MountedPeripheralServices(
        http: http,
        secretStore: secretStore,
        clock: clock,
        kvStorage: kvStorage,
        appRuntime: appRuntime,
        lanDiscovery: lanDiscovery
    )
}
