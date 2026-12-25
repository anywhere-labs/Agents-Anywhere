"use client"

// Lightweight root provider tree for `AA_MOBILE_EMBED=1` and `/embed`:
//   - Zero IndexedDB vault reads, zero real Bearer tokens, zero WebSockets, zero Orches/QuickJS/Pi-Agent.
//   - Bridges `chrome.theme`, `chrome.locale`, `chrome.route` into document root + React context.
//   - Bridges `control-http.ts` relative paths via `MobileControlHttpAdapter` (`http.request`).
//   - Provides a bridge-backed `DeviceTunnelManager` via `WorkbenchContext.Provider` so all reused
//     `web-v3` components (`SidePanel`, `DeviceAgents`, `DeviceLogsPanel`, `DevicePreviewsPanel`,
//     `FileBrowser`, `TerminalsPanel`, `DeviceSettingsDialog`, `DriveBrowser`) work out of the box.
//   - Forwards every `sonner` `toast.*` call to native `ui.toast` with zero web DOM toaster.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { toast, useSonner } from "sonner"

import { HtmlLang, setLocale, useI18n } from "@/components/i18n-provider"
import { TooltipProvider } from "@/components/ui/tooltip"
import { StatusCapsuleScope } from "@/components/workbench/status-capsule-context"
import {
  normalizeWorkspaceProjectPatch,
  useKernelPlugin,
  useWebKernel,
  WebKernelProvider,
  type HostWorkspaceService,
  type WebKernelPlugin,
} from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"
import {
  createMobileBridgeHostServices,
  MobileBridgeHostPlugin,
} from "@/lib/plugins/mobile-bridge-host-plugin"
import { MobileEmbedHostPlugin } from "@/lib/plugins/mobile-embed-host-plugin"
import { AapChatController } from "@/lib/mobile-embed/aap-chat-controller"
import {
  getMobileBridge,
  setMobileBridgeActive,
  type MobileBridge,
} from "@/lib/mobile-embed/bridge"
import { MobileControlHttpAdapter } from "@/lib/mobile-embed/http-adapter"
import { installHorizontalScrollGestureLock } from "@/lib/mobile-embed/gesture-lock"
import {
  nativeToast,
  normalizeSonnerTone,
  reactNodeToPlainText,
} from "@/lib/mobile-embed/native-ui"
import type { BridgeRoute, BridgeTheme } from "@/lib/mobile-embed/protocol"
import { createMobileTunnelAdapter } from "@/lib/mobile-embed/tunnel-adapter"
import { createSessionMergeState } from "@/lib/mesh/session-merge"
import {
  WorkbenchContext,
  type WorkbenchContextValue,
} from "@/lib/state/workbench-context"
import {
  DEFAULT_PREFERENCES,
  type StoredAccountSession,
  type UserPreferences,
} from "@/lib/storage/idb"
import type { DeviceRecord, ProjectRecordView } from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import { updateLocalPrefs, type WorkbenchLocalPrefs } from "@/lib/workbench/local-prefs"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect
const MOBILE_EMBED_PLUGINS: readonly WebKernelPlugin[] = [MobileEmbedHostPlugin]

const DEFAULT_THEME: BridgeTheme = {
  scheme: "dark",
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
  font_scale: 1,
  reduce_motion: false,
  high_contrast: false,
}

const DEFAULT_MOBILE_PREFS: UserPreferences = {
  ...DEFAULT_PREFERENCES,
  orchesEnabled: false,
  orchesAssistantEnabled: false,
  assistantPrimary: false,
}

const SYNTHETIC_MOBILE_ACCOUNT: StoredAccountSession = {
  accountId: "mobile::native",
  serverUrl: "/api/control",
  authMode: "local",
  accessToken: "",
  refreshToken: null,
  expiresAt: Number.MAX_SAFE_INTEGER,
  user: {
    id: "mobile::native",
    email: "",
    display_name: "Mobile",
    role: "member",
    created_at: "1970-01-01T00:00:00Z",
    plan: null,
    entitlements: {},
    active_context: null,
  },
  lastUsedAt: 0,
}

export interface MobileEmbedContextValue {
  bridge: MobileBridge
  chatController: AapChatController
  theme: BridgeTheme
  route: BridgeRoute | null
  setRoute: (route: BridgeRoute | null) => void
  applyTheme: (theme: BridgeTheme) => void
  registerDeviceRecord: (device: DeviceRecord) => void
}

