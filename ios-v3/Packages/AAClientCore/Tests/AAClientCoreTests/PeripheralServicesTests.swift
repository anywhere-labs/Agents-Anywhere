import Foundation
import Testing
@testable import AAClientCore

// MARK: - Deterministic Helpers

private final class ServicesTestSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var fired = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
            guard !fired else { return [] }
            fired = true
            let w = waiters
            waiters.removeAll()
            return w
        }
        for w in pending { w.resume() }
    }

    func wait() async {
        await withCheckedContinuation { cont in
            let immediate: Bool = lock.withLock {
                if fired { return true }
                waiters.append(cont)
                return false
            }
            if immediate { cont.resume() }
        }
    }
}

private final class LockedStringList: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String] = []
    func append(_ s: String) { lock.withLock { values.append(s) } }
    func snapshot() -> [String] { lock.withLock { values } }
}

/// Offline `URLProtocol` allowing `URLSessionHttpService` tests to verify real `URLSessionDataTask`
/// cancellation (`stopLoading()`) without touching the network or sleeping.
private final class OfflineCancelTestURLProtocol: URLProtocol {
    nonisolated(unsafe) static var onHangStart: (@Sendable () -> Void)?
    nonisolated(unsafe) static var onHangStop: (@Sendable () -> Void)?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        if url.path == "/ok" {
            let response = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["X-Trace-Id": "trace-ios-1", "Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"ok":true}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        Self.onHangStart?()
    }

    override func stopLoading() {
        if request.url?.path == "/hang" {
            Self.onHangStop?()
        }
    }
}

// MARK: - Test Suite

@Suite("Cordis-Lite v0.3 Peripheral Services (Http, SecretStore, Clock)")
struct PeripheralServicesTests {

