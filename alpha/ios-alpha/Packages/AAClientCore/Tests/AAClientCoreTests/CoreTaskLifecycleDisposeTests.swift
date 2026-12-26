import Foundation
import MeshCall
import Testing
@testable import AAClientCore

/// Deterministic `ownerScope.dispose()` leak & cancellation regression tests for all `AAClientCore`
/// background/long-lived task owners (1:1 mirror of Android `CoreTaskLifecycleDisposeTest.kt`).
@Suite("Core Task Lifecycle & ownerScope.dispose() Leak Regression")
struct CoreTaskLifecycleDisposeTests {

    private actor AsyncGate {
        private var entered = false
        private var enteredWaiters: [CheckedContinuation<Void, Never>] = []
        private var released = false
        private var releaseWaiters: [CheckedContinuation<Void, Error>] = []
        private var cancelledFlag = false
        private var cancelledWaiters: [CheckedContinuation<Void, Never>] = []

        func markEntered() {
            entered = true
            let w = enteredWaiters
            enteredWaiters.removeAll()
            w.forEach { $0.resume() }
        }

        func waitUntilEntered() async {
            if entered { return }
            await withCheckedContinuation { enteredWaiters.append($0) }
        }

        func waitForRelease() async throws {
            try Task.checkCancellation()
            if released { return }
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                    if released {
                        cont.resume()
                    } else if Task.isCancelled {
                        markCancelled()
                        cont.resume(throwing: CancellationError())
                    } else {
                        releaseWaiters.append(cont)
                    }
                }
            } onCancel: {
                Task { await self.cancelAll() }
            }
        }

        func release() {
            released = true
            let w = releaseWaiters
            releaseWaiters.removeAll()
            w.forEach { $0.resume() }
        }

        func cancelAll() {
            markCancelled()
            let w = releaseWaiters
            releaseWaiters.removeAll()
            w.forEach { $0.resume(throwing: CancellationError()) }
        }

        private func markCancelled() {
            cancelledFlag = true
            let w = cancelledWaiters
            cancelledWaiters.removeAll()
            w.forEach { $0.resume() }
        }

        func waitUntilCancelled() async {
            if cancelledFlag { return }
            await withCheckedContinuation { cancelledWaiters.append($0) }
        }
    }

    private final class AtomicCounter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        var value: Int { lock.withLock { count } }
        @discardableResult func increment() -> Int {
            lock.withLock {
                count += 1
                return count
            }
        }
    }

    private struct UnusedTunnelIssuer: TunnelIssuer {
        func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
            throw MeshCallError(.unavailable, "unused")
        }
    }

    private struct DummyMeshCallRPC: MeshCallRPC {
        func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
            _ service: String,
            _ method: String,
            _ request: Request,
            as: Response.Type,
            options: CallOptions
        ) async throws -> Response {
            throw MeshCallError(.methodNotFound, "DummyMeshCallRPC.unary unused")
        }

        func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
            _ service: String,
            _ method: String,
            _ request: Request,
            of: Item.Type,
            options: CallOptions
        ) async throws -> ServerStream<Item> {
            throw MeshCallError(.methodNotFound, "DummyMeshCallRPC.serverStream unused")
        }

        func clientStream<Request: Encodable & Sendable, Items: AsyncSequence & Sendable, Response: Decodable & Sendable>(
            _ service: String,
            _ method: String,
            _ request: Request,
            items: Items,
            as: Response.Type,
            options: CallOptions
        ) async throws -> Response where Items.Element: Encodable & Sendable {
            throw MeshCallError(.methodNotFound, "DummyMeshCallRPC.clientStream unused")
        }

        func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
            _ service: String,
            _ method: String,
            _ request: Request,
            input: Input.Type,
            output: Output.Type,
            options: DuplexCallOptions
        ) async throws -> DuplexCall<Input, Output> {
            throw MeshCallError(.methodNotFound, "DummyMeshCallRPC.duplex unused")
        }

        func withCallOptions(_ options: CallOptions) -> any MeshCallRPC { self }
    }

    private final class RecordingTelemetryTransport: TelemetryHTTPTransport, @unchecked Sendable {
        private let lock = NSLock()
        private var _count = 0
        var count: Int { lock.withLock { _count } }

        func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
            lock.withLock { _count += 1 }
            let resp = HTTPURLResponse(
                url: request.url ?? URL(string: "https://control.example.test/telemetry/batch")!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: nil
            )!
            return (Data("{\"ok\":true}".utf8), resp)
        }
    }

    private final class InMemoryPrefs: AppUpdatePreferencesStore, @unchecked Sendable {
        func loadAllowPrerelease() -> Bool? { nil }
        func saveAllowPrerelease(_ allow: Bool) {}
        func loadIgnoredVersions() -> Set<String> { [] }
        func saveIgnoredVersions(_ versions: Set<String>) {}
        func loadLastCheckedAt() -> Date? { nil }
        func saveLastCheckedAt(_ date: Date) {}
    }

    private actor GatedPushToStartRegistrar: LiveActivityPushToStartRegistrar {
        let putGate: AsyncGate
        init(putGate: AsyncGate) { self.putGate = putGate }

        func clientID() async throws -> String { "ios-client-dispose" }

        func putPushToStartToken(_ payload: PutLiveActivityStartTokenRequest) async throws -> Bool {
            await putGate.markEntered()
            try await putGate.waitForRelease()
            return true
        }

        func deletePushToStartToken(clientID: String) async throws {}

        func deleteLiveActivityToken(activityID: String, dismissed: Bool, deviceID: String?, sessionID: String?) async throws {}
    }

    @Test("1. TelemetryReporter stops periodic FakeClock flush loop immediately on ownerScope.dispose()")
    func telemetryReporterStopsOnOwnerScopeDispose() async throws {
        let ownerScope = Scope.root("telemetry-dispose")
        let fakeClock = FakeClockService(initialNowMs: 1_775_000_000_000)
        let transport = RecordingTelemetryTransport()
        let config = LocalConfigService(storage: InMemoryKvStorage(), appScope: ownerScope)
        config.hydrateSync()

        let reporter = TelemetryReporter(
            ownerScope: ownerScope,
            preferences: LocalConfigTelemetryPreferencesStore(config: config),
            getServerURL: { "https://control.example.test/api/control" },
            transport: transport,
            clock: fakeClock,
            nowProvider: { fakeClock.nowDate() },
            flushIntervalSeconds: 60
        )

        await reporter.recordFeatureUsed(.terminal)
        await reporter.start()

        // Wait deterministically until the periodic task registers its FakeClock sleep.
        for _ in 0..<200 where fakeClock.pendingSleepCount == 0 {
            await Task.yield()
        }
        #expect(fakeClock.pendingSleepCount == 1)

        // Advance one interval -> exactly 1 flush request sent.
        fakeClock.advanceBy(60_000)
        for _ in 0..<200 where transport.count == 0 {
            await Task.yield()
        }
        #expect(transport.count == 1)

        // Wait for next sleep registration, then dispose ownerScope.
        for _ in 0..<200 where fakeClock.pendingSleepCount == 0 {
            await Task.yield()
        }
        #expect(fakeClock.pendingSleepCount == 1)

        await ownerScope.dispose()
        #expect(fakeClock.pendingSleepCount == 0, "Disposing ownerScope must cancel FakeClock sleep")
        #expect(ownerScope.abortListenerCountForTest == 0)

        await reporter.recordFeatureUsed(.files)
        fakeClock.advanceBy(600_000)
        await reporter.flushNow()
        #expect(transport.count == 1, "Zero network calls permitted after ownerScope.dispose()")
    }

    @Test("2. AppUpdateChecker cancels in-flight fetch on ownerScope.dispose() without mutating state to .error")
    func appUpdateCheckerCancelsOnOwnerScopeDispose() async {
        let ownerScope = Scope.root("update-dispose")
        let gate = AsyncGate()
        let fetchCount = AtomicCounter()

        let checker = AppUpdateChecker(
            ownerScope: ownerScope,
            currentVersion: "3.0.0-alpha.1",
            preferences: InMemoryPrefs(),
            clock: FakeClockService(),
            fetchAtom: { _ in
                fetchCount.increment()
                await gate.markEntered()
                try await gate.waitForRelease()
                return Data()
            }
        )

        let checkTask = Task { await checker.check(manual: true) }
        await gate.waitUntilEntered()
        #expect(fetchCount.value == 1)

        await ownerScope.dispose()
        await gate.waitUntilCancelled()

        let stateAfterDispose = await checkTask.value
        #expect(stateAfterDispose.status == .idle, "Disposing ownerScope must not turn check into .error")
        #expect(stateAfterDispose.errorMessage == nil)

        // Subsequent check on disposed checker performs 0 network fetches.
        let postDispose = await checker.check(manual: true)
        #expect(postDispose.status == .idle)
        #expect(fetchCount.value == 1)
    }

    @Test("3. SubscriptionUsageStore cancels in-flight load on ownerScope.dispose() with 0 late state mutations")
    @MainActor
    func subscriptionUsageStoreCancelsOnOwnerScopeDispose() async {
        let ownerScope = Scope.root("usage-dispose")
        let gate = AsyncGate()
        let store = SubscriptionUsageStore(ownerScope: ownerScope, clock: FakeClockService())

        let loadTask = store.load(deviceID: "dev-1", agentID: "claude", force: true) { _, agID, _ in
            await gate.markEntered()
            try await gate.waitForRelease()
            return SubscriptionUsageResponse(agentID: agID, supported: true, cached: false, usage: nil)
        }

        await gate.waitUntilEntered()
        let revisionBeforeDispose = store.revision

        await ownerScope.dispose()
        await gate.waitUntilCancelled()
        await loadTask.value

        let entry = store.entry(deviceID: "dev-1", agentID: "claude")
        #expect(entry.error == nil, "Disposed load must not write late error")
        #expect(store.revision == revisionBeforeDispose, "Disposed load must not bump revision")
    }

    @Test("4. ControlPlaneClient cancels in-flight handshake on ownerScope.dispose() and fails fast afterwards")
    func controlPlaneClientCancelsOnOwnerScopeDispose() async throws {
        let ownerScope = Scope.root("control-dispose")
        let clock = FakeClockService()
        let secrets = MemorySecretStore()
        let mockHttp = MockHttpService()
        mockHttp.enqueueJSON(
            status: 200,
            json: """
            {
              "access_token": "acc-1",
              "refresh_token": "rt-1",
              "expires_in": 300,
              "client_id": "ios-test-client",
              "user": { "id": "u1", "email": "a@example.com", "display_name": "Alice", "role": "user" }
            }
            """
        )
        let auth = AuthSession(
            ownerScope: ownerScope,
            store: secrets,
            identity: ClientIdentityStore(store: secrets),
            httpService: mockHttp,
            clock: clock
        )
        _ = try await auth.signInLocal(serverURL: "https://control.example", email: "a@example.com", password: "pw")
        let gate = AsyncGate()
        let tokenCalls = AtomicCounter()

        let control = ControlPlaneClient(
            ownerScope: ownerScope,
            auth: auth,
            clock: clock
        ) { _ in
            tokenCalls.increment()
            await gate.markEntered()
            try await gate.waitForRelease()
            return "unused-token"
        }

        let openTask = Task {
            try await control.openTunnel(deviceID: "dev-1", e2eKey: nil)
        }
        await gate.waitUntilEntered()
        #expect(tokenCalls.value == 1)

        await ownerScope.dispose()
        await gate.waitUntilCancelled()

        do {
            _ = try await openTask.value
            Issue.record("Expected CancellationError when ownerScope disposes")
        } catch is CancellationError {
            // Expected
        } catch {
            Issue.record("Expected CancellationError, got \(error)")
        }

        do {
            _ = try await control.openTunnel(deviceID: "dev-1", e2eKey: nil)
            Issue.record("Expected fast-fail CancellationError after dispose")
        } catch is CancellationError {
            // Expected
        } catch {
            Issue.record("Expected CancellationError, got \(error)")
        }
        #expect(tokenCalls.value == 1)
    }

    @Test("5. DeviceTunnelPool isolates single-caller cancellation yet aborts immediately on ownerScope.dispose()")
    func deviceTunnelPoolSingleFlightIsolationAndOwnerDispose() async throws {
        let clock = FakeClockService(initialNowMs: 1_750_000_000_000)
        let secrets = MemorySecretStore()

        // Part A: Cancelling Caller 1 must NOT abort shared handshake for Caller 2.
        let scopeA = Scope.root("pool-single-flight")
        let gateA = AsyncGate()
        let openCountA = AtomicCounter()
        let poolA = DeviceTunnelPool(
            ownerScope: scopeA,
            issuer: UnusedTunnelIssuer(),
            trust: TrustStore(store: secrets),
            identity: ClientIdentityStore(store: secrets),
            lanTransport: HttpServiceLanHTTPTransport(httpService: MockHttpService(), clock: clock),
            clock: clock,
            tunnelOpener: { deviceID in
                let idx = openCountA.increment()
                await gateA.markEntered()
                try await gateA.waitForRelease()
                return DeviceTunnelPool.PooledTunnel(
                    rpc: DummyMeshCallRPC(),
                    info: DeviceTunnelInfo(deviceID: deviceID, encrypted: false, tunnelID: "tun-\(idx)"),
                    expiresAt: clock.nowDate().addingTimeInterval(3600)
                )
            }
        )

        let caller1 = Task { try await poolA.tunnel(for: "dev-1") }
        let caller2 = Task { try await poolA.tunnel(for: "dev-1") }
        await gateA.waitUntilEntered()

        caller1.cancel()
        await gateA.release()

        let tun2 = try await caller2.value
        #expect(tun2.info.tunnelID == "tun-1")
        #expect(openCountA.value == 1)
        await scopeA.dispose()

        // Part B: ownerScope.dispose() cancels in-flight handshake immediately and emits 0 late callbacks.
        let scopeB = Scope.root("pool-dispose")
        let gateB = AsyncGate()
        let openCountB = AtomicCounter()
        let callbackCount = AtomicCounter()

        let poolB = DeviceTunnelPool(
            ownerScope: scopeB,
            issuer: UnusedTunnelIssuer(),
            trust: TrustStore(store: secrets),
            identity: ClientIdentityStore(store: secrets),
            lanTransport: HttpServiceLanHTTPTransport(httpService: MockHttpService(), clock: clock),
            clock: clock,
            tunnelOpener: { _ in
                openCountB.increment()
                await gateB.markEntered()
                try await gateB.waitForRelease()
                throw MeshCallError(.unavailable, "unreachable")
            }
        )
        await poolB.setConnectionResultHandler { _, _, _, _ in
            callbackCount.increment()
        }

        let waiter = Task { try await poolB.tunnel(for: "dev-2") }
        await gateB.waitUntilEntered()

        await scopeB.dispose()
        await gateB.waitUntilCancelled()

        do {
            _ = try await waiter.value
            Issue.record("Expected CancellationError on ownerScope.dispose()")
        } catch is CancellationError {
            // Expected
        }
        #expect(callbackCount.value == 0, "Disposed pool must emit 0 late connectionResultHandler callbacks")

        do {
            _ = try await poolB.tunnel(for: "dev-2")
            Issue.record("Expected CancellationError after dispose")
        } catch is CancellationError {
            // Expected
        }
        #expect(openCountB.value == 1)
    }

    @Test("6. LiveActivityPushToStartCoordinator resumes waiters cleanly and stops reconciliation on ownerScope.dispose()")
    func liveActivityPushToStartCoordinatorDisposesCleanly() async {
        let ownerScope = Scope.root("push-to-start-dispose")
        let gate = AsyncGate()
        let registrar = GatedPushToStartRegistrar(putGate: gate)
        let coordinator = LiveActivityPushToStartCoordinator(ownerScope: ownerScope, registrar: registrar)
        _ = await coordinator.updateToken("AABBCC11")

        let input = LiveActivityPushToStartSyncInput(
            isSignedIn: true,
            liveActivitiesEnabled: true,
            pushToStartEnabled: true,
            serverSupportsPushToStart: true,
            apnsEnvironment: "sandbox",
            alertPreferences: LiveActivityAlertPreferences(),
            accountID: "acct-1"
        )

        let syncTask = Task { await coordinator.sync(input: input) }
        await gate.waitUntilEntered()

        await ownerScope.dispose()
        await gate.waitUntilCancelled()

        // Waiter must resume cleanly without hanging.
        let finalState = await syncTask.value
        #expect(finalState.registeredPayload == nil)
    }

    @Test("7. ThrottledDriveUploadProgressReporter halts on ownerScope.dispose() with 0 leaked abort listeners")
    func throttledProgressReporterStopsOnOwnerScopeDispose() async {
        let ownerScope = Scope.root("progress-dispose")
        let clock = FakeClockService(initialNowMs: 10_000, initialMonotonicMs: 10_000)
        let gate = AsyncGate()
        let sendCalls = AtomicCounter()

        let reporter = ThrottledDriveUploadProgressReporter(
            ownerScope: ownerScope,
            totalBytes: 10_000,
            clock: clock,
            intervalMs: 1_000
        ) { _ in
            sendCalls.increment()
            await gate.markEntered()
            try await gate.waitForRelease()
        }

        clock.advanceBy(1_000)
        #expect(reporter.report(sentBytes: 2_000))
        await gate.waitUntilEntered()
        #expect(sendCalls.value == 1)

        await ownerScope.dispose()
        await gate.waitUntilCancelled()
        #expect(ownerScope.abortListenerCountForTest == 0)

        clock.advanceBy(10_000)
        #expect(!reporter.report(sentBytes: 9_000))
        #expect(!reporter.flush())
        #expect(sendCalls.value == 1)
    }
}
