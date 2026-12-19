// Versioned per-(account, device) project list state reducer (P2-2 / Round-2 P2-4 / Round-3 P2-2).
//
// Invariants:
// - Every account scope carries a monotonic `accountEpoch` incremented on every account switch/reset,
//   so `A -> B -> A` switches always reject late snapshots or mutations from the earlier `A` login.
// - Every device carries a monotonic `deviceGeneration` bumped whenever the device is removed,
//   pruned, unpaired, or reset, so late mutation successes, late delete rollbacks, late watch events,
//   and late snapshots from before removal can NEVER resurrect a removed device's projects.
// - Snapshot freshness separates `latestAppliedSnapshotSeqByDevice` (monotonic request sequence) from
//   `mutationVersionByDevice` (bumped ONLY by local mutations, authoritative watch events, and device
//   removals — never by snapshot apply). Two concurrent refreshes A (seq 1) and B (seq 2) both apply
//   in order when A finishes first and B finishes second, while stale A arriving after B is rejected.
// - Authoritative `watch` updates advance per-field freshness (`projectFieldMutationSeq`) for changed
//   fields and tombstone remotely deleted projects (`projectMutationSeq`), while preserving active
//   in-flight optimistic values when a watch tick reflects pre-mutation state for an unrelated field.
// - BOTH mutation successes (`commitProjectMutation`) AND failure rollbacks (`rollbackProjectMutation`)
//   are strictly field-scoped onto the current authoritative record: a rename applies ONLY `name`,
//   pin applies ONLY `pinned` (+ server `sort_key` if not superseded), hide applies ONLY `archived`/
//   `pinned`, reorder applies ONLY `sort_key`, plus monotonic `manual`/`updated_at` — NEVER clobbering
//   unrelated fields with a full stale RPC record.
// - Never relies on wall-clock `updatedAt` timestamps to infer deletes or reorders.

import type { ProjectRecordView } from "@/lib/types/v3"
import { projectRecordsEqual } from "@/lib/workbench/device-sync"

export type ProjectMutableField = "name" | "pinned" | "archived"
type ProjectTrackedField = ProjectMutableField | "sort_key" | "manual"

const PROJECT_MUTABLE_FIELDS: readonly ProjectMutableField[] = ["name", "pinned", "archived"]
const PROJECT_TRACKED_FIELDS: readonly ProjectTrackedField[] = [
  "name",
  "pinned",
  "archived",
  "sort_key",
  "manual",
]

export interface ProjectUpdatePatch {
  name?: string
  pinned?: boolean
  archived?: boolean
}

export interface ProjectSnapshotToken {
  accountId: string
  accountEpoch: number
  deviceId: string
  /** Monotonic per-device lifecycle generation captured at snapshot start. */
  deviceGeneration: number
  requestSeq: number
  baseMutationVersion: number
}

export interface ProjectWatchToken {
  accountId: string
  accountEpoch: number
  deviceId: string
  /** Monotonic per-device lifecycle generation captured when opening the watch stream. */
  deviceGeneration: number
}

export type ProjectMutationKind = "update" | "delete" | "reorder" | "ensure"

