import Foundation
import Testing
@testable import AAClientCore

private struct SessionMergeFixtureFile: Decodable {
    struct EventWrapper: Decodable {
        struct RawResult: Decodable {
            let device_id: String
            let status: String
            let value: DeviceSessionSlice?
        }

        let source: SessionMergeSource
        let result: RawResult
    }

    struct ExpectedDeviceState: Decodable {
        let status: String
        let stale: Bool
        let error_code: String?
    }

    struct Expected: Decodable {
        let session_order: [String]
        let device_states: [String: ExpectedDeviceState]
    }

    struct Case: Decodable {
        let name: String
        let initial_cache: [String: DeviceSessionSlice]
        let local_e2ee_devices: [String]
        let events: [EventWrapper]
        let expected: Expected
    }

    let cases: [Case]
}

private func repoRootURL() -> URL {
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
        .deletingLastPathComponent()
}

@Test func sessionMergeCrossClientVectorsAllPass() throws {
    let url = repoRootURL().appendingPathComponent("contracts/aa-v3/session-merge-vectors.json")
    let data = try Data(contentsOf: url)
    let fixtures = try JSONDecoder().decode(SessionMergeFixtureFile.self, from: data)
    #expect(fixtures.cases.count == 6)

    for testCase in fixtures.cases {
        var merger = SessionMerger(
            initialCache: testCase.initial_cache,
            localE2EEDevices: Set(testCase.local_e2ee_devices)
        )
        for ev in testCase.events {
            merger.apply(
                SessionMergeEvent(
                    source: ev.source,
                    deviceID: ev.result.device_id,
                    status: ev.result.status,
                    value: ev.result.value
                )
            )
        }
        let actualOrder = merger.mergedSessions(sortMode: .recent).map(\.id)
        #expect(actualOrder == testCase.expected.session_order, "order mismatch in \(testCase.name)")

        for (deviceID, expectedState) in testCase.expected.device_states {
            let actual = merger.deviceStates[deviceID]
            #expect(actual?.status == expectedState.status, "status mismatch for \(deviceID) in \(testCase.name)")
            #expect(actual?.stale == expectedState.stale, "stale mismatch for \(deviceID) in \(testCase.name)")
            #expect(actual?.errorCode == expectedState.error_code, "error_code mismatch for \(deviceID) in \(testCase.name)")
        }
    }
}

@Test func manualSortModeOrdersByFractionalSortKey() {
    var merger = SessionMerger()
    merger.apply(
        SessionMergeEvent(
            source: .clientTunnel,
            deviceID: "dev-1",
            status: "ok",
            value: DeviceSessionSlice(
                projects: ["/repo"],
                sessions: [
                    MergedSessionItem(id: "s-older-top", title: "A", agent: "claude", deviceID: "dev-1", cwd: "/repo", state: "idle", pinned: false, sortKey: "a0", updatedAt: "2026-12-01T08:00:00Z"),
                    MergedSessionItem(id: "s-newer-bottom", title: "B", agent: "claude", deviceID: "dev-1", cwd: "/repo", state: "idle", pinned: false, sortKey: "a5", updatedAt: "2026-12-10T10:00:00Z"),
                    MergedSessionItem(id: "s-pin-2", title: "P2", agent: "codex", deviceID: "dev-1", cwd: "/repo", state: "idle", pinned: true, sortKey: "b0", updatedAt: "2026-12-10T12:00:00Z"),
                    MergedSessionItem(id: "s-pin-1", title: "P1", agent: "codex", deviceID: "dev-1", cwd: "/repo", state: "idle", pinned: true, sortKey: "a1", updatedAt: "2026-12-01T01:00:00Z"),
                ]
            )
        )
    )

    // In recent mode: pinned sorted by sort_key ASC, unpinned sorted by updated_at DESC.
    #expect(merger.mergedSessions(sortMode: .recent).map(\.id) == ["s-pin-1", "s-pin-2", "s-newer-bottom", "s-older-top"])
    // In manual mode: both pinned and unpinned sorted by sort_key ASC.
    #expect(merger.mergedSessions(sortMode: .manual).map(\.id) == ["s-pin-1", "s-pin-2", "s-older-top", "s-newer-bottom"])
}

