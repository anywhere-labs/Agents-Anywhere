/**
 * Host-agnostic capability service contracts for the Cordis v4 Web Kernel.
 *
 * Business components depend ONLY on these 6 uniform services (`ctx.hostHttp`, `ctx.hostRpc`,
 * `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`, `ctx.hostWorkspace`) and never inspect
 * `window.aaDesktop`, `isNativeMobileBridgeActive()`, or pull raw Bearer tokens / server origins
 * from `useWorkbench()`.
 */

import type { MeshCallRpc, RpcDuplex } from "meshcall/web"

import { ControlApiError, type ControlHttpResponse } from "@/lib/api/control-http"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { BridgeRoute, BridgeTheme } from "@/lib/mobile-embed/protocol"
import type {
  DeviceRecord,
  ProjectRecordView,
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"
import type { WebHostMode } from "../host-env"
import type { ReadonlyObservableStore } from "../store"
import type { HostWorkspaceService } from "./workspace"

// ── 1. Control-Plane HTTP (relative paths only; host handles origin/auth/cookies/tokens) ───────

export interface HostHttpRequestInit {
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD"
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: BodyInit | null
  readonly cache?: RequestCache
  readonly signal?: AbortSignal
}

export interface HostHttpService {
  request(relativePath: string, init?: HostHttpRequestInit): Promise<ControlHttpResponse>
  requestJson<T>(relativePath: string, init?: HostHttpRequestInit): Promise<T>
  /** Opens a streaming `text/event-stream` response (available when host advertises `"http.sse"`). */
  openEventStream?(relativePath: string, init?: HostHttpRequestInit): Promise<Response>
  /** Resolves a zero-Base64 preview/download URL (direct origin URL on Web/Desktop, blob URL on Mobile). */
  resolveBinaryUrl?(relativePath: string): Promise<string>
}

// ── 2. Device Business RPC & Terminal Duplex (narrow interface + reactive tunnel manager) ──────

export interface HostRpcService {
  readonly tunnelManagerStore: ReadonlyObservableStore<DeviceTunnelManager | null>
  getTunnelManager(): DeviceTunnelManager | null
  getDeviceRpc(deviceId: string): MeshCallRpc
  attachTerminal(
    deviceId: string,
    req: TerminalAttachRequest,
    signal?: AbortSignal,
  ): RpcDuplex<TerminalInputFrame, TerminalOutputFrame>
}

// ── 3. Host UI & Navigation ────────────────────────────────────────────────────────────────────

export type HostUiToastTone = "info" | "success" | "warning" | "danger"

export interface HostUiToastAction {
  readonly label: string
  readonly onClick: () => void
}

export interface HostUiToastOptions {
  readonly description?: string
  readonly action?: HostUiToastAction
}

export interface HostUiConfirmOptions {
  readonly title: string
  readonly message?: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly destructive?: boolean
}

export interface HostUiPromptOptions {
  readonly title: string
  readonly message?: string
  readonly defaultValue?: string
  readonly placeholder?: string
  readonly confirmLabel?: string
}

export type HostNavigationTarget =
  | {
      readonly kind: "drive"
      readonly path?: string
      readonly ref?: string
      readonly fileId?: string
      readonly tab?: "files" | "transfers"
    }
  | {
      readonly kind: "device"
      readonly deviceId: string
      readonly tab?: string
      readonly section?: string
    }
  | {
      readonly kind: "session"
      readonly deviceId: string
      readonly sessionId: string
    }
  | {
      readonly kind: "new_session"
      readonly deviceId?: string
      readonly agentId?: string
      readonly cwd?: string
    }
  | {
      readonly kind: "panel"
      readonly tab: string
      readonly path?: string
      readonly slotId?: string
      readonly terminalId?: string
    }
  | {
      readonly kind: "settings"
      readonly section?: string
    }
  | { readonly kind: "orches" }
  | { readonly kind: "help"; readonly slug?: string }
  | { readonly kind: "back" }
  | { readonly kind: "path"; readonly href: string; readonly replace?: boolean }

export interface HostUiService {
  toast(message: string, tone?: HostUiToastTone, options?: HostUiToastOptions): void
  confirm(opts: HostUiConfirmOptions): Promise<boolean>
  prompt(opts: HostUiPromptOptions): Promise<string | null>
  copyText(text: string): Promise<void>
  openExternalUrl(url: string): void
  openDeviceFile?(deviceId: string, path: string): void
  downloadDeviceFile?(deviceId: string, path: string, filename?: string): void
  navigate(target: HostNavigationTarget): void
}

// ── 4. Read-Only Host State Mirror (zero React Context fan-out via ObservableStore) ────────────

export interface HostMirrorSnapshot {
  readonly hostMode: WebHostMode
  readonly accountId: string | null
  readonly userId: string | null
  readonly localDeviceId: string | null
  readonly devices: readonly DeviceRecord[]
  readonly deviceProjectsMap: Readonly<Record<string, readonly ProjectRecordView[]>>
  readonly pairedDeviceIds: ReadonlySet<string>
  readonly theme: BridgeTheme
  readonly locale: string
  readonly route: BridgeRoute | null
}

export interface HostMirrorService {
  readonly store: ReadonlyObservableStore<HostMirrorSnapshot>
}

// ── 5. Negotiated Host Capabilities (backward-compatible feature gating) ───────────────────────

export interface HostCapabilitiesService {
  readonly store: ReadonlyObservableStore<ReadonlySet<string>>
  has(capability: string): boolean
}

export interface HostCapabilitiesBundle {
  readonly http: HostHttpService
  readonly rpc: HostRpcService
  readonly ui: HostUiService
  readonly mirror: HostMirrorService
  readonly capabilities: HostCapabilitiesService
  readonly workspace: HostWorkspaceService
}

export const DEFAULT_HOST_BRIDGE_THEME: BridgeTheme = {
  scheme: "dark",
  insets: { top: 0, bottom: 0, left: 0, right: 0 },
  font_scale: 1,
  reduce_motion: false,
  high_contrast: false,
}

const EMPTY_DEVICE_PROJECTS_MAP: Readonly<Record<string, readonly ProjectRecordView[]>> = {}

export function createDefaultHostMirrorSnapshot(mode: WebHostMode = "web"): HostMirrorSnapshot {
  return {
    hostMode: mode,
    accountId: null,
    userId: null,
    localDeviceId: null,
    devices: [],
    deviceProjectsMap: EMPTY_DEVICE_PROJECTS_MAP,
    pairedDeviceIds: new Set<string>(),
    theme: DEFAULT_HOST_BRIDGE_THEME,
    locale: "zh-CN",
    route: null,
  }
}

/**
 * Parses a control-plane JSON response uniformly across Browser, Desktop, Mobile Bridge, and Mock
 * hosts, throwing typed `ControlApiError` on non-2xx responses.
 */
export async function parseControlJsonResponse<T>(res: ControlHttpResponse): Promise<T> {
  const text = await res.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (!res.ok) {
    const obj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null
    const code = typeof obj?.code === "string" ? obj.code : `http_${res.status}`
    const detail =
      typeof obj?.detail === "string"
        ? obj.detail
        : typeof obj?.message === "string"
          ? obj.message
          : res.statusText || `HTTP ${res.status}`
    throw new ControlApiError(res.status, code, detail)
  }
  return parsed as T
}
