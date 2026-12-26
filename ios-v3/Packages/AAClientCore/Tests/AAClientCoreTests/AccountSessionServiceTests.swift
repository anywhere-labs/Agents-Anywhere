import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private final class AccountTestFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false
    func set(_ value: Bool) { lock.withLock { flag = value } }
    var value: Bool { lock.withLock { flag } }
}

private final class AccountTestString: @unchecked Sendable {
    private let lock = NSLock()
    private var raw: String
    init(_ initial: String) { self.raw = initial }
    var value: String {
        get { lock.withLock { raw } }
        set { lock.withLock { raw = newValue } }
    }
}

private final class AccountTestTransitions: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [AccountScopeTransition] = []
    func append(_ item: AccountScopeTransition) { lock.withLock { items.append(item) } }
    var last: AccountScopeTransition? { lock.withLock { items.last } }
    var all: [AccountScopeTransition] { lock.withLock { items } }
}

private final class AccountTestSignal: @unchecked Sendable {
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

private final class AccountTestNoopRPC: MeshCallRPC, @unchecked Sendable {
    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC { self }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        try JSONValue.object([:]).decode(as: responseType)
    }

    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        throw MeshCallError(.methodNotFound, "unused")
    }

    func clientStream<
        Request: Encodable & Sendable,
        Items: AsyncSequence & Sendable,
        Response: Decodable & Sendable
    >(
        _ service: String,
        _ method: String,
        _ request: Request,
        items: Items,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        throw MeshCallError(.methodNotFound, "unused")
    }

    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        throw MeshCallError(.methodNotFound, "unused")
    }
}

/// Behavioral regression suite for the unified 4-state `AccountSessionService`
/// (`signed_out` | `cloud_pending` | `signed_in` | `lan`), 1:1 mirror of Android `AccountSessionServiceTest.kt`.
@Suite("AccountSessionService 4-State SSOT")
struct AccountSessionServiceTests {

    private func tokenJSON(
        userID: String,
        email: String,
        accessToken: String,
        refreshToken: String,
        expiresIn: Int = 300
    ) -> String {
        """
        {
          "access_token": "\(accessToken)",
          "refresh_token": "\(refreshToken)",
          "expires_in": \(expiresIn),
          "client_id": "ios-test-client",
          "user": {
            "id": "\(userID)",
            "email": "\(email)",
            "display_name": "\(userID)",
            "role": "admin"
          }
        }
        """
    }

    @Test("1. Cold-start restore handles persisted cloud, persisted LAN, and cloud precedence over LAN")
    func coldStartRestoreCloudAndLan() async throws {
        // Case A: Persisted cloud credentials restore directly into signed_in (even if LAN flag was true).
        let persistedSecrets = MemorySecretStore()
        let persisted = PersistedAccountSession(
            serverURL: "https://control.example",
            user: UserView(id: "u-alice", email: "alice@example.com", displayName: "Alice", role: "admin"),
            refreshToken: "rt-persisted"
        )
        try persistedSecrets.setValue(persisted, for: "active_account_session_v1")

        let appScope1 = Scope.root("app-1")
        try mountPeripheralServices(appScope1, http: MockHttpService(), secretStore: InMemorySecretStoreService(), clock: FakeClockService())
        let svc1 = try AccountSessionService.fromScope(
            appScope1,
            identity: ClientIdentityStore(store: persistedSecrets),
            fallbackStore: persistedSecrets
        )
        let restored1 = await svc1.restorePersistedSession(lanWorkbenchPersisted: true)
        #expect(restored1.status == .signedIn)
        #expect(svc1.isSignedIn)
        #expect(!svc1.isLanMode)
        #expect(svc1.hasActiveWorkspace)
        #expect(svc1.accountScopeKey == "https://control.example::u-alice")
        #expect(svc1.currentAccountScope?.name == "account:https://control.example::u-alice")
        await appScope1.dispose()

        // Case B: Signed-out with persisted LAN flag restores into `lan`.
        let emptySecrets = MemorySecretStore()
        let appScope2 = Scope.root("app-2")
        try mountPeripheralServices(appScope2, http: MockHttpService(), secretStore: InMemorySecretStoreService(), clock: FakeClockService())
        let svc2 = try AccountSessionService.fromScope(
            appScope2,
            identity: ClientIdentityStore(store: emptySecrets),
            fallbackStore: emptySecrets
        )
        #expect(svc2.status == .signedOut)
        let restored2 = await svc2.restorePersistedSession(lanWorkbenchPersisted: true)
        #expect(restored2.status == .lan)
        #expect(svc2.isLanMode)
        #expect(svc2.hasActiveWorkspace)
        #expect(!svc2.isSignedIn)
        #expect(svc2.accountScopeKey == "lan")
        #expect(svc2.currentAccountScope?.name == "account:lan")
        await appScope2.dispose()
    }

