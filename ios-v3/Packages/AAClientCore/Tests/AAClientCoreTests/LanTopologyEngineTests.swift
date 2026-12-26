import Foundation
import Testing
@testable import AAClientCore

private final class LanEngineTestFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = false
    func set(_ next: Bool) { lock.withLock { _value = next } }
    var value: Bool { lock.withLock { _value } }
}

private final class LanEngineTestCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0
    @discardableResult
    func increment() -> Int { lock.withLock { _value += 1; return _value } }
    var value: Int { lock.withLock { _value } }
}

private final class LanEngineTestList<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []
    func append(_ item: T) { lock.withLock { items.append(item) } }
    func clear() { lock.withLock { items.removeAll() } }
    var all: [T] { lock.withLock { items } }
}

private final class LanEngineTestSignal: @unchecked Sendable {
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

private final class LanEngineHandlerBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _openTunnel: LanTopologyEngine.OpenPeerTunnelHandler?
    private var _fetchJump: LanTopologyEngine.FetchLanJumpPeersHandler?

    var openTunnel: LanTopologyEngine.OpenPeerTunnelHandler? {
        get { lock.withLock { _openTunnel } }
        set { lock.withLock { _openTunnel = newValue } }
    }

    var fetchJump: LanTopologyEngine.FetchLanJumpPeersHandler? {
        get { lock.withLock { _fetchJump } }
        set { lock.withLock { _fetchJump = newValue } }
    }
}

/// 100% headless Swift Testing unit tests for pure Core `LanTopologyEngine`
/// (1:1 symmetric with Android `:core/topology/LanTopologyEngineTest.kt`).
///
/// Zero UIKit, zero SwiftUI, zero Network, zero wall-clock sleeps.
@Suite("LanTopologyEngine Pure Core")
struct LanTopologyEngineTests {

    private struct Harness {
        let http: MockHttpService
        let clock: FakeClockService
        let kernel: AppKernel
        let handlers: LanEngineHandlerBox
        let jumpQueryHosts: LanEngineTestList<String>

        var engine: LanTopologyEngine { kernel.lanTopology }

        func signInCloud(userID: String = "user-1") async throws {
            let json = """
            {
              "access_token": "at-\(userID)",
              "refresh_token": "rt-\(userID)",
              "expires_in": 300,
              "client_id": "cid-1",
              "user": { "id": "\(userID)", "email": "\(userID)@example.com", "display_name": "\(userID)", "role": "admin" }
            }
            """
            http.enqueue(HttpResponse(status: 200, body: Data(json.utf8)))
            _ = try await kernel.accountSession.signInLocal(
                serverURL: "https://control.example",
                email: "\(userID)@example.com",
                password: "pw"
            )
        }
    }

    private func makeHarness() throws -> Harness {
        let http = MockHttpService()
        let clock = FakeClockService(initialNowMs: 1_700_000_000_000)
        let handlers = LanEngineHandlerBox()
        let jumpQueryHosts = LanEngineTestList<String>()

        let drivers = AppKernelDrivers(
            http: http,
            secretStore: InMemorySecretStoreService(),
            legacySecrets: MemorySecretStore(),
            clock: clock,
            kvStorage: InMemoryKvStorage(),
            appRuntime: FakeAppRuntimeService(initialLifecycle: .foreground, initialNetwork: .wifi),
            lanDiscovery: FakeLanDiscoveryService(),
            cacheStorage: InMemoryCacheStorage(),
            notification: FakeNotificationService(clock: clock),
            lanOpenPeerTunnel: { deviceID, forceRefresh in
                if let fn = handlers.openTunnel {
                    try await fn(deviceID, forceRefresh)
                }
            },
            lanFetchJumpPeers: { hostID in
                jumpQueryHosts.append(hostID)
                if let fn = handlers.fetchJump {
                    return try await fn(hostID)
                }
                return LanPeersListResult(supported: true, peers: [])
            }
        )
        let kernel = try AppKernel(drivers: drivers)
        return Harness(http: http, clock: clock, kernel: kernel, handlers: handlers, jumpQueryHosts: jumpQueryHosts)
    }

