"use client"

// Device Settings (the gear on a device page, also reached directly from Global Settings signposts & ⌘K):
// Four orthogonal tabs, zero duplication with Global Settings (⌘,):
//   1. General: name, device color, idle sleep, sidebar sort mode, default workspace folder, hardware info, sign-out/unbind
//   2. Remote & Encryption: (local Desktop) allow remote access toggle + Standard vs End-to-End protection level +
//      pending pairings + approved devices + collapsible security fingerprint; (remote) protection status / pairing / approved devices
//   3. External Control: MCP access (shown on normal devices AND on local encrypted devices for loopback-only Local MCP;
//      remote encrypted devices never open external cloud MCP)
//   4. Hidden: recover hidden projects and hidden conversations for this device

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import {
  BlocksIcon,
  ChevronRightIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  LoaderCircleIcon,
  LockIcon,
  LogOutIcon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  UsersIcon,
  WifiIcon,
  ZapIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyableValue } from "@/components/console/copyable-value"
import { DetailList, type DetailItem } from "@/components/console/detail-list"
import { LocalMcpRows } from "@/components/desktop/local-mcp-panel"
import { isActionablePairingStatus, PendingPairingsList } from "@/components/desktop/pending-pairings-list"
import { DropdownSelect } from "@/components/dropdown-select"
import { HelpLearnMoreLink } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { AgentIcon } from "@/components/workbench/agent-icon"
import {
  DeviceLanSettings,
  LanPeerConnectionSection,
  RemoteHostLanSettings,
} from "@/components/workbench/device-lan-settings"
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { DevicePluginsSection } from "@/components/workbench/device-plugins-section"
import { DeviceRemoteUpdateCard } from "@/components/workbench/device-remote-update-card"
import { DeviceSharePanel } from "@/components/workbench/device-share-panel"
import { DeviceWebLinkCard } from "@/components/workbench/device-web-link-card"
import { DEVICE_COLOR_PALETTE, DeviceColorSwatchGroup, resolveDeviceColor } from "@/components/workbench/device-status"
import { FolderPickerDialog } from "@/components/workbench/folder-picker"
import { ProxyConfigCard, validateProxyUrlClient } from "@/components/workbench/proxy-controls"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { SplitDialog, type SplitSection } from "@/components/workbench/split-dialog"
import { DeviceTelemetryGroup } from "@/components/workbench/telemetry-settings-card"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { createHostDeviceSharesClient } from "@/lib/api/host-http-client"
import {
  shallowEqual,
  useHostHttp,
  useHostMirror,
  useHostUi,
  useHostWorkspace,
} from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { formatKeyFingerprint } from "@/lib/mesh/pairing"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"
import {
  isLanDevice,
  isSharedDevice,
  type DeviceMode,
  type DeviceRecord,
  type DeviceSettings,
  type PairedClientEntry,
  type ProxyMode,
  type SessionSummary,
} from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"
import { deviceInfoCache, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { shortAgo } from "@/lib/workbench/time"
import {
  agentLabel,
  collectHiddenItemsForDevice,
  formatProjectDisplayName,
  tildePath,
} from "@/lib/workbench/tree"

type TunnelDevice = Pick<
  DeviceRecord,
  | "id"
  | "mode_hint"
  | "presence"
  | "color"
  | "ownership"
  | "owner_display_name"
  | "share_id"
  | "is_lan"
  | "lan_via_cloud"
  | "lan_relay_host_id"
  | "lan_relay_host_name"
>
export type DeviceSection = "general" | "lan" | "encryption" | "permissions" | "sharing" | "plugins" | "hidden"

const IDLE_SLEEP_OPTIONS: (number | null)[] = [900, 1800, 3600, 7200, null]

function isVerifiedAppPlatform(platform: PairedClientEntry["platform"]): boolean {
  return platform === "desktop" || platform === "ios" || platform === "android" || platform === "cli"
}

function formatPairedDate(iso: string | undefined): string | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  return new Date(ms).toISOString().slice(0, 10)
}

const EMPTY_SESSIONS: readonly SessionSummary[] = []

