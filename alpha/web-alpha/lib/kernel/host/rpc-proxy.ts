/**
 * Delegating `MeshCallRpc` and deferred `RpcDuplex` helpers for `HostRegistry`.
 * Keeps `HostRegistry` compact and under the `lib/kernel/` 350-line cohesion cap.
 */

import {
  MeshCallError,
  type CallOptions,
  type MeshCallRpc,
  type RpcDuplex,
  type RpcStream,
} from "meshcall/web"

import type { HostCapabilitiesBundle } from "./types"

type MeshDuplexOptions = Parameters<NonNullable<MeshCallRpc["duplex"]>>[3]

/**
 * Wraps a `Promise<RpcDuplex<TReq, TRes>>` into a synchronous `RpcDuplex<TReq, TRes>` handle so
 * Browser/Desktop hosts and Mobile Bridge hosts satisfy the exact same synchronous signature.
 *
 * Silences unhandled rejections on the internal pending promise (callers still observe the exact
 * rejection via `next()`/`send()`/`closeSend()`), and forwards pre-resolution `cancel()` cleanly.
 */
export function createDeferredRpcDuplex<TReq, TRes>(
  promise: Promise<RpcDuplex<TReq, TRes>>,
): RpcDuplex<TReq, TRes> {
  let resolved: RpcDuplex<TReq, TRes> | null = null
  let cancelled = false
  let cancelReason: string | undefined
  let cancelPromise: Promise<void> | null = null

  const forwardCancelOnce = (inner: RpcDuplex<TReq, TRes>, reason?: string): Promise<void> => {
    if (!cancelPromise) {
      cancelPromise = inner.cancel(reason)
    }
    return cancelPromise
  }

  const pending = promise.then((d) => {
    resolved = d
    if (cancelled) {
      void forwardCancelOnce(d, cancelReason).catch(() => undefined)
    }
    return d
  })
  pending.catch(() => undefined)

  const duplex: RpcDuplex<TReq, TRes> = {
    get trailers() {
      return resolved?.trailers ?? {}
    },
    async send(frame: TReq): Promise<void> {
      const inner = resolved ?? (await pending)
      return inner.send(frame)
    },
    async closeSend(): Promise<void> {
      const inner = resolved ?? (await pending)
      return inner.closeSend()
    },
    async cancel(reason?: string): Promise<void> {
      cancelled = true
      cancelReason = reason
      if (resolved) {
        await forwardCancelOnce(resolved, reason)
        return
      }
      try {
        const inner = await pending
        await forwardCancelOnce(inner, reason)
      } catch {
        // Underlying duplex failed before opening; nothing left to cancel.
      }
    },
    async next(): Promise<IteratorResult<TRes>> {
      const inner = resolved ?? (await pending)
      return inner.next()
    },
    async return(): Promise<IteratorResult<TRes>> {
      cancelled = true
      if (resolved) {
        return resolved.return ? resolved.return() : { done: true, value: undefined }
      }
      try {
        const inner = await pending
        return inner.return ? inner.return() : { done: true, value: undefined }
      } catch {
        return { done: true, value: undefined }
      }
    },
    [Symbol.asyncIterator]() {
      return duplex
    },
  }
  return duplex
}

