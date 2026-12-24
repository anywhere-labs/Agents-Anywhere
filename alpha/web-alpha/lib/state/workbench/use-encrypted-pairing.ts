"use client"

/**
 * On-demand encrypted device Mesh activation, Commit-Reveal SAS pairing, local trust management,
 * revocation auto-repair, anti-downgrade fallback, and browser vault reset.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { PairingError } from "@/lib/mesh/pairing"
import {
  applySessionMergeEvent,
  removeDeviceSessions,
  type SessionMergeState,
} from "@/lib/mesh/session-merge"
import { unbindAccountsWebPushOnSignOut } from "@/lib/notifications/web-push-auth"
import { isDesktopApp, type DesktopStateSnapshot } from "@/lib/platform/desktop"
import {
  vault,
  type ClientIdentityRecord,
  type StoredAccountSession,
} from "@/lib/storage/idb"
import { clientLabel as formatClientLabel } from "@/lib/terminal/label"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import {
  applyDeviceProjectsSnapshot,
  beginDeviceProjectsSnapshot,
  removeDeviceProjects,
  type DeviceProjectsState,
} from "@/lib/workbench/project-list-state"
import type {
  ClientDeviceTrustRecord,
  DeviceRecord,
  SasPairingRequest,
} from "@/lib/types/v3"

import type { EncryptedMeshState } from "@/lib/state/workbench-context"
import { OFFLINE_ACCOUNT_ID, useIsomorphicLayoutEffect } from "./helpers"

export interface UseEncryptedPairingOptions {
  devices: DeviceRecord[]
  deviceTrusts: Record<string, ClientDeviceTrustRecord>
  isLocalDevice: (deviceId: string) => boolean
  tunnelManager: DeviceTunnelManager | null
  accounts: StoredAccountSession[]
  clientIdentity: ClientIdentityRecord | null
  desktopState: DesktopStateSnapshot | null
  tunnelsRef: MutableRefObject<DeviceTunnelManager | null>
  activeAccountRef: MutableRefObject<StoredAccountSession | null>
  devicesRef: MutableRefObject<DeviceRecord[]>
  deviceTrustsRef: MutableRefObject<Record<string, ClientDeviceTrustRecord>>
  activatedEncryptedRef: MutableRefObject<Set<string>>
  encryptedMeshStatesRef: MutableRefObject<Record<string, EncryptedMeshState>>
  connectingEncryptedRef: MutableRefObject<Set<string>>
  projectsStateRef: MutableRefObject<DeviceProjectsState>
  connectEncryptedDeviceRef: MutableRefObject<((deviceId: string, forceReconnect: boolean) => Promise<void>) | null>
  setDeviceTrusts: Dispatch<SetStateAction<Record<string, ClientDeviceTrustRecord>>>
  setActivatedEncryptedIds: Dispatch<SetStateAction<Set<string>>>
  setEncryptedMeshStates: Dispatch<SetStateAction<Record<string, EncryptedMeshState>>>
  setMergeState: Dispatch<SetStateAction<SessionMergeState>>
  setClientIdentity: Dispatch<SetStateAction<ClientIdentityRecord | null>>
  updateEncryptedMeshState: (deviceId: string, next: EncryptedMeshState | null) => void
  updateProjectsState: (updater: (prev: DeviceProjectsState) => DeviceProjectsState) => DeviceProjectsState
  refreshSessions: (deviceId?: string) => Promise<void>
  refreshDeviceProjects: (deviceId?: string) => Promise<void>
}

export function useEncryptedPairing({
  devices,
  deviceTrusts,
  isLocalDevice,
  tunnelManager,
  accounts,
  clientIdentity,
  desktopState,
  tunnelsRef,
  activeAccountRef,
  devicesRef,
  deviceTrustsRef,
  activatedEncryptedRef,
  encryptedMeshStatesRef,
  connectingEncryptedRef,
  projectsStateRef,
  connectEncryptedDeviceRef,
  setDeviceTrusts,
  setActivatedEncryptedIds,
  setEncryptedMeshStates,
  setMergeState,
  setClientIdentity,
  updateEncryptedMeshState,
  updateProjectsState,
  refreshSessions,
  refreshDeviceProjects,
}: UseEncryptedPairingOptions) {
  const [revokedRepairDevice, setRevokedRepairDevice] = useState<{ id: string; name: string } | null>(null)
  const revokingDeviceIdsRef = useRef<Set<string>>(new Set())

  const connectEncryptedDeviceInternal = useCallback(
    async (deviceId: string, forceReconnect: boolean) => {
      if (!activatedEncryptedRef.current.has(deviceId)) {
        const nextSet = new Set(activatedEncryptedRef.current)
        nextSet.add(deviceId)
        activatedEncryptedRef.current = nextSet
        setActivatedEncryptedIds(nextSet)
      }
      const tunnels = tunnelsRef.current
      const dev = devicesRef.current.find((d) => d.id === deviceId)
      const trusts = deviceTrustsRef.current
      if (!tunnels || !dev || dev.presence !== "online" || !trusts[deviceId]) {
        return
      }
      if (!forceReconnect) {
        if (connectingEncryptedRef.current.has(deviceId)) return
        const currentStatus = encryptedMeshStatesRef.current[deviceId]?.status
        if (currentStatus === "ready" || currentStatus === "error") return
      }
      if (forceReconnect) {
        await tunnels.closeDevice(deviceId).catch(() => undefined)
      }
      connectingEncryptedRef.current.add(deviceId)
      updateEncryptedMeshState(deviceId, { status: "connecting" })
      const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
      const localE2eeSet = new Set(Object.keys(trusts))
      const projectSnapshot = beginDeviceProjectsSnapshot(projectsStateRef.current, dev.id)
      projectsStateRef.current = projectSnapshot.state
      try {
        const [sessionsPayload, projectsRes] = await Promise.all([
          tunnels.listSessions(dev),
          tunnels.listProjects(dev, true),
        ])
        setMergeState((prev) =>
          applySessionMergeEvent(
            prev,
            {
              source: "client_tunnel",
              result: { device_id: dev.id, status: "ok", value: sessionsPayload },
            },
            localE2eeSet
          )
        )
        if (!dev.is_local) {
          void vault.saveDeviceSessionCache(effectiveAccountId, dev.id, sessionsPayload)
        }
        updateProjectsState((prev) =>
          applyDeviceProjectsSnapshot(prev, projectSnapshot.token, projectsRes.projects)
        )
        updateEncryptedMeshState(deviceId, { status: "ready" })
      } catch (err) {
        const code = err instanceof PairingError ? err.code : "e2e_handshake_failed"
        const message = err instanceof Error ? err.message : String(err)
        setMergeState((prev) =>
          applySessionMergeEvent(
            prev,
            {
              source: "client_tunnel",
              result: {
                device_id: dev.id,
                status: "error",
                error: { code, message },
              },
            },
            localE2eeSet
          )
        )
        updateEncryptedMeshState(deviceId, { status: "error", error: message })
      } finally {
        connectingEncryptedRef.current.delete(deviceId)
      }
    },
    [
      activatedEncryptedRef,
      activeAccountRef,
      connectingEncryptedRef,
      deviceTrustsRef,
      devicesRef,
      encryptedMeshStatesRef,
      projectsStateRef,
      setActivatedEncryptedIds,
      setMergeState,
      tunnelsRef,
      updateEncryptedMeshState,
      updateProjectsState,
    ]
  )

  useIsomorphicLayoutEffect(() => {
    connectEncryptedDeviceRef.current = connectEncryptedDeviceInternal
  }, [connectEncryptedDeviceInternal, connectEncryptedDeviceRef])

  const activateEncryptedDevice = useCallback(
    async (deviceId: string) => {
      await connectEncryptedDeviceInternal(deviceId, false)
    },
    [connectEncryptedDeviceInternal]
  )

  const retryEncryptedDevice = useCallback(
    async (deviceId: string) => {
      await connectEncryptedDeviceInternal(deviceId, true)
    },
    [connectEncryptedDeviceInternal]
  )

  const startSasPairing = useCallback(
    async (deviceId: string, clientLabel?: string): Promise<SasPairingRequest> => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not signed in")
      const device = devicesRef.current.find((d) => d.id === deviceId)
      if (!device) throw new PairingError("device_offline", "Unknown device")
      const label =
        clientLabel?.trim() ||
        (isDesktopApp()
          ? desktopState?.status?.device_name || "Agents Anywhere Desktop"
          : typeof navigator !== "undefined"
            ? formatClientLabel(navigator.userAgent)
            : "Web Browser")
      return tunnels.startSasPairing(device, label)
    },
    [desktopState?.status?.device_name, devicesRef, tunnelsRef]
  )

  const pollSasPairingStatus = useCallback(
    async (deviceId: string, pairingId: string) => {
      const tunnels = tunnelsRef.current
      if (!tunnels) throw new Error("Not signed in")
      return tunnels.pollSasPairingStatus(deviceId, pairingId)
    },
    [tunnelsRef]
  )

  const completeSasPairing = useCallback(
    async (params: {
      deviceId: string
      devicePub: string
      deviceNameHint?: string
    }): Promise<{ deviceId: string }> => {
      const tunnels = tunnelsRef.current
      const acct = activeAccountRef.current
      if (!tunnels || !acct) throw new Error("Not signed in")
      const res = await tunnels.completeSasPairing(params)
      const updatedTrusts = await vault.listDeviceTrusts(acct.accountId)
      const map: Record<string, ClientDeviceTrustRecord> = {}
      for (const t of updatedTrusts) map[t.device_id] = t
      setDeviceTrusts(map)
      deviceTrustsRef.current = map
      void connectEncryptedDeviceInternal(params.deviceId, true)
      return { deviceId: res.deviceId }
    },
    [activeAccountRef, connectEncryptedDeviceInternal, deviceTrustsRef, setDeviceTrusts, tunnelsRef]
  )

  const removeLocalDeviceTrust = useCallback(
    async (deviceId: string) => {
      const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
      updateProjectsState((prev) => removeDeviceProjects(prev, deviceId))
      await tunnelsRef.current?.closeDevice(deviceId)
      if (tunnelsRef.current) {
        deviceInfoCache.clear(tunnelsRef.current, deviceId)
      }
      await vault.removeDeviceTrust(effectiveAccountId, deviceId)
      await vault.deleteDeviceSessionCache(effectiveAccountId, deviceId)
      setMergeState((prev) => removeDeviceSessions(prev, deviceId))
      setDeviceTrusts((prev) => {
        const next = { ...prev }
        delete next[deviceId]
        deviceTrustsRef.current = next
        return next
      })
      if (activatedEncryptedRef.current.has(deviceId)) {
        const nextSet = new Set(activatedEncryptedRef.current)
        nextSet.delete(deviceId)
        activatedEncryptedRef.current = nextSet
        setActivatedEncryptedIds(nextSet)
      }
      connectingEncryptedRef.current.delete(deviceId)
      updateEncryptedMeshState(deviceId, null)
    },
    [
      activatedEncryptedRef,
      activeAccountRef,
      connectingEncryptedRef,
      deviceTrustsRef,
      setActivatedEncryptedIds,
      setDeviceTrusts,
      setMergeState,
      tunnelsRef,
      updateEncryptedMeshState,
      updateProjectsState,
    ]
  )

  const clearRevokedRepairDevice = useCallback(() => {
    setRevokedRepairDevice(null)
  }, [])

  // When an encrypted remote device revokes this client, clear its local pin immediately and open re-pairing.
  useEffect(() => {
    if (!tunnelManager) return
    return tunnelManager.onClientRevoked((deviceId) => {
      if (revokingDeviceIdsRef.current.has(deviceId)) return
      if (tunnelManager.isLocalDevice(deviceId)) return
      if (!deviceTrustsRef.current[deviceId]) return
      const dev = devicesRef.current.find((d) => d.id === deviceId)
      if (dev && dev.mode_hint === "normal") return
      revokingDeviceIdsRef.current.add(deviceId)
      void (async () => {
        try {
          await removeLocalDeviceTrust(deviceId)
          setRevokedRepairDevice({ id: deviceId, name: dev?.name ?? deviceId })
        } finally {
          revokingDeviceIdsRef.current.delete(deviceId)
        }
      })()
    })
  }, [deviceTrustsRef, devicesRef, removeLocalDeviceTrust, tunnelManager])

  const normalModeDowngradeDevices = useMemo(
    () =>
      devices.filter(
        (d) =>
          !d.is_local &&
          !isLocalDevice(d.id) &&
          d.mode_hint === "normal" &&
          Boolean(deviceTrusts[d.id])
      ),
    [deviceTrusts, devices, isLocalDevice]
  )

  const confirmNormalModeFallback = useCallback(
    async (deviceId: string) => {
      await removeLocalDeviceTrust(deviceId)
      await refreshSessions(deviceId)
      void refreshDeviceProjects(deviceId)
    },
    [refreshDeviceProjects, refreshSessions, removeLocalDeviceTrust]
  )

  const resetBrowserVault = useCallback(async () => {
    const effectiveAccountId = activeAccountRef.current?.accountId ?? OFFLINE_ACCOUNT_ID
    const priorClientId = clientIdentity?.clientId ?? null
    const trustIds = Object.keys(deviceTrustsRef.current)
    await unbindAccountsWebPushOnSignOut({
      accountsToSignOut: accounts,
      remainingAccounts: [],
      clientId: priorClientId,
      clearLocalPref: false,
    }).catch(() => undefined)
    await tunnelsRef.current?.closeAll()
    const fresh = await vault.regenerateClientIdentity()
    for (const devId of trustIds) {
      await vault.deleteDeviceSessionCache(effectiveAccountId, devId)
    }
    setMergeState((prev) => {
      let next = prev
      for (const devId of trustIds) next = removeDeviceSessions(next, devId)
      return next
    })
    updateProjectsState((prev) => {
      let next = prev
      for (const devId of trustIds) next = removeDeviceProjects(next, devId)
      return next
    })
    setClientIdentity(fresh)
    setDeviceTrusts({})
    deviceTrustsRef.current = {}
    activatedEncryptedRef.current = new Set()
    setActivatedEncryptedIds(new Set())
    encryptedMeshStatesRef.current = {}
    setEncryptedMeshStates({})
    connectingEncryptedRef.current.clear()
  }, [
    accounts,
    activatedEncryptedRef,
    activeAccountRef,
    clientIdentity?.clientId,
    connectingEncryptedRef,
    deviceTrustsRef,
    encryptedMeshStatesRef,
    setActivatedEncryptedIds,
    setClientIdentity,
    setDeviceTrusts,
    setEncryptedMeshStates,
    setMergeState,
    tunnelsRef,
    updateProjectsState,
  ])

  return {
    activateEncryptedDevice,
    retryEncryptedDevice,
    startSasPairing,
    pollSasPairingStatus,
    completeSasPairing,
    removeLocalDeviceTrust,
    revokedRepairDevice,
    clearRevokedRepairDevice,
    normalModeDowngradeDevices,
    confirmNormalModeFallback,
    resetBrowserVault,
  }
}
