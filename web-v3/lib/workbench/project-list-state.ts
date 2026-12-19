// Versioned per-(account, device) project list state reducer (P2-2 / Round-2 P2-4).
//
// Invariants:
// - Every account scope carries a monotonic `accountEpoch` incremented on every account switch/reset,
//   so `A -> B -> A` switches always reject late snapshots or mutations from the earlier `A` login.
// - Snapshot freshness separates `latestAppliedSnapshotSeqByDevice` (monotonic request sequence) from
//   `mutationVersionByDevice` (bumped ONLY by local mutations, authoritative watch events, and device
//   removals — never by snapshot apply). Two concurrent refreshes A (seq 1) and B (seq 2) both apply
//   in order when A finishes first and B finishes second, while stale A arriving after B is rejected.
// - Optimistic update rollbacks are strictly field-scoped to the exact fields touched by the failed
//   mutation, patching them back onto the live record so concurrent watch events or disjoint edits
//   (e.g. pinning a project while a rename is in flight) are never clobbered.
// - Never relies on wall-clock `updatedAt` timestamps to infer deletes or reorders.

import type { ProjectRecordView } from "@/lib/types/v3"
import { projectRecordsEqual } from "@/lib/workbench/device-sync"

export type ProjectMutableField = "name" | "pinned" | "archived"

const PROJECT_MUTABLE_FIELDS: readonly ProjectMutableField[] = ["name", "pinned", "archived"]

export interface ProjectUpdatePatch {
  name?: string
  pinned?: boolean
  archived?: boolean
}

export interface ProjectSnapshotToken {
  accountId: string
  accountEpoch: number
  deviceId: string
  requestSeq: number
  baseMutationVersion: number
}

export type ProjectMutationKind = "update" | "delete" | "reorder" | "ensure"

export interface ProjectMutationToken {
  accountId: string
  accountEpoch: number
  deviceId: string
  projectId: string
  kind: ProjectMutationKind
  seq: number
  previousItem: ProjectRecordView | null
  previousIndex: number
  /** For `kind === "update"`: pre-mutation values of ONLY the fields patched by this mutation. */
  previousFields?: Partial<Pick<ProjectRecordView, ProjectMutableField>>
  /** For `kind === "update"`: exact optimistic patch values applied when this mutation started. */
  appliedPatch?: ProjectUpdatePatch
}

export interface DeviceProjectsState {
  accountId: string
  /** Monotonic integer incremented on every `resetDeviceProjectsAccount` call. */
  accountEpoch: number
  nextSeq: number
  byDevice: Record<string, ProjectRecordView[]>
  /** Highest applied snapshot `requestSeq` per device (never bumped by mutations). */
  latestAppliedSnapshotSeqByDevice: Record<string, number>
  /** Highest mutation/watch/removal version per device (NEVER bumped by snapshot apply). */
  mutationVersionByDevice: Record<string, number>
  /** Highest whole-project (`delete`/`ensure`/`reorder`) sequence per `${deviceId}\0${projectId}`. */
  projectMutationSeq: Record<string, number>
  /** Highest per-field sequence per `${deviceId}\0${projectId}\0${field}`. */
  projectFieldMutationSeq: Record<string, number>
}

function projectKey(deviceId: string, projectId: string): string {
  return `${deviceId}\0${projectId}`
}

function projectFieldKey(deviceId: string, projectId: string, field: ProjectMutableField): string {
  return `${deviceId}\0${projectId}\0${field}`
}

function setAllFieldSeqs(
  map: Record<string, number>,
  deviceId: string,
  projectId: string,
  seq: number
): Record<string, number> {
  const next = { ...map }
  for (const field of PROJECT_MUTABLE_FIELDS) {
    next[projectFieldKey(deviceId, projectId, field)] = seq
  }
  return next
}

