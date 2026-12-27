// Browser MeshCall client for `aa.v3.Control/*` via `meshcall/web`.
// Automatically obtains and renews Router `mt_` tokens from `server-v3` (`POST /auth/router-token`)
// whenever a Router restarts (401 / UnauthenticatedError) or tokens near expiry.

import { Mesh, PermissionDeniedError, Router, UnauthenticatedError, UnavailableError } from "meshcall/web"

import { issueClientRouterToken } from "@/lib/api/control-http"
import { ensureDesktopAllowedWs } from "@/lib/platform/desktop"
import type {
  DeviceRecord,
  DeviceSessionResult,
  OpenTunnelResponse,
  RouterTokenEntry,
  WatchDevicesEvent,
} from "@/lib/types/v3"

const CONTROL_SERVICE = "aa.v3.Control"
const TOKEN_FRESH_MARGIN_MS = 60_000

export interface ControlPlaneCredentials {
  serverUrl: string
  getAccessToken: () => Promise<string>
  clientId: string
}

export interface ControlPlaneClientOptions {
  /** Override token issuance (tests). */
  issueToken?: (
    serverUrl: string,
    bearer: string,
    clientId: string
  ) => Promise<{ tokens: RouterTokenEntry[] }>
  /** Override Mesh construction (tests). */
  createMesh?: (routerUrl: string, tokenSource: () => Promise<string>) => Mesh
  /** Override wall clock (tests). */
  now?: () => number
}

function toWebRouterUrl(rawUrl: string): string {
  // MeshCall web supports both ws(s):// and http(s)://; prefer ws(s):// when provided.
  return rawUrl.trim()
}

export class ControlPlaneClient {
  private readonly creds: ControlPlaneCredentials
  private readonly options: ControlPlaneClientOptions
  private mesh: Mesh | null = null
  private activeToken: RouterTokenEntry | null = null
  private unavailableRefreshedTokens = new Set<string>()
  private permissionRefreshedTokens = new Set<string>()
  private connectInFlight: { promise: Promise<Mesh>; forced: boolean } | null = null
  private tokenRefreshInFlight: Promise<RouterTokenEntry> | null = null
  private generation = 0

  constructor(creds: ControlPlaneCredentials, options: ControlPlaneClientOptions = {}) {
    this.creds = creds
    this.options = options
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }

  private isTokenFresh(entry: RouterTokenEntry): boolean {
    const exp = Date.parse(entry.expires_at)
    if (!Number.isFinite(exp)) return true
    return exp - this.now() > TOKEN_FRESH_MARGIN_MS
  }

  private shouldRefreshOnError(err: unknown): boolean {
    if (err instanceof UnauthenticatedError) return true
    // Rolling server upgrades (e.g. newly added `aa.chat.v1.Chat` scopes) cause the Router to reject
    // an older cached token with `PermissionDeniedError`. Force-refresh at most once per cached token
    // (skipping application-level errors explicitly tagged `source: "server"`).
    if (err instanceof PermissionDeniedError) {
      const source =
        err.details && typeof err.details === "object" && !Array.isArray(err.details)
          ? (err.details as Record<string, unknown>).source
          : undefined
      if (source === "server") {
        return false
      }
      const tokenKey = this.activeToken?.token
      if (tokenKey && !this.permissionRefreshedTokens.has(tokenKey)) {
        if (this.permissionRefreshedTokens.size >= 32) {
          this.permissionRefreshedTokens.clear()
        }
        this.permissionRefreshedTokens.add(tokenKey)
        return true
      }
      return false
    }
    // Reverse proxies turn HTTP 401 on WS upgrade into close 1006 -> UnavailableError.
    // Allow refresh when the cached token is nearing expiry OR once per token (e.g. Router restarted
    // and lost its in-memory tokens while the cached token still has >60s left).
    if (err instanceof UnavailableError) {
      if (!this.activeToken || !this.isTokenFresh(this.activeToken)) {
        return true
      }
      if (!this.unavailableRefreshedTokens.has(this.activeToken.token)) {
        if (this.unavailableRefreshedTokens.size >= 32) {
          this.unavailableRefreshedTokens.clear()
        }
        this.unavailableRefreshedTokens.add(this.activeToken.token)
        return true
      }
    }
    return false
  }

