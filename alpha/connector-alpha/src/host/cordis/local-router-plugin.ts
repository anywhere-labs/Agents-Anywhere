/**
 * `LocalRouterService` (`"localRouter"`): foundational Cordis v4 service owning the
 * embedded `LocalRouterHost` (`meshcall-router`) subprocess with zero business-layer
 * dependencies.
 *
 * Separating the Router process lifecycle from `LocalMeshService` ensures:
 * - `PluginHostService` can connect to `LocalRouterHost` before `AgentHubService` and
 *   `ConnectorRpcServicesService` initialize;
 * - Restarting or crashing the isolated Plugin Host never disconnects external
 *   `LocalMesh` / `RemoteMesh` / `LanMesh` clients.
 */

import { Context, Service, type Disposable } from "cordis";

import { LocalRouterHost, type LocalRouterHostOptions } from "../local-router-host.js";
import "./telemetry-plugin.js";

export interface LocalRouterServiceConfig {
  readonly routerOptions: LocalRouterHostOptions;
}

export class LocalRouterService extends Service {
  static readonly name = "localRouter";
  static readonly inject = [] as const;

  readonly router: LocalRouterHost;

  constructor(ctx: Context, config: LocalRouterServiceConfig) {
    super(ctx, "localRouter");
    this.router = new LocalRouterHost(config.routerOptions);
  }

  get isRunning(): boolean {
    return this.router.isRunning;
  }

  get url(): string {
    return this.router.url;
  }

  get httpUrl(): string {
    return this.router.httpUrl;
  }

  get pid(): number | undefined {
    return this.router.pid;
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    const startedAt = Date.now();
    await this.router.start();
    this.ctx.get("telemetry")?.reporter.recordConnectionResult({
      connection: "local",
      outcome: "ok",
      latencyMs: Date.now() - startedAt,
    });
    return async () => {
      await this.router.stop().catch(() => undefined);
    };
  }
}

declare module "cordis" {
  interface Context {
    localRouter: LocalRouterService;
  }
}