export function createDeviceProjectsState(accountId: string): DeviceProjectsState {
  return {
    accountId,
    accountEpoch: 1,
    nextSeq: 0,
    byDevice: {},
    latestAppliedSnapshotSeqByDevice: {},
    mutationVersionByDevice: {},
    projectMutationSeq: {},
    projectFieldMutationSeq: {},
  }
}

export function resetDeviceProjectsAccount(
  state: DeviceProjectsState,
  accountId: string
): DeviceProjectsState {
  return {
    accountId,
    accountEpoch: state.accountEpoch + 1,
    nextSeq: state.nextSeq + 1,
    byDevice: {},
    latestAppliedSnapshotSeqByDevice: {},
    mutationVersionByDevice: {},
    projectMutationSeq: {},
    projectFieldMutationSeq: {},
  }
}

export function beginDeviceProjectsSnapshot(
  state: DeviceProjectsState,
  deviceId: string
): { state: DeviceProjectsState; token: ProjectSnapshotToken } {
  const requestSeq = state.nextSeq + 1
  const token: ProjectSnapshotToken = {
    accountId: state.accountId,
    accountEpoch: state.accountEpoch,
    deviceId,
    requestSeq,
    baseMutationVersion: state.mutationVersionByDevice[deviceId] ?? 0,
  }
  return {
    state: { ...state, nextSeq: requestSeq },
    token,
  }
}

/**
 * Applies a snapshot fetched via `listProjects` ONLY if:
 * 1. The account scope and monotonic `accountEpoch` still match.
 * 2. No mutation, authoritative watch event, or device removal happened since the snapshot started
 *    (`token.baseMutationVersion === currentMutationVersion`).
 * 3. No newer snapshot request has already been applied (`token.requestSeq >= latestAppliedSnapshotSeq`).
 *
 * Crucially, applying a snapshot advances `latestAppliedSnapshotSeqByDevice` WITHOUT bumping
 * `mutationVersionByDevice`, so a newer concurrent refresh B (seq 2) still applies cleanly after
 * an earlier refresh A (seq 1) resolves first.
 */
export function applyDeviceProjectsSnapshot(
  state: DeviceProjectsState,
  token: ProjectSnapshotToken,
  nextProjects: ProjectRecordView[]
): DeviceProjectsState {
  if (token.accountId !== state.accountId || token.accountEpoch !== state.accountEpoch) {
    return state
  }
  const currentMutationVersion = state.mutationVersionByDevice[token.deviceId] ?? 0
  if (token.baseMutationVersion !== currentMutationVersion) return state
  const latestAppliedSeq = state.latestAppliedSnapshotSeqByDevice[token.deviceId] ?? 0
  if (token.requestSeq < latestAppliedSeq) return state

  const sameList = projectRecordsEqual(state.byDevice[token.deviceId], nextProjects)
  return {
    ...state,
    byDevice: sameList ? state.byDevice : { ...state.byDevice, [token.deviceId]: nextProjects },
    latestAppliedSnapshotSeqByDevice: {
      ...state.latestAppliedSnapshotSeqByDevice,
      [token.deviceId]: token.requestSeq,
    },
  }
}

/**
 * Applies an authoritative live watch event (`snapshot` / `projects_updated`) for `deviceId`.
 * Advances `mutationVersionByDevice` so any earlier in-flight RPC snapshot is rejected when it resolves.
 */
export function applyDeviceProjectsWatchEvent(
  state: DeviceProjectsState,
  accountId: string,
  deviceId: string,
  nextProjects: ProjectRecordView[],
  accountEpoch?: number
): DeviceProjectsState {
  if (accountId !== state.accountId) return state
  if (accountEpoch !== undefined && accountEpoch !== state.accountEpoch) return state
  const nextVersion = state.nextSeq + 1
  const sameList = projectRecordsEqual(state.byDevice[deviceId], nextProjects)
  return {
    ...state,
    nextSeq: nextVersion,
    byDevice: sameList ? state.byDevice : { ...state.byDevice, [deviceId]: nextProjects },
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [deviceId]: nextVersion },
  }
}

