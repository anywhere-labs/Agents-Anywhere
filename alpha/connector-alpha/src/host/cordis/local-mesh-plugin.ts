/**
 * `LocalMeshService`: Cordis v4 service owning `LocalRouterHost` plus the
 * two loopback MeshCall server registrations:
 *  - `LocalAdminMesh` (`aa.v3.LocalAdmin`, fixed for the host's lifetime)
 *  - `LocalBusinessMesh` (the 7 business services, managed as a child Fiber
 *    that cleanly swaps whenever `activeInstanceId` changes between machineId
 *    and cloud deviceId — zero manual `#localGeneration` bookkeeping).
 */

import { Context, Service, type Disposable, type Fiber } from "cordis";
import { Mesh, Router, type RunningServer } from "meshcall";

import type { DeviceGate } from "../../security/device-gate.js";
import type {
  LocalAdminLocalClientOptions,
  LocalAdminLocalToken,
  LocalAdminLocalTunnel,
} from "../../services/local-admin-service.js";
import { LocalRouterHost, type LocalRouterHostOptions } from "../local-router-host.js";
import "./host-bus.js";
import "./infra-plugin.js";
import "./rpc-services-plugin.js";
import "./telemetry-plugin.js";

interface LocalBusinessMountConfig {
  readonly router: LocalRouterHost;
  readonly instanceId: string;
  readonly businessServices: readonly object[];
  readonly gate: DeviceGate;
}

const LocalBusinessMeshPlugin = {
  name: "local-business-mesh",
  async apply(ctx: Context, config: LocalBusinessMountConfig) {
    const mesh = new Mesh(new Router(config.router.url), {
      credentials: config.router.localServerCredentials(),
    });
    mesh.mount(...config.businessServices, {
      instanceId: config.instanceId,
      accessLog: false,
      strict: true,
      acceptTunnels: true,
      interceptors: [config.gate.createLocalInterceptor()],
    });
    const serving = await mesh.startServing({
      instanceId: config.instanceId,
      accessLog: false,
      strict: true,
    });
    if (ctx.fiber.signal.aborted) {
      await serving.close({ drain: false }).catch(() => undefined);
      await mesh.close().catch(() => undefined);
      return async () => undefined;
    }
    return async () => {
      await serving.close({ drain: false }).catch(() => undefined);
      await mesh.close().catch(() => undefined);
    };
  },
};

export interface LocalMeshServiceConfig {
  readonly routerOptions: LocalRouterHostOptions;
  readonly instanceNonce: string;
  readonly initialBusinessInstanceId: string;
}

export class LocalMeshService extends Service {
  static readonly name = "localMesh";
  static readonly inject = ["security", "rpcServices", "hostBus"] as const;

  readonly router: LocalRouterHost;

  private readonly config: LocalMeshServiceConfig;
  private _adminMesh: Mesh | null = null;
  private _adminServing: RunningServer | null = null;
  private _businessFiber: Fiber | null = null;
  private _businessInstanceId: string | null = null;

  constructor(ctx: Context, config: LocalMeshServiceConfig) {
    super(ctx, "localMesh");
    this.config = config;
    this.router = new LocalRouterHost(config.routerOptions);
  }

  get url(): string {
    return this.router.url;
  }

  get httpUrl(): string {
    return this.router.httpUrl;
  }

  get businessInstanceId(): string | null {
    return this._businessInstanceId;
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    const startedAt = Date.now();
    await this.router.start();
    this.ctx.get("telemetry")?.reporter.recordConnectionResult({
      connection: "local",
      outcome: "ok",
      latencyMs: Date.now() - startedAt,
    });

    let adminMesh: Mesh | null = null;
    let adminServing: RunningServer | null = null;
    try {
      const adminInstanceId = `local-admin-${this.config.instanceNonce}`;
      adminMesh = new Mesh(new Router(this.router.url), {
        credentials: this.router.localServerCredentials(),
      });
      adminMesh.mount(this.ctx.rpcServices.localAdminService, {
        instanceId: adminInstanceId,
        accessLog: false,
        strict: true,
        interceptors: [this.ctx.security.gate.createLocalInterceptor()],
      });
      adminServing = await adminMesh.startServing({
        instanceId: adminInstanceId,
        accessLog: false,
        strict: true,
      });
      this._adminMesh = adminMesh;
      this._adminServing = adminServing;

      await this._mountBusiness(this.config.initialBusinessInstanceId);
    } catch (err) {
      await this._unmountBusiness().catch(() => undefined);
      await adminServing?.close({ drain: false }).catch(() => undefined);
      await adminMesh?.close().catch(() => undefined);
      this._adminServing = null;
      this._adminMesh = null;
      await this.router.stop().catch(() => undefined);
      throw err;
    }

    return async () => {
      await this._unmountBusiness().catch(() => undefined);
      const srv = this._adminServing;
      const mesh = this._adminMesh;
      this._adminServing = null;
      this._adminMesh = null;
      await srv?.close({ drain: false }).catch(() => undefined);
      await mesh?.close().catch(() => undefined);
      await this.router.stop().catch(() => undefined);
    };
  }

  async syncBusinessInstance(nextInstanceId: string): Promise<void> {
    if (this.ctx.fiber.signal.aborted || this._businessInstanceId === nextInstanceId) {
      return;
    }
    await this._unmountBusiness();
    if (this.ctx.fiber.signal.aborted) return;
    await this._mountBusiness(nextInstanceId);
  }

  async issueAdminToken(ttlSeconds: number) {
    return this.router.issueAdminToken(ttlSeconds);
  }

  async openLocalTunnel(
    instanceId: string,
    input: LocalAdminLocalClientOptions,
  ): Promise<LocalAdminLocalTunnel> {
    const opened = await this.router.openLocalTunnel({
      instanceId,
      scopes: input.scopes,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.principal !== undefined ? { principal: input.principal } : {}),
    });
    return {
      router_url: this.router.url,
      http_url: this.router.httpUrl,
      credential: opened.credential,
      device_id: instanceId,
      tunnel_id: opened.tunnel_id,
      principal: opened.principal,
      expires_at: new Date(opened.expires_at_unix_ms).toISOString(),
    };
  }

  async issueLocalToken(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalToken> {
    const issued = await this.router.issueLocalClientToken({
      scopes: input.scopes,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.principal !== undefined ? { principal: input.principal } : {}),
    });
    return {
      token: issued.token,
      token_id: issued.token_id,
      principal: issued.principal ?? "local_client",
      router_url: this.router.url,
      scopes: issued.scopes.map((s) => s.service),
      expires_at: new Date(issued.expires_at_unix_ms).toISOString(),
    };
  }

  private async _mountBusiness(instanceId: string): Promise<void> {
    const fiber = this.ctx.use(LocalBusinessMeshPlugin, {
      router: this.router,
      instanceId,
      businessServices: this.ctx.rpcServices.businessServices,
      gate: this.ctx.security.gate,
    });
    this._businessFiber = fiber;
    try {
      await fiber;
      this._businessInstanceId = instanceId;
    } catch (err) {
      if (this._businessFiber === fiber) {
        this._businessFiber = null;
        this._businessInstanceId = null;
      }
      await fiber.dispose().catch(() => undefined);
      throw err;
    }
  }

  private async _unmountBusiness(): Promise<void> {
    const fiber = this._businessFiber;
    this._businessFiber = null;
    this._businessInstanceId = null;
    await fiber?.dispose().catch(() => undefined);
  }
}

declare module "cordis" {
  interface Context {
    localMesh: LocalMeshService;
  }
}