    @Test("2. Cloud login with activateImmediately=false enters cloud_pending then activates to signed_in")
    func cloudPendingThenEnterWorkspace() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        mockHttp.enqueueJSON(
            status: 200,
            json: tokenJSON(userID: "u-alice", email: "alice@example.com", accessToken: "acc-pending", refreshToken: "rt-pending")
        )
        let memSecrets = MemorySecretStore()
        let svc = try AccountSessionService.fromScope(
            appScope,
            identity: ClientIdentityStore(store: memSecrets),
            fallbackStore: memSecrets
        )

        _ = try await svc.signInLocal(
            serverURL: "https://control.example/",
            email: "alice@example.com",
            password: "pw",
            activateImmediately: false
        )
        let pendingScope = try #require(svc.currentAccountScope)
        #expect(svc.status == .cloudPending)
        #expect(svc.isCloudPending)
        #expect(!svc.isSignedIn)
        #expect(!svc.hasActiveWorkspace)
        #expect(svc.accountScopeKey == "https://control.example::u-alice")
        #expect(pendingScope.name == "account:cloud-pending:https://control.example::u-alice")

        // Token access works while in cloud_pending; entering LAN is blocked.
        #expect(try await svc.validAccessToken() == "acc-pending")
        let lanBlocked = svc.enterLanMode()
        #expect(lanBlocked.action == .noop)
        #expect(svc.status == .cloudPending)

        // Explicit workspace entry transitions cloud_pending -> signed_in and disposes pending scope.
        let entered = await svc.enterSignedInWorkspace()
        #expect(entered.action == .rotateAccountScope)
        #expect(svc.status == .signedIn)
        #expect(svc.isSignedIn)
        #expect(svc.hasActiveWorkspace)
        #expect(pendingScope.isDisposed)
        #expect(pendingScope.abortListenerCountForTest == 0)
        #expect(svc.currentAccountScope?.name == "account:https://control.example::u-alice")
        #expect(try await svc.validAccessToken() == "acc-pending")

