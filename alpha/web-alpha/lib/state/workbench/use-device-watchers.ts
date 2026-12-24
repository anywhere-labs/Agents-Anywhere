"use client"

/**
 * Per-device live watch streams (`watchDeviceSessions`, `aa.v3.Device/watch`, `aa.v3.Agents/watch`),
 * sidebar-order reconciliation from device snapshots, and project list hydration on reachability.
 */

import {
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"

import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { isMethodNotFound } from "@/lib/errors/rpc-error"
import type { AgentsListResponseAgentInfo } from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import {
  applyDeviceSessionsWatchEvent,
  type SessionMergeState,
} from "@/lib/mesh/session-merge"
import {
  jitteredBackoffMs,
  sleepAbortableWithWake,
} from "@/lib/platform/network-wake"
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
  applyDeviceProjectsWatchEvent,
  beginDeviceProjectsWatch,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import type { SidebarOrderSyncCoordinator } from "@/lib/workbench/sidebar-order-sync"
import {
  explicitProjectCwdSet,
  isRemoteEncryptedDevice,
  resolveProjectCwd,
} from "@/lib/workbench/tree"
import {
  isSharedDevice,
  type ClientDeviceTrustRecord,
  type DeviceRecord,
  type ProjectRecordView,
} from "@/lib/types/v3"

import { OFFLINE_ACCOUNT_ID, PROJECT_CWD_REFRESH_COOLDOWN_MS } from "./helpers"

type SetLocalPrefsFn = ReturnType<typeof useLocalPrefs>[1]

export interface UseDeviceWatchersOptions {
  tunnelManager: DeviceTunnelManager | null
  devices: DeviceRecord[]
  deviceTrusts: Record<string, ClientDeviceTrustRecord>
  activatedEncryptedIds: Set<string>
  isLocalDevice: (deviceId: string) => boolean
  activeAccountRef: MutableRefObject<StoredAccountSession | null>
  devicesRef: MutableRefObject<DeviceRecord[]>
  cloudDevicesRef: MutableRefObject<DeviceRecord[]>
  deviceTrustsRef: MutableRefObject<Record<string, ClientDeviceTrustRecord>>
  activatedEncryptedRef: MutableRefObject<Set<string>>
  deviceProjectsMapRef: MutableRefObject<Record<string, ProjectRecordView[]>>
  projectsStateRef: MutableRefObject<DeviceProjectsState>
  liveSessionWatchDevicesRef: MutableRefObject<Set<string>>
  attemptedProjectCwdsRef: MutableRefObject<Map<string, number>>
  sidebarOrderRef: MutableRefObject<SidebarOrderState>
  sidebarOrderSyncRef: MutableRefObject<SidebarOrderSyncCoordinator>
  refreshCloudRelayedPeersRef: MutableRefObject<(hostDeviceId?: string) => Promise<void>>
  setMergeState: Dispatch<SetStateAction<SessionMergeState>>
  setCloudDevices: Dispatch<SetStateAction<DeviceRecord[]>>
  setLocalPrefs: SetLocalPrefsFn
  setPreferences: Dispatch<SetStateAction<UserPreferences>>
  refreshDesktopState: () => Promise<void>
  refreshDeviceProjects: (deviceId?: string) => Promise<void>
  updateProjectsState: (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => DeviceProjectsState
}

export function useDeviceWatchers({
  tunnelManager,
  devices,
  deviceTrusts,
  activatedEncryptedIds,
  isLocalDevice,
  activeAccountRef,
  devicesRef,
  cloudDevicesRef,
  deviceTrustsRef,
  activatedEncryptedRef,
  deviceProjectsMapRef,
  projectsStateRef,
  liveSessionWatchDevicesRef,
  attemptedProjectCwdsRef,
  sidebarOrderRef,
  sidebarOrderSyncRef,
  refreshCloudRelayedPeersRef,
  setMergeState,
  setCloudDevices,
  setLocalPrefs,
  setPreferences,
  refreshDesktopState,
  refreshDeviceProjects,
  updateProjectsState,
}: UseDeviceWatchersOptions) {
  // Follow every reachable non-encrypted device and every user-activated paired encrypted device:
  // encrypted devices stay disconnected until the user clicks into them (opening their dedicated Mesh on demand).
  const activatedEncryptedKey = Array.from(activatedEncryptedIds).toSorted().join(",")
  const trustedDevicesKey = Object.keys(deviceTrusts).toSorted().join(",")
  const watchedDevicesKey = devices
    .filter((d) => {
      if (d.presence === "offline") return false
      if (isRemoteEncryptedDevice(d, { isLocalDevice, hasTrust: Boolean(deviceTrusts[d.id]) })) {
        return activatedEncryptedIds.has(d.id) && Boolean(deviceTrusts[d.id])
      }
      return true
    })
    .map((d) => `${d.id}:${d.mode_hint}`)
    .join("|")

  useEffect(() => {
    if (!tunnelManager || !watchedDevicesKey) return
    const abort = new AbortController()
    const liveWatchDevices = liveSessionWatchDevicesRef.current
    const watched = devicesRef.current.filter((d) => {
      if (d.presence === "offline") return false
      if (
        isRemoteEncryptedDevice(d, {
          isLocalDevice: (id) => tunnelManager.isLocalDevice(id),
          hasTrust: Boolean(deviceTrustsRef.current[d.id]),
        })
      ) {
        return activatedEncryptedRef.current.has(d.id) && Boolean(deviceTrustsRef.current[d.id])
      }
      return true
    })

    for (const dev of watched) {
      void (async () => {
        const HEALTHY_SESSION_WATCH_RESET_MS = 10_000
        let attempt = 0
        while (!abort.signal.aborted) {
          const streamStartedAt = Date.now()
          try {
            for await (const ev of tunnelManager.watchDeviceSessions(dev, abort.signal)) {
              if (abort.signal.aborted) return
              if (Date.now() - streamStartedAt >= HEALTHY_SESSION_WATCH_RESET_MS) {
                attempt = 0
              }
              if (ev.type === "sessions_snapshot") {
                liveWatchDevices.add(dev.id)
              }
              const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
              setMergeState((prev) => {
                const next = applyDeviceSessionsWatchEvent(prev, dev.id, ev, (s) =>
                  mapAapSessionSummary(s, dev.id)
                )
                if (next === prev) return prev
                const slice = next.byDevice[dev.id]
                if (slice) {
                  void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, {
                    projects: slice.projects,
                    sessions: slice.sessions,
                  })
                }
                return next
              })
              if (ev.type === "session_upsert") {
                const knownProjects = deviceProjectsMapRef.current[dev.id] ?? []
                const resolvedCwd = resolveProjectCwd(ev.session.cwd, {
                  deviceId: dev.id,
                  agent: ev.session.agent?.id,
                  tempContext: buildTemporarySessionContext([dev.id], tunnelManager),
                  explicitManualCwds: explicitProjectCwdSet(knownProjects),
                })
                if (resolvedCwd && !knownProjects.some((p) => p.cwd === resolvedCwd)) {
                  const cwdKey = `${dev.id}\0${resolvedCwd}`
                  const nowMs = Date.now()
                  const lastAttempt = attemptedProjectCwdsRef.current.get(cwdKey) ?? 0
                  if (nowMs - lastAttempt >= PROJECT_CWD_REFRESH_COOLDOWN_MS) {
                    attemptedProjectCwdsRef.current.set(cwdKey, nowMs)
                    void refreshDeviceProjects(dev.id)
                  }
                }
              }
            }
          } catch (err) {
            liveSessionWatchDevicesRef.current.delete(dev.id)
            if (
              err instanceof SessionExpiredError ||
              (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
              isMethodNotFound(err) ||
              (err instanceof PairingError &&
                (err.code === "tunnel_revoked" ||
                  err.code === "e2e_not_paired" ||
                  err.code === "e2e_required_locally"))
            ) {
              return
            }
            // A device that cannot be watched keeps the list it was read with; try again in a moment.
          }
          liveSessionWatchDevicesRef.current.delete(dev.id)
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_SESSION_WATCH_RESET_MS) {
            attempt = 0
          }
          attempt++
          const outcome = await sleepAbortableWithWake(
            jitteredBackoffMs(attempt, 1000, 30_000),
            abort.signal
          )
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      })()

      // Live device settings, project mutations, and paired-client stream (`aa.v3.Device/watch`).
      void (async () => {
        const HEALTHY_DEVICE_WATCH_RESET_MS = 10_000
        let attempt = 0
        let sawFirstSnapshot = false
        while (!abort.signal.aborted) {
          if (!devicesRef.current.some((d) => d.id === dev.id)) return
          const watchSession = beginDeviceProjectsWatch(projectsStateRef.current, dev.id)
          projectsStateRef.current = watchSession.state
          const streamStartedAt = Date.now()
          try {
            for await (const ev of tunnelManager.watchDevice(dev, abort.signal)) {
              if (abort.signal.aborted) return
              if (Date.now() - streamStartedAt >= HEALTHY_DEVICE_WATCH_RESET_MS) {
                attempt = 0
              }
              if ((ev.type === "snapshot" || ev.type === "projects_updated") && ev.projects) {
                updateProjectsState((prev) =>
                  applyDeviceProjectsWatchEvent(
                    prev,
                    watchSession.token.accountId,
                    dev.id,
                    ev.projects!,
                    watchSession.token.accountEpoch,
                    watchSession.token.deviceGeneration
                  )
                )
              }
              if ((ev.type === "snapshot" || ev.type === "settings_updated") && ev.info) {
                const info = ev.info
                deviceInfoCache.patchFromDeviceInfo(tunnelManager, dev.id, info, dev.mode_hint)
                if (info.sidebar_order !== undefined && !isSharedDevice(dev)) {
                  const reconciled = sidebarOrderSyncRef.current.reconcileFromDevice({
                    sourceDevice: dev,
                    remoteOrder: info.sidebar_order as SidebarOrderState,
                    localState: sidebarOrderRef.current,
                    allDevices: devicesRef.current,
                    tunnelManager,
                    isLocalDevice,
                    hasTrust: (id) => Boolean(deviceTrustsRef.current[id]),
                  })
                  if (reconciled.changed) {
                    sidebarOrderRef.current = reconciled.nextState
                    setLocalPrefs({
                      sidebarOrder: reconciled.nextState,
                      ...(reconciled.nextState.projects
                        ? { projectOrder: reconciled.nextState.projects.ids }
                        : {}),
                      ...(reconciled.nextState.pinned_projects
                        ? { pinnedProjectOrder: reconciled.nextState.pinned_projects.ids }
                        : {}),
                    })
                    if (reconciled.nextState.devices) {
                      void vault
                        .updatePreferences({ deviceOrder: reconciled.nextState.devices.ids })
                        .then((next) => setPreferences(next))
                        .catch(() => undefined)
                    }
                  }
                }
                if (ev.type === "settings_updated") {
                  const nextName = info.device_name?.trim() || undefined
                  const nextColor = info.device_color ?? info.settings.device_color ?? null
                  setCloudDevices((prev) => {
                    let changed = false
                    const next = prev.map((d) => {
                      if (d.id !== dev.id) return d
                      if ((!nextName || d.name === nextName) && (d.color ?? null) === nextColor) return d
                      changed = true
                      return { ...d, ...(nextName ? { name: nextName } : {}), color: nextColor }
                    })
                    if (changed) cloudDevicesRef.current = next
                    return changed ? next : prev
                  })
                  if (tunnelManager.isLocalDevice(dev.id)) {
                    void refreshDesktopState()
                  }
                }
                if (!dev.is_local && !dev.is_lan && !isSharedDevice(dev)) {
                  void refreshCloudRelayedPeersRef.current(dev.id)
                }
              }
              if ((ev.type === "snapshot" || ev.type === "update_updated") && ev.update) {
                deviceInfoCache.patchRemoteUpdate(tunnelManager, dev.id, ev.update)
              }
              if (ev.type === "snapshot") {
                if (sawFirstSnapshot) {
                  deviceInfoCache.bumpPairedClients(tunnelManager, dev.id)
                }
                sawFirstSnapshot = true
              } else if (ev.type === "paired_clients_updated") {
                deviceInfoCache.bumpPairedClients(tunnelManager, dev.id)
              }
            }
          } catch (err) {
            if (
              err instanceof SessionExpiredError ||
              (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
              isMethodNotFound(err) ||
              (err instanceof PairingError &&
                (err.code === "tunnel_revoked" ||
                  err.code === "e2e_not_paired" ||
                  err.code === "e2e_required_locally"))
            ) {
              return
            }
          }
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_DEVICE_WATCH_RESET_MS) {
            attempt = 0
          }
          attempt++
          const outcome = await sleepAbortableWithWake(
            jitteredBackoffMs(attempt, 1000, 30_000),
            abort.signal
          )
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      })()

      // Live agent runtime & scratch_dirs stream (`aa.v3.Agents/watch`) so sidebar, /new, and device views stay in sync.
      void (async () => {
        const HEALTHY_AGENTS_WATCH_RESET_MS = 10_000
        let attempt = 0
        while (!abort.signal.aborted) {
          const streamStartedAt = Date.now()
          const byId = new Map<string, AgentsListResponseAgentInfo>()
          try {
            for await (const ev of tunnelManager.watchAgents(dev, abort.signal)) {
              if (abort.signal.aborted) return
              if (Date.now() - streamStartedAt >= HEALTHY_AGENTS_WATCH_RESET_MS) {
                attempt = 0
              }
              if (ev.type === "snapshot") {
                byId.clear()
                for (const a of ev.agents ?? []) byId.set(a.agent_id, a)
                deviceInfoCache.syncAgentInfos(tunnelManager, dev.id, Array.from(byId.values()))
              } else if (ev.agent) {
                byId.set(ev.agent.agent_id, ev.agent)
                deviceInfoCache.syncAgentInfos(tunnelManager, dev.id, Array.from(byId.values()))
              }
            }
          } catch (err) {
            if (
              err instanceof SessionExpiredError ||
              (err instanceof ControlApiError && (err.status === 401 || err.status === 403)) ||
              isMethodNotFound(err) ||
              (err instanceof PairingError &&
                (err.code === "tunnel_revoked" ||
                  err.code === "e2e_not_paired" ||
                  err.code === "e2e_required_locally"))
            ) {
              return
            }
          }
          if (abort.signal.aborted) return
          if (Date.now() - streamStartedAt >= HEALTHY_AGENTS_WATCH_RESET_MS) {
            attempt = 0
          }
          attempt++
          const outcome = await sleepAbortableWithWake(
            jitteredBackoffMs(attempt, 1000, 30_000),
            abort.signal
          )
          if (outcome === "aborted") return
          if (outcome === "woken") attempt = 0
        }
      })()
    }

    return () => {
      abort.abort()
      for (const dev of watched) {
        liveWatchDevices.delete(dev.id)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tunnelManager, watchedDevicesKey, refreshDesktopState, refreshDeviceProjects, updateProjectsState])

  // Fetch persistent projects whenever reachable devices change or an encrypted device is activated.
  const projectFetchKey = `${watchedDevicesKey}::${activatedEncryptedKey}::${trustedDevicesKey}`
  useEffect(() => {
    if (!tunnelManager || !watchedDevicesKey) return
    void refreshDeviceProjects()
  }, [tunnelManager, watchedDevicesKey, projectFetchKey, refreshDeviceProjects])
}