    private let validPubKey = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo"

    private func sampleEndpoint(host: String = "192.168.1.42", port: Int = 17420) -> LanEndpointSpec {
        LanEndpointSpec(host: host, port: port, kind: "lan")
    }

    private func samplePeer(_ id: String, cloudDeviceID: String? = nil) -> LanDirectDeviceRecord {
        LanDirectDeviceRecord(
            deviceID: id,
            cloudDeviceID: cloudDeviceID,
            name: "Studio (\(id))",
            color: "emerald",
            platform: "darwin",
            e2ePublicKey: validPubKey,
            endpoints: [sampleEndpoint()],
            lastGoodEndpoint: "192.168.1.42:17420",
            pinnedEndpoint: nil,
            addedAt: "2026-12-25T00:00:00Z",
            lastConnectedAt: "2026-12-25T00:00:00Z"
        )
    }

    private func sampleHello(_ id: String) -> LanHelloPayload {
        LanHelloPayload(
            protocolVersion: 1,
            deviceID: id,
            deviceName: "Studio (\(id))",
            platform: "darwin",
            connectorVersion: "3.0.1",
            e2ePublicKey: validPubKey,
            endpoints: [sampleEndpoint()],
            serverTimeMs: 1_700_000_000_000
        )
    }

    private func sampleCloudDevice(_ id: String, ownership: String = "owned", presence: String = "online") -> ListDevicesResponseDeviceRecord {
        ListDevicesResponseDeviceRecord(
            id: id,
            name: "Cloud \(id)",
            color: "blue",
            platform: "darwin",
            connectorVersion: "3.0.1",
            modeHint: "normal",
            presence: presence,
            createdAt: "2026-12-25T00:00:00Z",
            lastSeenAt: "2026-12-25T00:00:00Z",
            ownership: ownership
        )
    }

    @Test("1. Direct LAN and cloud shadowing preserve unified device projection and connection kinds")
    func directLanAndCloudShadowingProjection() async throws {
        let h = try makeHarness()
        let peer = samplePeer("lan-1", cloudDeviceID: "cloud-1")
        try h.kernel.lanStore.upsert(peer)
        _ = h.kernel.accountSession.enterLanMode()
        await h.engine.hydratePersistedPeers()

        #expect(h.engine.snapshot.unifiedDevices.map(\.id) == ["lan-1"])
        #expect(h.engine.snapshot.deviceConnectionKind("lan-1").isLan)
        #expect(h.engine.snapshot.routeByDeviceID["lan-1"] == .lanDirect(deviceID: "lan-1"))

        // Signing into cloud mode hides direct LAN peers and projects cloud devices exclusively.
        try await h.signInCloud()
        await h.engine.setCloudDevices([sampleCloudDevice("cloud-1")])
        #expect(h.engine.snapshot.unifiedDevices.map(\.id) == ["cloud-1"])
        #expect(!h.engine.snapshot.deviceConnectionKind("cloud-1").isLan)
        #expect(h.engine.snapshot.routeByDeviceID["lan-1"] == nil)

        await h.kernel.dispose()
    }

