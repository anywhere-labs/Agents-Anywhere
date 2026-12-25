/**
 * 6th Host Capability Service — `HostWorkspaceService` (`ctx.hostWorkspace`).
 *
 * Encapsulates cross-host device project / session ordering & visibility / device appearance
 * mutations so shared UI never pulls mutation methods directly from `useWorkbench()`.
 */

import { MeshCallError } from "meshcall/web"

import type { ProjectRecordView } from "@/lib/types/v3"

export interface HostWorkspaceProjectPatch {
  readonly name?: string
  readonly pinned?: boolean
  readonly archived?: boolean
  /** Compatibility alias forwarded as `archived` when `archived` is omitted. */
  readonly hidden?: boolean
}

export interface HostWorkspaceService {
  refreshDeviceProjects(deviceId?: string): Promise<void>
  ensureDeviceProject(deviceId: string, cwd: string, name?: string): Promise<ProjectRecordView>
  updateDeviceProject(
    deviceId: string,
    projectId: string,
    patch: HostWorkspaceProjectPatch,
  ): Promise<ProjectRecordView>
  reorderDeviceProject(
    deviceId: string,
    projectId: string,
    prevId?: string | null,
    nextId?: string | null,
  ): Promise<ProjectRecordView>
  deleteDeviceProject(deviceId: string, projectId: string): Promise<void>
  reorderDeviceSession(
    deviceId: string,
    sessionId: string,
    prevId?: string | null,
    nextId?: string | null,
  ): Promise<void>
  setDeviceSessionHidden(
    deviceId: string,
    sessionId: string,
    hidden: boolean,
    opts?: { unpin?: boolean },
  ): Promise<{ unhidParentProject?: ProjectRecordView }>
  updateDeviceAppearance(
    deviceId: string,
    patch: { name?: string; color?: string | null },
  ): Promise<void>
}

export function normalizeWorkspaceProjectPatch(
  patch: HostWorkspaceProjectPatch,
): { name?: string; pinned?: boolean; archived?: boolean } {
  const archived = patch.archived !== undefined ? patch.archived : patch.hidden
  return {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    ...(archived !== undefined ? { archived } : {}),
  }
}

export function createUnsupportedHostWorkspace(hostName: string): HostWorkspaceService {
  const unsupported = (method: string) =>
    Promise.reject(new MeshCallError("unimplemented", `${hostName}: workspace.${method} not configured`))
  return {
    refreshDeviceProjects: () => unsupported("refreshDeviceProjects"),
    ensureDeviceProject: () => unsupported("ensureDeviceProject"),
    updateDeviceProject: () => unsupported("updateDeviceProject"),
    reorderDeviceProject: () => unsupported("reorderDeviceProject"),
    deleteDeviceProject: () => unsupported("deleteDeviceProject"),
    reorderDeviceSession: () => unsupported("reorderDeviceSession"),
    setDeviceSessionHidden: () => unsupported("setDeviceSessionHidden"),
    updateDeviceAppearance: () => unsupported("updateDeviceAppearance"),
  }
}

export function createDelegatingHostWorkspace(
  getWorkspace: () => HostWorkspaceService | null,
  requireWorkspace: () => Promise<HostWorkspaceService>,
): HostWorkspaceService {
  const call = <T,>(fn: (ws: HostWorkspaceService) => Promise<T>): Promise<T> => {
    const current = getWorkspace()
    if (current) return fn(current)
    return requireWorkspace().then(fn)
  }
  return {
    refreshDeviceProjects: (deviceId) => call((ws) => ws.refreshDeviceProjects(deviceId)),
    ensureDeviceProject: (deviceId, cwd, name) =>
      call((ws) => ws.ensureDeviceProject(deviceId, cwd, name)),
    updateDeviceProject: (deviceId, projectId, patch) =>
      call((ws) => ws.updateDeviceProject(deviceId, projectId, patch)),
    reorderDeviceProject: (deviceId, projectId, prevId, nextId) =>
      call((ws) => ws.reorderDeviceProject(deviceId, projectId, prevId, nextId)),
    deleteDeviceProject: (deviceId, projectId) =>
      call((ws) => ws.deleteDeviceProject(deviceId, projectId)),
    reorderDeviceSession: (deviceId, sessionId, prevId, nextId) =>
      call((ws) => ws.reorderDeviceSession(deviceId, sessionId, prevId, nextId)),
    setDeviceSessionHidden: (deviceId, sessionId, hidden, opts) =>
      call((ws) => ws.setDeviceSessionHidden(deviceId, sessionId, hidden, opts)),
    updateDeviceAppearance: (deviceId, patch) =>
      call((ws) => ws.updateDeviceAppearance(deviceId, patch)),
  }
}
