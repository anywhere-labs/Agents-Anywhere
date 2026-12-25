/**
 * Cordis v4 `Service` wrappers for the 6 Host Capability Services (`ctx.hostHttp`, `ctx.hostRpc`,
 * `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`, `ctx.hostWorkspace`) and `ctx.hostRegistry`.
 *
 * Strictly avoids ES `#private` fields inside `Service` subclasses (Cordis Proxy safety).
 */

import { Context, Service } from "cordis"
import { MeshCallError } from "meshcall/web"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { TerminalAttachRequest } from "@/lib/types/v3"
import type { ReadonlyObservableStore } from "../store"
import type { HostRegistry } from "./registry"
import type {
  HostCapabilitiesBundle,
  HostCapabilitiesService,
  HostHttpRequestInit,
  HostHttpService,
  HostMirrorService,
  HostMirrorSnapshot,
  HostNavigationTarget,
  HostRpcService,
  HostUiConfirmOptions,
  HostUiPromptOptions,
  HostUiService,
  HostUiToastOptions,
  HostUiToastTone,
} from "./types"
import type { HostWorkspaceProjectPatch, HostWorkspaceService } from "./workspace"

export class HostRegistryService extends Service {
  static override readonly name = "hostRegistry"
  readonly registry: HostRegistry

  constructor(ctx: Context, config: { readonly registry: HostRegistry }) {
    super(ctx, "hostRegistry")
    this.registry = config.registry
  }

  bind(bundle: HostCapabilitiesBundle): () => void {
    return this.registry.bind(bundle)
  }
}

export class HostHttpCordisService extends Service implements HostHttpService {
  static override readonly name = "hostHttp"
  private readonly _impl: HostHttpService

  constructor(ctx: Context, impl: HostHttpService) {
    super(ctx, "hostHttp")
    this._impl = impl
  }

  request(relativePath: string, init?: HostHttpRequestInit) {
    return this._impl.request(relativePath, init)
  }

  requestJson<T>(relativePath: string, init?: HostHttpRequestInit) {
    return this._impl.requestJson<T>(relativePath, init)
  }

  openEventStream(relativePath: string, init?: HostHttpRequestInit) {
    if (!this._impl.openEventStream) {
      return Promise.reject(new MeshCallError("unimplemented", "openEventStream not supported"))
    }
    return this._impl.openEventStream(relativePath, init)
  }

  resolveBinaryUrl(relativePath: string) {
    if (!this._impl.resolveBinaryUrl) {
      return Promise.reject(new MeshCallError("unimplemented", "resolveBinaryUrl not supported"))
    }
    return this._impl.resolveBinaryUrl(relativePath)
  }
}

export class HostRpcCordisService extends Service implements HostRpcService {
  static override readonly name = "hostRpc"
  readonly tunnelManagerStore: ReadonlyObservableStore<DeviceTunnelManager | null>
  private readonly _impl: HostRpcService

  constructor(ctx: Context, impl: HostRpcService) {
    super(ctx, "hostRpc")
    this._impl = impl
    this.tunnelManagerStore = impl.tunnelManagerStore
  }

  getTunnelManager() {
    return this._impl.getTunnelManager()
  }

  getDeviceRpc(deviceId: string) {
    return this._impl.getDeviceRpc(deviceId)
  }

  attachTerminal(deviceId: string, req: TerminalAttachRequest, signal?: AbortSignal) {
    return this._impl.attachTerminal(deviceId, req, signal)
  }
}

export class HostUiCordisService extends Service implements HostUiService {
  static override readonly name = "hostUi"
  private readonly _impl: HostUiService

  constructor(ctx: Context, impl: HostUiService) {
    super(ctx, "hostUi")
    this._impl = impl
  }

  toast(message: string, tone?: HostUiToastTone, options?: HostUiToastOptions) {
    this._impl.toast(message, tone, options)
  }

  confirm(opts: HostUiConfirmOptions) {
    return this._impl.confirm(opts)
  }

  prompt(opts: HostUiPromptOptions) {
    return this._impl.prompt(opts)
  }

  copyText(text: string) {
    return this._impl.copyText(text)
  }

  openExternalUrl(url: string) {
    this._impl.openExternalUrl(url)
  }