const MobileEmbedContext = createContext<MobileEmbedContextValue | null>(null)

export function useMobileEmbed(): MobileEmbedContextValue {
  const ctx = useContext(MobileEmbedContext)
  if (!ctx) throw new Error("useMobileEmbed must be used inside MobileEmbedProviders")
  return ctx
}

export function applyThemeToDocument(theme: BridgeTheme): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  const dark = theme.scheme === "dark"
  if (root.dataset.mobileEmbed !== "true") {
    root.dataset.mobileEmbed = "true"
  }
  if (root.classList.contains("dark") !== dark) {
    root.classList.toggle("dark", dark)
  }
  const desiredColorScheme = dark ? "dark" : "light"
  if (root.style.colorScheme !== desiredColorScheme) {
    root.style.colorScheme = desiredColorScheme
  }
  const setVarIfChanged = (name: string, value: string) => {
    if (root.style.getPropertyValue(name) !== value) {
      root.style.setProperty(name, value)
    }
  }
  setVarIfChanged("--aa-inset-top", `${Math.max(0, theme.insets.top)}px`)
  setVarIfChanged("--aa-inset-bottom", `${Math.max(0, theme.insets.bottom)}px`)
  setVarIfChanged("--aa-inset-left", `${Math.max(0, theme.insets.left)}px`)
  setVarIfChanged("--aa-inset-right", `${Math.max(0, theme.insets.right)}px`)
  const scale = Number.isFinite(theme.font_scale) && theme.font_scale > 0 ? theme.font_scale : 1
  setVarIfChanged("--aa-font-scale", String(scale))
  if (theme.reduce_motion) {
    if (root.dataset.reduceMotion !== "true") root.dataset.reduceMotion = "true"
  } else if (root.dataset.reduceMotion !== undefined) {
    delete root.dataset.reduceMotion
  }
  if (theme.high_contrast) {
    if (root.dataset.highContrast !== "true") root.dataset.highContrast = "true"
  } else if (root.dataset.highContrast !== undefined) {
    delete root.dataset.highContrast
  }
}

function readInitialThemeFromDocument(): BridgeTheme {
  if (typeof document === "undefined") return DEFAULT_THEME
  const root = document.documentElement
  const dark = root.classList.contains("dark")
  const px = (name: string) => {
    const raw = root.style.getPropertyValue(name)
    const n = Number.parseFloat(raw)
    return Number.isFinite(n) && n >= 0 ? n : 0
  }
  return {
    scheme: dark ? "dark" : "light",
    insets: {
      top: px("--aa-inset-top"),
      bottom: px("--aa-inset-bottom"),
      left: px("--aa-inset-left"),
      right: px("--aa-inset-right"),
    },
    font_scale: Number.parseFloat(root.style.getPropertyValue("--aa-font-scale")) || 1,
    reduce_motion: root.dataset.reduceMotion === "true",
    high_contrast: root.dataset.highContrast === "true",
  }
}

/** Subscribes to Sonner's internal store and forwards every `toast.*` call to native `ui.toast`. */
function NativeToastBridge({ bridge }: { bridge: MobileBridge }) {
  const { toasts } = useSonner()
  const forwardedRef = useRef(new Map<string | number, string>())

  useEffect(() => {
    for (const item of toasts) {
      const title = reactNodeToPlainText(
        typeof item.title === "function" ? item.title() : item.title
      )
      const desc = reactNodeToPlainText(
        typeof item.description === "function" ? item.description() : item.description
      )
      const message = [title, desc].filter(Boolean).join(" — ")
      const tone = normalizeSonnerTone(item.type)
      const sig = `${tone}:${message}`
      if (message && forwardedRef.current.get(item.id) !== sig) {
        forwardedRef.current.set(item.id, sig)
        nativeToast(message, tone, bridge)
      }
      toast.dismiss(item.id)
    }
    if (toasts.length === 0 && forwardedRef.current.size > 64) {
      forwardedRef.current.clear()
    }
  }, [bridge, toasts])

  return null
}

function unsupportedMobileAction(name: string): Promise<never> {
  return Promise.reject(new Error(`${name} is handled by the native mobile host`))
}

/**
 * Mounts `MobileBridgeHostPlugin` inside `WebKernelProvider` and synchronizes the mobile bridge
 * mirror state + negotiated capabilities from frame 0.
 */
