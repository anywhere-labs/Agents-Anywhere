"use client"

// Connected owned devices remote Orches CLI + Agent Skill setup hook & list section.
// Works uniformly across Desktop (other devices), Web, and Mobile Embed (`aa.native/3`)
// over `tunnelManager` (Cloud + LAN direct + 1-hop LAN relay), strictly excluding shared devices.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import {
  DownloadIcon,
  LoaderCircleIcon,
  LockIcon,
  RefreshCwIcon,
} from "lucide-react"
import { toast } from "sonner"

import { cliReady } from "@/lib/orches/access"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyButton } from "@/components/copy-button"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { isDeviceEncrypted, resolveDeviceColor } from "@/components/workbench/device-status"
import { inspectRpcError, isMethodNotFound } from "@/lib/errors/rpc-error"
import { shallowEqual, useHostMirror, useHostTunnelManager } from "@/lib/kernel"
import type { OrchesSetupStatus } from "@/lib/mesh/tunnel/device-api"
import { PairingError } from "@/lib/mesh/pairing"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import {
  isLanDevice,
  isSharedDevice,
  type DeviceRecord,
} from "@/lib/types/v3"
import { cn } from "@/lib/utils"

export type RemoteDeviceProbeKind =
  | "offline"
  | "unpaired"
  | "loading"
  | "ready"
  | "unsupported"
  | "error"

export interface RemoteOrchesDeviceState {
  kind: RemoteDeviceProbeKind
  status: OrchesSetupStatus | null
  busy: "install" | "sync" | "uninstall" | null
  actionError: string | null
}

function shortenHomeDir(dir: string): string {
  return dir.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
}

export type RemoteOrchesActionMode = "ready" | "install_cli" | "sync_skills" | "cli_unavailable"

export function isOrchesStatusFullyReady(status: OrchesSetupStatus): boolean {
  const commandReady = cliReady(status) && status.cli_up_to_date
  const targets = Array.isArray(status.skill_targets) ? status.skill_targets : []
  const installedCount = targets.filter((s) => s.installed).length
  const hasOutdated = targets.some((s) => s.detected && (!s.installed || !s.up_to_date))
  return commandReady && installedCount > 0 && !hasOutdated
}

export function classifyRemoteOrchesActionMode(status: OrchesSetupStatus): RemoteOrchesActionMode {
  if (isOrchesStatusFullyReady(status)) return "ready"
  const needsCli = !cliReady(status) || (status.cli_managed && !status.cli_up_to_date)
  if (needsCli) {
    return status.can_install_cli ? "install_cli" : "cli_unavailable"
  }
  return "sync_skills"
}

export function classifyRemoteOrchesError(err: unknown): "unsupported" | "unpaired" | "error" {
  if (
    err instanceof PairingError &&
    (err.code === "e2e_not_paired" ||
      err.code === "e2e_required_locally" ||
      err.code === "tunnel_revoked")
  ) {
    return "unpaired"
  }
  if (isMethodNotFound(err)) return "unsupported"
  const info = inspectRpcError(err)
  if (
    info.code === "unimplemented" ||
    info.code === "not_found" ||
    info.code === "method_not_found" ||
    /unknown (?:unary |stream )?method|not.?found|unimplemented/i.test(info.message)
  ) {
    return "unsupported"
  }
  return "error"
}

function isDeviceUnpairedForRemote(device: DeviceRecord, paired: boolean): boolean {
  return (device.mode_hint === "encrypted" || paired) && !paired && !isLanDevice(device)
}

export interface UseRemoteOrchesDevicesOptions {
  /** Exclude this computer when Desktop already manages it via local IPC. */
  excludeLocalDevice?: boolean
  enabled?: boolean
}

export interface UseRemoteOrchesDevicesResult {
  remoteDevices: DeviceRecord[]
  states: Record<string, RemoteOrchesDeviceState>
  refreshing: boolean
  busyAny: boolean
  installingAll: boolean
  installableDevices: DeviceRecord[]
  readyCount: number
  refreshAll: () => Promise<void>
  refreshDevice: (device: DeviceRecord) => Promise<void>
  installDevice: (device: DeviceRecord, opts?: { silentToast?: boolean }) => Promise<boolean>
  syncSkillsDevice: (device: DeviceRecord) => Promise<boolean>
  uninstallDevice: (device: DeviceRecord) => Promise<boolean>
  installAll: () => Promise<void>
}

