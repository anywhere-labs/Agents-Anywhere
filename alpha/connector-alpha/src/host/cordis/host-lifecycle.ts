/**
 * `HostLifecycleService` (`"hostLifecycle"`): Cordis v4 service owning cross-cutting
 * ConnectorHost operational primitives so sibling services compose cleanly via DI instead of
 * receiving ad-hoc callback bags (`exclusive`, `isStopping`, `syncLocalInstance`,
 * `getInternalListeningPorts`, `getAdvertisedLanEndpoints`, `log`) through `config`.
 */

import { Context, Service } from "cordis";

import { resolveOnlineDeviceName } from "../../common/device-name.js";
import type { LanEndpointSpec } from "../../runtime/lan/index.js";
import "./infra-plugin.js";

export interface HostLifecycleConfig {
  readonly optionDeviceName?: string;
}

export class HostLifecycleService extends Service {
  static readonly name = "hostLifecycle";
  static readonly inject = ["storage"] as const;

  private readonly _config: HostLifecycleConfig;
  private _mutex: Promise<unknown> = Promise.resolve();
  private _stopping = false;

  constructor(ctx: Context, config: HostLifecycleConfig = {}) {
    super(ctx, "hostLifecycle");
    this._config = config;
  }

  get isStopping(): boolean {
    return this._stopping;
  }

  markStopping(): void {
    this._stopping = true;
  }

  /** Serializes host state-changing operations (login/logout/online/offline/settings). */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this._mutex.then(fn, fn);
    this._mutex = run.catch(() => undefined);
    return run;
  }

  /** Resolves once all previously queued `exclusive()` operations have settled. */
  async drainExclusive(): Promise<void> {
    await this._mutex.catch(() => undefined);
  }

  log(level: "info" | "warn", message: string, fields?: Record<string, unknown>): void {
    this.ctx.storage.logStore.log(level, "connector", message, fields);
  }

  activeInstanceId(): string {
    return (
      this.ctx.get("account")?.activeProfile()?.binding?.deviceId ??
      this.ctx.storage.stateDb.getMachineId()
    );
  }

  activeDeviceName(): string {
    return resolveOnlineDeviceName({
      localDeviceName: this.ctx.storage.stateDb.getSettings().deviceName,
      bindingDeviceName: this.ctx.get("account")?.activeProfile()?.binding?.deviceName,
      optionDeviceName: this._config.optionDeviceName,
    });
  }

  async syncLocalInstance(): Promise<void> {
    if (this._stopping) return;
    const localMesh = this.ctx.get("localMesh");
    if (localMesh) {
      await localMesh.syncBusinessInstance(this.activeInstanceId());
    }
  }

  internalListeningPorts(): number[] {
    const ports: number[] = [];
    const localRouter = this.ctx.get("localRouter");
    const localMesh = this.ctx.get("localMesh");
    const localMcp = this.ctx.get("localMcpCoordinator");
    const lan = this.ctx.get("lanCoordinator");
    for (const raw of [
      localRouter?.isRunning ? localRouter.url : undefined,
      localRouter?.isRunning ? localRouter.httpUrl : undefined,
      localMesh?.url,
      localMesh?.httpUrl,
      localMcp?.url,
    ]) {
      if (!raw) continue;
      try {
        const parsed = new URL(raw);
        if (parsed.port) {
          const n = Number.parseInt(parsed.port, 10);
          if (Number.isInteger(n) && n >= 1 && n <= 65535 && !ports.includes(n)) ports.push(n);
        }
      } catch {
        // ignore unparseable URLs
      }
    }
    if (lan?.port && !ports.includes(lan.port)) ports.push(lan.port);
    if (lan?.internalRouterPort && !ports.includes(lan.internalRouterPort)) {
      ports.push(lan.internalRouterPort);
    }
    return ports;
  }

  advertisedLanEndpoints(): LanEndpointSpec[] {
    return this.ctx.get("lanCoordinator")?.advertisedEndpoints() ?? [];
  }

  reportDriveUploadProgress(event: {
    fileId: string;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond: number | null;
  }): void {
    this.ctx.get("remoteConnection")?.reportDriveUploadProgress(event);
  }
}

declare module "cordis" {
  interface Context {
    hostLifecycle: HostLifecycleService;
  }
}
