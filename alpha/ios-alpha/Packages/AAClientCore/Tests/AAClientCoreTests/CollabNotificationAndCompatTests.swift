import Foundation
import Testing
@testable import AAClientCore

private final class PushPreferencesStubURLProtocol: URLProtocol, @unchecked Sendable {
    private final class HandlerBox: @unchecked Sendable {
        let lock = NSLock()
        var handler: (@Sendable (URLRequest) throws -> (Int, Data))?
    }

    private static let box = HandlerBox()

    static func setHandler(_ block: (@Sendable (URLRequest) throws -> (Int, Data))?) {
        box.lock.withLock { box.handler = block }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let block = Self.box.lock.withLock { Self.box.handler }
        guard let block else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        do {
            let (status, data) = try block(request)
            let response = HTTPURLResponse(
                url: request.url ?? URL(string: "https://example.com")!,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Suite("Collab Notification Preferences, Interrupt Suppression & v3 Backward Compatibility", .serialized)
struct CollabNotificationAndCompatTests {
    private func makeStubSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PushPreferencesStubURLProtocol.self]
        return URLSession(configuration: config)
    }

    @Test("GET/PUT /push/preferences parses response, degrades silently to nil on 404/405, and rethrows 500")
    func pushPreferencesHTTPAndLegacyServerFallback() async throws {
        defer { PushPreferencesStubURLProtocol.setHandler(nil) }
        let client = try ControlHTTPClient(
            serverURLString: "https://v3.example.com/api/control",
            httpService: URLSessionHttpService(session: makeStubSession())
        )

        // 1. Modern server 200 GET & PUT
        PushPreferencesStubURLProtocol.setHandler { req in
            #expect(req.url?.path == "/api/control/push/preferences")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tok_1")
            if req.httpMethod == "GET" {
                return (200, Data(#"{"notify_shared_activity":true}"#.utf8))
            }
            return (200, Data(#"{"notify_shared_activity":false}"#.utf8))
        }
        let fetched = try await client.fetchPushPreferences(accessToken: "tok_1")
        #expect(fetched?.notifySharedActivity == true)
        let updated = try await client.updatePushPreferences(accessToken: "tok_1", notifySharedActivity: false)
        #expect(updated?.notifySharedActivity == false)

        // 2. Older server returns 404 -> silently nil (no error thrown)
        PushPreferencesStubURLProtocol.setHandler { _ in
            (404, Data(#"{"detail":"Not Found"}"#.utf8))
        }
        #expect(try await client.fetchPushPreferences(accessToken: "tok_1") == nil)
        #expect(try await client.updatePushPreferences(accessToken: "tok_1", notifySharedActivity: true) == nil)

        // 3. Older server returns 405 -> silently nil (no error thrown)
        PushPreferencesStubURLProtocol.setHandler { _ in
            (405, Data(#"{"detail":"Method Not Allowed"}"#.utf8))
        }
        #expect(try await client.fetchPushPreferences(accessToken: "tok_1") == nil)
        #expect(try await client.updatePushPreferences(accessToken: "tok_1", notifySharedActivity: true) == nil)

        // 4. Genuine server error (500) still throws so UI can roll back optimistic toggle
        PushPreferencesStubURLProtocol.setHandler { _ in
            (500, Data(#"{"detail":"Internal Error"}"#.utf8))
        }
        var didThrow500 = false
        do {
            _ = try await client.updatePushPreferences(accessToken: "tok_1", notifySharedActivity: true)
        } catch let err as ControlHTTPError {
            if case .serverError(let status, _, _) = err {
                didThrow500 = (status == 500)
            }
        }
        #expect(didThrow500)

        // 5. Partial JSON `{}` decodes safely with default false (backward compatibility)
        let emptyDecoded = try JSONDecoder().decode(PushPreferencesResponse.self, from: Data("{}".utf8))
        #expect(emptyDecoded.notifySharedActivity == false)
    }

    @Test("DeviceShareMemberView decodes both legacy payloads (missing connected fields) and new live-status payloads")
    func deviceShareMemberBackwardCompatibility() throws {
        let legacyJSON = Data("""
        {
          "share_id": "shr_1",
          "device_id": "dev_1",
          "guest_user_id": "usr_collab",
          "guest_email": "alice@example.com",
          "guest_display_name": "Alice",
          "role": "collaborator",
          "status": "active",
          "created_at": "2026-12-10T08:00:00Z"
        }
        """.utf8)
        let legacy = try JSONDecoder().decode(DeviceShareMemberView.self, from: legacyJSON)
        #expect(legacy.shareID == "shr_1")
        #expect(legacy.connected == nil)
        #expect(legacy.activeConnections == nil)

        let liveJSON = Data("""
        {
          "share_id": "shr_2",
          "device_id": "dev_1",
          "guest_user_id": "usr_bob",
          "guest_display_name": "Bob",
          "role": "collaborator",
          "status": "active",
          "created_at": "2026-12-14T08:00:00Z",
          "connected": true,
          "active_connections": 2
        }
        """.utf8)
        let live = try JSONDecoder().decode(DeviceShareMemberView.self, from: liveJSON)
        #expect(live.connected == true)
        #expect(live.activeConnections == 2)
    }

    @Test("AAPSession and MergedSessionItem decode optional actor/interrupt ext fields and remain compatible with old payloads")
    func sessionExtBackwardCompatibility() throws {
        let legacySessionJSON = Data("""
        {
          "id": "codex:s_old",
          "agent": { "id": "codex", "title": "Codex" },
          "title": "Legacy session",
          "status": "idle",
          "created_at": "2026-12-10T08:00:00Z",
          "updated_at": "2026-12-10T08:01:00Z",
          "ext": { "aa/unread": true }
        }
        """.utf8)
        let legacySession = try JSONDecoder().decode(AAPSession.self, from: legacySessionJSON)
        #expect(legacySession.lastActorRole == nil)
        #expect(legacySession.lastActorUserID == nil)
        #expect(legacySession.lastInterruptedAt == nil)
        let legacyMerged = MergedSessionItem(aapSession: legacySession, deviceID: "dev_own")
        #expect(legacyMerged.lastActorRole == nil)
        #expect(legacyMerged.lastActorUserID == nil)
        #expect(legacyMerged.lastInterruptedAt == nil)

        // Legacy cached MergedSessionItem JSON without the 3 new optional fields
        let legacyCachedJSON = Data("""
        {
          "id": "codex:s_cache",
          "title": "Cached",
          "agent": "codex",
          "device_id": "dev_own",
          "cwd": "/repo",
          "state": "idle",
          "unread": true,
          "updated_at": "2026-12-10T08:01:00Z"
        }
        """.utf8)
        let cachedMerged = try JSONDecoder().decode(MergedSessionItem.self, from: legacyCachedJSON)
        #expect(cachedMerged.lastActorRole == nil)
        #expect(cachedMerged.lastActorUserID == nil)
        #expect(cachedMerged.lastInterruptedAt == nil)

        // New Connector ext payload
        let newSessionJSON = Data("""
        {
          "id": "codex:s_new",
          "agent": { "id": "codex", "title": "Codex" },
          "title": "Collab session",
          "status": "idle",
          "created_at": "2026-12-14T08:00:00Z",
          "updated_at": "2026-12-14T08:05:00Z",
          "ext": {
            "aa/last_actor_role": "collaborator",
            "aa/last_actor_user_id": "usr_guest_42",
            "aa/last_interrupted_at": "2026-12-14T08:04:59Z"
          }
        }
        """.utf8)
        let newSession = try JSONDecoder().decode(AAPSession.self, from: newSessionJSON)
        #expect(newSession.lastActorRole == "collaborator")
        #expect(newSession.lastActorUserID == "usr_guest_42")
        #expect(newSession.lastInterruptedAt == "2026-12-14T08:04:59Z")
        let newMerged = MergedSessionItem(aapSession: newSession, deviceID: "dev_own")
        #expect(newMerged.lastActorRole == "collaborator")
        #expect(newMerged.lastActorUserID == "usr_guest_42")
        #expect(newMerged.lastInterruptedAt == "2026-12-14T08:04:59Z")
    }

    @Test("Shared/collaborator policy silences shared devices and collaborator turns when toggle is off, keeps legacy owned devices alerting")
    func sharedAndCollaboratorNotificationFiltering() {
        let defaultPrefs = SessionNotificationPreferences(
            enabled: true,
            onApproval: true,
            onComplete: true,
            onError: true,
            notifySharedActivity: false,
            onlyWhenBackground: false
        )

        // Owned device with legacy Connector (missing ext fields) -> NOT shared activity, alerts normally.
        let legacyOwnedShared = SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: false,
            lastActorRole: nil,
            lastActorUserID: nil,
            currentUserID: "usr_me"
        )
        #expect(legacyOwnedShared == false)
        #expect(SessionNotificationPolicy.shouldDeliver(
            kind: .complete,
            prefs: defaultPrefs,
            isSharedActivity: legacyOwnedShared,
            isAppForeground: true,
            isViewingTarget: false
        ) == true)

        // Device shared WITH me (`ownership == "shared"`) -> silenced when off, delivered when on.
        let sharedDevice = SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: true,
            lastActorRole: nil,
            lastActorUserID: nil,
            currentUserID: "usr_me"
        )
        #expect(sharedDevice == true)
        #expect(SessionNotificationPolicy.shouldDeliver(
            kind: .approval,
            prefs: defaultPrefs,
            isSharedActivity: sharedDevice,
            isAppForeground: false,
            isViewingTarget: false
        ) == false)

        // Owned device triggered by collaborator role OR distinct actor user id -> silenced when off.
        #expect(SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: false,
            lastActorRole: "collaborator",
            lastActorUserID: nil,
            currentUserID: "usr_me"
        ) == true)
        #expect(SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: false,
            lastActorRole: nil,
            lastActorUserID: "usr_other",
            currentUserID: "usr_me"
        ) == true)
        #expect(SessionNotificationPolicy.isSharedActivitySession(
            isSharedDevice: false,
            lastActorRole: "owner",
            lastActorUserID: "usr_me",
            currentUserID: "usr_me"
        ) == false)

        // Badge count excludes shared device + collaborator turns when notifySharedActivity == false.
        let sessions: [MergedSessionItem] = [
            MergedSessionItem(id: "s1", title: "Own legacy", agent: "codex", deviceID: "dev_own", cwd: "/", state: "idle", unread: true, updatedAt: "2026-12-14T08:00:00Z"),
            MergedSessionItem(id: "s2", title: "Shared dev", agent: "codex", deviceID: "dev_shared", cwd: "/", state: "waiting", unread: true, updatedAt: "2026-12-14T08:00:00Z"),
            MergedSessionItem(id: "s3", title: "Collab on own", agent: "codex", deviceID: "dev_own", cwd: "/", state: "idle", unread: true, lastActorRole: "collaborator", updatedAt: "2026-12-14T08:00:00Z"),
            MergedSessionItem(id: "s4", title: "Other user on own", agent: "codex", deviceID: "dev_own", cwd: "/", state: "idle", unread: true, lastActorUserID: "usr_guest", updatedAt: "2026-12-14T08:00:00Z"),
            MergedSessionItem(id: "s5", title: "Hidden", agent: "codex", deviceID: "dev_own", cwd: "/", state: "idle", unread: true, archived: true, updatedAt: "2026-12-14T08:00:00Z"),
        ]
        #expect(SessionNotificationPolicy.computeUnreadBadgeCount(
            sessions: sessions,
            sharedDeviceIDs: ["dev_shared"],
            currentUserID: "usr_me",
            notifyEnabled: true,
            notifySharedActivity: false
        ) == 1)
        #expect(SessionNotificationPolicy.computeUnreadBadgeCount(
            sessions: sessions,
            sharedDeviceIDs: ["dev_shared"],
            currentUserID: "usr_me",
            notifyEnabled: true,
            notifySharedActivity: true
        ) == 4)
        #expect(SessionNotificationPolicy.computeUnreadBadgeCount(
            sessions: sessions,
            sharedDeviceIDs: ["dev_shared"],
            currentUserID: "usr_me",
            notifyEnabled: false,
            notifySharedActivity: true
        ) == 0)
    }

    @Test("Manual interrupt suppresses completion and error alerts within 15s, clears on send, and honors cross-device last_interrupted_at")
    func manualInterruptSuppression() {
        var tracker = SessionInterruptTracker(clock: FakeClockService())
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)

        // 1. Local Stop within 15s suppresses complete/error and consumes marker once.
        tracker.markInterrupted(deviceID: "dev_1", sessionID: "s1", now: t0)
        let hit = tracker.consumeIfRecent(deviceID: "dev_1", sessionID: "s1", now: t0.addingTimeInterval(5))
        #expect(hit == true)
        #expect(SessionNotificationPolicy.shouldSuppressManualInterrupt(kind: .complete, locallyInterrupted: hit, lastInterruptedAt: nil) == true)
        #expect(SessionNotificationPolicy.shouldSuppressManualInterrupt(kind: .error, locallyInterrupted: hit, lastInterruptedAt: nil) == true)
        #expect(SessionNotificationPolicy.shouldSuppressManualInterrupt(kind: .approval, locallyInterrupted: hit, lastInterruptedAt: nil) == false)
        // Consumed once -> second transition does not reuse stale mark.
        #expect(tracker.consumeIfRecent(deviceID: "dev_1", sessionID: "s1", now: t0.addingTimeInterval(6)) == false)

        // 2. Clear on new message send cancels suppression immediately.
        tracker.markInterrupted(deviceID: "dev_1", sessionID: "s2", now: t0)
        tracker.clear(deviceID: "dev_1", sessionID: "s2")
        #expect(tracker.consumeIfRecent(deviceID: "dev_1", sessionID: "s2", now: t0.addingTimeInterval(1)) == false)

        // 3. Expires after 15 seconds.
        tracker.markInterrupted(deviceID: "dev_1", sessionID: "s3", now: t0)
        #expect(tracker.consumeIfRecent(deviceID: "dev_1", sessionID: "s3", now: t0.addingTimeInterval(15.0)) == false)

        // 4. Cross-device remote `aa/last_interrupted_at` suppresses complete & error even without local click.
        #expect(SessionNotificationPolicy.shouldSuppressManualInterrupt(
            kind: .complete,
            locallyInterrupted: false,
            lastInterruptedAt: "2026-12-14T08:05:00Z"
        ) == true)
        #expect(SessionNotificationPolicy.shouldSuppressManualInterrupt(
            kind: .error,
            locallyInterrupted: false,
            lastInterruptedAt: "2026-12-14T08:05:00Z"
        ) == true)
        #expect(SessionNotificationPolicy.shouldSuppressManualInterrupt(
            kind: .complete,
            locallyInterrupted: false,
            lastInterruptedAt: nil
        ) == false)

        // 5. Transition detection parity.
        #expect(SessionNotificationPolicy.detectTransition(previousState: nil, nextState: "idle") == nil)
        #expect(SessionNotificationPolicy.detectTransition(previousState: "running", nextState: "idle") == .complete)
        #expect(SessionNotificationPolicy.detectTransition(previousState: "waiting", nextState: "idle") == .complete)
        #expect(SessionNotificationPolicy.detectTransition(previousState: "running", nextState: "waiting") == .approval)
        #expect(SessionNotificationPolicy.detectTransition(previousState: "running", nextState: "error") == .error)
    }
}
