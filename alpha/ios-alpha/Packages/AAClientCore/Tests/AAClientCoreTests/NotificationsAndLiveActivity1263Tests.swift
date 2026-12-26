// Comprehensive contract-vector and unit test suite for GitHub Issue #1263:
// - Loads and verifies directly against `contracts/aa-v3/notifications-and-live-activity.json`
// - `ext["aa/pending_interactions"]` parsing, per-session interaction tracking, fork/replay/interrupt rules
// - Shared `NotificationEventDedup` across local notifications, APNs `willPresent`, and Live Activity
// - 5-tier multi-session Live Activity priority, overflow, Pinned-A + B-approval `alertFocus`, non-terminal exit
// - Cloud E2EE redaction vs Local LAN-direct unredacted display separation
// - Legacy Codable backward compatibility & HTTP 404/405/422 graceful degradation
// - iOS 17.2+ ActivityKit Push-to-Start lifecycle (registration, rotation, pref sync, dismissal, sign-out)

import Foundation
import MeshCall
import os
import Testing
@testable import AAClientCore

// MARK: - SSOT Contract File Decoding (`contracts/aa-v3/notifications-and-live-activity.json`)

private struct NotificationsContractFile: Decodable {
    struct EventTypeSpec: Decodable {
        let live_activity_only: Bool
        let triggers_push_to_start: Bool
        let live_activity_phase: String
        let default_sound: Bool
    }

    struct EventTypesSection: Decodable {
        let ordered: [String]
        let live_activity_only: [String]
        let push_to_start_triggers: [String]
        let specs: [String: EventTypeSpec]
    }

    struct EventIDVector: Decodable {
        let id: String
        let kind: String
        let device_id: String
        let session_id: String
        let interaction_id: String?
        let turn_key: String?
        let event_type: String?
        let device_salt: String
        let expected_normal_event_id: String
        let expected_encrypted_event_id: String
    }

    struct EventIDRulesSection: Decodable {
        let server_ev_dedup_ttl_seconds: Int
        let legacy_server_dedup_window_seconds: Int
        let vectors: [EventIDVector]
    }

    struct DedupEventRecord: Decodable {
        let t_seconds: Double
        let device_id: String
        let session_id: String?
        let event_type: String
        let event_id: String?
        let title: String
        let body: String?
    }

    struct DedupVector: Decodable {
        let id: String
        let window_seconds: Double?
        let events: [DedupEventRecord]?
        let expected_delivered_count: Int?
        let expected_delivered_indices: [Int]?
        let sources: [String]?
        let sequence: [String]?
        let expected_alert_events: [String]?
        let expected_live_activity_events: [String]?
    }

    struct ChannelPolicyInputJSON: Decodable {
        let event_type: String
        let app_in_foreground: Bool?
        let viewing_target_session: Bool?
        let only_when_background: Bool?
        let notifications_enabled: Bool?
        let category_enabled: Bool?
        let sound_enabled: Bool?
        let question_sound_enabled: Bool?
        let has_active_live_activity: Bool?
        let live_activity_expand_enabled: Bool?
        let la_delivery_failed: Bool?
    }

    struct ChannelPolicyExpectedJSON: Decodable {
        let show_banner: Bool?
        let play_sound: Bool?
        let expand_live_activity: Bool?
        let allow_silent_status_update: Bool?
        let fallback_normal_push: Bool?
    }

    struct ChannelPolicyVector: Decodable {
        let id: String
        let input: ChannelPolicyInputJSON
        let expected: ChannelPolicyExpectedJSON
    }

    struct MultiSessionSeed: Decodable {
        let device_id: String
        let session_id: String
        let device_name: String
        let title: String
        let phase: String
        let todo_done: Int
        let todo_total: Int
        let started_at_epoch: Double
        let updated_at_epoch: Double
        let last_opened_at_epoch: Double?
        let encrypted: Bool
    }

    struct MultiSessionStepEvent: Decodable {
        let device_id: String
        let device_name: String
        let session_id: String
        let event_type: String
        let title: String?
        let detail: String?
        let todo_done: Int?
        let todo_total: Int?
        let encrypted: Bool
        let now_epoch: Double
    }

    struct ExpectedAlertFocusJSON: Decodable {
        let device_id: String
        let session_id: String?
        let event_type: String
        let encrypted: Bool
    }

    struct MultiSessionStep: Decodable {
        let event: MultiSessionStepEvent
        let expected_apns_event: String
        let expected_visible_keys: [String]
        let expected_slot0_todo_done: Int?
        let expected_slot0_todo_total: Int?
        let expected_alert_focus: ExpectedAlertFocusJSON?
        let expected_remaining_count: Int?
    }

    struct MultiSessionVector: Decodable {
        let id: String
        let pinned_device_id: String?
        let pinned_session_id: String?
        let sessions: [MultiSessionSeed]?
        let initial_sessions: [MultiSessionSeed]?
        let expected_visible_keys: [String]?
        let expected_total_active_count: Int?
        let expected_overflow_count: Int?
        let expected_alert_focus_key: String?
        let steps: [MultiSessionStep]?
    }

    struct LiveActivitySection: Decodable {
        let max_visible_rows: Int
        let max_tracked_sessions: Int
        let silent_sound: String
        let priority_tiers: [String]
        let multi_session_vectors: [MultiSessionVector]
    }

    struct E2EEInputJSON: Decodable {
        let device_id: String
        let event_type: String
        let session_id: String
        let title: String
        let detail: String
        let agent_id: String
        let agent_name: String
        let interaction_id: String
        let interaction_role: String
        let blocking: Bool
        let todo_done: Int?
        let todo_total: Int?
        let device_salt: String
        let raw_event_id: String
    }

    struct E2EEExpectedJSON: Decodable {
        let push_title: String
        let push_body: String
        let live_activity_title: String
        let event_id: String
        let deep_link_scope: String
        let forbidden_substrings: [String]
    }

    struct CollaboratorCaseJSON: Decodable {
        let actor_role: String?
        let notify_shared_activity: Bool
        let expected_allowed: Bool
    }

    struct E2EEVector: Decodable {
        let id: String
        let input: E2EEInputJSON?
        let expected: E2EEExpectedJSON?
        let cases: [CollaboratorCaseJSON]?
    }

    struct E2EERedactionSection: Decodable {
        let push_title: String
        let live_activity_title: String
        let generic_alerts: [String: String]
        let vectors: [E2EEVector]
    }

    let schema_version: Int
    let contract: String
    let event_types: EventTypesSection
    let event_id_rules: EventIDRulesSection
    let deduplication_vectors: [DedupVector]
    let channel_policy_vectors: [ChannelPolicyVector]
    let live_activity: LiveActivitySection
    let e2ee_redaction: E2EERedactionSection
}

private func repoRootURL() -> URL {
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent() // AAClientCoreTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // AAClientCore
        .deletingLastPathComponent() // Packages
        .deletingLastPathComponent() // ios-v3
        .deletingLastPathComponent() // repo root
}

