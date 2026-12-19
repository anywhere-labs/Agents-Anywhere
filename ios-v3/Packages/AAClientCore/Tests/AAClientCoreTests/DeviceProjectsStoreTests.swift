// Unit tests verifying P2-2:
// - Explicit per-account / per-device project refresh & mutation versioning rejects stale snapshots
//   from before delete / reorder / create / update / watch events (cannot rely on `updatedAt` alone).
// - Failure rollbacks revert ONLY the specific failed mutation/project without clobbering concurrent
//   edits to other projects, other fields on the same project, or live watch updates.

import Foundation
import Testing
@testable import AAClientCore

private func makeProject(
    id: String,
    cwd: String? = nil,
    name: String,
    pinned: Bool = false,
    sortKey: String = "a0",
    archived: Bool = false,
    manual: Bool = true,
    updatedAt: String = "2026-12-19T10:00:00Z"
) -> ProjectsListResponseProjectRecord {
    ProjectsListResponseProjectRecord(
        id: id,
        cwd: cwd ?? "/repo/\(id)",
        name: name,
        pinned: pinned,
        sortKey: sortKey,
        archived: archived,
        manual: manual,
        createdAt: "2026-12-19T09:00:00Z",
        updatedAt: updatedAt
    )
}

@Suite("DeviceProjectsStore Snapshot Versioning & Narrow Rollback (P2-2)")
struct DeviceProjectsStoreTests {
    @Test("Late refresh snapshot started before delete does NOT resurrect deleted project")
    func lateRefreshDoesNotResurrectDeletedProject() {
        var store = DeviceProjectsStore()
        let p1 = makeProject(id: "p1", name: "Alpha", sortKey: "a0")
        let p2 = makeProject(id: "p2", name: "Beta", sortKey: "b0")

        // Seed initial list.
        let seedToken = store.beginRefresh(deviceID: "dev-1")
        let seeded = store.applyRefreshSnapshot(seedToken, projects: [p1, p2])
        #expect(seeded)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p1", "p2"])

        // Concurrent refresh A starts BEFORE user deletes `p1`.
        let staleRefreshA = store.beginRefresh(deviceID: "dev-1")

        // User deletes `p1` optimistically.
        let deleteToken = store.beginDelete(deviceID: "dev-1", projectID: "p1")
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p2"])

        // Refresh A returns late while delete is still in flight -> MUST be discarded.
        let appliedStaleA = store.applyRefreshSnapshot(staleRefreshA, projects: [p1, p2])
        #expect(!appliedStaleA)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p2"])

        // Refresh B starts while delete is in flight, then delete commits BEFORE Refresh B returns.
        let staleRefreshB = store.beginRefresh(deviceID: "dev-1")
        store.commitMutation(deleteToken)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p2"])

        // Refresh B returns late with pre-delete list `[p1, p2]` -> MUST be discarded!
        let appliedStaleB = store.applyRefreshSnapshot(staleRefreshB, projects: [p1, p2])
        #expect(!appliedStaleB)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p2"])

        // Post-commit Refresh C starts AFTER commit -> accepted cleanly.
        let freshRefreshC = store.beginRefresh(deviceID: "dev-1")
        let appliedFreshC = store.applyRefreshSnapshot(freshRefreshC, projects: [p2])
        #expect(appliedFreshC)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p2"])
    }