  openDeviceFile(deviceId: string, path: string) {
    this._impl.openDeviceFile?.(deviceId, path)
  }

  downloadDeviceFile(deviceId: string, path: string, filename?: string) {
    this._impl.downloadDeviceFile?.(deviceId, path, filename)
  }

  navigate(target: HostNavigationTarget) {
    this._impl.navigate(target)
  }
}

export class HostMirrorCordisService extends Service implements HostMirrorService {
  static override readonly name = "hostMirror"
  readonly store: ReadonlyObservableStore<HostMirrorSnapshot>

  constructor(ctx: Context, impl: HostMirrorService) {
    super(ctx, "hostMirror")
    this.store = impl.store
  }
}

export class HostCapabilitiesCordisService extends Service implements HostCapabilitiesService {
  static override readonly name = "hostCapabilities"
  readonly store: ReadonlyObservableStore<ReadonlySet<string>>
  private readonly _impl: HostCapabilitiesService

  constructor(ctx: Context, impl: HostCapabilitiesService) {
    super(ctx, "hostCapabilities")
    this._impl = impl
    this.store = impl.store
  }

  has(capability: string): boolean {
    return this._impl.has(capability)
  }
}

export class HostWorkspaceCordisService extends Service implements HostWorkspaceService {
  static override readonly name = "hostWorkspace"
  private readonly _impl: HostWorkspaceService

  constructor(ctx: Context, impl: HostWorkspaceService) {
    super(ctx, "hostWorkspace")
    this._impl = impl
  }

  refreshDeviceProjects(deviceId?: string) {
    return this._impl.refreshDeviceProjects(deviceId)
  }

  ensureDeviceProject(deviceId: string, cwd: string, name?: string) {
    return this._impl.ensureDeviceProject(deviceId, cwd, name)
  }

  updateDeviceProject(deviceId: string, projectId: string, patch: HostWorkspaceProjectPatch) {
    return this._impl.updateDeviceProject(deviceId, projectId, patch)
  }

  reorderDeviceProject(
    deviceId: string,
    projectId: string,
    prevId?: string | null,
    nextId?: string | null,
  ) {
    return this._impl.reorderDeviceProject(deviceId, projectId, prevId, nextId)
  }

  deleteDeviceProject(deviceId: string, projectId: string) {
    return this._impl.deleteDeviceProject(deviceId, projectId)
  }

  reorderDeviceSession(
    deviceId: string,
    sessionId: string,
    prevId?: string | null,
    nextId?: string | null,
  ) {
    return this._impl.reorderDeviceSession(deviceId, sessionId, prevId, nextId)
  }

  setDeviceSessionHidden(
    deviceId: string,
    sessionId: string,
    hidden: boolean,
    opts?: { unpin?: boolean },
  ) {
    return this._impl.setDeviceSessionHidden(deviceId, sessionId, hidden, opts)
  }

  updateDeviceAppearance(deviceId: string, patch: { name?: string; color?: string | null }) {
    return this._impl.updateDeviceAppearance(deviceId, patch)
  }
}

/**
 * Registers all 6 Host Capability Services onto Cordis `ctx` (`ctx.hostHttp`, `ctx.hostRpc`,
 * `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`, `ctx.hostWorkspace`) and binds them
 * into `ctx.hostRegistry` for the lifetime of the calling plugin Fiber.
 */
export function mountHostCapabilities(ctx: Context, bundle: HostCapabilitiesBundle): void {
  ctx.use(HostHttpCordisService, bundle.http)
  ctx.use(HostRpcCordisService, bundle.rpc)
  ctx.use(HostUiCordisService, bundle.ui)
  ctx.use(HostMirrorCordisService, bundle.mirror)
  ctx.use(HostCapabilitiesCordisService, bundle.capabilities)
  ctx.use(HostWorkspaceCordisService, bundle.workspace)
  ctx.effect(() => ctx.hostRegistry.bind(bundle))
}

declare module "cordis" {
  interface Context {
    hostRegistry: HostRegistryService
    hostHttp: HostHttpCordisService
    hostRpc: HostRpcCordisService
    hostUi: HostUiCordisService
    hostMirror: HostMirrorCordisService
    hostCapabilities: HostCapabilitiesCordisService
    hostWorkspace: HostWorkspaceCordisService
  }
}