    @Test("2. Rapid reconnect disposes previous lanPeerScope and blocks stale failure callback")
    func rapidReconnectDisposesPreviousScopeAndBlocksStaleFailure() async throws {
        let h = try makeHarness()
        try h.kernel.lanStore.upsert(samplePeer("lan-1"))
        _ = h.kernel.accountSession.enterLanMode()
        await h.engine.hydratePersistedPeers()

        let attempt = LanEngineTestCounter()
        let attempt1Started = LanEngineTestSignal()
        let attempt1Cancelled = LanEngineTestSignal()
        let blocker1 = LanEngineTestSignal()
        let attempt2Gate = LanEngineTestSignal()

        h.handlers.openTunnel = { _, _ in
            if attempt.increment() == 1 {
                attempt1Started.signal()
                await withTaskCancellationHandler {
                    await blocker1.wait()
                } onCancel: {
                    attempt1Cancelled.signal()
                    blocker1.signal()
                }
                throw CancellationError()
            } else {
                await attempt2Gate.wait()
            }
        }

        let firstTask = try h.kernel.accountScope.launch {
            _ = await h.engine.connectDirectPeer(deviceID: "lan-1")
        }
        await attempt1Started.wait()
        let scope1 = try #require(h.engine.currentPeerScope(for: "lan-1"))

        let secondTask = try h.kernel.accountScope.launch {
            _ = await h.engine.connectDirectPeer(deviceID: "lan-1", forceRefresh: true)
        }
        await attempt1Cancelled.wait()
        #expect(scope1.isDisposed)
        let scope2 = try #require(h.engine.currentPeerScope(for: "lan-1"))
        #expect(scope2.isLive)

        h.engine.handleDirectLanConnected(
            deviceID: "lan-1",
            winningEndpoint: sampleEndpoint(),
            discoveredEndpoints: [sampleEndpoint()],
            hello: sampleHello("lan-1"),
            latencyMs: 5,
            expectedScope: scope2
        )
        attempt2Gate.signal()
        await firstTask.value
        await secondTask.value
        #expect(h.engine.snapshot.lanDirectPresence["lan-1"] == "online")

        // Stale failure attributed to disposed scope1 MUST NOT overwrite online state.
        h.engine.handleDirectLanFailed(deviceID: "lan-1", message: "stale timeout", expectedScope: scope1)
        #expect(h.engine.snapshot.lanDirectPresence["lan-1"] == "online")
        #expect(h.engine.snapshot.lanDirectStatus["lan-1"]?.lastError == nil)

        await h.kernel.dispose()
    }

    @Test("3. Removing direct peer disposes peerScope, cascades relayed peers, and rejects late connect")
    func removeDirectPeerCascadesRelayedAndBlocksResurrection() async throws {
        let h = try makeHarness()
        try h.kernel.lanStore.upsert(samplePeer("lan-1"))
        _ = h.kernel.accountSession.enterLanMode()
        await h.engine.hydratePersistedPeers()

        h.handlers.fetchJump = { _ in
            LanPeersListResult(
                supported: true,
                peers: [
                    LanRelayedPeerInfo(
                        peerDeviceID: "lan-gpu",
                        name: "GPU",
                        platform: "linux",
                        status: "online",
                        relayHostDeviceID: "lan-1",
                        relayHostName: "Studio (lan-1)",
                        allowRelay: true
                    ),
                ]
            )
        }

        let online = await h.engine.connectDirectPeer(deviceID: "lan-1")
        #expect(online)
        let peerScope = try #require(h.engine.currentPeerScope(for: "lan-1"))
        #expect(h.engine.snapshot.lanRelayedPeers["lan-gpu"] != nil)

        let removed = await h.engine.removeDirectPeer("lan-1")
        #expect(peerScope.isDisposed)
        #expect(h.engine.currentPeerScope(for: "lan-1") == nil)
        #expect(removed.removedDeviceIDs.contains("lan-1"))
        #expect(removed.removedDeviceIDs.contains("lan-gpu"))
        #expect(h.engine.snapshot.lanDirectDevices.isEmpty)
        #expect(h.engine.snapshot.lanRelayedPeers.isEmpty)

        // Late connected callback for disposed scope MUST NOT resurrect removed peer.
        h.engine.handleDirectLanConnected(
            deviceID: "lan-1",
            winningEndpoint: sampleEndpoint(),
            discoveredEndpoints: [sampleEndpoint()],
            hello: sampleHello("lan-1"),
            latencyMs: 4,
            expectedScope: peerScope
        )
        #expect(h.engine.snapshot.lanDirectDevices.isEmpty)
        #expect(h.engine.snapshot.lanDirectPresence["lan-1"] == nil)

        await h.kernel.dispose()
    }