export interface ProjectMutationToken {
  accountId: string
  accountEpoch: number
  deviceId: string
  /** Monotonic per-device lifecycle generation captured at mutation start. */
  deviceGeneration: number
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

interface InFlightFieldPatch {
  seq: number
  priorValues: unknown[]
  optimisticValue: unknown
  /** True once an authoritative Watch tick has observed `optimisticValue`, so subsequent edits (even back to a prior value) supersede this patch. */
  confirmedByWatch?: boolean
}

export interface DeviceProjectsState {
  accountId: string
  /** Monotonic integer incremented on every `resetDeviceProjectsAccount` call. */
  accountEpoch: number
  nextSeq: number
  byDevice: Record<string, ProjectRecordView[]>
  /** Monotonic per-device lifecycle generation bumped on every removal/prune. */
  deviceGenerationByDevice: Record<string, number>
  /** Devices with live cached projects or in-flight ops since their last removal (for `retainDeviceProjects`). */
  activeDevices: Record<string, true>
  /** Highest applied snapshot `requestSeq` per device (never bumped by mutations). */
  latestAppliedSnapshotSeqByDevice: Record<string, number>
  /** Highest mutation/watch/removal version per device (NEVER bumped by snapshot apply). */
  mutationVersionByDevice: Record<string, number>
  /** Highest whole-project (`delete`/`ensure`/watch-removal) sequence per `${deviceId}\0${projectId}`. */
  projectMutationSeq: Record<string, number>
  /** Highest per-field authority sequence per `${deviceId}\0${projectId}\0${field}`. */
  projectFieldMutationSeq: Record<string, number>
  /** Active in-flight optimistic field patches per `${deviceId}\0${projectId}\0${field}`. */
  inFlightFieldPatches: Record<string, InFlightFieldPatch>
}

function projectKey(deviceId: string, projectId: string): string {
  return `${deviceId}\0${projectId}`
}

function projectFieldKey(deviceId: string, projectId: string, field: ProjectTrackedField): string {
  return `${deviceId}\0${projectId}\0${field}`
}

function setAllFieldSeqsInPlace(
  map: Record<string, number>,
  deviceId: string,
  projectId: string,
  seq: number
): void {
  for (const field of PROJECT_TRACKED_FIELDS) {
    map[projectFieldKey(deviceId, projectId, field)] = seq
  }
}

function setAllFieldSeqs(
  map: Record<string, number>,
  deviceId: string,
  projectId: string,
  seq: number
): Record<string, number> {
  const next = { ...map }
  setAllFieldSeqsInPlace(next, deviceId, projectId, seq)
  return next
}

function clearProjectInFlightPatches(
  map: Record<string, InFlightFieldPatch>,
  deviceId: string,
  projectId: string
): Record<string, InFlightFieldPatch> {
  let next: Record<string, InFlightFieldPatch> | null = null
  for (const field of PROJECT_MUTABLE_FIELDS) {
    const fKey = projectFieldKey(deviceId, projectId, field)
    if (fKey in (next ?? map)) {
      if (!next) next = { ...map }
      delete next[fKey]
    }
  }
  return next ?? map
}

function deleteDevicePrefixedEntries<T>(
  map: Record<string, T>,
  deviceIds: readonly string[]
): Record<string, T> {
  if (deviceIds.length === 0) return map
  const prefixes = deviceIds.map((id) => `${id}\0`)
  let next: Record<string, T> | null = null
  for (const key of Object.keys(map)) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      if (!next) next = { ...map }
      delete next[key]
    }
  }
  return next ?? map
}

function isNewerTimestamp(candidate: string | undefined, current: string | undefined): boolean {
  if (!candidate) return false
  if (!current) return true
  const candidateMs = Date.parse(candidate)
  const currentMs = Date.parse(current)
  if (Number.isFinite(candidateMs) && Number.isFinite(currentMs)) {
    return candidateMs > currentMs
  }
  return candidate > current
}

function trackedFieldEquals(
  field: ProjectTrackedField,
  a: ProjectRecordView,
  b: ProjectRecordView
): boolean {
  if (field === "manual") {
    return Boolean(a.manual) === Boolean(b.manual)
  }
  return a[field] === b[field]
}

function matchesDeviceLifecycle(
  state: DeviceProjectsState,
  accountId: string,
  accountEpoch: number | undefined,
  deviceId: string,
  deviceGeneration: number | undefined
): boolean {
  if (accountId !== state.accountId) return false
  if (accountEpoch !== undefined && accountEpoch !== state.accountEpoch) return false
  if (
    deviceGeneration !== undefined &&
    deviceGeneration !== (state.deviceGenerationByDevice[deviceId] ?? 0)
  ) {
    return false
  }
  return true
}

function markDeviceActive(
  state: DeviceProjectsState,
  deviceId: string
): {
  deviceGeneration: number
  deviceGenerationByDevice: Record<string, number>
  activeDevices: Record<string, true>
} {
  const deviceGeneration = state.deviceGenerationByDevice[deviceId] ?? 0
  const deviceGenerationByDevice =
    deviceId in state.deviceGenerationByDevice
      ? state.deviceGenerationByDevice
      : { ...state.deviceGenerationByDevice, [deviceId]: deviceGeneration }
  const activeDevices = state.activeDevices[deviceId]
    ? state.activeDevices
    : { ...state.activeDevices, [deviceId]: true as const }
  return { deviceGeneration, deviceGenerationByDevice, activeDevices }
}

export function getDeviceProjectsGeneration(state: DeviceProjectsState, deviceId: string): number {
  return state.deviceGenerationByDevice[deviceId] ?? 0
}

export function createDeviceProjectsState(accountId: string): DeviceProjectsState {
  return {
    accountId,
    accountEpoch: 1,
    nextSeq: 0,
    byDevice: {},
    deviceGenerationByDevice: {},
    activeDevices: {},
    latestAppliedSnapshotSeqByDevice: {},
    mutationVersionByDevice: {},
    projectMutationSeq: {},
    projectFieldMutationSeq: {},
    inFlightFieldPatches: {},
  }
}