/**
 * Starts a scoped optimistic mutation for a single project (update / delete / reorder), returning a
 * `ProjectMutationToken` that can later be committed or rolled back without touching sibling projects
 * or unrelated fields on the same project.
 */
export function beginProjectMutation(
  state: DeviceProjectsState,
  deviceId: string,
  input:
    | { kind: "update"; projectId: string; patch: ProjectUpdatePatch }
    | { kind: "delete"; projectId: string }
    | { kind: "reorder"; projectId: string }
): { state: DeviceProjectsState; token: ProjectMutationToken } {
  const seq = state.nextSeq + 1
  const list = state.byDevice[deviceId] ?? []
  const previousIndex = list.findIndex((p) => p.id === input.projectId)
  const previousItem = previousIndex >= 0 ? list[previousIndex]! : null

  let nextList = list
  let previousFields: Partial<Pick<ProjectRecordView, ProjectMutableField>> | undefined
  let appliedPatch: ProjectUpdatePatch | undefined
  let nextProjectMutationSeq = state.projectMutationSeq
  let nextFieldMutationSeq = state.projectFieldMutationSeq
  const pKey = projectKey(deviceId, input.projectId)

  if (input.kind === "delete") {
    if (previousIndex >= 0) {
      nextList = list.filter((p) => p.id !== input.projectId)
    }
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
    nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, deviceId, input.projectId, seq)
  } else if (input.kind === "reorder") {
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
  } else if (input.kind === "update") {
    const prevFields: Partial<Pick<ProjectRecordView, ProjectMutableField>> = {}
    const patchValues: ProjectUpdatePatch = {}
    const fieldSeqCopy = { ...state.projectFieldMutationSeq }
    let hasTouchedField = false
    for (const field of PROJECT_MUTABLE_FIELDS) {
      const nextVal = input.patch[field]
      if (nextVal !== undefined) {
        hasTouchedField = true
        ;(patchValues as Record<string, unknown>)[field] = nextVal
        if (previousItem) {
          ;(prevFields as Record<string, unknown>)[field] = previousItem[field]
        }
        fieldSeqCopy[projectFieldKey(deviceId, input.projectId, field)] = seq
      }
    }
    if (hasTouchedField) {
      previousFields = prevFields
      appliedPatch = patchValues
      nextFieldMutationSeq = fieldSeqCopy
    }
    if (previousItem && hasTouchedField) {
      const patched: ProjectRecordView = {
        ...previousItem,
        ...patchValues,
      }
      nextList = list.map((p) => (p.id === input.projectId ? patched : p))
    }
  }

  const token: ProjectMutationToken = {
    accountId: state.accountId,
    accountEpoch: state.accountEpoch,
    deviceId,
    projectId: input.projectId,
    kind: input.kind,
    seq,
    previousItem,
    previousIndex,
    ...(previousFields !== undefined ? { previousFields } : {}),
    ...(appliedPatch !== undefined ? { appliedPatch } : {}),
  }

  return {
    state: {
      ...state,
      nextSeq: seq,
      byDevice: nextList === list ? state.byDevice : { ...state.byDevice, [deviceId]: nextList },
      mutationVersionByDevice: { ...state.mutationVersionByDevice, [deviceId]: seq },
      projectMutationSeq: nextProjectMutationSeq,
      projectFieldMutationSeq: nextFieldMutationSeq,
    },
    token,
  }
}

/**
 * Commits an authoritative mutation result (`ensure`, `update`, `reorder`, or `delete`) for a single
 * project without disturbing concurrent edits to other projects or newer edits on disjoint fields.
 */