    @Test("4. Host offline cascades to 1-hop relayed peers and account exit disposes peerScopes")
    func hostOfflineCascadesAndAccountExitDisposesPeerScopes() async throws {
        let h = try makeHarness()
        try h.kernel.lanStore.upsert(samplePeer("lan-1"))
        _ = h.kernel.accountSession.enterLanMode()
        await h.engine.hydratePersistedPeers()

        h.handlers.fetchJump = { _ in
            LanPeersListResult(
                supported: true,
                peers: [
                    LanRelayedPeerInfo(
                        peerDeviceID: "lan-gpu",
                        name: "GPU",
                        platform: "linux",
                        status: "online",
                        relayHostDeviceID: "lan-1",
                        relayHostName: "Studio (lan-1)",
                        allowRelay: true
                    ),
                ]
            )
        }

        _ = await h.engine.connectDirectPeer(deviceID: "lan-1")
        let peerScope = try #require(h.engine.currentPeerScope(for: "lan-1"))
        #expect(h.engine.snapshot.unifiedDevices.first(where: { $0.id == "lan-gpu" })?.presence == "online")

        h.engine.handleDirectLanFailed(deviceID: "lan-1", message: "link down", expectedScope: peerScope)
        #expect(h.engine.snapshot.unifiedDevices.first(where: { $0.id == "lan-gpu" })?.presence == "offline")

        _ = h.kernel.accountSession.exitLanMode()
        #expect(peerScope.isDisposed)
        #expect(h.engine.currentPeerScope(for: "lan-1") == nil)
        #expect(h.engine.snapshot.unifiedDevices.isEmpty)

        await h.kernel.dispose()
    }

    @Test("5. Cloud relay skips shared hosts, applies anti-detour, and caches unsupported hosts")
    func cloudRelaySkipsSharedAppliesAntiDetourAndCachesUnsupported() async throws {
        let h = try makeHarness()
        try await h.signInCloud()
        let ownedHost = sampleCloudDevice("dev-owned", ownership: "owned")
        let sharedHost = sampleCloudDevice("dev-shared", ownership: "shared")
        let legacyHost = sampleCloudDevice("dev-legacy", ownership: "owned")
        await h.engine.setCloudDevices([ownedHost, sharedHost, legacyHost])

        h.handlers.fetchJump = { hostID in
            switch hostID {
            case "dev-owned":
                return LanPeersListResult(
                    supported: true,
                    peers: [
                        LanRelayedPeerInfo(
                            peerDeviceID: "lan-gpu",
                            name: "GPU Box",
                            platform: "linux",
                            status: "online",
                            relayHostDeviceID: "dev-owned",
                            relayHostName: "Owned Mac",
                            allowRelay: true
                        ),
                        LanRelayedPeerInfo(
                            peerDeviceID: "lan-dup-legacy",
                            cloudDeviceID: "dev-legacy",
                            name: "Legacy Duplicate",
                            platform: "darwin",
                            status: "online",
                            relayHostDeviceID: "dev-owned",
                            relayHostName: "Owned Mac",
                            allowRelay: true
                        ),
                    ]
                )
            case "dev-legacy":
                return LanPeersListResult(supported: false, peers: [])
            default:
                Issue.record("Shared host must never be queried: \(hostID)")
                return LanPeersListResult(supported: false, peers: [])
            }
        }

        let res = await h.engine.refreshCloudRelayedPeers()
        #expect(Set(h.jumpQueryHosts.all) == Set(["dev-owned", "dev-legacy"]))
        #expect(Array(h.engine.snapshot.lanRelayedPeers.keys) == ["lan-gpu"])
        #expect(h.engine.snapshot.lanRelayedPeers["lan-gpu"]?.viaCloud == true)
        #expect(res.newlyOnlineRelayedIDs == Set(["lan-gpu"]))
        #expect(h.engine.snapshot.routeByDeviceID["lan-gpu"] == .lanRelayed(relayHostDeviceID: "dev-owned", viaCloud: true))

        // Second refresh skips cached unsupported host `dev-legacy`.
        h.jumpQueryHosts.clear()
        await h.engine.refreshCloudRelayedPeers()
        #expect(h.jumpQueryHosts.all == ["dev-owned"])

        // Clearing cache allows re-querying `dev-legacy`.
        h.engine.clearCloudLanListUnsupported(deviceID: "dev-legacy")
        h.jumpQueryHosts.clear()
        await h.engine.refreshCloudRelayedPeers()
        #expect(Set(h.jumpQueryHosts.all) == Set(["dev-owned", "dev-legacy"]))

        // Removing cloud host cascades removal of its relayed peer.
        let removed = await h.engine.removeCloudDevice("dev-owned")
        #expect(removed.removedDeviceIDs.contains("lan-gpu"))
        #expect(h.engine.snapshot.lanRelayedPeers.isEmpty)

        await h.kernel.dispose()
    }

