// Single-hop LAN relay transport wrapper over `aa.v3.Device/lan_relay_*`.

import {
  UnavailableError,
  type CallOptions,
  type MeshCallRpc,
  type RpcDuplex,
  type RpcStream,
} from "meshcall/web"

function mergeCallOpts(base: CallOptions, extra?: CallOptions): CallOptions {
  if (!extra) return { ...base }
  const metadata =
    base.metadata || extra.metadata ? { ...(base.metadata ?? {}), ...(extra.metadata ?? {}) } : undefined
  return {
    ...base,
    ...extra,
    ...(metadata ? { metadata } : {}),
  }
}

type LocalDuplexOptions = Parameters<NonNullable<MeshCallRpc["duplex"]>>[3]

/**
 * Wraps the local Desktop `LocalMesh` (or owned cloud host) connection so any generated MeshCall
 * client targeting `peerDeviceId` transparently routes through `aa.v3.Device/lan_relay_*` on the
 * relay host Connector. Closing this wrapper is a no-op because the underlying `localMesh` belongs
 * to the relay host tunnel.
 */
export function createLocalLanRelayRpc(
  localMesh: MeshCallRpc,
  localDeviceId: string,
  peerDeviceId: string,
  baseOptions: CallOptions = {}
): MeshCallRpc {
  const forwardOpts = (opts?: CallOptions, stripSchemas: { response?: boolean; item?: boolean } = {}): CallOptions => {
    const merged = mergeCallOpts(baseOptions, opts)
    const out: CallOptions = { ...merged, instance: localDeviceId }
    // `lan_relay_unary` / `lan_relay_stream` wrap responses in `{ payload }`; forwarding the inner
    // method's `responseSchema` / `itemSchema` would make MeshCall reject the `{ payload }` envelope.
    if (stripSchemas.response) delete out.responseSchema
    if (stripSchemas.item) delete out.itemSchema
    return out
  }
  const rpc: MeshCallRpc = {
    async unary<Request, Response>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions
    ): Promise<Response> {
      const merged = forwardOpts(options, { response: true, item: true })
      const res = await localMesh.unary<Record<string, unknown>, { payload: Response }>(
        "aa.v3.Device",
        "lan_relay_unary",
        {
          peer_device_id: peerDeviceId,
          service,
          method,
          payload: (request ?? {}) as Record<string, unknown>,
          ...(merged.timeoutMs !== undefined ? { timeout_ms: merged.timeoutMs } : {}),
        },
        merged
      )
      return res.payload
    },
    serverStream<Request, Item>(
      service: string,
      method: string,
      request: Request,
      options?: CallOptions
    ): RpcStream<Item> {
      const merged = forwardOpts(options, { response: true, item: true })
      const inner = localMesh.serverStream<Record<string, unknown>, { payload: Item }>(
        "aa.v3.Device",
        "lan_relay_stream",
        {
          peer_device_id: peerDeviceId,
          service,
          method,
          payload: (request ?? {}) as Record<string, unknown>,
        },
        merged
      )
      const wrapped: RpcStream<Item> = {
        get trailers() {
          return inner.trailers
        },
        cancel: (reason?: string) => inner.cancel(reason),
        next: async () => {
          const step = await inner.next()
          if (step.done) return { done: true, value: undefined }
          return { done: false, value: step.value.payload }
        },
        [Symbol.asyncIterator]() {
          return this
        },
      }
      return wrapped
    },
    async clientStream(): Promise<never> {
      throw new UnavailableError("clientStream is not supported over LAN relay", { retryable: false })
    },
    duplex<Request, InputItem, OutputItem>(
      service: string,
      method: string,
      request: Request,
      options?: LocalDuplexOptions
    ): RpcDuplex<InputItem, OutputItem> {
      if (service !== "aa.v3.Terminals" || method !== "attach" || !localMesh.duplex) {
        throw new UnavailableError(`Duplex method ${service}/${method} is not supported over LAN relay`, {
          retryable: false,
        })
      }
      const merged = forwardOpts(options, { response: true }) as LocalDuplexOptions
      const reqObj = (request ?? {}) as Record<string, unknown>
      return localMesh.duplex<Record<string, unknown>, InputItem, OutputItem>(
        "aa.v3.Device",
        "lan_relay_terminal_attach",
        { peer_device_id: peerDeviceId, ...reqObj },
        merged
      )
    },
    withOptions(options: CallOptions) {
      return createLocalLanRelayRpc(
        localMesh,
        localDeviceId,
        peerDeviceId,
        mergeCallOpts(baseOptions, options)
      ) as typeof rpc
    },
    async close() {
      // Underlying `localMesh` is owned by the local machine tunnel.
    },
  }
  return rpc
}