function MobileBridgeHostPluginMount({
  bridge,
  tunnelManager,
  theme,
  route,
  activeUserId,
  devices,
  deviceProjectsMap,
  deviceTrusts,
  workspace,
}: {
  bridge: MobileBridge
  tunnelManager: import("@/lib/mesh/device-tunnel").DeviceTunnelManager
  theme: BridgeTheme
  route: BridgeRoute | null
  activeUserId: string
  devices: readonly DeviceRecord[]
  deviceProjectsMap: Record<string, ProjectRecordView[]>
  deviceTrusts: Record<string, import("@/lib/types/v3").ClientDeviceTrustRecord>
  workspace: HostWorkspaceService
}) {
  const kernel = useWebKernel()
  const { locale } = useI18n()
  const workspaceRef = useRef(workspace)
  workspaceRef.current = workspace

  const [handle] = useState(() =>
    createMobileBridgeHostServices({
      bridge,
      tunnelManager,
      workspace: {
        refreshDeviceProjects: (deviceId) => workspaceRef.current.refreshDeviceProjects(deviceId),
        ensureDeviceProject: (deviceId, cwd, name) =>
          workspaceRef.current.ensureDeviceProject(deviceId, cwd, name),
        updateDeviceProject: (deviceId, projectId, patch) =>
          workspaceRef.current.updateDeviceProject(deviceId, projectId, patch),
        reorderDeviceProject: (deviceId, projectId, prevId, nextId) =>
          workspaceRef.current.reorderDeviceProject(deviceId, projectId, prevId, nextId),
        deleteDeviceProject: (deviceId, projectId) =>
          workspaceRef.current.deleteDeviceProject(deviceId, projectId),
        reorderDeviceSession: (deviceId, sessionId, prevId, nextId) =>
          workspaceRef.current.reorderDeviceSession(deviceId, sessionId, prevId, nextId),
        setDeviceSessionHidden: (deviceId, sessionId, hidden, opts) =>
          workspaceRef.current.setDeviceSessionHidden(deviceId, sessionId, hidden, opts),
        updateDeviceAppearance: (deviceId, patch) =>
          workspaceRef.current.updateDeviceAppearance(deviceId, patch),
      },
      initialMirror: {
        hostMode: "mobile-embed",
        accountId: SYNTHETIC_MOBILE_ACCOUNT.accountId,
        userId: activeUserId,
        localDeviceId: null,
        devices,
        deviceProjectsMap,
        pairedDeviceIds: new Set(Object.keys(deviceTrusts)),
        theme,
        locale,
        route,
      },
    }),
  )

  const pluginConfig = useMemo(() => ({ handle, bindListeners: false }), [handle])
  useKernelPlugin(MobileBridgeHostPlugin, true, pluginConfig)

  useIsomorphicLayoutEffect(() => {
    const unbindHost = kernel.host.bind(handle.bundle)
    // Single-writer contract: `chrome.theme` directly owns live `theme` (including keyboard insets)
    // and `host_capabilities`, while `MobileEmbedProviders` owns merged `devices`/`route`/`userId`/`locale`.
    const unbindBridge = handle.bindBridgeListeners({
      mirrorCapabilities: true,
      mirrorTheme: true,
      mirrorRouteAndLocale: false,
    })
    return () => {
      unbindBridge()
      unbindHost()
    }
  }, [handle, kernel])

  useIsomorphicLayoutEffect(() => {
    handle.patchMirror({
      hostMode: "mobile-embed",
      accountId: SYNTHETIC_MOBILE_ACCOUNT.accountId,
      userId: activeUserId,
      localDeviceId: null,
      devices,
      deviceProjectsMap,
      pairedDeviceIds: new Set(Object.keys(deviceTrusts)),
      locale,
      route,
    })
  }, [activeUserId, deviceProjectsMap, deviceTrusts, devices, handle, locale, route])

  return null
}