private func loadContract() throws -> NotificationsContractFile {
    let url = repoRootURL().appendingPathComponent("contracts/aa-v3/notifications-and-live-activity.json")
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode(NotificationsContractFile.self, from: data)
}

// MARK: - HTTP Stub & Mock Push-to-Start Registrar

private final class Notify1263StubURLProtocol: URLProtocol, @unchecked Sendable {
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

private func readRequestBody(_ request: URLRequest) -> Data {
    if let body = request.httpBody {
        return body
    }
    guard let stream = request.httpBodyStream else { return Data() }
    stream.open()
    defer { stream.close() }
    var data = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while stream.hasBytesAvailable {
        let read = stream.read(&buffer, maxLength: buffer.count)
        if read <= 0 { break }
        data.append(buffer, count: read)
    }
    return data
}

private actor MockPushToStartRegistrar: LiveActivityPushToStartRegistrar {
    struct DeleteLACall: Equatable, Sendable {
        let activityID: String
        let dismissed: Bool
        let deviceID: String?
        let sessionID: String?
    }

    var clientIDValue = "ios-client-1"
    var putSupported = true
    var putCalls: [PutLiveActivityStartTokenRequest] = []
    var deleteStartCalls: [String] = []
    var deleteLACalls: [DeleteLACall] = []

    func setPutSupported(_ supported: Bool) {
        putSupported = supported
    }

    func clientID() async throws -> String {
        clientIDValue
    }

    func putPushToStartToken(_ payload: PutLiveActivityStartTokenRequest) async throws -> Bool {
        putCalls.append(payload)
        return putSupported
    }

    func deletePushToStartToken(clientID: String) async throws {
        deleteStartCalls.append(clientID)
    }

    func deleteLiveActivityToken(
        activityID: String,
        dismissed: Bool,
        deviceID: String?,
        sessionID: String?
    ) async throws {
        deleteLACalls.append(DeleteLACall(
            activityID: activityID,
            dismissed: dismissed,
            deviceID: deviceID,
            sessionID: sessionID
        ))
    }
}

// MARK: - Suite

@Suite("Issue #1263: Notifications, Dedup, Multi-Session Live Activity & Push-to-Start", .serialized)
struct NotificationsAndLiveActivity1263Tests {

    private func makeStubSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Notify1263StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    // MARK: 1. SSOT Contract Vectors (`contracts/aa-v3/notifications-and-live-activity.json`)

    @Test("SSOT Contract: 7 canonical event types & event_id formatting vectors match byte-for-byte")
    func ssotEventTypesAndEventIDVectors() throws {
        let contract = try loadContract()
        #expect(contract.schema_version == 1)
        #expect(contract.contract == "aa-v3/notifications-and-live-activity")

        // Verify all 7 canonical event types match enum specs.
        #expect(NotificationEventType.allCases.map(\.rawValue) == contract.event_types.ordered)
        for raw in contract.event_types.ordered {
            let ev = try #require(NotificationEventType(rawValue: raw))
            let spec = try #require(contract.event_types.specs[raw])
            #expect(ev.isLiveActivityOnly == spec.live_activity_only)
            #expect(ev.triggersPushToStart == spec.triggers_push_to_start)
            #expect(ev.liveActivityPhase.rawValue == spec.live_activity_phase)
        }
        #expect(NotificationEventType.allCases.filter(\.isLiveActivityOnly).map(\.rawValue) == contract.event_types.live_activity_only)
        #expect(NotificationEventType.allCases.filter(\.triggersPushToStart).map(\.rawValue) == contract.event_types.push_to_start_triggers)

        // Verify deterministic event_id vectors (normal + encrypted SHA-256 24-char).
        #expect(Int(NotificationEventDedup.defaultEventTTLSeconds) == contract.event_id_rules.server_ev_dedup_ttl_seconds)
        #expect(Int(NotificationEventDedup.defaultLegacyWindowSeconds) == contract.event_id_rules.legacy_server_dedup_window_seconds)
        for vec in contract.event_id_rules.vectors {
            let actualNormal: String
            if vec.kind == "interaction" {
                actualNormal = NotificationEventID.interaction(
                    deviceID: vec.device_id,
                    sessionID: vec.session_id,
                    interactionID: try #require(vec.interaction_id)
                )
            } else {
                actualNormal = NotificationEventID.turn(
                    deviceID: vec.device_id,
                    sessionID: vec.session_id,
                    turnKey: try #require(vec.turn_key),
                    eventType: try #require(vec.event_type)
                )
            }
            #expect(actualNormal == vec.expected_normal_event_id, "Vector \(vec.id) normal event_id mismatch")
            let actualEncrypted = NotificationEventID.encrypted(
                deviceSalt: vec.device_salt,
                rawEventID: actualNormal
            )
            #expect(actualEncrypted == vec.expected_encrypted_event_id, "Vector \(vec.id) encrypted event_id mismatch")
        }
    }

