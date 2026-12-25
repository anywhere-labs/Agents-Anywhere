"use client"

/**
 * `MobileBridgeHostPlugin`: implements the 5 uniform Host Capability Services (`ctx.hostHttp`,
 * `ctx.hostRpc`, `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`) over `aa.native/3`
 * (`MobileBridge`).
 *
 * Strictly isolated from Desktop, IndexedDB Vault, and full AccountProviders modules so
 * `AA_MOBILE_EMBED=1` bundles remain lean and WebView-safe.
 */

import type { Context } from "cordis"
import type { MeshCallRpc, RpcDuplex } from "meshcall/web"

import type { ControlHttpResponse } from "@/lib/api/control-http"
import {
  createDefaultHostMirrorSnapshot,
  mountHostCapabilities,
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
} from "@/lib/kernel"
import type { MobileBridge } from "@/lib/mobile-embed/bridge"
import { MobileControlHttpAdapter } from "@/lib/mobile-embed/http-adapter"
import type { BridgeRoute, BridgeTheme, ToastTone } from "@/lib/mobile-embed/protocol"
import {
  createBridgeMeshRpc,
  createBridgeTerminalDuplex,
} from "@/lib/mobile-embed/tunnel-adapter"
import type {
  DeviceRecord,
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"

export interface MobileBridgeHostServicesConfig {
  readonly bridge: MobileBridge
  readonly initialMirror?: Partial<HostMirrorSnapshot>
}

export interface MobileBridgeListenerOptions {
  /** Sync negotiated `host_capabilities` from `hello` and `chrome.theme` (default: `true`). */
  readonly mirrorCapabilities?: boolean
  /** Mirror live `chrome.theme` (including real-time keyboard `insets`) into `mirrorStore` (default: `true`). */
  readonly mirrorTheme?: boolean
  /** Mirror `chrome.locale` and raw `chrome.route` snapshots into `mirrorStore` (default: `true`). */
  readonly mirrorRouteAndLocale?: boolean
}

export interface MobileBridgeHostServicesHandle {
  readonly bundle: HostCapabilitiesBundle
  readonly mirrorStore: ObservableStore<HostMirrorSnapshot>
  readonly capabilitiesStore: ObservableStore<ReadonlySet<string>>
  patchMirror(patch: Partial<HostMirrorSnapshot>): void
  syncCapabilitiesFromBridge(): void
  /** Subscribes to bridge `hello` / `chrome.*` events to keep mirror & capability stores live. */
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
  const rpcByDevice = new Map<string, MeshCallRpc>()

  const mirrorStore = new ObservableStore<HostMirrorSnapshot>({
    ...createDefaultHostMirrorSnapshot("mobile-embed"),
    accountId: "mobile::native",
    userId: "mobile::native",
    ...config.initialMirror,
  })
  const capabilitiesStore = new ObservableStore<ReadonlySet<string>>(bridge.getHostCapabilities())

  const syncCapabilitiesFromBridge = () => {
    capabilitiesStore.setState(bridge.getHostCapabilities())
  }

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
    toast(message: string, tone?: HostUiToastTone, options?: HostUiToastOptions): void {
      const combined = [message.trim(), options?.description?.trim()].filter(Boolean).join(" — ")
      if (!combined) return
      bridge.uiToast(combined, mapHostToneToBridge(tone))
    },
    confirm(opts: HostUiConfirmOptions): Promise<boolean> {
      return bridge.uiConfirm({
        title: opts.title,
        message: opts.message,
        confirmLabel: opts.confirmLabel ?? "OK",
        cancelLabel: opts.cancelLabel,
        destructive: opts.destructive,
      })
    },
    prompt(opts: HostUiPromptOptions): Promise<string | null> {
      return bridge.uiPrompt({
        title: opts.title,
        message: opts.message,
        placeholder: opts.placeholder,
        initialValue: opts.defaultValue,
        confirmLabel: opts.confirmLabel,
      })
    },
    async copyText(text: string): Promise<void> {
      bridge.copy(text)
    },
    openExternalUrl(url: string): void {
      bridge.navOpenLink(url)
    },
    openDeviceFile(deviceId: string, path: string): void {
      bridge.navOpenFile(deviceId, path)
    },
    downloadDeviceFile(deviceId: string, path: string, filename?: string): void {
      bridge.navDownloadFile(deviceId, path, filename)
    },
    navigate(target: HostNavigationTarget): void {
      switch (target.kind) {
        case "drive":
          bridge.navOpenDrive(target.ref ?? target.path ?? "/")
          break
        case "device":
          bridge.navOpenRoute({
            kind: "device",
            deviceId: target.deviceId,
            tab: target.tab,
            section: target.section,
          })
          break
        case "session":
          bridge.navOpenSession(target.deviceId, target.sessionId)
          break
        case "new_session":
          bridge.navOpenNewSession({
            deviceId: target.deviceId,
            agentId: target.agentId,
            cwd: target.cwd,
          })
          break
        case "panel":
          bridge.navOpenPanel({
            tab: target.tab,
            path: target.path,
            slotId: target.slotId,
            terminalId: target.terminalId,
          })
          break
        case "settings":
          bridge.navOpenRoute({ kind: "settings", section: target.section })
          break
        case "orches":
          bridge.navOpenRoute({ kind: "orches" })
          break
        case "help":
          bridge.navOpenRoute({ kind: "help", slug: target.slug })
          break
        case "back":
          bridge.navOpenPanel({ tab: "pop" })
          break
        case "path":
          bridge.navOpenLink(target.href)
          break
      }
    },
  }

  const bindBridgeListeners = (options: MobileBridgeListenerOptions = {}): (() => void) => {
    const mirrorCapabilities = options.mirrorCapabilities !== false
    const mirrorTheme = options.mirrorTheme !== false
    const mirrorRouteAndLocale = options.mirrorRouteAndLocale !== false
    const cleanups: Array<() => void> = []

    if (mirrorCapabilities) {
      syncCapabilitiesFromBridge()
      cleanups.push(
        bridge.on("hello", () => {
          syncCapabilitiesFromBridge()
        }),
      )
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
          const locale = msg.locale.toLowerCase().startsWith("en") ? "en" : "zh-CN"
          mirrorStore.patch({ locale })
        }),
      )
      cleanups.push(
        bridge.on("chrome.route", (msg) => {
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
                    (id): id is string => typeof id === "string" && id.length > 0,
                  ),
                }
              : {}),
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
  }

  return {
    bundle,
    mirrorStore,
    capabilitiesStore,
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
