"use client"

/**
 * `BrowserHostPlugin`: implements the 6 uniform Host Capability Services (`ctx.hostHttp`,
 * `ctx.hostRpc`, `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`, `ctx.hostWorkspace`)
 * for Browser and Electron Desktop hosts.
 *
 * Mounted ONLY at the Web/Desktop provider root (`components/web-providers.tsx`) or in tests.
 */

import type { Context } from "cordis"
import {
  CallCancelledError,
  MeshCallError,
  type CallOptions,
  type MeshCallRpc,
  type RpcDuplex,
  type RpcStream,
} from "meshcall/web"
import { toast } from "sonner"

import {
  ControlApiError,
  normalizeServerUrl,
  type ControlHttpResponse,
} from "@/lib/api/control-http"
import {
  createDefaultHostMirrorSnapshot,
  createDeferredRpcDuplex,
  createUnsupportedHostWorkspace,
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
  type HostWorkspaceService,
  type WebHostMode,
} from "@/lib/kernel"
import { createTunnelDeviceRpc } from "@/lib/kernel/services/device-rpc-bridge"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { TunnelDeviceTarget } from "@/lib/mesh/tunnel/types"
import { controlFetchUrl, ensureDesktopAllowedOrigin } from "@/lib/platform/desktop"
import type {
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"

export const DEFAULT_BROWSER_CAPABILITIES: readonly string[] = [
  "http.cancel",
  "http.sse",
  "rpc.unary.cancel",
  "clipboard",
  "external_links",
  "browser.download",
  "browser.drag_drop",
]

export const DEFAULT_DESKTOP_CAPABILITIES: readonly string[] = [
  ...DEFAULT_BROWSER_CAPABILITIES,
  "desktop.bridge",
]

export interface BrowserHostServicesConfig {
  readonly mode?: WebHostMode
  readonly getServerUrl: () => string | null
  readonly getFreshAccessToken: () => Promise<string>
  readonly getTunnelManager?: () => DeviceTunnelManager | null
  readonly getDeviceTarget?: (deviceId: string) => TunnelDeviceTarget | null
  readonly workspace?: Partial<HostWorkspaceService>
  readonly navigate?: (target: HostNavigationTarget) => void
  readonly fetchImpl?: typeof fetch
  readonly clipboardWrite?: (text: string) => Promise<void>
  readonly openExternalUrl?: (url: string) => void
  readonly toastImpl?: HostUiService["toast"]
  readonly confirmImpl?: HostUiService["confirm"]
  readonly promptImpl?: HostUiService["prompt"]
  readonly initialMirror?: Partial<HostMirrorSnapshot>
  readonly capabilities?: Iterable<string>
}

export interface BrowserHostServicesHandle {
  readonly bundle: HostCapabilitiesBundle
  readonly mirrorStore: ObservableStore<HostMirrorSnapshot>
  readonly capabilitiesStore: ObservableStore<ReadonlySet<string>>
  readonly tunnelManagerStore: ObservableStore<DeviceTunnelManager | null>
  patchMirror(patch: Partial<HostMirrorSnapshot>): void
  setCapabilities(next: Iterable<string>): void
  setTunnelManager(next: DeviceTunnelManager | null): void
}

function validateRelativeControlPath(path: string): string {
  const trimmed = path.trim()
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    throw new Error(`HostHttpService expects a relative path starting with '/': ${path}`)
  }
  return trimmed
}

function defaultOpenExternalUrl(url: string): void {
  if (typeof document !== "undefined") {
    const link = document.createElement("a")
    link.href = url
    link.target = "_blank"
    link.rel = "noopener noreferrer"
    link.click()
    return
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer")
  }
}

function defaultSonnerToast(
  message: string,
  tone: HostUiToastTone = "info",
  options?: HostUiToastOptions,
): void {
  const opts =
    options?.description || options?.action
      ? {
          ...(options.description ? { description: options.description } : {}),
          ...(options.action ? { action: options.action } : {}),
        }
      : undefined
  switch (tone) {
    case "success":
      toast.success(message, opts)
      break
    case "warning":
      toast.warning(message, opts)
      break
    case "danger":
      toast.error(message, opts)
      break
    default:
      toast.info(message, opts)
      break
  }
}