    @Test("SSOT Contract: All deduplication vectors (2 approvals 2s apart, 5x retransmit, legacy window, replay/fork, manual interrupt)")
    func ssotDeduplicationVectors() throws {
        let contract = try loadContract()
        let baseDate = Date(timeIntervalSince1970: 1_700_000_000)

        for vec in contract.deduplication_vectors {
            if let events = vec.events, let expectedIndices = vec.expected_delivered_indices {
                var dedup = NotificationEventDedup(
                    eventTTLSeconds: Double(contract.event_id_rules.server_ev_dedup_ttl_seconds),
                    legacyWindowSeconds: vec.window_seconds ?? 5
                )
                var delivered: [Int] = []
                for (idx, ev) in events.enumerated() {
                    let legacyKey = NotificationEventDedup.makeLegacyKey(
                        deviceID: ev.device_id,
                        sessionID: ev.session_id,
                        eventType: ev.event_type,
                        title: ev.title,
                        body: ev.body
                    )
                    if dedup.claim(
                        eventID: ev.event_id,
                        legacyKey: legacyKey,
                        now: baseDate.addingTimeInterval(ev.t_seconds)
                    ) {
                        delivered.append(idx)
                    }
                }
                #expect(delivered == expectedIndices, "Dedup vector \(vec.id) failed")
                if let expectedCount = vec.expected_delivered_count {
                    #expect(delivered.count == expectedCount)
                }
            } else if vec.id == "reconnect_replay_and_fork_inherited_interaction_suppressed" {
                // Verify snapshot hydration, reconnect replay, and forked session inheriting parent interaction emit 0 alerts.
                var tracker = SessionInteractionNotificationTracker()
                let pending = [
                    AAPPendingInteractionSummary(id: "int_old_1", role: "permission", blocking: true, title: "Old approval"),
                    AAPPendingInteractionSummary(id: "q_old_1", role: "question", blocking: false, title: "Old question"),
                ]
                let parentSession = MergedSessionItem(
                    id: "s_parent",
                    title: "Parent",
                    agent: "claude",
                    deviceID: "dev_1",
                    cwd: "/tmp",
                    state: "waiting",
                    pendingInteractions: pending,
                    updatedAt: "2026-12-19T12:00:00Z"
                )
                // 1) snapshot_hydrate -> 0 alerts
                tracker.seedSnapshot(deviceID: "dev_1", sessions: [parentSession])
                // 2) history_replay (same interaction IDs re-observed) -> 0 alerts
                let replayAlerts = tracker.evaluateUpsert(deviceID: "dev_1", session: parentSession)
                #expect(replayAlerts.count == (vec.expected_delivered_count ?? 0))
                // 3) fork_inherited -> seeded with parent's seen IDs -> 0 alerts
                let forked = MergedSessionItem(
                    id: "s_forked",
                    title: "Forked",
                    agent: "claude",
                    deviceID: "dev_1",
                    cwd: "/tmp",
                    state: "waiting",
                    pendingInteractions: pending,
                    updatedAt: "2026-12-19T12:01:00Z"
                )
                tracker.seedSession(forked, inheritedSeenIDs: tracker.seenIDs(deviceID: "dev_1", sessionID: "s_parent"))
                let forkAlerts = tracker.evaluateUpsert(deviceID: "dev_1", session: forked)
                #expect(forkAlerts.count == (vec.expected_delivered_count ?? 0))
            } else if vec.id == "manual_interrupt_suppresses_completion_and_error" {
                var interrupts = SessionInterruptTracker(clock: FakeClockService())
                interrupts.markInterrupted(deviceID: "dev_1", sessionID: "s1")
                let suppressIdle = SessionNotificationPolicy.shouldSuppressManualInterrupt(
                    kind: .complete,
                    locallyInterrupted: interrupts.isRecentlyInterrupted(deviceID: "dev_1", sessionID: "s1"),
                    lastInterruptedAt: "2026-12-19T12:00:00Z"
                )
                let suppressError = SessionNotificationPolicy.shouldSuppressManualInterrupt(
                    kind: .error,
                    locallyInterrupted: interrupts.isRecentlyInterrupted(deviceID: "dev_1", sessionID: "s1"),
                    lastInterruptedAt: "2026-12-19T12:00:00Z"
                )
                #expect(suppressIdle == true)
                #expect(suppressError == true)
                #expect(NotificationEventType.interrupted.isLiveActivityOnly == true)
            }
        }
    }

    @Test("SSOT Contract: All foreground/background channel policy vectors match 1:1")
    func ssotChannelPolicyVectors() throws {
        let contract = try loadContract()
        for vec in contract.channel_policy_vectors {
            let input = vec.input
            let expected = vec.expected
            if let failed = input.la_delivery_failed {
                let actualFallback = NotificationChannelPolicy.shouldFallbackOnLiveActivityFailure(
                    notificationsEnabled: input.notifications_enabled ?? true,
                    categoryEnabled: input.category_enabled ?? true,
                    laDeliveryFailed: failed
                )
                #expect(actualFallback == expected.fallback_normal_push, "Channel fallback vector \(vec.id) failed")
                continue
            }
            guard let appInFg = input.app_in_foreground else {
                // Server-side multi-client fanout vector (`multi_client_iphone_la_plus_ipad_android_web`)
                continue
            }
            let decision = NotificationChannelPolicy.evaluate(ChannelPolicyInput(
                eventType: input.event_type,
                appInForeground: appInFg,
                viewingTargetSession: input.viewing_target_session ?? false,
                onlyWhenBackground: input.only_when_background ?? false,
                notificationsEnabled: input.notifications_enabled ?? true,
                categoryEnabled: input.category_enabled ?? true,
                soundEnabled: input.sound_enabled ?? true,
                questionSoundEnabled: input.question_sound_enabled ?? false,
                hasActiveLiveActivity: input.has_active_live_activity ?? false,
                liveActivityExpandEnabled: input.live_activity_expand_enabled ?? false
            ))
            if let v = expected.show_banner { #expect(decision.showBanner == v, "\(vec.id) showBanner") }
            if let v = expected.play_sound { #expect(decision.playSound == v, "\(vec.id) playSound") }
            if let v = expected.expand_live_activity { #expect(decision.expandLiveActivity == v, "\(vec.id) expandLiveActivity") }
            if let v = expected.allow_silent_status_update { #expect(decision.allowSilentStatusUpdate == v, "\(vec.id) allowSilentStatusUpdate") }
            if let v = expected.fallback_normal_push { #expect(decision.fallbackNormalPush == v, "\(vec.id) fallbackNormalPush") }
        }
    }

    @Test("SSOT Contract: Multi-session 5-tier priority, Pinned-A + B-approval alertFocus, and non-terminal finish/interrupt")
    func ssotLiveActivityMultiSessionVectors() throws {
        let contract = try loadContract()
        #expect(LiveActivityArbitrator.maxVisibleSessions == contract.live_activity.max_visible_rows)
        #expect(LiveActivityArbitrator.maxTrackedSessions == contract.live_activity.max_tracked_sessions)
        #expect(LiveActivityAlertSoundName.silent == contract.live_activity.silent_sound)

        for vec in contract.live_activity.multi_session_vectors {
            let pinnedKey: String? = {
                guard let pd = vec.pinned_device_id else { return nil }
                if let ps = vec.pinned_session_id, !ps.isEmpty {
                    return "\(pd):\(ps)"
                }
                return "\(pd):encrypted"
            }()

            if vec.id == "priority_5_tiers_and_overflow_count" {
                let seeds = try #require(vec.sessions)
                let candidates = seeds.map { seed in
                    LiveActivityCandidate(
                        deviceID: seed.device_id,
                        sessionID: seed.session_id,
                        phase: LiveActivityPhase(rawValue: seed.phase) ?? .running,
                        updatedAtEpoch: seed.updated_at_epoch,
                        isForegroundObserved: false,
                        lastOpenedAtEpoch: seed.last_opened_at_epoch,
                        encrypted: seed.encrypted
                    )
                }
                let selection = LiveActivityArbitrator.selectOrdered(from: candidates, pinnedKey: pinnedKey)
                #expect(selection.ordered.map(\.key) == vec.expected_visible_keys)
                #expect(selection.totalActiveCount == vec.expected_total_active_count)
                #expect(selection.overflowCount == vec.expected_overflow_count)
                #expect(selection.alertFocusCandidate?.key == vec.expected_alert_focus_key)
            } else if let initialSeeds = vec.initial_sessions, let steps = vec.steps {
                var entries: [LiveActivityMultiSessionMerger.TrackedEntry] = initialSeeds.map { seed in
                    let item = LiveActivityPrivacy.buildSessionItem(
                        deviceID: seed.device_id,
                        deviceName: seed.device_name,
                        deviceColor: nil,
                        sessionID: seed.session_id,
                        agentID: nil,
                        agentName: nil,
                        encrypted: seed.encrypted,
                        phase: LiveActivityPhase(rawValue: seed.phase) ?? .running,
                        rawTitle: seed.title,
                        rawDetail: nil,
                        todoDone: seed.todo_done,
                        todoTotal: seed.todo_total,
                        startedAtEpoch: seed.started_at_epoch
                    )
                    return LiveActivityMultiSessionMerger.TrackedEntry(
                        item: item,
                        updatedAtEpoch: seed.updated_at_epoch,
                        lastOpenedAtEpoch: seed.last_opened_at_epoch
                    )
                }

                for (stepIdx, step) in steps.enumerated() {
                    let ev = step.event
                    let merged = LiveActivityMultiSessionMerger.applyEvent(
                        existing: entries,
                        pinnedDeviceID: vec.pinned_device_id,
                        pinnedSessionID: vec.pinned_session_id,
                        deviceID: ev.device_id,
                        deviceName: ev.device_name,
                        sessionID: ev.session_id,
                        eventType: ev.event_type,
                        title: ev.title,
                        detail: ev.detail,
                        todoDone: ev.todo_done,
                        todoTotal: ev.todo_total,
                        encrypted: ev.encrypted,
                        nowEpoch: ev.now_epoch
                    )
                    entries = merged.entries
                    let res = merged.result

                    #expect(res.apnsEvent == step.expected_apns_event, "\(vec.id) step \(stepIdx) apnsEvent")
                    #expect(res.visibleSessions.map(\.id) == step.expected_visible_keys, "\(vec.id) step \(stepIdx) visibleKeys")
                    if let expectedDone = step.expected_slot0_todo_done {
                        #expect(res.visibleSessions.first?.todoDone == expectedDone)
                    }
                    if let expectedTotal = step.expected_slot0_todo_total {
                        #expect(res.visibleSessions.first?.todoTotal == expectedTotal)
                    }
                    if let expectedRemaining = step.expected_remaining_count {
                        #expect(res.totalActiveCount == expectedRemaining)
                    }
                    if let expectedFocus = step.expected_alert_focus {
                        let focus = try #require(res.alertFocus, "\(vec.id) step \(stepIdx) expected alertFocus")
                        #expect(focus.deviceID == expectedFocus.device_id)
                        #expect(focus.sessionID == expectedFocus.session_id)
                        #expect(focus.eventType == expectedFocus.event_type)
                        #expect(focus.encrypted == expectedFocus.encrypted)

                        // Verify `SessionActivityState.effectiveTapURL` jumps directly to B while A stays pinned in slot 0!
                        let built = try #require(LiveActivityPrivacy.buildMultiSession(
                            items: res.visibleSessions,
                            totalActiveCount: res.totalActiveCount,
                            updatedAtEpoch: ev.now_epoch,
                            alertFocus: focus
                        ))
                        let tapURL = try #require(built.state.effectiveTapURL(fallback: built.context))
                        #expect(LiveActivityDeepLink.parse(tapURL) == .session(
                            deviceID: expectedFocus.device_id,
                            sessionID: try #require(expectedFocus.session_id)
                        ))
                        #expect(built.state.effectiveCompactPhase(fallback: built.context) == focus.phase)
                        #expect(built.state.sessions.first?.todoDone == step.expected_slot0_todo_done)
                        #expect(built.state.sessions.first?.todoTotal == step.expected_slot0_todo_total)
                    } else if vec.id == "pinned_a_plus_b_approval_and_resolve" {
                        #expect(res.alertFocus == nil)
                        let built = try #require(LiveActivityPrivacy.buildMultiSession(
                            items: res.visibleSessions,
                            totalActiveCount: res.totalActiveCount,
                            updatedAtEpoch: ev.now_epoch,
                            alertFocus: nil
                        ))
                        let tapURL = try #require(built.state.effectiveTapURL(fallback: built.context))
                        #expect(LiveActivityDeepLink.parse(tapURL) == .session(deviceID: "dev_1", sessionID: "s_a"))
                    }
                }
            }
        }
    }