    @Test("1. MockHttpService records requests, supports case-insensitive headers, redacts description, and rejects disposed scope")
    func mockHttpServiceBasicsAndDisposedScope() async throws {
        let mockHttp = MockHttpService()
        mockHttp.enqueue(
            HttpResponse(
                status: 200,
                headers: ["X-Request-Id": "req-42", "Content-Type": "application/json"],
                body: Data(#"{"ok":true}"#.utf8)
            )
        )

        let liveScope = Scope.root("http-live")
        let req = HttpRequest(
            method: "POST",
            url: "https://control.example/api/test",
            headers: ["Authorization": "Bearer super-secret-token"],
            body: Data(#"{"password":"secret-password"}"#.utf8)
        )

        // OWASP hygiene: description must never expose Authorization token or raw body.
        #expect(!req.description.contains("super-secret-token"))
        #expect(!req.description.contains("secret-password"))

        let resp = try await mockHttp.request(req, scope: liveScope)
        #expect(resp.status == 200)
        #expect(resp.isSuccessful)
        #expect(resp.header("x-request-id") == "req-42")
        #expect(resp.header("X-REQUEST-ID") == "req-42")
        #expect(resp.header("content-type") == "application/json")
        #expect(!resp.description.contains(#"{"ok":true}"#))
        #expect(mockHttp.recordedRequests.count == 1)
        #expect(liveScope.abortListenerCountForTest == 0)

        // Already-disposed scope fails fast without invoking or recording handler.
        await liveScope.dispose()
        mockHttp.enqueueJSON(status: 200, json: #"{"should":"not-run"}"#)
        await #expect(throws: CancellationError.self) {
            _ = try await mockHttp.request(req, scope: liveScope)
        }
        #expect(mockHttp.recordedRequests.count == 1)
    }

    @Test("2. URLSessionHttpService aborts in-flight URLSessionDataTask on scope.disposeAsync() with zero listener leaks")
    func urlSessionHttpServiceScopeCancellationZeroLeak() async throws {
        let hangStarted = ServicesTestSignal()
        let hangStopped = ServicesTestSignal()
        OfflineCancelTestURLProtocol.onHangStart = { hangStarted.signal() }
        OfflineCancelTestURLProtocol.onHangStop = { hangStopped.signal() }
        defer {
            OfflineCancelTestURLProtocol.onHangStart = nil
            OfflineCancelTestURLProtocol.onHangStop = nil
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [OfflineCancelTestURLProtocol.self]
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }

        let http = URLSessionHttpService(session: session)
        let scope = Scope.root("urlsession-scope")

        // Normal request succeeds and leaves zero abort listeners on scope.
        let okResp = try await http.request(HttpRequest(method: "GET", url: "https://control.example/ok"), scope: scope)
        #expect(okResp.status == 200)
        #expect(okResp.header("x-trace-id") == "trace-ios-1")
        #expect(scope.abortListenerCountForTest == 0)

        // In-flight hanging request aborts immediately when scope.disposeAsync() fires.
        let hangTask = Task {
            do {
                _ = try await http.request(HttpRequest(method: "GET", url: "https://control.example/hang"), scope: scope)
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }

        await hangStarted.wait()
        #expect(scope.abortListenerCountForTest == 1)

        scope.disposeAsync()
        await hangStopped.wait()
        #expect(await hangTask.value)
        #expect(scope.abortListenerCountForTest == 0)

        await scope.dispose()
    }

    @Test("3. InMemorySecretStoreService and LegacySecretStoreAdapter provide async get/set/remove consistency")
    func secretStoreServiceAndLegacyAdapter() async throws {
        let memoryService = InMemorySecretStoreService()
        #expect(try await memoryService.get("refresh_token") == nil)
        try await memoryService.set("refresh_token", value: "rt-secret-value")
        #expect(try await memoryService.get("refresh_token") == "rt-secret-value")
        #expect(memoryService.snapshotKeys() == ["refresh_token"])
        #expect(!memoryService.description.contains("rt-secret-value"))
        try await memoryService.remove("refresh_token")
        #expect(try await memoryService.get("refresh_token") == nil)

        // Adapter stays 100% consistent with underlying synchronous SecretStore.
        let legacyStore = MemorySecretStore()
        let adapter = LegacySecretStoreAdapter(store: legacyStore)
        try await adapter.set("k1", value: "v1")
        #expect(try legacyStore.string(for: "k1") == "v1")
        #expect(try await adapter.get("k1") == "v1")
        try legacyStore.set("v2", for: "k2")
        #expect(try await adapter.get("k2") == "v2")
        try await adapter.remove("k1")
        #expect(try legacyStore.string(for: "k1") == nil)
        #expect(try await adapter.get("k1") == nil)
    }

    @Test("4. FakeClockService.advanceBy wakes sleeps in deadline order and scope.disposeAsync() aborts sleep with zero leaks")
    func fakeClockAdvanceOrderAndScopeAbort() async throws {
        let clock = FakeClockService(initialNowMs: 1_700_000_000_000, initialMonotonicMs: 10_000)
        let wokeOrder = LockedStringList()
        let liveScope = Scope.root("clock-live")

        let s500 = Task {
            try await clock.sleep(ms: 500, scope: liveScope)
            wokeOrder.append("500")
        }
        let s100 = Task {
            try await clock.sleep(ms: 100, scope: liveScope)
            wokeOrder.append("100")
        }
        let s300 = Task {
            try await clock.sleep(ms: 300, scope: liveScope)
            wokeOrder.append("300")
        }

        while clock.pendingSleepCount < 3 {
            await Task.yield()
        }
        #expect(liveScope.abortListenerCountForTest == 3)

        clock.advanceBy(100)
        #expect(clock.nowMs() == 1_700_000_000_100)
        #expect(clock.monotonicMs() == 10_100)
        try await s100.value
        #expect(wokeOrder.snapshot() == ["100"])
        #expect(liveScope.abortListenerCountForTest == 2)

        clock.advanceBy(200)
        try await s300.value
        #expect(wokeOrder.snapshot() == ["100", "300"])

        clock.advanceBy(200)
        try await s500.value
        #expect(wokeOrder.snapshot() == ["100", "300", "500"])
        #expect(clock.pendingSleepCount == 0)
        #expect(liveScope.abortListenerCountForTest == 0)

        // Mid-sleep scope.disposeAsync() cancels immediately with zero leak.
        let cancelScope = Scope.root("clock-cancel")
        let cancelledSleep = Task {
            do {
                try await clock.sleep(ms: 60_000, scope: cancelScope)
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }
        while clock.pendingSleepCount < 1 {
            await Task.yield()
        }
        #expect(cancelScope.abortListenerCountForTest == 1)

        cancelScope.disposeAsync()
        #expect(await cancelledSleep.value)
        #expect(clock.pendingSleepCount == 0)
        #expect(cancelScope.abortListenerCountForTest == 0)

        // Already-disposed scope fails fast without parking.
        await #expect(throws: CancellationError.self) {
            try await clock.sleep(ms: 1_000, scope: cancelScope)
        }
        #expect(clock.pendingSleepCount == 0)

        await liveScope.dispose()
        await cancelScope.dispose()
    }

    @Test("5. mountPeripheralServices resolves lexically across appScope and supports child accountScope shadowing")
    func mountPeripheralServicesAndChildShadowing() async throws {
        let appScope = Scope.root("app")
        let appHttp = MockHttpService()
        let appSecret = InMemorySecretStoreService()
        let appClock = FakeClockService(initialNowMs: 1_000)

        try mountPeripheralServices(appScope, http: appHttp, secretStore: appSecret, clock: appClock)

        let accountScope = try appScope.fork("account:alice")
        #expect((try accountScope.require(PeripheralKeys.http)) as AnyObject === appHttp)
        #expect((try accountScope.require(PeripheralKeys.secretStore)) as AnyObject === appSecret)
        #expect((try accountScope.require(PeripheralKeys.clock)) as AnyObject === appClock)

        // Shadow clock on accountScope without disturbing appScope.
        let childClock = FakeClockService(initialNowMs: 9_999)
        let revokeShadow = try accountScope.provide(PeripheralKeys.clock, childClock)
        #expect((try accountScope.require(PeripheralKeys.clock)) as AnyObject === childClock)
        #expect((try appScope.require(PeripheralKeys.clock)) as AnyObject === appClock)

        await revokeShadow()
        #expect((try accountScope.require(PeripheralKeys.clock)) as AnyObject === appClock)

        await appScope.dispose()
    }
}
