/**
 * Transparent `@anywhere-labs/aap` `AapHandler` proxy across Connector Core <-> Plugin Host
 * over `LocalRouterHost` (`aa.plugin.v1.Runtime`).
 *
 * Preserves all 27 AAP methods (22 unary + 5 server streams), `AapError` codes/details,
 * credit-based backpressure, and `AbortSignal` cancellation end-to-end.
 */

import {
  AapError,
  type AapHandler,
  type AgentsWatchEvent,
  type CallOptions,
  type RpcErrorCode,
  type SessionsWatchEvent,
  type SlotsWatchEvent,
  type SlotWatchEvent,
  type WatchEvent,
} from "@anywhere-labs/aap";
import { MeshCallError } from "meshcall";

export const AAP_UNARY_METHODS = [
  "getAgents",
  "authenticate",
  "inspectContext",
  "getSessions",
  "getSession",
  "createSession",
  "renameSession",
  "deleteSession",
  "forkSession",
  "rewindSession",
  "runSessionAction",
  "getSnapshot",
  "getTimeline",
  "send",
  "cancelQueued",
  "promoteQueued",
  "interrupt",
  "setSelections",
  "runCommand",
  "interact",
  "getCommands",
  "getSlots",
  "getSlot",
] as const;

export type AapUnaryMethod = (typeof AAP_UNARY_METHODS)[number];

export const AAP_STREAM_METHODS = [
  "watchAgents",
  "watchSessions",
  "watchSession",
  "watchSlots",
  "watchSlot",
] as const;

export type AapStreamMethod = (typeof AAP_STREAM_METHODS)[number];

const AAP_ERROR_NAMESPACE = "aap.v1.";

/** Convert an `AapError` (or duck-typed AapError from a plugin package) into a wire-safe `MeshCallError`. */
export function serializeAapError(err: unknown): never {
  if (err instanceof AapError) {
    throw new MeshCallError(`${AAP_ERROR_NAMESPACE}${err.code}`, err.message, {
      retryable: err.retryable,
      details: {
        aap_code: err.code,
        ...(err.details ? { aap_details: err.details } : {}),
      },
    });
  }
  if (
    err instanceof Error &&
    err.name === "AapError" &&
    typeof (err as Error & { code?: unknown }).code === "string"
  ) {
    const typed = err as Error & { code: string; retryable?: unknown; details?: Record<string, unknown> };
    const code = typed.code;
    const retryable = Boolean(typed.retryable);
    const details = typed.details;
    throw new MeshCallError(`${AAP_ERROR_NAMESPACE}${code}`, err.message, {
      retryable,
      details: {
        aap_code: code,
        ...(details ? { aap_details: details } : {}),
      },
    });
  }
  throw err;
}

/** Rehydrate ONLY explicitly encoded `aap.v1.*` `MeshCallError`s back into `AapError`, rethrowing other errors as-is. */
export function rehydrateEncodedAapError(err: unknown): never {
  if (err instanceof MeshCallError) {
    const details = err.details as { aap_code?: string; aap_details?: Record<string, unknown> } | undefined;
    if (details?.aap_code) {
      throw new AapError(details.aap_code as RpcErrorCode, err.message, {
        retryable: err.retryable,
        ...(details.aap_details ? { details: details.aap_details } : {}),
      });
    }
    if (err.code.startsWith(AAP_ERROR_NAMESPACE)) {
      const code = err.code.slice(AAP_ERROR_NAMESPACE.length) as RpcErrorCode;
      throw new AapError(code, err.message, { retryable: err.retryable });
    }
  }
  throw err;
}

/** Rehydrate a `MeshCallError` from `aap_call` / `aap_stream` back into an `AapError`. */
export function deserializeAapError(err: unknown): never {
  if (err instanceof MeshCallError) {
    const details = err.details as { aap_code?: string; aap_details?: Record<string, unknown> } | undefined;
    if (details?.aap_code) {
      throw new AapError(details.aap_code as RpcErrorCode, err.message, {
        retryable: err.retryable,
        ...(details.aap_details ? { details: details.aap_details } : {}),
      });
    }
    if (err.code.startsWith(AAP_ERROR_NAMESPACE)) {
      const code = err.code.slice(AAP_ERROR_NAMESPACE.length) as RpcErrorCode;
      throw new AapError(code, err.message, { retryable: err.retryable });
    }
    // Map transport-level MeshCall errors (e.g. Worker restart / router drop / cancel / timeout)
    // into `AapError` so `MultiAgentAapHub`'s `instanceof AapError` recovery paths always engage.
    const transportCode = err.code.toLowerCase();
    const mapped = mapTransportMeshCallCode(transportCode, err.retryable);
    throw new AapError(mapped.code, err.message, {
      retryable: mapped.retryable,
      details: {
        meshcall_code: err.code,
        ...(err.details && typeof err.details === "object"
          ? { meshcall_details: err.details as Record<string, unknown> }
          : {}),
      },
      cause: err,
    });
  }
  throw err;
}

