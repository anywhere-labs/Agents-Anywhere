// Safe tunnel-refresh retry classification and dispatch tracking for `DeviceTunnelManager`.
//
// Invariant (P1-7):
// - Read-only (`idempotent: true`) and server-deduplicated (`idempotencyKey`) unary RPCs may
//   refresh an expiring/refused tunnel and retry once after a transient `UnavailableError`.
// - Non-idempotent side-effecting writes (e.g. `aa.v3.Terminals/create`, `aa.v3.Device/fs_write`,
//   `aa.v3.Agents/install`) MUST NEVER be automatically re-executed once dispatched on a tunnel;
//   they may only retry when failure is guaranteed to have happened BEFORE dispatch (tunnel open
//   refusal or HTTP 401 WebSocket upgrade refusal).

import type { CallOptions, MeshCallRpc, RpcDuplex, RpcStream } from "meshcall/web"

import { isRouterRefusal } from "@/lib/errors/rpc-error"
import type { WithRefreshOptions } from "@/lib/mesh/tunnel/types"

type TrackingDuplexOptions = Parameters<NonNullable<MeshCallRpc["duplex"]>>[3]

export interface RpcDispatchTracker {
  dispatchedAny: boolean
  dispatchedNonIdempotent: boolean
}

export function createRpcDispatchTracker(): RpcDispatchTracker {
  return {
    dispatchedAny: false,
    dispatchedNonIdempotent: false,
  }
}

function mergeCallOptions(base?: CallOptions, extra?: CallOptions): CallOptions {
  if (!base && !extra) return {}
  if (!base) return { ...extra }
  if (!extra) return { ...base }
  const metadata =
    base.metadata || extra.metadata ? { ...(base.metadata ?? {}), ...(extra.metadata ?? {}) } : undefined
  return {
    ...base,
    ...extra,
    ...(metadata ? { metadata } : {}),
  }
}

function isIdempotentCallOptions(options?: CallOptions): boolean {
  if (!options) return false
  if (options.idempotent === true) return true
  if (typeof options.idempotencyKey === "string" && options.idempotencyKey.trim().length > 0) {
    return true
  }
  return false
}

/**
 * True ONLY when the MeshCall Router refused the WebSocket HTTP upgrade handshake (HTTP 401),
 * meaning no WebSocket connection existed and no RPC frame could have been dispatched.
 */
export function isPreDispatchRouterHandshakeRefusal(err: unknown): boolean {
  if (!isRouterRefusal(err)) return false
  const message = err instanceof Error ? err.message : String(err)
  return /\(HTTP 401\)/i.test(message)
}

/**
 * Decides whether a failed `withRefresh` callback may safely refresh the tunnel and re-execute.
 */
export function canRetryAfterTunnelError(
  tracker: RpcDispatchTracker,
  err: unknown,
  options?: WithRefreshOptions
): boolean {
  if (!tracker.dispatchedAny) return true
  if (isPreDispatchRouterHandshakeRefusal(err)) return true
  const mode = options?.retryAfterDispatch ?? "auto"
  if (mode === "never") return false
  if (mode === "always") return true
  return !tracker.dispatchedNonIdempotent
}

/**
 * Wraps a `MeshCallRpc` handle to record whether any RPC—and specifically any non-idempotent
 * RPC lacking both `idempotent: true` and a non-empty `idempotencyKey`—was dispatched during a
 * `withRefresh` callback. Gracefully handles partial mock `MeshCallRpc` implementations in tests.
 */
export function wrapDispatchTrackingRpc(
  mesh: MeshCallRpc,
  tracker: RpcDispatchTracker,
  baseOptions?: CallOptions
): MeshCallRpc {
  const wrapped: MeshCallRpc = {
    unary<Request, Response>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions
    ): Promise<Response> {
      const merged = mergeCallOptions(baseOptions, options)
      tracker.dispatchedAny = true
      if (!isIdempotentCallOptions(merged)) {
        tracker.dispatchedNonIdempotent = true
      }
      return mesh.unary<Request, Response>(service, method, request, options)
    },
    serverStream<Request, Item>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions
    ): RpcStream<Item> {
      const merged = mergeCallOptions(baseOptions, options)
      tracker.dispatchedAny = true
      if (!isIdempotentCallOptions(merged)) {
        tracker.dispatchedNonIdempotent = true
      }
      return mesh.serverStream<Request, Item>(service, method, request, options)
    },
    clientStream<Request, Item, Response>(
      service: string,
      method: string,
      request: Request,
      items: AsyncIterable<Item>,
      options?: CallOptions
    ): Promise<Response> {
      const merged = mergeCallOptions(baseOptions, options)
      tracker.dispatchedAny = true
      if (!isIdempotentCallOptions(merged)) {
        tracker.dispatchedNonIdempotent = true
      }
      return mesh.clientStream<Request, Item, Response>(service, method, request, items, options)
    },
    ...(typeof mesh.duplex === "function"
      ? {
          duplex<Request, InputItem, OutputItem>(
            service: string,
            method: string,
            request: Request,
            options?: TrackingDuplexOptions
          ): RpcDuplex<InputItem, OutputItem> {
            tracker.dispatchedAny = true
            tracker.dispatchedNonIdempotent = true
            return mesh.duplex!<Request, InputItem, OutputItem>(service, method, request, options)
          },
        }
      : {}),
    withOptions(options: CallOptions) {
      const nextBase = mergeCallOptions(baseOptions, options)
      const nextMesh = typeof mesh.withOptions === "function" ? mesh.withOptions(options) : mesh
      return wrapDispatchTrackingRpc(nextMesh, tracker, nextBase) as typeof wrapped
    },
    ...(typeof mesh.close === "function"
      ? {
          close: () => mesh.close!(),
        }
      : {}),
  }
  return wrapped
}
