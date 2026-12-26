import Foundation
import Testing
@testable import AAClientCore

private final class KernelTestCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Int = 0
    @discardableResult
    func increment() -> Int { lock.withLock { _value += 1; return _value } }
    var value: Int { lock.withLock { _value } }
}

private final class KernelTestFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = false
    func set(_ next: Bool) { lock.withLock { _value = next } }
    var value: Bool { lock.withLock { _value } }
}

private final class KernelTestSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let pending = lock.withLock { () -> [CheckedContinuation<Void, Never>] in
            guard !done else { return [] }
            done = true
            let copy = waiters
            waiters.removeAll()
            return copy
        }
        for w in pending { w.resume() }
    }

    func wait() async {
        await withCheckedContinuation { cont in
            let immediate = lock.withLock { () -> Bool in
                if done { return true }
                waiters.append(cont)
                return false
            }
            if immediate { cont.resume() }
        }
    }
}

/// 100% headless Swift Testing end-to-end integration suite for pure Core `AppKernel` using
/// exclusively pure-memory Fake Layer 2 drivers (0 UIKit, 0 SwiftUI, 0 network, 0 wall-clock sleep).
///
/// 1:1 symmetric with Android `:core/kernel/AppKernelIntegrationTest.kt`.
@Suite("AppKernel Headless Integration")
struct AppKernelIntegrationTests {

    private struct Harness {
        let http: MockHttpService
        let secretStore: InMemorySecretStoreService
        let legacySecrets: MemorySecretStore
        let clock: FakeClockService
        let kvStorage: InMemoryKvStorage
        let appRuntime: FakeAppRuntimeService
        let lanDiscovery: FakeLanDiscoveryService
        let cacheStorage: InMemoryCacheStorage
        let notification: FakeNotificationService
        let factoryInvoked: KernelTestFlag
        let kernel: AppKernel
    }

    private func makeHarness(seedDeviceKv: [String: KvValue] = [:]) throws -> Harness {
        let http = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let legacySecrets = MemorySecretStore()
        let clock = FakeClockService(initialNowMs: 1_700_000_000_000)
        let kvStorage = InMemoryKvStorage()
        if !seedDeviceKv.isEmpty {
            kvStorage.seed(namespace: LocalConfigService.deviceNamespace, entries: seedDeviceKv)
        }
        let appRuntime = FakeAppRuntimeService(
            initialLifecycle: .foreground,
            initialNetwork: .wifi
        )
        let lanDiscovery = FakeLanDiscoveryService()
        let cacheStorage = InMemoryCacheStorage()
        let notification = FakeNotificationService(clock: clock)
        let factoryInvoked = KernelTestFlag()

        let drivers = AppKernelDrivers(
            http: http,
            secretStore: secretStore,
            legacySecrets: legacySecrets,
            clock: clock,
            kvStorage: kvStorage,
            appRuntime: appRuntime,
            lanDiscovery: lanDiscovery,
            cacheStorage: cacheStorage
        )
        let kernel = try AppKernel(drivers: drivers) { rootScope, _, _ in
            #expect(!rootScope.isDisposed)
            factoryInvoked.set(true)
            return notification
        }
        return Harness(
            http: http,
            secretStore: secretStore,
            legacySecrets: legacySecrets,
            clock: clock,
            kvStorage: kvStorage,
            appRuntime: appRuntime,
            lanDiscovery: lanDiscovery,
            cacheStorage: cacheStorage,
            notification: notification,
            factoryInvoked: factoryInvoked,
            kernel: kernel
        )
    }

    private func tokenResponse(
        userID: String,
        email: String,
        accessToken: String? = nil,
        refreshToken: String? = nil
    ) -> HttpResponse {
        let at = accessToken ?? "at-\(userID)"
        let rt = refreshToken ?? "rt-\(userID)"
        let json = """
        {
          "access_token": "\(at)",
          "refresh_token": "\(rt)",
          "expires_in": 300,
          "client_id": "ios-kernel-test",
          "user": {
            "id": "\(userID)",
            "email": "\(email)",
            "display_name": "\(userID)",
            "role": "admin"
          }
        }
        """
        return HttpResponse(status: 200, body: Data(json.utf8))
    }

