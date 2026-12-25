import { ErrorCodes, Mesh, MeshCallError, MeshOptions, Router, RouterCredentials, ServerStream } from "meshcall";
import { ClientRouterTokenResponse, RouterTokenEntry } from "../auth/AuthModels";
import { AuthSession } from "../auth/AuthSession";
import { ControlHttpClient, ControlHttpError } from "../auth/ControlHttpClient";
import {
  ControlClient,
  DeviceRecord,
  ListDevicesResponse,
  ListDevicesResponseDeviceRecord,
  ListSessionsOnceResponse,
  ListSessionsOnceResponseDeviceSessionResult,
  OpenTunnelResponse,
  PairingStartResponse,
  PairingStatusResponse,
  RevokeTunnelResponse,
  WatchDevicesEvent,
} from "../generated/ControlClient";

class ActiveControlConn {
  public readonly id: number;
  public readonly mesh: Mesh;
  public readonly expiryMs: number;

  public constructor(id: number, mesh: Mesh, expiryMs: number) {
    this.id = id;
    this.mesh = mesh;
    this.expiryMs = expiryMs;
  }

  public isFresh(marginMs: number = 60000): boolean {
    if (this.expiryMs <= 0) {
      return true;
    }
    return this.expiryMs - Date.now() > marginMs;
  }
}

/**
 * MeshCall client for `aa.v3.Control` backed by generated `ControlClient`.
 * Automatically acquires Router tokens, renews before expiry, and recovers on Router restart.
 */
export class ControlPlaneClient {
  private readonly auth: AuthSession;
  private active: ActiveControlConn | null = null;
  private opening: Promise<ActiveControlConn> | null = null;
  private connSeq: number = 0;
  private generation: number = 0;

  public constructor(auth: AuthSession) {
    this.auth = auth;
  }

  public static toWebSocketUrl(raw: string): string {
    const trimmed: string = raw.trim();
    if (trimmed.startsWith("https://")) {
      return "wss://" + trimmed.slice(8);
    }
    if (trimmed.startsWith("http://")) {
      return "ws://" + trimmed.slice(7);
    }
    return trimmed;
  }

  private async openConnection(): Promise<ActiveControlConn> {
    const http: ControlHttpClient = this.auth.httpClient();
    const clientId: string = await this.auth.clientId();
    let tokenResp: ClientRouterTokenResponse;
    try {
      const accessToken: string = await this.auth.validAccessToken();
      tokenResp = await http.issueRouterToken(accessToken, clientId);
    } catch (err) {
      if (err instanceof ControlHttpError && err.isAuthFailure) {
        const nextAccess: string = await this.auth.refreshAccessToken();
        tokenResp = await http.issueRouterToken(nextAccess, clientId);
      } else {
        throw err instanceof Error ? err : new Error(String(err));
      }
    }
    if (tokenResp.tokens.length === 0) {
      throw new ControlHttpError(503, "no_router_token", "服务器暂未返回可用连接节点，请稍后重试。");
    }
    const first: RouterTokenEntry = tokenResp.tokens[0];
    const urls: Array<string> = [];
    for (let i = 0; i < tokenResp.tokens.length; i++) {
      urls.push(ControlPlaneClient.toWebSocketUrl(tokenResp.tokens[i].routerUrl));
    }
    const opts: MeshOptions = new MeshOptions();
    opts.credentials = RouterCredentials.bearer(first.token);
    const mesh: Mesh = Mesh.create(new Router(urls), opts);
    const parsedExpiry: number = Date.parse(first.expiresAt);
    const expiryMs: number = Number.isNaN(parsedExpiry) ? 0 : parsedExpiry;
    this.connSeq += 1;
    return new ActiveControlConn(this.connSeq, mesh, expiryMs);
  }

  private async acquireConnection(): Promise<ActiveControlConn> {
    if (this.active !== null && this.active.isFresh()) {
      return this.active;
    }
    if (this.active !== null) {
      const old: ActiveControlConn = this.active;
      this.active = null;
      old.mesh.close();
    }
    if (this.opening !== null) {
      return this.opening;
    }
    const startGen: number = this.generation;
    const task: Promise<ActiveControlConn> = this.openConnection();
    this.opening = task;
    try {
      const opened: ActiveControlConn = await task;
      if (this.generation !== startGen) {
        opened.mesh.close();
        throw new MeshCallError(ErrorCodes.UNAVAILABLE, "ControlPlaneClient closed", true);
      }
      this.active = opened;
      return opened;
    } finally {
      if (this.opening === task) {
        this.opening = null;
      }
    }
  }

