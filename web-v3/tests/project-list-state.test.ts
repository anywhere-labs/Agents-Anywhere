import { describe, expect, it } from "vitest"

import type { ProjectRecordView } from "@/lib/types/v3"
import {
  applyDeviceProjectsSnapshot,
  applyDeviceProjectsWatchEvent,
  beginDeviceProjectsSnapshot,
  beginDeviceProjectsWatch,
  beginProjectMutation,
  commitProjectMutation,
  createDeviceProjectsState,
  getDeviceProjectsGeneration,
  removeDeviceProjects,
  resetDeviceProjectsAccount,
  retainDeviceProjects,
  rollbackProjectMutation,
} from "@/lib/workbench/project-list-state"

function makeProject(
  id: string,
  name: string,
  overrides: Partial<ProjectRecordView> = {}
): ProjectRecordView {
  return {
    id,
    name,
    cwd: `/repo/${id}`,
    pinned: false,
    archived: false,
    sort_key: id,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  }
}

describe("DeviceProjectsState stale snapshot guard & scoped failure rollback (P2-2)", () => {
  it("prevents stale full refresh from resurrecting deleted project A (list A -> delete A -> watch B -> stale snapshot returns A)", () => {
    const dev = "dev-1"
    const projA = makeProject("a", "Project A")
    const projB = makeProject("b", "Project B")

    let state = createDeviceProjectsState("acct-1")

    // 1. Initial list returns [A].
    const initSnap = beginDeviceProjectsSnapshot(state, dev)
    state = applyDeviceProjectsSnapshot(initSnap.state, initSnap.token, [projA])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["a"])

    // 2. Full refresh starts in the background while [A] is still on the server.
    const staleFullRefresh = beginDeviceProjectsSnapshot(state, dev)
    state = staleFullRefresh.state

    // 3. User deletes A.
    const del = beginProjectMutation(state, dev, { kind: "delete", projectId: "a" })
    state = commitProjectMutation(del.state, { token: del.token })
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual([])

    // 4. Watch stream delivers [B].
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [projB])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["b"])

    // 5. Slow stale full refresh finally returns [A] -> MUST be ignored!
    state = applyDeviceProjectsSnapshot(state, staleFullRefresh.token, [projA])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["b"])
  })

  it("ignores stale snapshot started before a delete even when no watch event arrives", () => {
    const dev = "dev-1"
    const projA = makeProject("a", "Project A")

    let state = createDeviceProjectsState("acct-1")
    const initSnap = beginDeviceProjectsSnapshot(state, dev)
    state = applyDeviceProjectsSnapshot(initSnap.state, initSnap.token, [projA])

    const staleRefresh = beginDeviceProjectsSnapshot(state, dev)
    state = staleRefresh.state

    const del = beginProjectMutation(state, dev, { kind: "delete", projectId: "a" })
    state = commitProjectMutation(del.state, { token: del.token })
    expect(state.byDevice[dev]).toEqual([])

    // Stale snapshot resolves with [A] -> rejected because mutationVersion advanced.
    state = applyDeviceProjectsSnapshot(state, staleRefresh.token, [projA])
    expect(state.byDevice[dev]).toEqual([])
  })

  it("ignores snapshots from a previous account or for a removed device", () => {
    const dev = "dev-1"
    const projA = makeProject("a", "Project A")

    let state = createDeviceProjectsState("acct-1")
    const oldAcctSnap = beginDeviceProjectsSnapshot(state, dev)
    state = oldAcctSnap.state

    // Switch account -> old account's snapshot MUST be rejected.
    state = resetDeviceProjectsAccount(state, "acct-2")
    state = applyDeviceProjectsSnapshot(state, oldAcctSnap.token, [projA])
    expect(state.byDevice[dev]).toBeUndefined()

    // Device removed while snapshot in flight -> snapshot MUST be rejected.
    const snapBeforeRemove = beginDeviceProjectsSnapshot(state, dev)
    state = removeDeviceProjects(snapBeforeRemove.state, dev)
    state = applyDeviceProjectsSnapshot(state, snapBeforeRemove.token, [projA])
    expect(state.byDevice[dev]).toBeUndefined()
  })

  it("scopes failure rollback strictly to the failed project without clobbering concurrent edits to siblings", () => {
    const dev = "dev-1"
    const proj1 = makeProject("p1", "Alpha", { pinned: false })
    const proj2 = makeProject("p2", "Beta", { pinned: false })

    let state = createDeviceProjectsState("acct-1")
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [proj1, proj2])

    // Concurrent optimistic mutations: rename p1 AND pin+rename p2.
    const mutP1 = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Alpha Renamed" },
    })
    state = mutP1.state

    const mutP2 = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p2",
      patch: { name: "Beta Renamed", pinned: true },
    })
    state = mutP2.state

    // p2 succeeds, p3 is concurrently added.
    const committedP2 = { ...proj2, name: "Beta Renamed", pinned: true }
    state = commitProjectMutation(state, { token: mutP2.token, project: committedP2 })
    const proj3 = makeProject("p3", "Gamma")
    state = commitProjectMutation(state, {
      accountId: "acct-1",
      deviceId: dev,
      kind: "ensure",
      project: proj3,
    })

    // p1 fails -> rollback MUST revert ONLY p1 while preserving p2's committed edit AND p3!
    state = rollbackProjectMutation(state, mutP1.token)
    expect(state.byDevice[dev]?.find((p) => p.id === "p1")?.name).toBe("Alpha")
    expect(state.byDevice[dev]?.find((p) => p.id === "p2")).toEqual(committedP2)
    expect(state.byDevice[dev]?.find((p) => p.id === "p3")).toEqual(proj3)
  })

  it("scopes delete failure rollback strictly to the deleted project and never overwrites a newer edit on the same project", () => {
    const dev = "dev-1"
    const proj1 = makeProject("p1", "Alpha")
    const proj2 = makeProject("p2", "Beta")

    let state = createDeviceProjectsState("acct-1")
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [proj1, proj2])

    // Start delete p1, concurrently rename p2 and commit p2.
    const delP1 = beginProjectMutation(state, dev, { kind: "delete", projectId: "p1" })
    state = delP1.state
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["p2"])

    const updP2 = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p2",
      patch: { name: "Beta v2" },
    })
    state = commitProjectMutation(updP2.state, {
      token: updP2.token,
      project: { ...proj2, name: "Beta v2" },
    })

    // Delete p1 fails -> restores p1 without clobbering Beta v2.
    state = rollbackProjectMutation(state, delP1.token)
    expect(state.byDevice[dev]?.map((p) => [p.id, p.name])).toEqual([
      ["p1", "Alpha"],
      ["p2", "Beta v2"],
    ])

    // Overlapping mutations on SAME project p1: op1 starts, op2 starts & succeeds, then op1 fails ->
    // op1's rollback MUST NOT overwrite op2's committed name!
    const op1 = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Stale Name" },
    })
    const op2 = beginProjectMutation(op1.state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Winner Name" },
    })
    state = commitProjectMutation(op2.state, {
      token: op2.token,
      project: { ...proj1, name: "Winner Name" },
    })
    state = rollbackProjectMutation(state, op1.token)
    expect(state.byDevice[dev]?.find((p) => p.id === "p1")?.name).toBe("Winner Name")
  })

  it("accepts newer concurrent refresh B (seq 2) after earlier refresh A (seq 1) resolves first, while still rejecting stale A arriving after B (Round-2 P2-4)", () => {
    const dev = "dev-1"
    const projA = makeProject("a", "Project A")
    const projB = makeProject("b", "Project B")
    const projC = makeProject("c", "Project C")

    let state = createDeviceProjectsState("acct-1")

    // 1. Same device sends refresh A (seq 1), then refresh B (seq 2).
    const refreshA = beginDeviceProjectsSnapshot(state, dev)
    state = refreshA.state
    const refreshB = beginDeviceProjectsSnapshot(state, dev)
    state = refreshB.state

    // 2. Refresh A returns FIRST -> applies [A] WITHOUT bumping mutationVersion.
    state = applyDeviceProjectsSnapshot(state, refreshA.token, [projA])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["a"])

    // 3. Newer refresh B returns SECOND -> MUST STILL apply [A, B]!
    state = applyDeviceProjectsSnapshot(state, refreshB.token, [projA, projB])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["a", "b"])

    // 4. Reverse arrival order: refresh C (older) and refresh D (newer); D returns FIRST, then stale C -> C MUST be rejected!
    const refreshC = beginDeviceProjectsSnapshot(state, dev)
    state = refreshC.state
    const refreshD = beginDeviceProjectsSnapshot(state, dev)
    state = refreshD.state

    state = applyDeviceProjectsSnapshot(state, refreshD.token, [projA, projB, projC])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["a", "b", "c"])

    state = applyDeviceProjectsSnapshot(state, refreshC.token, [projA])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["a", "b", "c"])
  })

  it("rolls back failed optimistic rename field-by-field so concurrent watch pin on the same project is preserved (Round-2 P2-4)", () => {
    const dev = "dev-1"
    const proj1 = makeProject("p1", "Alpha", { pinned: false, archived: false })

    // Sub-case A: watch event pins p1 while preserving the optimistic name.
    let state = createDeviceProjectsState("acct-1")
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [proj1])

    const renameA = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Alpha Renamed" },
    })
    state = renameA.state
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Alpha Renamed", pinned: false })

    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [
      { ...proj1, name: "Alpha Renamed", pinned: true },
    ])
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Alpha Renamed", pinned: true })

    // Rename fails -> rollback MUST revert ONLY `name` and preserve `pinned: true`!
    state = rollbackProjectMutation(state, renameA.token)
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Alpha", pinned: true, archived: false })

    // Sub-case B: watch event pins p1 with a remote rename ("Server Name") -> failed local rename rollback MUST preserve BOTH!
    const renameB = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Local Attempt" },
    })
    state = renameB.state
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [
      { ...proj1, name: "Server Name", pinned: true },
    ])
    state = rollbackProjectMutation(state, renameB.token)
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Server Name", pinned: true })

    // Sub-case C: concurrent local rename + local pin on same project -> pin commits, rename fails -> rollback keeps `pinned: false` (committed) and reverts `name`!
    const renameC = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Will Fail" },
    })
    const pinC = beginProjectMutation(renameC.state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { pinned: false },
    })
    state = commitProjectMutation(pinC.state, {
      token: pinC.token,
      project: { ...proj1, name: "Will Fail", pinned: false },
    })
    state = rollbackProjectMutation(state, renameC.token)
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Server Name", pinned: false })
  })

  it("rejects late snapshots, watch events, and mutations from earlier account A epoch after switching A -> B -> A (Round-2 P2-4)", () => {
    const dev = "dev-1"
    const projOldA = makeProject("old-a", "Old A Project")
    const projNewA = makeProject("new-a", "Fresh A Project")

    // 1. Account A (epoch 1) starts a snapshot fetch.
    let state = createDeviceProjectsState("acct-a")
    const epoch1 = state.accountEpoch
    const staleSnapFromFirstA = beginDeviceProjectsSnapshot(state, dev)
    state = staleSnapFromFirstA.state

    // 2. Switch A -> B (epoch 2) -> back to A (epoch 3).
    state = resetDeviceProjectsAccount(state, "acct-b")
    expect(state.accountEpoch).toBe(epoch1 + 1)
    state = resetDeviceProjectsAccount(state, "acct-a")
    expect(state.accountEpoch).toBe(epoch1 + 2)
    expect(state.accountId).toBe("acct-a")

    // 3. Fresh A snapshot lands cleanly under epoch 3.
    const freshSnap = beginDeviceProjectsSnapshot(state, dev)
    state = applyDeviceProjectsSnapshot(freshSnap.state, freshSnap.token, [projNewA])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["new-a"])

    // 4. Late snapshot from first A login matches `accountId === "acct-a"` but has stale `accountEpoch` -> MUST be rejected!
    state = applyDeviceProjectsSnapshot(state, staleSnapFromFirstA.token, [projOldA])
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["new-a"])

    // 5. Late watch event and late `ensure` mutation from epoch 1 MUST ALSO be rejected!
    state = applyDeviceProjectsWatchEvent(state, "acct-a", dev, [projOldA], epoch1)
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["new-a"])

    state = commitProjectMutation(state, {
      accountId: "acct-a",
      accountEpoch: epoch1,
      deviceId: dev,
      kind: "ensure",
      project: projOldA,
    })
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["new-a"])
  })

  it("preserves newer watch fields when rename/update/reorder succeeds with a stale RPC record (Round-3 P2-2)", () => {
    const dev = "dev-1"
    const proj1 = makeProject("p1", "Alpha", {
      pinned: false,
      archived: false,
      sort_key: "a",
      updated_at: "2026-12-01T00:00:00Z",
    })

    // Case 3a: Rename in flight -> watch delivers `pinned: true` (carrying pre-rename name "Alpha"
    // and newer updated_at) -> rename RPC succeeds with stale `pinned: false` -> MUST preserve `pinned: true`!
    let state = createDeviceProjectsState("acct-1")
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [proj1])

    const rename = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Alpha Renamed" },
    })
    state = rename.state
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Alpha Renamed", pinned: false })

    // Watch delivers newer `pinned: true` and `sort_key: "m"` from another client before rename landed.
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [
      {
        ...proj1,
        name: "Alpha",
        pinned: true,
        sort_key: "m",
        updated_at: "2026-12-01T00:00:05Z",
      },
    ])
    // Optimistic name stays visible without flicker while watch's `pinned: true` lands immediately.
    expect(state.byDevice[dev]?.[0]).toMatchObject({
      name: "Alpha Renamed",
      pinned: true,
      sort_key: "m",
      updated_at: "2026-12-01T00:00:05Z",
    })

    // Rename RPC resolves with a STALE full record (`pinned: false`, `sort_key: "a"`, older `updated_at`).
    state = commitProjectMutation(state, {
      token: rename.token,
      project: {
        ...proj1,
        name: "Alpha Renamed",
        pinned: false,
        archived: false,
        sort_key: "a",
        manual: true,
        updated_at: "2026-12-01T00:00:02Z",
      },
    })
    expect(state.byDevice[dev]?.[0]).toMatchObject({
      name: "Alpha Renamed",
      pinned: true,
      archived: false,
      sort_key: "m",
      manual: true,
      updated_at: "2026-12-01T00:00:05Z",
    })

    // Case 3b: Watch delivers a newer remote rename ("Remote Winner") AND `archived: true` while
    // a local rename ("Local Stale") is in flight -> stale local rename success MUST NOT overwrite either!
    const staleRename = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Local Stale" },
    })
    state = staleRename.state
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [
      {
        ...state.byDevice[dev]![0]!,
        name: "Remote Winner",
        archived: true,
        updated_at: "2026-12-01T00:00:10Z",
      },
    ])
    state = commitProjectMutation(state, {
      token: staleRename.token,
      project: {
        ...proj1,
        name: "Local Stale",
        pinned: false,
        archived: false,
        updated_at: "2026-12-01T00:00:06Z",
      },
    })
    expect(state.byDevice[dev]?.[0]).toMatchObject({
      name: "Remote Winner",
      pinned: true,
      archived: true,
      updated_at: "2026-12-01T00:00:10Z",
    })

    // Case 3c: Reorder succeeds with stale `name`/`pinned` after watch updated them -> ONLY `sort_key` applies!
    const reorder = beginProjectMutation(state, dev, { kind: "reorder", projectId: "p1" })
    state = reorder.state
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [
      {
        ...state.byDevice[dev]![0]!,
        name: "Watch Name After Reorder Start",
        pinned: false,
        updated_at: "2026-12-01T00:00:12Z",
      },
    ])
    state = commitProjectMutation(state, {
      token: reorder.token,
      project: {
        ...proj1,
        name: "Very Stale Name",
        pinned: true,
        archived: false,
        sort_key: "z-reordered",
        manual: true,
        updated_at: "2026-12-01T00:00:11Z",
      },
    })
    expect(state.byDevice[dev]?.[0]).toMatchObject({
      name: "Watch Name After Reorder Start",
      pinned: false,
      archived: true,
      sort_key: "z-reordered",
      updated_at: "2026-12-01T00:00:12Z",
    })

    // Case 3d: Watch removes a project while rename is in flight -> late rename commit MUST NOT resurrect it!
    const renameBeforeRemoteDelete = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Ghost" },
    })
    state = applyDeviceProjectsWatchEvent(renameBeforeRemoteDelete.state, "acct-1", dev, [])
    expect(state.byDevice[dev]).toEqual([])
    state = commitProjectMutation(state, {
      token: renameBeforeRemoteDelete.token,
      project: { ...proj1, name: "Ghost" },
    })
    expect(state.byDevice[dev]).toEqual([])

    // Case 3e: Chained sequential renames ("Alpha" -> "First" -> "Second") + watch echoing "First" & `pinned: true`
    // while "Second" is still in flight -> "Second" commit MUST still win and preserve `pinned: true`!
    const chainedProj = makeProject("p-chain", "Alpha", { pinned: false })
    state = applyDeviceProjectsWatchEvent(state, "acct-1", dev, [chainedProj])
    const rename1 = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p-chain",
      patch: { name: "First" },
    })
    const rename2 = beginProjectMutation(rename1.state, dev, {
      kind: "update",
      projectId: "p-chain",
      patch: { name: "Second" },
    })
    state = applyDeviceProjectsWatchEvent(rename2.state, "acct-1", dev, [
      { ...chainedProj, name: "First", pinned: true },
    ])
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Second", pinned: true })
    state = commitProjectMutation(state, {
      token: rename2.token,
      project: { ...chainedProj, name: "Second", pinned: false, manual: true },
    })
    expect(state.byDevice[dev]?.[0]).toMatchObject({ name: "Second", pinned: true, manual: true })
  })

  it("drops late update/ensure successes and late delete rollbacks after device removal without resurrecting projects (Round-3 P2-2)", () => {
    const dev = "dev-removed"
    const devOther = "dev-alive"
    const proj1 = makeProject("p1", "Alpha")
    const proj2 = makeProject("p2", "Beta")
    const projOther = makeProject("p-other", "Other Device")

    let state = createDeviceProjectsState("acct-1")
    const watchBeforeRemove = beginDeviceProjectsWatch(state, dev)
    state = applyDeviceProjectsWatchEvent(
      watchBeforeRemove.state,
      "acct-1",
      dev,
      [proj1, proj2],
      watchBeforeRemove.token.accountEpoch,
      watchBeforeRemove.token.deviceGeneration
    )
    state = applyDeviceProjectsWatchEvent(state, "acct-1", devOther, [projOther])
    const genBefore = getDeviceProjectsGeneration(state, dev)

    // Scenario 4: Device removed while `update` and `ensure` are in flight -> BOTH succeed late -> MUST NOT resurrect!
    const inflightUpdate = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p1",
      patch: { name: "Alpha Updated Late" },
    })
    const inflightEnsure = beginProjectMutation(inflightUpdate.state, dev, { kind: "ensure" })

    // Scenario 5: Device removed while `delete` is in flight -> delete fails -> rollback MUST NOT resurrect!
    const inflightDelete = beginProjectMutation(inflightEnsure.state, dev, {
      kind: "delete",
      projectId: "p2",
    })
    state = inflightDelete.state
    expect(state.byDevice[dev]?.map((p) => p.id)).toEqual(["p1"])

    // Remove the device -> generation bumps and projects are cleared.
    state = removeDeviceProjects(state, dev)
    expect(state.byDevice[dev]).toBeUndefined()
    expect(getDeviceProjectsGeneration(state, dev)).toBe(genBefore + 1)

    // Late update success MUST be dropped (not re-inserted).
    state = commitProjectMutation(state, {
      token: inflightUpdate.token,
      project: { ...proj1, name: "Alpha Updated Late" },
    })
    expect(state.byDevice[dev]).toBeUndefined()

    // Late ensure success MUST be dropped (not re-inserted).
    state = commitProjectMutation(state, {
      token: inflightEnsure.token,
      project: makeProject("p3", "Created Late"),
    })
    expect(state.byDevice[dev]).toBeUndefined()

    // Late delete failure rollback MUST be dropped (not resurrected).
    state = rollbackProjectMutation(state, inflightDelete.token)
    expect(state.byDevice[dev]).toBeUndefined()

    // Late watch event from the pre-removal watch stream MUST also be dropped.
    state = applyDeviceProjectsWatchEvent(
      state,
      "acct-1",
      dev,
      [proj1, proj2],
      watchBeforeRemove.token.accountEpoch,
      watchBeforeRemove.token.deviceGeneration
    )
    expect(state.byDevice[dev]).toBeUndefined()

    // Sibling device remains completely untouched.
    expect(state.byDevice[devOther]).toEqual([projOther])

    // Same device re-added/reconnected under the new generation: fresh snapshot applies cleanly,
    // and pre-removal tokens STILL cannot touch or resurrect old projects!
    const freshSnap = beginDeviceProjectsSnapshot(state, dev)
    const projFresh = makeProject("p-fresh", "Fresh After Reconnect")
    state = applyDeviceProjectsSnapshot(freshSnap.state, freshSnap.token, [projFresh])
    expect(state.byDevice[dev]).toEqual([projFresh])

    state = commitProjectMutation(state, {
      token: inflightUpdate.token,
      project: { ...proj1, name: "Alpha Updated Late" },
    })
    state = rollbackProjectMutation(state, inflightDelete.token)
    expect(state.byDevice[dev]).toEqual([projFresh])

    // Also verify `retainDeviceProjects` guards in-flight update & delete-rollback even when `byDevice` is pruned.
    const updBeforeRetain = beginProjectMutation(state, dev, {
      kind: "update",
      projectId: "p-fresh",
      patch: { pinned: true },
    })
    const delBeforeRetain = beginProjectMutation(updBeforeRetain.state, dev, {
      kind: "delete",
      projectId: "p-fresh",
    })
    state = retainDeviceProjects(delBeforeRetain.state, new Set([devOther]))
    expect(state.byDevice[dev]).toBeUndefined()

    state = commitProjectMutation(state, {
      token: updBeforeRetain.token,
      project: { ...projFresh, pinned: true },
    })
    state = rollbackProjectMutation(state, delBeforeRetain.token)
    expect(state.byDevice[dev]).toBeUndefined()
    expect(state.byDevice[devOther]).toEqual([projOther])
  })

  it("bumps accountEpoch on sign-out reset while optionally preserving local device cache and rejecting pre-sign-out mutations", () => {
    const localDev = "dev-local"
    const cloudDev = "dev-cloud"
    const localProj = makeProject("lp1", "Local Repo")
    const cloudProj = makeProject("cp1", "Cloud Repo")

    let state = createDeviceProjectsState("acct-cloud")
    state = applyDeviceProjectsWatchEvent(state, "acct-cloud", localDev, [localProj])
    state = applyDeviceProjectsWatchEvent(state, "acct-cloud", cloudDev, [cloudProj])

    const preSignOutLocalDel = beginProjectMutation(state, localDev, {
      kind: "delete",
      projectId: "lp1",
    })
    const preSignOutCloudUpd = beginProjectMutation(preSignOutLocalDel.state, cloudDev, {
      kind: "update",
      projectId: "cp1",
      patch: { name: "Cloud Late" },
    })
    // Re-seed local project so we can observe preserveDeviceId carrying it across epoch reset.
    state = applyDeviceProjectsWatchEvent(preSignOutCloudUpd.state, "acct-cloud", localDev, [localProj])

    state = resetDeviceProjectsAccount(state, "local::offline", { preserveDeviceId: localDev })
    expect(state.byDevice[localDev]).toEqual([localProj])
    expect(state.byDevice[cloudDev]).toBeUndefined()

    // Pre-sign-out mutations for BOTH devices are rejected by the bumped accountEpoch.
    state = commitProjectMutation(state, {
      token: preSignOutCloudUpd.token,
      project: { ...cloudProj, name: "Cloud Late" },
    })
    state = commitProjectMutation(state, { token: preSignOutLocalDel.token })
    expect(state.byDevice[cloudDev]).toBeUndefined()
    expect(state.byDevice[localDev]).toEqual([localProj])
  })
})