        // Idempotent second call is a noop.
        #expect(await svc.enterSignedInWorkspace().action == .noop)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("3. Rapid sign-in/sign-out and sequential account switching cascade-dispose all child scopes and effects")
    func rapidSignInOutAndSequentialAccountSwitch() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let aliceJSON = tokenJSON(userID: "u-alice", email: "alice@example.com", accessToken: "acc-a", refreshToken: "rt-a")
        let bobJSON = tokenJSON(userID: "u-bob", email: "bob@example.com", accessToken: "acc-b", refreshToken: "rt-b")
        mockHttp.setHandler { req in
            if req.url.hasSuffix("/auth/login") {
                let bodyText = req.body.flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let payload = bodyText.contains("bob@") ? bobJSON : aliceJSON
                return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(payload.utf8))
            }
            if req.url.hasSuffix("/auth/logout") {
                return HttpResponse(status: 200, body: Data("{}".utf8))
            }
            return HttpResponse(status: 404)
        }

        let memSecrets = MemorySecretStore()
        let svc = try AccountSessionService.fromScope(
            appScope,
            identity: ClientIdentityStore(store: memSecrets),
            fallbackStore: memSecrets
        )
        let topology = DeviceTopologyService(appScope: appScope, accountSession: svc) { _ in AccountTestNoopRPC() }
        let workspaceSync = WorkspaceSyncService(appScope: appScope, accountSession: svc, deviceTopology: topology, clock: fakeClock)
        let conversationSync = ConversationSyncService(appScope: appScope, accountSession: svc, clock: fakeClock)

        // Rapid sign-in -> sign-out cycle.
        _ = try await svc.signInLocal(serverURL: "https://control.example", email: "alice@example.com", password: "pw")
        let aliceScope1 = try #require(svc.currentAccountScope)
        let effect1Ran = AccountTestFlag()
        aliceScope1.effect { effect1Ran.set(true) }
        topology.setCloudDevices([CloudDeviceInput(deviceID: "dev-a", online: true)])
        let devAScope = try #require(topology.deviceScope(for: "dev-a"))
        let conv1 = try #require(conversationSync.openConversation(deviceID: "dev-a", sessionID: "sess-1"))

        await svc.signOut()
        #expect(aliceScope1.isDisposed)
        #expect(devAScope.isDisposed)
        #expect(conv1.scope.isDisposed)
        #expect(effect1Ran.value)
        #expect(svc.status == .signedOut)
        #expect(topology.activeDeviceScopeCount == 0)
        #expect(try await secretStore.get("active_account_session_v1") == nil)
        #expect(aliceScope1.abortListenerCountForTest == 0)

        // Sequential account switch: Alice -> Bob directly without explicit signOut.
        _ = try await svc.signInLocal(serverURL: "https://control.example", email: "alice@example.com", password: "pw")
        let aliceScope2 = try #require(svc.currentAccountScope)
        let bgStarted = AccountTestSignal()
        let bgCancelled = AccountTestSignal()
        workspaceSync.controlWatchSlot.replace(under: aliceScope2, name: "control-watch") { scope in
            bgStarted.signal()
            do {
                try await fakeClock.sleep(ms: 60_000, scope: scope)
            } catch {
                bgCancelled.signal()
            }
        }
        await bgStarted.wait()
        while fakeClock.pendingSleepCount < 1 {
            await Task.yield()
        }
        topology.setCloudDevices([CloudDeviceInput(deviceID: "alice-dev", online: true)])
        let aliceDevScope = try #require(topology.deviceScope(for: "alice-dev"))

        _ = try await svc.signInLocal(serverURL: "https://control.example", email: "bob@example.com", password: "pw")
        let bobScope = try #require(svc.currentAccountScope)
        await bgCancelled.wait()
        #expect(aliceScope2.isDisposed)
        #expect(aliceDevScope.isDisposed)
        #expect(aliceScope2 !== bobScope)
        #expect(svc.status == .signedIn)
        #expect(svc.accountScopeKey == "https://control.example::u-bob")
        #expect(aliceScope2.abortListenerCountForTest == 0)
        #expect(aliceDevScope.abortListenerCountForTest == 0)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("4. Definitive 401 rotates to signed_out from both AccountSessionService and out-of-band AuthSession while 503 and network errors preserve state")
    func definitive401AndTransientErrorPreservation() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let mode = AccountTestString("503")
        let loginJSON = tokenJSON(userID: "u-alice", email: "alice@example.com", accessToken: "acc-1", refreshToken: "rt-1", expiresIn: 300)
        let refreshJSON = tokenJSON(userID: "u-alice", email: "alice@example.com", accessToken: "acc-2", refreshToken: "rt-2", expiresIn: 300)
        mockHttp.setHandler { req in
            if req.url.hasSuffix("/auth/login") {
                return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(loginJSON.utf8))
            }
            if req.url.hasSuffix("/auth/refresh") {
                switch mode.value {
                case "503":
                    return HttpResponse(status: 503, headers: ["content-type": "application/json"], body: Data(#"{"code":"unavailable"}"#.utf8))
                case "network":
                    throw URLError(.notConnectedToInternet)
                case "200":
                    return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(refreshJSON.utf8))
                case "401":
                    return HttpResponse(status: 401, headers: ["content-type": "application/json"], body: Data(#"{"code":"invalid_refresh_token"}"#.utf8))
                default:
                    return HttpResponse(status: 404)
                }
            }
            return HttpResponse(status: 404)
        }

        let memSecrets = MemorySecretStore()
        let svc = try AccountSessionService.fromScope(
            appScope,
            identity: ClientIdentityStore(store: memSecrets),
            fallbackStore: memSecrets
        )
        let topology = DeviceTopologyService(appScope: appScope, accountSession: svc) { _ in AccountTestNoopRPC() }
        let transitions = AccountTestTransitions()
        let detach = svc.onAccountScopeChanged { transitions.append($0) }

        _ = try await svc.signInLocal(serverURL: "https://control.example", email: "alice@example.com", password: "pw")
        let scope1 = try #require(svc.currentAccountScope)
        topology.setCloudDevices([CloudDeviceInput(deviceID: "dev-1", online: true)])
        let dev1Scope = try #require(topology.deviceScope(for: "dev-1"))

        // Transient 503 preserves signed_in state & live scopes.
        fakeClock.advanceBy(260_000)
        mode.value = "503"
        do {
            _ = try await svc.validAccessToken()
            Issue.record("Expected HTTP 503")
        } catch ControlHTTPError.serverError(let code, _, _) {
            #expect(code == 503)
        }
        #expect(svc.isSignedIn)
        #expect(svc.currentAccountScope === scope1)
        #expect(dev1Scope.isLive)

        // Transient network failure preserves signed_in state & live scopes.
        mode.value = "network"
        do {
            _ = try await svc.validAccessToken()
            Issue.record("Expected network error")
        } catch ControlHTTPError.network {
            // expected
        }
        #expect(svc.isSignedIn)
        #expect(svc.currentAccountScope === scope1)
        #expect(dev1Scope.isLive)

        // Subsequent 200 refresh recovers cleanly on the same accountScope.
        mode.value = "200"
        #expect(try await svc.validAccessToken() == "acc-2")
        #expect(svc.currentAccountScope === scope1)
        #expect(svc.accountEpoch == 1)

        // Out-of-band 401 via direct `svc.auth.validAccessToken(forceRefresh: true)` MUST rotate
        // AccountSessionService to signed_out and dispose scope1 & dev1Scope without double-rotation.
        let epochBefore401 = svc.accountEpoch
        mode.value = "401"
        do {
            _ = try await svc.auth.validAccessToken(forceRefresh: true)
            Issue.record("Expected 401")
        } catch let err as ControlHTTPError {
            #expect(err.isAuthFailure)
        }
        #expect(svc.status == .signedOut)
        #expect(!svc.isSignedIn)
        #expect(svc.accountEpoch == epochBefore401 + 1)
        #expect(scope1.isDisposed)
        #expect(dev1Scope.isDisposed)
        #expect(transitions.last?.action == .signedOut401)
        #expect(scope1.abortListenerCountForTest == 0)

        // Direct 401 through `svc.validAccessToken()` also rotates exactly once with deterministic dispose.
        _ = try await svc.signInLocal(serverURL: "https://control.example", email: "alice@example.com", password: "pw")
        let scope2 = try #require(svc.currentAccountScope)
        let epochBeforeDirect401 = svc.accountEpoch
        fakeClock.advanceBy(260_000)
        mode.value = "401"
        do {
            _ = try await svc.validAccessToken()
            Issue.record("Expected 401")
        } catch let err as ControlHTTPError {
            #expect(err.isAuthFailure)
        }
        #expect(svc.status == .signedOut)
        #expect(svc.accountEpoch == epochBeforeDirect401 + 1)
        #expect(scope2.isDisposed)
        #expect(scope2.abortListenerCountForTest == 0)

        detach()
        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("5. Cloud and LAN single-hop transitions and rotateScope status alignment")
    func cloudLanSingleHopAndRotateScopeAlignment() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let aliceJSON = tokenJSON(userID: "u-alice", email: "alice@example.com", accessToken: "acc-1", refreshToken: "rt-1")
        mockHttp.setHandler { req in
            if req.url.hasSuffix("/auth/login") {
                return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(aliceJSON.utf8))
            }
            if req.url.hasSuffix("/auth/logout") {
                return HttpResponse(status: 200, body: Data("{}".utf8))
            }
            return HttpResponse(status: 404)
        }

        let memSecrets = MemorySecretStore()
        let svc = try AccountSessionService.fromScope(
            appScope,
            identity: ClientIdentityStore(store: memSecrets),
            fallbackStore: memSecrets
        )
        let topology = DeviceTopologyService(appScope: appScope, accountSession: svc) { _ in AccountTestNoopRPC() }

        // Enter LAN mode from signed_out.
        let lanDecision = svc.enterLanMode()
        #expect(lanDecision.action == .rotateAccountScope)
        #expect(svc.status == .lan)
        #expect(svc.isLanMode)
        #expect(svc.hasActiveWorkspace)
        let lanScope = try #require(svc.currentAccountScope)
        topology.setDirectLanDevices([DirectLanDeviceInput(deviceID: "lan-host", reachable: true)])
        let lanHostScope = try #require(topology.deviceScope(for: "lan-host"))

        // Single-hop LAN -> Cloud sign-in disposes LAN scope & devices atomically.
        _ = try await svc.signInLocal(
            serverURL: "https://control.example",
            email: "alice@example.com",
            password: "pw",
            activateImmediately: true
        )
        #expect(lanScope.isDisposed)
        #expect(lanHostScope.isDisposed)
        #expect(svc.status == .signedIn)
        #expect(!svc.isLanMode)
        #expect(topology.activeDeviceScopeCount == 0)

        // LAN enter/exit blocked while signed_in.
        #expect(svc.enterLanMode().action == .noop)
        #expect(svc.exitLanMode().action == .noop)
        #expect(svc.status == .signedIn)

        // Sign out -> enter LAN -> exit LAN -> signed_out.
        await svc.signOut()
        #expect(svc.status == .signedOut)
        #expect(svc.enterLanMode().action == .rotateAccountScope)
        let lanScope2 = try #require(svc.currentAccountScope)
        #expect(svc.exitLanMode().action == .rotateToSignedOut)
        #expect(lanScope2.isDisposed)
        #expect(svc.status == .signedOut)

        // P0 #1 regression: rotateAccountScope("cloud:sample") MUST align status to .signedIn (NOT .signedOut!).
        let cloudSampleScope = try #require(svc.rotateAccountScope("cloud:sample"))
        #expect(svc.status == .signedIn)
        #expect(svc.isSignedIn)
        #expect(svc.accountScopeKey == "cloud:sample")
        #expect(cloudSampleScope.name == "account:cloud:sample")

        // Verify state machine after rotateScope("cloud:sample") requests refresh rather than require_sign_in.
        var sm = AccountSessionStateMachine()
        let rot = sm.rotateScope("cloud:sample")
        #expect(rot.snapshot.status == .signedIn)
        #expect(sm.requestAccessToken(nowMs: 1_000).action == .startRefresh)

        _ = svc.rotateAccountScope("cloud-pending:u-2")
        #expect(svc.status == .cloudPending)
        _ = svc.rotateAccountScope("lan-local")
        #expect(svc.status == .lan)
        #expect(svc.accountScopeKey == "lan")
        _ = svc.rotateAccountScope("signed_out")
        #expect(svc.status == .signedOut)
        #expect(svc.accountScopeKey == nil)

        // P1 #6 regression: once appScope is disposed, rotateAccountScope refuses to mint an orphan Scope.root.
        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
        #expect(svc.rotateAccountScope("cloud:orphan") == nil)
        #expect(svc.currentAccountScope == nil)
    }
}
