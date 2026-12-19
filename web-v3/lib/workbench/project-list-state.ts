// Versioned per-(account, device) project list state reducer (P2-2).
//
// Invariants:
// - Every snapshot fetch (`refreshDeviceProjects`, `connectEncryptedDeviceInternal`) captures the
//   account scope and device snapshot/mutation versions when started; when it resolves, any
//   intervening mutation, watch snapshot, newer fetch, device removal, or account switch causes
//   the stale snapshot to be discarded instead of resurrecting deleted/renamed projects.
// - Optimistic mutations and failure rollbacks are strictly scoped to the single mutated project
//   (keyed by monotonic operation sequence), never restoring whole-array snapshots that would
//   clobber concurrent edits, additions, or deletions to other projects on the same device.
// - Never relies on wall-clock `updatedAt` timestamps to infer deletes or reorders.

import type { ProjectRecordView } from "@/lib/types/v3"
import { projectRecordsEqual } from "@/lib/workbench/device-sync"

export interface ProjectSnapshotToken {
  accountId: string
  deviceId: string
  seq: number
  startedVersion: number
  startedMutationVersion: number
}

export type ProjectMutationKind = "update" | "delete" | "reorder" | "ensure"

export interface ProjectMutationToken {
  accountId: string
  deviceId: string
  projectId: string
  kind: ProjectMutationKind
  seq: number
  previousItem: ProjectRecordView | null
  previousIndex: number
}

export interface DeviceProjectsState {
  accountId: string
  nextSeq: number
  byDevice: Record<string, ProjectRecordView[]>
  /** Highest committed version (snapshot, watch, mutation, or removal) per device. */
  versionByDevice: Record<string, number>
  /** Highest mutation version per device (bumped on local optimistic/committed mutations). */
  mutationVersionByDevice: Record<string, number>
  /** Highest mutation sequence per `${deviceId}\0${projectId}` so stale rollbacks never clobber newer edits. */
  projectMutationSeq: Record<string, number>
}

function projectKey(deviceId: string, projectId: string): string {
  return `${deviceId}\0${projectId}`
}

export function createDeviceProjectsState(accountId: string): DeviceProjectsState {
  return {
    accountId,
    nextSeq: 0,
    byDevice: {},
    versionByDevice: {},
    mutationVersionByDevice: {},
    projectMutationSeq: {},
  }
}

export function resetDeviceProjectsAccount(
  state: DeviceProjectsState,
  accountId: string
): DeviceProjectsState {
  return {
    accountId,
    nextSeq: state.nextSeq + 1,
    byDevice: {},
    versionByDevice: {},
    mutationVersionByDevice: {},
    projectMutationSeq: {},
  }
}

export function beginDeviceProjectsSnapshot(
  state: DeviceProjectsState,
  deviceId: string
): { state: DeviceProjectsState; token: ProjectSnapshotToken } {
  const seq = state.nextSeq + 1
  const token: ProjectSnapshotToken = {
    accountId: state.accountId,
    deviceId,
    seq,
    startedVersion: state.versionByDevice[deviceId] ?? 0,
    startedMutationVersion: state.mutationVersionByDevice[deviceId] ?? 0,
  }
  return {
    state: { ...state, nextSeq: seq },
    token,
  }
}

/**
 * Applies a snapshot fetched via `listProjects` ONLY if:
 * 1. The account scope still matches.
 * 2. No mutation happened on this device after the snapshot started.
 * 3. No newer snapshot, watch event, or device removal committed after the snapshot started.
 */
export function applyDeviceProjectsSnapshot(
  state: DeviceProjectsState,
  token: ProjectSnapshotToken,
  nextProjects: ProjectRecordView[]
): DeviceProjectsState {
  if (token.accountId !== state.accountId) return state
  const currentVersion = state.versionByDevice[token.deviceId] ?? 0
  const currentMutationVersion = state.mutationVersionByDevice[token.deviceId] ?? 0
  if (currentMutationVersion > token.startedMutationVersion) return state
  if (currentVersion > token.startedVersion || currentVersion > token.seq) return state

  const nextVersion = Math.max(state.nextSeq + 1, token.seq)
  const sameList = projectRecordsEqual(state.byDevice[token.deviceId], nextProjects)
  return {
    ...state,
    nextSeq: nextVersion,
    byDevice: sameList ? state.byDevice : { ...state.byDevice, [token.deviceId]: nextProjects },
    versionByDevice: { ...state.versionByDevice, [token.deviceId]: nextVersion },
  }
}

