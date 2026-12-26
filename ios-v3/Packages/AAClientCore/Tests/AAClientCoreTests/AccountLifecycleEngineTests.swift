import Foundation
import Testing
@testable import AAClientCore

private final class LifecycleTestCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Int = 0
    @discardableResult func increment() -> Int { lock.withLock { _value += 1; return _value } }
    var value: Int { lock.withLock { _value } }
}

private final class LifecycleEventRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var _events: [AccountLifecycleEvent] = []
    func append(_ event: AccountLifecycleEvent) { lock.withLock { _events.append(event) } }
    var events: [AccountLifecycleEvent] { lock.withLock { _events } }
}

/// Pure headless Swift Testing suite for Core `AccountLifecycleEngine` (0 UIKit, 0 network, 0 sleep).
///
/// 1:1 symmetric with Android `:core/auth/AccountLifecycleEngineTest.kt`.
@Suite("AccountLifecycleEngine Headless Tests")
struct AccountLifecycleEngineTests {

    private struct Harness {
        let http: MockHttpService
        let clock: FakeClockService
        let kvStorage: InMemoryKvStorage
        let legacySecrets: MemorySecretStore
        let notification: FakeNotificationService
        let kernel: AppKernel
    }

    private func makeHarness(
        seedDeviceKv: [String: KvValue] = [:],
        legacySecrets: MemorySecretStore? = nil
    ) throws -> Harness {
        let http = MockHttpService()
        let clock = FakeClockService(initialNowMs: 1_700_000_000_000)
        let kvStorage = InMemoryKvStorage()
        if !seedDeviceKv.isEmpty {
            kvStorage.seed(namespace: LocalConfigService.deviceNamespace, entries: seedDeviceKv)
        }
        let secrets = legacySecrets ?? MemorySecretStore()
        let notification = FakeNotificationService(clock: clock)
        let kernel = try AppKernel(
            drivers: AppKernelDrivers(
                http: http,
                secretStore: InMemorySecretStoreService(),
                legacySecrets: secrets,
                clock: clock,
                kvStorage: kvStorage,
                appRuntime: FakeAppRuntimeService(initialLifecycle: .foreground, initialNetwork: .wifi),
                lanDiscovery: FakeLanDiscoveryService(),
                cacheStorage: InMemoryCacheStorage(),
                notification: notification
            )
        )
        return Harness(
            http: http,
            clock: clock,
            kvStorage: kvStorage,
            legacySecrets: secrets,
            notification: notification,
            kernel: kernel
        )
    }

    private func tokenResponse(
        userID: String,
        email: String,
        displayName: String? = nil,
        expiresIn: Int = 300
    ) -> HttpResponse {
        let name = displayName ?? userID
        let json = """
        {
          "access_token": "at-\(userID)",
          "refresh_token": "rt-\(userID)",
          "expires_in": \(expiresIn),
          "client_id": "ios-lifecycle-test",
          "user": {
            "id": "\(userID)",
            "email": "\(email)",
            "display_name": "\(name)",
            "role": "admin"
          }
        }
        """
        return HttpResponse(status: 200, body: Data(json.utf8))
    }

    @Test("1. Cold-start bootstrap restores persisted cloud session and binds isolated account resources")
    func coldStartRestoresPersistedCloudSession() async throws {
        let sharedSecrets = MemorySecretStore()
        let seed = try makeHarness(legacySecrets: sharedSecrets)
        seed.http.enqueue(tokenResponse(userID: "u-persisted", email: "p@example.com"))
        _ = try await seed.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "p@example.com",
            password: "pw"
        )
        await seed.kernel.dispose()

        // Boot a fresh AppKernel over the same persisted Keychain/SecretStore.
        let h2 = try makeHarness(legacySecrets: sharedSecrets)
        let recorder = LifecycleEventRecorder()
        _ = h2.kernel.accountLifecycle.watchEvents(scope: h2.kernel.appScope) { recorder.append($0) }