export function commitProjectMutation(
  state: DeviceProjectsState,
  input:
    | {
        accountId: string
        accountEpoch?: number
        deviceId: string
        kind: "ensure"
        project: ProjectRecordView
      }
    | { token: ProjectMutationToken; project?: ProjectRecordView }
): DeviceProjectsState {
  if ("kind" in input) {
    if (input.accountId !== state.accountId) return state
    if (input.accountEpoch !== undefined && input.accountEpoch !== state.accountEpoch) return state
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
      mutationVersionByDevice: { ...state.mutationVersionByDevice, [input.deviceId]: seq },
      projectMutationSeq: {
        ...state.projectMutationSeq,
        [projectKey(input.deviceId, input.project.id)]: seq,
      },
      projectFieldMutationSeq: setAllFieldSeqs(
        state.projectFieldMutationSeq,
        input.deviceId,
        input.project.id,
        seq
      ),
    }
  }

  const { token, project } = input
  if (token.accountId !== state.accountId || token.accountEpoch !== state.accountEpoch) {
    return state
  }
  const pKey = projectKey(token.deviceId, token.projectId)
  // If a newer whole-project mutation (`delete` / `ensure` / `reorder`) superseded this one, drop it.
  if ((state.projectMutationSeq[pKey] ?? 0) > token.seq) return state

  const touchedFields: ProjectMutableField[] =
    token.kind === "update" && token.appliedPatch
      ? PROJECT_MUTABLE_FIELDS.filter((f) => token.appliedPatch?.[f] !== undefined)
      : []
  if (
    token.kind === "update" &&
    touchedFields.length > 0 &&
    touchedFields.every(
      (f) => (state.projectFieldMutationSeq[projectFieldKey(token.deviceId, token.projectId, f)] ?? 0) > token.seq
    )
  ) {
    return state
  }

  const seq = state.nextSeq + 1
  const list = state.byDevice[token.deviceId] ?? []
  let nextList = list
  let nextProjectMutationSeq = state.projectMutationSeq
  let nextFieldMutationSeq = state.projectFieldMutationSeq

  if (token.kind === "delete") {
    nextList = list.filter((p) => p.id !== token.projectId)
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
    nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, token.deviceId, token.projectId, seq)
  } else if (project) {
    const existing = list.find((p) => p.id === project.id) ?? null
    const merged: ProjectRecordView = existing
      ? (() => {
          const copy: ProjectRecordView = { ...project }
          for (const field of PROJECT_MUTABLE_FIELDS) {
            const fieldSeq = state.projectFieldMutationSeq[projectFieldKey(token.deviceId, token.projectId, field)] ?? 0
            if (fieldSeq > token.seq) {
              ;(copy as unknown as Record<string, unknown>)[field] = existing[field]
            }
          }
          return copy
        })()
      : project
    nextList = existing
      ? list.map((p) => (p.id === project.id ? merged : p))
      : token.kind === "update"
        ? [merged, ...list]
        : list
    if (token.kind === "reorder") {
      nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
    } else if (token.kind === "update" && touchedFields.length > 0) {
      const fieldSeqCopy = { ...state.projectFieldMutationSeq }
      for (const field of touchedFields) {
        const fKey = projectFieldKey(token.deviceId, token.projectId, field)
        if ((fieldSeqCopy[fKey] ?? 0) <= token.seq) {
          fieldSeqCopy[fKey] = seq
        }
      }
      nextFieldMutationSeq = fieldSeqCopy
    }
  }

  const unchanged = projectRecordsEqual(list, nextList)
  return {
    ...state,
    nextSeq: seq,
    byDevice: unchanged ? state.byDevice : { ...state.byDevice, [token.deviceId]: nextList },
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [token.deviceId]: seq },
    projectMutationSeq: nextProjectMutationSeq,
    projectFieldMutationSeq: nextFieldMutationSeq,
  }
}

/**
 * Rolls back ONLY the fields mutated by this failed operation on RPC failure.
 * - Never touches any other project on the device (concurrent edits to siblings survive intact).
 * - Never clobbers unrelated fields on the SAME project updated concurrently (e.g. a watch event
 *   pinning the project while a rename fails).
 * - Never overwrites a newer local mutation on the same field (`projectFieldMutationSeq > token.seq`)
 *   or an authoritative watch value that already replaced our optimistic value.
 */