    @Test("Concurrent refresh + watch update + delete: watch update blocks stale refresh and failure rollback preserves concurrent watch edits")
    func concurrentRefreshDeleteAndWatchUpdate() {
        var store = DeviceProjectsStore()
        let p1 = makeProject(id: "p1", name: "Alpha", sortKey: "a0")
        let p2 = makeProject(id: "p2", name: "Beta", sortKey: "b0")

        let watch = store.beginWatchStream(deviceID: "dev-1")
        let snapAccepted = store.applyWatchSnapshot(watch, projects: [p1, p2])
        #expect(snapAccepted)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p1", "p2"])

        // Slow refresh starts before watch update & delete.
        let slowRefresh = store.beginRefresh(deviceID: "dev-1")

        // User starts deleting `p1`.
        let deleteP1 = store.beginDelete(deviceID: "dev-1", projectID: "p1")
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p2"])

        // Before `deleteP1` settles, another client renames `p2` and adds `p3` -> live `projects_updated` arrives.
        let p2Renamed = makeProject(id: "p2", name: "Beta Renamed", sortKey: "b0")
        let p3Added = makeProject(id: "p3", name: "Gamma", sortKey: "c0")
        let watchUpdated = store.applyWatchProjectsUpdated(watch, projects: [p1, p2Renamed, p3Added])
        #expect(watchUpdated)

        // While `deleteP1` is still in flight: `p1` stays hidden AND `p2Renamed` + `p3Added` are visible!
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p2", "p3"])
        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p2" })?.name == "Beta Renamed")

        // Slow refresh from before arrives -> rejected!
        let slowAccepted = store.applyRefreshSnapshot(slowRefresh, projects: [p1, p2])
        #expect(!slowAccepted)

        // `deleteP1` RPC FAILS -> narrow rollback restores `p1` WITHOUT wiping `p2Renamed` or `p3Added`!
        store.rollbackMutation(deleteP1)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p1", "p2", "p3"])
        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p2" })?.name == "Beta Renamed")
    }

    @Test("Failure rollback is strictly narrow across concurrent mutations to different projects and different fields")
    func narrowRollbackDoesNotClobberConcurrentMutations() {
        var store = DeviceProjectsStore()
        let p1 = makeProject(id: "p1", name: "Alpha", pinned: true, archived: false)
        let p2 = makeProject(id: "p2", name: "Beta", pinned: false, archived: false)

        let seed = store.beginRefresh(deviceID: "dev-1")
        let seeded = store.applyRefreshSnapshot(seed, projects: [p1, p2])
        #expect(seeded)

        // Concurrent mutations: hide `p1`, rename `p2`, and rename `p1`.
        let hideP1 = store.beginPatch(deviceID: "dev-1", projectID: "p1", pinned: false, archived: true)
        let renameP2 = store.beginPatch(deviceID: "dev-1", projectID: "p2", name: "Beta v2")
        let renameP1 = store.beginPatch(deviceID: "dev-1", projectID: "p1", name: "Alpha v2")

        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p1" })?.archived == true)
        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p1" })?.pinned == false)
        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p1" })?.name == "Alpha v2")
        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p2" })?.name == "Beta v2")

        // `hideP1` fails and rolls back -> ONLY `p1.archived`/`p1.pinned` revert; `p1.name` and `p2.name` survive!
        store.rollbackMutation(hideP1)
        let afterHideRollback = store.projects(for: "dev-1")!
        #expect(afterHideRollback.first(where: { $0.id == "p1" })?.archived == false)
        #expect(afterHideRollback.first(where: { $0.id == "p1" })?.pinned == true)
        #expect(afterHideRollback.first(where: { $0.id == "p1" })?.name == "Alpha v2")
        #expect(afterHideRollback.first(where: { $0.id == "p2" })?.name == "Beta v2")

        // `renameP2` and `renameP1` succeed and commit.
        store.commitMutation(renameP2)
        store.commitMutation(renameP1)
        let finalList = store.projects(for: "dev-1")!
        #expect(finalList.first(where: { $0.id == "p1" })?.name == "Alpha v2")
        #expect(finalList.first(where: { $0.id == "p2" })?.name == "Beta v2")
    }