export function DeviceSettingsDialog({
  open,
  onOpenChange,
  section,
  onSection,
  name,
  tunnelManager,
  device,
  encrypted,
  isLocal = false,
  trust,
  fingerprint,
  settings,
  details,
  onRename,
  onSettings,
  onPair,
  onUnpin,
  onDelete,
  onLeftShare,
  onOpenHostLanSettings,
  onPluginsChanged,
  webOrigin,
  inline = false,
  hideInlineHeader = false,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  section: DeviceSection | null
  onSection: (section: DeviceSection | null) => void
  name: string
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  encrypted: boolean
  isLocal?: boolean
  /** This client's pinned key of the device (paired). */
  trust: { device_pub: string } | null
  fingerprint: string | null
  settings: DeviceSettings | null
  details: DetailItem[]
  onRename?: (name: string) => Promise<void>
  onSettings: (settings: DeviceSettings) => void
  onPair: () => void
  onUnpin: () => Promise<void>
  onDelete?: () => void
  onLeftShare?: () => void
  onOpenHostLanSettings?: (hostDeviceId: string) => void
  onPluginsChanged?: () => void
  webOrigin?: string | null
  inline?: boolean
  hideInlineHeader?: boolean
}) {
  const { t, locale } = useI18n()
  const { openSignIn } = useWorkbenchUi()
  const hostHttp = useHostHttp()
  const hostUi = useHostUi()
  const sharesClient = useMemo(() => createHostDeviceSharesClient(hostHttp), [hostHttp])
  const { accountId, deviceProjectsMap } = useHostMirror(
    (s) => ({ accountId: s.accountId, deviceProjectsMap: s.deviceProjectsMap }),
    shallowEqual
  )
  const {
    updateDeviceAppearance,
    updateDeviceProject,
    setDeviceSessionHidden,
    refreshDeviceProjects,
  } = useHostWorkspace()
  const optionalWorkbench = useOptionalWorkbench()
  const desktopState = optionalWorkbench?.desktopState ?? null
  const sessions = optionalWorkbench?.sessions ?? EMPTY_SESSIONS
  const refreshDesktopState = optionalWorkbench?.refreshDesktopState
  const refreshDevices = optionalWorkbench?.refreshDevices
  const [localDeviceColors, setLocalDeviceColors] = useState<Record<string, string>>({})
  const workbenchDeviceColors = optionalWorkbench?.preferences.deviceColors
  const updateSharedDeviceColor = useCallback(
    async (deviceId: string, colorId: string) => {
      if (optionalWorkbench?.updatePreferences) {
        await optionalWorkbench.updatePreferences({
          deviceColors: { ...(optionalWorkbench.preferences.deviceColors ?? {}), [deviceId]: colorId },
        })
        return
      }
      setLocalDeviceColors((prev) => ({ ...prev, [deviceId]: colorId }))
    },
    [optionalWorkbench]
  )
  const [prefs, setPrefs] = useLocalPrefs(accountId ?? undefined)
  const localPins = useMemo(() => new Set(prefs.pins), [prefs.pins])
  const deviceIdsForTemp = useMemo(() => (device ? [device.id] : []), [device])
  const tempContext = useTemporarySessionContext(deviceIdsForTemp)
  const [restoringKey, setRestoringKey] = useState<string | null>(null)
  const isShared = Boolean(device && isSharedDevice(device))
  const sharedOwner = device?.owner_display_name?.trim() || t("devices.sharedBadge")
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const online = device?.presence === "online"
  const savedDeviceColor = device
    ? (workbenchDeviceColors?.[device.id] ?? localDeviceColors[device.id])
    : undefined
  const deviceColorId = device
    ? isShared
      ? (savedDeviceColor ?? device.color)
      : device.color !== undefined
        ? device.color
        : settings?.device_color !== undefined
          ? settings.device_color
          : savedDeviceColor
    : undefined
  const activeColor = device ? resolveDeviceColor(device.id, deviceColorId) : DEVICE_COLOR_PALETTE[0]!
  const [draftName, setDraftName] = useState(name)
  const [lastSyncedName, setLastSyncedName] = useState(name)
  const [renaming, setRenaming] = useState(false)
  const savedTermProxyMode: ProxyMode = settings?.terminal_proxy?.mode ?? "system"
  const savedTermProxyUrl = settings?.terminal_proxy?.url ?? ""
  const savedTermProxyNoProxy = settings?.terminal_proxy?.no_proxy ?? ""
  const [termProxyMode, setTermProxyMode] = useState<ProxyMode>(savedTermProxyMode)
  const [termProxyUrl, setTermProxyUrl] = useState(savedTermProxyUrl)
  const [termProxyNoProxy, setTermProxyNoProxy] = useState(savedTermProxyNoProxy)
  const [termProxyError, setTermProxyError] = useState<string | null>(null)
  const [savingTermProxy, setSavingTermProxy] = useState(false)
  const [lastTermProxySync, setLastTermProxySync] = useState(
    `${savedTermProxyMode}|${savedTermProxyUrl}|${savedTermProxyNoProxy}`
  )
  const termProxySyncKey = `${savedTermProxyMode}|${savedTermProxyUrl}|${savedTermProxyNoProxy}`
  if (termProxySyncKey !== lastTermProxySync && !savingTermProxy) {
    setLastTermProxySync(termProxySyncKey)
    setTermProxyMode(savedTermProxyMode)
    setTermProxyUrl(savedTermProxyUrl)
    setTermProxyNoProxy(savedTermProxyNoProxy)
    setTermProxyError(null)
  }
  const termProxyCustomDirty =
    termProxyMode === "custom" &&
    (savedTermProxyMode !== "custom" ||
      termProxyUrl.trim() !== savedTermProxyUrl.trim() ||
      termProxyNoProxy.trim() !== savedTermProxyNoProxy.trim())

  const saveTerminalProxy = async (next: { mode: ProxyMode; url: string; noProxy: string }) => {
    if (!tunnelManager || !device) return
    setSavingTermProxy(true)
    setTermProxyError(null)
    try {
      const updated = await tunnelManager.updateDeviceSettings(device, {
        terminal_proxy: {
          mode: next.mode,
          url: next.url.trim() ? next.url.trim() : null,
          no_proxy: next.noProxy.trim() ? next.noProxy.trim() : null,
        },
      })
      onSettings(updated)
      const persisted = updated.terminal_proxy
      const finalMode: ProxyMode = persisted?.mode ?? next.mode
      const finalUrl = persisted?.url ?? next.url.trim()
      const finalNoProxy = persisted?.no_proxy ?? next.noProxy.trim()
      setTermProxyMode(finalMode)
      setTermProxyUrl(finalUrl)
      setTermProxyNoProxy(finalNoProxy)
      setLastTermProxySync(`${finalMode}|${finalUrl}|${finalNoProxy}`)
      toast.success(t("proxy.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      setTermProxyMode(savedTermProxyMode)
      setTermProxyUrl(savedTermProxyUrl)
      setTermProxyNoProxy(savedTermProxyNoProxy)
    } finally {
      setSavingTermProxy(false)
    }
  }

  const handleTermProxyModeChange = (nextMode: ProxyMode) => {
    setTermProxyError(null)
    setTermProxyMode(nextMode)
    if (nextMode === "custom") return
    if (nextMode === savedTermProxyMode) return
    void saveTerminalProxy({ mode: nextMode, url: savedTermProxyUrl, noProxy: savedTermProxyNoProxy })
  }

  const handleSaveTermCustomProxy = () => {
    const invalid = validateProxyUrlClient(termProxyUrl)
    if (invalid === "required") {
      setTermProxyError(t("proxy.urlRequired"))
      return
    }
    if (invalid === "invalid") {
      setTermProxyError(t("proxy.urlInvalid"))
      return
    }
    void saveTerminalProxy({
      mode: "custom",
      url: termProxyUrl.trim(),
      noProxy: termProxyNoProxy.trim(),
    })
  }
  const [folderOpen, setFolderOpen] = useState(false)
  const [unpinOpen, setUnpinOpen] = useState(false)
  const [unpinning, setUnpinning] = useState(false)
  const [confirmMode, setConfirmMode] = useState<"encrypted" | "normal" | null>(null)
  const [switchingMode, setSwitchingMode] = useState(false)
  const [remoteBusy, setRemoteBusy] = useState(false)
  const [cloudMcpBusy, setCloudMcpBusy] = useState(false)
  const [preferMode, setPreferMode] = useState<DeviceMode>("normal")
  const [localOnlyProfiles, setLocalOnlyProfiles] = useState<string[]>([])
  const [revokeTarget, setRevokeTarget] = useState<PairedClientEntry | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [pairedClients, setPairedClients] = useState<PairedClientEntry[]>([])
  const [clientFingerprints, setClientFingerprints] = useState<Record<string, string>>({})
  const clientFpRequestedRef = useRef(new Set<string>())
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setDraftName(name)
      setLastSyncedName(name)
    }
  } else if (name !== lastSyncedName) {
    setLastSyncedName(name)
    if (draftName === lastSyncedName && !renaming) {
      setDraftName(name)
    }
  }

  const desktop = isDesktopApp()
  const bridge = desktop ? getDesktopBridge() : null
  const localBridge = isLocal ? bridge : null
  const localStatus = desktopState?.status ?? null
  const localConn = desktopState?.localConnection ?? null
  const localOwnership = desktopState?.ownership ?? "stopped"
  const localConnectorReady = localOwnership === "managed" || localOwnership === "attached"
  const localLoggedIn = Boolean(localStatus?.logged_in)
  const localEnrolled = Boolean(localStatus?.mode)
  const localOnline = Boolean(localStatus?.online)
  const activeProfileId = localStatus?.active_profile_id ?? null
  const canSwitchLocalMode = Boolean(localBridge && localLoggedIn && localEnrolled)
  const effectiveLocalMode: DeviceMode = localEnrolled
    ? (localStatus?.mode ?? "normal")
    : preferMode

  const isLan = Boolean(device && isLanDevice(device))
  const showLanTab = !isShared && !isLan && (Boolean(isLocal && localBridge?.lan) || Boolean(tunnelManager))
  // External Control tab is shown on all owned normal devices AND on local encrypted Desktop devices
  // (where it controls loopback `127.0.0.1` Local MCP only; Cloud MCP remains strictly blocked).
  const showPermissionsTab = !isShared && !isLan && (!encrypted || Boolean(isLocal && bridge))
  const showEncryptionTab = !isLan && (!isShared || encrypted)
  const showSharingTab = !isShared && !isLan && Boolean(accountId)
  const showPluginsTab = !isShared && Boolean(tunnelManager)

  const sections: SplitSection<DeviceSection>[] = [
    { id: "general", label: t("settings.nav.general"), Icon: SlidersHorizontalIcon },
    ...(showLanTab
      ? [{ id: "lan" as const, label: t("lan.tab"), Icon: WifiIcon }]
      : []),
    ...(showEncryptionTab
      ? [
          {
            id: "encryption" as const,
            label: t("device.navRemoteEncryption"),
            Icon: encrypted ? LockIcon : ShieldCheckIcon,
          },
        ]
      : []),
    ...(showPermissionsTab
      ? [{ id: "permissions" as const, label: t("device.permissions"), Icon: ZapIcon }]
      : []),
    ...(showSharingTab
      ? [{ id: "sharing" as const, label: t("device.navSharing"), Icon: UsersIcon }]
      : []),
    ...(showPluginsTab
      ? [{ id: "plugins" as const, label: t("plugins.tab"), Icon: BlocksIcon }]
      : []),
    { id: "hidden", label: t("device.navHidden"), Icon: EyeOffIcon },
  ]
  const shown = (sections.find((s) => s.id === section) ?? sections[0]).id

  const hiddenItems = useMemo(() => {
    if (!device) return { hiddenProjects: [], hiddenSessions: [] }
    return collectHiddenItemsForDevice(device.id, sessions, deviceProjectsMap[device.id] ?? [], {
      tempContext,
      localPins,
    })
  }, [device, deviceProjectsMap, localPins, sessions, tempContext])

  const deviceIdForHidden = device?.id ?? null
  useEffect(() => {
    if (!open || shown !== "hidden" || !deviceIdForHidden || !online) return
    void refreshDeviceProjects(deviceIdForHidden)
  }, [deviceIdForHidden, online, open, refreshDeviceProjects, shown])

  const restoreProject = async (projectId: string) => {
    if (!device) return
    const key = `proj:${projectId}`
    setRestoringKey(key)
    try {
      await updateDeviceProject(device.id, projectId, { archived: false })
      toast.success(t("device.unhiddenToast"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRestoringKey((prev) => (prev === key ? null : prev))
    }
  }

  const restoreSession = async (sessionId: string) => {
    if (!device) return
    const key = `sess:${sessionId}`
    setRestoringKey(key)
    try {
      const res = await setDeviceSessionHidden(device.id, sessionId, false)
      if (res.unhidParentProject) {
        const projLabel = formatProjectDisplayName(
          res.unhidParentProject.cwd,
          res.unhidParentProject.name,
          t("newConv.homeDirectory")
        )
        toast.success(t("conv.unhiddenWithProjectToast", { project: projLabel }))
      } else {
        toast.success(t("conv.unhiddenToast"))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRestoringKey((prev) => (prev === key ? null : prev))
    }
  }

  const call = async (task: () => Promise<unknown>, ok?: string) => {
    try {
      await task()
      if (ok) toast.success(ok)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    if (!open || !localBridge) return
    let alive = true
    void localBridge.settings
      .get()
      .then((s) => {
        if (alive && Array.isArray(s.localOnlyProfiles)) {
          setLocalOnlyProfiles(s.localOnlyProfiles)
        }
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [localBridge, open])

  const hasPendingPairings = Boolean(
    localBridge && desktopState?.pendingPairings.some((p) => isActionablePairingStatus(p.status))
  )

  const canReadPaired = !isShared && Boolean(trust || isLocal)
  const [pairedLoading, setPairedLoading] = useState(false)
  const [pairedError, setPairedError] = useState<string | null>(null)
  const loadPaired = useCallback(async () => {
    if (!encrypted || !canReadPaired) return
    setPairedLoading(true)
    setPairedError(null)
    try {
      if (localBridge) {
        try {
          const res = await localBridge.pairings.listClients()
          setPairedClients(
            res.clients.map((c) => {
              const p = c.platform
              const platform: PairedClientEntry["platform"] =
                p === "ios" || p === "android" || p === "desktop" || p === "web" || p === "cli" ? p : "web"
              return {
                client_pub: c.client_pub_key,
                label: c.client_label,
                platform,
                paired_at: c.paired_at,
                ...(c.role ? { role: c.role } : {}),
                ...(c.share_id !== undefined ? { share_id: c.share_id } : {}),
                ...(c.user_id !== undefined ? { user_id: c.user_id } : {}),
                ...(c.user_display_name !== undefined ? { user_display_name: c.user_display_name } : {}),
              }
            })
          )
          return
        } catch (err) {
          if (!tunnelManager || !device || !online) {
            setPairedError(err instanceof Error ? err.message : String(err))
            return
          }
        }
      }
      if (!tunnelManager || !device || !online) return
      const paired = await tunnelManager.listPairedClients(device)
      setPairedClients(paired.clients)
    } catch (err) {
      setPairedError(err instanceof Error ? err.message : String(err))
    } finally {
      setPairedLoading(false)
    }
  }, [canReadPaired, device, encrypted, localBridge, online, tunnelManager])

  const refreshLocalAfterModeChange = async (
    nextStatus?: { device_id?: string | null; mode?: DeviceMode | null; e2e_public_key?: string | null } | null
  ) => {
    await refreshDesktopState?.()
    await refreshDevices?.()
    const localId = nextStatus?.device_id ?? localConn?.deviceId ?? device?.id
    if (tunnelManager && localId) {
      const nextMode: DeviceMode = nextStatus?.mode ?? device?.mode_hint ?? "normal"
      void deviceInfoCache.load(
        tunnelManager,
        {
          id: localId,
          mode_hint: nextMode,
          presence: "online",
          ...(nextStatus?.e2e_public_key !== undefined
            ? { e2e_public_key_hint: nextStatus.e2e_public_key }
            : {}),
        },
        true
      )
    }
  }

  const toggleLocalRemoteAccess = async (checked: boolean) => {
    if (!localBridge) return
    setRemoteBusy(true)
    try {
      if (localConn?.deviceId && tunnelManager) {
        await tunnelManager.closeDevice(localConn.deviceId).catch(() => undefined)
      }
      let nextStatus: Awaited<ReturnType<typeof localBridge.auth.goOnline>> | null = null
      if (checked) {
        if (localEnrolled) {
          nextStatus = await localBridge.auth.goOnline()
        } else {
          if (activeProfileId && localOnlyProfiles.includes(activeProfileId)) {
            const next = localOnlyProfiles.filter((id) => id !== activeProfileId)
            setLocalOnlyProfiles(next)
            await localBridge.settings.update?.({ localOnlyProfiles: next }).catch(() => undefined)
          }
          nextStatus = await localBridge.auth.enrollOnline(preferMode)
        }
      } else {
        nextStatus = await localBridge.auth.goOffline()
      }
      await refreshLocalAfterModeChange(nextStatus)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRemoteBusy(false)
    }
  }

  const switchLocalMode = async (nextMode: "encrypted" | "normal") => {
    if (!localBridge) return
    setSwitchingMode(true)
    try {
      if (localConn?.deviceId && tunnelManager) {
        await tunnelManager.closeDevice(localConn.deviceId).catch(() => undefined)
      }
      const nextStatus = await localBridge.auth.switchMode(nextMode)
      await refreshLocalAfterModeChange(nextStatus)
      setConfirmMode(null)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSwitchingMode(false)
    }
  }

  const pairedClientsRevision = useSyncExternalStore(
    deviceInfoCache.subscribe,
    () => deviceInfoCache.getPairedClientsRevision(tunnelManager, device?.id),
    () => 0
  )

  useEffect(() => {
    if (!open || shown !== "encryption") return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadPaired()
    })
    return () => {
      alive = false
    }
  }, [loadPaired, open, pairedClientsRevision, shown])

  useEffect(() => {
    let alive = true
    for (const client of pairedClients) {
      const key = client.client_pub
      if (!key || clientFpRequestedRef.current.has(key)) continue
      clientFpRequestedRef.current.add(key)
      void formatKeyFingerprint(key)
        .then((fp) => {
          if (alive) {
            setClientFingerprints((prev) => (prev[key] === fp ? prev : { ...prev, [key]: fp }))
          } else {
            clientFpRequestedRef.current.delete(key)
          }
        })
        .catch(() => {
          clientFpRequestedRef.current.delete(key)
        })
    }
    return () => {
      alive = false
    }
  }, [pairedClients])

  const saveName = () => {
    const next = draftName.trim()
    if (!next || next === name) {
      setDraftName(name)
      return
    }
    setRenaming(true)
    const runRename = onRename
      ? () => onRename(next)
      : () => (device ? updateDeviceAppearance(device.id, { name: next }) : Promise.resolve())
    void call(runRename, t("common.saved")).finally(() => setRenaming(false))
  }

  const idleSleepLabel = (seconds: number | null) => {
    if (seconds == null || seconds === 0) return t("device.idleSleepNever")
    if (seconds % 3600 === 0) return t("device.idleSleepHours", { count: seconds / 3600 })
    return t("device.idleSleepMinutes", { count: Math.max(1, Math.round(seconds / 60)) })
  }

  const idleSleepChoices = (() => {
    const cur = settings?.idle_sleep_seconds ?? null
    const base = cur != null && cur > 0 && !IDLE_SLEEP_OPTIONS.includes(cur) ? [...IDLE_SLEEP_OPTIONS, cur] : IDLE_SLEEP_OPTIONS
    return base
      .toSorted((a, b) => {
        if (a == null && b == null) return 0
        if (a == null) return 1
        if (b == null) return -1
        return a - b
      })
      .map((s) => ({ value: s == null ? "never" : String(s), label: idleSleepLabel(s) }))
  })()

  const fingerprintValue = fingerprint ?? trust?.device_pub ?? ""
  const effectiveLocalAllowLocalMcp = localStatus
    ? typeof localStatus.allow_local_mcp === "boolean"
      ? localStatus.allow_local_mcp
      : Boolean(localStatus.allow_mcp)
    : Boolean(settings?.allow_local_mcp ?? settings?.allow_mcp)
  const effectiveLocalAllowCloudMcp = encrypted || !localEnrolled
    ? false
    : localStatus
      ? typeof localStatus.allow_cloud_mcp === "boolean"
        ? localStatus.allow_cloud_mcp
        : Boolean(localStatus.allow_mcp)
      : Boolean(settings?.allow_cloud_mcp ?? settings?.allow_mcp)

  const handleCloudMcpToggle = async (checked: boolean) => {
    if (!bridge || !localStatus || encrypted || !localEnrolled) return
    setCloudMcpBusy(true)
    try {
      const res = bridge.auth.setMcpPolicy
        ? await bridge.auth.setMcpPolicy({ allowCloudMcp: checked })
        : await bridge.auth.setMcp(checked)
      const actual =
        typeof res?.allow_cloud_mcp === "boolean"
          ? res.allow_cloud_mcp
          : Boolean(res?.allow_mcp)
      await refreshDesktopState?.()
      if (tunnelManager && device && online) {
        void tunnelManager
          .getDeviceSettings(device)
          .then(onSettings)
          .catch(() => undefined)
      }
      if (actual !== checked) {
        throw new Error(t("devices.mcpToggleFailed"))
      }
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCloudMcpBusy(false)
    }
  }

  return (
    <>
      <SplitDialog
        open={open}
        onOpenChange={onOpenChange}
        title={name}
        description={t("device.settingsDesc", { name })}
        sections={sections}
        section={section}
        onSection={onSection}
        inline={inline}
        hideInlineHeader={hideInlineHeader}
      >
        <div className="space-y-6">
          {shown === "general" && (
            <>
              {isLan && device && device.lan_relay_host_id && device.lan_relay_host_name && (
                <LanPeerConnectionSection
                  device={device}
                  onNavigateHostSettings={(hostId) => {
                    onOpenChange(false)
                    if (onOpenHostLanSettings) {
                      onOpenHostLanSettings(hostId)
                    } else {
                      hostUi.navigate({ kind: "path", href: buildDeviceSettingsDeepLink(hostId, "lan") })
                    }
                  }}
                />
              )}
              <Group>
                <Card>
                  {isShared ? (
                    <Row
                      label={t("devices.deviceName")}
                      hint={t("devices.sharedBy", { owner: sharedOwner })}
                    >
                      <span className="truncate text-sm font-medium text-foreground">{name}</span>
                    </Row>
                  ) : (
                    <div className="space-y-1.5 py-3">
                      <div className="flex items-center justify-between gap-2">
                        <label className="text-sm text-foreground" htmlFor="device-name">
                          {t("devices.deviceName")}
                        </label>
                        {renaming && <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />}
                      </div>
                      <Input
                        id="device-name"
                        value={draftName}
                        maxLength={120}
                        disabled={renaming}
                        onChange={(e) => setDraftName(e.target.value)}
                        onBlur={saveName}
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return
                          if (e.key === "Enter") {
                            e.currentTarget.blur()
                          } else if (e.key === "Escape") {
                            e.stopPropagation()
                            setDraftName(name)
                            e.currentTarget.blur()
                          }
                        }}
                        autoComplete="off"
                      />
                    </div>
                  )}
                  {device && (
                    <div className="space-y-2.5 py-3">
                      <div className="flex items-baseline justify-between gap-2">
                        <div>
                          <div className="text-sm text-foreground">{t("device.color")}</div>
                          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                            {isShared ? t("device.colorLocalHint") : t("device.colorHint")}
                          </p>
                        </div>
                        <span className="shrink-0 text-xs text-muted-foreground">{t(activeColor.labelKey)}</span>
                      </div>
                      <DeviceColorSwatchGroup
                        value={activeColor.id}
                        ariaLabel={t("device.color")}
                        onChange={(colorId) =>
                          void call(
                            () =>
                              isShared
                                ? updateSharedDeviceColor(device.id, colorId)
                                : updateDeviceAppearance(device.id, { color: colorId }),
                            t("common.saved")
                          )
                        }
                      />
                    </div>
                  )}
                  {!isShared &&
                    (settings ? (
                    <>
                      <Row label={t("device.idleSleep")} hint={t("device.idleSleepHint")}>
                        <DropdownSelect
                          value={settings.idle_sleep_seconds == null || settings.idle_sleep_seconds === 0 ? "never" : String(settings.idle_sleep_seconds)}
                          options={idleSleepChoices}
                          disabled={!online || !tunnelManager || !device}
                          onChange={(val) =>
                            void call(async () => {
                              if (!tunnelManager || !device) return
                              const nextVal = val === "never" ? null : Number(val)
                              onSettings(await tunnelManager.updateDeviceSettings(device, { idle_sleep_seconds: nextVal }))
                            }, t("common.saved"))
                          }
                          label={t("device.idleSleep")}
                          align="end"
                        />
                      </Row>
                      <Row label={t("device.sortMode")} hint={t("device.sortModeHint")}>
                        <DropdownSelect
                          value={settings.sort_mode ?? "recent"}
                          options={[
                            { value: "recent", label: t("device.sortRecent") },
                            { value: "manual", label: t("device.sortManual") },
                          ]}
                          disabled={!online || !tunnelManager || !device}
                          onChange={(val) =>
                            void call(async () => {
                              if (!tunnelManager || !device) return
                              const nextSortMode = val === "manual" ? "manual" : "recent"
                              onSettings(
                                await tunnelManager.updateDeviceSettings(device, {
                                  sort_mode: nextSortMode,
                                })
                              )
                              if (nextSortMode === "recent" && (prefs.projectOrder?.length ?? 0) > 0) {
                                setPrefs({ projectOrder: [] })
                              }
                              void refreshDeviceProjects(device.id)
                            }, t("common.saved"))
                          }
                          label={t("device.sortMode")}
                          align="end"
                        />
                      </Row>
                      <Row
                        label={t("device.defaultCwd")}
                        hint={
                          settings.default_cwd ? tildePath(settings.default_cwd) : t("device.defaultCwdUnset")
                        }
                      >
                        <div className="flex items-center gap-1.5">
                          {settings.default_cwd && (
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={!online || !tunnelManager || !device}
                              onClick={() =>
                                void call(async () => {
                                  if (!tunnelManager || !device) return
                                  onSettings(await tunnelManager.updateDeviceSettings(device, { default_cwd: null }))
                                }, t("common.saved"))
                              }
                            >
                              {t("device.clear")}
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!online || !tunnelManager || !device}
                            onClick={() => setFolderOpen(true)}
                          >
                            <FolderIcon className="size-3.5" />
                            {t("device.chooseFolder")}
                          </Button>
                        </div>
                      </Row>
                    </>
                  ) : (
                    <Note>{online ? t("common.loading") : t("device.settingsOffline")}</Note>
                  ))}
                </Card>
              </Group>
              {!isShared && settings && (
                <Group
                  title={t("proxy.terminalTitle")}
                  description={
                    <>
                      {t("proxy.terminalDesc")}
                      <HelpLearnMoreLink
                        href="/help/proxies#why-isolated"
                        onNavigate={() => onOpenChange(false)}
                      />
                    </>
                  }
                >
                  <ProxyConfigCard
                    idPrefix={`device-${device?.id ?? "current"}-terminal`}
                    mode={termProxyMode}
                    url={termProxyUrl}
                    noProxy={termProxyNoProxy}
                    disabled={!online || !tunnelManager || !device}
                    saving={savingTermProxy}
                    dirty={termProxyCustomDirty}
                    error={termProxyError}
                    directLabel={t("proxy.terminalModeDirect")}
                    modeHint={
                      termProxyMode === "system"
                        ? t("proxy.terminalHintSystem")
                        : termProxyMode === "direct"
                          ? t("proxy.terminalHintDirect")
                          : t("proxy.terminalHintCustom")
                    }
                    onModeChange={handleTermProxyModeChange}
                    onUrlChange={(nextUrl) => {
                      setTermProxyUrl(nextUrl)
                      if (termProxyError) setTermProxyError(null)
                    }}
                    onNoProxyChange={setTermProxyNoProxy}
                    onSaveCustom={handleSaveTermCustomProxy}
                  />
                </Group>
              )}
              {isLan && device && !(device.lan_relay_host_id && device.lan_relay_host_name) && (
                <LanPeerConnectionSection
                  device={device}
                  onRemoved={() => {
                    onOpenChange(false)
                    onLeftShare?.()
                  }}
                />
              )}
              {!isShared && !isLan && device && (
                <DeviceRemoteUpdateCard
                  open={open && shown === "general"}
                  deviceName={name}
                  tunnelManager={tunnelManager}
                  device={device}
                  online={online}
                />
              )}
              {!isShared && !isLan && device && (
                <DeviceWebLinkCard
                  deviceId={device.id}
                  isLan={isLan}
                  isShared={isShared}
                  webOrigin={webOrigin}
                />
              )}
              {!isShared && (
                <DeviceTelemetryGroup
                  isLocal={isLocal}
                  online={online}
                  device={device}
                  tunnelManager={tunnelManager}
                  settings={settings}
                  onSettings={onSettings}
                  onNavigatePrivacy={() => onOpenChange(false)}
                />
              )}
              <Group title={t("device.info")}>
                <div className="rounded-2xl bg-card px-4 py-3">
                  <DetailList items={details} />
                </div>
              </Group>
              {isShared && device && accountId ? (
                <Group>
                  <Card>
                    <Row label={t("sharing.leaveTitle")} hint={t("sharing.leaveHint")}>
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        onClick={() => setLeaveOpen(true)}
                      >
                        <LogOutIcon className="size-3.5" />
                        {t("sharing.leaveAction")}
                      </Button>
                    </Row>
                  </Card>
                </Group>
              ) : (
                onDelete && (
                  <Group>
                    <Card>
                      <Row
                        label={isLocal ? t("desktop.unbindDevice") : t("device.delete")}
                        hint={isLocal ? t("desktop.unbindConfirmDesc") : t("devices.deleteConfirmDesc")}
                      >
                        <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={onDelete}>
                          <LogOutIcon className="size-3.5" />
                          {isLocal ? t("desktop.unbindDevice") : t("device.delete")}
                        </Button>
                      </Row>
                    </Card>
                  </Group>
                )
              )}
            </>
          )}

          {shown === "lan" &&
            (isLocal && localBridge?.lan ? (
              <DeviceLanSettings
                active={open && shown === "lan"}
                onNavigateHelp={() => onOpenChange(false)}
              />
            ) : device ? (
              <RemoteHostLanSettings
                active={open && shown === "lan"}
                device={device}
                deviceName={name}
                tunnelManager={tunnelManager}
                online={online}
                unpaired={Boolean(encrypted && !trust && !isLocal)}
              />
            ) : null)}

          {shown === "encryption" && isLocal && localBridge && (
            <>
              <Group title={t("device.remoteAccessTitle")}>
                <Card>
                  <Row
                    label={t("desktop.remoteControlToggle")}
                    hint={
                      !localLoggedIn
                        ? t("desktop.remoteSignInRequiredHint")
                        : localOnline
                          ? t("desktop.remoteControlEnabledHint")
                          : t("desktop.remoteControlDisabledHint")
                    }
                  >
                    {!localLoggedIn ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          onOpenChange(false)
                          openSignIn()
                        }}
                      >
                        {t("signIn.title")}
                      </Button>
                    ) : (
                      <Switch
                        checked={localOnline}
                        disabled={!localConnectorReady || remoteBusy || switchingMode}
                        aria-label={t("desktop.remoteControlToggle")}
                        onCheckedChange={(checked) => void toggleLocalRemoteAccess(Boolean(checked))}
                      />
                    )}
                  </Row>

                  {localLoggedIn && (
                    <Row
                      label={t("device.protectionLevel")}
                      hint={
                        <>
                          {effectiveLocalMode === "encrypted"
                            ? t("device.protectionEncryptedHint")
                            : t("device.protectionStandardHint")}
                          <HelpLearnMoreLink
                            href="/help/security#protection-levels"
                            onNavigate={() => onOpenChange(false)}
                          />
                        </>
                      }
                    >
                      <div className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1">
                        {(["normal", "encrypted"] as const).map((tier) => {
                          const selected = effectiveLocalMode === tier
                          return (
                            <button
                              key={tier}
                              type="button"
                              aria-pressed={selected}
                              disabled={!localConnectorReady || switchingMode || remoteBusy}
                              onClick={() => {
                                if (selected) return
                                if (canSwitchLocalMode) {
                                  setConfirmMode(tier)
                                } else {
                                  setPreferMode(tier)
                                }
                              }}
                              className={cn(
                                "flex h-7 items-center gap-1.5 rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50",
                                selected
                                  ? "bg-secondary font-medium text-foreground"
                                  : "text-muted-foreground hover:text-foreground"
                              )}
                            >
                              {tier === "encrypted" && (
                                <LockIcon className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                              )}
                              {tier === "encrypted"
                                ? t("devices.modeEncrypted")
                                : t("devices.modeNormal")}
                            </button>
                          )
                        })}
                      </div>
                    </Row>
                  )}
                </Card>
              </Group>

              {hasPendingPairings && (
                <Group title={t("desktop.sasPendingTitle")}>
                  <Card>
                    <PendingPairingsList onResolved={() => void loadPaired()} />
                  </Card>
                </Group>
              )}

              {encrypted && canReadPaired && (
                <Group title={t("devices.pairedClients")} description={t("device.approvedDevicesHint")}>
                  <Card>
                    {pairedLoading && pairedClients.length === 0 ? (
                      <Note>{t("common.loading")}</Note>
                    ) : pairedError && pairedClients.length === 0 ? (
                      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                        <span className="min-w-0 flex-1 text-destructive">
                          {t("devices.pairedClientsLoadFailed")}
                        </span>
                        <Button type="button" variant="outline" size="xs" onClick={() => void loadPaired()}>
                          {t("wb.retry")}
                        </Button>
                      </div>
                    ) : pairedClients.length === 0 ? (
                      <Note>{t("devices.noPairedClients")}</Note>
                    ) : (
                      pairedClients.map((client) => {
                        const verified = isVerifiedAppPlatform(client.platform)
                        const pairedDate = formatPairedDate(client.paired_at)
                        const fp = clientFingerprints[client.client_pub]
                        const collaborator = client.role === "collaborator"
                        const collaboratorLabel = client.user_display_name?.trim()
                        const hintParts = [
                          collaborator && collaboratorLabel ? collaboratorLabel : null,
                          pairedDate
                            ? t("device.pairedOnDate", { date: pairedDate })
                            : fp
                              ? `${t("settings.fingerprint")} ${fp}`
                              : null,
                        ].filter(Boolean)
                        const hintText = hintParts.length > 0 ? hintParts.join(" · ") : undefined
                        return (
                          <Row
                            key={client.client_pub}
                            label={
                              <span className="inline-flex flex-wrap items-center gap-2">
                                <span>{client.label || client.platform}</span>
                                {collaborator && (
                                  <Badge variant="warning">
                                    <UsersIcon className="size-3" />
                                    {t("device.pairedRoleCollaborator")}
                                  </Badge>
                                )}
                                <span
                                  className={cn(
                                    "inline-flex items-center gap-1 text-xs font-normal",
                                    verified ? "text-success" : "text-muted-foreground"
                                  )}
                                >
                                  <span
                                    className={cn(
                                      "size-1.5 rounded-full",
                                      verified ? "bg-success" : "bg-muted-foreground/60"
                                    )}
                                    aria-hidden="true"
                                  />
                                  {verified ? t("e2ee.trustVerifiedApp") : t("e2ee.trustWebBrowser")}
                                </span>
                              </span>
                            }
                            hint={hintText}
                          >
                            <Button
                              variant="outline"
                              size="sm"
                              className="text-destructive hover:text-destructive"
                              onClick={() => setRevokeTarget(client)}
                            >
                              {t("e2ee.revoke")}
                            </Button>
                          </Row>
                        )
                      })
                    )}
                  </Card>
                </Group>
              )}

              {encrypted && fingerprintValue && (
                <details className="group rounded-2xl bg-card px-4 py-3">
                  <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronRightIcon
                      className="size-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                      aria-hidden="true"
                    />
                    <span>{t("device.viewLocalFingerprint")}</span>
                  </summary>
                  <div className="mt-3 border-t border-border/60 pt-3">
                    <CopyableValue
                      label={t("devices.pairFingerprint")}
                      value={fingerprintValue}
                      copyLabel={t("common.copy")}
                      copyFailedLabel={t("common.copyFailed")}
                    />
                  </div>
                </details>
              )}
            </>
          )}

          {shown === "encryption" && !(isLocal && localBridge) && !encrypted && (
            <Group
              description={
                <>
                  {t("e2ee.offDesc")}
                  <HelpLearnMoreLink
                    href="/help/security#protection-levels"
                    onNavigate={() => onOpenChange(false)}
                  />
                </>
              }
            >
              <Card>
                <Row label={t("e2ee.offTitle")} hint={t("e2ee.offHow")} />
              </Card>
            </Group>
          )}

          {shown === "encryption" && !(isLocal && localBridge) && encrypted && (
            <>
              <Group
                description={
                  <>
                    {t(desktop ? "devices.greenLockDesc" : "devices.greyLockDesc")}
                    <HelpLearnMoreLink
                      href="/help/security#pairing"
                      onNavigate={() => onOpenChange(false)}
                    />
                  </>
                }
              >
                <Card>
                  <Row
                    label={trust ? t(desktop ? "e2ee.pairedDesktop" : "e2ee.paired") : t("devices.unpaired")}
                    hint={trust ? t(desktop ? "e2ee.pairedHintDesktop" : "e2ee.pairedHint") : t("devices.unpairedHint")}
                  >
                    <Button variant={trust ? "outline" : "default"} size="sm" onClick={onPair}>
                      {trust ? t("e2ee.pairAgain") : t("e2ee.pair")}
                    </Button>
                  </Row>
                  {trust && (
                    <Row
                      label={t("device.removePin")}
                      hint={t(desktop ? "e2ee.removePinHintDesktop" : "e2ee.removePinHint")}
                    >
                      <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setUnpinOpen(true)}>
                        {t("settings.unpairDevice")}
                      </Button>
                    </Row>
                  )}
                </Card>
              </Group>

              {canReadPaired && (
                <Group title={t("devices.pairedClients")} description={t("device.approvedDevicesHint")}>
                  <Card>
                    {pairedLoading && pairedClients.length === 0 ? (
                      <Note>{t("common.loading")}</Note>
                    ) : pairedError && pairedClients.length === 0 ? (
                      <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                        <span className="min-w-0 flex-1 text-destructive">
                          {t("devices.pairedClientsLoadFailed")}
                        </span>
                        <Button type="button" variant="outline" size="xs" onClick={() => void loadPaired()}>
                          {t("wb.retry")}
                        </Button>
                      </div>
                    ) : pairedClients.length === 0 ? (
                      <Note>{t("devices.noPairedClients")}</Note>
                    ) : (
                      pairedClients.map((client) => {
                        const verified = isVerifiedAppPlatform(client.platform)
                        const pairedDate = formatPairedDate(client.paired_at)
                        const fp = clientFingerprints[client.client_pub]
                        const collaborator = client.role === "collaborator"
                        const collaboratorLabel = client.user_display_name?.trim()
                        const hintParts = [
                          collaborator && collaboratorLabel ? collaboratorLabel : null,
                          pairedDate
                            ? t("device.pairedOnDate", { date: pairedDate })
                            : fp
                              ? `${t("settings.fingerprint")} ${fp}`
                              : null,
                        ].filter(Boolean)
                        const hintText = hintParts.length > 0 ? hintParts.join(" · ") : undefined
                        return (
                          <Row
                            key={client.client_pub}
                            label={
                              <span className="inline-flex flex-wrap items-center gap-2">
                                <span>{client.label || client.platform}</span>
                                {collaborator && (
                                  <Badge variant="warning">
                                    <UsersIcon className="size-3" />
                                    {t("device.pairedRoleCollaborator")}
                                  </Badge>
                                )}
                                <span
                                  className={cn(
                                    "inline-flex items-center gap-1 text-xs font-normal",
                                    verified ? "text-success" : "text-muted-foreground"
                                  )}
                                >
                                  <span
                                    className={cn(
                                      "size-1.5 rounded-full",
                                      verified ? "bg-success" : "bg-muted-foreground/60"
                                    )}
                                    aria-hidden="true"
                                  />
                                  {verified ? t("e2ee.trustVerifiedApp") : t("e2ee.trustWebBrowser")}
                                </span>
                              </span>
                            }
                            hint={hintText}
                          >
                            <Button
                              variant="outline"
                              size="sm"
                              className="text-destructive hover:text-destructive"
                              disabled={!online}
                              onClick={() => setRevokeTarget(client)}
                            >
                              {t("e2ee.revoke")}
                            </Button>
                          </Row>
                        )
                      })
                    )}
                  </Card>
                </Group>
              )}

              {fingerprintValue && (
                <details className="group rounded-2xl bg-card px-4 py-3">
                  <summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground select-none hover:text-foreground [&::-webkit-details-marker]:hidden">
                    <ChevronRightIcon
                      className="size-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
                      aria-hidden="true"
                    />
                    <span>{t("device.viewFingerprint")}</span>
                  </summary>
                  <div className="mt-3 border-t border-border/60 pt-3">
                    <CopyableValue
                      label={t("devices.pairFingerprint")}
                      value={fingerprintValue}
                      copyLabel={t("common.copy")}
                      copyFailedLabel={t("common.copyFailed")}
                    />
                  </div>
                </details>
              )}
            </>
          )}

          {shown === "permissions" && (
            isLocal && bridge ? (
              <div className="space-y-6" data-slot="device-external-control-panel">
                <Group>
                  <Card>
                    <LocalMcpRows
                      bridge={bridge}
                      allowMcp={effectiveLocalAllowLocalMcp}
                      disabled={!localStatus}
                      label={t("devices.allowLocalMcp")}
                      hint={t("devices.allowLocalMcpDesc")}
                      onToggle={async (checked) => {
                        const res = bridge.auth.setMcpPolicy
                          ? await bridge.auth.setMcpPolicy({ allowLocalMcp: checked })
                          : await bridge.auth.setMcp(checked)
                        const actual =
                          typeof res?.allow_local_mcp === "boolean"
                            ? res.allow_local_mcp
                            : Boolean(res?.allow_mcp)
                        await refreshDesktopState?.()
                        if (tunnelManager && device && online) {
                          void tunnelManager
                            .getDeviceSettings(device)
                            .then(onSettings)
                            .catch(() => undefined)
                        }
                        if (actual !== checked) {
                          throw new Error(t("devices.mcpToggleFailed"))
                        }
                        toast.success(t("common.saved"))
                      }}
                    />
                  </Card>
                </Group>

                <Group>
                  <Card>
                    <Row
                      label={t("devices.allowCloudMcp")}
                      hint={
                        encrypted
                          ? t("devices.allowCloudMcpEncryptedHint")
                          : !localEnrolled
                            ? t("devices.allowCloudMcpOfflineHint")
                            : t("devices.allowCloudMcpDesc")
                      }
                    >
                      <Switch
                        checked={effectiveLocalAllowCloudMcp}
                        disabled={!localStatus || encrypted || !localEnrolled || cloudMcpBusy}
                        aria-label={t("devices.allowCloudMcp")}
                        onCheckedChange={(checked) => void handleCloudMcpToggle(Boolean(checked))}
                      />
                    </Row>
                  </Card>
                </Group>
              </div>
            ) : (
              <Group description={t("device.allowMcpRemoteHint")}>
                <Card>
                  {!settings ? (
                    <Note>{online ? t("common.loading") : t("newConv.offline")}</Note>
                  ) : (
                    <>
                      <Row label={t("devices.allowLocalMcp")} hint={t("devices.allowLocalMcpDesc")}>
                        <span className="text-sm text-muted-foreground">
                          {(settings.allow_local_mcp ?? settings.allow_mcp)
                            ? t("device.allowMcpEnabled")
                            : t("device.allowMcpDisabled")}
                        </span>
                      </Row>
                      <Row label={t("devices.allowCloudMcp")} hint={t("devices.allowCloudMcpDesc")}>
                        <span className="text-sm text-muted-foreground">
                          {(settings.allow_cloud_mcp ?? (encrypted ? false : settings.allow_mcp))
                            ? t("device.allowMcpEnabled")
                            : t("device.allowMcpDisabled")}
                        </span>
                      </Row>
                    </>
                  )}
                </Card>
              </Group>
            )
          )}

          {shown === "sharing" && !isShared && device && (
            <DeviceSharePanel
              deviceId={device.id}
              encrypted={encrypted}
              onRevokedMember={() => void loadPaired()}
              onNavigateHelp={() => onOpenChange(false)}
            />
          )}

          {shown === "plugins" && !isShared && (
            <DevicePluginsSection
              tunnelManager={tunnelManager}
              device={device}
              online={online}
              onPluginsChanged={onPluginsChanged}
            />
          )}

          {shown === "hidden" && (
            <div className="space-y-6" data-slot="device-hidden-panel">
              <p className="text-xs leading-relaxed text-muted-foreground">{t("device.hiddenIntro")}</p>
              {!online && (
                <Card>
                  <Note>{t("device.hiddenOfflineHint")}</Note>
                </Card>
              )}
              {hiddenItems.hiddenProjects.length === 0 && hiddenItems.hiddenSessions.length === 0 ? (
                <Card>
                  <div className="flex flex-col items-center gap-2 py-8 text-center">
                    <EyeOffIcon className="size-5 text-muted-foreground/70" aria-hidden="true" />
                    <p className="text-sm text-muted-foreground">{t("device.hiddenEmpty")}</p>
                  </div>
                </Card>
              ) : (
                <>
                  {hiddenItems.hiddenProjects.length > 0 && (
                    <Group title={t("device.hiddenProjectsTitle", { count: hiddenItems.hiddenProjects.length })}>
                      <Card>
                        {hiddenItems.hiddenProjects.map((entry) => {
                          const projLabel = formatProjectDisplayName(
                            entry.canonicalCwd,
                            entry.record.name,
                            t("newConv.homeDirectory")
                          )
                          const key = `proj:${entry.record.id}`
                          const busy = restoringKey === key
                          return (
                            <div
                              key={entry.record.id}
                              data-slot="hidden-project-row"
                              className="flex min-w-0 items-center justify-between gap-3 py-3"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                <FolderIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                <div className="min-w-0 flex-1">
                                  <p className="truncate text-sm font-medium text-foreground">{projLabel}</p>
                                  <div
                                    className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
                                    title={entry.record.cwd}
                                  >
                                    <span className="min-w-0 truncate">{tildePath(entry.canonicalCwd)}</span>
                                    {entry.hiddenSessionCount > 0 && (
                                      <span className="shrink-0">
                                        ·{" "}
                                        {t("device.hiddenProjectSessionsCount", {
                                          count: entry.hiddenSessionCount,
                                        })}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </div>
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={!online || busy}
                                onClick={() => void restoreProject(entry.record.id)}
                              >
                                {busy ? (
                                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                                ) : (
                                  <EyeIcon className="size-3.5" />
                                )}
                                {t("device.unhide")}
                              </Button>
                            </div>
                          )
                        })}
                      </Card>
                    </Group>
                  )}

                  {hiddenItems.hiddenSessions.length > 0 && (
                    <Group
                      title={t("device.hiddenConversationsTitle", {
                        count: hiddenItems.hiddenSessions.length,
                      })}
                    >
                      <Card>
                        {hiddenItems.hiddenSessions.map((entry) => {
                          const s = entry.session
                          const key = `sess:${s.id}`
                          const busy = restoringKey === key
                          const parentLabel = entry.parentProjectName
                            ? formatProjectDisplayName(
                                entry.projectCwd ?? s.cwd,
                                entry.parentProjectName,
                                t("newConv.homeDirectory")
                              )
                            : null
                          const locationPath = entry.projectCwd ?? (s.cwd || null)
                          const locationLabel = locationPath
                            ? formatProjectDisplayName(
                                locationPath,
                                entry.parentProjectName ?? undefined,
                                t("newConv.homeDirectory")
                              )
                            : null
                          return (
                            <div
                              key={s.id}
                              data-slot="hidden-session-row"
                              className="flex min-w-0 items-center justify-between gap-3 py-3"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-3">
                                <AgentIcon
                                  agent={s.agent}
                                  name={agentLabel(s.agent)}
                                  className="shrink-0 text-muted-foreground"
                                />
                                <div className="min-w-0 flex-1">
                                  <p className="truncate text-sm font-medium text-foreground">
                                    {s.title || t("wb.untitled")}
                                  </p>
                                  <div
                                    className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
                                    title={locationPath ? tildePath(locationPath) : undefined}
                                  >
                                    <span className="shrink-0">{agentLabel(s.agent)}</span>
                                    {locationLabel && (
                                      <span className="min-w-0 truncate">· {locationLabel}</span>
                                    )}
                                    <span className="shrink-0">· {shortAgo(s.updated_at, locale)}</span>
                                  </div>
                                  {parentLabel && (
                                    <p className="mt-0.5 truncate text-xs text-muted-foreground/80">
                                      {t("device.hiddenSessionParentNote", { name: parentLabel })}
                                    </p>
                                  )}
                                </div>
                              </div>
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={!online || busy}
                                onClick={() => void restoreSession(s.id)}
                              >
                                {busy ? (
                                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                                ) : (
                                  <EyeIcon className="size-3.5" />
                                )}
                                {t("device.unhide")}
                              </Button>
                            </div>
                          )
                        })}
                      </Card>
                    </Group>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </SplitDialog>

      <FolderPickerDialog
        open={folderOpen}
        onOpenChange={setFolderOpen}
        tunnelManager={tunnelManager}
        device={device}
        start={settings?.default_cwd ?? undefined}
        onPick={(path) => {
          setFolderOpen(false)
          void call(async () => {
            if (!tunnelManager || !device) return
            onSettings(await tunnelManager.updateDeviceSettings(device, { default_cwd: path }))
          }, t("common.saved"))
        }}
      />

      <ConfirmDialog
        open={unpinOpen}
        onOpenChange={(next) => {
          if (!unpinning) setUnpinOpen(next)
        }}
        title={t("device.removePin")}
        description={t(desktop ? "e2ee.removePinHintDesktop" : "e2ee.removePinHint")}
        confirmLabel={t("settings.unpairDevice")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={unpinning}
        onConfirm={async () => {
          setUnpinning(true)
          try {
            await onUnpin()
            setUnpinOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setUnpinning(false)
          }
        }}
      />
      <ConfirmDialog
        open={confirmMode === "encrypted"}
        onOpenChange={(next) => {
          if (!next && !switchingMode) setConfirmMode(null)
        }}
        title={t("desktop.switchEncryptedConfirmTitle")}
        description={t("desktop.switchEncryptedConfirmDesc")}
        confirmLabel={t("desktop.switchToEncrypted")}
        cancelLabel={t("common.cancel")}
        pending={switchingMode}
        onConfirm={() => switchLocalMode("encrypted")}
      />
      <ConfirmDialog
        open={confirmMode === "normal"}
        onOpenChange={(next) => {
          if (!next && !switchingMode) setConfirmMode(null)
        }}
        title={t("desktop.switchNormalConfirmTitle")}
        description={t("desktop.switchNormalConfirmDesc")}
        confirmLabel={t("desktop.switchToNormal")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={switchingMode}
        onConfirm={() => switchLocalMode("normal")}
      />
      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(open) => {
          if (!open && !revoking) setRevokeTarget(null)
        }}
        title={t("desktop.revokeClientConfirmTitle", {
          name: revokeTarget?.label || revokeTarget?.platform || "",
        })}
        description={t("desktop.revokeClientConfirmDesc")}
        confirmLabel={t("device.revokeClientConfirmAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={revoking}
        onConfirm={async () => {
          if (!revokeTarget) return
          const target = revokeTarget
          setRevoking(true)
          try {
            await call(async () => {
              if (localBridge) {
                await localBridge.pairings.revokeClient(target.client_pub)
                await refreshDesktopState?.()
              } else if (tunnelManager && device) {
                await tunnelManager.revokePairedClient(device, target.client_pub)
              }
              setPairedClients((prev) => prev.filter((c) => c.client_pub !== target.client_pub))
            }, t("common.saved"))
            setRevokeTarget(null)
          } finally {
            setRevoking(false)
          }
        }}
      />
      <ConfirmDialog
        open={leaveOpen}
        onOpenChange={(next) => {
          if (!leaving) setLeaveOpen(next)
        }}
        title={t("sharing.leaveConfirmTitle", { name })}
        description={t("sharing.leaveConfirmDesc")}
        confirmLabel={t("sharing.leaveConfirmAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={leaving}
        onConfirm={async () => {
          if (!accountId || !device) return
          setLeaving(true)
          try {
            await sharesClient.leaveSharedDevice(device.id)
            if (trust) {
              await onUnpin().catch(() => undefined)
            }
            await refreshDevices?.()
            setLeaveOpen(false)
            onOpenChange(false)
            hostUi.toast(t("sharing.leftDone", { name }), "success")
            onLeftShare?.()
          } catch (err) {
            hostUi.toast(err instanceof Error ? err.message : String(err), "danger")
          } finally {
            setLeaving(false)
          }
        }}
      />
    </>
  )
}
