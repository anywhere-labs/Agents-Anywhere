// `MobileTunnelAdapter`: adapts `DeviceTunnelManager` + generated MeshCall clients (`DeviceClient`,
// `AgentsClient`, `TerminalsClient`, `LogsClient`, `PreviewsClient`) + `AapWebClient` to run over
// `aa.native/3` (`rpc.unary`, `rpc.stream.open`, `rpc.stream.cancel`, and `term.*` duplex).
//
// Zero WebSockets, zero IndexedDB/vault reads, zero real credentials, zero Ajv `new Function` eval.

import {
  CallCancelledError,
  MeshCallError,
  PermissionDeniedError,
  type CallOptions,
  type MeshCallRpc,
  type RpcDuplex,
  type RpcStream,
} from "meshcall/web"

import { DeviceTunnelManager, type TunnelDeviceTarget } from "@/lib/mesh/device-tunnel"
import type {
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"

import type { MobileBridge } from "./bridge"
import { isAllowedBridgeService } from "./protocol"

const TERMINAL_INBOUND_FRAMES = new Set([
  "snapshot",
  "output",
  "control",
  "rejected",
  "exit",
])

/**
 * Implements `MeshCallRpc` over `aa.native/3` for a specific `deviceId`.
 * All 7 whitelisted business services flow through the native host's single pooled tunnel.
 */
export function createBridgeMeshRpc(bridge: MobileBridge, defaultDeviceId: string): MeshCallRpc {
  const buildRpc = (baseOptions: CallOptions = {}): MeshCallRpc => {
    const rpc: MeshCallRpc = {
      unary<Request, Response>(
        service: string,
        method: string,
        request: Request,
        options?: CallOptions
      ): Promise<Response> {
        const merged = { ...baseOptions, ...options }
        const deviceId = merged.instance ?? defaultDeviceId
        const payload =
          request && typeof request === "object"
            ? (request as Record<string, unknown>)
            : {}
        return bridge.rpcUnary<Response>(deviceId, service, method, payload, {
          signal: merged.signal,
          timeoutMs: merged.timeoutMs,
        })
      },

      serverStream<Request, Item>(
        service: string,
        method: string,
        request: Request,
        options?: CallOptions
      ): RpcStream<Item> {
        const merged = { ...baseOptions, ...options }
        const deviceId = merged.instance ?? defaultDeviceId
        const payload =
          request && typeof request === "object"
            ? (request as Record<string, unknown>)
            : {}
        return bridge.rpcServerStream<Item>(deviceId, service, method, payload, {
          signal: merged.signal,
        })
      },

      clientStream(service: string, method: string) {
        return Promise.reject(
          new MeshCallError(
            "method_not_found",
            `Client streaming (${service}/${method}) is not supported over aa.native/3`
          )
        )
      },

      duplex(service: string, method: string) {
        const err = new MeshCallError(
          "method_not_found",
          `Generic duplex (${service}/${method}) is not supported over aa.native/3; terminals use term.*`
        )
        const trailers: Record<string, string> = {}
        const rejected: RpcDuplex<unknown, never> = {
          get trailers() {
            return trailers
          },
          send: () => Promise.reject(err),
          closeSend: () => Promise.resolve(),
          cancel: () => Promise.resolve(),
          next: () => Promise.reject(err),
          return: () => Promise.resolve({ done: true, value: undefined }),
          [Symbol.asyncIterator]() {
            return rejected
          },
        }
        return rejected
      },

      withOptions(options: CallOptions): MeshCallRpc {
        return buildRpc({
          ...baseOptions,
          ...options,
          metadata:
            baseOptions.metadata || options.metadata
              ? { ...baseOptions.metadata, ...options.metadata }
              : undefined,
        })
      },

      close(): Promise<void> {
        return Promise.resolve()
      },
    }
    return rpc
  }

  return buildRpc()
}

/**
 * Adapts `aa.native/3`'s `term.*` channel into an `RpcDuplex<TerminalInputFrame, TerminalOutputFrame>`
 * so both `TerminalsPanel` and `SidePanel`'s terminal tabs work seamlessly over the native bridge.
 */
export function createBridgeTerminalDuplex(
  bridge: MobileBridge,
  deviceId: string,
  request: TerminalAttachRequest,
  signal?: AbortSignal
): RpcDuplex<TerminalInputFrame, TerminalOutputFrame> {
  const queue: TerminalOutputFrame[] = []
  const waiters: Array<{
    resolve: (res: IteratorResult<TerminalOutputFrame>) => void
    reject: (err: unknown) => void
  }> = []
  let ended = false
  let detached = false
  let terminalError: Error | null = null
  const trailers: Record<string, string> = {}

  const sendDetachOnce = () => {
    if (detached) return
    detached = true
    bridge.post({
      type: "term.detach",
      terminal_id: request.id,
      device_id: deviceId,
    })
  }

  const finish = (err?: Error) => {
    if (ended) return
    ended = true
    unlisten()
    signal?.removeEventListener("abort", onAbort)
    if (err) terminalError = err
    while (waiters.length > 0) {
      const waiter = waiters.shift()!
      if (terminalError) waiter.reject(terminalError)
      else waiter.resolve({ done: true, value: undefined })
    }
  }

  const pushFrame = (frame: TerminalOutputFrame) => {
    if (ended) return
    if (waiters.length > 0) {
      const waiter = waiters.shift()!
      waiter.resolve({ done: false, value: frame })
    } else {
      queue.push(frame)
    }
  }

  const unlisten = bridge.onAny((msg) => {
    if (ended || !msg.type.startsWith("term.") || msg.type === "term.key") return
    const rec = msg as Record<string, unknown>
    const targetId =
      typeof rec.terminal_id === "string"
        ? rec.terminal_id
        : typeof rec.id === "string"
          ? rec.id
          : undefined
    if (targetId && targetId !== request.id) return

    const kind = msg.type.slice("term.".length)
    if (kind === "closed") {
      const errMsg = typeof rec.error_message === "string" && rec.error_message.trim() ? rec.error_message : undefined
      if (rec.fatal === true) {
        finish(new PermissionDeniedError(errMsg ?? "Terminal closed fatally by host"))
      } else if (rec.snapshot_next === true) {
        finish(new MeshCallError("resource_exhausted", errMsg ?? "Terminal stream fell behind"))
      } else if (errMsg) {
        finish(new MeshCallError(typeof rec.error_code === "string" ? rec.error_code : "unavailable", errMsg))
      } else {
        finish()
      }
      return
    }
    if (!TERMINAL_INBOUND_FRAMES.has(kind)) return

    const { v: _v, type: _type, terminal_id: _tid, id: _id, ...fields } = rec
    void _v
    void _type
    void _tid
    void _id
    if (kind === "control" && !("controller" in fields) && "controller_id" in fields) {
      const cid = typeof fields.controller_id === "string" ? fields.controller_id : null
      const clabel = typeof fields.controller_label === "string" ? fields.controller_label : cid
      const cconn = Boolean(fields.controller_connected)
      pushFrame({
        type: "control",
        controller: cid ? { client_id: cid, label: clabel ?? cid, connected: cconn, since: new Date().toISOString() } : null,
        generation: typeof fields.generation === "number" ? fields.generation : 0,
        you: Boolean(fields.you),
        cols: typeof fields.cols === "number" ? fields.cols : 80,
        rows: typeof fields.rows === "number" ? fields.rows : 24,
      })
      return
    }
    if (kind === "exit" && !("exit_signal" in fields) && "signal" in fields) {
      pushFrame({
        type: "exit",
        exit_code: typeof fields.exit_code === "number" ? fields.exit_code : null,
        exit_signal: typeof fields.signal === "string" ? fields.signal : null,
      })
      return
    }
    pushFrame({ ...fields, type: kind } as TerminalOutputFrame)
  })

  const onAbort = () => {
    sendDetachOnce()
    finish(new CallCancelledError("Terminal attach aborted"))
  }

  if (signal?.aborted) {
    finish(new CallCancelledError("Terminal attach aborted before start"))
  } else {
    signal?.addEventListener("abort", onAbort, { once: true })
    bridge.post({
      type: "term.attach",
      terminal_id: request.id,
      device_id: deviceId,
      ...(request.mode ? { mode: request.mode } : {}),
      ...(request.cols !== undefined ? { cols: request.cols } : {}),
      ...(request.rows !== undefined ? { rows: request.rows } : {}),
      ...(request.resume_seq !== undefined ? { resume_seq: request.resume_seq } : {}),
      ...(request.label ? { label: request.label } : {}),
    })
  }

  const duplex: RpcDuplex<TerminalInputFrame, TerminalOutputFrame> = {
    get trailers() {
      return trailers
    },
    async send(frame: TerminalInputFrame): Promise<void> {
      if (ended) return
      const { type, ...fields } = frame
      bridge.post({
        type: `term.${type}` as "term.input" | "term.resize" | "term.claim" | "term.release",
        terminal_id: request.id,
        device_id: deviceId,
        ...fields,
      })
    },
    async closeSend(): Promise<void> {
      sendDetachOnce()
    },
    async cancel(): Promise<void> {
      sendDetachOnce()
      finish()
    },
    async next(): Promise<IteratorResult<TerminalOutputFrame>> {
      if (queue.length > 0) {
        return { done: false, value: queue.shift()! }
      }
      if (ended) {
        if (terminalError) throw terminalError
        return { done: true, value: undefined }
      }
      return new Promise<IteratorResult<TerminalOutputFrame>>((resolve, reject) => {
        waiters.push({ resolve, reject })
      })
    },
    async return(): Promise<IteratorResult<TerminalOutputFrame>> {
      sendDetachOnce()
      finish()
      return { done: true, value: undefined }
    },
    [Symbol.asyncIterator]() {
      return duplex
    },
  }
  return duplex
}

/**
 * Full `DeviceTunnelManager` instance backed exclusively by `aa.native/3` (`rpc.unary`,
 * `rpc.stream.*`, and `term.*`). Compatible with every `web-v3` component accepting
 * `tunnelManager: DeviceTunnelManager`.
 */
export function createMobileTunnelAdapter(bridge: MobileBridge): DeviceTunnelManager {
  const rpcByDevice = new Map<string, MeshCallRpc>()
  const getRpc = (device: TunnelDeviceTarget): MeshCallRpc => {
    let rpc = rpcByDevice.get(device.id)
    if (!rpc) {
      rpc = createBridgeMeshRpc(bridge, device.id)
      rpcByDevice.set(device.id, rpc)
    }
    return rpc
  }
  return new DeviceTunnelManager("mobile-embed", null, undefined, {
    createRpc: getRpc,
    attachTerminal: (device, request, signal) =>
      Promise.resolve(createBridgeTerminalDuplex(bridge, device.id, request, signal)),
  })
}

export { isAllowedBridgeService }