/**
 * Applies an authoritative live watch event (`snapshot` / `projects_updated`) for `deviceId`.
 * Advances `versionByDevice` so any earlier in-flight RPC snapshot is rejected when it resolves.
 */
export function applyDeviceProjectsWatchEvent(
  state: DeviceProjectsState,
  accountId: string,
  deviceId: string,
  nextProjects: ProjectRecordView[]
): DeviceProjectsState {
  if (accountId !== state.accountId) return state
  const nextVersion = state.nextSeq + 1
  const sameList = projectRecordsEqual(state.byDevice[deviceId], nextProjects)
  return {
    ...state,
    nextSeq: nextVersion,
    byDevice: sameList ? state.byDevice : { ...state.byDevice, [deviceId]: nextProjects },
    versionByDevice: { ...state.versionByDevice, [deviceId]: nextVersion },
  }
}

/**
 * Starts a scoped optimistic mutation for a single project (update / delete / reorder), returning a
 * `ProjectMutationToken` that can later be committed or rolled back without touching sibling projects.
 */
export function beginProjectMutation(
  state: DeviceProjectsState,
  deviceId: string,
  input:
    | { kind: "update"; projectId: string; patch: { name?: string; pinned?: boolean; archived?: boolean } }
    | { kind: "delete"; projectId: string }
    | { kind: "reorder"; projectId: string }
): { state: DeviceProjectsState; token: ProjectMutationToken } {
  const seq = state.nextSeq + 1
  const list = state.byDevice[deviceId] ?? []
  const previousIndex = list.findIndex((p) => p.id === input.projectId)
  const previousItem = previousIndex >= 0 ? list[previousIndex]! : null

  let nextList = list
  if (input.kind === "delete" && previousIndex >= 0) {
    nextList = list.filter((p) => p.id !== input.projectId)
  } else if (input.kind === "update" && previousItem) {
    const patched: ProjectRecordView = {
      ...previousItem,
      ...(input.patch.name !== undefined ? { name: input.patch.name } : {}),
      ...(input.patch.pinned !== undefined ? { pinned: input.patch.pinned } : {}),
      ...(input.patch.archived !== undefined ? { archived: input.patch.archived } : {}),
    }
    nextList = list.map((p) => (p.id === input.projectId ? patched : p))
  }

  const token: ProjectMutationToken = {
    accountId: state.accountId,
    deviceId,
    projectId: input.projectId,
    kind: input.kind,
    seq,
    previousItem,
    previousIndex,
  }

  return {
    state: {
      ...state,
      nextSeq: seq,
      byDevice: nextList === list ? state.byDevice : { ...state.byDevice, [deviceId]: nextList },
      versionByDevice: { ...state.versionByDevice, [deviceId]: seq },
      mutationVersionByDevice: { ...state.mutationVersionByDevice, [deviceId]: seq },
      projectMutationSeq: {
        ...state.projectMutationSeq,
        [projectKey(deviceId, input.projectId)]: seq,
      },
    },
    token,
  }
}

/**
 * Commits an authoritative mutation result (`ensure`, `update`, `reorder`, or `delete`) for a single
 * project without disturbing concurrent edits to other projects.
 */
export function commitProjectMutation(
  state: DeviceProjectsState,
  input:
    | { accountId: string; deviceId: string; kind: "ensure"; project: ProjectRecordView }
    | { token: ProjectMutationToken; project?: ProjectRecordView }
): DeviceProjectsState {
  if ("kind" in input) {
    if (input.accountId !== state.accountId) return state
    const seq = state.nextSeq + 1
    const list = state.byDevice[input.deviceId] ?? []
    const exists = list.some((p) => p.id === input.project.id)
    const nextList = exists
      ? list.map((p) => (p.id === input.project.id ? input.project : p))
      : [input.project, ...list]
    return {
      ...state,
      nextSeq: seq,
      byDevice: { ...state.byDevice, [input.deviceId]: nextList },
      versionByDevice: { ...state.versionByDevice, [input.deviceId]: seq },
      mutationVersionByDevice: { ...state.mutationVersionByDevice, [input.deviceId]: seq },
      projectMutationSeq: {
        ...state.projectMutationSeq,
        [projectKey(input.deviceId, input.project.id)]: seq,
      },
    }
  }

  const { token, project } = input
  if (token.accountId !== state.accountId) return state
  const pKey = projectKey(token.deviceId, token.projectId)
  // If a newer mutation on the SAME project superseded this one, do not overwrite it with older data.
  if ((state.projectMutationSeq[pKey] ?? 0) > token.seq) return state

  const seq = state.nextSeq + 1
  const list = state.byDevice[token.deviceId] ?? []
  let nextList = list
  if (token.kind === "delete") {
    nextList = list.filter((p) => p.id !== token.projectId)
  } else if (project) {
    const exists = list.some((p) => p.id === project.id)
    nextList = exists
      ? list.map((p) => (p.id === project.id ? project : p))
      : token.kind === "update"
        ? [project, ...list]
        : list
  }

  const unchanged = projectRecordsEqual(list, nextList)
  return {
    ...state,
    nextSeq: seq,
    byDevice: unchanged ? state.byDevice : { ...state.byDevice, [token.deviceId]: nextList },
    versionByDevice: { ...state.versionByDevice, [token.deviceId]: seq },
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [token.deviceId]: seq },
    projectMutationSeq: { ...state.projectMutationSeq, [pKey]: seq },
  }
}