function createUnavailableRpc(deviceId: string): MeshCallRpc {
  const fail = () =>
    new MeshCallError("unavailable", `Device tunnel manager is not ready for ${deviceId}`)
  const rpc: MeshCallRpc = {
    unary: () => Promise.reject(fail()),
    serverStream<Req, Item>(): RpcStream<Item> {
      const s: RpcStream<Item> = {
        get trailers() {
          return {}
        },
        next: () => Promise.reject(fail()),
        return: () => Promise.resolve({ done: true, value: undefined }),
        cancel: () => Promise.resolve(),
        [Symbol.asyncIterator]() {
          return s
        },
      }
      return s
    },
    clientStream: () => Promise.reject(fail()),
    withOptions: () => rpc,
    close: () => Promise.resolve(),
  }
  return rpc
}

export function createBrowserHostServices(
  config: BrowserHostServicesConfig,
): BrowserHostServicesHandle {
  const mode = config.mode ?? "web"
  const mirrorStore = new ObservableStore<HostMirrorSnapshot>({
    ...createDefaultHostMirrorSnapshot(mode),
    ...config.initialMirror,
  })
  const initialCaps = config.capabilities
    ? new Set(config.capabilities)
    : new Set(mode === "desktop" ? DEFAULT_DESKTOP_CAPABILITIES : DEFAULT_BROWSER_CAPABILITIES)
  const capabilitiesStore = new ObservableStore<ReadonlySet<string>>(initialCaps)
  const tunnelManagerStore = new ObservableStore<DeviceTunnelManager | null>(
    config.getTunnelManager?.() ?? null,
  )

  const resolveTunnelManager = (): DeviceTunnelManager | null =>
    tunnelManagerStore.getSnapshot() ?? config.getTunnelManager?.() ?? null

  const resolveTarget = (deviceId: string): TunnelDeviceTarget => {
    const explicit = config.getDeviceTarget?.(deviceId)
    if (explicit) return explicit
    const fromMirror = mirrorStore.getSnapshot().devices.find((d) => d.id === deviceId)
    if (fromMirror) {
      return {
        id: fromMirror.id,
        mode_hint: fromMirror.mode_hint,
        presence: fromMirror.presence,
      }
    }
    return { id: deviceId, mode_hint: "normal", presence: "online" }
  }

  const dispatchFetch = async (
    relativePath: string,
    init: HostHttpRequestInit = {},
    defaultAccept = "application/json",
  ): Promise<Response> => {
    const safePath = validateRelativeControlPath(relativePath)
    if (init.signal?.aborted) {
      throw new CallCancelledError("HTTP request aborted before dispatch")
    }
    const serverUrl = config.getServerUrl()
    if (!serverUrl) {
      throw new ControlApiError(401, "no_account", "No active account configured")
    }
    const token = await config.getFreshAccessToken()
    if (init.signal?.aborted) {
      throw new CallCancelledError("HTTP request aborted while refreshing token")
    }
    const headers = new Headers(init.headers)
    if (!headers.has("Accept")) headers.set("Accept", defaultAccept)
    if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json")
    }
    if (token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${token}`)
    }
    const rawTarget = `${normalizeServerUrl(serverUrl)}${safePath}`
    await ensureDesktopAllowedOrigin(rawTarget)
    const fetchFn = config.fetchImpl ?? globalThis.fetch
    return fetchFn(controlFetchUrl(rawTarget), {
      method: init.method ?? "GET",
      headers,
      body: init.body,
      ...(init.cache ? { cache: init.cache } : {}),
      signal: init.signal,
    })
  }

  const http: HostHttpService = {
    request(relativePath: string, init?: HostHttpRequestInit): Promise<ControlHttpResponse> {
      return dispatchFetch(relativePath, init, "application/json")
    },
    async requestJson<T>(relativePath: string, init?: HostHttpRequestInit): Promise<T> {
      const res = await http.request(relativePath, init)
      return parseControlJsonResponse<T>(res)
    },
    openEventStream(relativePath: string, init?: HostHttpRequestInit): Promise<Response> {
      return dispatchFetch(relativePath, init, "text/event-stream")
    },
    async resolveBinaryUrl(relativePath: string): Promise<string> {
      const safePath = validateRelativeControlPath(relativePath)
      const serverUrl = config.getServerUrl()
      if (!serverUrl) {
        throw new ControlApiError(401, "no_account", "No active account configured")
      }
      const rawTarget = `${normalizeServerUrl(serverUrl)}${safePath}`
      await ensureDesktopAllowedOrigin(rawTarget)
      return controlFetchUrl(rawTarget)
    },
  }

  const rpc: HostRpcService = {
    tunnelManagerStore,
    getTunnelManager: resolveTunnelManager,
    getDeviceRpc(deviceId: string): MeshCallRpc {
      const build = (baseOptions?: CallOptions): MeshCallRpc => {
        const inner = (): MeshCallRpc => {
          const tm = resolveTunnelManager()
          if (!tm) return createUnavailableRpc(deviceId)
          return createTunnelDeviceRpc(tm.getRpcHost(), resolveTarget(deviceId), baseOptions)
        }
        const wrapper: MeshCallRpc = {
          unary: (svc, method, req, opts) => inner().unary(svc, method, req, opts),
          serverStream: (svc, method, req, opts) => inner().serverStream(svc, method, req, opts),
          clientStream: (svc, method, req, items, opts) =>
            inner().clientStream(svc, method, req, items, opts),
          withOptions(extra) {
            return build({
              ...baseOptions,
              ...extra,
              ...(baseOptions?.metadata || extra.metadata
                ? { metadata: { ...(baseOptions?.metadata ?? {}), ...(extra.metadata ?? {}) } }
                : {}),
            }) as typeof wrapper
          },
          close: () => inner().close?.() ?? Promise.resolve(),
        }
        return wrapper
      }
      return build()
    },
    attachTerminal(
      deviceId: string,
      req: TerminalAttachRequest,
      signal?: AbortSignal,
    ): RpcDuplex<TerminalInputFrame, TerminalOutputFrame> {
      const tm = resolveTunnelManager()
      if (!tm) {
        return createDeferredRpcDuplex(
          Promise.reject(
            new MeshCallError("unavailable", `Device tunnel manager is not ready for ${deviceId}`),
          ),
        )
      }
      return createDeferredRpcDuplex(tm.attachTerminal(resolveTarget(deviceId), req, signal))
    },
  }

  const ui: HostUiService = {
    toast(message: string, tone?: HostUiToastTone, options?: HostUiToastOptions): void {
      if (config.toastImpl) {
        config.toastImpl(message, tone, options)
        return
      }
      defaultSonnerToast(message, tone, options)
    },
    async confirm(opts: HostUiConfirmOptions): Promise<boolean> {
      if (config.confirmImpl) return config.confirmImpl(opts)
      if (typeof window === "undefined") return false
      const text = opts.message ? `${opts.title}\n\n${opts.message}` : opts.title
      return window.confirm(text)
    },
    async prompt(opts: HostUiPromptOptions): Promise<string | null> {
      if (config.promptImpl) return config.promptImpl(opts)
      if (typeof window === "undefined") return null
      const text = opts.message ? `${opts.title}\n\n${opts.message}` : opts.title
      return window.prompt(text, opts.defaultValue ?? "")
    },
    async copyText(text: string): Promise<void> {
      if (config.clipboardWrite) {
        await config.clipboardWrite(text)
        return
      }
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        return
      }
      throw new Error("Clipboard API is unavailable in this browser context")
    },
    openExternalUrl(url: string): void {
      if (config.openExternalUrl) {
        config.openExternalUrl(url)
        return
      }
      defaultOpenExternalUrl(url)
    },
    navigate(target: HostNavigationTarget): void {
      config.navigate?.(target)
    },
  }

  const workspace: HostWorkspaceService = {
    ...createUnsupportedHostWorkspace("BrowserHost"),
    ...config.workspace,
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
    setCapabilities(next: Iterable<string>) {
      capabilitiesStore.setState(new Set(next))
    },
    setTunnelManager(next: DeviceTunnelManager | null) {
      tunnelManagerStore.setState(next)
    },
  }
}

export type BrowserHostPluginConfig =
  | { readonly handle: BrowserHostServicesHandle }
  | BrowserHostServicesConfig

export function BrowserHostPlugin(ctx: Context, config: BrowserHostPluginConfig): void {
  const handle = "handle" in config ? config.handle : createBrowserHostServices(config)
  if (!("handle" in config)) {
    const syncHostMode = () => {
      const env = ctx.hostEnv.store.getSnapshot()
      handle.patchMirror({ hostMode: env.mode })
      if (!config.capabilities) {
        handle.setCapabilities(
          env.mode === "desktop" ? DEFAULT_DESKTOP_CAPABILITIES : DEFAULT_BROWSER_CAPABILITIES,
        )
      }
    }
    syncHostMode()
    ctx.effect(() => ctx.hostEnv.store.subscribe(syncHostMode))
  }
  mountHostCapabilities(ctx, handle.bundle)
}

BrowserHostPlugin.inject = ["hostRegistry", "hostEnv"] as const