    private func sampleDevice(id: String, name: String) -> ListDevicesResponseDeviceRecord {
        ListDevicesResponseDeviceRecord(
            id: id,
            name: name,
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-01-01T00:00:00Z",
            lastSeenAt: "2026-01-01T00:00:00Z"
        )
    }

    @Test("1. Cold-start assembly resolves all 8 peripheral services and 6 appScope core domains")
    func coldStartAssemblyResolvesAllServicesAndDomains() async throws {
        let h = try makeHarness()
        let k = h.kernel
        defer { k.disposeAsync() }

        #expect(h.factoryInvoked.value, "notificationFactory must be invoked during AppKernel assembly")
        #expect(!k.appScope.isDisposed)
        #expect(k.appScope.name == "app")

        // All 8 Layer 2 peripheral services resolve identically from appScope.
        #expect((try k.appScope.require(PeripheralKeys.http) as AnyObject) === h.http)
        #expect((try k.appScope.require(PeripheralKeys.secretStore) as AnyObject) === h.secretStore)
        #expect((try k.appScope.require(PeripheralKeys.clock) as AnyObject) === h.clock)
        #expect((try k.appScope.require(PeripheralKeys.kvStorage) as AnyObject) === h.kvStorage)
        #expect((try k.appScope.require(PeripheralKeys.appRuntime) as AnyObject) === h.appRuntime)
        #expect((try k.appScope.require(PeripheralKeys.lanDiscovery) as AnyObject) === h.lanDiscovery)
        #expect((try k.appScope.require(PeripheralKeys.cacheStorage) as AnyObject) === h.cacheStorage)
        #expect((try k.appScope.require(PeripheralKeys.notification) as AnyObject) === h.notification)

        // All 6 appScope Layer 4 core domains + LanTopologyEngine + WorkspaceSyncEngine resolve cleanly.
        #expect(try k.appScope.require(DomainKeys.accountSession) === k.accountSession)
        #expect(try k.appScope.require(DomainKeys.deviceTopology) === k.deviceTopology)
        #expect((try k.appScope.require(DomainKeys.deviceTrust) as AnyObject) === (k.deviceTrust as AnyObject))
        #expect((try k.appScope.require(DomainKeys.workspaceSync) as AnyObject) === (k.workspaceSync as AnyObject))
        #expect((try k.appScope.require(DomainKeys.conversationSync) as AnyObject) === (k.conversationSync as AnyObject))
        #expect((try k.appScope.require(DomainKeys.localConfig) as AnyObject) === k.localConfig)
        #expect(k.lanTopology.snapshot.revision >= 1)
        #expect(k.workspaceSyncEngine.snapshot.mergedSessions.isEmpty)
        #expect(k.workspaceSyncEngine.activeWatcherCount == 2)
        #expect(k.accountLifecycle.activeWatcherCount == 0)
        #expect(k.notificationEngine.activeWatcherCount == 0)

        await k.dispose()
    }

    @Test("2. Config hydration, v0-to-v1 migration, lexical account shadowing, and cross-account isolation")
    func configHydrationMigrationAndCrossAccountIsolation() async throws {
        let h = try makeHarness(seedDeviceKv: [
            "aa.v3.appearance": .string("dark"),
            "aa.v3.notifySharedActivity": .bool(true),
        ])
        let k = h.kernel

        await k.hydrateConfig()
        try await k.localConfig.flush()
        #expect(k.localConfig.get(ClientConfigKeys.uiAppearance) == "dark")
        #expect(k.localConfig.schemaVersion() == 1)
        #expect(
            h.kvStorage.rawValue(namespace: LocalConfigService.deviceNamespace, key: LocalConfigService.schemaVersionKey)
                == .int64(1)
        )

