/**
 * Cordis v4 `Service` wrappers for the 5 Host Capability Services (`ctx.hostHttp`, `ctx.hostRpc`,
 * `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`) and `ctx.hostRegistry`.
 *
 * Strictly avoids ES `#private` fields inside `Service` subclasses (Cordis Proxy safety).
 */

import { Context, Service } from "cordis"
import { MeshCallError } from "meshcall/web"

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

  resolveBinaryUrl(relativePath: string) {
    if (!this._impl.resolveBinaryUrl) {
      return Promise.reject(new MeshCallError("unimplemented", "resolveBinaryUrl not supported"))
    }
    return this._impl.resolveBinaryUrl(relativePath)
  }
}

export class HostRpcCordisService extends Service implements HostRpcService {
  static override readonly name = "hostRpc"
  private readonly _impl: HostRpcService

  constructor(ctx: Context, impl: HostRpcService) {
    super(ctx, "hostRpc")
    this._impl = impl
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

/**
 * Registers all 5 Host Capability Services onto Cordis `ctx` (`ctx.hostHttp`, `ctx.hostRpc`,
 * `ctx.hostUi`, `ctx.hostMirror`, `ctx.hostCapabilities`) and binds them into `ctx.hostRegistry`
 * for the lifetime of the calling plugin Fiber.
 */
export function mountHostCapabilities(ctx: Context, bundle: HostCapabilitiesBundle): void {
  ctx.use(HostHttpCordisService, bundle.http)
  ctx.use(HostRpcCordisService, bundle.rpc)
  ctx.use(HostUiCordisService, bundle.ui)
  ctx.use(HostMirrorCordisService, bundle.mirror)
  ctx.use(HostCapabilitiesCordisService, bundle.capabilities)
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
  }
}