    @Test("6. upsertPairedPeer enforces single primary host and endpoint mutations persist")
    func upsertPairedPeerAndEndpointMutations() async throws {
        let h = try makeHarness()
        _ = h.kernel.accountSession.enterLanMode()

        let resA = await h.engine.upsertPairedPeer(samplePeer("lan-a"), winningEndpoint: sampleEndpoint(), verifyTunnel: true)
        #expect(resA.errorMessage == nil)
        #expect(h.engine.snapshot.lanDirectDevices.map(\.deviceID) == ["lan-a"])

        #expect(try await h.engine.addCustomEndpoint(deviceID: "lan-a", rawAddress: "100.88.1.9:17420") != nil)
        #expect(await h.engine.setPinnedEndpoint(deviceID: "lan-a", endpointKey: "100.88.1.9:17420") != nil)
        #expect(h.engine.snapshot.primaryLanHost?.pinnedEndpoint == "100.88.1.9:17420")
        #expect(await h.engine.removeCustomEndpoint(deviceID: "lan-a", endpointKey: "100.88.1.9:17420") != nil)
        #expect(h.engine.snapshot.primaryLanHost?.pinnedEndpoint == nil)

        // Pairing host B replaces host A cleanly.
        let resB = await h.engine.upsertPairedPeer(
            samplePeer("lan-b"),
            winningEndpoint: sampleEndpoint(host: "192.168.1.50"),
            verifyTunnel: true
        )
        #expect(resB.removedDeviceIDs.contains("lan-a"))
        #expect(h.engine.snapshot.lanDirectDevices.map(\.deviceID) == ["lan-b"])

        await h.kernel.dispose()
    }

    @Test("7. Concurrent watch and scope dispose has zero TOCTOU callbacks after dispose returns")
    func concurrentWatchAndScopeDisposeZeroToctou() async throws {
        let h = try makeHarness()
        let baseWatchers = h.engine.activeWatcherCount
        let childScope = try h.kernel.appScope.fork("ui-observer")
        let entered = LanEngineTestSignal()
        let release = DispatchSemaphore(value: 0)
        let disposed = LanEngineTestFlag()
        let deliveries = LanEngineTestCounter()
        let lateCallbacks = LanEngineTestCounter()

        h.engine.watch(scope: childScope) { _ in
            if disposed.value { lateCallbacks.increment() }
            if deliveries.increment() == 1 {
                entered.signal()
                _ = release.wait(timeout: .now() + 5)
            }
        }
        #expect(h.engine.activeWatcherCount == baseWatchers + 1)

        let emitTask = Task.detached {
            _ = h.engine.recomputeUnifiedDevices()
        }
        await entered.wait()

        let disposeTask = Task.detached {
            await childScope.dispose()
            disposed.set(true)
        }
        release.signal()
        await emitTask.value
        await disposeTask.value

        #expect(h.engine.activeWatcherCount == baseWatchers)
        for _ in 0..<5 { _ = h.engine.recomputeUnifiedDevices() }
        #expect(lateCallbacks.value == 0)

        await h.kernel.dispose()
        #expect(h.engine.activeWatcherCount == 0)
    }

