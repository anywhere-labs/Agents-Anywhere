/**
 * React-free `HostRegistry`: stable `ObservableStore`s and delegating facades for the 5 Host
 * Capability Services (`http`, `rpc`, `ui`, `mirror`, `capabilities`).
 *
 * Uses stacked token bindings so synchronous React layout mounts and asynchronous Cordis Fiber
 * mounts compose safely under React 19 StrictMode without ever dropping an active host binding.
 */

import { CallCancelledError, type MeshCallRpc, type RpcDuplex } from "meshcall/web"

import type { ControlHttpResponse } from "@/lib/api/control-http"
import type {
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"
import type { WebHostMode } from "../host-env"
import { ObservableStore } from "../store"
import { createDeferredRpcDuplex, createDelegatingDeviceRpc } from "./rpc-proxy"
import {
  createDefaultHostMirrorSnapshot,
  type HostCapabilitiesBundle,
  type HostCapabilitiesService,
  type HostHttpRequestInit,
  type HostHttpService,
  type HostMirrorService,
  type HostMirrorSnapshot,
  type HostNavigationTarget,
  type HostRpcService,
  type HostUiConfirmOptions,
  type HostUiPromptOptions,
  type HostUiService,
  type HostUiToastOptions,
  type HostUiToastTone,
} from "./types"

const EMPTY_CAPABILITIES: ReadonlySet<string> = new Set()

export { createDeferredRpcDuplex } from "./rpc-proxy"

interface HostBindingEntry {
  readonly token: symbol
  readonly bundle: HostCapabilitiesBundle
}

export class HostRegistry {
  readonly mirrorStore: ObservableStore<HostMirrorSnapshot>
  readonly capabilitiesStore: ObservableStore<ReadonlySet<string>>
  readonly boundStore: ObservableStore<boolean>

  private readonly _bindings: HostBindingEntry[] = []
  private _bundle: HostCapabilitiesBundle | null = null
  private _unsubMirror: (() => void) | null = null
  private _unsubCaps: (() => void) | null = null
  private _disposed = false
  private readonly _defaultMode: WebHostMode
  private readonly _waiters = new Set<{
    resolve: (bundle: HostCapabilitiesBundle) => void
    reject: (err: Error) => void
  }>()

  readonly http: HostHttpService
  readonly rpc: HostRpcService
  readonly ui: HostUiService
  readonly mirror: HostMirrorService
  readonly capabilities: HostCapabilitiesService

  constructor(defaultMode: WebHostMode = "web") {
    this._defaultMode = defaultMode
    this.mirrorStore = new ObservableStore<HostMirrorSnapshot>(
      createDefaultHostMirrorSnapshot(defaultMode),
    )
    this.capabilitiesStore = new ObservableStore<ReadonlySet<string>>(EMPTY_CAPABILITIES)
    this.boundStore = new ObservableStore<boolean>(false)

    this.http = {
      request: (
        relativePath: string,
        init?: HostHttpRequestInit,
      ): Promise<ControlHttpResponse> => {
        if (this._bundle) {
          return this._bundle.http.request(relativePath, init)
        }
        return this._requireBundle(init?.signal).then((b) => b.http.request(relativePath, init))
      },
      requestJson: <T,>(
        relativePath: string,
        init?: HostHttpRequestInit,
      ): Promise<T> => {
        if (this._bundle) {
          return this._bundle.http.requestJson<T>(relativePath, init)
        }
        return this._requireBundle(init?.signal).then((b) => b.http.requestJson<T>(relativePath, init))
      },
      resolveBinaryUrl: (relativePath: string): Promise<string> => {
        const invoke = (bundle: HostCapabilitiesBundle) => {
          if (!bundle.http.resolveBinaryUrl) {
            return Promise.reject(new Error("Active host does not support resolveBinaryUrl"))
          }
          return bundle.http.resolveBinaryUrl(relativePath)
        }
        if (this._bundle) return invoke(this._bundle)
        return this._requireBundle().then(invoke)
      },
    }

    this.rpc = {
      getDeviceRpc: (deviceId: string): MeshCallRpc =>
        createDelegatingDeviceRpc(
          () => this._bundle,
          (signal) => this._requireBundle(signal),
          deviceId,
        ),
      attachTerminal: (
        deviceId: string,
        req: TerminalAttachRequest,
        signal?: AbortSignal,
      ): RpcDuplex<TerminalInputFrame, TerminalOutputFrame> => {
        if (this._bundle) {
          return this._bundle.rpc.attachTerminal(deviceId, req, signal)
        }
        return createDeferredRpcDuplex(
          this._requireBundle(signal).then((b) => b.rpc.attachTerminal(deviceId, req, signal)),
        )
      },
    }

    this.ui = {
      toast: (message: string, tone?: HostUiToastTone, options?: HostUiToastOptions) => {
        this._bundle?.ui.toast(message, tone, options)
      },
      confirm: async (opts: HostUiConfirmOptions) => {
        const bundle = await this._requireBundle()
        return bundle.ui.confirm(opts)
      },
      prompt: async (opts: HostUiPromptOptions) => {
        const bundle = await this._requireBundle()
        return bundle.ui.prompt(opts)
      },
      copyText: async (text: string) => {
        const bundle = await this._requireBundle()
        return bundle.ui.copyText(text)
      },
      openExternalUrl: (url: string) => {
        this._bundle?.ui.openExternalUrl(url)
      },
      openDeviceFile: (deviceId: string, path: string) => {
        this._bundle?.ui.openDeviceFile?.(deviceId, path)
      },
      downloadDeviceFile: (deviceId: string, path: string, filename?: string) => {
        this._bundle?.ui.downloadDeviceFile?.(deviceId, path, filename)
      },
      navigate: (target: HostNavigationTarget) => {
        this._bundle?.ui.navigate(target)
      },
    }

    this.mirror = { store: this.mirrorStore }
    this.capabilities = {
      store: this.capabilitiesStore,
      has: (capability: string) => this.capabilitiesStore.getSnapshot().has(capability),
    }
  }

  get currentBundle(): HostCapabilitiesBundle | null {
    return this._bundle
  }

  bind(bundle: HostCapabilitiesBundle): () => void {
    if (this._disposed) return () => undefined
    const token = Symbol("host-binding")
    this._bindings.push({ token, bundle })
    this._activateTopBinding()

    let unbound = false
    return () => {
      if (unbound) return
      unbound = true
      const idx = this._bindings.findIndex((entry) => entry.token === token)
      if (idx < 0) return
      this._bindings.splice(idx, 1)
      if (!this._disposed) {
        this._activateTopBinding()
      }
    }
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    this._bindings.length = 0
    this._detachListeners()
    this._bundle = null
    this.boundStore.setState(false)
    const err = new CallCancelledError("WebKernel host registry disposed")
    for (const waiter of [...this._waiters]) {
      this._waiters.delete(waiter)
      waiter.reject(err)
    }
  }

  private _activateTopBinding(): void {
    const next = this._bindings.length > 0 ? this._bindings[this._bindings.length - 1]!.bundle : null
    if (next === this._bundle) {
      if (next) {
        this.mirrorStore.setState(next.mirror.store.getSnapshot())
        this.capabilitiesStore.setState(next.capabilities.store.getSnapshot())
      }
      return
    }
    this._detachListeners()
    this._bundle = next
    if (!next) {
      this.boundStore.setState(false)
      this.mirrorStore.setState(createDefaultHostMirrorSnapshot(this._defaultMode))
      this.capabilitiesStore.setState(EMPTY_CAPABILITIES)
      return
    }
    this.mirrorStore.setState(next.mirror.store.getSnapshot())
    this.capabilitiesStore.setState(next.capabilities.store.getSnapshot())
    this._unsubMirror = next.mirror.store.subscribe(() => {
      if (this._bundle === next) {
        this.mirrorStore.setState(next.mirror.store.getSnapshot())
      }
    })
    this._unsubCaps = next.capabilities.store.subscribe(() => {
      if (this._bundle === next) {
        this.capabilitiesStore.setState(next.capabilities.store.getSnapshot())
      }
    })
    this.boundStore.setState(true)
    for (const waiter of [...this._waiters]) {
      this._waiters.delete(waiter)
      waiter.resolve(next)
    }
  }

  private _detachListeners(): void {
    this._unsubMirror?.()
    this._unsubMirror = null
    this._unsubCaps?.()
    this._unsubCaps = null
  }

  private _requireBundle(signal?: AbortSignal): Promise<HostCapabilitiesBundle> {
    if (this._bundle) return Promise.resolve(this._bundle)
    if (this._disposed || signal?.aborted) {
      return Promise.reject(new CallCancelledError("Host capability plugin not mounted"))
    }
    return new Promise<HostCapabilitiesBundle>((resolve, reject) => {
      const onAbort = () => {
        this._waiters.delete(entry)
        reject(new CallCancelledError("Aborted while waiting for host capability plugin"))
      }
      const entry = {
        resolve: (b: HostCapabilitiesBundle) => {
          signal?.removeEventListener("abort", onAbort)
          resolve(b)
        },
        reject: (err: Error) => {
          signal?.removeEventListener("abort", onAbort)
          reject(err)
        },
      }
      this._waiters.add(entry)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }
}