function mapTransportMeshCallCode(
  code: string,
  defaultRetryable: boolean,
): { code: RpcErrorCode; retryable: boolean } {
  switch (code) {
    case "cancelled":
    case "canceled":
      return { code: "cancelled", retryable: false };
    case "invalid_argument":
      return { code: "invalid_argument", retryable: false };
    case "not_found":
    case "unimplemented":
      return { code: "not_found", retryable: defaultRetryable };
    case "unauthenticated":
    case "permission_denied":
      return { code: "unauthenticated", retryable: false };
    case "resource_exhausted":
    case "busy":
      return { code: "busy", retryable: true };
    case "unavailable":
    case "deadline_exceeded":
    case "timeout":
    case "connection_closed":
    case "disconnected":
    case "no_route":
    case "instance_not_found":
      return { code: "internal", retryable: true };
    default:
      return { code: "internal", retryable: defaultRetryable };
  }
}

/** Dispatch a unary AAP call onto a live `AapHandler` inside Plugin Host. */
export async function dispatchAapUnary(
  handler: AapHandler,
  method: AapUnaryMethod,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const ctx: CallOptions = signal ? { signal } : {};
  try {
    const fn = handler[method] as (p: Record<string, unknown>, c: CallOptions) => Promise<unknown>;
    return await fn.call(handler, params, ctx);
  } catch (err) {
    serializeAapError(err);
  }
}

/** Dispatch a streaming AAP call onto a live `AapHandler` inside Plugin Host. */
export async function* dispatchAapStream(
  handler: AapHandler,
  method: AapStreamMethod,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): AsyncIterable<unknown> {
  const ctx: CallOptions = signal ? { signal } : {};
  try {
    const fn = handler[method] as (
      p: Record<string, unknown>,
      c: CallOptions,
    ) => AsyncIterable<unknown>;
    for await (const event of fn.call(handler, params, ctx)) {
      if (signal?.aborted) return;
      yield event;
    }
  } catch (err) {
    if (signal?.aborted) return;
    serializeAapError(err);
  }
}

export interface RemoteAapTransport {
  callUnary(
    agentId: string,
    method: AapUnaryMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number | null,
  ): Promise<unknown>;
  callStream(
    agentId: string,
    method: AapStreamMethod,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): AsyncIterable<unknown>;
}

export interface RemoteAapHandlerOptions {
  /** Default unary RPC timeout in ms (`null` or `0` disables client-side cutoff). */
  readonly defaultTimeoutMs?: number | null;
  /** Per-method timeout overrides (`null` or `0` disables client-side cutoff). */
  readonly methodTimeoutsMs?: Readonly<Partial<Record<AapUnaryMethod, number | null>>>;
}

const LONG_RUNNING_AAP_UNARY_METHODS = new Set<AapUnaryMethod>([
  "authenticate",
  "runCommand",
  "send",
]);

/** Create a Connector-Core-side `AapHandler` proxying transparently to Plugin Host over LocalRouterHost. */
export function createRemoteAapHandler(
  transport: RemoteAapTransport,
  agentId: string,
  options: RemoteAapHandlerOptions = {},
): AapHandler {
  const resolveTimeout = (method: AapUnaryMethod): number | null | undefined => {
    if (options.methodTimeoutsMs && Object.prototype.hasOwnProperty.call(options.methodTimeoutsMs, method)) {
      return options.methodTimeoutsMs[method];
    }
    if (LONG_RUNNING_AAP_UNARY_METHODS.has(method)) {
      return null;
    }
    return options.defaultTimeoutMs;
  };

  const unary = <T>(method: AapUnaryMethod) => {
    return async (params: unknown, ctx: CallOptions): Promise<T> => {
      try {
        return (await transport.callUnary(
          agentId,
          method,
          (params ?? {}) as Record<string, unknown>,
          ctx?.signal,
          resolveTimeout(method),
        )) as T;
      } catch (err) {
        deserializeAapError(err);
      }
    };
  };

  const stream = <T>(method: AapStreamMethod) => {
    return async function* (params: unknown, ctx: CallOptions): AsyncIterable<T> {
      try {
        for await (const ev of transport.callStream(
          agentId,
          method,
          (params ?? {}) as Record<string, unknown>,
          ctx?.signal,
        )) {
          if (ctx?.signal?.aborted) return;
          yield ev as T;
        }
      } catch (err) {
        if (ctx?.signal?.aborted) return;
        deserializeAapError(err);
      }
    };
  };

  return {
    getAgents: unary("getAgents"),
    watchAgents: stream<AgentsWatchEvent>("watchAgents"),
    authenticate: unary("authenticate"),
    inspectContext: unary("inspectContext"),
    getSessions: unary("getSessions"),
    watchSessions: stream<SessionsWatchEvent>("watchSessions"),
    getSession: unary("getSession"),
    createSession: unary("createSession"),
    renameSession: unary("renameSession"),
    deleteSession: unary("deleteSession"),
    forkSession: unary("forkSession"),
    rewindSession: unary("rewindSession"),
    runSessionAction: unary("runSessionAction"),
    getSnapshot: unary("getSnapshot"),
    getTimeline: unary("getTimeline"),
    watchSession: stream<WatchEvent>("watchSession"),
    send: unary("send"),
    cancelQueued: unary("cancelQueued"),
    promoteQueued: unary("promoteQueued"),
    interrupt: unary("interrupt"),
    setSelections: unary("setSelections"),
    runCommand: unary("runCommand"),
    interact: unary("interact"),
    getCommands: unary("getCommands"),
    getSlots: unary("getSlots"),
    watchSlots: stream<SlotsWatchEvent>("watchSlots"),
    getSlot: unary("getSlot"),
    watchSlot: stream<SlotWatchEvent>("watchSlot"),
  };
}