    @Test("8. Concurrent multi-thread emits with re-entrant dispose stay deadlock-free, monotonic, and zero-late")
    func concurrentMultiThreadEmitsReentrantDisposeMonotonic() async throws {
        let h = try makeHarness()
        let baseWatchers = h.engine.activeWatcherCount

        // Phase A: 30 rounds of 4-thread concurrent high-frequency recomputes + re-entrant
        // disposal triggered from inside the watcher callback.
        for round in 0..<30 {
            let childScope = try h.kernel.appScope.fork("reentrant-stress-\(round)")
            let seenRevisions = LanEngineTestList<UInt64>()
            let disposedReturned = LanEngineTestFlag()
            let postDisposeCallbacks = LanEngineTestCounter()
            let deliveries = LanEngineTestCounter()
            let reentrantStarted = LanEngineTestSignal()

            h.engine.watch(scope: childScope, emitCurrent: true) { snap in
                if disposedReturned.value {
                    postDisposeCallbacks.increment()
                }
                seenRevisions.append(snap.revision)
                // Callback #1 is synchronous emitCurrent; callback #2 executes under real 4-thread
                // contention on entry.serialLock. Triggering disposeAsync() + re-entrant emit on
                // the delivering thread must neither deadlock nor deliver post-dispose snapshots.
                if deliveries.increment() == 2 {
                    childScope.disposeAsync()
                    reentrantStarted.signal()
                    _ = h.engine.recomputeUnifiedDevices()
                }
            }

            let disposeAwaitTask = Task.detached {
                await reentrantStarted.wait()
                await childScope.dispose()
                disposedReturned.set(true)
            }

            let threadCount = 4
            let readyCount = LanEngineTestCounter()
            let doneCount = LanEngineTestCounter()
            let allDone = LanEngineTestSignal()
            let startGate = DispatchSemaphore(value: 0)
            let engine = h.engine
            for _ in 0..<threadCount {
                DispatchQueue.global(qos: .userInitiated).async {
                    if readyCount.increment() == threadCount {
                        for _ in 0..<threadCount { startGate.signal() }
                    }
                    _ = startGate.wait(timeout: .now() + 5)
                    for _ in 0..<25 {
                        _ = engine.recomputeUnifiedDevices()
                    }
                    if doneCount.increment() == threadCount {
                        allDone.signal()
                    }
                }
            }

            await allDone.wait()

            // Unblock disposeAwaitTask if fewer than 2 callbacks occurred before emitters exited.
            reentrantStarted.signal()
            await disposeAwaitTask.value
            await childScope.dispose()
            disposedReturned.set(true)

            for _ in 0..<5 { _ = h.engine.recomputeUnifiedDevices() }

            let revs = seenRevisions.all
            #expect(!revs.isEmpty, "Round \(round): expected at least one delivery")
            if revs.count > 1 {
                for i in 1..<revs.count {
                    #expect(
                        revs[i] > revs[i - 1],
                        "Round \(round): revisions must be strictly increasing, got \(revs)"
                    )
                }
            }
            #expect(postDisposeCallbacks.value == 0, "Round \(round): callback ran after dispose() returned")
            #expect(h.engine.activeWatcherCount == baseWatchers, "Round \(round): watcher leaked")
        }

        // Phase B: Direct out-of-order & duplicate revision filtering on ScopedSnapshotHub.
        let hub = ScopedSnapshotHub<LanTopologySnapshot>(revisionOf: { $0.revision })
        let monoScope = try h.kernel.appScope.fork("mono-check")
        let received = LanEngineTestList<UInt64>()
        _ = hub.watch(scope: monoScope) { received.append($0.revision) }
        for rev in [UInt64(5), 3, 5, 8, 7, 10, 9, 10] {
            hub.emit(LanTopologySnapshot(revision: rev))
        }
        #expect(received.all == [5, 8, 10])
        await monoScope.dispose()
        hub.emit(LanTopologySnapshot(revision: 11))
        #expect(received.all == [5, 8, 10])
        #expect(hub.activeCount == 0)

        await h.kernel.dispose()
    }
}
