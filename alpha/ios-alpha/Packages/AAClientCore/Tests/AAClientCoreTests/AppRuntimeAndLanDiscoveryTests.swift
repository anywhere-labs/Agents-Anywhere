@testable import AAClientCore
import Foundation
import Testing

/// Deterministic tests for Layer 2 peripheral services #5 (`AppRuntimeService`) and #6
/// (`LanDiscoveryService`), plus `bindAppRuntimeTransitions` application-entry recovery semantics.
///
/// 1:1 mirror of Android `AppRuntimeAndLanDiscoveryTest.kt`.
@Suite("Layer 2 AppRuntimeService & LanDiscoveryService")
struct AppRuntimeAndLanDiscoveryTests {

    private final class LockedList<Element: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var items: [Element] = []
        func append(_ item: Element) { lock.withLock { items.append(item) } }
        var snapshot: [Element] { lock.withLock { items } }
    }

    private final class LockedCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        @discardableResult func increment() -> Int {
            lock.withLock {
                count += 1
                return count
            }
        }
        var value: Int { lock.withLock { count } }
    }

    @Test("1. AppRuntimeService enforces explicit tri-state lifecycle, 5-state network, dedup, and zero-leak dispose")
    func appRuntimeServiceCapabilitiesDedupAndDispose() async throws {
        let appScope = Scope.root("app-runtime-test")
        let childScope = try appScope.fork("child")

        let host = HostRuntimeInfo(
            platform: "ios",
            osVersion: "iOS 26.0",
            appVersion: "3.1.0-alpha.1",
            channel: "alpha"
        )
        let runtime = FakeAppRuntimeService(
            initialLifecycle: .unknown,
            initialNetwork: .unknown,
            host: host
        )

        // Explicit capability semantics: .unknown is NEVER treated as foreground or online/offline.
        #expect(runtime.snapshot.lifecycle == .unknown)
        #expect(runtime.snapshot.isForeground == false)
        #expect(runtime.snapshot.network == .unknown)
        #expect(runtime.snapshot.network.isOnline == false)
        #expect(runtime.snapshot.network.isDefinitelyOffline == false)
        #expect(runtime.snapshot.host == host)

        let lifecycleEvents = LockedList<AppLifecycleState>()
        let networkEvents = LockedList<NetworkConnectivityState>()

        let disposeLifecycle = runtime.watchLifecycle(scope: childScope) { lifecycleEvents.append($0) }
        let disposeNetwork = runtime.watchNetwork(scope: childScope) { networkEvents.append($0) }
        #expect(runtime.activeWatcherCount == 2)

        // Lifecycle transitions + deduplication.
        runtime.setLifecycle(.unknown) // duplicate -> ignored
        runtime.setLifecycle(.foreground)
        runtime.setLifecycle(.foreground) // duplicate -> ignored
        #expect(runtime.snapshot.isForeground == true)
        runtime.setLifecycle(.background)
        #expect(runtime.snapshot.isForeground == false)
        runtime.setLifecycle(.unknown)
        #expect(runtime.snapshot.isForeground == false)

        #expect(lifecycleEvents.snapshot == [.foreground, .background, .unknown])

        // All 5 network states + deduplication.
        runtime.setNetwork(.wifi)
        runtime.setNetwork(.wifi) // duplicate -> ignored
        #expect(runtime.snapshot.network.isOnline == true)
        runtime.setNetwork(.cellular)
        #expect(runtime.snapshot.network.isOnline == true)
        runtime.setNetwork(.ethernet)
        #expect(runtime.snapshot.network.isOnline == true)
        runtime.setNetwork(.offline)
        #expect(runtime.snapshot.network.isOnline == false)
        #expect(runtime.snapshot.network.isDefinitelyOffline == true)
        runtime.setNetwork(.unknown)
        #expect(runtime.snapshot.network.isOnline == false)
        #expect(runtime.snapshot.network.isDefinitelyOffline == false)

        #expect(networkEvents.snapshot == [.wifi, .cellular, .ethernet, .offline, .unknown])

        // Manual disposable detaches cleanly without leaking abort listeners.
        disposeLifecycle()
        #expect(runtime.activeWatcherCount == 1)
        #expect(childScope.abortListenerCountForTest == 1)

        // Scope disposal detaches remaining watcher and blocks all late callbacks.
        await childScope.dispose()
        #expect(runtime.activeWatcherCount == 0)
        #expect(childScope.abortListenerCountForTest == 0)

        runtime.setLifecycle(.foreground)
        runtime.setNetwork(.wifi)
        #expect(lifecycleEvents.snapshot.count == 3)
        #expect(networkEvents.snapshot.count == 5)

        // Idempotent manual dispose + subscribing on disposed scope is a safe no-op.
        disposeNetwork()
        _ = runtime.watchLifecycle(scope: childScope) { _ in
            Issue.record("must never fire on disposed scope")
        }
        #expect(runtime.activeWatcherCount == 0)

        await appScope.dispose()
    }

    @Test("2. LanDiscoveryService surfaces explicit capability states, peer updates, and cleans up on scope dispose")
    func lanDiscoveryServiceCapabilitiesPeersAndDispose() async throws {
        let appScope = Scope.root("lan-discovery-test")
        let sheetScope = try appScope.fork("lan-sheet")

        let discovery = FakeLanDiscoveryService(initialAvailability: .active)
        let snapshots = LockedList<LanDiscoverySnapshot>()

        _ = discovery.startBrowse(serviceType: LanConstants.mdnsServiceType, scope: sheetScope) { snap in
            snapshots.append(snap)
        }
        #expect(discovery.activeBrowseCount == 1)
        #expect(discovery.activeServiceTypes == [LanConstants.mdnsServiceType])
        #expect(snapshots.snapshot.count == 1)
        #expect(snapshots.snapshot.last?.availability == .active)
        #expect(snapshots.snapshot.last?.isSearching == true)

        // Peer upsert, update, and removal (sorted deterministically by displayName).
        let peerB = LanDiscoveredPeer(
            serviceKey: "studio|_agents-anywhere._tcp|local.",
            serviceName: "studio",
            deviceID: "dev-studio",
            displayName: "Mac Studio",
            platform: "darwin",
            color: "coral",
            port: 17420,
            endpoints: [LanEndpointSpec(host: "192.168.1.20", port: 17420, kind: "lan")]
        )
        let peerA = LanDiscoveredPeer(
            serviceKey: "alpha|_agents-anywhere._tcp|local.",
            serviceName: "alpha",
            deviceID: "dev-alpha",
            displayName: "Alpha Box",
            platform: "linux",
            color: "teal",
            port: 17420,
            endpoints: []
        )
        discovery.upsertPeer(peerB)
        discovery.upsertPeer(peerA)
        #expect(snapshots.snapshot.last?.peers.map(\.displayName) == ["Alpha Box", "Mac Studio"])
        #expect(peerA.primaryAddressText == "alpha.local:17420")
        #expect(peerB.primaryAddressText == "192.168.1.20:17420")
        #expect(peerA.probeEndpoints.first?.host == "alpha.local")

        discovery.removePeer(serviceKey: peerA.serviceKey)
        #expect(snapshots.snapshot.last?.peers.map(\.displayName) == ["Mac Studio"])

        // Explicit non-active capability states MUST surface verbatim (never masked as active).
        for state: LanDiscoveryAvailability in [.permissionDenied, .unsupported, .unavailable, .unknown, .idle] {
            discovery.setAvailability(state, errorMessage: "state=\(state.rawValue)")
            #expect(snapshots.snapshot.last?.availability == state)
            #expect(snapshots.snapshot.last?.isSearching == false)
            #expect(snapshots.snapshot.last?.errorMessage == "state=\(state.rawValue)")
        }

        // Disposing sheetScope immediately stops browsing with zero leaked abort listeners.
        let countBeforeDispose = snapshots.snapshot.count
        await sheetScope.dispose()
        #expect(discovery.activeBrowseCount == 0)
        #expect(sheetScope.abortListenerCountForTest == 0)

        discovery.upsertPeer(peerA)
        discovery.setAvailability(.active)
        #expect(snapshots.snapshot.count == countBeforeDispose)

        await appScope.dispose()
    }

    @Test("3. mountPeripheralServices resolves appRuntime and lanDiscovery lexically with child shadowing")
    func mountPeripheralServicesAndChildShadowing() async throws {
        let appScope = Scope.root("app")
        let rootRuntime = FakeAppRuntimeService()
        let rootDiscovery = FakeLanDiscoveryService()

        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: FakeClockService(),
            kvStorage: InMemoryKvStorage(),
            appRuntime: rootRuntime,
            lanDiscovery: rootDiscovery
        )

        #expect((try appScope.require(PeripheralKeys.appRuntime) as AnyObject) === rootRuntime)
        #expect((try appScope.require(PeripheralKeys.lanDiscovery) as AnyObject) === rootDiscovery)

        let child = try appScope.fork("sheet")
        #expect((try child.require(PeripheralKeys.appRuntime) as AnyObject) === rootRuntime)
        #expect((try child.require(PeripheralKeys.lanDiscovery) as AnyObject) === rootDiscovery)

        let overrideDiscovery = FakeLanDiscoveryService(initialAvailability: .permissionDenied)
        try child.provide(PeripheralKeys.lanDiscovery, overrideDiscovery)
        #expect((try child.require(PeripheralKeys.lanDiscovery) as AnyObject) === overrideDiscovery)
        #expect((try appScope.require(PeripheralKeys.lanDiscovery) as AnyObject) === rootDiscovery)

        await appScope.dispose()
    }

    @Test("4. bindAppRuntimeTransitions drives foreground resume, offline-to-online recovery, 350ms FakeClock debounce, and dispose cleanup")
    func bindAppRuntimeTransitionsApplicationEntryFlow() async throws {
        let clock = FakeClockService(initialNowMs: 1_775_000_000_000)

        // Policy A: iOS `.onOnlineTransition` with 350ms FakeClock debounce
        let appScope = Scope.root("runtime-ios-entry")
        let runtime = FakeAppRuntimeService(initialLifecycle: .unknown, initialNetwork: .unknown)
        let fgFlags = LockedList<Bool>()
        let bgCount = LockedCounter()
        let recoverCount = LockedCounter()

        _ = bindAppRuntimeTransitions(
            scope: appScope,
            runtime: runtime,
            clock: clock,
            recoveryPolicy: .onOnlineTransition,
            networkDebounceMs: 350,
            onForeground: { fromBg in fgFlags.append(fromBg) },
            onBackground: { bgCount.increment() },
            onNetworkRecovered: { recoverCount.increment() }
        )

        // Cold start .unknown -> .foreground reports returnedFromBackground = false; .unknown -> .wifi seeds baseline (0 recoveries).
        runtime.setLifecycle(.foreground)
        runtime.setNetwork(.wifi)
        #expect(fgFlags.snapshot == [false])
        #expect(clock.pendingSleepCount == 0)
        #expect(recoverCount.value == 0)

        // Background -> unknown -> foreground reports returnedFromBackground = true; .unknown emits nothing.
        runtime.setLifecycle(.background)
        runtime.setLifecycle(.unknown)
        #expect(bgCount.value == 1)
        #expect(fgFlags.snapshot == [false])
        runtime.setLifecycle(.foreground)
        #expect(fgFlags.snapshot == [false, true])

        // Offline -> wifi triggers 350ms debounced recovery deterministically on FakeClock.
        runtime.setNetwork(.offline)
        runtime.setNetwork(.wifi)
        for _ in 0..<200 where clock.pendingSleepCount == 0 {
            await Task.yield()
        }
        #expect(clock.pendingSleepCount == 1)
        clock.advanceBy(349)
        await Task.yield()
        #expect(recoverCount.value == 0)
        clock.advanceBy(1)
        for _ in 0..<200 where recoverCount.value == 0 {
            await Task.yield()
        }
        #expect(recoverCount.value == 1)

        // Transport handoff .wifi -> .cellular cancelled immediately when entering .background or disposing scope.
        runtime.setNetwork(.cellular)
        for _ in 0..<200 where clock.pendingSleepCount == 0 {
            await Task.yield()
        }
        #expect(clock.pendingSleepCount == 1)
        runtime.setLifecycle(.background)
        for _ in 0..<200 where clock.pendingSleepCount > 0 {
            await Task.yield()
        }
        #expect(clock.pendingSleepCount == 0)
        #expect(recoverCount.value == 1)

        // Dispose cancels watchers and any pending debounce sleep.
        runtime.setNetwork(.wifi)
        for _ in 0..<200 where clock.pendingSleepCount == 0 {
            await Task.yield()
        }
        await appScope.dispose()
        #expect(clock.pendingSleepCount == 0)
        #expect(runtime.activeWatcherCount == 0)
        #expect(recoverCount.value == 1)

        // Policy B: `.afterOfflineOnly` ignores .wifi -> .cellular without offline, recovers on .offline -> .wifi.
        let scopeB = Scope.root("runtime-after-offline")
        let runtimeB = FakeAppRuntimeService(initialLifecycle: .foreground, initialNetwork: .wifi)
        let recoverB = LockedCounter()
        _ = bindAppRuntimeTransitions(
            scope: scopeB,
            runtime: runtimeB,
            clock: clock,
            recoveryPolicy: .afterOfflineOnly,
            networkDebounceMs: 0,
            onForeground: { _ in },
            onBackground: {},
            onNetworkRecovered: { recoverB.increment() }
        )
        runtimeB.setNetwork(.cellular)
        await Task.yield()
        #expect(recoverB.value == 0)
        runtimeB.setNetwork(.offline)
        runtimeB.setNetwork(.wifi)
        for _ in 0..<200 where recoverB.value == 0 {
            await Task.yield()
        }
        #expect(recoverB.value == 1)
        await scopeB.dispose()
        #expect(runtimeB.activeWatcherCount == 0)
    }
}
