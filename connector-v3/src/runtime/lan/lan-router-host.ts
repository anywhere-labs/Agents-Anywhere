/**
 * Isolated internal `meshcall-router` backing `LanMesh` (Spec §2.1).
 *
 * - Always bound strictly to `127.0.0.1:0` (only reachable externally through `LanGateway` `/mesh`).
 * - Completely separate auth file (`lan-router-auth.json`, `0600`) from `LocalRouterHost`.
 * - ONLY allows the 6 LAN business services (`aap.v1.Agents`, `aap.v1.Sessions`, `aa.v3.Agents`,
 *   `aa.v3.Terminals`, `aa.v3.Device`, `aa.v3.Logs`): NEVER `aa.v3.LocalAdmin`, NEVER `aa.v3.DeviceAdmin`,
 *   NEVER `aa.v3.Previews` (cloud FRP).
 * - Only issues sealed `Noise_IK` tunnels (`e2eKey` mandatory, `mtun_e2e_...`).
 */

import { randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import * as path from "node:path";

import {
  findRouterBinary,
  LocalRouter,
  Mesh,
  Router,
  RouterCredentials,
  type OpenedTunnel,
} from "meshcall";

import { ensureSecureDirSync, writeAtomicFileSync } from "../../common/paths.js";
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE } from "../../contracts/timeline-types.js";
import { hashRouterPassword } from "../../host/local-router-host.js";
import { LAN_TUNNEL_TTL_SECONDS } from "./types.js";

export const LAN_ROUTER_AUTH_FILE = "lan-router-auth.json";
export const LAN_ROUTER_USER = "lan_host";

export const LAN_ROUTER_SERVICES: readonly string[] = [
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
  "aa.v3.Agents",
  "aa.v3.Terminals",
  "aa.v3.Device",
  "aa.v3.Logs",
];

const ROUTER_BUILTIN_CALL_PATTERNS = [
  "meshcall.router.v1.AuthService/*",
  "meshcall.router.v1.TunnelService/*",
  "meshcall.router.v1.Registry/*",
] as const;

export interface LanRouterHostOptions {
  dataDir: string;
  binaryPath?: string;
}

export class LanRouterHost {
  readonly options: LanRouterHostOptions;
  readonly authFilePath: string;
  #router: LocalRouter | undefined;
  #adminMesh: Mesh | undefined;
  #password = "";
  #starting: Promise<void> | undefined;

  constructor(options: LanRouterHostOptions) {
    this.options = options;
    this.authFilePath = path.join(options.dataDir, LAN_ROUTER_AUTH_FILE);
  }

  get isRunning(): boolean {
    return this.#router !== undefined && this.#router.isRunning;
  }

  get url(): string {
    if (!this.#router) throw new Error("LanRouterHost is not started");
    return this.#router.url;
  }

  get internalPort(): number {
    const parsed = new URL(this.url);
    return Number.parseInt(parsed.port, 10);
  }

  async start(): Promise<void> {
    if (this.#router) return;
    this.#starting ??= this.#doStart().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #doStart(): Promise<void> {
    ensureSecureDirSync(this.options.dataDir);
    this.#password = randomBytes(24).toString("base64url");

    const authPayload = {
      users: [
        {
          username: LAN_ROUTER_USER,
          password_hash: hashRouterPassword(this.#password),
          roles: ["client", "server"],
          register: [...LAN_ROUTER_SERVICES],
          call: [
            ...LAN_ROUTER_SERVICES.map((service) => `${service}/*`),
            ...ROUTER_BUILTIN_CALL_PATTERNS,
          ],
        },
      ],
    };
    writeAtomicFileSync(this.authFilePath, `${JSON.stringify(authPayload, null, 2)}\n`, 0o600);

    let router: LocalRouter | undefined;
    try {
      const prevThreshold = process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD;
      const prevCooldown = process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN;
      process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD ??= "2147483647";
      process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN ??= "1ms";
      try {
        router = await LocalRouter.start({
          host: "127.0.0.1",
          port: 0,
          authFile: this.authFilePath,
          binaryPath: findRouterBinary(this.options.binaryPath),
        });
      } finally {
        if (prevThreshold === undefined) delete process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD;
        else process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD = prevThreshold;
        if (prevCooldown === undefined) delete process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN;
        else process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN = prevCooldown;
      }
      this.#router = router;
      this.#adminMesh = await Mesh.connect(new Router(router.url), {
        credentials: this.serverCredentials(),
      });
    } catch (error) {
      this.#router = undefined;
      this.#adminMesh = undefined;
      this.#password = "";
      await router?.close().catch(() => undefined);
      try {
        unlinkSync(this.authFilePath);
      } catch {
        // already removed
      }
      throw error;
    }
  }

  serverCredentials(): RouterCredentials {
    if (!this.#password) throw new Error("LanRouterHost is not started");
    return RouterCredentials.basic(LAN_ROUTER_USER, this.#password);
  }

  async openSealedLanTunnel(options: {
    instanceId: string;
    e2eKey: string;
    principal: string;
    ttlSeconds?: number;
  }): Promise<OpenedTunnel> {
    if (!this.#adminMesh) throw new Error("LanRouterHost is not started");
    return this.#adminMesh.tunnels.open({
      instance: options.instanceId,
      scopes: [...LAN_ROUTER_SERVICES],
      principal: options.principal,
      ttlSeconds: options.ttlSeconds ?? LAN_TUNNEL_TTL_SECONDS,
      e2eKey: options.e2eKey,
    });
  }

  async closeTunnel(tunnelId: string): Promise<void> {
    if (!this.#adminMesh) return;
    await this.#adminMesh.tunnels.revoke(tunnelId).catch(() => undefined);
  }

  async stop(): Promise<void> {
    const mesh = this.#adminMesh;
    const router = this.#router;
    this.#adminMesh = undefined;
    this.#router = undefined;
    this.#password = "";
    if (mesh) await mesh.close().catch(() => undefined);
    if (router) await router.close().catch(() => undefined);
    try {
      unlinkSync(this.authFilePath);
    } catch {
      // already gone
    }
  }
}
