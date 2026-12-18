import {
  CallOptions,
  E2EIdentity,
  E2EKeyPair,
  ErrorCodes,
  JsonCodecs,
  JsonObject,
  JsonValue,
  Mesh,
  MeshCallError,
  MeshOptions,
  ServerStream,
  TunnelGrant,
} from "meshcall";
import { AuthSession } from "../auth/AuthSession";
import { OpenTunnelResponse } from "../generated/ControlClient";
import { PairingError } from "../security/SasPairing";
import { PinnedDeviceRecord, TrustStore } from "../security/TrustStore";
import { ControlPlaneClient } from "./ControlPlaneClient";

export const ALLOWED_DEVICE_SERVICES: Set<string> = new Set<string>([
  "aap.v1.Agents",
  "aap.v1.Sessions",
  "aa.v3.Agents",
  "aa.v3.Device",
  "aa.v3.Terminals",
  "aa.v3.Logs",
  "aa.v3.Previews",
]);

class PooledDeviceTunnel {
  public readonly deviceId: string;
  public readonly mesh: Mesh;
  public readonly encrypted: boolean;
  public readonly tunnelId: string;
  public readonly expiryMs: number;

  public constructor(deviceId: string, mesh: Mesh, encrypted: boolean, tunnelId: string, expiryMs: number) {
    this.deviceId = deviceId;
    this.mesh = mesh;
    this.encrypted = encrypted;
    this.tunnelId = tunnelId;
    this.expiryMs = expiryMs;
  }

  public isExpiringSoon(marginMs: number = 60000): boolean {
    if (this.expiryMs <= 0) {
      return false;
    }
    return this.expiryMs - Date.now() <= marginMs;
  }
}

/**
 * Pooled MeshCall device tunnels covering the 7 v3 business services with strict
 * Noise_IK enforcement for encrypted/pinned devices (zero plaintext downgrade).
 */
export class DeviceTunnelPool {
  private readonly control: ControlPlaneClient;
  private readonly auth: AuthSession;
  private readonly trust: TrustStore;
  private readonly pool: Map<string, PooledDeviceTunnel> = new Map<string, PooledDeviceTunnel>();
  private readonly opening: Map<string, Promise<PooledDeviceTunnel>> = new Map<string, Promise<PooledDeviceTunnel>>();
  private readonly modeHints: Map<string, string> = new Map<string, string>();
  private readonly pubHints: Map<string, string> = new Map<string, string>();

  public constructor(control: ControlPlaneClient, auth: AuthSession, trust: TrustStore) {
    this.control = control;
    this.auth = auth;
    this.trust = trust;
  }

  public updateDeviceHint(deviceId: string, modeHint?: string, e2ePublicKey?: string): void {
    if (modeHint !== undefined && modeHint.length > 0) {
      this.modeHints.set(deviceId, modeHint);
    }
    if (e2ePublicKey !== undefined && e2ePublicKey.length > 0) {
      this.pubHints.set(deviceId, e2ePublicKey);
    }
  }

  public async acquire(deviceId: string): Promise<Mesh> {
    const existing: PooledDeviceTunnel | undefined = this.pool.get(deviceId);
    if (existing !== undefined && !existing.isExpiringSoon()) {
      return existing.mesh;
    }
    if (existing !== undefined) {
      this.pool.delete(deviceId);
      existing.mesh.close();
    }
    const inFlight: Promise<PooledDeviceTunnel> | undefined = this.opening.get(deviceId);
    if (inFlight !== undefined) {
      const done: PooledDeviceTunnel = await inFlight;
      return done.mesh;
    }
    const task: Promise<PooledDeviceTunnel> = this.openOne(deviceId);
    this.opening.set(deviceId, task);
    try {
      const opened: PooledDeviceTunnel = await task;
      this.pool.set(deviceId, opened);
      return opened.mesh;
    } finally {
      if (this.opening.get(deviceId) === task) {
        this.opening.delete(deviceId);
      }
    }
  }