export function resetDeviceProjectsAccount(
  state: DeviceProjectsState,
  accountId: string,
  options?: { preserveDeviceId?: string | null }
): DeviceProjectsState {
  const preservedId = options?.preserveDeviceId ?? null
  const preservedList = preservedId ? state.byDevice[preservedId] : undefined
  const nextSeq = state.nextSeq + 1
  return {
    accountId,
    accountEpoch: state.accountEpoch + 1,
    nextSeq,
    byDevice: preservedId && preservedList ? { [preservedId]: preservedList } : {},
    deviceGenerationByDevice: preservedId && preservedList ? { [preservedId]: 0 } : {},
    activeDevices: preservedId && preservedList ? { [preservedId]: true } : {},
    latestAppliedSnapshotSeqByDevice: {},
    mutationVersionByDevice: preservedId && preservedList ? { [preservedId]: nextSeq } : {},
    projectMutationSeq: {},
    projectFieldMutationSeq: {},
    inFlightFieldPatches: {},
  }
}

export function beginDeviceProjectsWatch(
  state: DeviceProjectsState,
  deviceId: string
): { state: DeviceProjectsState; token: ProjectWatchToken } {
  const { deviceGeneration, deviceGenerationByDevice, activeDevices } = markDeviceActive(state, deviceId)
  const nextState =
    deviceGenerationByDevice === state.deviceGenerationByDevice && activeDevices === state.activeDevices
      ? state
      : {
          ...state,
          deviceGenerationByDevice,
          activeDevices,
        }
  return {
    state: nextState,
    token: {
      accountId: state.accountId,
      accountEpoch: state.accountEpoch,
      deviceId,
      deviceGeneration,
    },
  }
}

export function beginDeviceProjectsSnapshot(
  state: DeviceProjectsState,
  deviceId: string
): { state: DeviceProjectsState; token: ProjectSnapshotToken } {
  const requestSeq = state.nextSeq + 1
  const { deviceGeneration, deviceGenerationByDevice, activeDevices } = markDeviceActive(state, deviceId)
  const token: ProjectSnapshotToken = {
    accountId: state.accountId,
    accountEpoch: state.accountEpoch,
    deviceId,
    deviceGeneration,
    requestSeq,
    baseMutationVersion: state.mutationVersionByDevice[deviceId] ?? 0,
  }
  return {
    state: {
      ...state,
      nextSeq: requestSeq,
      deviceGenerationByDevice,
      activeDevices,
    },
    token,
  }
}

/**
 * Applies a snapshot fetched via `listProjects` ONLY if:
 * 1. The account scope, monotonic `accountEpoch`, and `deviceGeneration` still match.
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
  if (
    !matchesDeviceLifecycle(
      state,
      token.accountId,
      token.accountEpoch,
      token.deviceId,
      token.deviceGeneration
    )
  ) {
    return state
  }
  const currentMutationVersion = state.mutationVersionByDevice[token.deviceId] ?? 0
  if (token.baseMutationVersion !== currentMutationVersion) return state
  const latestAppliedSeq = state.latestAppliedSnapshotSeqByDevice[token.deviceId] ?? 0
  if (token.requestSeq < latestAppliedSeq) return state

  const { deviceGenerationByDevice, activeDevices } = markDeviceActive(state, token.deviceId)
  const sameList = projectRecordsEqual(state.byDevice[token.deviceId], nextProjects)
  return {
    ...state,
    byDevice: sameList ? state.byDevice : { ...state.byDevice, [token.deviceId]: nextProjects },
    deviceGenerationByDevice,
    activeDevices,
    latestAppliedSnapshotSeqByDevice: {
      ...state.latestAppliedSnapshotSeqByDevice,
      [token.deviceId]: token.requestSeq,
    },
  }
}

/**
 * Applies an authoritative live watch event (`snapshot` / `projects_updated`) for `deviceId`.
 * - Rejects events from a stale account, stale `accountEpoch`, or stale `deviceGeneration`.
 * - Advances `mutationVersionByDevice` so any earlier in-flight RPC snapshot is rejected when it resolves.
 * - Advances `projectFieldMutationSeq` for every field updated by `watch` so stale in-flight RPC
 *   success responses can never overwrite newer watch values, and tombstones remotely deleted projects.
 * - Preserves active in-flight optimistic field values when the incoming watch payload still carries
 *   the pre-mutation value (e.g. another client changed `pinned` before our rename landed on server).
 */