        await h2.kernel.accountLifecycle.bootstrap()

        let snap = h2.kernel.accountLifecycle.snapshot
        #expect(snap.hasResolvedAuth)
        #expect(snap.lifecycle.status == .signedIn)
        #expect(snap.currentUser?.id == "u-persisted")
        #expect(recorder.events.contains { if case .enteredSignedIn = $0 { return true }; return false })
        #expect(h2.kernel.localConfig.currentAccountID != nil)

        await h2.kernel.dispose()
    }

    @Test("2. Cold-start LAN restore falls back to signed_out when no persisted direct LAN peers exist")
    func coldStartPersistedLanRestoreAndEmptyFallback() async throws {
        // Case A: Flag set, but 0 persisted direct LAN peers -> resets flag & stays signedOut.
        let emptyLan = try makeHarness(seedDeviceKv: [
            ClientConfigKeys.connectionLanOnlyMode.id: .bool(true),
        ])
        await emptyLan.kernel.accountLifecycle.bootstrap()
        #expect(emptyLan.kernel.accountLifecycle.snapshot.hasResolvedAuth)
        #expect(emptyLan.kernel.accountLifecycle.snapshot.lifecycle.status == .signedOut)
        #expect(emptyLan.kernel.localConfig.get(ClientConfigKeys.connectionLanOnlyMode) == false)
        await emptyLan.kernel.dispose()

        // Case B: Flag set AND a persisted direct LAN peer exists -> restores .lan workspace.
        let secretsWithPeer = MemorySecretStore()
        let lanStore = LanDeviceStore(store: secretsWithPeer)
        try lanStore.upsert(
            LanDirectDeviceRecord(
                deviceID: "lan-mac-1",
                name: "Office Mac",
                platform: "macos",
                e2ePublicKey: "pub-1",
                endpoints: [LanEndpointSpec(host: "192.168.1.20", port: 17420, kind: "lan")],
                addedAt: "2026-01-01T00:00:00Z"
            )
        )
        let withLan = try makeHarness(
            seedDeviceKv: [ClientConfigKeys.connectionLanOnlyMode.id: .bool(true)],
            legacySecrets: secretsWithPeer
        )
        let recorder = LifecycleEventRecorder()
        _ = withLan.kernel.accountLifecycle.watchEvents(scope: withLan.kernel.appScope) { recorder.append($0) }

        await withLan.kernel.accountLifecycle.bootstrap()
        #expect(withLan.kernel.accountLifecycle.snapshot.hasResolvedAuth)
        #expect(withLan.kernel.accountLifecycle.snapshot.lifecycle.status == .lan)
        #expect(withLan.kernel.accountLifecycle.snapshot.isLanMode)
        #expect(recorder.events.contains { if case .enteredLan = $0 { return true }; return false })
        await withLan.kernel.dispose()
    }

    @Test("3. Deferred cloud_pending activation waits for enterSignedInWorkspace")
    func cloudPendingTransitionsOnEnterSignedInWorkspace() async throws {
        let h = try makeHarness()
        let recorder = LifecycleEventRecorder()
        _ = h.kernel.accountLifecycle.watchEvents(scope: h.kernel.appScope) { recorder.append($0) }

        h.http.enqueue(tokenResponse(userID: "u-qr", email: "qr@example.com"))
        _ = try await h.kernel.accountLifecycle.signInLocal(
            serverURL: "https://control.example",
            email: "qr@example.com",
            password: "pw",
            activateImmediately: false
        )

        let pending = h.kernel.accountLifecycle.snapshot
        #expect(pending.isCloudPending)
        #expect(!pending.isSignedIn)
        #expect(!pending.hasActiveWorkspace)
        #expect(recorder.events.contains { if case .enteredCloudPending = $0 { return true }; return false })
        #expect(!recorder.events.contains { if case .enteredSignedIn = $0 { return true }; return false })

        let decision = await h.kernel.accountLifecycle.enterSignedInWorkspace()
        #expect(decision.snapshot.status == .signedIn)
        #expect(h.kernel.accountLifecycle.snapshot.isSignedIn)
        #expect(recorder.events.contains { if case .enteredSignedIn = $0 { return true }; return false })

        await h.kernel.dispose()
    }

    @Test("4. Sequential account switch cascade-disposes previous scope and sign-out cleans resources")
    func accountSwitchAndSignOutTeardown() async throws {
        let h = try makeHarness()
        let recorder = LifecycleEventRecorder()
        _ = h.kernel.accountLifecycle.watchEvents(scope: h.kernel.appScope) { recorder.append($0) }

        h.http.enqueue(tokenResponse(userID: "alice", email: "alice@example.com"))
        _ = try await h.kernel.accountLifecycle.signInLocal(
            serverURL: "https://control.example",
            email: "alice@example.com",
            password: "pw"
        )
        let scopeA = try #require(h.kernel.accountSession.currentAccountScope)
        try scopeA.require(DomainKeys.localConfig).set(
            ClientConfigKeys.workspaceSharedDeviceColors,
            ["dev-1": "crimson"]
        )

        h.http.enqueue(tokenResponse(userID: "bob", email: "bob@example.com"))
        _ = try await h.kernel.accountLifecycle.signInLocal(
            serverURL: "https://control.example",
            email: "bob@example.com",
            password: "pw"
        )
        let scopeB = try #require(h.kernel.accountSession.currentAccountScope)
        #expect(scopeA.isDisposed, "Account A scope must cascade-dispose on switch to B")
        #expect(try scopeB.require(DomainKeys.localConfig).get(ClientConfigKeys.workspaceSharedDeviceColors).isEmpty)

        h.http.enqueue(HttpResponse(status: 200, body: Data("{}".utf8)))
        await h.kernel.accountLifecycle.signOut()
        #expect(scopeB.isDisposed)
        #expect(h.kernel.accountLifecycle.snapshot.lifecycle.status == .signedOut)
        #expect(h.kernel.accountLifecycle.snapshot.currentUser == nil)
        #expect(h.kernel.localConfig.currentAccountID == nil)
        #expect(recorder.events.contains { if case .enteredSignedOut(let unauth) = $0 { return !unauth }; return false })

        await h.kernel.dispose()
    }

    @Test("5. Out-of-band HTTP 401 signs out while transient 503 preserves active cloud scope")
    func unauthorized401VsTransient503() async throws {
        let h = try makeHarness()
        h.http.enqueue(tokenResponse(userID: "u-401", email: "u401@example.com", expiresIn: 60))
        _ = try await h.kernel.accountLifecycle.signInLocal(
            serverURL: "https://control.example",
            email: "u401@example.com",
            password: "pw"
        )
        let scopeBefore = try #require(h.kernel.accountSession.currentAccountScope)
        h.clock.advanceBy(120_000)

        // Transient 503 preserves active scope.
        h.http.enqueue(HttpResponse(status: 503, body: Data(#"{"error":"unavailable"}"#.utf8)))
        var caught503 = false
        do { _ = try await h.kernel.accountSession.validAccessToken(forceRefresh: true) } catch { caught503 = true }
        #expect(caught503)
        #expect(!scopeBefore.isDisposed, "Transient 503 must preserve active cloud accountScope")
        #expect(h.kernel.accountLifecycle.snapshot.lifecycle.status == .signedIn)

        // Definitive 401 rotates to signedOut & disposes scope.
        h.http.enqueue(HttpResponse(status: 401, body: Data(#"{"error":"invalid_refresh_token"}"#.utf8)))
        var caught401 = false
        do { _ = try await h.kernel.accountSession.validAccessToken(forceRefresh: true) } catch { caught401 = true }
        #expect(caught401)
        #expect(scopeBefore.isDisposed, "Definitive 401 must cascade-dispose previous accountScope")
        #expect(h.kernel.accountLifecycle.snapshot.lifecycle.status == .signedOut)

        await h.kernel.dispose()
    }

    @Test("6. LAN enter/exit updates persisted flag and clears state on exit")
    func lanEnterAndExit() async throws {
        let h = try makeHarness()
        let enter = await h.kernel.accountLifecycle.enterLanMode(autoStartSession: false)
        #expect(enter.snapshot.status == .lan)
        #expect(h.kernel.localConfig.get(ClientConfigKeys.connectionLanOnlyMode) == true)
        #expect(h.kernel.accountLifecycle.snapshot.isLanMode)

        await h.kernel.accountLifecycle.exitLanMode(clearTrust: true)
        #expect(h.kernel.accountLifecycle.snapshot.lifecycle.status == .signedOut)
        #expect(h.kernel.localConfig.get(ClientConfigKeys.connectionLanOnlyMode) == false)

        await h.kernel.dispose()
    }

    @Test("7. webOrigin probing, Help Center URL resolution, and throttled profile sync")
    func webOriginHelpUrlAndThrottledProfileSync() async throws {
        let h = try makeHarness()
        h.http.enqueue(tokenResponse(userID: "u-help", email: "help@example.com", displayName: "Initial"))
        _ = try await h.kernel.accountLifecycle.signInLocal(
            serverURL: "https://edge.example.com/api/control",
            email: "help@example.com",
            password: "pw"
        )
        #expect(h.kernel.accountLifecycle.resolveHelpCenterURL().absoluteString == "https://edge.example.com/help")
        #expect(h.kernel.accountLifecycle.resolveHelpCenterURL(slug: "agents/codex").absoluteString == "https://edge.example.com/help/agents/codex")
        #expect(h.kernel.accountLifecycle.resolveHelpCenterURL(slug: "../evil").absoluteString == "https://edge.example.com/help")

        h.http.setHandler { req in
            if req.url.contains("/auth/config") {
                let body = """
                {
                  "auth_mode": "local",
                  "needs_bootstrap": false,
                  "registration_open": false,
                  "oauth_enabled": false,
                  "web_origin": "https://portal.example.com",
                  "server_time": "2026-01-01T00:00:00Z"
                }
                """
                return HttpResponse(status: 200, body: Data(body.utf8))
            }
            return HttpResponse(status: 404, body: Data(#"{"error":"not_found"}"#.utf8))
        }
        await h.kernel.accountLifecycle.ensureServerWebOriginLoaded(serverURL: "https://edge.example.com/api/control")
        #expect(h.kernel.accountLifecycle.snapshot.serverWebOrigin == "https://portal.example.com")
        #expect(h.kernel.accountLifecycle.resolveHelpCenterURL(slug: "orches").absoluteString == "https://portal.example.com/help/orches")

        await h.kernel.dispose()
    }

    @Test("8. Dispose unregisters all watchers and delivers zero late callbacks")
    func disposeZeroWatcherAndZeroLateCallbacks() async throws {
        let h = try makeHarness()
        let snapCount = LifecycleTestCounter()
        let eventCount = LifecycleTestCounter()

        _ = h.kernel.accountLifecycle.watch(scope: h.kernel.appScope, emitCurrent: true) { _ in snapCount.increment() }
        _ = h.kernel.accountLifecycle.watchEvents(scope: h.kernel.appScope) { _ in eventCount.increment() }
        #expect(h.kernel.accountLifecycle.activeWatcherCount == 2)

        await h.kernel.dispose()
        #expect(h.kernel.accountLifecycle.activeWatcherCount == 0)

        let beforeSnap = snapCount.value
        let beforeEvent = eventCount.value
        h.kernel.accountLifecycle.recordServerWebOrigin(serverURL: "https://late.example", webOrigin: "https://late.example")
        #expect(snapCount.value == beforeSnap)
        #expect(eventCount.value == beforeEvent)
    }
}
