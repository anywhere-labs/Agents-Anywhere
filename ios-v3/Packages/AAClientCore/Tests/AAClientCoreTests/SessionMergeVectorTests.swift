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