export function useRemoteOrchesDevices({
  excludeLocalDevice = false,
  enabled = true,
}: UseRemoteOrchesDevicesOptions = {}): UseRemoteOrchesDevicesResult {
  const { t } = useI18n()
  const { devices, pairedDeviceIds, localDeviceId } = useHostMirror(
    (s) => ({
      devices: s.devices,
      pairedDeviceIds: s.pairedDeviceIds,
      localDeviceId: s.localDeviceId,
    }),
    shallowEqual
  )
  const tunnelManager = useHostTunnelManager()
  const optionalWorkbench = useOptionalWorkbench()
  const setInstalled = optionalWorkbench?.setOrchesCliInstalled
  const deviceTrusts = optionalWorkbench?.deviceTrusts
  const workbenchIsLocalDevice = optionalWorkbench?.isLocalDevice

  const isLocalDeviceId = useCallback(
    (deviceId: string) =>
      Boolean(
        (localDeviceId && deviceId === localDeviceId) ||
          workbenchIsLocalDevice?.(deviceId) ||
          devices.find((d) => d.id === deviceId)?.is_local
      ),
    [devices, localDeviceId, workbenchIsLocalDevice]
  )

  const isDevicePaired = useCallback(
    (deviceId: string) => Boolean(deviceTrusts?.[deviceId] || pairedDeviceIds.has(deviceId)),
    [deviceTrusts, pairedDeviceIds]
  )

  const remoteDevices = useMemo(() => {
    const owned = devices.filter(
      (d) => !isSharedDevice(d) && (!excludeLocalDevice || !isLocalDeviceId(d.id))
    )
    // Online devices first, then alphabetical by display name for stable visual order.
    return [...owned].sort((a, b) => {
      const onlineDiff = Number(b.presence === "online") - Number(a.presence === "online")
      if (onlineDiff !== 0) return onlineDiff
      return (a.name || a.id).localeCompare(b.name || b.id)
    })
  }, [devices, excludeLocalDevice, isLocalDeviceId])

  const [states, setStates] = useState<Record<string, RemoteOrchesDeviceState>>({})
  const [refreshing, setRefreshing] = useState(false)
  const [installingAll, setInstallingAll] = useState(false)

  const aliveRef = useRef(true)
  const opSeqRef = useRef(0)
  const deviceSeqRef = useRef<Record<string, number>>({})
  const lastProbeSigRef = useRef<Record<string, string>>({})
  const statesRef = useRef(states)
  useLayoutEffect(() => { statesRef.current = states }, [states])

  const bumpDeviceSeq = useCallback((id: string): number => {
    const next = ++opSeqRef.current
    deviceSeqRef.current[id] = next
    return next
  }, [])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const probeOne = useCallback(
    async (device: DeviceRecord) => {
      if (!enabled || !tunnelManager) return
      const id = device.id
      const paired = isDevicePaired(id)
      if (device.presence !== "online") {
        bumpDeviceSeq(id)
        setStates((prev) => ({
          ...prev,
          [id]: { kind: "offline", status: null, busy: null, actionError: null },
        }))
        return
      }
      if (isDeviceUnpairedForRemote(device, paired)) {
        bumpDeviceSeq(id)
        setStates((prev) => ({
          ...prev,
          [id]: { kind: "unpaired", status: null, busy: null, actionError: null },
        }))
        return
      }
      // Pause background/refresh probes while an explicit mutation owns this device.
      if (statesRef.current[id]?.busy !== null && statesRef.current[id]?.busy !== undefined) {
        return
      }

      const seq = bumpDeviceSeq(id)
      setStates((prev) => ({
        ...prev,
        [id]: {
          kind: "loading",
          status: prev[id]?.status ?? null,
          busy: prev[id]?.busy ?? null,
          actionError: null,
        },
      }))

      try {
        const status = await tunnelManager.getOrchesSetupStatus(device)
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return
        setInstalled?.(id, cliReady(status))
        setStates((prev) => ({
          ...prev,
          [id]: {
            kind: "ready",
            status,
            busy: prev[id]?.busy ?? null,
            actionError: null,
          },
        }))
      } catch (err) {
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return
        const errKind = classifyRemoteOrchesError(err)
        setStates((prev) => ({
          ...prev,
          [id]: {
            kind: errKind,
            status: null,
            busy: prev[id]?.busy ?? null,
            actionError: null,
          },
        }))
      }
    },
    [bumpDeviceSeq, enabled, isDevicePaired, setInstalled, tunnelManager]
  )

  // A removed device must not leave stale install actions visible when it is added again.
  if (enabled) {
    const ids = new Set(remoteDevices.map((d) => d.id))
    if (Object.keys(states).some((id) => !ids.has(id))) {
      setStates(Object.fromEntries(Object.entries(states).filter(([id]) => ids.has(id))))
    }
  }

  // Automatically probe whenever the set of devices, presence, or trust state changes.
  useEffect(() => {
    if (!enabled) return
    const activeIds = new Set(remoteDevices.map((d) => d.id))
    for (const key of Object.keys(lastProbeSigRef.current)) {
      if (!activeIds.has(key)) {
        delete lastProbeSigRef.current[key]
        // Invalidate any in-flight request without deleting the monotonic sequence slot.
        bumpDeviceSeq(key)
      }
    }
    for (const dev of remoteDevices) {
      const paired = isDevicePaired(dev.id)
      const sig = `${Boolean(tunnelManager)}:${dev.presence}:${dev.mode_hint}:${paired}:${Boolean(isLanDevice(dev))}`
      if (lastProbeSigRef.current[dev.id] !== sig) {
        lastProbeSigRef.current[dev.id] = sig
        void probeOne(dev)
      }
    }
  }, [bumpDeviceSeq, enabled, isDevicePaired, probeOne, remoteDevices, tunnelManager])

  const refreshAll = useCallback(async () => {
    if (!enabled || remoteDevices.length === 0) return
    setRefreshing(true)
    try {
      await Promise.all(remoteDevices.map((d) => probeOne(d)))
    } finally {
      if (aliveRef.current) setRefreshing(false)
    }
  }, [enabled, probeOne, remoteDevices])

  const installDevice = useCallback(
    async (device: DeviceRecord, opts?: { silentToast?: boolean }): Promise<boolean> => {
      if (!tunnelManager) return false
      const id = device.id
      const current = statesRef.current[id]
      if (current?.busy) return false
      const currentStatus = current?.status ?? null
      if (currentStatus && classifyRemoteOrchesActionMode(currentStatus) === "cli_unavailable") {
        return false
      }

      const seq = bumpDeviceSeq(id)
      setStates((prev) => ({
        ...prev,
        [id]: {
          kind: prev[id]?.kind ?? "ready",
          status: prev[id]?.status ?? null,
          busy: "install",
          actionError: null,
        },
      }))

      try {
        let latestStatus = currentStatus
        const needsCliInstall =
          !currentStatus ||
          (currentStatus.can_install_cli &&
            (!cliReady(currentStatus) ||
              (currentStatus.cli_managed && !currentStatus.cli_up_to_date)))

        if (needsCliInstall) {
          const cliRes = await tunnelManager.installOrchesCli(device)
          if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return false
          latestStatus = cliRes.status
          setInstalled?.(id, cliReady(cliRes.status))
          setStates((prev) => ({
            ...prev,
            [id]: {
              kind: "ready",
              status: cliRes.status,
              busy: "install",
              actionError: null,
            },
          }))
          if (!cliRes.ok || !cliReady(cliRes.status)) {
            const msg = cliRes.status.cli_installed && !cliRes.status.in_path
              ? t("orches.pathNotReady")
              : cliRes.error || t("orches.cliInstallFailed")
            setStates((prev) => ({
              ...prev,
              [id]: { kind: "ready", status: cliRes.status, busy: null, actionError: msg },
            }))
            if (!opts?.silentToast) toast.error(msg)
            return false
          }
        }

        const skillRes = await tunnelManager.installOrchesSkills(device)
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return false
        latestStatus = skillRes.status
        setInstalled?.(id, cliReady(latestStatus))
        if (!skillRes.ok || !cliReady(latestStatus)) {
          const msg = latestStatus.cli_installed && !latestStatus.in_path
            ? t("orches.pathNotReady")
            : skillRes.error || t("orches.skillInstallFailed")
          setStates((prev) => ({
            ...prev,
            [id]: { kind: "ready", status: skillRes.status, busy: null, actionError: msg },
          }))
          if (!opts?.silentToast) toast.error(msg)
          return false
        }

        setStates((prev) => ({
          ...prev,
          [id]: { kind: "ready", status: latestStatus, busy: null, actionError: null },
        }))
        if (!opts?.silentToast) {
          const label = device.name || device.id
          if (skillRes.entries.length > 0) {
            toast.success(
              t("orches.remoteInstallSuccess", {
                device: label,
                count: skillRes.entries.length,
              })
            )
          } else {
            toast.success(
              t("orches.remoteInstallCliOnlySuccess", {
                device: label,
                dir: shortenHomeDir(latestStatus.bin_dir || ""),
              })
            )
          }
        }
        return true
      } catch (err) {
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return false
        const classified = classifyRemoteOrchesError(err)
        if (classified === "unsupported" || classified === "unpaired") {
          setStates((prev) => ({
            ...prev,
            [id]: { kind: classified, status: null, busy: null, actionError: null },
          }))
          return false
        }
        const msg = err instanceof Error && err.message ? err.message : t("orches.cliInstallFailed")
        setStates((prev) => ({
          ...prev,
          [id]: {
            kind: prev[id]?.status ? "ready" : "error",
            status: prev[id]?.status ?? null,
            busy: null,
            actionError: msg,
          },
        }))
        if (!opts?.silentToast) toast.error(msg)
        return false
      }
    },
    [bumpDeviceSeq, t, tunnelManager, setInstalled]
  )

  const syncSkillsDevice = useCallback(
    async (device: DeviceRecord): Promise<boolean> => {
      if (!tunnelManager) return false
      const id = device.id
      if (statesRef.current[id]?.busy) return false
      const seq = bumpDeviceSeq(id)
      setStates((prev) => ({
        ...prev,
        [id]: {
          kind: prev[id]?.kind ?? "ready",
          status: prev[id]?.status ?? null,
          busy: "sync",
          actionError: null,
        },
      }))
      try {
        const res = await tunnelManager.installOrchesSkills(device)
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return false
        if (!res.ok) {
          const msg = res.error || t("orches.skillInstallFailed")
          setStates((prev) => ({
            ...prev,
            [id]: { kind: "ready", status: res.status, busy: null, actionError: msg },
          }))
          toast.error(msg)
          return false
        }
        setStates((prev) => ({
          ...prev,
          [id]: { kind: "ready", status: res.status, busy: null, actionError: null },
        }))
        toast.success(
          t("orches.remoteSkillSyncSuccess", {
            device: device.name || device.id,
            count: res.entries.length,
          })
        )
        return true
      } catch (err) {
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return false
        const msg = err instanceof Error && err.message ? err.message : t("orches.skillInstallFailed")
        setStates((prev) => ({
          ...prev,
          [id]: {
            kind: prev[id]?.status ? "ready" : "error",
            status: prev[id]?.status ?? null,
            busy: null,
            actionError: msg,
          },
        }))
        toast.error(msg)
        return false
      }
    },
    [bumpDeviceSeq, t, tunnelManager]
  )

  const uninstallDevice = useCallback(
    async (device: DeviceRecord): Promise<boolean> => {
      if (!tunnelManager) return false
      const id = device.id
      if (statesRef.current[id]?.busy) return false
      const seq = bumpDeviceSeq(id)
      setStates((prev) => ({
        ...prev,
        [id]: {
          kind: prev[id]?.kind ?? "ready",
          status: prev[id]?.status ?? null,
          busy: "uninstall",
          actionError: null,
        },
      }))
      try {
        const res = await tunnelManager.uninstallOrchesCli(device)
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return false
        if (!res.ok) {
          const msg = res.error || t("orches.cliUninstallFailed")
          setStates((prev) => ({
            ...prev,
            [id]: { kind: "ready", status: res.status, busy: null, actionError: msg },
          }))
          toast.error(msg)
          return false
        }
        setStates((prev) => ({
          ...prev,
          [id]: { kind: "ready", status: res.status, busy: null, actionError: null },
        }))
        setInstalled?.(id, cliReady(res.status))
        toast.success(t("orches.remoteUninstallSuccess", { device: device.name || device.id }))
        return true
      } catch (err) {
        if (!aliveRef.current || deviceSeqRef.current[id] !== seq) return false
        const msg = err instanceof Error && err.message ? err.message : t("orches.cliUninstallFailed")
        setStates((prev) => ({
          ...prev,
          [id]: {
            kind: prev[id]?.status ? "ready" : "error",
            status: prev[id]?.status ?? null,
            busy: null,
            actionError: msg,
          },
        }))
        toast.error(msg)
        return false
      }
    },
    [bumpDeviceSeq, t, tunnelManager, setInstalled]
  )

  const installableDevices = useMemo(
    () =>
      remoteDevices.filter((d) => {
        const st = states[d.id]
        if (st?.kind !== "ready" || st.status === null) return false
        const mode = classifyRemoteOrchesActionMode(st.status)
        return mode === "install_cli" || mode === "sync_skills"
      }),
    [remoteDevices, states]
  )

  const readyCount = useMemo(
    () =>
      remoteDevices.filter((d) => {
        const st = states[d.id]
        return st?.kind === "ready" && st.status !== null && isOrchesStatusFullyReady(st.status)
      }).length,
    [remoteDevices, states]
  )

  const busyAny = useMemo(
    () => installingAll || Object.values(states).some((s) => s.busy !== null),
    [installingAll, states]
  )

  const installAll = useCallback(async () => {
    const targets = installableDevices
    if (targets.length === 0 || installingAll) return
    setInstallingAll(true)
    try {
      const results = await Promise.all(
        targets.map((dev) => installDevice(dev, { silentToast: targets.length > 1 }))
      )
      if (!aliveRef.current || targets.length <= 1) return
      const done = results.filter(Boolean).length
      const failed = results.length - done
      if (failed === 0) {
        toast.success(t("orches.remoteInstallAllSuccess", { count: done }))
      } else {
        toast.error(t("orches.remoteInstallPartial", { done, failed }))
      }
    } finally {
      if (aliveRef.current) setInstallingAll(false)
    }
  }, [installDevice, installableDevices, installingAll, t])

  return {
    remoteDevices,
    states,
    refreshing,
    busyAny,
    installingAll,
    installableDevices,
    readyCount,
    refreshAll,
    refreshDevice: probeOne,
    installDevice,
    syncSkillsDevice,
    uninstallDevice,
    installAll,
  }
}