export function applyDeviceProjectsWatchEvent(
  state: DeviceProjectsState,
  accountId: string,
  deviceId: string,
  nextProjects: ProjectRecordView[],
  accountEpoch?: number,
  deviceGeneration?: number
): DeviceProjectsState {
  if (!matchesDeviceLifecycle(state, accountId, accountEpoch, deviceId, deviceGeneration)) {
    return state
  }
  const nextVersion = state.nextSeq + 1
  const { deviceGenerationByDevice, activeDevices } = markDeviceActive(state, deviceId)
  const prevList = state.byDevice[deviceId] ?? []
  const prevById = new Map(prevList.map((p) => [p.id, p]))
  const nextIds = new Set(nextProjects.map((p) => p.id))

  let nextProjectMutationSeq = state.projectMutationSeq
  let nextFieldMutationSeq = state.projectFieldMutationSeq
  let nextInFlightFieldPatches = state.inFlightFieldPatches

  const ensureProjectMutationSeqCopy = (): Record<string, number> => {
    if (nextProjectMutationSeq === state.projectMutationSeq) {
      nextProjectMutationSeq = { ...state.projectMutationSeq }
    }
    return nextProjectMutationSeq
  }
  const ensureFieldMutationSeqCopy = (): Record<string, number> => {
    if (nextFieldMutationSeq === state.projectFieldMutationSeq) {
      nextFieldMutationSeq = { ...state.projectFieldMutationSeq }
    }
    return nextFieldMutationSeq
  }
  const ensureInFlightFieldPatchesCopy = (): Record<string, InFlightFieldPatch> => {
    if (nextInFlightFieldPatches === state.inFlightFieldPatches) {
      nextInFlightFieldPatches = { ...state.inFlightFieldPatches }
    }
    return nextInFlightFieldPatches
  }
  const clearProjectInFlightPatchesInBatch = (projectId: string): void => {
    for (const field of PROJECT_MUTABLE_FIELDS) {
      const fKey = projectFieldKey(deviceId, projectId, field)
      if (fKey in nextInFlightFieldPatches) {
        delete ensureInFlightFieldPatchesCopy()[fKey]
      }
    }
  }

  // Tombstone projects that existed locally and are now absent from the authoritative watch list.
  for (const prevItem of prevList) {
    if (!nextIds.has(prevItem.id)) {
      ensureProjectMutationSeqCopy()[projectKey(deviceId, prevItem.id)] = nextVersion
      setAllFieldSeqsInPlace(ensureFieldMutationSeqCopy(), deviceId, prevItem.id, nextVersion)
      clearProjectInFlightPatchesInBatch(prevItem.id)
    }
  }

  const resolvedProjects = nextProjects.map((incoming) => {
    const prevItem = prevById.get(incoming.id)
    if (!prevItem) {
      setAllFieldSeqsInPlace(ensureFieldMutationSeqCopy(), deviceId, incoming.id, nextVersion)
      clearProjectInFlightPatchesInBatch(incoming.id)
      return incoming
    }

    let merged = incoming
    for (const field of PROJECT_TRACKED_FIELDS) {
      const fKey = projectFieldKey(deviceId, incoming.id, field)
      const inFlight = nextInFlightFieldPatches[fKey]
      if (inFlight) {
        const incomingVal = incoming[field]
        if (!inFlight.confirmedByWatch && inFlight.priorValues.includes(incomingVal)) {
          // Watch reflects a pre-mutation (or intermediate chained) server value for this field while
          // a sibling field changed; keep our latest in-flight optimistic value visible without
          // advancing this field's authority seq.
          if (merged === incoming) merged = { ...incoming }
          ;(merged as unknown as Record<string, unknown>)[field] = inFlight.optimisticValue
        } else if (incomingVal === inFlight.optimisticValue) {
          // Watch authoritatively confirmed our optimistic value; clear priorValues so any
          // subsequent Watch tick delivering a different value (even back to the original prior
          // value) is treated as a newer authoritative remote change that supersedes this patch.
          if (!inFlight.confirmedByWatch || inFlight.priorValues.length > 0) {
            ensureInFlightFieldPatchesCopy()[fKey] = {
              seq: inFlight.seq,
              priorValues: [],
              optimisticValue: inFlight.optimisticValue,
              confirmedByWatch: true,
            }
          }
        } else {
          // Distinct remote edit (or post-confirmation change) to this same field:
          // watch wins, advances field seq, and supersedes the pending patch.
          ensureFieldMutationSeqCopy()[fKey] = nextVersion
          delete ensureInFlightFieldPatchesCopy()[fKey]
        }
      } else if (!trackedFieldEquals(field, incoming, prevItem)) {
        ensureFieldMutationSeqCopy()[fKey] = nextVersion
      }
    }
    return merged
  })

  const sameList = projectRecordsEqual(state.byDevice[deviceId], resolvedProjects)
  return {
    ...state,
    nextSeq: nextVersion,
    byDevice: sameList ? state.byDevice : { ...state.byDevice, [deviceId]: resolvedProjects },
    deviceGenerationByDevice,
    activeDevices,
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [deviceId]: nextVersion },
    projectMutationSeq: nextProjectMutationSeq,
    projectFieldMutationSeq: nextFieldMutationSeq,
    inFlightFieldPatches: nextInFlightFieldPatches,
  }
}

