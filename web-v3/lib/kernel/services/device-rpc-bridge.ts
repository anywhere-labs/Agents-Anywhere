/**
 * Browser-safe bridge mounting `lib/generated/cordis.ts` targeted RPC client plugins onto an
 * isolated per-device Cordis v4 sub-Context backed by `DeviceTunnelManager` (`meshcall/cordis/web`).
 *
 * Disposing the returned scope Fiber (or its parent account Fiber) automatically aborts every
 * in-flight unary RPC and watch stream opened through `ctx["rpc:device"]`, `ctx["rpc:agents"]`, etc.
 */

import type { Context, Fiber } from "cordis"
import { MeshCallRpcService } from "meshcall/cordis/web"
import type { CallOptions, MeshCallRpc, RpcStream } from "meshcall/web"

import {
  isolateTargetedRpcContext,
  registerTargetedRpcPlugins,
} from "@/lib/generated/cordis"
import type { TunnelDeviceTarget, TunnelRpcHost } from "@/lib/mesh/tunnel/types"

export interface MountedDeviceRpcScope {
  readonly deviceId: string
  readonly ctx: Context
  readonly fiber: Fiber
  dispose(): Promise<void>
}

function createTunnelRpcStream<Item>(
  rpcHost: TunnelRpcHost,
  device: TunnelDeviceTarget,
  service: string,
  method: string,
  request: unknown,
  options?: CallOptions,
): RpcStream<Item> {
  const localAbort = new AbortController()
  const upstreamSignal = options?.signal
  const onUpstreamAbort = () => localAbort.abort(upstreamSignal?.reason)
  if (upstreamSignal) {
    if (upstreamSignal.aborted) localAbort.abort(upstreamSignal.reason)
    else upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true })
  }

  let activeInner: RpcStream<Item> | null = null
  let lastTrailers: Record<string, string> = {}

  const gen = rpcHost.streamWithRefresh<Item>(
    device,
    (mesh) => {
      const stream = mesh.serverStream<unknown, Item>(service, method, request, {
        ...options,
        signal: localAbort.signal,
      })
      activeInner = stream
      return {
        async *[Symbol.asyncIterator]() {
          try {
            for await (const item of stream) {
              yield item
            }
          } finally {
            lastTrailers = { ...(stream.trailers ?? {}) }
          }
        },
      }
    },
    localAbort.signal,
  )

  const cleanup = () => {
    upstreamSignal?.removeEventListener("abort", onUpstreamAbort)
  }

  const rpcStream: RpcStream<Item> = {
    get trailers() {
      return activeInner?.trailers ?? lastTrailers
    },
    async next() {
      try {
        const result = await gen.next()
        if (result.done) cleanup()
        return result
      } catch (err) {
        cleanup()
        throw err
      }
    },
    async return(value?: unknown) {
      cleanup()
      localAbort.abort()
      await activeInner?.cancel?.().catch(() => undefined)
      return gen.return(value as never)
    },
    async throw(err?: unknown) {
      cleanup()
      localAbort.abort(err)
      return gen.throw(err)
    },
    async cancel(reason?: string) {
      cleanup()
      localAbort.abort(reason)
      await activeInner?.cancel?.(reason).catch(() => undefined)
      await gen.return().catch(() => undefined)
    },
    [Symbol.asyncIterator]() {
      return this
    },
    async [Symbol.asyncDispose]() {
      await this.cancel("disposed")
    },
  }
  return rpcStream
}

function mergeRpcCallOptions(base: CallOptions, extra: CallOptions): CallOptions {
  return {
    ...base,
    ...extra,
    ...(base.metadata || extra.metadata
      ? { metadata: { ...(base.metadata ?? {}), ...(extra.metadata ?? {}) } }
      : {}),
  }
}

/** Wraps a `DeviceTunnelManager` RPC host + target device into a standard browser-safe `MeshCallRpc`. */
export function createTunnelDeviceRpc(
  rpcHost: TunnelRpcHost,
  device: TunnelDeviceTarget,
  baseOptions?: CallOptions,
): MeshCallRpc {
  const resolveOpts = (callOpts?: CallOptions): CallOptions | undefined => {
    if (!baseOptions) return callOpts
    if (!callOpts) return baseOptions
    return mergeRpcCallOptions(baseOptions, callOpts)
  }

  const rpc: MeshCallRpc = {
    unary<Request, Response>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions,
    ): Promise<Response> {
      const merged = resolveOpts(options)
      return rpcHost.withRefresh(device, (mesh) =>
        mesh.unary<Request, Response>(service, method, request, merged),
      )
    },
    serverStream<Request, Item>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions,
    ): RpcStream<Item> {
      return createTunnelRpcStream<Item>(
        rpcHost,
        device,
        service,
        method,
        request,
        resolveOpts(options),
      )
    },
    clientStream<Request, Item, Response>(
      service: string,
      method: string,
      request: Request,
      items: AsyncIterable<Item>,
      options?: CallOptions,
    ): Promise<Response> {
      const merged = resolveOpts(options)
      return rpcHost.withRefresh(device, (mesh) =>
        mesh.clientStream<Request, Item, Response>(service, method, request, items, merged),
      )
    },
    withOptions(extra: CallOptions) {
      return createTunnelDeviceRpc(rpcHost, device, resolveOpts(extra)) as typeof rpc
    },
  }
  return rpc
}

/**
 * Mounts an isolated per-device Cordis sub-Context under `parentCtx` (typically the active account
 * child Fiber) with `MeshCallRpcService` and all 6 generated targeted RPC client plugins.
 */
export async function mountDeviceRpcScope(
  parentCtx: Context,
  rpcHost: TunnelRpcHost,
  device: TunnelDeviceTarget,
): Promise<MountedDeviceRpcScope> {
  const isolatedCtx = isolateTargetedRpcContext(parentCtx, true)
  const scopeFiber = isolatedCtx.use(() => {})
  await scopeFiber

  const deviceCtx = scopeFiber.ctx
  await deviceCtx.use(MeshCallRpcService, {
    rpc: createTunnelDeviceRpc(rpcHost, device),
    closeOnDispose: false,
  })
  const pluginFibers = registerTargetedRpcPlugins(deviceCtx, { instance: device.id })
  await Promise.all(pluginFibers)

  return {
    deviceId: device.id,
    ctx: deviceCtx,
    fiber: scopeFiber,
    async dispose() {
      await scopeFiber.dispose().catch(() => undefined)
    },
  }
}
