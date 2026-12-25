/**
 * `LocalMcpService`: Cordis v4 service owning `LocalMcpHttpServer`.
 *
 * Mount this Fiber when local MCP is enabled and dispose it when disabled.
 * While active, it listens to `hostBus.on("settings:changed")` and refreshes
 * the local MCP discovery file automatically.
 */

import { Context, Service, type Disposable } from "cordis";

import { LocalMcpHttpServer } from "../../runtime/mcp/local-mcp-server.js";
import "./host-bus.js";

export type LocalMcpHttpServerOptions = ConstructorParameters<typeof LocalMcpHttpServer>[0];

export interface LocalMcpServiceConfig {
  readonly serverOptions: LocalMcpHttpServerOptions;
}

export class LocalMcpService extends Service {
  static readonly name = "localMcp";
  static readonly inject = ["hostBus"] as const;

  readonly server: LocalMcpHttpServer;

  constructor(ctx: Context, config: LocalMcpServiceConfig) {
    super(ctx, "localMcp");
    this.server = new LocalMcpHttpServer(config.serverOptions);
  }

  get url(): string | null {
    return this.server.url;
  }

  get isRunning(): boolean {
    return this.server.isRunning;
  }

  refreshDiscovery(): void {
    this.server.refreshDiscovery();
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    await this.server.start();
    this.ctx.hostBus.on("settings:changed", () => {
      this.server.refreshDiscovery();
    });

    return async () => {
      await this.server.stop().catch(() => undefined);
    };
  }
}

declare module "cordis" {
  interface Context {
    localMcp: LocalMcpService;
  }
}