export function RemoteOrchesDevicesSection({
  title,
  description,
  remote,
  embedMode = false,
  onPairDevice,
}: {
  title: string
  description: string
  remote: UseRemoteOrchesDevicesResult
  embedMode?: boolean
  onPairDevice?: (deviceId: string) => void
}) {
  const { t } = useI18n()
  const pairedDeviceIds = useHostMirror((s) => s.pairedDeviceIds)
  const deviceTrusts = useOptionalWorkbench()?.deviceTrusts
  const [confirmUninstallDeviceId, setConfirmUninstallDeviceId] = useState<string | null>(null)

  const confirmUninstallDevice = useMemo(() => {
    if (!confirmUninstallDeviceId) return null
    const dev = remote.remoteDevices.find((d) => d.id === confirmUninstallDeviceId) ?? null
    if (!dev || dev.presence !== "online") return null
    const st = remote.states[dev.id]
    if (st?.kind !== "ready" || !st.status?.cli_managed) return null
    return dev
  }, [confirmUninstallDeviceId, remote.remoteDevices, remote.states])

  if (confirmUninstallDeviceId && !confirmUninstallDevice) setConfirmUninstallDeviceId(null)

  const confirmingState = confirmUninstallDevice
    ? remote.states[confirmUninstallDevice.id]
    : undefined
  const uninstallPending = confirmingState?.busy === "uninstall"

  return (
    <section
      aria-labelledby="orches-remote-devices-title"
      data-orches-remote-devices=""
      className="mt-8 border-t border-border pt-7 text-left sm:mt-10 sm:pt-8"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2
            id="orches-remote-devices-title"
            className="font-heading text-xl leading-tight font-semibold tracking-tight text-foreground sm:text-2xl"
          >
            {title}
          </h2>
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{description}</p>
        </div>
        {remote.remoteDevices.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            disabled={remote.refreshing}
            aria-label={t("orches.remoteRefreshAria")}
            onClick={() => void remote.refreshAll()}
          >
            <RefreshCwIcon className={cn("size-4", remote.refreshing && "animate-spin")} />
          </Button>
        )}
      </div>

      {remote.remoteDevices.length === 0 ? (
        <div className="mt-4 rounded-card bg-card px-5 py-5 text-left">
          <p className="text-sm font-medium text-foreground">{t("orches.remoteEmptyTitle")}</p>
          <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
            {t("orches.remoteEmptyDesc")}
          </p>
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-border/70 overflow-hidden rounded-card bg-card">
          {remote.remoteDevices.map((device) => {
            const st = remote.states[device.id] ?? {
              kind: device.presence === "online" ? "loading" : "offline",
              status: null,
              busy: null,
              actionError: null,
            }
            const encrypted =
              isDeviceEncrypted(device, deviceTrusts?.[device.id]) || pairedDeviceIds.has(device.id)
            const swatch = resolveDeviceColor(device.id, device.color)
            const status = st.status
            const actionMode = status ? classifyRemoteOrchesActionMode(status) : null
            const fullyReady = actionMode === "ready"
            const skillTargets = Array.isArray(status?.skill_targets) ? status.skill_targets : []
            const installedSkills = skillTargets.filter((s) => s.installed).length
            const hasOutdatedSkills = skillTargets.some(
              (s) => s.detected && (!s.installed || !s.up_to_date)
            )
            const cliUpToDate = Boolean(status?.cli_installed && status?.cli_up_to_date)
            const needsPathHint = Boolean(
              status?.cli_installed &&
                (status.needs_shell_restart || !status.in_path) &&
                status.path_export_line
            )

            let statusText: string
            if (st.kind === "offline") {
              statusText = t("orches.remoteOffline")
            } else if (st.kind === "unpaired") {
              statusText = t("orches.remoteUnpaired")
            } else if (st.kind === "loading") {
              statusText = t("orches.remoteChecking")
            } else if (st.kind === "unsupported") {
              statusText = t("orches.remoteUnsupported")
            } else if (st.kind === "error" || !status) {
              statusText = t("orches.remoteStatusError")
            } else if (status.cli_installed && !status.in_path) {
              statusText = t("orches.pathNotReady")
            } else if (actionMode === "ready") {
              if (!status.cli_managed) {
                statusText =
                  installedSkills > 0
                    ? t("orches.remoteReadyExternal", { count: installedSkills })
                    : t("orches.remoteReadyExternalCliOnly")
              } else {
                statusText =
                  installedSkills > 0
                    ? t("orches.readySummary", { count: installedSkills })
                    : t("orches.readyCliOnlySummary")
              }
            } else if (actionMode === "cli_unavailable") {
              statusText =
                installedSkills > 0 && !hasOutdatedSkills
                  ? t("orches.remoteCliUnavailableSynced", { count: installedSkills })
                  : t("orches.remoteCliUnavailable")
            } else if (!status.cli_installed) {
              statusText = t("orches.remoteNotInstalled")
            } else if (!cliUpToDate) {
              statusText = t("orches.remoteNeedsUpdate")
            } else {
              statusText = t("orches.remoteNeedsSkillSync")
            }

            const installBtnLabel =
              st.busy === "install"
                ? t("orches.remoteInstalling")
                : !status?.cli_installed
                  ? t("orches.remoteInstallBtn")
                  : !cliUpToDate
                    ? t("orches.remoteUpdateBtn")
                    : t("orches.remoteSyncSkillBtn")

            return (
              <li
                key={device.id}
                data-remote-orches-device={device.id}
                className="px-4 py-4 sm:px-5"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-2 shrink-0 rounded-full",
                          device.presence === "online"
                            ? swatch.dotClass
                            : "bg-muted-foreground/40"
                        )}
                      />
                      <span className="truncate text-sm font-semibold text-foreground">
                        {device.name || device.id}
                      </span>
                      {encrypted && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          <LockIcon aria-hidden="true" className="size-3" />
                          <span>{t("orches.remoteBadgeEncrypted")}</span>
                        </span>
                      )}
                      {device.presence !== "online" && (
                        <span className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {t("orches.remoteBadgeOffline")}
                        </span>
                      )}
                    </div>

                    <p className="mt-1 flex items-center gap-1.5 text-xs leading-relaxed text-muted-foreground">
                      {st.kind === "loading" && (
                        <LoaderCircleIcon
                          aria-hidden="true"
                          className="size-3 shrink-0 animate-spin"
                        />
                      )}
                      {st.kind === "ready" && fullyReady && (
                        <span
                          aria-hidden="true"
                          className="size-1.5 shrink-0 rounded-full bg-success"
                        />
                      )}
                      <span className="tabular-nums">{statusText}</span>
                    </p>

                    {encrypted && st.kind === "ready" && (
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground/85">
                        {t("orches.remoteEncryptedNote")}
                      </p>
                    )}
                  </div>

                  {/* Per-device actions */}
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {st.kind === "unpaired" &&
                      (embedMode && onPairDevice ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => onPairDevice(device.id)}
                        >
                          {t("orches.remotePairBtn")}
                        </Button>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          render={<Link href={`/devices/${encodeURIComponent(device.id)}`} />}
                          nativeButton={false}
                        >
                          {t("orches.remotePairBtn")}
                        </Button>
                      ))}

                    {st.kind === "error" && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void remote.refreshDevice(device)}
                      >
                        {t("wb.retry")}
                      </Button>
                    )}

                    {st.kind === "ready" &&
                      status &&
                      (actionMode === "install_cli" || actionMode === "sync_skills") && (
                        <Button
                          type="button"
                          size="sm"
                          disabled={st.busy !== null}
                          onClick={() => void remote.installDevice(device)}
                        >
                          {st.busy === "install" ? (
                            <LoaderCircleIcon
                              data-icon="inline-start"
                              className="animate-spin"
                            />
                          ) : (
                            <DownloadIcon data-icon="inline-start" />
                          )}
                          {installBtnLabel}
                        </Button>
                      )}

                    {st.kind === "ready" &&
                      status &&
                      (actionMode === "ready" || actionMode === "cli_unavailable") && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={st.busy !== null}
                          onClick={() => void remote.syncSkillsDevice(device)}
                        >
                          {st.busy === "sync" && (
                            <LoaderCircleIcon
                              data-icon="inline-start"
                              className="animate-spin"
                            />
                          )}
                          {actionMode === "cli_unavailable" && (installedSkills === 0 || hasOutdatedSkills)
                            ? t("orches.remoteSyncSkillBtn")
                            : t("orches.resyncSkillBtn")}
                        </Button>
                      )}

                    {st.kind === "ready" && status?.cli_managed && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-muted-foreground hover:text-destructive"
                        disabled={st.busy !== null}
                        onClick={() => setConfirmUninstallDeviceId(device.id)}
                      >
                        {t("orches.uninstallPathBtn")}
                      </Button>
                    )}
                  </div>
                </div>

                {needsPathHint && status?.path_export_line && (
                  <div className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl bg-background px-3 py-2 text-xs">
                    <span className="text-warning">{t("orches.remoteShellRestartHint")}</span>
                    <code className="min-w-0 flex-1 truncate font-mono text-foreground">
                      {status.path_export_line}
                    </code>
                    <CopyButton
                      value={status.path_export_line}
                      copyLabel={t("orches.copyCommandAria", {
                        cmd: status.path_export_line,
                      })}
                      copyFailedLabel={t("orches.copyFailed")}
                    />
                  </div>
                )}

                {st.actionError && st.actionError !== statusText && (
                  <p role="alert" className="mt-2 text-xs leading-relaxed text-destructive">
                    {st.actionError}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
      )}

      <ConfirmDialog
        open={confirmUninstallDevice !== null}
        onOpenChange={(next) => {
          if (!next && !uninstallPending) setConfirmUninstallDeviceId(null)
        }}
        title={t("orches.remoteUninstallConfirmTitle", {
          device: confirmUninstallDevice?.name || confirmUninstallDevice?.id || "",
        })}
        description={t("orches.remoteUninstallConfirmDesc")}
        confirmLabel={t("orches.uninstallPathBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={uninstallPending}
        onConfirm={() => {
          if (!confirmUninstallDevice) return
          const target = confirmUninstallDevice
          const targetId = target.id
          if (embedMode) {
            setConfirmUninstallDeviceId((cur) => (cur === targetId ? null : cur))
          }
          void remote.uninstallDevice(target).then(() => {
            setConfirmUninstallDeviceId((cur) => (cur === targetId ? null : cur))
          })
        }}
      />
    </section>
  )
}