  private async openOne(deviceId: string): Promise<PooledDeviceTunnel> {
    const pinned: PinnedDeviceRecord | undefined = this.trust.get(deviceId);
    const modeHint: string = this.modeHints.get(deviceId) ?? "normal";
    const pubHint: string | undefined = this.pubHints.get(deviceId);
    const requiresE2ee: boolean = (pinned !== undefined && pinned.requireE2ee) || modeHint === "encrypted";

    if (requiresE2ee && pinned === undefined) {
      throw new PairingError("e2e_not_paired", "该设备已开启端到端加密，请先完成 8 位安全码配对。");
    }
    if (pinned !== undefined && pubHint !== undefined && pubHint.length > 0 && pubHint !== pinned.devicePub) {
      throw new PairingError("device_pub_mismatch", "设备加密公钥已变更，请重新配对验证安全码。");
    }
    if (pinned !== undefined && pinned.requireE2ee && modeHint !== "encrypted") {
      throw new PairingError("e2e_required_locally", "已钉扎的加密设备不允许降级为普通连接。");
    }

    const e2eKey: string | undefined = requiresE2ee && pinned !== undefined ? pinned.devicePub : undefined;
    const resp: OpenTunnelResponse = await this.control.openTunnel(deviceId, e2eKey);
    const isEncryptedTunnel: boolean = resp.credential.startsWith("mtun_e2e.");
    if (requiresE2ee && !isEncryptedTunnel) {
      throw new PairingError("e2e_required_locally", "拒绝为加密设备建立明文隧道。");
    }

    const routerWsUrl: string = ControlPlaneClient.toWebSocketUrl(resp.routerUrl);
    const grant: TunnelGrant = new TunnelGrant(routerWsUrl, resp.credential, deviceId, resp.tunnelId, e2eKey);
    const meta: Map<string, string> = new Map<string, string>();
    meta.set("aa-client-platform", "harmony");
    const userLabel: string | undefined = this.auth.user?.label;
    if (userLabel !== undefined && userLabel.length > 0) {
      meta.set("aa-client-user-name", userLabel.slice(0, 64));
    }
    const opts: MeshOptions = new MeshOptions();
    opts.callOptions = CallOptions.DEFAULT.withMetadata(meta);

    let identity: E2EIdentity | undefined = undefined;
    if (requiresE2ee) {
      const kp: E2EKeyPair = await this.auth.clientKeyPair();
      identity = new E2EIdentity(kp.privateKey, deviceId);
    }

    const mesh: Mesh = Mesh.fromTunnel(grant, identity, opts);
    const parsedExp: number = Date.parse(resp.expiresAt);
    const expiryMs: number = Number.isNaN(parsedExp) ? 0 : parsedExp;
    return new PooledDeviceTunnel(deviceId, mesh, isEncryptedTunnel, resp.tunnelId, expiryMs);
  }

  public async rawUnary(deviceId: string, service: string, method: string, payload: JsonValue): Promise<JsonValue> {
    if (!ALLOWED_DEVICE_SERVICES.has(service)) {
      throw new MeshCallError(ErrorCodes.PERMISSION_DENIED, "Service not allowed via bridge: " + service, false);
    }
    const mesh: Mesh = await this.acquire(deviceId);
    return mesh.unary<JsonValue, JsonValue>(service, method, payload, JsonCodecs.any, JsonCodecs.any);
  }

  public async rawServerStream(
    deviceId: string,
    service: string,
    method: string,
    payload: JsonValue,
  ): Promise<ServerStream<JsonValue>> {
    if (!ALLOWED_DEVICE_SERVICES.has(service)) {
      throw new MeshCallError(ErrorCodes.PERMISSION_DENIED, "Service not allowed via bridge: " + service, false);
    }
    const mesh: Mesh = await this.acquire(deviceId);
    return mesh.serverStream<JsonValue, JsonValue>(service, method, payload, JsonCodecs.any, JsonCodecs.any);
  }

  public invalidate(deviceId: string): void {
    const existing: PooledDeviceTunnel | undefined = this.pool.get(deviceId);
    if (existing !== undefined) {
      this.pool.delete(deviceId);
      existing.mesh.close();
    }
  }

  public closeAll(): void {
    this.pool.forEach((entry: PooledDeviceTunnel) => {
      entry.mesh.close();
    });
    this.pool.clear();
    this.opening.clear();
  }
}