export function rollbackProjectMutation(
  state: DeviceProjectsState,
  token: ProjectMutationToken
): DeviceProjectsState {
  if (token.accountId !== state.accountId || token.accountEpoch !== state.accountEpoch) {
    return state
  }
  const pKey = projectKey(token.deviceId, token.projectId)
  if ((state.projectMutationSeq[pKey] ?? 0) > token.seq) {
    return state
  }

  const seq = state.nextSeq + 1
  const list = state.byDevice[token.deviceId] ?? []
  let nextList = list
  let nextProjectMutationSeq = state.projectMutationSeq
  let nextFieldMutationSeq = state.projectFieldMutationSeq

  if (token.kind === "delete") {
    if (token.previousItem && !list.some((p) => p.id === token.projectId)) {
      const insertAt = Math.max(0, Math.min(token.previousIndex, list.length))
      nextList = [...list.slice(0, insertAt), token.previousItem, ...list.slice(insertAt)]
    }
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
    nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, token.deviceId, token.projectId, seq)
  } else if (token.kind === "update") {
    const appliedPatch = token.appliedPatch
    const previousFields = token.previousFields
    if (!appliedPatch || !previousFields) return state

    const touchedFields = PROJECT_MUTABLE_FIELDS.filter(
      (f) => appliedPatch[f] !== undefined && f in previousFields
    )
    const eligibleFields = touchedFields.filter(
      (f) => (state.projectFieldMutationSeq[projectFieldKey(token.deviceId, token.projectId, f)] ?? 0) <= token.seq
    )
    if (eligibleFields.length === 0) return state

    const current = list.find((p) => p.id === token.projectId)
    if (current) {
      let patched = current
      let fieldChanged = false
      for (const field of eligibleFields) {
        if (patched[field] === appliedPatch[field]) {
          patched = { ...patched, [field]: previousFields[field] }
          fieldChanged = true
        }
      }
      if (fieldChanged) {
        nextList = list.map((p) => (p.id === token.projectId ? patched : p))
      }
    }

    const fieldSeqCopy = { ...state.projectFieldMutationSeq }
    for (const field of eligibleFields) {
      fieldSeqCopy[projectFieldKey(token.deviceId, token.projectId, field)] = seq
    }
    nextFieldMutationSeq = fieldSeqCopy
  } else if (token.kind === "reorder") {
    // Reorder does not apply optimistic field patches to `name`/`pinned`/`archived`, so rolling back
    // must never overwrite the live project record with a stale pre-reorder snapshot.
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
  }

  const unchanged = projectRecordsEqual(list, nextList)
  return {
    ...state,
    nextSeq: seq,
    byDevice: unchanged ? state.byDevice : { ...state.byDevice, [token.deviceId]: nextList },
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [token.deviceId]: seq },
    projectMutationSeq: nextProjectMutationSeq,
    projectFieldMutationSeq: nextFieldMutationSeq,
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
  const nextAppliedSeq = { ...state.latestAppliedSnapshotSeqByDevice }
  delete nextAppliedSeq[deviceId]
  return {
    ...state,
    nextSeq: seq,
    byDevice: nextByDevice,
    latestAppliedSnapshotSeqByDevice: nextAppliedSeq,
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
  const nextAppliedSeq = { ...state.latestAppliedSnapshotSeqByDevice }
  const nextMutationVersions = { ...state.mutationVersionByDevice }
  for (const id of removedIds) {
    delete nextAppliedSeq[id]
    nextMutationVersions[id] = seq
  }
  return {
    ...state,
    nextSeq: seq,
    byDevice: nextByDevice,
    latestAppliedSnapshotSeqByDevice: nextAppliedSeq,
    mutationVersionByDevice: nextMutationVersions,
  }
}