  private async fetchFreshToken(): Promise<RouterTokenEntry> {
    if (this.tokenRefreshInFlight) return this.tokenRefreshInFlight
    const task = (async () => {
      const bearer = await this.creds.getAccessToken()
      const issue = this.options.issueToken ?? issueClientRouterToken
      const issued = await issue(this.creds.serverUrl, bearer, this.creds.clientId)
      const entry = issued.tokens[0]
      if (!entry) {
        throw new Error("Control plane returned no configured MeshCall routers")
      }
      this.activeToken = entry
      return entry
    })()
    this.tokenRefreshInFlight = task
    try {
      return await task
    } finally {
      if (this.tokenRefreshInFlight === task) this.tokenRefreshInFlight = null
    }
  }

  private async ensureMesh(forceRefresh = false, failedMesh?: Mesh): Promise<Mesh> {
    // Live MeshCall WebSockets remain valid past token expiry (expiry bounds new connections
    // only), and the dynamic `token` source fetches a fresh token automatically on reconnect.
    // Never tear down an open Mesh merely because the cached token nears expiry.
    if (!forceRefresh) {
      if (this.mesh) return this.mesh
      if (this.connectInFlight) return this.connectInFlight.promise
    } else {
      if (failedMesh && this.mesh && this.mesh !== failedMesh) {
        return this.mesh
      }
      if (this.connectInFlight?.forced) {
        return this.connectInFlight.promise
      }
    }

    const gen = ++this.generation
    const prevMesh = this.mesh
    this.mesh = null
    this.activeToken = null

    const promise = (async () => {
      if (prevMesh) {
        await prevMesh.close().catch(() => undefined)
      }
      const entry = await this.fetchFreshToken()
      const routerUrl = toWebRouterUrl(entry.router_url)
      await ensureDesktopAllowedWs(routerUrl)
      const router = new Router(routerUrl)
      let initialTokenPending = true
      const tokenSource = async (): Promise<string> => {
        if (router.isHttp) {
          if (this.activeToken && this.isTokenFresh(this.activeToken)) {
            return this.activeToken.token
          }
          return (await this.fetchFreshToken()).token
        }
        if (initialTokenPending) {
          initialTokenPending = false
          if (this.activeToken && this.isTokenFresh(this.activeToken)) {
            return this.activeToken.token
          }
        }
        return (await this.fetchFreshToken()).token
      }
      const mesh = this.options.createMesh
        ? this.options.createMesh(routerUrl, tokenSource)
        : new Mesh(router, { token: tokenSource })
      try {
        await mesh.connect()
      } catch (err) {
        await mesh.close().catch(() => undefined)
        throw err
      }
      if (gen !== this.generation) {
        await mesh.close().catch(() => undefined)
        if (this.mesh) return this.mesh
        throw new UnavailableError("Control plane connection was superseded", { retryable: true })
      }
      this.mesh = mesh
      return mesh
    })()

    const slot = { promise, forced: forceRefresh }
    this.connectInFlight = slot
    try {
      return await promise
    } finally {
      if (this.connectInFlight === slot) {
        this.connectInFlight = null
      }
    }
  }

  private async callUnary<Req, Res>(method: string, req: Req): Promise<Res> {
    return this.callServiceUnary<Req, Res>(CONTROL_SERVICE, method, req)
  }