/**
 * Starts a scoped optimistic mutation for a single project (`update` / `delete` / `reorder` / `ensure`),
 * capturing the current `accountEpoch` and `deviceGeneration` in a `ProjectMutationToken` that can later
 * be committed or rolled back without touching sibling projects or unrelated fields on the same project.
 */
export function beginProjectMutation(
  state: DeviceProjectsState,
  deviceId: string,
  input:
    | { kind: "update"; projectId: string; patch: ProjectUpdatePatch }
    | { kind: "delete"; projectId: string }
    | { kind: "reorder"; projectId: string }
    | { kind: "ensure"; projectId?: string }
): { state: DeviceProjectsState; token: ProjectMutationToken } {
  const seq = state.nextSeq + 1
  const { deviceGeneration, deviceGenerationByDevice, activeDevices } = markDeviceActive(state, deviceId)
  const list = state.byDevice[deviceId] ?? []
  const projectId = input.projectId ?? ""
  const previousIndex = projectId ? list.findIndex((p) => p.id === projectId) : -1
  const previousItem = previousIndex >= 0 ? list[previousIndex]! : null

  let nextList = list
  let previousFields: Partial<Pick<ProjectRecordView, ProjectMutableField>> | undefined
  let appliedPatch: ProjectUpdatePatch | undefined
  let nextProjectMutationSeq = state.projectMutationSeq
  let nextFieldMutationSeq = state.projectFieldMutationSeq
  let nextInFlightFieldPatches = state.inFlightFieldPatches
  const pKey = projectId ? projectKey(deviceId, projectId) : ""

  if (input.kind === "delete") {
    if (previousIndex >= 0) {
      nextList = list.filter((p) => p.id !== input.projectId)
    }
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
    nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, deviceId, input.projectId, seq)
    nextInFlightFieldPatches = clearProjectInFlightPatches(
      state.inFlightFieldPatches,
      deviceId,
      input.projectId
    )
  } else if (input.kind === "reorder") {
    nextFieldMutationSeq = {
      ...state.projectFieldMutationSeq,
      [projectFieldKey(deviceId, input.projectId, "sort_key")]: seq,
    }
  } else if (input.kind === "update") {
    const prevFields: Partial<Pick<ProjectRecordView, ProjectMutableField>> = {}
    const patchValues: ProjectUpdatePatch = {}
    const fieldSeqCopy = { ...state.projectFieldMutationSeq }
    let inFlightCopy: Record<string, InFlightFieldPatch> | null = null
    let hasTouchedField = false
    for (const field of PROJECT_MUTABLE_FIELDS) {
      const nextVal = input.patch[field]
      if (nextVal !== undefined) {
        hasTouchedField = true
        ;(patchValues as Record<string, unknown>)[field] = nextVal
        const fKey = projectFieldKey(deviceId, input.projectId, field)
        fieldSeqCopy[fKey] = seq
        if (previousItem) {
          ;(prevFields as Record<string, unknown>)[field] = previousItem[field]
          if (!inFlightCopy) inFlightCopy = { ...state.inFlightFieldPatches }
          const priorInFlight = inFlightCopy[fKey]
          const priorValues = priorInFlight
            ? priorInFlight.priorValues.includes(previousItem[field])
              ? priorInFlight.priorValues
              : [...priorInFlight.priorValues, previousItem[field]]
            : [previousItem[field]]
          inFlightCopy[fKey] = {
            seq,
            priorValues,
            optimisticValue: nextVal,
          }
        }
      }
    }
    if (hasTouchedField) {
      previousFields = prevFields
      appliedPatch = patchValues
      nextFieldMutationSeq = fieldSeqCopy
      if (inFlightCopy) {
        nextInFlightFieldPatches = inFlightCopy
      }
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
    deviceGeneration,
    projectId,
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
      deviceGenerationByDevice,
      activeDevices,
      mutationVersionByDevice: { ...state.mutationVersionByDevice, [deviceId]: seq },
      projectMutationSeq: nextProjectMutationSeq,
      projectFieldMutationSeq: nextFieldMutationSeq,
      inFlightFieldPatches: nextInFlightFieldPatches,
    },
    token,
  }
}

/**
 * Commits an authoritative mutation result (`ensure`, `update`, `reorder`, or `delete`) for a single
 * project onto the CURRENT authoritative record, applying ONLY the fields mutated by that operation
 * (plus monotonic `manual` / `updated_at`) without ever clobbering unrelated fields with a stale RPC
 * record, and dropping late commits from a stale account epoch or removed device generation.
 */
