import Foundation
import Testing
@testable import AAClientCore

private final class AuthPeripheralSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
            guard !done else { return [] }
            done = true
            let w = waiters
            waiters.removeAll()
            return w
        }
        for w in pending { w.resume() }
    }

    func wait() async {
        await withCheckedContinuation { cont in
            let immediate: Bool = lock.withLock {
                if done { return true }
                waiters.append(cont)
                return false
            }
            if immediate { cont.resume() }
        }
    }
}

private final class AuthRefreshCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    @discardableResult func increment() -> Int { lock.withLock { count += 1; return count } }
    var value: Int { lock.withLock { count } }
}

@Suite("AuthSession & ControlHTTPClient Peripheral Services Pilot")
struct AuthSessionPeripheralTests {

    private func tokenResponseJSON(
        accessToken: String,
        refreshToken: String,
        expiresIn: Int = 300,
        clientID: String = "ios-test-client"
    ) -> String {
        """
        {
          "access_token": "\(accessToken)",
          "refresh_token": "\(refreshToken)",
          "expires_in": \(expiresIn),
          "client_id": "\(clientID)",
          "user": {
            "id": "user-1",
            "email": "alice@example.com",
            "display_name": "Alice",
            "role": "admin"
          }
        }
        """
    }

    @Test("1. signInLocal persists refresh token and validAccessToken hits in-memory cache without calling refresh")
    func signInLocalPersistsAndCachesAccessToken() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        mockHttp.enqueueJSON(status: 200, json: tokenResponseJSON(accessToken: "acc-1", refreshToken: "rt-1"))

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let session = try AuthSession.fromScope(appScope, identity: identity, fallbackStore: memSecrets)

        let user = try await session.signInLocal(
            serverURL: "https://control.example",
            email: "alice@example.com",
            password: "pw"
        )
        #expect(user.id == "user-1")
        #expect(await session.isSignedIn)

        // Refresh token persisted via async SecretStoreService.
        let persisted = try await secretStore.get("active_account_session_v1")
        #expect(persisted?.contains("rt-1") == true)

        // Repeated validAccessToken calls within TTL hit memory cache (0 /auth/refresh calls).
        #expect(try await session.validAccessToken() == "acc-1")
        #expect(try await session.validAccessToken() == "acc-1")
        #expect(mockHttp.recordedRequests.count == 1)
        #expect(mockHttp.recordedRequests[0].url.hasSuffix("/auth/login"))