export function MobileEmbedProviders({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
            staleTime: 15_000,
          },
        },
      })
  )

  const [bridge] = useState(() => getMobileBridge())
  const [chatController] = useState(() => new AapChatController(bridge))
  const [tunnelManager] = useState(() => createMobileTunnelAdapter(bridge))
  const [theme, setTheme] = useState<BridgeTheme>(() => readInitialThemeFromDocument())
  const [route, setRoute] = useState<BridgeRoute | null>(null)
  const [activeUserId, setActiveUserId] = useState<string>(SYNTHETIC_MOBILE_ACCOUNT.user.id)
  const [deviceMap, setDeviceMap] = useState<Record<string, DeviceRecord>>({})
  const [deviceProjectsMap, setDeviceProjectsMap] = useState<Record<string, ProjectRecordView[]>>({})
  const [preferences, setPreferences] = useState<UserPreferences>(DEFAULT_MOBILE_PREFS)
  const [mergeState] = useState(() => createSessionMergeState())

  // Mark mobile embed mode active and install `http.request` transport synchronously before child effects run.
  useIsomorphicLayoutEffect(() => {
    setMobileBridgeActive(true)
    if (typeof document !== "undefined") {
      document.documentElement.dataset.mobileEmbed = "true"
    }
    const httpAdapter = new MobileControlHttpAdapter(bridge)
    const uninstallHttp = httpAdapter.install()
    const uninstallGestureLock = installHorizontalScrollGestureLock(bridge)
    return () => {
      uninstallGestureLock()
      uninstallHttp()
      setMobileBridgeActive(false)
    }
  }, [bridge])

  const applyTheme = useCallback((next: BridgeTheme) => {
    applyThemeToDocument(next)
    // Only trigger a root React Context re-render when React-consumed theme properties change.
    // `insets.bottom` / `insets.left` / `insets.right` are pure CSS custom properties (`--aa-inset-*`),
    // so keyboard / composer / dock height transitions update CSS directly with zero React tree churn.
    setTheme((prev) => {
      if (
        prev.scheme === next.scheme &&
        prev.font_scale === next.font_scale &&
        prev.reduce_motion === next.reduce_motion &&
        prev.high_contrast === next.high_contrast &&
        prev.insets.top === next.insets.top
      ) {
        return prev
      }
      return next
    })
  }, [])

  const registerDeviceRecord = useCallback((device: DeviceRecord) => {
    setDeviceMap((prev) => {
      const existing = prev[device.id]
      if (
        existing &&
        existing.name === device.name &&
        existing.mode_hint === device.mode_hint &&
        existing.presence === device.presence &&
        existing.color === device.color &&
        existing.ownership === device.ownership &&
        existing.owner_display_name === device.owner_display_name
      ) {
        return prev
      }
      return { ...prev, [device.id]: { ...existing, ...device } }
    })
  }, [])

  // Subscribe to native chrome + AAP chat streams BEFORE emitting `ready` so snapshots sent in the
  // same native batch as `chrome.route` are never dropped while lazy route chunks finish loading.
  useEffect(() => {
    const offChat = chatController.bind()
    const offTheme = bridge.on("chrome.theme", (msg) => {
      applyTheme({
        scheme: msg.scheme === "light" ? "light" : "dark",
        insets: {
          top: Number(msg.insets?.top ?? 0),
          bottom: Number(msg.insets?.bottom ?? 0),
          left: Number(msg.insets?.left ?? 0),
          right: Number(msg.insets?.right ?? 0),
        },
        font_scale: Number(msg.font_scale ?? 1),
        reduce_motion: Boolean(msg.reduce_motion),
        high_contrast: Boolean(msg.high_contrast),
      })
    })
    const offLocale = bridge.on("chrome.locale", (msg) => {
      const next = msg.locale.toLowerCase().startsWith("en") ? "en" : "zh-CN"
      setLocale(next)
    })
    const offPrefs = bridge.on("chrome.prefs", (msg) => {
      const patch: Partial<WorkbenchLocalPrefs> = {}
      if (msg.detail !== undefined) patch.detail = msg.detail
      if (msg.subagent_detail !== undefined) patch.subagentDetail = msg.subagent_detail
      if (msg.send_while_running !== undefined) patch.sendWhileRunning = msg.send_while_running
      if (msg.auto_reorder_session_on_send !== undefined) {
        patch.autoReorderSessionOnSend = Boolean(msg.auto_reorder_session_on_send)
      }
      if (msg.auto_reorder_project_on_send !== undefined) {
        patch.autoReorderProjectOnSend = Boolean(msg.auto_reorder_project_on_send)
      }
      if (msg.notifications_enabled !== undefined) {
        patch.notificationsEnabled = Boolean(msg.notifications_enabled)
      }
      if (msg.notify_only_when_background !== undefined) {
        patch.notifyOnlyWhenBackground = Boolean(msg.notify_only_when_background)
      }
      if (msg.notify_sound !== undefined) {
        patch.notifySound = Boolean(msg.notify_sound)
      }
      if (msg.notify_question_sound !== undefined) {
        patch.notifyQuestionSound = Boolean(msg.notify_question_sound)
      }
      if (msg.notify_on_approval !== undefined) {
        patch.notifyOnApproval = Boolean(msg.notify_on_approval)
      }
      if (msg.notify_on_question !== undefined) {
        patch.notifyOnQuestion = Boolean(msg.notify_on_question)
      }
      if (msg.notify_on_complete !== undefined) {
        patch.notifyOnComplete = Boolean(msg.notify_on_complete)
      }
      if (msg.notify_on_error !== undefined) {
        patch.notifyOnError = Boolean(msg.notify_on_error)
      }
      if (msg.notify_shared_activity !== undefined) {
        patch.notifySharedActivity = Boolean(msg.notify_shared_activity)
      }
      if (Object.keys(patch).length > 0) {
        updateLocalPrefs(SYNTHETIC_MOBILE_ACCOUNT.accountId, patch)
      }
    })
    const offRoute = bridge.on("chrome.route", (msg) => {
      const nextRoute: BridgeRoute = {
        kind: msg.kind,
        ...(msg.device_id !== undefined ? { device_id: msg.device_id } : {}),
        ...(msg.session_id !== undefined ? { session_id: msg.session_id } : {}),
        ...(msg.tab !== undefined ? { tab: msg.tab } : {}),
        ...(msg.path !== undefined ? { path: msg.path } : {}),
        ...(msg.slot_id !== undefined ? { slot_id: msg.slot_id } : {}),
        ...(msg.terminal_id !== undefined ? { terminal_id: msg.terminal_id } : {}),
        ...(msg.readonly !== undefined ? { readonly: msg.readonly } : {}),
        ...(msg.encrypted !== undefined ? { encrypted: msg.encrypted } : {}),
        ...(msg.paired !== undefined ? { paired: msg.paired } : {}),
        ...(msg.me !== undefined ? { me: msg.me } : {}),
        ...(msg.user_id !== undefined ? { user_id: msg.user_id } : {}),
        ...(msg.is_shared !== undefined ? { is_shared: Boolean(msg.is_shared) } : {}),
        ...(msg.shared_owner_name !== undefined ? { shared_owner_name: msg.shared_owner_name } : {}),
        ...(Array.isArray(msg.devices) ? { devices: msg.devices } : {}),
        ...(Array.isArray(msg.paired_device_ids)
          ? {
              paired_device_ids: msg.paired_device_ids.filter(
                (id): id is string => typeof id === "string" && id.length > 0
              ),
            }
          : {}),
      }
      if (typeof nextRoute.user_id === "string" && nextRoute.user_id.trim()) {
        setActiveUserId(nextRoute.user_id.trim())
      }
      if (Array.isArray(nextRoute.devices)) {
        const syncedDevices = nextRoute.devices
        const authoritative = nextRoute.kind === "orches" || nextRoute.kind === "drive"
        setDeviceMap((prev) => {
          const next: Record<string, DeviceRecord> = authoritative ? {} : { ...prev }
          for (const d of syncedDevices) {
            if (d && typeof d.id === "string" && d.id) {
              next[d.id] = {
                ...prev[d.id],
                ...d,
                color: d.color ?? null,
              }
            }
          }
          if (authoritative && nextRoute.device_id && prev[nextRoute.device_id] && !next[nextRoute.device_id]) {
            next[nextRoute.device_id] = prev[nextRoute.device_id]
          }
          return next
        })
        for (const d of syncedDevices) {
          if (d && typeof d.id === "string" && d.id) {
            deviceInfoCache.patchAppearance(tunnelManager, d.id, {
              name: d.name,
              color: d.color ?? null,
            })
          }
        }
      }
      if (nextRoute.kind === "chat" && nextRoute.device_id && nextRoute.session_id) {
        chatController.resetForSession(nextRoute.device_id, nextRoute.session_id)
      }
      setRoute(nextRoute)
      if (nextRoute.device_id) {
        const deviceId = nextRoute.device_id
        const now = new Date().toISOString()
        setDeviceMap((prev) => {
          const existing = prev[deviceId]
          const nextRecord: DeviceRecord = {
            ...existing,
            id: deviceId,
            name: existing?.name || deviceId,
            platform: existing?.platform ?? "macos",
            mode_hint: nextRoute.encrypted ? "encrypted" : (existing?.mode_hint ?? "normal"),
            presence: existing?.presence ?? "online",
            last_seen_at: existing?.last_seen_at ?? now,
            created_at: existing?.created_at ?? now,
            connector_version: existing?.connector_version ?? "",
            ...(existing?.color !== undefined ? { color: existing.color } : {}),
          }
          return {
            ...prev,
            [deviceId]: nextRecord,
          }
        })
      }
    })

    bridge.sendReady()
    return () => {
      offChat()
      offTheme()
      offLocale()
      offPrefs()
      offRoute()
    }
  }, [applyTheme, bridge, chatController, tunnelManager])

  // Subscribe to `aa.v3.Device/watch` while viewing an embedded Device or Device Settings route so
  // remote rename, color clear, project mutations, and paired-client revocations update immediately.
  const watchedDeviceId =
    route && (route.kind === "device" || route.kind === "device_settings") && route.device_id
      ? route.device_id
      : null
  const watchedDeviceEncrypted = Boolean(route?.encrypted)
  const watchedDevicePaired = route?.paired !== false
  const watchedDevicePresence = watchedDeviceId ? (deviceMap[watchedDeviceId]?.presence ?? "online") : "offline"

  useEffect(() => {
    if (!watchedDeviceId) return
    if (watchedDevicePresence !== "online") return
    if (watchedDeviceEncrypted && !watchedDevicePaired) return

    const abort = new AbortController()
    const target = {
      id: watchedDeviceId,
      mode_hint: watchedDeviceEncrypted ? ("encrypted" as const) : ("normal" as const),
      presence: "online" as const,
    }
    void (async () => {
      try {
        for await (const ev of tunnelManager.watchDevice(target, abort.signal)) {
          if (abort.signal.aborted) return
          if ((ev.type === "snapshot" || ev.type === "projects_updated") && ev.projects) {
            setDeviceProjectsMap((prev) => ({ ...prev, [watchedDeviceId]: ev.projects! }))
          }
          if ((ev.type === "snapshot" || ev.type === "settings_updated") && ev.info) {
            const info = ev.info
            deviceInfoCache.patchFromDeviceInfo(tunnelManager, watchedDeviceId, info, target.mode_hint)
            if (ev.type === "settings_updated") {
              const nextName = info.device_name?.trim() || undefined
              const nextColor = info.device_color ?? info.settings.device_color ?? null
              setDeviceMap((prev) => {
                const cur = prev[watchedDeviceId]
                if (!cur) return prev
                if ((!nextName || cur.name === nextName) && (cur.color ?? null) === nextColor) return prev
                return {
                  ...prev,
                  [watchedDeviceId]: {
                    ...cur,
                    ...(nextName ? { name: nextName } : {}),
                    color: nextColor,
                  },
                }
              })
            }
          }
          if ((ev.type === "snapshot" || ev.type === "update_updated") && ev.update) {
            deviceInfoCache.patchRemoteUpdate(tunnelManager, watchedDeviceId, ev.update)
          }
          if (ev.type === "paired_clients_updated") {
            deviceInfoCache.bumpPairedClients(tunnelManager, watchedDeviceId)
          }
        }
      } catch {
        // Older Connector without `aa.v3.Device/watch` or transient disconnect: keep existing cached state.
      }
    })()

    return () => abort.abort()
  }, [tunnelManager, watchedDeviceEncrypted, watchedDeviceId, watchedDevicePaired, watchedDevicePresence])

  const devices = useMemo(() => Object.values(deviceMap), [deviceMap])

  const refreshDeviceProjects = useCallback(
    async (deviceId?: string) => {
      const targetId = deviceId ?? route?.device_id
      if (!targetId) return
      const dev = deviceMap[targetId] ?? {
        id: targetId,
        mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
        presence: "online" as const,
      }
      try {
        const res = await tunnelManager.listProjects(dev, true)
        setDeviceProjectsMap((prev) => ({ ...prev, [targetId]: res.projects }))
      } catch {
        // Keep last known project list on transient errors.
      }
    },
    [deviceMap, route?.device_id, route?.encrypted, tunnelManager]
  )

  const updateDeviceAppearance = useCallback(
    async (deviceId: string, patch: { name?: string; color?: string | null }) => {
      const dev = deviceMap[deviceId] ?? {
        id: deviceId,
        mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
        presence: "online" as const,
      }
      const updated = await tunnelManager.updateDeviceSettings(dev, {
        ...(patch.name !== undefined ? { device_name: patch.name } : {}),
        ...(patch.color !== undefined ? { device_color: patch.color } : {}),
      })
      deviceInfoCache.patchSettings(tunnelManager, deviceId, updated)
      deviceInfoCache.patchAppearance(tunnelManager, deviceId, patch)
      setDeviceMap((prev) => {
        const cur = prev[deviceId]
        if (!cur) return prev
        return {
          ...prev,
          [deviceId]: {
            ...cur,
            ...(patch.name ? { name: patch.name } : {}),
            ...(patch.color !== undefined ? { color: patch.color } : {}),
          },
        }
      })
    },
    [deviceMap, route?.encrypted, tunnelManager]
  )

  const deviceTrusts = useMemo<Record<string, import("@/lib/types/v3").ClientDeviceTrustRecord>>(() => {
    const out: Record<string, import("@/lib/types/v3").ClientDeviceTrustRecord> = {}
    const addTrust = (id: string) => {
      out[id] = {
        device_id: id,
        device_pub: "native-keychain",
        require_e2ee: true,
        trust_tier: "verified_app",
        paired_at: "1970-01-01T00:00:00Z",
      }
    }
    if (route?.device_id && route.encrypted && route.paired !== false) {
      addTrust(route.device_id)
    }
    if (Array.isArray(route?.paired_device_ids)) {
      for (const id of route.paired_device_ids) {
        if (id) addTrust(id)
      }
    }
    return out
  }, [route])

  const mobileAccount = useMemo<StoredAccountSession>(
    () => ({
      ...SYNTHETIC_MOBILE_ACCOUNT,
      user: {
        ...SYNTHETIC_MOBILE_ACCOUNT.user,
        id: activeUserId,
      },
    }),
    [activeUserId]
  )

  const mobileWorkspace = useMemo<HostWorkspaceService>(
    () => ({
      refreshDeviceProjects,
      ensureDeviceProject: async (deviceId, cwd, name) => {
        const dev = deviceMap[deviceId] ?? {
          id: deviceId,
          mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
          presence: "online" as const,
        }
        const created = await tunnelManager.ensureProject(dev, cwd, name)
        await refreshDeviceProjects(deviceId)
        return created
      },
      updateDeviceProject: async (deviceId, projectId, patch) => {
        const dev = deviceMap[deviceId] ?? {
          id: deviceId,
          mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
          presence: "online" as const,
        }
        const updated = await tunnelManager.updateProject(
          dev,
          projectId,
          normalizeWorkspaceProjectPatch(patch),
        )
        await refreshDeviceProjects(deviceId)
        return updated
      },
      reorderDeviceProject: async (deviceId, projectId, prevId, nextId) => {
        const dev = deviceMap[deviceId] ?? {
          id: deviceId,
          mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
          presence: "online" as const,
        }
        const updated = await tunnelManager.reorderProject(dev, projectId, prevId, nextId)
        await refreshDeviceProjects(deviceId)
        return updated
      },
      deleteDeviceProject: async (deviceId, projectId) => {
        const dev = deviceMap[deviceId] ?? {
          id: deviceId,
          mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
          presence: "online" as const,
        }
        await tunnelManager.deleteProject(dev, projectId)
        await refreshDeviceProjects(deviceId)
      },
      reorderDeviceSession: async (deviceId, sessionId, prevId, nextId) => {
        const dev = deviceMap[deviceId] ?? {
          id: deviceId,
          mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
          presence: "online" as const,
        }
        await tunnelManager.reorderSession(dev, sessionId, prevId, nextId)
      },
      setDeviceSessionHidden: async (deviceId, sessionId, hidden, opts) => {
        const dev = deviceMap[deviceId] ?? {
          id: deviceId,
          mode_hint: route?.encrypted ? ("encrypted" as const) : ("normal" as const),
          presence: "online" as const,
        }
        await tunnelManager.setSessionHidden(dev, sessionId, hidden, {
          unpin: hidden && opts?.unpin,
        })
        return {}
      },
      updateDeviceAppearance,
    }),
    [deviceMap, refreshDeviceProjects, route?.encrypted, tunnelManager, updateDeviceAppearance],
  )

  const workbenchValue = useMemo<WorkbenchContextValue>(
    () => ({
      ready: true,
      accounts: [mobileAccount],
      activeAccount: mobileAccount,
      clientIdentity: null,
      preferences,
      desktopState: null,
      isLocalDevice: () => false,
      refreshDesktopState: async () => undefined,
      lanPeers: [],
      refreshLanPeers: async () => undefined,
      refreshCloudRelayedPeers: async () => undefined,
      devices,
      devicesLoaded: true,
      deviceTrusts,
      encryptedMeshStates: {},
      activateEncryptedDevice: async () => undefined,
      retryEncryptedDevice: async () => undefined,
      mergeState,
      sessions: [],
      projects: [],
      deviceProjectsMap,
      controlClient: null,
      tunnelManager,
      meshConnected: true,
      meshReconnecting: false,
      meshReconnectAttempt: 0,
      meshError: null,
      retryMesh: () => undefined,
      // WebView never holds real tokens; native host injects Keychain/Keystore Bearer token in `http.request`.
      getFreshAccessToken: async () => "",
      refreshAccountProfile: async () => mobileAccount.user,
      signInLocal: () => unsupportedMobileAction("signInLocal"),
      registerLocal: () => unsupportedMobileAction("registerLocal"),
      saveOidcAccount: () => unsupportedMobileAction("saveOidcAccount"),
      switchAccount: () => unsupportedMobileAction("switchAccount"),
      signOutAccount: () => unsupportedMobileAction("signOutAccount"),
      signOutAllAccounts: () => unsupportedMobileAction("signOutAllAccounts"),
      refreshDevices: async () => undefined,
      refreshSessions: async () => undefined,
      prependLocalSession: () => undefined,
      patchLocalSessionMeta: () => undefined,
      refreshDeviceProjects: mobileWorkspace.refreshDeviceProjects,
      ensureDeviceProject: mobileWorkspace.ensureDeviceProject,
      updateDeviceProject: mobileWorkspace.updateDeviceProject,
      reorderDeviceProject: mobileWorkspace.reorderDeviceProject,
      deleteDeviceProject: mobileWorkspace.deleteDeviceProject,
      reorderDeviceSession: mobileWorkspace.reorderDeviceSession,
      setDeviceSessionHidden: mobileWorkspace.setDeviceSessionHidden,
      startSasPairing: () => unsupportedMobileAction("startSasPairing"),
      pollSasPairingStatus: () => unsupportedMobileAction("pollSasPairingStatus"),
      completeSasPairing: () => unsupportedMobileAction("completeSasPairing"),
      removeLocalDeviceTrust: async () => undefined,
      revokedRepairDevice: null,
      clearRevokedRepairDevice: () => undefined,
      remoteLogoutPromptSeq: 0,
      normalModeDowngradeDevices: [],
      confirmNormalModeFallback: async () => undefined,
      setOrchesEnabled: async () => undefined,
      setOrchesAssistantEnabled: async () => undefined,
      setAssistantPrimary: async () => undefined,
      updatePreferences: async (patch) => {
        let next = preferences
        setPreferences((prev) => {
          next = { ...prev, ...patch }
          return next
        })
        return next
      },
      updateDeviceAppearance: mobileWorkspace.updateDeviceAppearance,
      resetBrowserVault: async () => undefined,
    }),
    [
      deviceProjectsMap,
      deviceTrusts,
      devices,
      mergeState,
      mobileAccount,
      mobileWorkspace,
      preferences,
      tunnelManager,
    ]
  )

  const embedValue = useMemo<MobileEmbedContextValue>(
    () => ({
      bridge,
      chatController,
      theme,
      route,
      setRoute,
      applyTheme,
      registerDeviceRecord,
    }),
    [applyTheme, bridge, chatController, registerDeviceRecord, route, theme]
  )

  return (
    <WebKernelProvider
      mode="mobile-embed"
      registerStaticSlots={registerBuiltinSidePanelSlots}
      plugins={MOBILE_EMBED_PLUGINS}
    >
      <MobileBridgeHostPluginMount
        bridge={bridge}
        tunnelManager={tunnelManager}
        theme={theme}
        route={route}
        activeUserId={activeUserId}
        devices={devices}
        deviceProjectsMap={deviceProjectsMap}
        deviceTrusts={deviceTrusts}
        workspace={mobileWorkspace}
      />
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <MobileEmbedContext.Provider value={embedValue}>
            <WorkbenchContext.Provider value={workbenchValue}>
              <StatusCapsuleScope>
                <HtmlLang />
                <NativeToastBridge bridge={bridge} />
                {children}
              </StatusCapsuleScope>
            </WorkbenchContext.Provider>
          </MobileEmbedContext.Provider>
        </TooltipProvider>
      </QueryClientProvider>
    </WebKernelProvider>
  )
}
