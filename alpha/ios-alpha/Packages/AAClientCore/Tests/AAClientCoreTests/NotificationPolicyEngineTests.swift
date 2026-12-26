import Foundation
import Testing
@testable import AAClientCore

private final class NotifTestCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Int = 0
    @discardableResult func increment() -> Int { lock.withLock { _value += 1; return _value } }
    var value: Int { lock.withLock { _value } }
}

private final class NotifEventRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var _events: [NotificationPolicyEvent] = []
    func append(_ event: NotificationPolicyEvent) { lock.withLock { _events.append(event) } }
    var events: [NotificationPolicyEvent] { lock.withLock { _events } }
}

private final class AsyncGate: @unchecked Sendable {
    private let lock = NSLock()
    private var signalled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let list: [CheckedContinuation<Void, Never>] = lock.withLock {
            guard !signalled else { return [] }
            signalled = true
            let copy = waiters
            waiters.removeAll()
            return copy
        }
        for w in list { w.resume() }
    }

    func wait() async {
        await withCheckedContinuation { cont in
            let ready: Bool = lock.withLock {
                if signalled { return true }
                waiters.append(cont)
                return false
            }
            if ready { cont.resume() }
        }
    }
}

private final class FakePushRegistrar: PushTokenRegistrar, @unchecked Sendable {
    private let lock = NSLock()
    var route: IosPushRoute = .apns
    var uploadedTokens: [(clientID: String, token: String)] = []
    var deletedClientIDs: [String] = []

    func fetchPushConfig() async throws -> PushConfigResponse {
        let r = lock.withLock { route }
        return PushConfigResponse(
            iosRoute: r,
            apnsLiveActivityEnabled: r == .apns,
            apnsLiveActivityPushToStartEnabled: r == .apns
        )
    }

    func putPushToken(
        clientID: String,
        token: String,
        label: String?,
        preferences: MobilePushTokenPreferences?
    ) async throws {
        lock.withLock { uploadedTokens.append((clientID, token)) }
    }

    func putPushToken(clientID: String, token: String, label: String?) async throws {
        lock.withLock { uploadedTokens.append((clientID, token)) }
    }

    func deletePushToken(clientID: String) async throws {
        lock.withLock { deletedClientIDs.append(clientID) }
    }
}

/// Pure headless Swift Testing suite for Core `NotificationPolicyEngine` (0 UIKit, 0 network, 0 sleep).
///
/// 1:1 symmetric with Android `:core/push/NotificationPolicyEngineTest.kt`.
@Suite("NotificationPolicyEngine Headless Tests")
struct NotificationPolicyEngineTests {

    private struct Harness {
        let http: MockHttpService
        let clock: FakeClockService
        let appRuntime: FakeAppRuntimeService
        let notification: FakeNotificationService
        let registrar: FakePushRegistrar
        let kernel: AppKernel
    }

    private func makeHarness(route: IosPushRoute = .apns) throws -> Harness {
        let http = MockHttpService()
        let clock = FakeClockService(initialNowMs: 1_700_000_000_000)
        let appRuntime = FakeAppRuntimeService(initialLifecycle: .background, initialNetwork: .wifi)
        let notification = FakeNotificationService(clock: clock)
        let registrar = FakePushRegistrar()
        registrar.route = route
        let kernel = try AppKernel(
            drivers: AppKernelDrivers(
                http: http,
                secretStore: InMemorySecretStoreService(),
                legacySecrets: MemorySecretStore(),
                clock: clock,
                kvStorage: InMemoryKvStorage(),
                appRuntime: appRuntime,
                lanDiscovery: FakeLanDiscoveryService(),
                cacheStorage: InMemoryCacheStorage(),
                notification: notification,
                pushRegistrar: registrar,
                pushFallbackRoute: .disabled,
                pushDeviceLabel: "Test iPhone",
                apnsBuildEnvironment: "sandbox"
            )
        )
        return Harness(
            http: http,
            clock: clock,
            appRuntime: appRuntime,
            notification: notification,
            registrar: registrar,
            kernel: kernel
        )
    }

