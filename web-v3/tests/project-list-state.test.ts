import { describe, expect, it } from "vitest"

import type { ProjectRecordView } from "@/lib/types/v3"
import {
  applyDeviceProjectsSnapshot,
  applyDeviceProjectsWatchEvent,
  beginDeviceProjectsSnapshot,
  beginProjectMutation,
  commitProjectMutation,
  createDeviceProjectsState,
  removeDeviceProjects,
  resetDeviceProjectsAccount,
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
})