        await appScope.dispose()
    }

    @Test("2. Advancing FakeClock past expiry coalesces 5 concurrent refreshes into one single-flight request")
    func fakeClockExpiryTriggersSingleFlightRefresh() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let refreshEntered = AuthPeripheralSignal()
        let releaseRefresh = AuthPeripheralSignal()
        let refreshCount = AuthRefreshCounter()
        let loginPayload = tokenResponseJSON(accessToken: "acc-1", refreshToken: "rt-1", expiresIn: 300)
        let refreshPayload = tokenResponseJSON(accessToken: "acc-2", refreshToken: "rt-2", expiresIn: 300)

        mockHttp.setHandler { req in
            if req.url.hasSuffix("/auth/login") {
                return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(loginPayload.utf8))
            }
            if req.url.hasSuffix("/auth/refresh") {
                refreshCount.increment()
                refreshEntered.signal()
                await releaseRefresh.wait()
                return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(refreshPayload.utf8))
            }
            return HttpResponse(status: 404)
        }

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let session = try AuthSession.fromScope(appScope, identity: identity, fallbackStore: memSecrets)

        _ = try await session.signInLocal(
            serverURL: "https://control.example",
            email: "alice@example.com",
            password: "pw"
        )

        // Advance FakeClock 260s (past 300s - 45s fresh margin) -> access token expired in 0ms!
        fakeClock.advanceBy(260_000)

        let tokens: [String] = try await withThrowingTaskGroup(of: String.self) { group in
            for _ in 0..<5 {
                group.addTask {
                    try await session.validAccessToken()
                }
            }
            await refreshEntered.wait()
            releaseRefresh.signal()
            var out: [String] = []
            for try await tok in group {
                out.append(tok)
            }
            return out
        }

        #expect(tokens == Array(repeating: "acc-2", count: 5))
        #expect(refreshCount.value == 1)
        let persisted = try await secretStore.get("active_account_session_v1")
        #expect(persisted?.contains("rt-2") == true)

        await appScope.dispose()
    }

    @Test("3. Transient HTTP 503 and network errors on refresh preserve signed-in session and refresh token")
    func transient503AndNetworkErrorsNeverSignOut() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        mockHttp.enqueueJSON(status: 200, json: tokenResponseJSON(accessToken: "acc-1", refreshToken: "rt-keep", expiresIn: 300))
        mockHttp.enqueueJSON(status: 503, json: #"{"code":"service_unavailable","detail":"backend restarting"}"#)
        mockHttp.enqueueError(URLError(.notConnectedToInternet))

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let session = try AuthSession.fromScope(appScope, identity: identity, fallbackStore: memSecrets)

        _ = try await session.signInLocal(
            serverURL: "https://control.example",
            email: "alice@example.com",
            password: "pw"
        )
        fakeClock.advanceBy(300_000)

        // Transient 503 must preserve signed-in state & refresh token.
        do {
            _ = try await session.validAccessToken()
            Issue.record("Expected HTTP 503 serverError")
        } catch ControlHTTPError.serverError(let status, _, _) {
            #expect(status == 503)
        }
        #expect(await session.isSignedIn)
        #expect((try await secretStore.get("active_account_session_v1"))?.contains("rt-keep") == true)

        // Transient network error must preserve signed-in state & refresh token.
        do {
            _ = try await session.validAccessToken()
            Issue.record("Expected network error")
        } catch ControlHTTPError.network {
            // Expected
        }
        #expect(await session.isSignedIn)
        #expect((try await secretStore.get("active_account_session_v1"))?.contains("rt-keep") == true)

        await appScope.dispose()
    }

    @Test("4. Definitive HTTP 401 on refresh clears credentials and transitions to signed out")
    func definitive401ClearsCredentialsAndSignsOut() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        mockHttp.enqueueJSON(status: 200, json: tokenResponseJSON(accessToken: "acc-1", refreshToken: "rt-revoked", expiresIn: 300))
        mockHttp.enqueueJSON(status: 401, json: #"{"code":"invalid_refresh_token","detail":"session revoked"}"#)

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let session = try AuthSession.fromScope(appScope, identity: identity, fallbackStore: memSecrets)

        _ = try await session.signInLocal(
            serverURL: "https://control.example",
            email: "alice@example.com",
            password: "pw"
        )
        fakeClock.advanceBy(300_000)

        do {
            _ = try await session.validAccessToken()
            Issue.record("Expected ControlHTTPError.unauthorized")
        } catch let err as ControlHTTPError {
            #expect(err.isAuthFailure)
        }
        #expect(await session.isSignedIn == false)
        #expect(try await secretStore.get("active_account_session_v1") == nil)

        await appScope.dispose()
    }

    @Test("5. ControlHTTPClient validates relative paths and propagates Scope cancellation as CancellationError")
    func controlHTTPClientValidationAndCancellationPropagation() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService()
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let client = try ControlHTTPClient.fromScope(appScope, serverURLString: "https://control.example")

        // Relative path origin isolation: reject absolute URL, protocol-relative //, .. traversal, control chars.
        for badPath in [
            "https://evil.example/steal",
            "//evil.example/steal",
            "/drive/../admin",
            "/drive/ok\r\nX-Injected: 1",
        ] {
            do {
                _ = try await client.proxyRequest(method: "GET", relativePath: badPath, accessToken: "tok")
                Issue.record("Expected invalidRelativePath for \(badPath)")
            } catch ControlHTTPError.invalidRelativePath {
                // Expected
            }
        }
        #expect(mockHttp.recordedRequests.isEmpty)

        // Scope cancellation propagates CancellationError directly (never disguised as ControlHTTPError.network).
        let pageScope = try appScope.fork("page")
        let started = AuthPeripheralSignal()
        mockHttp.enqueueHandler { _ in
            started.signal()
            try await Task.sleep(for: .seconds(60))
            return HttpResponse(status: 200)
        }

        let inFlight = Task {
            do {
                _ = try await client.authConfig(scope: pageScope)
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }

        await started.wait()
        #expect(pageScope.abortListenerCountForTest == 1)

        pageScope.disposeAsync()
        #expect(await inFlight.value)
        #expect(pageScope.abortListenerCountForTest == 0)

        await appScope.dispose()
    }

    @Test("6. Mobile QR login request, status poll, and exchange route through AuthSession with neutral deviceName")
    func mobileQRLoginRoutesThroughAuthSession() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        mockHttp.enqueueJSON(
            status: 200,
            json: """
            {
              "status": "pending",
              "request_secret": "sec-qr-42",
              "expires_at": "2026-12-27T02:00:00Z",
              "server_time": "2026-12-27T01:55:00Z"
            }
            """
        )
        mockHttp.enqueueJSON(
            status: 200,
            json: """
            {
              "status": "approved",
              "user_id": "user-1",
              "device_name": "iPhone 17 Pro",
              "client_platform": "ios",
              "expires_at": "2026-12-27T02:00:00Z",
              "requested_at": "2026-12-27T01:55:00Z",
              "approved_at": "2026-12-27T01:55:10Z",
              "server_time": "2026-12-27T01:55:11Z"
            }
            """
        )
        mockHttp.enqueueJSON(
            status: 200,
            json: tokenResponseJSON(accessToken: "acc-qr-1", refreshToken: "rt-qr-1")
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let session = try AuthSession.fromScope(appScope, identity: identity, fallbackStore: memSecrets)
        let payload = MobileLoginPayload(
            serverURL: "https://control.example/",
            webOrigin: "https://web.example",
            userID: "user-1",
            userLabel: "Alice",
            loginToken: "qr-tok-99"
        )

        let secret = try await session.requestMobileQRLogin(payload: payload, deviceName: "iPhone 17 Pro")
        #expect(secret == "sec-qr-42")

        let status = try await session.pollMobileQRLoginStatus(payload: payload, requestSecret: secret)
        #expect(status.status == "approved")
        #expect(status.userID == "user-1")

        let exchanged = try await session.exchangeMobileQRLogin(payload: payload, requestSecret: secret)
        #expect(exchanged.serverURL == "https://control.example")
        #expect(exchanged.tokens.accessToken == "acc-qr-1")
        #expect(exchanged.tokens.refreshToken == "rt-qr-1")

        let recorded = mockHttp.recordedRequests
        #expect(recorded.count == 3)
        #expect(recorded[0].url == "https://control.example/auth/mobile-login/request")
        let reqBody = String(data: recorded[0].body ?? Data(), encoding: .utf8) ?? ""
        #expect(reqBody.contains("iPhone 17 Pro"))
        #expect(reqBody.contains("qr-tok-99"))
        #expect(reqBody.contains(try await session.clientID()))
        #expect(recorded[1].url == "https://control.example/auth/mobile-login/status")
        #expect(recorded[2].url == "https://control.example/auth/mobile-login/exchange")

        await appScope.dispose()
    }
}