export function commitProjectMutation(
  state: DeviceProjectsState,
  input:
    | {
        accountId: string
        accountEpoch?: number
        deviceGeneration?: number
        deviceId: string
        kind: "ensure"
        project: ProjectRecordView
      }
    | { token: ProjectMutationToken; project?: ProjectRecordView }
): DeviceProjectsState {
  if ("kind" in input) {
    if (
      !matchesDeviceLifecycle(
        state,
        input.accountId,
        input.accountEpoch,
        input.deviceId,
        input.deviceGeneration
      )
    ) {
      return state
    }
    const seq = state.nextSeq + 1
    const { deviceGenerationByDevice, activeDevices } = markDeviceActive(state, input.deviceId)
    const list = state.byDevice[input.deviceId] ?? []
    const exists = list.some((p) => p.id === input.project.id)
    const nextList = exists
      ? list.map((p) => (p.id === input.project.id ? input.project : p))
      : [input.project, ...list]
    return {
      ...state,
      nextSeq: seq,
      byDevice: { ...state.byDevice, [input.deviceId]: nextList },
      deviceGenerationByDevice,
      activeDevices,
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
      inFlightFieldPatches: clearProjectInFlightPatches(
        state.inFlightFieldPatches,
        input.deviceId,
        input.project.id
      ),
    }
  }

  const { token, project } = input
  if (
    !matchesDeviceLifecycle(
      state,
      token.accountId,
      token.accountEpoch,
      token.deviceId,
      token.deviceGeneration
    )
  ) {
    return state
  }
  const targetProjectId = token.projectId || project?.id || ""
  const pKey = targetProjectId ? projectKey(token.deviceId, targetProjectId) : ""
  // If a newer whole-project delete / watch-removal / ensure superseded this mutation, drop it.
  if (pKey && (state.projectMutationSeq[pKey] ?? 0) > token.seq) return state

  const seq = state.nextSeq + 1
  const list = state.byDevice[token.deviceId] ?? []
  let nextList = list
  let nextProjectMutationSeq = state.projectMutationSeq
  let nextFieldMutationSeq = state.projectFieldMutationSeq
  let nextInFlightFieldPatches = state.inFlightFieldPatches

  if (token.kind === "delete") {
    nextList = list.filter((p) => p.id !== token.projectId)
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
    nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, token.deviceId, token.projectId, seq)
    nextInFlightFieldPatches = clearProjectInFlightPatches(
      state.inFlightFieldPatches,
      token.deviceId,
      token.projectId
    )
  } else if (token.kind === "ensure") {
    if (!project) return state
    const existing = list.find((p) => p.id === project.id) ?? null
    if (!existing) {
      nextList = [project, ...list]
      nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
      nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, token.deviceId, project.id, seq)
      nextInFlightFieldPatches = clearProjectInFlightPatches(
        state.inFlightFieldPatches,
        token.deviceId,
        project.id
      )
    } else {
      const merged: ProjectRecordView = { ...existing }
      const fieldSeqCopy = { ...state.projectFieldMutationSeq }
      const archivedKey = projectFieldKey(token.deviceId, project.id, "archived")
      if ((fieldSeqCopy[archivedKey] ?? 0) <= token.seq) {
        merged.archived = project.archived
        fieldSeqCopy[archivedKey] = seq
      }
      const nameKey = projectFieldKey(token.deviceId, project.id, "name")
      if ((fieldSeqCopy[nameKey] ?? 0) <= token.seq) {
        merged.name = project.name
        fieldSeqCopy[nameKey] = seq
      }
      const sortKey = projectFieldKey(token.deviceId, project.id, "sort_key")
      if (existing.archived && !project.archived && (fieldSeqCopy[sortKey] ?? 0) <= token.seq) {
        merged.sort_key = project.sort_key
        fieldSeqCopy[sortKey] = seq
      }
      if (project.manual && !existing.manual) {
        merged.manual = true
        fieldSeqCopy[projectFieldKey(token.deviceId, project.id, "manual")] = seq
      }
      if (isNewerTimestamp(project.updated_at, existing.updated_at)) {
        merged.updated_at = project.updated_at
      }
      nextList = list.map((p) => (p.id === project.id ? merged : p))
      nextFieldMutationSeq = fieldSeqCopy
    }
  } else if (token.kind === "reorder") {
    if (!project) return state
    const sortKeyField = projectFieldKey(token.deviceId, token.projectId, "sort_key")
    if ((state.projectFieldMutationSeq[sortKeyField] ?? 0) > token.seq) {
      return state
    }
    const existing = list.find((p) => p.id === token.projectId) ?? null
    if (!existing) return state
    const merged: ProjectRecordView = {
      ...existing,
      sort_key: project.sort_key,
      ...(project.manual ? { manual: true } : {}),
      ...(isNewerTimestamp(project.updated_at, existing.updated_at)
        ? { updated_at: project.updated_at }
        : {}),
    }
    nextList = list.map((p) => (p.id === token.projectId ? merged : p))
    const fieldSeqCopy = { ...state.projectFieldMutationSeq, [sortKeyField]: seq }
    if (project.manual && !existing.manual) {
      fieldSeqCopy[projectFieldKey(token.deviceId, token.projectId, "manual")] = seq
    }
    nextFieldMutationSeq = fieldSeqCopy
  } else if (token.kind === "update") {
    const touchedFields: ProjectMutableField[] = token.appliedPatch
      ? PROJECT_MUTABLE_FIELDS.filter((f) => token.appliedPatch?.[f] !== undefined)
      : []
    const eligibleFields = touchedFields.filter(
      (f) => (state.projectFieldMutationSeq[projectFieldKey(token.deviceId, token.projectId, f)] ?? 0) <= token.seq
    )
    if (touchedFields.length > 0 && eligibleFields.length === 0) {
      return state
    }

    const existing = list.find((p) => p.id === token.projectId) ?? null
    if (existing) {
      const merged: ProjectRecordView = { ...existing }
      const fieldSeqCopy = { ...state.projectFieldMutationSeq }
      let inFlightCopy: Record<string, InFlightFieldPatch> | null = null
      for (const field of eligibleFields) {
        const fKey = projectFieldKey(token.deviceId, token.projectId, field)
        if (project) {
          ;(merged as unknown as Record<string, unknown>)[field] = project[field]
        }
        fieldSeqCopy[fKey] = seq
        if (state.inFlightFieldPatches[fKey]?.seq === token.seq) {
          if (!inFlightCopy) inFlightCopy = { ...state.inFlightFieldPatches }
          delete inFlightCopy[fKey]
        }
      }
      if (project) {
        // `pin` / `archive` transitions may also recompute `sort_key` on the device; apply ONLY when
        // one of those fields was part of this mutation and `sort_key` wasn't superseded by watch/reorder.
        const touchedSortAffectingField =
          eligibleFields.includes("pinned") || eligibleFields.includes("archived")
        const sortKeyField = projectFieldKey(token.deviceId, token.projectId, "sort_key")
        if (
          touchedSortAffectingField &&
          project.sort_key !== existing.sort_key &&
          (fieldSeqCopy[sortKeyField] ?? 0) <= token.seq
        ) {
          merged.sort_key = project.sort_key
          fieldSeqCopy[sortKeyField] = seq
        }
        if (project.manual && !existing.manual) {
          merged.manual = true
          fieldSeqCopy[projectFieldKey(token.deviceId, token.projectId, "manual")] = seq
        }
        if (isNewerTimestamp(project.updated_at, existing.updated_at)) {
          merged.updated_at = project.updated_at
        }
      }
      nextList = list.map((p) => (p.id === token.projectId ? merged : p))
      nextFieldMutationSeq = fieldSeqCopy
      if (inFlightCopy) {
        nextInFlightFieldPatches = inFlightCopy
      }
    } else if (project && token.previousItem === null) {
      nextList = [project, ...list]
      nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, token.deviceId, project.id, seq)
    } else {
      return state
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
    inFlightFieldPatches: nextInFlightFieldPatches,
  }
}