export function createDelegatingDeviceRpc(
  getBundle: () => HostCapabilitiesBundle | null,
  requireBundle: (signal?: AbortSignal) => Promise<HostCapabilitiesBundle>,
  deviceId: string,
  baseOptions: CallOptions = {},
): MeshCallRpc {
  const rpc: MeshCallRpc = {
    unary: <Req, Res>(
      service: string,
      method: string,
      request: Req,
      options?: CallOptions,
    ) => {
      const merged = { ...baseOptions, ...options }
      const current = getBundle()
      if (current) {
        return current.rpc.getDeviceRpc(deviceId).unary<Req, Res>(service, method, request, merged)
      }
      return requireBundle(merged.signal).then((bundle) =>
        bundle.rpc.getDeviceRpc(deviceId).unary<Req, Res>(service, method, request, merged),
      )
    },
    serverStream: <Req, Item>(
      service: string,
      method: string,
      request: Req,
      options?: CallOptions,
    ): RpcStream<Item> => {
      const merged = { ...baseOptions, ...options }
      const current = getBundle()
      if (current) {
        return current.rpc
          .getDeviceRpc(deviceId)
          .serverStream<Req, Item>(service, method, request, merged)
      }

      let inner: RpcStream<Item> | null = null
      let cancelled = false
      let cancelReason: string | undefined
      const waitAbort = new AbortController()
      const upstreamSignal = merged.signal
      const onUpstreamAbort = () => {
        cancelled = true
        if (!waitAbort.signal.aborted) {
          waitAbort.abort(upstreamSignal?.reason)
        }
      }
      if (upstreamSignal) {
        if (upstreamSignal.aborted) onUpstreamAbort()
        else upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true })
      }

      const pending = requireBundle(waitAbort.signal).then((b) => {
        upstreamSignal?.removeEventListener("abort", onUpstreamAbort)
        if (cancelled || waitAbort.signal.aborted) {
          return null
        }
        inner = b.rpc
          .getDeviceRpc(deviceId)
          .serverStream<Req, Item>(service, method, request, merged)
        return inner
      })
      pending.catch(() => {
        upstreamSignal?.removeEventListener("abort", onUpstreamAbort)
      })

      const abortWait = (reason?: string) => {
        cancelled = true
        cancelReason = reason
        upstreamSignal?.removeEventListener("abort", onUpstreamAbort)
        if (!waitAbort.signal.aborted) {
          waitAbort.abort(reason)
        }
      }

      const wrapped: RpcStream<Item> = {
        get trailers() {
          return inner?.trailers ?? {}
        },
        async next() {
          if (inner) return inner.next()
          if (cancelled && !upstreamSignal?.aborted) {
            return { done: true, value: undefined }
          }
          const resolved = await pending
          if (!resolved) return { done: true, value: undefined }
          return resolved.next()
        },
        async return() {
          abortWait()
          if (inner) {
            return inner.return ? inner.return() : { done: true, value: undefined }
          }
          try {
            const resolved = await pending
            if (resolved) {
              return resolved.return ? resolved.return() : { done: true, value: undefined }
            }
          } catch {
            // Host bundle wait was aborted before the underlying stream opened.
          }
          return { done: true, value: undefined }
        },
        async cancel(reason?: string) {
          abortWait(reason)
          if (inner) {
            await inner.cancel(reason)
            return
          }
          try {
            const resolved = await pending
            if (resolved) await resolved.cancel(cancelReason)
          } catch {
            // Host bundle wait was aborted before the underlying stream opened.
          }
        },
        [Symbol.asyncIterator]() {
          return wrapped
        },
      }
      return wrapped
    },
    clientStream: async <Req, Item, Res>(
      service: string,
      method: string,
      request: Req,
      items: AsyncIterable<Item>,
      options?: CallOptions,
    ) => {
      const merged = { ...baseOptions, ...options }
      const bundle = await requireBundle(merged.signal)
      return bundle.rpc
        .getDeviceRpc(deviceId)
        .clientStream<Req, Item, Res>(service, method, request, items, merged)
    },
    duplex: <Req, InputItem, OutputItem>(
      service: string,
      method: string,
      request: Req,
      options?: MeshDuplexOptions,
    ): RpcDuplex<InputItem, OutputItem> => {
      const merged: MeshDuplexOptions = { ...baseOptions, ...options }
      const openDuplex = (bundle: HostCapabilitiesBundle): RpcDuplex<InputItem, OutputItem> => {
        const target = bundle.rpc.getDeviceRpc(deviceId)
        if (!target.duplex) {
          throw new MeshCallError(
            "method_not_found",
            `Duplex (${service}/${method}) is not supported by active host`,
          )
        }
        return target.duplex<Req, InputItem, OutputItem>(service, method, request, merged)
      }
      const current = getBundle()
      if (current) return openDuplex(current)
      return createDeferredRpcDuplex(requireBundle(merged?.signal).then(openDuplex))
    },
    withOptions(options: CallOptions) {
      return createDelegatingDeviceRpc(getBundle, requireBundle, deviceId, {
        ...baseOptions,
        ...options,
      }) as typeof rpc
    },
    close: async () => {
      const current = getBundle()
      if (current) await current.rpc.getDeviceRpc(deviceId).close?.()
    },
  }
  return rpc
}
