/**
 * Pure planner (`planAutoReorderOnSend`) and best-effort executor (`applyAutoReorderOnSend`)
 * for bubbling active conversations and projects to the top of manual-ordered lists on send.
 *
 * Invariants:
 * - Strict no-op unless `sortMode === "manual"` (never silently flips a `"recent"` device).
 * - Preserves both Connector `pinned` and browser `localPins` partitions without crossing
 *   pinned/unpinned boundaries; execution failures are logged and swallowed so sending never fails.
 * - Passes `orderedIds` to Connector for lossless slot-preserving rebalance and invokes optional
 *   `onBumpProjectOrder` so unified cross-device `sidebarOrder` stays 100% aligned.
 */
import type { ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import {
  buildProjectGroups,
  explicitProjectCwdSet,
  projectName,
  resolveProjectCwd,
  sessionKey,
  sortDeviceSessions,
  type SortMode,
  type TemporarySessionContext,
} from "@/lib/workbench/tree"

export interface AutoReorderProjectRef {
  id?: string
  cwd: string
  name: string
}

export interface AutoReorderPlan {
  /** Move the target session immediately before `sessionNextId` (`prevId = null, nextId = sessionNextId`). */
  sessionNextId: string | null
  /** Target session partition order after moving target to index 0. */
  sessionOrderedIds?: string[]
  /** Move the target project immediately before `next` (`prevId = null, nextId = next.id`). */
  projectMove: {
    target: AutoReorderProjectRef
    next: AutoReorderProjectRef
    pinned: boolean
    /** Known project IDs in the target partition after moving target to index 0 (when already persisted). */
    orderedIds?: string[]
  } | null
}

export interface PlanAutoReorderInput {
  deviceId: string
  sessionId?: string | null
  /** Explicit cwd fallback (used when creating a new conversation before `sessions` refreshes). */
  cwd?: string | null
  agent?: string
  sortMode: SortMode | undefined
  sessions: readonly SessionSummary[]
  deviceProjects: readonly ProjectRecordView[]
  localPins?: ReadonlySet<string>
  tempContext?: TemporarySessionContext
  autoReorderSession: boolean
  autoReorderProject: boolean
}

/**
 * Computes which manual-sort reorder operations (if any) should run when a message is sent.
 */
export function planAutoReorderOnSend(input: PlanAutoReorderInput): AutoReorderPlan {
  const {
    deviceId,
    sessionId,
    cwd: fallbackCwd,
    agent: fallbackAgent,
    sortMode,
    sessions,
    deviceProjects,
    localPins,
    tempContext,
    autoReorderSession,
    autoReorderProject,
  } = input

  if (sortMode !== "manual" || (!autoReorderSession && !autoReorderProject)) {
    return { sessionNextId: null, projectMove: null }
  }

  const deviceSessions = sessions.filter((s) => s.device_id === deviceId)
  const explicitManualCwds = explicitProjectCwdSet(deviceProjects)
  const groups = buildProjectGroups(
    deviceId,
    deviceSessions,
    deviceProjects,
    "manual",
    localPins,
    tempContext
  )

  const targetSession = sessionId ? deviceSessions.find((s) => s.id === sessionId) ?? null : null
  const rawCwd = targetSession?.cwd ?? fallbackCwd ?? ""
  const targetAgent = targetSession?.agent ?? fallbackAgent
  const projectCwd = resolveProjectCwd(rawCwd, {
    deviceId,
    agent: targetAgent,
    tempContext,
    explicitManualCwds,
  })

  let sessionNextId: string | null = null
  let sessionOrderedIds: string[] | undefined
  if (autoReorderSession && targetSession) {
    const siblings =
      projectCwd !== null
        ? (groups.find((g) => g.cwd === projectCwd)?.sessions ?? [])
        : sortDeviceSessions(
            deviceSessions.filter(
              (s) =>
                resolveProjectCwd(s.cwd, {
                  deviceId,
                  agent: s.agent,
                  tempContext,
                  explicitManualCwds,
                }) === null
            ),
            "manual",
            localPins
          )

    const targetRemotePinned = Boolean(targetSession.pinned)
    const targetLocalPinned = Boolean(localPins?.has(sessionKey(targetSession)))
    const partition = siblings.filter(
      (s) =>
        Boolean(s.pinned) === targetRemotePinned &&
        Boolean(localPins?.has(sessionKey(s))) === targetLocalPinned
    )
    const idx = partition.findIndex((s) => s.id === targetSession.id)
    if (idx > 0) {
      sessionNextId = partition[0]!.id
      sessionOrderedIds = [
        targetSession.id,
        ...partition.filter((s) => s.id !== targetSession.id).map((s) => s.id),
      ]
    }
  }

  let projectMove: AutoReorderPlan["projectMove"] = null
  if (autoReorderProject && projectCwd !== null) {
    const targetGroup = groups.find((g) => g.cwd === projectCwd)
    if (targetGroup) {
      const partition = groups.filter((g) => Boolean(g.pinned) === Boolean(targetGroup.pinned))
      const idx = partition.findIndex((g) => g.cwd === targetGroup.cwd)
      if (idx > 0) {
        const first = partition[0]!
        const orderedExistingIds = partition
          .filter((g) => g.cwd !== targetGroup.cwd && Boolean(g.id))
          .map((g) => g.id!)
        projectMove = {
          target: { id: targetGroup.id, cwd: targetGroup.cwd, name: targetGroup.name },
          next: { id: first.id, cwd: first.cwd, name: first.name },
          pinned: Boolean(targetGroup.pinned),
          ...(orderedExistingIds.length > 0 ? { orderedIds: orderedExistingIds } : {}),
        }
      }
    } else {
      const unpinned = groups.filter((g) => !g.pinned)
      if (unpinned.length > 0) {
        const first = unpinned[0]!
        const orderedExistingIds = unpinned.filter((g) => Boolean(g.id)).map((g) => g.id!)
        projectMove = {
          target: { cwd: projectCwd, name: projectName(projectCwd) },
          next: { id: first.id, cwd: first.cwd, name: first.name },
          pinned: false,
          ...(orderedExistingIds.length > 0 ? { orderedIds: orderedExistingIds } : {}),
        }
      }
    }
  }

  return {
    sessionNextId,
    ...(sessionOrderedIds ? { sessionOrderedIds } : {}),
    projectMove,
  }
}

export interface ApplyAutoReorderInput extends PlanAutoReorderInput {
  ensureDeviceProject: (
    deviceId: string,
    cwd: string,
    name?: string,
    insertAt?: "start" | "chronological" | "end"
  ) => Promise<ProjectRecordView>
  reorderDeviceProject: (
    deviceId: string,
    projectId: string,
    prevId?: string | null,
    nextId?: string | null,
    orderedIds?: readonly string[]
  ) => Promise<ProjectRecordView>
  reorderDeviceSession: (
    deviceId: string,
    sessionId: string,
    prevId?: string | null,
    nextId?: string | null,
    orderedIds?: readonly string[]
  ) => Promise<void>
  /** Optional callback to mirror the project bump into unified cross-device `sidebarOrder`. */
  onBumpProjectOrder?: (cwd: string, pinned: boolean) => void
}

/** Executes the planned best-effort auto-reorder calls without interrupting the active message send flow. */
export async function applyAutoReorderOnSend(input: ApplyAutoReorderInput): Promise<void> {
  const plan = planAutoReorderOnSend(input)
  const tasks: Promise<unknown>[] = []

  if (plan.sessionNextId && input.sessionId) {
    const targetId = input.sessionId
    const nextId = plan.sessionNextId
    const orderedIds = plan.sessionOrderedIds
    tasks.push(
      input.reorderDeviceSession(input.deviceId, targetId, null, nextId, orderedIds).catch((err) => {
        console.warn("[auto-reorder] failed to move conversation to top:", err)
      })
    )
  }

  if (plan.projectMove) {
    const { target, next, pinned, orderedIds } = plan.projectMove
    input.onBumpProjectOrder?.(target.cwd, pinned)
    tasks.push(
      (async () => {
        const targetId =
          target.id ??
          (await input.ensureDeviceProject(input.deviceId, target.cwd, target.name, "chronological")).id
        const nextId =
          next.id ??
          (await input.ensureDeviceProject(input.deviceId, next.cwd, next.name, "chronological")).id
        if (targetId !== nextId) {
          const fullOrdered = [
            targetId,
            nextId,
            ...(orderedIds ?? []).filter((id) => id !== targetId && id !== nextId),
          ]
          await input.reorderDeviceProject(input.deviceId, targetId, null, nextId, fullOrdered)
        }
      })().catch((err) => {
        console.warn("[auto-reorder] failed to move project to top:", err)
      })
    )
  }

  if (tasks.length > 0) {
    await Promise.all(tasks)
  }
}