/**
 * Rolls back ONLY the fields mutated by this failed operation on RPC failure.
 * - Rejects late rollbacks from a stale account epoch or removed/re-added device generation
 *   (so a failed delete after device removal NEVER resurrects the removed device's project).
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
  if (
    !matchesDeviceLifecycle(
      state,
      token.accountId,
      token.accountEpoch,
      token.deviceId,
      token.deviceGeneration
    )
  ) {
    return state
  }
  const pKey = token.projectId ? projectKey(token.deviceId, token.projectId) : ""
  if (pKey && (state.projectMutationSeq[pKey] ?? 0) > token.seq) {
    return state
  }

  if (token.kind === "ensure") {
    return state
  }

  const seq = state.nextSeq + 1
  const list = state.byDevice[token.deviceId] ?? []
  let nextList = list
  let nextProjectMutationSeq = state.projectMutationSeq
  let nextFieldMutationSeq = state.projectFieldMutationSeq
  let nextInFlightFieldPatches = state.inFlightFieldPatches

  if (token.kind === "delete") {
    if (token.previousItem && !list.some((p) => p.id === token.projectId)) {
      const insertAt = Math.max(0, Math.min(token.previousIndex, list.length))
      nextList = [...list.slice(0, insertAt), token.previousItem, ...list.slice(insertAt)]
    }
    nextProjectMutationSeq = { ...state.projectMutationSeq, [pKey]: seq }
    nextFieldMutationSeq = setAllFieldSeqs(state.projectFieldMutationSeq, token.deviceId, token.projectId, seq)
    nextInFlightFieldPatches = clearProjectInFlightPatches(
      state.inFlightFieldPatches,
      token.deviceId,
      token.projectId
    )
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
    let inFlightCopy: Record<string, InFlightFieldPatch> | null = null
    for (const field of eligibleFields) {
      const fKey = projectFieldKey(token.deviceId, token.projectId, field)
      fieldSeqCopy[fKey] = seq
      if (state.inFlightFieldPatches[fKey]?.seq === token.seq) {
        if (!inFlightCopy) inFlightCopy = { ...state.inFlightFieldPatches }
        delete inFlightCopy[fKey]
      }
    }
    nextFieldMutationSeq = fieldSeqCopy
    if (inFlightCopy) {
      nextInFlightFieldPatches = inFlightCopy
    }
  } else if (token.kind === "reorder") {
    // Reorder does not apply optimistic field patches to `name`/`pinned`/`archived`, so rolling back
    // must never overwrite the live project record with a stale pre-reorder snapshot.
    const sortKeyField = projectFieldKey(token.deviceId, token.projectId, "sort_key")
    if ((state.projectFieldMutationSeq[sortKeyField] ?? 0) <= token.seq) {
      nextFieldMutationSeq = { ...state.projectFieldMutationSeq, [sortKeyField]: seq }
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
    inFlightFieldPatches: nextInFlightFieldPatches,
  }
}

export function removeDeviceProjects(
  state: DeviceProjectsState,
  deviceId: string
): DeviceProjectsState {
  const seq = state.nextSeq + 1
  const nextGen = (state.deviceGenerationByDevice[deviceId] ?? 0) + 1
  const hadDevice = deviceId in state.byDevice
  let nextByDevice = state.byDevice
  if (hadDevice) {
    nextByDevice = { ...state.byDevice }
    delete nextByDevice[deviceId]
  }
  let nextActiveDevices = state.activeDevices
  if (deviceId in state.activeDevices) {
    nextActiveDevices = { ...state.activeDevices }
    delete nextActiveDevices[deviceId]
  }
  const nextAppliedSeq = { ...state.latestAppliedSnapshotSeqByDevice }
  delete nextAppliedSeq[deviceId]
  return {
    ...state,
    nextSeq: seq,
    byDevice: nextByDevice,
    deviceGenerationByDevice: { ...state.deviceGenerationByDevice, [deviceId]: nextGen },
    activeDevices: nextActiveDevices,
    latestAppliedSnapshotSeqByDevice: nextAppliedSeq,
    mutationVersionByDevice: { ...state.mutationVersionByDevice, [deviceId]: seq },
    projectMutationSeq: deleteDevicePrefixedEntries(state.projectMutationSeq, [deviceId]),
    projectFieldMutationSeq: deleteDevicePrefixedEntries(state.projectFieldMutationSeq, [deviceId]),
    inFlightFieldPatches: deleteDevicePrefixedEntries(state.inFlightFieldPatches, [deviceId]),
  }
}

export function retainDeviceProjects(
  state: DeviceProjectsState,
  validIds: ReadonlySet<string>
): DeviceProjectsState {
  const candidateIds = new Set<string>([
    ...Object.keys(state.byDevice),
    ...Object.keys(state.activeDevices),
    ...Object.keys(state.latestAppliedSnapshotSeqByDevice),
  ])
  const removedIds: string[] = []
  for (const id of candidateIds) {
    if (!validIds.has(id)) {
      removedIds.push(id)
    }
  }
  if (removedIds.length === 0) return state

  const seq = state.nextSeq + 1
  let nextByDevice = state.byDevice
  let byDeviceChanged = false
  for (const id of removedIds) {
    if (id in nextByDevice) {
      if (!byDeviceChanged) {
        nextByDevice = { ...state.byDevice }
        byDeviceChanged = true
      }
      delete nextByDevice[id]
    }
  }
  const nextActiveDevices = { ...state.activeDevices }
  const nextGenerations = { ...state.deviceGenerationByDevice }
  const nextAppliedSeq = { ...state.latestAppliedSnapshotSeqByDevice }
  const nextMutationVersions = { ...state.mutationVersionByDevice }
  for (const id of removedIds) {
    delete nextActiveDevices[id]
    delete nextAppliedSeq[id]
    nextGenerations[id] = (state.deviceGenerationByDevice[id] ?? 0) + 1
    nextMutationVersions[id] = seq
  }
  return {
    ...state,
    nextSeq: seq,
    byDevice: nextByDevice,
    deviceGenerationByDevice: nextGenerations,
    activeDevices: nextActiveDevices,
    latestAppliedSnapshotSeqByDevice: nextAppliedSeq,
    mutationVersionByDevice: nextMutationVersions,
    projectMutationSeq: deleteDevicePrefixedEntries(state.projectMutationSeq, removedIds),
    projectFieldMutationSeq: deleteDevicePrefixedEntries(state.projectFieldMutationSeq, removedIds),
    inFlightFieldPatches: deleteDevicePrefixedEntries(state.inFlightFieldPatches, removedIds),
  }
}