@Test func watchSessionsEventAppliesSnapshotUpsertDeletePrependAndTouch() {
    var merger = SessionMerger()
    let s1 = AAPSession(
        id: "claude:1",
        agent: AAPAgentRef(id: "claude"),
        title: "First",
        cwd: "/repo/a",
        status: "idle",
        createdAt: "2026-12-12T10:00:00Z",
        updatedAt: "2026-12-12T10:00:00Z"
    )
    let s2 = AAPSession(
        id: "codex:2",
        agent: AAPAgentRef(id: "codex"),
        title: "Running Task",
        cwd: "/repo/b",
        status: "running",
        createdAt: "2026-12-12T11:00:00Z",
        updatedAt: "2026-12-12T11:00:00Z",
        ext: ["aa/unread": .bool(true), "aa/pinned": .bool(true)]
    )

    // 1. Initial snapshot populates slice and marks live tunnel device.
    let snapChanged = merger.applyWatchEvent(
        deviceID: "dev-1",
        event: AAPSessionsWatchEvent(type: "sessions_snapshot", sessions: [s1])
    )
    #expect(snapChanged)
    #expect(merger.hasLiveTunnelSlice(for: "dev-1"))
    #expect(merger.mergedSessions().map(\.id) == ["claude:1"])

    // 2. Identical snapshot reports no change (avoids redundant UI redraws).
    let dupSnapChanged = merger.applyWatchEvent(
        deviceID: "dev-1",
        event: AAPSessionsWatchEvent(type: "sessions_snapshot", sessions: [s1])
    )
    #expect(!dupSnapChanged)

    // 3. Upsert new session adds it immediately with status/unread/pinned preserved.
    let upsertNew = merger.applyWatchEvent(
        deviceID: "dev-1",
        event: AAPSessionsWatchEvent(type: "session_upsert", session: s2)
    )
    #expect(upsertNew)
    let mergedAfterUpsert = merger.mergedSessions()
    #expect(mergedAfterUpsert.map(\.id) == ["codex:2", "claude:1"])
    #expect(mergedAfterUpsert.first?.state == "running")
    #expect(mergedAfterUpsert.first?.unread == true)
    #expect(mergedAfterUpsert.first?.pinned == true)

    // 4. Upsert existing session updates title & status in place.
    var s2Done = s2
    s2Done.status = "idle"
    s2Done.title = "Renamed Task"
    let upsertUpdateChanged = merger.applyWatchEvent(
        deviceID: "dev-1",
        event: AAPSessionsWatchEvent(type: "session_upsert", session: s2Done)
    )
    #expect(upsertUpdateChanged)
    #expect(merger.mergedSessions().first?.title == "Renamed Task")
    #expect(merger.mergedSessions().first?.state == "idle")

    // 5. Delete removes session.
    let deleteChanged = merger.applyWatchEvent(
        deviceID: "dev-1",
        event: AAPSessionsWatchEvent(type: "session_deleted", sessionID: "claude:1")
    )
    #expect(deleteChanged)
    #expect(merger.mergedSessions().map(\.id) == ["codex:2"])

    // 6. prependSession & touchSession update merger state consistently.
    let created = MergedSessionItem(
        id: "antigravity:3",
        title: "Brand New",
        agent: "antigravity",
        deviceID: "dev-1",
        cwd: "/repo/c",
        state: "running",
        updatedAt: "2026-12-12T12:00:00Z"
    )
    merger.prependSession(created)
    #expect(merger.mergedSessions().map(\.id) == ["codex:2", "antigravity:3"])
    merger.touchSession(deviceID: "dev-1", sessionID: "antigravity:3", updatedAt: "2026-12-12T12:05:00Z")
    #expect(merger.slices["dev-1"]?.sessions.first(where: { $0.id == "antigravity:3" })?.updatedAt == "2026-12-12T12:05:00Z")

    // 7. removeDevice clears slice and live tunnel status.
    merger.removeDevice("dev-1")
    #expect(!merger.hasLiveTunnelSlice(for: "dev-1"))
    #expect(merger.mergedSessions().isEmpty)
}