/**
 * Rolls back ONLY the single mutated project on RPC failure.
 * - Never touches any other project on the device (concurrent edits to siblings survive intact).
 * - Never overwrites a newer mutation on the same project (`projectMutationSeq > token.seq`).
 */
export function rollbackProjectMutation(
  state: DeviceProjectsState,
  token: ProjectMutationToken
): DeviceProjectsState {
  if (token.accountId !== state.accountId) return state
  const pKey = projectKey(token.deviceId, token.projectId)
  if ((state.projectMutationSeq[pKey] ?? 0) > token.seq) {
    return state
  }

  const seq = state.nextSeq + 1
  const list = state.byDevice[token.deviceId] ?? []
  let nextList = list

  if (token.kind === "delete") {
    if (token.previousItem && !list.some((p) => p.id === token.projectId)) {
      const insertAt = Math.max(0, Math.min(token.previousIndex, list.length))
      nextList = [...list.slice(0, insertAt), token.previousItem, ...list.slice(insertAt)]
    }
  } else if (token.kind === "update" || token.kind === "reorder") {
    if (token.previousItem) {
      const idx = list.findIndex((p) => p.id === token.projectId)
      if (idx >= 0) {
        nextList = list.map((p) => (p.id === token.projectId ? token.previousItem! : p))
      }
    }
  }

  const unchanged = projectRecordsEqual(list, nextList)
  return {
    ...state,
    nextSeq: seq,
    byDevice: unchanged ? state.byDevice : { ...state.byDevice, [token.deviceId]: nextList },
    versionByDevice: { ...state.versionByDevice, [token.deviceId]: seq },
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [token.deviceId]: seq },
    projectMutationSeq: { ...state.projectMutationSeq, [pKey]: seq },
  }
}

export function removeDeviceProjects(
  state: DeviceProjectsState,
  deviceId: string
): DeviceProjectsState {
  const seq = state.nextSeq + 1
  const hadDevice = deviceId in state.byDevice
  let nextByDevice = state.byDevice
  if (hadDevice) {
    nextByDevice = { ...state.byDevice }
    delete nextByDevice[deviceId]
  }
  return {
    ...state,
    nextSeq: seq,
    byDevice: nextByDevice,
    versionByDevice: { ...state.versionByDevice, [deviceId]: seq },
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [deviceId]: seq },
  }
}

export function retainDeviceProjects(
  state: DeviceProjectsState,
  validIds: ReadonlySet<string>
): DeviceProjectsState {
  let removedAny = false
  const nextByDevice: Record<string, ProjectRecordView[]> = {}
  const removedIds: string[] = []
  for (const [id, list] of Object.entries(state.byDevice)) {
    if (validIds.has(id)) {
      nextByDevice[id] = list
    } else {
      removedAny = true
      removedIds.push(id)
    }
  }
  if (!removedAny) return state
  const seq = state.nextSeq + 1
  const nextVersions = { ...state.versionByDevice }
  const nextMutationVersions = { ...state.mutationVersionByDevice }
  for (const id of removedIds) {
    nextVersions[id] = seq
    nextMutationVersions[id] = seq
  }
  return {
    ...state,
    nextSeq: seq,
    byDevice: nextByDevice,
    versionByDevice: nextVersions,
    mutationVersionByDevice: nextMutationVersions,
  }
}