    @Test("SSOT Contract: E2EE redaction vectors & collaborator isolation match 1:1")
    func ssotE2EERedactionAndCollaboratorVectors() throws {
        let contract = try loadContract()
        #expect(E2EENotificationRedaction.pushTitle == contract.e2ee_redaction.push_title)
        #expect(E2EENotificationRedaction.liveActivityTitle == contract.e2ee_redaction.live_activity_title)
        for (evType, expectedAlert) in contract.e2ee_redaction.generic_alerts {
            #expect(E2EENotificationRedaction.genericAlert(for: evType) == expectedAlert)
        }

        for vec in contract.e2ee_redaction.vectors {
            if let input = vec.input, let expected = vec.expected {
                let encEventID = NotificationEventID.encrypted(
                    deviceSalt: input.device_salt,
                    rawEventID: input.raw_event_id
                )
                #expect(encEventID == expected.event_id)
                #expect(E2EENotificationRedaction.genericAlert(for: input.event_type) == expected.push_body)

                let (ctx, state) = LiveActivityPrivacy.buildSanitized(
                    deviceID: input.device_id,
                    deviceName: "Work Mac",
                    deviceColor: "indigo",
                    sessionID: input.session_id,
                    agentID: input.agent_id,
                    agentName: input.agent_name,
                    encrypted: true,
                    phase: input.event_type == "question" ? .waitingQuestion : .waitingApproval,
                    rawTitle: input.title,
                    rawDetail: input.detail,
                    todoDone: input.todo_done ?? 0,
                    todoTotal: input.todo_total ?? 0,
                    startedAtEpoch: 1000,
                    updatedAtEpoch: 1010
                )
                #expect(state.title == expected.live_activity_title)
                let tapURL = try #require(state.effectiveTapURL(fallback: ctx))
                #expect(LiveActivityDeepLink.parse(tapURL) == .device(deviceID: input.device_id))

                // Verify PutLiveActivityTokenRequest & tracked sessions scrub every forbidden substring!
                let trackedPayload = LiveActivityTrackedSessionPayload(
                    deviceID: input.device_id,
                    sessionID: input.session_id,
                    deviceName: "Work Mac",
                    title: input.title,
                    detail: input.detail,
                    agentID: input.agent_id,
                    agentName: input.agent_name,
                    phase: input.event_type == "question" ? .waitingQuestion : .waitingApproval,
                    todoDone: input.todo_done ?? 0,
                    todoTotal: input.todo_total ?? 0,
                    startedAtEpoch: 1000,
                    updatedAtEpoch: 1010,
                    encrypted: true
                )
                let tokenReq = PutLiveActivityTokenRequest(
                    clientID: "c1",
                    activityID: "a1",
                    pushToken: "tok1",
                    context: ctx,
                    state: state,
                    apnsEnvironment: "sandbox",
                    pinnedDeviceID: input.device_id,
                    pinnedSessionID: input.session_id,
                    pinnedDeviceEncrypted: true,
                    sessions: [trackedPayload],
                    totalActiveCount: 1
                )
                let wireJSON = String(decoding: try JSONEncoder().encode(tokenReq), as: UTF8.self)
                for forbidden in expected.forbidden_substrings {
                    #expect(!wireJSON.contains(forbidden), "E2EE wire JSON leaked '\(forbidden)' in \(vec.id)")
                }
            } else if let collabCases = vec.cases {
                for c in collabCases {
                    let allowed = NotificationChannelPolicy.isCollaboratorEventAllowed(
                        actorRole: c.actor_role,
                        notifySharedActivity: c.notify_shared_activity
                    )
                    #expect(allowed == c.expected_allowed)
                }
            }
        }
    }