  /**
   * Call a unary RPC on any service mounted on the shared control-plane Mesh
   * (e.g. `aa.v3.Control` or `aa.chat.v1.Chat`) with 1-shot token refresh on auth/scope errors.
   */
  async callServiceUnary<Req, Res>(service: string, method: string, req: Req): Promise<Res> {
    const mesh = await this.ensureMesh(false)
    try {
      return await mesh.unary<Req, Res>(service, method, req)
    } catch (err) {
      if (this.shouldRefreshOnError(err)) {
        const fresh = await this.ensureMesh(true, mesh)
        return await fresh.unary<Req, Res>(service, method, req)
      }
      throw err
    }
  }

  /**
   * Run a control-plane stream; if the Router refuses the token before the first item (it restarted, so every
   * token it issued is gone), fetch a fresh token once and start over.
   */
  private async *streamWithRefresh<T>(open: (mesh: Mesh) => AsyncIterable<T>): AsyncGenerator<T, void, void> {
    const mesh = await this.ensureMesh(false)
    let yielded = false
    try {
      for await (const item of open(mesh)) {
        yielded = true
        yield item
      }
      return
    } catch (err) {
      if (yielded || !this.shouldRefreshOnError(err)) throw err
    }
    yield* open(await this.ensureMesh(true, mesh))
  }

  /**
   * Open a server stream on any service mounted on the shared control-plane Mesh
   * (e.g. `aa.chat.v1.Chat/watch_rooms`, `aa.chat.v1.Chat/watch_room`) with 1-shot token refresh.
   */
  async *streamService<Req, Res>(
    service: string,
    method: string,
    req: Req,
    signal?: AbortSignal
  ): AsyncGenerator<Res, void, void> {
    const stream = this.streamWithRefresh((mesh) =>
      mesh.serverStream<Req, Res>(service, method, req, signal ? { signal } : undefined)
    )
    for await (const item of stream) {
      if (signal?.aborted) break
      yield item
    }
  }

  async close(): Promise<void> {
    this.generation += 1
    const m = this.mesh
    this.mesh = null
    this.activeToken = null
    this.unavailableRefreshedTokens.clear()
    this.permissionRefreshedTokens.clear()
    this.connectInFlight = null
    if (m) {
      await m.close().catch(() => undefined)
    }
  }

  async listDevices(): Promise<DeviceRecord[]> {
    const res = await this.callUnary<Record<string, never>, { devices: DeviceRecord[] }>(
      "list_devices",
      {}
    )
    return res.devices ?? []
  }

  async getDevice(deviceId: string): Promise<DeviceRecord> {
    return this.callUnary<{ device_id: string }, DeviceRecord>("get_device", {
      device_id: deviceId,
    })
  }

  async renameDevice(deviceId: string, name: string): Promise<DeviceRecord> {
    return this.callUnary<{ device_id: string; name: string }, DeviceRecord>("rename_device", {
      device_id: deviceId,
      name,
    })
  }

  async setDeviceColor(deviceId: string, color: string | null): Promise<DeviceRecord> {
    return this.callUnary<{ device_id: string; color: string | null }, DeviceRecord>("set_device_color", {
      device_id: deviceId,
      color,
    })
  }

  async deleteDevice(deviceId: string): Promise<boolean> {
    const res = await this.callUnary<{ device_id: string }, { ok: boolean }>("delete_device", {
      device_id: deviceId,
    })
    return Boolean(res.ok)
  }

  async pingDevice(deviceId: string): Promise<{ ok: boolean; server_time: string }> {
    return this.callUnary("ping_device", { device_id: deviceId })
  }

  async checkDeviceUpdate(deviceId: string, channel?: string): Promise<boolean> {
    const res = await this.callUnary<{ device_id: string; channel?: string }, { ok: boolean }>(
      "check_device_update",
      channel ? { device_id: deviceId, channel } : { device_id: deviceId }
    )
    return Boolean(res.ok)
  }

  async openTunnel(params: {
    deviceId: string
    e2eKey?: string
  }): Promise<OpenTunnelResponse> {
    return this.callUnary("open_tunnel", {
      device_id: params.deviceId,
      client_id: this.creds.clientId,
      ...(params.e2eKey ? { e2e_key: params.e2eKey } : {}),
    })
  }

