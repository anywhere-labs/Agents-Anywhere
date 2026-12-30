"use client"

/**
 * `MobileBridgeHostPlugin`: implements the 6 uniform Host Capability Services (`ctx.hostHttp`,
 * `ctx.hostRpc`, `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`, `ctx.hostWorkspace`)
 * over `aa.native/3` (`MobileBridge`).
 *
 * Strictly isolated from Desktop, IndexedDB Vault, and full AccountProviders modules so
 * `AA_MOBILE_EMBED=1` bundles remain lean and WebView-safe.
 */

import type { Context } from "cordis"
import type { MeshCallRpc, RpcDuplex } from "meshcall/web"

import type { ControlHttpResponse } from "@/lib/api/control-http"
import { localeFromLanguageTag } from "@/lib/i18n"
import {
  createDefaultHostMirrorSnapshot,
  mountHostCapabilities,
  normalizeWorkspaceProjectPatch,
  ObservableStore,
  parseControlJsonResponse,
  type HostCapabilitiesBundle,
  type HostHttpRequestInit,
  type HostHttpService,
  type HostMirrorSnapshot,
  type HostNavigationTarget,
  type HostRpcService,
  type HostUiConfirmOptions,
  type HostUiPromptOptions,
  type HostUiService,
  type HostUiToastOptions,
  type HostUiToastTone,
  type HostWorkspaceService,
} from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { MobileBridge } from "@/lib/mobile-embed/bridge"
import { MobileControlHttpAdapter } from "@/lib/mobile-embed/http-adapter"
import type { BridgeRoute, BridgeTheme, ToastTone } from "@/lib/mobile-embed/protocol"
import {
  createBridgeMeshRpc,
  createBridgeTerminalDuplex,
  createMobileTunnelAdapter,
} from "@/lib/mobile-embed/tunnel-adapter"
import type {
  DeviceRecord,
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"

export interface MobileBridgeHostServicesConfig {
  readonly bridge: MobileBridge
  /** Optional shared `DeviceTunnelManager` instance (defaults to a fresh `createMobileTunnelAdapter`). */
  readonly tunnelManager?: DeviceTunnelManager
  readonly workspace?: Partial<HostWorkspaceService>
  readonly initialMirror?: Partial<HostMirrorSnapshot>
}

export interface MobileBridgeListenerOptions {
  readonly mirrorCapabilities?: boolean
  readonly mirrorTheme?: boolean
  readonly mirrorRouteAndLocale?: boolean
}

export interface MobileBridgeHostServicesHandle {
  readonly bundle: HostCapabilitiesBundle
  readonly mirrorStore: ObservableStore<HostMirrorSnapshot>
  readonly capabilitiesStore: ObservableStore<ReadonlySet<string>>
  readonly tunnelManagerStore: ObservableStore<DeviceTunnelManager | null>
  patchMirror(patch: Partial<HostMirrorSnapshot>): void
  syncCapabilitiesFromBridge(): void
  bindBridgeListeners(options?: MobileBridgeListenerOptions): () => void
}

function mapHostToneToBridge(tone: HostUiToastTone = "info"): ToastTone {
  switch (tone) {
    case "success":
      return "success"
    case "warning":
      return "warning"
    case "danger":
      return "error"
    case "info":
      return "info"
  }
}

export function createMobileBridgeHostServices(
  config: MobileBridgeHostServicesConfig,
): MobileBridgeHostServicesHandle {
  const { bridge } = config
  const httpAdapter = new MobileControlHttpAdapter(bridge)
  const tunnelManager = config.tunnelManager ?? createMobileTunnelAdapter(bridge)
  const rpcByDevice = new Map<string, MeshCallRpc>()

  const mirrorStore = new ObservableStore<HostMirrorSnapshot>({
    ...createDefaultHostMirrorSnapshot("mobile-embed"),
    accountId: "mobile::native",
    userId: "mobile::native",
    ...config.initialMirror,
  })
  const capabilitiesStore = new ObservableStore<ReadonlySet<string>>(bridge.getHostCapabilities())
  const tunnelManagerStore = new ObservableStore<DeviceTunnelManager | null>(tunnelManager)

  const syncCapabilitiesFromBridge = () => {
    capabilitiesStore.setState(bridge.getHostCapabilities())
  }

  const resolveDeviceTarget = (deviceId: string) => {
    const snap = mirrorStore.getSnapshot()
    const found = snap.devices.find((d) => d.id === deviceId)
    if (found) return found
    return {
      id: deviceId,
      mode_hint: snap.route?.encrypted ? ("encrypted" as const) : ("normal" as const),
      presence: "online" as const,
    }
  }

  // Mobile Bridge does NOT expose `openEventStream` or advertise `"http.sse"` (short-lived WebViews poll).
  const http: HostHttpService = {
    async request(
      relativePath: string,
      init: HostHttpRequestInit = {},
    ): Promise<ControlHttpResponse> {
      const headers = new Headers(init.headers)
      if (!headers.has("Accept")) headers.set("Accept", "application/json")
      if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json")
      }
      return httpAdapter.request(relativePath, {
        method: init.method ?? "GET",
        headers,
        body: init.body,
        signal: init.signal,
      })
    },
    async requestJson<T>(relativePath: string, init?: HostHttpRequestInit): Promise<T> {
      const res = await http.request(relativePath, init)
      return parseControlJsonResponse<T>(res)
    },
  }

  const rpc: HostRpcService = {
    tunnelManagerStore,
    getTunnelManager: () => tunnelManager,
    getDeviceRpc(deviceId: string): MeshCallRpc {
      let cached = rpcByDevice.get(deviceId)
      if (!cached) {
        cached = createBridgeMeshRpc(bridge, deviceId)
        rpcByDevice.set(deviceId, cached)
      }
      return cached
    },
    attachTerminal(
      deviceId: string,
      req: TerminalAttachRequest,
      signal?: AbortSignal,
    ): RpcDuplex<TerminalInputFrame, TerminalOutputFrame> {
      return createBridgeTerminalDuplex(bridge, deviceId, req, signal)
    },
  }

  const ui: HostUiService = {
    toast(message, tone, options) {
      const combined = [message.trim(), options?.description?.trim()].filter(Boolean).join(" — ")
      if (combined) bridge.uiToast(combined, mapHostToneToBridge(tone))
    },
    confirm(opts: HostUiConfirmOptions) {
      return bridge.uiConfirm({
        title: opts.title,
        message: opts.message,
        confirmLabel: opts.confirmLabel ?? "OK",
        cancelLabel: opts.cancelLabel,
        destructive: opts.destructive,
      })
    },
    prompt(opts: HostUiPromptOptions) {
      return bridge.uiPrompt({
        title: opts.title,
        message: opts.message,
        placeholder: opts.placeholder,
        initialValue: opts.defaultValue,
        confirmLabel: opts.confirmLabel,
      })
    },
    async copyText(text) {
      bridge.copy(text)
    },
    openExternalUrl(url) {
      bridge.navOpenLink(url)
    },
    openDeviceFile(deviceId, path) {
      bridge.navOpenFile(deviceId, path)
    },
    downloadDeviceFile(deviceId, path, filename) {
      bridge.navDownloadFile(deviceId, path, filename)
    },
    navigate(target: HostNavigationTarget) {
      switch (target.kind) {
        case "drive":
          return bridge.navOpenDrive(target.ref ?? target.path ?? "/")
        case "device":
          return bridge.navOpenRoute({
            kind: "device",
            deviceId: target.deviceId,
            tab: target.tab,
            section: target.section,
          })
        case "session":
          return bridge.navOpenSession(target.deviceId, target.sessionId)
        case "new_session":
          return bridge.navOpenNewSession({
            deviceId: target.deviceId,
            agentId: target.agentId,
            cwd: target.cwd,
          })
        case "panel":
          return bridge.navOpenPanel({
            tab: target.tab,
            path: target.path,
            slotId: target.slotId,
            terminalId: target.terminalId,
          })
        case "settings":
          return bridge.navOpenRoute({ kind: "settings", section: target.section })
        case "orches":
          return bridge.navOpenRoute({ kind: "orches" })
        case "help":
          return bridge.navOpenRoute({ kind: "help", slug: target.slug })
        case "back":
          return bridge.navOpenPanel({ tab: "pop" })
        case "path":
          return bridge.navOpenLink(target.href)
      }
    },
  }

  const defaultRefreshProjects = async (deviceId?: string) => {
    const targetId = deviceId ?? mirrorStore.getSnapshot().route?.device_id
    if (!targetId) return
    const res = await tunnelManager.listProjects(resolveDeviceTarget(targetId), true)
    const prev = mirrorStore.getSnapshot().deviceProjectsMap
    mirrorStore.patch({ deviceProjectsMap: { ...prev, [targetId]: res.projects } })
  }

  const workspace: HostWorkspaceService = {
    refreshDeviceProjects: defaultRefreshProjects,
    async ensureDeviceProject(deviceId, cwd, name) {
      const created = await tunnelManager.ensureProject(resolveDeviceTarget(deviceId), cwd, name)
      await defaultRefreshProjects(deviceId).catch(() => undefined)
      return created
    },
    async updateDeviceProject(deviceId, projectId, patch) {
      const updated = await tunnelManager.updateProject(
        resolveDeviceTarget(deviceId),
        projectId,
        normalizeWorkspaceProjectPatch(patch),
      )
      await defaultRefreshProjects(deviceId).catch(() => undefined)
      return updated
    },
    async reorderDeviceProject(deviceId, projectId, prevId, nextId) {
      const updated = await tunnelManager.reorderProject(
        resolveDeviceTarget(deviceId),
        projectId,
        prevId,
        nextId,
      )
      await defaultRefreshProjects(deviceId).catch(() => undefined)
      return updated
    },
    async deleteDeviceProject(deviceId, projectId) {
      await tunnelManager.deleteProject(resolveDeviceTarget(deviceId), projectId)
      await defaultRefreshProjects(deviceId).catch(() => undefined)
    },
    async reorderDeviceSession(deviceId, sessionId, prevId, nextId) {
      await tunnelManager.reorderSession(resolveDeviceTarget(deviceId), sessionId, prevId, nextId)
    },
    async setDeviceSessionHidden(deviceId, sessionId, hidden, opts) {
      await tunnelManager.setSessionHidden(resolveDeviceTarget(deviceId), sessionId, hidden, {
        unpin: hidden && opts?.unpin,
      })
      return {}
    },
    async updateDeviceAppearance(deviceId, patch) {
      const updated = await tunnelManager.updateDeviceSettings(resolveDeviceTarget(deviceId), {
        ...(patch.name !== undefined ? { device_name: patch.name } : {}),
        ...(patch.color !== undefined ? { device_color: patch.color } : {}),
      })
      deviceInfoCache.patchSettings(tunnelManager, deviceId, updated)
      deviceInfoCache.patchAppearance(tunnelManager, deviceId, patch)
      const prevDevices = mirrorStore.getSnapshot().devices
      const nextDevices = prevDevices.map((cur) =>
        cur.id === deviceId
          ? {
              ...cur,
              ...(patch.name ? { name: patch.name } : {}),
              ...(patch.color !== undefined ? { color: patch.color } : {}),
            }
          : cur,
      )
      mirrorStore.patch({ devices: nextDevices })
    },
    ...config.workspace,
  }

  const bindBridgeListeners = (options: MobileBridgeListenerOptions = {}): (() => void) => {
    const mirrorCapabilities = options.mirrorCapabilities !== false
    const mirrorTheme = options.mirrorTheme !== false
    const mirrorRouteAndLocale = options.mirrorRouteAndLocale !== false
    const cleanups: Array<() => void> = []

    if (mirrorCapabilities) {
      syncCapabilitiesFromBridge()
      cleanups.push(bridge.on("hello", () => syncCapabilitiesFromBridge()))
    }

    if (mirrorCapabilities || mirrorTheme) {
      cleanups.push(
        bridge.on("chrome.theme", (msg) => {
          if (mirrorCapabilities) syncCapabilitiesFromBridge()
          if (mirrorTheme) {
            const theme: BridgeTheme = {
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
            }
            mirrorStore.patch({ theme })
          }
        }),
      )
    }

    if (mirrorRouteAndLocale) {
      cleanups.push(
        bridge.on("chrome.locale", (msg) => {
          mirrorStore.patch({ locale: localeFromLanguageTag(msg.locale) })
        }),
      )
      cleanups.push(
        bridge.on("chrome.route", (msg) => {
          const pairedList = Array.isArray(msg.paired_device_ids)
            ? msg.paired_device_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
            : undefined
          const { v: _v, type: _type, ...routeFields } = msg
          const nextRoute: BridgeRoute = {
            ...routeFields,
            ...(msg.is_shared !== undefined ? { is_shared: Boolean(msg.is_shared) } : {}),
            ...(pairedList !== undefined ? { paired_device_ids: pairedList } : {}),
          }
          const userId =
            typeof nextRoute.user_id === "string" && nextRoute.user_id.trim()
              ? nextRoute.user_id.trim()
              : undefined
          const devices = Array.isArray(nextRoute.devices)
            ? (nextRoute.devices as readonly DeviceRecord[])
            : undefined
          let pairedDeviceIds: ReadonlySet<string> | undefined
          if (Array.isArray(nextRoute.paired_device_ids) || nextRoute.device_id) {
            const paired = new Set<string>(nextRoute.paired_device_ids ?? [])
            if (nextRoute.device_id && nextRoute.encrypted && nextRoute.paired !== false) {
              paired.add(nextRoute.device_id)
            }
            pairedDeviceIds = paired
          }
          mirrorStore.patch({
            route: nextRoute,
            ...(userId !== undefined ? { userId } : {}),
            ...(devices !== undefined ? { devices } : {}),
            ...(pairedDeviceIds !== undefined ? { pairedDeviceIds } : {}),
          })
        }),
      )
    }

    return () => {
      for (const unsub of cleanups) unsub()
    }
  }

  const bundle: HostCapabilitiesBundle = {
    http,
    rpc,
    ui,
    mirror: { store: mirrorStore },
    capabilities: {
      store: capabilitiesStore,
      has: (cap: string) => capabilitiesStore.getSnapshot().has(cap),
    },
    workspace,
  }

  return {
    bundle,
    mirrorStore,
    capabilitiesStore,
    tunnelManagerStore,
    patchMirror(patch: Partial<HostMirrorSnapshot>) {
      mirrorStore.patch(patch)
    },
    syncCapabilitiesFromBridge,
    bindBridgeListeners,
  }
}

export type MobileBridgeHostPluginConfig =
  | { readonly handle: MobileBridgeHostServicesHandle; readonly bindListeners?: boolean }
  | MobileBridgeHostServicesConfig

export function MobileBridgeHostPlugin(ctx: Context, config: MobileBridgeHostPluginConfig): void {
  const handle = "handle" in config ? config.handle : createMobileBridgeHostServices(config)
  const shouldBind = "handle" in config ? config.bindListeners !== false : true
  if (shouldBind) {
    ctx.effect(() => handle.bindBridgeListeners())
  }
  mountHostCapabilities(ctx, handle.bundle)
}

MobileBridgeHostPlugin.inject = ["hostRegistry"] as const
