/**
 * `MockHostPlugin`: pure in-memory implementation of the 5 Host Capability Services for unit
 * tests, dual-host verification suites, and Storybook previews.
 *
 * Touches zero browser globals (`window`, `fetch`, `navigator`, `sonner`).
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
  type WebHostMode,
} from "@/lib/kernel"
import type {
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"

export interface MockHostRecordedCalls {
  readonly http: Array<{ readonly relativePath: string; readonly init?: HostHttpRequestInit }>
  readonly toasts: Array<{
    readonly message: string
    readonly tone?: HostUiToastTone
    readonly options?: HostUiToastOptions
  }>
  readonly confirms: HostUiConfirmOptions[]
  readonly prompts: HostUiPromptOptions[]
  readonly copiedTexts: string[]
  readonly openedUrls: string[]
  readonly openedDeviceFiles: Array<{ readonly deviceId: string; readonly path: string }>
  readonly downloadedDeviceFiles: Array<{
    readonly deviceId: string
    readonly path: string
    readonly filename?: string
  }>
  readonly navigations: HostNavigationTarget[]
}

export interface MockHostServicesOptions {
  readonly mode?: WebHostMode
  readonly initialMirror?: Partial<HostMirrorSnapshot>
  readonly initialCapabilities?: Iterable<string>
  readonly onHttpRequest?: (
    relativePath: string,
    init?: HostHttpRequestInit,
  ) => Promise<ControlHttpResponse> | ControlHttpResponse
  readonly onHttpJson?: (
    relativePath: string,
    init?: HostHttpRequestInit,
  ) => Promise<unknown> | unknown
  readonly onResolveBinaryUrl?: (relativePath: string) => Promise<string> | string
  readonly onRpcUnary?: (
    deviceId: string,
    service: string,
    method: string,
    request: unknown,
    options?: CallOptions,
  ) => Promise<unknown> | unknown
  readonly onRpcServerStream?: (
    deviceId: string,
    service: string,
    method: string,
    request: unknown,
    options?: CallOptions,
  ) => RpcStream<unknown>
  readonly onAttachTerminal?: (
    deviceId: string,
    req: TerminalAttachRequest,
    signal?: AbortSignal,
  ) => RpcDuplex<TerminalInputFrame, TerminalOutputFrame>
  readonly confirmResult?:
    | boolean
    | ((opts: HostUiConfirmOptions) => boolean | Promise<boolean>)
  readonly promptResult?:
    | string
    | null
    | ((opts: HostUiPromptOptions) => string | null | Promise<string | null>)
}

export interface MockHostServicesHandle {
  readonly bundle: HostCapabilitiesBundle
  readonly mirrorStore: ObservableStore<HostMirrorSnapshot>
  readonly capabilitiesStore: ObservableStore<ReadonlySet<string>>
  readonly calls: MockHostRecordedCalls
  patchMirror(patch: Partial<HostMirrorSnapshot>): void
  setCapabilities(next: Iterable<string>): void
}

export function createJsonHttpResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): ControlHttpResponse {
  const payload = typeof body === "string" ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? "OK" : `HTTP ${status}`,
    headers: new Headers({ "content-type": "application/json", ...headers }),
    text: async () => payload,
  }
}

export function createMockHostServices(
  options: MockHostServicesOptions = {},
): MockHostServicesHandle {
  const mode = options.mode ?? "web"
  const mirrorStore = new ObservableStore<HostMirrorSnapshot>({
    ...createDefaultHostMirrorSnapshot(mode),
    accountId: "mock::account",
    userId: "mock::user",
    ...options.initialMirror,
  })
  const capabilitiesStore = new ObservableStore<ReadonlySet<string>>(
    new Set(options.initialCapabilities ?? ["http.cancel", "rpc.unary.cancel", "clipboard"]),
  )

  const calls: MockHostRecordedCalls = {
    http: [],
    toasts: [],
    confirms: [],
    prompts: [],
    copiedTexts: [],
    openedUrls: [],
    openedDeviceFiles: [],
    downloadedDeviceFiles: [],
    navigations: [],
  }

  const http: HostHttpService = {
    async request(relativePath: string, init?: HostHttpRequestInit): Promise<ControlHttpResponse> {
      calls.http.push({ relativePath, init })
      if (init?.signal?.aborted) {
        throw new CallCancelledError("Mock HTTP request aborted")
      }
      if (options.onHttpRequest) {
        return options.onHttpRequest(relativePath, init)
      }
      if (options.onHttpJson) {
        const value = await options.onHttpJson(relativePath, init)
        return createJsonHttpResponse(value)
      }
      return createJsonHttpResponse({ code: "not_found", detail: `Unhandled ${relativePath}` }, 404)
    },
    async requestJson<T>(relativePath: string, init?: HostHttpRequestInit): Promise<T> {
      const res = await http.request(relativePath, init)
      return parseControlJsonResponse<T>(res)
    },
    async resolveBinaryUrl(relativePath: string): Promise<string> {
      if (options.onResolveBinaryUrl) {
        return options.onResolveBinaryUrl(relativePath)
      }
      return `mock://control${relativePath}`
    },
  }

  const rpc: HostRpcService = {
    getDeviceRpc(deviceId: string): MeshCallRpc {
      const build = (baseOptions: CallOptions = {}): MeshCallRpc => {
        const client: MeshCallRpc = {
          async unary<Req, Res>(
            service: string,
            method: string,
            request: Req,
            callOpts?: CallOptions,
          ): Promise<Res> {
            const merged = { ...baseOptions, ...callOpts }
            if (merged.signal?.aborted) throw new CallCancelledError("Mock RPC aborted")
            if (!options.onRpcUnary) {
              throw new MeshCallError("unimplemented", `Unhandled RPC ${service}/${method}`)
            }
            return (await options.onRpcUnary(deviceId, service, method, request, merged)) as Res
          },
          serverStream<Req, Item>(
            service: string,
            method: string,
            request: Req,
            callOpts?: CallOptions,
          ): RpcStream<Item> {
            const merged = { ...baseOptions, ...callOpts }
            if (options.onRpcServerStream) {
              return options.onRpcServerStream(
                deviceId,
                service,
                method,
                request,
                merged,
              ) as RpcStream<Item>
            }
            const empty: RpcStream<Item> = {
              get trailers() {
                return {}
              },
              next: () => Promise.resolve({ done: true, value: undefined }),
              return: () => Promise.resolve({ done: true, value: undefined }),
              cancel: () => Promise.resolve(),
              [Symbol.asyncIterator]() {
                return empty
              },
            }
            return empty
          },
          clientStream: () =>
            Promise.reject(new MeshCallError("unimplemented", "Mock clientStream not configured")),
          withOptions(extra: CallOptions) {
            return build({ ...baseOptions, ...extra }) as typeof client
          },
          close: () => Promise.resolve(),
        }
        return client
      }
      return build()
    },
    attachTerminal(
      deviceId: string,
      req: TerminalAttachRequest,
      signal?: AbortSignal,
    ): RpcDuplex<TerminalInputFrame, TerminalOutputFrame> {
      if (options.onAttachTerminal) {
        return options.onAttachTerminal(deviceId, req, signal)
      }
      const empty: RpcDuplex<TerminalInputFrame, TerminalOutputFrame> = {
        get trailers() {
          return {}
        },
        send: () => Promise.resolve(),
        closeSend: () => Promise.resolve(),
        cancel: () => Promise.resolve(),
        next: () => Promise.resolve({ done: true, value: undefined }),
        return: () => Promise.resolve({ done: true, value: undefined }),
        [Symbol.asyncIterator]() {
          return empty
        },
      }
      return empty
    },
  }

  const ui: HostUiService = {
    toast(message: string, tone?: HostUiToastTone, opts?: HostUiToastOptions) {
      calls.toasts.push({ message, tone, options: opts })
    },
    async confirm(opts: HostUiConfirmOptions): Promise<boolean> {
      calls.confirms.push(opts)
      if (typeof options.confirmResult === "function") return options.confirmResult(opts)
      return options.confirmResult ?? true
    },
    async prompt(opts: HostUiPromptOptions): Promise<string | null> {
      calls.prompts.push(opts)
      if (typeof options.promptResult === "function") return options.promptResult(opts)
      return options.promptResult ?? opts.defaultValue ?? null
    },
    async copyText(text: string): Promise<void> {
      calls.copiedTexts.push(text)
    },
    openExternalUrl(url: string): void {
      calls.openedUrls.push(url)
    },
    openDeviceFile(deviceId: string, path: string): void {
      calls.openedDeviceFiles.push({ deviceId, path })
    },
    downloadDeviceFile(deviceId: string, path: string, filename?: string): void {
      calls.downloadedDeviceFiles.push({ deviceId, path, filename })
    },
    navigate(target: HostNavigationTarget): void {
      calls.navigations.push(target)
    },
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
    calls,
    patchMirror(patch: Partial<HostMirrorSnapshot>) {
      mirrorStore.patch(patch)
    },
    setCapabilities(next: Iterable<string>) {
      capabilitiesStore.setState(new Set(next))
    },
  }
}

export type MockHostPluginConfig =
  | { readonly handle: MockHostServicesHandle }
  | MockHostServicesOptions

export function MockHostPlugin(ctx: Context, config: MockHostPluginConfig = {}): void {
  const handle = "handle" in config ? config.handle : createMockHostServices(config)
  mountHostCapabilities(ctx, handle.bundle)
}

MockHostPlugin.inject = ["hostRegistry"] as const