    @Test("Reorder, create, multi-device refresh isolation, stale watch snapshot, and account reset/device clear guards")
    func reorderCreateMultiDeviceAndLifecycleGuards() {
        var store = DeviceProjectsStore()
        let d1p1 = makeProject(id: "p1", name: "One", sortKey: "a0")
        let d1p2 = makeProject(id: "p2", name: "Two", sortKey: "b0")
        let d2p1 = makeProject(id: "d2p1", name: "OtherDev", sortKey: "a0")

        let initD1 = store.beginRefresh(deviceID: "dev-1")
        let appliedInitD1 = store.applyRefreshSnapshot(initD1, projects: [d1p1, d1p2])
        #expect(appliedInitD1)

        // Multi-device refresh starts for dev-1 and dev-2.
        let batch = store.beginRefresh(deviceIDs: ["dev-1", "dev-2"])
        let watchBeforeReorder = store.beginWatchStream(deviceID: "dev-1")

        // User reorders `p2` ahead of `p1` on `dev-1` (same `updatedAt` proves we rely on version counters, not timestamps).
        let reorderToken = store.beginReorder(deviceID: "dev-1", projectID: "p2")
        let p2Reordered = makeProject(id: "p2", name: "Two", sortKey: "05")
        store.commitMutation(reorderToken, updatedRecord: p2Reordered)

        // Stale batch refresh for `dev-1` is discarded, while unaffected `dev-2` is accepted!
        let batchD1Applied = store.applyRefreshSnapshot(batch["dev-1"]!, projects: [d1p1, d1p2])
        let batchD2Applied = store.applyRefreshSnapshot(batch["dev-2"]!, projects: [d2p1])
        #expect(!batchD1Applied)
        #expect(batchD2Applied)
        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p2" })?.sortKey == "05")
        #expect(store.projects(for: "dev-2")?.map(\.id) == ["d2p1"])

        // Stale initial watch `"snapshot"` opened before reorder is also rejected.
        let staleWatchApplied = store.applyWatchSnapshot(watchBeforeReorder, projects: [d1p1, d1p2])
        #expect(!staleWatchApplied)
        #expect(store.projects(for: "dev-1")?.first(where: { $0.id == "p2" })?.sortKey == "05")

        // Create project commits cleanly and blocks an earlier refresh.
        let preCreateRefresh = store.beginRefresh(deviceID: "dev-1")
        let createToken = store.beginCreate(deviceID: "dev-1")
        let created = makeProject(id: "p3", name: "Created", sortKey: "c0")
        store.commitMutation(createToken, updatedRecord: created)
        let preCreateApplied = store.applyRefreshSnapshot(preCreateRefresh, projects: [d1p1, p2Reordered])
        #expect(!preCreateApplied)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p1", "p2", "p3"])

        // Out-of-order refreshes with no intervening mutations: newer wins, slower older is discarded.
        let rOld = store.beginRefresh(deviceID: "dev-2")
        let rNew = store.beginRefresh(deviceID: "dev-2")
        let d2p2 = makeProject(id: "d2p2", name: "Newer", sortKey: "b0")
        let rNewApplied = store.applyRefreshSnapshot(rNew, projects: [d2p1, d2p2])
        let rOldApplied = store.applyRefreshSnapshot(rOld, projects: [d2p1])
        #expect(rNewApplied)
        #expect(!rOldApplied)
        #expect(store.projects(for: "dev-2")?.map(\.id) == ["d2p1", "d2p2"])

        // `clearDevice` rejects any in-flight refresh for that device.
        let preClearRefresh = store.beginRefresh(deviceID: "dev-1")
        store.clearDevice("dev-1")
        #expect(store.projects(for: "dev-1") == nil)
        let preClearApplied = store.applyRefreshSnapshot(preClearRefresh, projects: [d1p1])
        #expect(!preClearApplied)
        #expect(store.projects(for: "dev-1") == nil)

        // `resetAll` (account switch / sign-out) bumps `accountEpoch` and rejects prior refreshes & watch events.
        let preResetRefresh = store.beginRefresh(deviceID: "dev-2")
        let preResetWatch = store.beginWatchStream(deviceID: "dev-2")
        let oldEpoch = store.accountEpoch
        store.resetAll()
        #expect(store.accountEpoch == oldEpoch + 1)
        #expect(store.allProjects().isEmpty)
        let preResetRefreshApplied = store.applyRefreshSnapshot(preResetRefresh, projects: [d2p1])
        let preResetWatchApplied = store.applyWatchProjectsUpdated(preResetWatch, projects: [d2p1])
        #expect(!preResetRefreshApplied)
        #expect(!preResetWatchApplied)
        #expect(store.projects(for: "dev-2") == nil)
    }

