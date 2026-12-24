"use client"

/**
 * Per-device persistent projects, optimistic session/project mutations, sidebar order commit &
 * peer replication, and device appearance updates (name & semantic color).
 */

import {
  useCallback,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"

import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  patchDeviceSessionMeta,
  prependDeviceSession,
  reorderDeviceSessionsOptimistic,
  type SessionMergeState,
} from "@/lib/mesh/session-merge"
import type { DesktopStateSnapshot, LanPeerInfo } from "@/lib/platform/desktop"
import {
  vault,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import {
  buildTemporarySessionContext,
  deviceInfoCache,
} from "@/lib/workbench/device-info"
import type { SidebarOrderState } from "@/lib/workbench/drag-reorder"
import type { useLocalPrefs } from "@/lib/workbench/local-prefs"
import {
  applyDeviceProjectsSnapshot,
  beginDeviceProjectsSnapshot,
  beginProjectMutation,
  commitProjectMutation,
  rollbackProjectMutation,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import type { SidebarOrderSyncCoordinator } from "@/lib/workbench/sidebar-order-sync"
import {
  findHiddenParentProject,
  isRemoteEncryptedDevice,
} from "@/lib/workbench/tree"
import type {
  ClientDeviceTrustRecord,
  DeviceRecord,
  ProjectRecordView,
  SessionSummary,
} from "@/lib/types/v3"

import { useIsomorphicLayoutEffect } from "./helpers"

type SetLocalPrefsFn = ReturnType<typeof useLocalPrefs>[1]

export interface UseProjectsAndMutationsOptions {
  desktopState: DesktopStateSnapshot | null
  preferences: UserPreferences
  isLocalDevice: (deviceId: string) => boolean
  tunnelsRef: MutableRefObject<DeviceTunnelManager | null>
  controlRef: MutableRefObject<ControlPlaneClient | null>
  activeAccountRef: MutableRefObject<StoredAccountSession | null>
  devicesRef: MutableRefObject<DeviceRecord[]>
  cloudDevicesRef: MutableRefObject<DeviceRecord[]>
  deviceTrustsRef: MutableRefObject<Record<string, ClientDeviceTrustRecord>>
  activatedEncryptedRef: MutableRefObject<Set<string>>
  deviceProjectsMapRef: MutableRefObject<Record<string, ProjectRecordView[]>>
  mergeStateRef: MutableRefObject<SessionMergeState>
  projectsStateRef: MutableRefObject<DeviceProjectsState>
  sidebarOrderRef: MutableRefObject<SidebarOrderState>
  sidebarOrderSyncRef: MutableRefObject<SidebarOrderSyncCoordinator>
  refreshDeviceProjectsRef: MutableRefObject<((deviceId?: string) => Promise<void>) | null>
  setMergeState: Dispatch<SetStateAction<SessionMergeState>>
  setCloudDevices: Dispatch<SetStateAction<DeviceRecord[]>>
  setLanPeers: Dispatch<SetStateAction<LanPeerInfo[]>>
  setDeviceTrusts: Dispatch<SetStateAction<Record<string, ClientDeviceTrustRecord>>>
  setPreferences: Dispatch<SetStateAction<UserPreferences>>
  setLocalPrefs: SetLocalPrefsFn
  updateProjectsState: (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => DeviceProjectsState
  updatePreferences: (patch: Partial<UserPreferences>) => Promise<UserPreferences>
  refreshDesktopState: () => Promise<void>
  refreshLanPeers: (options?: { probeOffline?: boolean }) => Promise<void>
  refreshDevices: (opts?: { refreshSessions?: boolean }) => Promise<void>
  refreshSessions: (deviceId?: string) => Promise<void>
}

export function useProjectsAndMutations({
  desktopState,
  preferences,
  isLocalDevice,
  tunnelsRef,
  controlRef,
  activeAccountRef,
  devicesRef,
  cloudDevicesRef,
  deviceTrustsRef,
  activatedEncryptedRef,
  deviceProjectsMapRef,
  mergeStateRef,
  projectsStateRef,
  sidebarOrderRef,
  sidebarOrderSyncRef,
  refreshDeviceProjectsRef,
  setMergeState,
  setCloudDevices,
  setLanPeers,
  setDeviceTrusts,
  setPreferences,
  setLocalPrefs,
  updateProjectsState,
  updatePreferences,
  refreshDesktopState,
  refreshLanPeers,
  refreshDevices,
  refreshSessions,
}: UseProjectsAndMutationsOptions) {
  const projectsRefreshRef = useRef<Set<string>>(new Set())

  const refreshDeviceProjects = useCallback(
    async (deviceId?: string) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) return
      const key = deviceId ?? "*"
      if (projectsRefreshRef.current.has(key)) return
      projectsRefreshRef.current.add(key)
      try {
        const trusts = deviceTrustsRef.current
        const targets = devicesRef.current.filter((d) => {
          if (deviceId && d.id !== deviceId) return false
          if (d.presence !== "online") return false
          const remoteEnc = isRemoteEncryptedDevice(d, {
            isLocalDevice: (id) => tunnels.isLocalDevice(id),
            hasTrust: Boolean(trusts[d.id]),
          })
          if (remoteEnc) {
            if (!trusts[d.id]) return false
            if (!deviceId && !activatedEncryptedRef.current.has(d.id)) return false
          }
          return true
        })
        await Promise.all(
          targets.map(async (dev) => {
            const started = beginDeviceProjectsSnapshot(projectsStateRef.current, dev.id)
            projectsStateRef.current = started.state
            try {
              const res = await tunnels.listProjects(dev, true)
              updateProjectsState((prev) => applyDeviceProjectsSnapshot(prev, started.token, res.projects))
            } catch {
              // Keep last known projects for this device
            }
          })
        )
      } finally {
        projectsRefreshRef.current.delete(key)
      }
    },
    [activatedEncryptedRef, deviceTrustsRef, devicesRef, projectsStateRef, tunnelsRef, updateProjectsState]
  )

  useIsomorphicLayoutEffect(() => {
    refreshDeviceProjectsRef.current = refreshDeviceProjects
  }, [refreshDeviceProjects, refreshDeviceProjectsRef])

  const prependLocalSession = useCallback(
    (session: SessionSummary, previewTitle?: string) => {
      setMergeState((prev) => prependDeviceSession(prev, session, previewTitle))
    },
    [setMergeState]
  )

  const patchLocalSessionMeta = useCallback(
    (
      deviceId: string,
      sessionId: string,
      patch: Partial<Pick<SessionSummary, "archived" | "pinned" | "unread" | "title">>
    ) => {
      setMergeState((prev) => patchDeviceSessionMeta(prev, deviceId, sessionId, patch))
    },
    [setMergeState]
  )

  const findOnlineDevice = useCallback(
    (deviceId: string) => {
      const dev = devicesRef.current.find((d) => d.id === deviceId)
      if (!dev) throw new Error("Device not found")
      return dev
    },
    [devicesRef]
  )

  const commitSidebarOrder = useCallback(
    (patch: SidebarOrderState) => {
      const next: SidebarOrderState = {
        ...sidebarOrderRef.current,
        ...(patch.devices !== undefined ? { devices: patch.devices } : {}),
        ...(patch.pinned_projects !== undefined ? { pinned_projects: patch.pinned_projects } : {}),
        ...(patch.projects !== undefined ? { projects: patch.projects } : {}),
        ...(patch.pinned_sessions !== undefined ? { pinned_sessions: patch.pinned_sessions } : {}),
      }
      sidebarOrderRef.current = next
      setLocalPrefs({
        sidebarOrder: next,
        ...(patch.projects ? { projectOrder: patch.projects.ids } : {}),
        ...(patch.pinned_projects ? { pinnedProjectOrder: patch.pinned_projects.ids } : {}),
      })
      if (patch.devices) {
        void vault
          .updatePreferences({ deviceOrder: patch.devices.ids })
          .then((saved) => setPreferences(saved))
          .catch(() => undefined)
      }
      const tunnels = tunnelsRef.current
      if (tunnels) {
        void sidebarOrderSyncRef.current.fanOut(next, devicesRef.current, tunnels, {
          isLocalDevice,
          hasTrust: (id) => Boolean(deviceTrustsRef.current[id]),
        })
      }
    },
    [
      deviceTrustsRef,
      devicesRef,
      isLocalDevice,
      setLocalPrefs,
      setPreferences,
      sidebarOrderRef,
      sidebarOrderSyncRef,
      tunnelsRef,
    ]
  )

  const ensureDeviceProject = useCallback(
    async (
      deviceId: string,
      cwd: string,
      name?: string,
      insertAt?: "start" | "chronological" | "end"
    ) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, { kind: "ensure" })
        token = started.token
        return started.state
      })
      const created = await tunnels.ensureProject(dev, cwd, name, insertAt)
      updateProjectsState((prev) => commitProjectMutation(prev, { token, project: created }))
      return created
    },
    [findOnlineDevice, tunnelsRef, updateProjectsState]
  )

  const updateDeviceProject = useCallback(
    async (
      deviceId: string,
      projectId: string,
      patch: { name?: string; pinned?: boolean; archived?: boolean }
    ) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const effectivePatch =
        patch.archived === true && patch.pinned === undefined ? { ...patch, pinned: false } : patch
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, {
          kind: "update",
          projectId,
          patch: effectivePatch,
        })
        token = started.token
        return started.state
      })
      try {
        const updated = await tunnels.updateProject(dev, projectId, effectivePatch)
        updateProjectsState((prev) => commitProjectMutation(prev, { token, project: updated }))
        return updated
      } catch (err) {
        updateProjectsState((prev) => rollbackProjectMutation(prev, token))
        throw err
      }
    },
    [findOnlineDevice, tunnelsRef, updateProjectsState]
  )

  const reorderDeviceProject = useCallback(
    (
      deviceId: string,
      projectId: string,
      prevId?: string | null,
      nextId?: string | null,
      orderedIds?: readonly string[]
    ) =>
      sidebarOrderSyncRef.current.enqueueDeviceTask(deviceId, async () => {
        const tunnels = tunnelsRef.current
        if (!tunnels) throw new Error("Not connected")
        const dev = findOnlineDevice(deviceId)
        let token!: ReturnType<typeof beginProjectMutation>["token"]
        updateProjectsState((prev) => {
          const started = beginProjectMutation(prev, deviceId, { kind: "reorder", projectId })
          token = started.token
          return started.state
        })
        try {
          const updated = await tunnels.reorderProject(dev, projectId, prevId, nextId, orderedIds)
          updateProjectsState((prev) => commitProjectMutation(prev, { token, project: updated }))
          void refreshDeviceProjects(deviceId)
          return updated
        } catch (err) {
          updateProjectsState((prev) => rollbackProjectMutation(prev, token))
          throw err
        }
      }),
    [findOnlineDevice, refreshDeviceProjects, sidebarOrderSyncRef, tunnelsRef, updateProjectsState]
  )

  const deleteDeviceProject = useCallback(
    async (deviceId: string, projectId: string) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      let token!: ReturnType<typeof beginProjectMutation>["token"]
      updateProjectsState((prev) => {
        const started = beginProjectMutation(prev, deviceId, { kind: "delete", projectId })
        token = started.token
        return started.state
      })
      try {
        await tunnels.deleteProject(dev, projectId)
        updateProjectsState((prev) => commitProjectMutation(prev, { token }))
      } catch (err) {
        updateProjectsState((prev) => rollbackProjectMutation(prev, token))
        throw err
      }
    },
    [findOnlineDevice, tunnelsRef, updateProjectsState]
  )

  const reorderDeviceSession = useCallback(
    (
      deviceId: string,
      sessionId: string,
      prevId?: string | null,
      nextId?: string | null,
      orderedIds?: readonly string[]
    ) => {
      if (orderedIds && orderedIds.length > 0) {
        setMergeState((prev) => reorderDeviceSessionsOptimistic(prev, deviceId, orderedIds))
      }
      return sidebarOrderSyncRef.current.enqueueDeviceTask(deviceId, async () => {
        const tunnels = tunnelsRef.current
        if (!tunnels) throw new Error("Not connected")
        const dev = findOnlineDevice(deviceId)
        try {
          await tunnels.reorderSession(dev, sessionId, prevId, nextId, orderedIds)
          await refreshSessions(deviceId)
        } catch (err) {
          await refreshSessions(deviceId).catch(() => undefined)
          throw err
        }
      })
    },
    [findOnlineDevice, refreshSessions, setMergeState, sidebarOrderSyncRef, tunnelsRef]
  )

  const setDeviceSessionHidden = useCallback(
    async (
      deviceId: string,
      sessionId: string,
      hidden: boolean,
      opts?: { unpin?: boolean }
    ): Promise<{ unhidParentProject?: ProjectRecordView }> => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not connected")
      const dev = findOnlineDevice(deviceId)
      const currentSession = mergeStateRef.current.byDevice[deviceId]?.sessions.find(
        (s) => s.id === sessionId
      )
      setMergeState((prev) =>
        patchDeviceSessionMeta(prev, deviceId, sessionId, {
          archived: hidden,
          ...(hidden ? { pinned: false } : {}),
        })
      )
      try {
        await tunnels.setSessionHidden(dev, sessionId, hidden, {
          unpin: hidden && Boolean(opts?.unpin || currentSession?.pinned),
        })
        let unhidParentProject: ProjectRecordView | undefined
        if (!hidden && currentSession) {
          const hiddenParent = findHiddenParentProject(
            deviceId,
            currentSession,
            deviceProjectsMapRef.current[deviceId] ?? [],
            buildTemporarySessionContext([deviceId], tunnels)
          )
          if (hiddenParent) {
            unhidParentProject = await updateDeviceProject(deviceId, hiddenParent.id, {
              archived: false,
            })
          }
        }
        return { ...(unhidParentProject ? { unhidParentProject } : {}) }
      } catch (err) {
        void refreshSessions(deviceId)
        throw err
      }
    },
    [
      deviceProjectsMapRef,
      findOnlineDevice,
      mergeStateRef,
      refreshSessions,
      setMergeState,
      tunnelsRef,
      updateDeviceProject,
    ]
  )

  const updateDeviceAppearance = useCallback(
    async (deviceId: string, patch: { name?: string; color?: string | null }) => {
      const cleanedName = patch.name !== undefined ? patch.name.trim() : undefined
      const nextColor = patch.color !== undefined ? (patch.color?.trim().toLowerCase() || null) : undefined
      if (cleanedName === "" && nextColor === undefined) return

      const target = devicesRef.current.find((d) => d.id === deviceId) ?? null
      const local = Boolean(target?.is_local || isLocalDevice(deviceId))
      const lan = Boolean(target?.is_lan)
      const tunnels = tunnelsRef.current
      const control = controlRef.current

      // Optimistic local cache update for instant UI feedback across sidebar & headers.
      if (nextColor !== undefined) {
        const nextMap = { ...(preferences.deviceColors ?? {}) }
        if (nextColor) nextMap[deviceId] = nextColor
        else delete nextMap[deviceId]
        void updatePreferences({ deviceColors: nextMap })
      }
      if (lan) {
        setLanPeers((prev) =>
          prev.map((p) =>
            p.peer_device_id === deviceId
              ? {
                  ...p,
                  ...(cleanedName ? { name: cleanedName } : {}),
                  ...(nextColor !== undefined ? { device_color: nextColor } : {}),
                }
              : p
          )
        )
      }
      setCloudDevices((prev) => {
        const next = prev.map((d) =>
          d.id === deviceId
            ? {
                ...d,
                ...(cleanedName ? { name: cleanedName } : {}),
                ...(nextColor !== undefined ? { color: nextColor } : {}),
              }
            : d
        )
        cloudDevicesRef.current = next
        return next
      })
      if (tunnels) {
        deviceInfoCache.patchAppearance(tunnels, deviceId, {
          ...(cleanedName ? { name: cleanedName } : {}),
          ...(nextColor !== undefined ? { color: nextColor } : {}),
        })
      }
      if (cleanedName) {
        const existingTrust = deviceTrustsRef.current[deviceId]
        const acctId = activeAccountRef.current?.accountId
        if (existingTrust && existingTrust.device_name_hint !== cleanedName) {
          const updatedTrust: ClientDeviceTrustRecord = { ...existingTrust, device_name_hint: cleanedName }
          const nextTrusts = { ...deviceTrustsRef.current, [deviceId]: updatedTrust }
          deviceTrustsRef.current = nextTrusts
          setDeviceTrusts(nextTrusts)
          if (acctId) {
            void vault.saveDeviceTrust(acctId, updatedTrust).catch(() => undefined)
          }
        }
      }

      let persistedToDevice = false
      const canUseTunnel = Boolean(
        tunnels &&
          target &&
          target.presence === "online" &&
          (local ||
            !isRemoteEncryptedDevice(target, {
              isLocalDevice: (id) => tunnels.isLocalDevice(id),
              hasTrust: Boolean(deviceTrustsRef.current[target.id]),
            }) ||
            Boolean(deviceTrustsRef.current[target.id]))
      )

      if (canUseTunnel && tunnels && target) {
        const updated = await tunnels.updateDeviceSettings(target, {
          ...(cleanedName ? { device_name: cleanedName } : {}),
          ...(nextColor !== undefined ? { device_color: nextColor } : {}),
        })
        deviceInfoCache.patchSettings(tunnels, deviceId, updated)
        persistedToDevice = true
      }

      const shouldSyncCloud = Boolean(!lan && control && (!local || desktopState?.status?.mode))
      if (shouldSyncCloud && control) {
        if (cleanedName) {
          try {
            await control.renameDevice(deviceId, cleanedName)
          } catch (err) {
            if (!persistedToDevice) throw err
          }
        }
        if (nextColor !== undefined) {
          try {
            await control.setDeviceColor(deviceId, nextColor)
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            const unsupportedOnOlderServer = /method_not_found|not_found|unknown method/i.test(msg)
            if (!persistedToDevice && !unsupportedOnOlderServer) throw err
          }
        }
      } else if (!persistedToDevice && cleanedName) {
        throw new Error("Device is offline")
      }

      if (local) {
        await refreshDesktopState()
      }
      if (lan) {
        await refreshLanPeers()
      }
      if (shouldSyncCloud) {
        await refreshDevices({ refreshSessions: false })
      }
    },
    [
      activeAccountRef,
      cloudDevicesRef,
      controlRef,
      desktopState?.status?.mode,
      deviceTrustsRef,
      devicesRef,
      isLocalDevice,
      preferences.deviceColors,
      refreshDesktopState,
      refreshDevices,
      refreshLanPeers,
      setCloudDevices,
      setDeviceTrusts,
      setLanPeers,
      tunnelsRef,
      updatePreferences,
    ]
  )

  return {
    refreshDeviceProjects,
    prependLocalSession,
    patchLocalSessionMeta,
    commitSidebarOrder,
    ensureDeviceProject,
    updateDeviceProject,
    reorderDeviceProject,
    deleteDeviceProject,
    reorderDeviceSession,
    setDeviceSessionHidden,
    updateDeviceAppearance,
  }
}
