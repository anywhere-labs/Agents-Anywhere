/**
 * Layer 4 Cordis domain service — `ProjectionDomainService` (`"projectionDomain"`).
 *
 * Subscribes to `ConnectionDomainService` and `TopologyDomainService` to maintain read-only
 * `SessionMerge` and `DeviceProjects` projections on a single `ObservableStore`, so React
 * components subscribe to fine-grained slices via `useStore(..., shallowEqual)`.
 */

import { Context, Service } from "cordis"

import {
  createSessionMergeState,
  getMergedProjects,
  getMergedSessions,
  patchDeviceSessionMeta,
  prependDeviceSession,
  removeDeviceSessions,
  retainDeviceSessions,
  type SessionMergeState,
} from "@/lib/mesh/session-merge"
import { vault } from "@/lib/storage/idb"
import type { ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import {
  createDeviceProjectsState,
  removeDeviceProjects,
  resetDeviceProjectsAccount,
  retainDeviceProjects,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import { ObservableStore, type ReadonlyObservableStore } from "@/lib/kernel/store"
import { OFFLINE_ACCOUNT_ID } from "./auth-helpers"

export interface ProjectionDomainSnapshot {
  readonly mergeState: SessionMergeState
  readonly sessions: SessionSummary[]
  readonly projects: { device_id: string; cwd: string; name: string }[]
  readonly deviceProjectsState: DeviceProjectsState
  readonly deviceProjectsMap: Record<string, ProjectRecordView[]>
}

export interface ProjectionDomainServiceConfig {
  readonly store?: ObservableStore<ProjectionDomainSnapshot>
}

export function createInitialProjectionDomainSnapshot(): ProjectionDomainSnapshot {
  const mergeState = createSessionMergeState()
  const deviceProjectsState = createDeviceProjectsState(OFFLINE_ACCOUNT_ID)
  return {
    mergeState,
    sessions: getMergedSessions(mergeState),
    projects: getMergedProjects(mergeState),
    deviceProjectsState,
    deviceProjectsMap: deviceProjectsState.byDevice,
  }
}

export class ProjectionDomainService extends Service {
  static override readonly name = "projectionDomain"
  static readonly inject = ["authDomain", "topologyDomain", "connectionDomain"] as const

  readonly store: ReadonlyObservableStore<ProjectionDomainSnapshot>
  private readonly _store: ObservableStore<ProjectionDomainSnapshot>

  constructor(ctx: Context, config: ProjectionDomainServiceConfig = {}) {
    super(ctx, "projectionDomain")
    this._store =
      config.store ??
      new ObservableStore<ProjectionDomainSnapshot>(createInitialProjectionDomainSnapshot())
    this.store = this._store
  }

  getSnapshot(): ProjectionDomainSnapshot {
    return this._store.getSnapshot()
  }

  [Service.init]() {
    const unsubScope = this.ctx.connectionDomain.onAccountScopeChanged(({ accountId }) => {
      const targetAccountId = accountId ?? OFFLINE_ACCOUNT_ID
      const localDeviceId = this.ctx.topologyDomain.getSnapshot().localConnection?.deviceId ?? null
      const preserveDeviceId = targetAccountId === OFFLINE_ACCOUNT_ID ? localDeviceId : null
      if (!accountId) {
        this.resetForAccount(OFFLINE_ACCOUNT_ID, null)
        return
      }
      if (this._store.getSnapshot().deviceProjectsState.accountId !== targetAccountId) {
        this.updateProjectsState((prev) =>
          resetDeviceProjectsAccount(prev, targetAccountId, { preserveDeviceId }),
        )
      }
    })

    const unsubLocal = this.ctx.topologyDomain.onLocalDeviceIdChanged(({ prevDeviceId, nextDeviceId }) => {
      if (prevDeviceId && prevDeviceId !== nextDeviceId) {
        this.removeDevice(prevDeviceId)
        const effectiveAccountId =
          this.ctx.authDomain.getSnapshot().activeAccount?.accountId ?? OFFLINE_ACCOUNT_ID
        void vault.deleteDeviceSessionCache(effectiveAccountId, prevDeviceId)
      }
    })

    return () => {
      unsubScope()
      unsubLocal()
    }
  }

  setMergeState = (
    updater: SessionMergeState | ((prev: SessionMergeState) => SessionMergeState),
  ): SessionMergeState => {
    const prev = this._store.getSnapshot().mergeState
    const next = typeof updater === "function" ? updater(prev) : updater
    if (next === prev) return prev
    this._store.patch({
      mergeState: next,
      sessions: getMergedSessions(next),
      projects: getMergedProjects(next),
    })
    return next
  }

  hydrateSessionCache(initialCache: Parameters<typeof createSessionMergeState>[0]): void {
    this.setMergeState(createSessionMergeState(initialCache))
  }

  updateProjectsState = (
    updater: (prev: DeviceProjectsState) => DeviceProjectsState,
  ): DeviceProjectsState => {
    const prev = this._store.getSnapshot().deviceProjectsState
    const next = updater(prev)
    if (next === prev) return prev
    this._store.patch({
      deviceProjectsState: next,
      ...(next.byDevice !== prev.byDevice ? { deviceProjectsMap: next.byDevice } : {}),
    })
    return next
  }

  resetForAccount(accountId: string, preserveDeviceId: string | null): void {
    const freshMerge = createSessionMergeState()
    const nextProjects = resetDeviceProjectsAccount(
      this._store.getSnapshot().deviceProjectsState,
      accountId,
      { preserveDeviceId },
    )
    this._store.patch({
      mergeState: freshMerge,
      sessions: getMergedSessions(freshMerge),
      projects: getMergedProjects(freshMerge),
      deviceProjectsState: nextProjects,
      deviceProjectsMap: nextProjects.byDevice,
    })
  }

  removeDevice(deviceId: string): void {
    this.setMergeState((prev) => removeDeviceSessions(prev, deviceId))
    this.updateProjectsState((prev) => removeDeviceProjects(prev, deviceId))
  }

  retainDevices(validIds: Set<string>, expectedScope?: { accountId: string; accountEpoch: number }): void {
    this.setMergeState((prev) => retainDeviceSessions(prev, validIds))
    this.updateProjectsState((prev) => {
      if (
        expectedScope &&
        (prev.accountId !== expectedScope.accountId || prev.accountEpoch !== expectedScope.accountEpoch)
      ) {
        return prev
      }
      return retainDeviceProjects(prev, validIds)
    })
  }

  prependLocalSession = (session: SessionSummary, previewTitle?: string): void => {
    this.setMergeState((prev) => prependDeviceSession(prev, session, previewTitle))
  }

  patchLocalSessionMeta = (
    deviceId: string,
    sessionId: string,
    patch: Partial<Pick<SessionSummary, "archived" | "pinned" | "unread" | "title">>,
  ): void => {
    this.setMergeState((prev) => patchDeviceSessionMeta(prev, deviceId, sessionId, patch))
  }
}

declare module "cordis" {
  interface Context {
    projectionDomain: ProjectionDomainService
  }
}