    private func tokenResponse(userID: String, email: String) -> HttpResponse {
        let json = """
        {
          "access_token": "at-\(userID)",
          "refresh_token": "rt-\(userID)",
          "expires_in": 300,
          "client_id": "ios-notif-test",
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

    private func sampleDevice(
        id: String,
        name: String,
        modeHint: String = "normal",
        ownership: String = "owned"
    ) -> ListDevicesResponseDeviceRecord {
        ListDevicesResponseDeviceRecord(
            id: id,
            name: name,
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: modeHint,
            presence: "online",
            createdAt: "2026-01-01T00:00:00Z",
            lastSeenAt: "2026-01-01T00:00:00Z",
            ownership: ownership
        )
    }

    @Test("1. Dual-channel APNs/JPush registration respects active route and signed-out guard")
    func dualChannelPushRegistrationAndSignedOutGuard() async throws {
        let h = try makeHarness(route: .apns)
        // Signed out: handling token does NOT upload.
        await h.kernel.notificationEngine.handleAPNsHexToken("deadbeef")
        #expect(h.registrar.uploadedTokens.isEmpty)

        // Sign in and sync: APNs hex token uploads.
        h.http.enqueue(tokenResponse(userID: "u-push", email: "push@example.com"))
        _ = try await h.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "push@example.com",
            password: "pw"
        )
        await h.kernel.notificationEngine.syncPushRegistration(ensureSystemPermission: true)
        #expect(h.registrar.uploadedTokens.count == 1)
        #expect(h.registrar.uploadedTokens.first?.token == "deadbeef")
        #expect(h.kernel.notificationEngine.snapshot.pushState.activeRoute == .apns)

        // Disabling push unregisters token.
        await h.kernel.notificationEngine.setPushEnabled(false)
        #expect(h.registrar.deletedClientIDs.count == 1)

        await h.kernel.dispose()
    }

    @Test("2. PUT /push/preferences handles 404 silent degrade, 500 rollback, and drops stale rollback on account switch")
    func putPushPreferencesDegradeRollbackAndStaleDrop() async throws {
        let h = try makeHarness()
        let recorder = NotifEventRecorder()
        _ = h.kernel.notificationEngine.watchEvents(scope: h.kernel.appScope) { recorder.append($0) }

        h.http.enqueue(tokenResponse(userID: "u-a", email: "a@example.com"))
        _ = try await h.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "a@example.com",
            password: "pw"
        )
        let scopeA = try #require(h.kernel.accountSession.currentAccountScope)
        _ = h.kernel.bindAccountResources(
            accountID: "https://control.example::u-a",
            accountScopeKey: "https://control.example::u-a",
            accountScope: scopeA
        )

        // 1) Older server 404 -> silently preserves optimistic toggle with zero error toast.
        h.http.enqueue(HttpResponse(status: 404, body: Data(#"{"error":"not_found"}"#.utf8)))
        await h.kernel.notificationEngine.setNotifySharedActivity(true)
        #expect(h.kernel.notificationEngine.snapshot.notifySharedActivity == true)
        #expect(!recorder.events.contains { if case .toastMessage = $0 { return true }; return false })

        // 2) Real server 500 -> rolls back local toggle and emits error toast.
        h.http.enqueue(HttpResponse(status: 500, body: Data(#"{"error":"boom"}"#.utf8)))
        await h.kernel.notificationEngine.setNotifySharedActivity(false)
        #expect(h.kernel.notificationEngine.snapshot.notifySharedActivity == true)
        #expect(recorder.events.contains { if case .toastMessage(_, let tone) = $0 { return tone == "error" }; return false })

        // 3) Stale 500 failure dropped when account switches while PUT is in flight.
        let putStarted = AsyncGate()
        let releasePut = AsyncGate()
        h.http.enqueueHandler { req in
            if req.url.contains("/push/preferences") {
                putStarted.signal()
                await releasePut.wait()
                return HttpResponse(status: 500, body: Data(#"{"error":"late-boom"}"#.utf8))
            }
            return HttpResponse(status: 200, body: Data("{}".utf8))
        }

        let inFlight = try h.kernel.appScope.launch {
            await h.kernel.notificationEngine.setNotifySharedActivity(false)
        }
        await putStarted.wait()

        // Switch to Account B before Account A's PUT resolves.
        h.http.enqueue(tokenResponse(userID: "u-b", email: "b@example.com"))
        _ = try await h.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "b@example.com",
            password: "pw"
        )
        #expect(h.kernel.notificationEngine.snapshot.notifySharedActivity == false)

        let toastsBefore = recorder.events.filter { if case .toastMessage = $0 { return true }; return false }.count
        releasePut.signal()
        await inFlight.value

        #expect(h.kernel.notificationEngine.snapshot.notifySharedActivity == false)
        let toastsAfter = recorder.events.filter { if case .toastMessage = $0 { return true }; return false }.count
        #expect(toastsAfter == toastsBefore, "Stale rollback from Account A must not emit toast on Account B")

        await h.kernel.dispose()
    }

    @Test("3. GET /push/preferences drops late response after account switch")
    func getPushPreferencesDropsLateResponse() async throws {
        let h = try makeHarness()
        h.http.enqueue(tokenResponse(userID: "u-a", email: "a@example.com"))
        _ = try await h.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "a@example.com",
            password: "pw"
        )

        let getStarted = AsyncGate()
        let releaseGet = AsyncGate()
        h.http.enqueueHandler { req in
            if req.url.contains("/push/preferences") {
                getStarted.signal()
                await releaseGet.wait()
                return HttpResponse(
                    status: 200,
                    body: Data(#"{"notify_shared_activity":true,"notify_on_approval":true,"notify_on_question":true,"notify_on_complete":true,"notify_on_error":true,"notify_sound":true}"#.utf8)
                )
            }
            return HttpResponse(status: 200, body: Data("{}".utf8))
        }

        let inFlight = try h.kernel.appScope.launch {
            await h.kernel.notificationEngine.hydratePushPreferences()
        }
        await getStarted.wait()

        // Switch to Account B before GET completes.
        h.http.enqueue(tokenResponse(userID: "u-b", email: "b@example.com"))
        _ = try await h.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "b@example.com",
            password: "pw"
        )
        #expect(h.kernel.notificationEngine.snapshot.notifySharedActivity == false)

        releaseGet.signal()
        await inFlight.value

        #expect(h.kernel.notificationEngine.snapshot.notifySharedActivity == false)
        await h.kernel.dispose()
    }

    @Test("4. Cloud E2EE redacts local notification while LAN direct preserves titles and session deep links")
    func cloudE2eeRedactionVsLanDirectPlaintext() async throws {
        let h = try makeHarness()
        h.http.enqueue(tokenResponse(userID: "u-sec", email: "sec@example.com"))
        _ = try await h.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "sec@example.com",
            password: "pw"
        )

        _ = h.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride: .signedIn,
            cloudDevices: [sampleDevice(id: "dev-e2ee", name: "Secret Studio", modeHint: "encrypted")],
            lanDirectDevices: [
                LanDirectDeviceRecord(
                    deviceID: "dev-lan",
                    name: "Local Mac",
                    platform: "macos",
                    e2ePublicKey: "pub-lan",
                    endpoints: [LanEndpointSpec(host: "192.168.1.5", port: 17420, kind: "lan")],
                    addedAt: "2026-01-01T00:00:00Z"
                ),
            ],
            lanDirectPresence: ["dev-lan": "online"],
            lanDirectStatus: [:],
            lanRelayedPeersByHost: [:],
            cloudRelayedPeersByHost: [:],
            lanRelayedPeers: [:]
        )

        #expect(h.kernel.notificationEngine.shouldRedactLocalNotification(for: "dev-e2ee") == true)
        #expect(h.kernel.notificationEngine.shouldRedactLocalNotification(for: "dev-lan") == false)

        func makeSession(id: String, deviceID: String, title: String, state: String) -> MergedSessionItem {
            MergedSessionItem(
                id: id,
                title: title,
                agent: "codex",
                deviceID: deviceID,
                cwd: "/repo",
                state: state,
                unread: false,
                updatedAt: "2026-01-01T00:00:01Z"
            )
        }

        h.kernel.notificationEngine.seedObservedSessionStates([
            makeSession(id: "s-e2ee", deviceID: "dev-e2ee", title: "Top Secret Prompt", state: "running"),
            makeSession(id: "s-lan", deviceID: "dev-lan", title: "Refactor Parser", state: "running"),
        ])

        _ = h.kernel.notificationEngine.evaluateLiveSessionUpsert(
            deviceID: "dev-e2ee",
            session: makeSession(id: "s-e2ee", deviceID: "dev-e2ee", title: "Top Secret Prompt", state: "waiting")
        )
        _ = h.kernel.notificationEngine.evaluateLiveSessionUpsert(
            deviceID: "dev-lan",
            session: makeSession(id: "s-lan", deviceID: "dev-lan", title: "Refactor Parser", state: "waiting")
        )

        // Yield cooperatively so the two appScope-launched delivery tasks finish cleanly.
        for _ in 0..<20 where h.notification.deliveredEvents.count < 2 {
            await Task.yield()
        }

        let delivered = h.notification.deliveredEvents
        #expect(delivered.count == 2)

        let e2ee = try #require(delivered.first(where: { $0.deviceID == "dev-e2ee" }))
        #expect(e2ee.encryptedDevice == true)
        #expect(e2ee.sessionID == nil, "Cloud E2EE banner must omit plaintext sessionID")
        #expect(e2ee.agentID == nil, "Cloud E2EE banner must omit plaintext agentID")

        let lan = try #require(delivered.first(where: { $0.deviceID == "dev-lan" }))
        #expect(lan.encryptedDevice == false)
        #expect(lan.sessionID == "s-lan", "LAN-direct banner must preserve sessionID deep link")
        #expect(lan.body.contains("Refactor Parser"), "LAN-direct banner should show real session title")

        await h.kernel.dispose()
    }

    @Test("5. Manual interrupt suppression, shared-device silencing, and dispose zero-leak")
    func manualInterruptSharedSilencingAndDisposeZeroLeak() async throws {
        let h = try makeHarness()
        h.http.enqueue(tokenResponse(userID: "u-own", email: "own@example.com"))
        _ = try await h.kernel.accountSession.signInLocal(
            serverURL: "https://control.example",
            email: "own@example.com",
            password: "pw"
        )

        _ = h.kernel.lanTopology.applyPreviewSnapshot(
            modeOverride: .signedIn,
            cloudDevices: [
                sampleDevice(id: "dev-shared", name: "Team Box", ownership: "shared"),
                sampleDevice(id: "dev-mine", name: "My Mac", ownership: "owned"),
            ],
            lanDirectDevices: [],
            lanDirectPresence: [:],
            lanDirectStatus: [:],
            lanRelayedPeersByHost: [:],
            cloudRelayedPeersByHost: [:],
            lanRelayedPeers: [:]
        )

        func makeSession(id: String, deviceID: String, state: String) -> MergedSessionItem {
            MergedSessionItem(
                id: id,
                title: "Task",
                agent: "claude",
                deviceID: deviceID,
                cwd: "/repo",
                state: state,
                unread: false,
                updatedAt: "2026-01-01T00:00:01Z"
            )
        }

        // Shared device is silenced when notifySharedActivity is false.
        h.kernel.notificationEngine.seedObservedSessionStates([
            makeSession(id: "s-shared", deviceID: "dev-shared", state: "running"),
            makeSession(id: "s-mine", deviceID: "dev-mine", state: "running"),
        ])
        let sharedTriggered = h.kernel.notificationEngine.evaluateLiveSessionUpsert(
            deviceID: "dev-shared",
            session: makeSession(id: "s-shared", deviceID: "dev-shared", state: "waiting")
        )
        #expect(sharedTriggered == false)

        // Manual interrupt suppresses completion alert within 15s window.
        h.kernel.notificationEngine.markSessionInterrupted(deviceID: "dev-mine", sessionID: "s-mine")
        #expect(h.kernel.notificationEngine.isSessionManuallyInterrupted(deviceID: "dev-mine", sessionID: "s-mine") == true)
        let interruptedTriggered = h.kernel.notificationEngine.evaluateLiveSessionUpsert(
            deviceID: "dev-mine",
            session: makeSession(id: "s-mine", deviceID: "dev-mine", state: "idle")
        )
        #expect(interruptedTriggered == false)
        #expect(h.notification.deliveredEvents.isEmpty)

        // Dispose cleans all watchers and blocks late callbacks.
        let counter = NotifTestCounter()
        _ = h.kernel.notificationEngine.watch(scope: h.kernel.appScope, emitCurrent: true) { _ in counter.increment() }
        #expect(h.kernel.notificationEngine.activeWatcherCount == 1)

        await h.kernel.dispose()
        #expect(h.kernel.notificationEngine.activeWatcherCount == 0)
        let before = counter.value
        h.kernel.notificationEngine.updateNotifySound(false)
        #expect(counter.value == before)
    }
}