    // MARK: 2. `ext["aa/pending_interactions"]` & Per-Session Interaction Tracking

    @Test("Decodes ext[aa/pending_interactions], fires non-blocking questions while running and back-to-back distinct approvals")
    func pendingInteractionsDecodingAndConsecutiveApprovals() throws {
        let runningWithQuestionJSON = Data("""
        {
          "id": "codex:s1",
          "agent": { "id": "codex", "name": "Codex" },
          "status": "running",
          "title": "Refactor auth",
          "updated_at": "2026-12-19T12:00:00Z",
          "ext": {
            "aa/pending_interactions": [
              {
                "id": "q-1",
                "role": "question",
                "blocking": false,
                "title": "Should we keep v2 route?",
                "created_at": "2026-12-19T12:00:00Z"
              }
            ]
          }
        }
        """.utf8)
        let sessionWithQuestion = try JSONDecoder().decode(AAPSession.self, from: runningWithQuestionJSON)
        #expect(sessionWithQuestion.pendingInteractions.count == 1)
        #expect(sessionWithQuestion.pendingInteractions[0].isNonBlockingQuestion == true)
        #expect(sessionWithQuestion.pendingInteractions[0].notificationKind == .question)

        let mergedInitial = MergedSessionItem(
            id: "codex:s1",
            title: "Refactor auth",
            agent: "codex",
            deviceID: "dev_1",
            cwd: "/repo",
            state: "running",
            updatedAt: "2026-12-19T11:59:00Z"
        )
        var tracker = SessionInteractionNotificationTracker()
        tracker.seedSnapshot(deviceID: "dev_1", sessions: [mergedInitial])

        // 1) Non-blocking question arrives while session remains `running` -> emits `.question`, NOT `.approval`!
        let mergedQ = MergedSessionItem(aapSession: sessionWithQuestion, deviceID: "dev_1")
        #expect(mergedQ.hasPendingNonBlockingQuestion == true)
        #expect(mergedQ.hasBlockingPendingInteraction == false)
        let qAlerts = tracker.evaluateUpsert(deviceID: "dev_1", session: mergedQ)
        #expect(qAlerts.count == 1)
        #expect(qAlerts[0].kind == .question)
        #expect(qAlerts[0].blocking == false)
        #expect(qAlerts[0].eventID == "int:dev_1:codex:s1:q-1")
        #expect(qAlerts[0].interactionTitle == "Should we keep v2 route?")

        // 2) Same question re-delivered in subsequent upsert -> 0 alerts
        #expect(tracker.evaluateUpsert(deviceID: "dev_1", session: mergedQ).isEmpty)

        // 3) First blocking approval arrives -> emits `.approval` (`int_1`)
        let approval1 = MergedSessionItem(
            id: "codex:s1",
            title: "Refactor auth",
            agent: "codex",
            deviceID: "dev_1",
            cwd: "/repo",
            state: "waiting",
            pendingInteractions: [
                AAPPendingInteractionSummary(id: "int_1", role: "permission", blocking: true, title: "Run tests?"),
            ],
            updatedAt: "2026-12-19T12:01:00Z"
        )
        let a1Alerts = tracker.evaluateUpsert(deviceID: "dev_1", session: approval1)
        #expect(a1Alerts.count == 1)
        #expect(a1Alerts[0].kind == .approval)
        #expect(a1Alerts[0].eventID == "int:dev_1:codex:s1:int_1")

        // 4) Second blocking approval arrives back-to-back while state STAYS `"waiting"` -> MUST ALSO fire!
        let approval2 = MergedSessionItem(
            id: "codex:s1",
            title: "Refactor auth",
            agent: "codex",
            deviceID: "dev_1",
            cwd: "/repo",
            state: "waiting",
            pendingInteractions: [
                AAPPendingInteractionSummary(id: "int_2", role: "permission", blocking: true, title: "Push commit?"),
            ],
            updatedAt: "2026-12-19T12:01:02Z"
        )
        let a2Alerts = tracker.evaluateUpsert(deviceID: "dev_1", session: approval2)
        #expect(a2Alerts.count == 1)
        #expect(a2Alerts[0].kind == .approval)
        #expect(a2Alerts[0].eventID == "int:dev_1:codex:s1:int_2")

        // 5) Deleting session cleans up state so later re-appearance seeds cleanly without spurious alerts.
        tracker.removeSession(deviceID: "dev_1", sessionID: "codex:s1")
        #expect(tracker.evaluateUpsert(deviceID: "dev_1", session: approval2).isEmpty)
    }

    @Test("Legacy AAPSession without ext[aa/pending_interactions] decodes cleanly and uses state-edge approval fallback")
    func legacySessionWithoutPendingInteractionsFallback() throws {
        let legacyJSON = Data("""
        {
          "id": "claude:legacy",
          "agent": { "id": "claude", "name": "Claude Code" },
          "status": "running",
          "title": "Legacy task",
          "updated_at": "2026-12-19T12:00:00Z"
        }
        """.utf8)
        let decoded = try JSONDecoder().decode(AAPSession.self, from: legacyJSON)
        #expect(decoded.pendingInteractions.isEmpty)

        var tracker = SessionInteractionNotificationTracker()
        tracker.seedSnapshot(deviceID: "dev_legacy", sessions: [MergedSessionItem(aapSession: decoded, deviceID: "dev_legacy")])

        let waiting = MergedSessionItem(
            id: "claude:legacy",
            title: "Legacy task",
            agent: "claude",
            deviceID: "dev_legacy",
            cwd: "/tmp",
            state: "waiting",
            updatedAt: "2026-12-19T12:00:10Z"
        )
        let alerts = tracker.evaluateUpsert(deviceID: "dev_legacy", session: waiting)
        #expect(alerts.count == 1)
        #expect(alerts[0].kind == .approval)
        #expect(alerts[0].eventID == nil)
    }

    // MARK: 3. LAN Direct vs Cloud E2EE Redaction Separation & Sound Policy