    @Test("Late create / update / reorder / delete mutation commits after clearDevice do NOT resurrect removed device cache (P2-5)")
    func lateMutationCommitsAfterClearDeviceNeverResurrectCache() {
        var store = DeviceProjectsStore()
        let p1 = makeProject(id: "p1", name: "Alpha", sortKey: "a0")
        let p2 = makeProject(id: "p2", name: "Beta", sortKey: "b0")

        // Seed dev-1 and dev-2.
        let seedD1 = store.beginRefresh(deviceID: "dev-1")
        let seededD1 = store.applyRefreshSnapshot(seedD1, projects: [p1, p2])
        #expect(seededD1)
        let seedD2 = store.beginRefresh(deviceID: "dev-2")
        let seededD2 = store.applyRefreshSnapshot(seedD2, projects: [p1])
        #expect(seededD2)

        // Start create, update, reorder, and delete mutations on dev-1 while device is active.
        let createToken = store.beginCreate(deviceID: "dev-1")
        let updateToken = store.beginPatch(deviceID: "dev-1", projectID: "p1", name: "Alpha Renamed")
        let reorderToken = store.beginReorder(deviceID: "dev-1", projectID: "p2")
        let deleteToken = store.beginDelete(deviceID: "dev-1", projectID: "p1")
        let watchToken = store.beginWatchStream(deviceID: "dev-1")
        let genBeforeClear = store.deviceGeneration(for: "dev-1")

        // Device dev-1 is removed / unpaired while all those RPCs are still in flight.
        store.clearDevice("dev-1")
        #expect(store.deviceGeneration(for: "dev-1") == genBeforeClear + 1)
        #expect(store.projects(for: "dev-1") == nil)
        #expect(!store.isCurrentDeviceLifecycle(createToken))
        #expect(!store.isCurrentDeviceLifecycle(watchToken))

        // Late RPCs succeed and attempt to commit -> ALL MUST be discarded with ZERO writes!
        let createdRecord = makeProject(id: "p3", name: "Gamma", sortKey: "c0")
        let updatedRecord = makeProject(id: "p1", name: "Alpha Renamed", sortKey: "a0")
        let reorderedRecord = makeProject(id: "p2", name: "Beta", sortKey: "01")

        let lateCreateCommitted = store.commitMutation(createToken, updatedRecord: createdRecord)
        #expect(!lateCreateCommitted)
        #expect(store.projects(for: "dev-1") == nil)

        let lateUpdateCommitted = store.commitMutation(updateToken, updatedRecord: updatedRecord)
        #expect(!lateUpdateCommitted)
        #expect(store.projects(for: "dev-1") == nil)

        let lateReorderCommitted = store.commitMutation(reorderToken, updatedRecord: reorderedRecord)
        #expect(!lateReorderCommitted)
        #expect(store.projects(for: "dev-1") == nil)

        let lateDeleteCommitted = store.commitMutation(deleteToken)
        #expect(!lateDeleteCommitted)
        #expect(store.projects(for: "dev-1") == nil)

        let lateRollbackApplied = store.rollbackMutation(updateToken)
        #expect(!lateRollbackApplied)
        #expect(store.projects(for: "dev-1") == nil)

        // Late watch update from before clearDevice is also rejected.
        let lateWatchApplied = store.applyWatchProjectsUpdated(watchToken, projects: [p1, p2])
        #expect(!lateWatchApplied)
        #expect(store.projects(for: "dev-1") == nil)

        // Even if dev-1 is later re-paired and seeded fresh, old-lifecycle tokens STILL cannot mutate it!
        let freshSeed = store.beginRefresh(deviceID: "dev-1")
        let freshProject = makeProject(id: "p-fresh", name: "Fresh", sortKey: "a0")
        let freshSeedApplied = store.applyRefreshSnapshot(freshSeed, projects: [freshProject])
        #expect(freshSeedApplied)
        let staleCreateAfterRepair = store.commitMutation(createToken, updatedRecord: createdRecord)
        let staleUpdateAfterRepair = store.commitMutation(updateToken, updatedRecord: updatedRecord)
        #expect(!staleCreateAfterRepair)
        #expect(!staleUpdateAfterRepair)
        #expect(store.projects(for: "dev-1")?.map(\.id) == ["p-fresh"])

        // Unaffected dev-2 stays completely intact.
        #expect(store.projects(for: "dev-2")?.map(\.id) == ["p1"])
    }
}