  async revokeTunnel(deviceId: string, tunnelId: string): Promise<{ ok: boolean }> {
    return this.callUnary("revoke_tunnel", {
      device_id: deviceId,
      tunnel_id: tunnelId,
    })
  }

  // ── SAS Cross-Device Pairing Relay (untrusted relay -> aa.v3.DeviceAdmin) ──

  async pairingStart(params: {
    deviceId: string
    pairingId: string
    cPub: string
    clientLabel: string
    commit: string
    platform?: string
  }): Promise<{
    device_id: string
    status: "awaiting_allow" | "pending_reveal" | "awaiting_approval" | "approved" | "rejected" | "expired" | "invalidated"
    expires_at: string
  }> {
    return this.callUnary("pairing_start", {
      device_id: params.deviceId,
      pairing_id: params.pairingId,
      c_pub: params.cPub,
      client_label: params.clientLabel,
      commit: params.commit,
      ...(params.platform ? { platform: params.platform } : {}),
    })
  }

  async pairingReveal(params: {
    deviceId: string
    pairingId: string
    nonceC: string
  }): Promise<{
    pairing_id: string
    device_id: string
    status: "awaiting_allow" | "pending_reveal" | "awaiting_approval" | "approved" | "rejected" | "expired" | "invalidated"
    expires_at: string
    d_pub: string | null
    nonce_d: string | null
  }> {
    return this.callUnary("pairing_reveal", {
      device_id: params.deviceId,
      pairing_id: params.pairingId,
      nonce_c: params.nonceC,
    })
  }

  async pairingStatus(params: {
    deviceId: string
    pairingId: string
  }): Promise<{
    pairing_id: string
    device_id: string
    status: "awaiting_allow" | "pending_reveal" | "awaiting_approval" | "approved" | "rejected" | "expired" | "invalidated"
    expires_at: string
    d_pub: string | null
    nonce_d: string | null
  }> {
    return this.callUnary("pairing_status", {
      device_id: params.deviceId,
      pairing_id: params.pairingId,
    })
  }

  async listSessionsOnce(params?: {
    deviceIds?: string[]
    limitPerDevice?: number
  }): Promise<DeviceSessionResult[]> {
    const res = await this.callUnary<
      { device_ids?: string[]; limit_per_device?: number },
      { results: DeviceSessionResult[] }
    >("list_sessions_once", {
      ...(params?.deviceIds ? { device_ids: params.deviceIds } : {}),
      ...(params?.limitPerDevice ? { limit_per_device: params.limitPerDevice } : {}),
    })
    return res.results ?? []
  }

  async *watchDevices(signal?: AbortSignal): AsyncGenerator<WatchDevicesEvent, void, void> {
    const stream = this.streamWithRefresh((mesh) =>
      mesh.serverStream<Record<string, never>, WatchDevicesEvent>(
        CONTROL_SERVICE,
        "watch_devices",
        {},
        signal ? { signal } : undefined
      )
    )
    for await (const ev of stream) {
      if (signal?.aborted) break
      yield ev
    }
  }

  async *listSessionsStream(
    params?: { deviceIds?: string[]; limitPerDevice?: number },
    signal?: AbortSignal
  ): AsyncGenerator<DeviceSessionResult, void, void> {
    const stream = this.streamWithRefresh((mesh) =>
      mesh.serverStream<{ device_ids?: string[]; limit_per_device?: number }, DeviceSessionResult>(
        CONTROL_SERVICE,
        "list_sessions",
        {
          ...(params?.deviceIds ? { device_ids: params.deviceIds } : {}),
          ...(params?.limitPerDevice ? { limit_per_device: params.limitPerDevice } : {}),
        },
        signal ? { signal } : undefined
      )
    )
    for await (const item of stream) {
      if (signal?.aborted) break
      yield item
    }
  }
}