    @Test("Separates Cloud E2EE redaction from unredacted Local LAN Direct display")
    func lanDirectVsCloudE2EERedactionSeparation() {
        // Cloud E2EE device: MUST redact for both server AND local display
        #expect(DeviceNotificationPrivacy.isCloudEncrypted(modeHint: "encrypted", isLanDirect: false) == true)
        #expect(DeviceNotificationPrivacy.shouldRedactForLocalDisplay(modeHint: "encrypted", isLanDirect: false) == true)
        #expect(DeviceNotificationPrivacy.shouldRedactForServer(modeHint: "encrypted", isLanDirect: false) == true)

        // LAN direct device (synthesized with modeHint == "encrypted" due to Noise_IK):
        // Local notifications & local Live Activity show real titles/details; server upload still scrubs if ever called.
        #expect(DeviceNotificationPrivacy.isCloudEncrypted(modeHint: "encrypted", isLanDirect: true) == false)
        #expect(DeviceNotificationPrivacy.shouldRedactForLocalDisplay(modeHint: "encrypted", isLanDirect: true) == false)
        #expect(DeviceNotificationPrivacy.shouldRedactForServer(modeHint: "encrypted", isLanDirect: true) == true)

        // Normal cloud device: unredacted everywhere
        #expect(DeviceNotificationPrivacy.shouldRedactForLocalDisplay(modeHint: "normal", isLanDirect: false) == false)
        #expect(DeviceNotificationPrivacy.shouldRedactForServer(modeHint: "normal", isLanDirect: false) == false)

        // LAN-only permission policy requests local authorization only (never remote APNs)
        #expect(PushPermissionPolicy.localAction(
            isWorkspaceActive: true,
            pushEnabledByUser: true,
            authorizationStatus: .notDetermined
        ) == .requestLocalAuthorizationOnly)
        #expect(PushPermissionPolicy.localAction(
            isWorkspaceActive: true,
            pushEnabledByUser: false,
            authorizationStatus: .notDetermined
        ) == .none)
    }

    @Test("LiveActivityAlertPlanner handles category disable silently, question default-silent, and exited secondary session completion")
    func liveActivityAlertPlannerSecondaryExitedAndSilentCategories() throws {
        let itemA = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d1", deviceName: "Mac", deviceColor: "indigo",
            sessionID: "sA", agentID: "claude", agentName: "Claude",
            encrypted: false, phase: .running, rawTitle: "Task A", rawDetail: nil,
            todoDone: 1, todoTotal: 3, startedAtEpoch: 100
        )
        let itemB = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d2", deviceName: "Linux", deviceColor: "teal",
            sessionID: "sB", agentID: "codex", agentName: "Codex",
            encrypted: false, phase: .running, rawTitle: "Task B", rawDetail: nil,
            todoDone: 0, todoTotal: 0, startedAtEpoch: 101
        )
        let (ctxPrev, prevState) = try #require(LiveActivityPrivacy.buildMultiSession(
            items: [itemA, itemB], totalActiveCount: 2, updatedAtEpoch: 110
        ))
        let (_, nextOnlyA) = try #require(LiveActivityPrivacy.buildMultiSession(
            items: [itemA], totalActiveCount: 1, updatedAtEpoch: 120
        ))

        let exitedB = LiveActivityExitedSession(
            deviceID: "d2", sessionID: "sB", deviceName: "Linux", title: "Task B",
            phase: .completed, encrypted: false, manuallyInterrupted: false
        )

        // 1) When notifyOnComplete == true, exiting session B produces a completion alert while A stays active!
        let completeDecision = LiveActivityAlertPlanner.evaluate(
            previousState: prevState,
            nextState: nextOnlyA,
            fallbackContext: ctxPrev,
            preferences: LiveActivityAlertPreferences(notifyOnComplete: true, soundEnabled: true),
            nowEpoch: 120,
            lastProgressAlertEpoch: nil,
            exitedSessions: [exitedB]
        )
        #expect(completeDecision?.reason == .completed)
        #expect(completeDecision?.targetSessionID == "sB")
        #expect(completeDecision?.playsDefaultSound == true)

        // 2) When notifyOnComplete == false, Live Activity updates silently (nil alert decision, no sound, no expand)!
        let disabledComplete = LiveActivityAlertPlanner.evaluate(
            previousState: prevState,
            nextState: nextOnlyA,
            fallbackContext: ctxPrev,
            preferences: LiveActivityAlertPreferences(notifyOnComplete: false, soundEnabled: true),
            nowEpoch: 120,
            lastProgressAlertEpoch: nil,
            exitedSessions: [exitedB]
        )
        #expect(disabledComplete == nil)

        // 3) Manually interrupted exited session produces 0 alerts.
        let interruptedB = LiveActivityExitedSession(
            deviceID: "d2", sessionID: "sB", deviceName: "Linux", title: "Task B",
            phase: .completed, encrypted: false, manuallyInterrupted: true
        )
        #expect(LiveActivityAlertPlanner.evaluate(
            previousState: prevState,
            nextState: nextOnlyA,
            fallbackContext: ctxPrev,
            preferences: LiveActivityAlertPreferences(notifyOnComplete: true, soundEnabled: true),
            nowEpoch: 120,
            lastProgressAlertEpoch: nil,
            exitedSessions: [interruptedB]
        ) == nil)

        // 4) Non-blocking question is silent by default (`questionSoundEnabled == false`), audible when opted in!
        let qAlert = LiveActivityExplicitInteractionAlert(
            deviceID: "d2", sessionID: "sB", deviceName: "Linux", title: "Task B",
            detail: "Pick strategy?", kind: .question, encrypted: false, eventID: "int:d2:sB:q1"
        )
        let silentQ = LiveActivityAlertPlanner.evaluate(
            previousState: prevState,
            nextState: prevState,
            fallbackContext: ctxPrev,
            preferences: LiveActivityAlertPreferences(notifyOnQuestion: true, soundEnabled: true, questionSoundEnabled: false),
            nowEpoch: 125,
            lastProgressAlertEpoch: nil,
            explicitInteractionAlerts: [qAlert]
        )
        #expect(silentQ?.reason == .waitingQuestion)
        #expect(silentQ?.playsDefaultSound == false)
        #expect(silentQ?.eventID == "int:d2:sB:q1")

        let audibleQ = LiveActivityAlertPlanner.evaluate(
            previousState: prevState,
            nextState: prevState,
            fallbackContext: ctxPrev,
            preferences: LiveActivityAlertPreferences(notifyOnQuestion: true, soundEnabled: true, questionSoundEnabled: true),
            nowEpoch: 125,
            lastProgressAlertEpoch: nil,
            explicitInteractionAlerts: [qAlert]
        )
        #expect(audibleQ?.reason == .waitingQuestion)
        #expect(audibleQ?.playsDefaultSound == true)
    }

    // MARK: 4. Legacy Codable Backward Compatibility

    @Test("Legacy Codable payloads without #1263 fields decode cleanly with safe defaults")
    func legacyCodableBackwardCompatibility() throws {
        // 1) Old SessionActivityState without `alert_focus` or `sessions`
        let oldLAStateJSON = Data("""
        {
          "phase": "running",
          "title": "Old Task",
          "detail": "Working",
          "todo_done": 1,
          "todo_total": 4,
          "started_at_epoch": 1000,
          "updated_at_epoch": 1020,
          "encrypted": false
        }
        """.utf8)
        let oldLAState = try JSONDecoder().decode(SessionActivityState.self, from: oldLAStateJSON)
        #expect(oldLAState.phase == .running)
        #expect(oldLAState.alertFocus == nil)
        #expect(oldLAState.sessions.isEmpty)

        // 2) Old PushPreferencesResponse containing only `notify_shared_activity`
        let oldPrefs = try JSONDecoder().decode(
            PushPreferencesResponse.self,
            from: Data(#"{"notify_shared_activity":true}"#.utf8)
        )
        #expect(oldPrefs.notifySharedActivity == true)
        #expect(oldPrefs.notifyOnApproval == true)
        #expect(oldPrefs.notifyOnQuestion == true)
        #expect(oldPrefs.notifyOnComplete == true)
        #expect(oldPrefs.notifyOnError == true)
        #expect(oldPrefs.notifySound == true)

        // 3) Old PushConfigResponse without `apns_live_activity_push_to_start_enabled`
        let oldConfig = try JSONDecoder().decode(
            PushConfigResponse.self,
            from: Data(#"{"ios_route":"apns","apns_live_activity_enabled":true}"#.utf8)
        )
        #expect(oldConfig.iosRoute == .apns)
        #expect(oldConfig.apnsLiveActivityEnabled == true)
        #expect(oldConfig.apnsLiveActivityPushToStartEnabled == false)

        // 4) APNs payload parsing with new fields (`aa_event_id`, `aa_silent`, `aa_actor_role`) AND legacy payload without them
        let modernAPNs: [AnyHashable: Any] = [
            "aps": ["sound": "aa-silent.caf"],
            "aa": [
                "device_id": "d1",
                "session_id": "s1",
                "event_type": "question",
                "event_id": "int:d1:s1:q9",
                "interaction_id": "q9",
                "interaction_role": "question",
                "blocking": false,
                "silent": true,
                "actor_role": "collaborator",
                "encrypted": false,
            ],
        ]
        let parsedModern = try #require(PushNotificationDestination.parse(userInfo: modernAPNs))
        #expect(parsedModern.eventType == "question")
        #expect(parsedModern.eventID == "int:d1:s1:q9")
        #expect(parsedModern.interactionID == "q9")
        #expect(parsedModern.blocking == false)
        #expect(parsedModern.isSilent == true)
        #expect(parsedModern.actorRole == "collaborator")

        let legacyAPNs: [AnyHashable: Any] = [
            "aa": ["device_id": "d1", "session_id": "s1", "event_type": "approval"],
        ]
        let parsedLegacy = try #require(PushNotificationDestination.parse(userInfo: legacyAPNs))
        #expect(parsedLegacy.eventID == nil)
        #expect(parsedLegacy.isSilent == false)
        #expect(parsedLegacy.actorRole == nil)
    }

    // MARK: 5. ControlHTTPClient Backward Compatibility & Push-to-Start Wire Contract

    @Test("ControlHTTPClient sends all #1263 wire keys and degrades cleanly on legacy 422/404 servers")
    func controlHTTPClient1263WireKeysAndLegacyFallback() async throws {
        defer { Notify1263StubURLProtocol.setHandler(nil) }
        let client = try ControlHTTPClient(
            serverURLString: "https://v3.example.com/api/control",
            httpService: URLSessionHttpService(session: makeStubSession())
        )

        // 1) PUT /push/live-activity retries stripping extended fields when old server returns 422
        let laAttemptBox = OSAllocatedUnfairLock(initialState: 0)
        Notify1263StubURLProtocol.setHandler { req in
            let attempt = laAttemptBox.withLock { count -> Int in
                count += 1
                return count
            }
            let body = try JSONSerialization.jsonObject(with: readRequestBody(req)) as? [String: Any] ?? [:]
            if attempt == 1 {
                #expect(body["expand_on_approval"] as? Bool == true)
                #expect(body["expand_on_question"] as? Bool == true)
                #expect(body["expand_on_complete"] as? Bool == false)
                #expect(body["question_sound_enabled"] as? Bool == false)
                #expect(body["notifications_enabled"] as? Bool == true)
                #expect(body["pinned_device_id"] as? String == "d1")
                #expect(body["pinned_session_id"] as? String == "s1")
                #expect((body["sessions"] as? [[String: Any]])?.count == 1)
                #expect(body["total_active_count"] as? Int == 2)
                return (422, Data(#"{"detail":"extra fields not permitted"}"#.utf8))
            }
            #expect(body["expand_on_approval"] == nil)
            #expect(body["sessions"] == nil)
            return (200, Data(#"{"ok":true,"ttl_seconds":14400}"#.utf8))
        }
        let (ctx, state) = LiveActivityPrivacy.buildSanitized(
            deviceID: "d1", deviceName: "Mac", deviceColor: "indigo",
            sessionID: "s1", agentID: "claude", agentName: "Claude",
            encrypted: false, phase: .running, rawTitle: "Build", rawDetail: nil,
            todoDone: 1, todoTotal: 2, startedAtEpoch: 1000, updatedAtEpoch: 1010
        )
        let laReq = PutLiveActivityTokenRequest(
            clientID: "c1", activityID: "act1", pushToken: "tok1",
            context: ctx, state: state, apnsEnvironment: "sandbox",
            expandOnProgress: false, expandOnAlerts: true,
            expandOnApproval: true, expandOnQuestion: true,
            expandOnComplete: false, expandOnError: true,
            alertSoundEnabled: true, questionSoundEnabled: false,
            notificationsEnabled: true,
            pinnedDeviceID: "d1", pinnedSessionID: "s1",
            sessions: [LiveActivityTrackedSessionPayload(deviceID: "d1", sessionID: "s1", deviceName: "Mac")],
            totalActiveCount: 2
        )
        let laResp = try await client.putLiveActivityToken(accessToken: "tok", payload: laReq)
        #expect(laResp.ok == true)
        #expect(laAttemptBox.withLock { $0 } == 2)

        // 2) DELETE /push/live-activity attaches dismissed=1, device_id, session_id query params
        Notify1263StubURLProtocol.setHandler { req in
            let comps = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)
            let q = Dictionary(uniqueKeysWithValues: (comps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            #expect(req.httpMethod == "DELETE")
            #expect(q["activity_id"] == "act1")
            #expect(q["dismissed"] == "1")
            #expect(q["device_id"] == "d1")
            #expect(q["session_id"] == "s1")
            return (200, Data(#"{"ok":true,"removed":true}"#.utf8))
        }
        let delResp = try await client.deleteLiveActivityToken(
            accessToken: "tok", activityID: "act1", dismissed: true, deviceID: "d1", sessionID: "s1"
        )
        #expect(delResp.removed == true)

        // 3) PUT/DELETE /push/live-activity-start-token returns nil gracefully on legacy 404
        Notify1263StubURLProtocol.setHandler { req in
            #expect(req.url?.path == "/api/control/push/live-activity-start-token")
            return (404, Data(#"{"detail":"Not Found"}"#.utf8))
        }
        let ptsReq = PutLiveActivityStartTokenRequest(
            clientID: "c1", pushToStartToken: "deadbeef", apnsEnvironment: "sandbox"
        )
        #expect(try await client.putLiveActivityStartToken(accessToken: "tok", payload: ptsReq) == nil)
        #expect(try await client.deleteLiveActivityStartToken(accessToken: "tok", clientID: "c1") == nil)

        // 4) PUT /push/token retries without extended preference fields on legacy 422
        let pushAttemptBox = OSAllocatedUnfairLock(initialState: 0)
        Notify1263StubURLProtocol.setHandler { req in
            let attempt = pushAttemptBox.withLock { c -> Int in
                c += 1
                return c
            }
            let body = try JSONSerialization.jsonObject(with: readRequestBody(req)) as? [String: Any] ?? [:]
            if attempt == 1 {
                #expect(body["notify_on_question"] as? Bool == true)
                #expect(body["notify_on_complete"] as? Bool == false)
                return (422, Data(#"{"detail":"extra fields"}"#.utf8))
            }
            #expect(body["notify_on_question"] == nil)
            return (200, Data(#"{"ok":true,"client_id":"c1","platform":"ios"}"#.utf8))
        }
        let putTokenResp = try await client.putMobilePushToken(
            accessToken: "tok",
            clientID: "c1",
            platform: "ios",
            pushToken: "apns_tok",
            label: "iPhone",
            preferences: MobilePushTokenPreferences(
                notificationsEnabled: true,
                notifyOnApproval: true,
                notifyOnQuestion: true,
                notifyOnComplete: false,
                notifyOnError: true,
                notifySound: true,
                apnsEnvironment: "sandbox"
            )
        )
        #expect(putTokenResp.ok == true)
        #expect(pushAttemptBox.withLock { $0 } == 2)

        // 5) PUT /push/preferences retries legacy `notify_shared_activity`-only payload on 422
        let prefsAttemptBox = OSAllocatedUnfairLock(initialState: 0)
        Notify1263StubURLProtocol.setHandler { req in
            let attempt = prefsAttemptBox.withLock { c -> Int in
                c += 1
                return c
            }
            let body = try JSONSerialization.jsonObject(with: readRequestBody(req)) as? [String: Any] ?? [:]
            if attempt == 1 {
                #expect(body["notify_on_question"] as? Bool == false)
                #expect(body["notify_shared_activity"] as? Bool == true)
                return (422, Data(#"{"detail":"extra fields"}"#.utf8))
            }
            #expect(body["notify_on_question"] == nil)
            #expect(body["notify_shared_activity"] as? Bool == true)
            return (200, Data(#"{"notify_shared_activity":true}"#.utf8))
        }
        let prefsResp = try await client.updatePushPreferences(
            accessToken: "tok",
            request: PutPushPreferencesRequest(notifySharedActivity: true, notifyOnQuestion: false)
        )
        #expect(prefsResp?.notifySharedActivity == true)
        #expect(prefsAttemptBox.withLock { $0 } == 2)
    }

    // MARK: 6. Push-to-Start Coordinator Lifecycle

    @Test("LiveActivityPushToStartCoordinator manages registration, rotation, pref sync, dismissal, sign-out & 404 degradation")
    func pushToStartCoordinatorLifecycle() async {
        let registrar = MockPushToStartRegistrar()
        let coordinator = LiveActivityPushToStartCoordinator(ownerScope: Scope.root("test-push-to-start-1263"), registrar: registrar)

        let baseInput = LiveActivityPushToStartSyncInput(
            isSignedIn: true,
            liveActivitiesEnabled: true,
            pushToStartEnabled: true,
            serverSupportsPushToStart: true,
            apnsEnvironment: "sandbox",
            alertPreferences: LiveActivityAlertPreferences(
                notificationsEnabled: true,
                expandOnProgress: false,
                notifyOnApproval: true,
                notifyOnQuestion: true,
                notifyOnComplete: true,
                notifyOnError: true,
                soundEnabled: true,
                questionSoundEnabled: false
            )
        )

        // 1) Register when token arrives
        _ = await coordinator.sync(input: baseInput)
        #expect(await registrar.putCalls.isEmpty)

        let s1 = await coordinator.updateToken("AABBCC11")
        #expect(s1.registeredPayload?.pushToStartToken == "aabbcc11")
        #expect(s1.registeredPayload?.expandOnQuestion == true)
        #expect(s1.registeredPayload?.questionSoundEnabled == false)
        #expect(await registrar.putCalls.count == 1)

        // 2) Duplicate sync is a no-op
        _ = await coordinator.sync(input: baseInput)
        #expect(await registrar.putCalls.count == 1)

        // 3) Preference change immediately re-syncs Push-to-Start token
        var updatedPrefsInput = baseInput
        updatedPrefsInput.alertPreferences.notifyOnComplete = false
        updatedPrefsInput.alertPreferences.questionSoundEnabled = true
        let s2 = await coordinator.sync(input: updatedPrefsInput)
        #expect(s2.registeredPayload?.expandOnComplete == false)
        #expect(s2.registeredPayload?.questionSoundEnabled == true)
        #expect(await registrar.putCalls.count == 2)

        // 4) Token rotation immediately re-uploads new token
        let s3 = await coordinator.updateToken("DDEEFF22")
        #expect(s3.registeredPayload?.pushToStartToken == "ddeeff22")
        #expect(await registrar.putCalls.count == 3)

        // 5) Dismissal reporting omits session_id on encrypted devices and includes it on normal devices
        await coordinator.reportActivityEnded(
            activityID: "act_normal", dismissed: true, deviceID: "d1", sessionID: "s1", encrypted: false
        )
        await coordinator.reportActivityEnded(
            activityID: "act_enc", dismissed: true, deviceID: "d_enc", sessionID: "secret_sid", encrypted: true
        )
        let delCalls = await registrar.deleteLACalls
        #expect(delCalls == [
            MockPushToStartRegistrar.DeleteLACall(activityID: "act_normal", dismissed: true, deviceID: "d1", sessionID: "s1"),
            MockPushToStartRegistrar.DeleteLACall(activityID: "act_enc", dismissed: true, deviceID: "d_enc", sessionID: nil),
        ])

        // 6) Disabling Push-to-Start revokes server token
        var disabledInput = updatedPrefsInput
        disabledInput.pushToStartEnabled = false
        let s4 = await coordinator.sync(input: disabledInput)
        #expect(s4.registeredPayload == nil)
        #expect(await registrar.deleteStartCalls == ["ios-client-1"])

        // 7) Legacy server returning false (HTTP 404/405) degrades cleanly without retry storms or errors
        await registrar.setPutSupported(false)
        let s5 = await coordinator.sync(input: updatedPrefsInput)
        #expect(s5.isServerEndpointUnsupported == true)
        #expect(s5.lastError == nil)
        #expect(s5.registeredPayload == nil)
        let countAfter404 = await registrar.putCalls.count
        _ = await coordinator.sync(input: updatedPrefsInput)
        #expect(await registrar.putCalls.count == countAfter404)

        // 8) Sign-out clears state cleanly
        await registrar.setPutSupported(true)
        _ = await coordinator.sync(input: updatedPrefsInput, force: true)
        #expect(await coordinator.state.registeredPayload != nil)
        await coordinator.handleSignOut()
        #expect(await coordinator.state.registeredPayload == nil)
        #expect(await registrar.deleteStartCalls.count == 2)
    }
}