  private invalidate(connId: number): void {
    if (this.active !== null && this.active.id === connId) {
      const old: ActiveControlConn = this.active;
      this.active = null;
      old.mesh.close();
    }
  }

  private shouldRefresh(err: Error): boolean {
    if (!(err instanceof MeshCallError)) {
      return false;
    }
    return (
      err.code === ErrorCodes.UNAUTHENTICATED ||
      err.code === ErrorCodes.UNAVAILABLE ||
      err.code === ErrorCodes.DEADLINE_EXCEEDED
    );
  }

  private async withAutoRefresh<T>(op: (client: ControlClient) => Promise<T>): Promise<T> {
    const first: ActiveControlConn = await this.acquireConnection();
    try {
      return await op(new ControlClient(first.mesh));
    } catch (err) {
      const error: Error = err instanceof Error ? err : new Error(String(err));
      if (!this.shouldRefresh(error)) {
        throw error;
      }
      this.invalidate(first.id);
      const next: ActiveControlConn = await this.acquireConnection();
      return await op(new ControlClient(next.mesh));
    }
  }

  public async listDevices(): Promise<Array<ListDevicesResponseDeviceRecord>> {
    const resp: ListDevicesResponse = await this.withAutoRefresh<ListDevicesResponse>((c: ControlClient) =>
      c.listDevices(),
    );
    return resp.devices;
  }

  public async watchDevices(): Promise<ServerStream<WatchDevicesEvent>> {
    return this.withAutoRefresh<ServerStream<WatchDevicesEvent>>((c: ControlClient) => c.watchDevices());
  }

  public async listSessionsOnce(
    deviceIds?: Array<string>,
    limitPerDevice?: number,
  ): Promise<Array<ListSessionsOnceResponseDeviceSessionResult>> {
    const resp: ListSessionsOnceResponse = await this.withAutoRefresh<ListSessionsOnceResponse>((c: ControlClient) =>
      c.listSessionsOnce(deviceIds, limitPerDevice),
    );
    return resp.results;
  }

  public async renameDevice(deviceId: string, name: string): Promise<DeviceRecord> {
    return this.withAutoRefresh<DeviceRecord>((c: ControlClient) => c.renameDevice(deviceId, name));
  }

  public async setDeviceColor(deviceId: string, color: string | null): Promise<DeviceRecord> {
    return this.withAutoRefresh<DeviceRecord>((c: ControlClient) => c.setDeviceColor(deviceId, color));
  }

  public async deleteDevice(deviceId: string): Promise<void> {
    await this.withAutoRefresh<void>(async (c: ControlClient): Promise<void> => {
      await c.deleteDevice(deviceId);
    });
  }

  public async openTunnel(deviceId: string, e2eKey?: string): Promise<OpenTunnelResponse> {
    const clientId: string = await this.auth.clientId();
    return this.withAutoRefresh<OpenTunnelResponse>((c: ControlClient) => c.openTunnel(deviceId, clientId, e2eKey));
  }

  public async revokeTunnel(deviceId: string, tunnelId: string): Promise<RevokeTunnelResponse> {
    return this.withAutoRefresh<RevokeTunnelResponse>((c: ControlClient) => c.revokeTunnel(deviceId, tunnelId));
  }

  public async pairingStart(
    deviceId: string,
    pairingId: string,
    clientPub: string,
    clientLabel: string,
    commit: string,
  ): Promise<PairingStartResponse> {
    return this.withAutoRefresh<PairingStartResponse>((c: ControlClient) =>
      c.pairingStart(deviceId, pairingId, clientPub, clientLabel, commit, "harmony"),
    );
  }

  public async pairingReveal(deviceId: string, pairingId: string, nonceC: string): Promise<PairingStatusResponse> {
    return this.withAutoRefresh<PairingStatusResponse>((c: ControlClient) =>
      c.pairingReveal(deviceId, pairingId, nonceC),
    );
  }

  public async pairingStatus(deviceId: string, pairingId: string): Promise<PairingStatusResponse> {
    return this.withAutoRefresh<PairingStatusResponse>((c: ControlClient) => c.pairingStatus(deviceId, pairingId));
  }

  public async checkConnection(timeoutMs: number = 3000): Promise<boolean> {
    if (this.active === null) {
      return false;
    }
    if (!this.active.isFresh()) {
      this.invalidate(this.active.id);
      return false;
    }
    const alive: boolean = await this.active.mesh.checkConnection(timeoutMs);
    if (!alive) {
      this.invalidate(this.active.id);
    }
    return alive;
  }

  public close(): void {
    this.generation += 1;
    const old: ActiveControlConn | null = this.active;
    this.active = null;
    this.opening = null;
    if (old !== null) {
      old.mesh.close();
    }
  }
}