        // Sign in Account A and bind lexical account config.
        h.http.enqueue(tokenResponse(userID: "user-a", email: "a@example.com"))
        _ = try await k.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "a@example.com",
            password: "pw"
        )
        let scopeA = try #require(k.accountSession.currentAccountScope)
        let keyA = try #require(k.accountSession.accountScopeKey)
        let resA = k.bindAccountResources(accountID: keyA, accountScopeKey: keyA, accountScope: scopeA)

        let resolvedInScopeA = try scopeA.require(DomainKeys.localConfig)
        #expect((resolvedInScopeA as AnyObject) !== k.localConfig)
        #expect((resolvedInScopeA as AnyObject) === (k.currentAccountConfig as AnyObject))
        #expect((resolvedInScopeA as AnyObject) === (resA.config as AnyObject))
        // Account A inherits legacy shared-activity flag once, and stores its own device colors.
        #expect(resolvedInScopeA.get(ClientConfigKeys.notificationsSharedActivity) == true)
        resolvedInScopeA.set(ClientConfigKeys.workspaceSharedDeviceColors, ["dev-1": "crimson"])
        try await k.localConfig.flush()

        // Switch to Account B: strictly isolated from Account A's colors & claimed legacy key.
        h.http.enqueue(tokenResponse(userID: "user-b", email: "b@example.com"))
        _ = try await k.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "b@example.com",
            password: "pw"
        )
        let scopeB = try #require(k.accountSession.currentAccountScope)
        let keyB = try #require(k.accountSession.accountScopeKey)
        _ = k.bindAccountResources(accountID: keyB, accountScopeKey: keyB, accountScope: scopeB)

        let resolvedInScopeB = try scopeB.require(DomainKeys.localConfig)
        #expect(resolvedInScopeB.get(ClientConfigKeys.workspaceSharedDeviceColors).isEmpty)
        #expect(resolvedInScopeB.get(ClientConfigKeys.notificationsSharedActivity) == false)
        resolvedInScopeB.set(ClientConfigKeys.workspaceSharedDeviceColors, ["dev-1": "ocean"])
        try await k.localConfig.flush()

        // Re-signing into Account A restores Account A's isolated config without bleed from B.
        h.http.enqueue(tokenResponse(userID: "user-a", email: "a@example.com"))
        _ = try await k.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "a@example.com",
            password: "pw"
        )
        let scopeA2 = try #require(k.accountSession.currentAccountScope)
        _ = k.bindAccountResources(accountID: keyA, accountScopeKey: keyA, accountScope: scopeA2)
        #expect(try scopeA2.require(DomainKeys.localConfig).get(ClientConfigKeys.workspaceSharedDeviceColors) == ["dev-1": "crimson"])

        await k.dispose()
    }

    @Test("3. Account lifecycle transitions cascade-dispose scopes and isolate caches including colliding IDs")
    func accountLifecycleCascadeDisposeAndCacheIsolation() async throws {
        let h = try makeHarness()
        let k = h.kernel

        // 1) Cloud Account A
        h.http.enqueue(tokenResponse(userID: "a:b", email: "ab@example.com"))
        _ = try await k.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "ab@example.com",
            password: "pw"
        )
        let scopeA = try #require(k.accountSession.currentAccountScope)
        let keyA = try #require(k.accountSession.accountScopeKey)
        let resA = k.bindAccountResources(accountID: keyA, accountScopeKey: keyA, accountScope: scopeA)

        _ = k.deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "dev-alpha", online: true)])
        let devScopeA = try #require(k.deviceTopology.deviceScope(for: "dev-alpha"))
        #expect(!devScopeA.isDisposed)
        await resA.cache.saveDevices([sampleDevice(id: "dev-alpha", name: "Alpha Mac")])
        #expect(await resA.cache.devices().map(\.id) == ["dev-alpha"])

        // Verify colliding-character IDs ("a:b" vs "a_b") NEVER alias in cache namespace.
        #expect(k.accountCacheNamespace(for: "a:b") != k.accountCacheNamespace(for: "a_b"))
        let cacheColon = k.accountCache(for: "a:b")
        let cacheUnderscore = k.accountCache(for: "a_b")
        await cacheColon.saveDevices([sampleDevice(id: "dev-colon", name: "Colon")])
        await cacheUnderscore.saveDevices([sampleDevice(id: "dev-under", name: "Under")])
        #expect(await cacheColon.devices().map(\.id) == ["dev-colon"])
        #expect(await cacheUnderscore.devices().map(\.id) == ["dev-under"])

        // 2) Switch to Cloud Account B ("a_b"): old accountScope & deviceScope cascade-dispose.
        h.http.enqueue(tokenResponse(userID: "a_b", email: "au@example.com"))
        _ = try await k.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "au@example.com",
            password: "pw"
        )
        let scopeB = try #require(k.accountSession.currentAccountScope)
        let keyB = try #require(k.accountSession.accountScopeKey)
        let resB = k.bindAccountResources(accountID: keyB, accountScopeKey: keyB, accountScope: scopeB)

        #expect(scopeA.isDisposed, "Previous accountScope A must cascade-dispose on switch to B")
        #expect(devScopeA.isDisposed, "Device scope mounted under accountScope A must cascade-dispose")
        #expect(resA.cacheNamespace != resB.cacheNamespace)
        #expect(await resB.cache.devices().isEmpty, "Account B cache must not see Account A devices")
        await resB.cache.saveDevices([sampleDevice(id: "dev-beta", name: "Beta Linux")])
        #expect(await resA.cache.devices().map(\.id) == ["dev-alpha"])

        // 3) Sign out -> LAN mode: Account B scope disposes, account config unbinds, LAN cache isolated.
        h.http.enqueue(HttpResponse(status: 200, body: Data("{}".utf8)))
        await k.accountSession.signOut()
        #expect(scopeB.isDisposed)
        let lanDecision = k.accountSession.enterLanMode()
        #expect(lanDecision.snapshot.status == .lan)
        let lanScope = try #require(k.accountSession.currentAccountScope)
        let resLan = k.bindAccountResources(accountID: nil, accountScopeKey: "lan-local", accountScope: lanScope)

        #expect(k.localConfig.currentAccountID == nil)
        #expect((k.currentAccountConfig as AnyObject) === k.localConfig)
        #expect(await resLan.cache.devices().isEmpty, "LAN cache must stay isolated from Account A and B")
        await resLan.cache.saveDevices([sampleDevice(id: "dev-lan", name: "LAN Box")])
        #expect(await resLan.cache.devices().map(\.id) == ["dev-lan"])
        #expect(await resA.cache.devices().map(\.id) == ["dev-alpha"])
        #expect(await resB.cache.devices().map(\.id) == ["dev-beta"])

        await k.dispose()
    }

    @Test("4. Idempotent dispose unregisters all watchers, flushes config, cancels tasks, and blocks late callbacks")
    func idempotentDisposeCleanupAndZeroLateCallbacks() async throws {
        let h = try makeHarness()
        let k = h.kernel

        let lifecycleEvents = KernelTestCounter()
        let networkEvents = KernelTestCounter()
        let lanEvents = KernelTestCounter()
        let pushTokenEvents = KernelTestCounter()
        let topologyEvents = KernelTestCounter()
        let workspaceSyncEvents = KernelTestCounter()
        let accountLifecycleEvents = KernelTestCounter()
        let notificationPolicyEvents = KernelTestCounter()

        _ = h.appRuntime.watchLifecycle(scope: k.appScope) { _ in lifecycleEvents.increment() }
        _ = h.appRuntime.watchNetwork(scope: k.appScope) { _ in networkEvents.increment() }
        _ = h.lanDiscovery.startBrowse(scope: k.appScope) { _ in lanEvents.increment() }
        _ = h.notification.watchPushToken(scope: k.appScope) { _ in pushTokenEvents.increment() }
        _ = k.lanTopology.watch(scope: k.appScope) { _ in topologyEvents.increment() }
        _ = k.workspaceSyncEngine.watch(scope: k.appScope) { _ in workspaceSyncEvents.increment() }
        _ = k.accountLifecycle.watch(scope: k.appScope) { _ in accountLifecycleEvents.increment() }
        _ = k.notificationEngine.watch(scope: k.appScope) { _ in notificationPolicyEvents.increment() }

        #expect(h.appRuntime.activeWatcherCount == 2)
        #expect(h.lanDiscovery.activeBrowseCount == 1)
        #expect(h.notification.activePushTokenWatcherCount == 2)
        #expect(k.lanTopology.activeWatcherCount == 2)
        #expect(k.workspaceSyncEngine.activeWatcherCount == 3)
        #expect(k.accountLifecycle.activeWatcherCount == 1)
        #expect(k.notificationEngine.activeWatcherCount == 1)

        // Launch a long-lived child task on appScope to confirm deterministic cancellation on dispose().
        let taskStarted = KernelTestSignal()
        let taskCancelled = KernelTestFlag()
        let blocker = KernelTestSignal()
        _ = try k.appScope.launch {
            taskStarted.signal()
            await withTaskCancellationHandler {
                await blocker.wait()
            } onCancel: {
                taskCancelled.set(true)
                blocker.signal()
            }
        }
        await taskStarted.wait()

        // Mutate config without manually calling flush(); kernel.dispose() must flush durably.
        k.localConfig.set(ClientConfigKeys.uiAppearance, "light")

        // Dispose twice to verify strict idempotency.
        await k.dispose()
        await k.dispose()

        #expect(k.appScope.isDisposed)
        #expect(taskCancelled.value, "Child task tethered to appScope must be cancelled on dispose")
        #expect(h.appRuntime.activeWatcherCount == 0)
        #expect(h.lanDiscovery.activeBrowseCount == 0)
        #expect(h.notification.activePushTokenWatcherCount == 0)
        #expect(k.lanTopology.activeWatcherCount == 0)
        #expect(k.workspaceSyncEngine.activeWatcherCount == 0)
        #expect(k.accountLifecycle.activeWatcherCount == 0)
        #expect(k.notificationEngine.activeWatcherCount == 0)

        // Post-dispose mutations on all fake drivers must deliver ZERO late callbacks.
        let beforeLifecycle = lifecycleEvents.value
        let beforeNetwork = networkEvents.value
        let beforeLan = lanEvents.value
        let beforeToken = pushTokenEvents.value
        let beforeTopology = topologyEvents.value
        let beforeWorkspaceSync = workspaceSyncEvents.value
        let beforeAccountLifecycle = accountLifecycleEvents.value
        let beforeNotificationPolicy = notificationPolicyEvents.value

        h.appRuntime.setLifecycle(.background)
        h.appRuntime.setNetwork(.offline)
        h.lanDiscovery.upsertPeer(
            LanDiscoveredPeer(
                serviceKey: "late-peer",
                serviceName: "Late Peer",
                displayName: "Late Peer",
                port: 8443
            )
        )
        h.notification.emitPushToken(PushTokenUpdate(provider: .apns, token: "late-token"))
        _ = k.lanTopology.recomputeUnifiedDevices()
        k.workspaceSyncEngine.setDevicesLoaded(true)
        k.accountLifecycle.recordServerWebOrigin(serverURL: "https://late.example", webOrigin: "https://late.example")
        k.notificationEngine.updateNotifySound(false)

        #expect(lifecycleEvents.value == beforeLifecycle)
        #expect(networkEvents.value == beforeNetwork)
        #expect(lanEvents.value == beforeLan)
        #expect(pushTokenEvents.value == beforeToken)
        #expect(topologyEvents.value == beforeTopology)
        #expect(workspaceSyncEvents.value == beforeWorkspaceSync)
        #expect(accountLifecycleEvents.value == beforeAccountLifecycle)
        #expect(notificationPolicyEvents.value == beforeNotificationPolicy)

        // Unflushed config mutation was durably flushed to backing InMemoryKvStorage during dispose().
        #expect(
            h.kvStorage.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.uiAppearance.id)
                == .string("light")
        )
    }
}
