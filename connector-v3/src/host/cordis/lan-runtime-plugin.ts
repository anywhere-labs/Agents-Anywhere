/**
 * `LanRuntimeService` & `LanMdnsPlugin`: Cordis v4 Fibers replacing manual
 * LAN startup, try/catch rollback, teardown, and duplicated mDNS wiring in
 * `ConnectorHost`.
 *
 * Dependency cascade:
 *   `LanMdnsPlugin` (`inject: ["lanRuntime", "hostBus"]`) depends on
 *   `LanRuntimeService`. Disposing `LanRuntimeService` guarantees mDNS
 *   advertising stops BEFORE `LanGateway`, `LanBusinessMesh`, and
 *   `LanRouterHost` tear down. Toggling `mdnsEnabled` alone only mounts or
 *   disposes `LanMdnsPlugin` without restarting the LAN gateway.
 */

import { Context, Service, type Disposable } from "cordis";
import { Mesh, Router, type RunningServer } from "meshcall";

import { devicePlatform } from "../../runtime/device/device-ops.js";
import {
  LanGateway,
  LanMdnsAdvertiser,
  LanRouterHost,
  type LanEndpointSpec,
  type LanPairingQrResult,
} from "../../runtime/lan/index.js";
import type { DeviceGate } from "../../security/device-gate.js";
import type { SasPairingManager } from "../../security/sas-pairing.js";
import type { StateDb } from "../../storage/state-db.js";
import "./host-bus.js";

export interface LanRuntimeServiceConfig {
  readonly dataDir: string;
  readonly routerBinaryPath?: string;
  readonly defaultLanPort: number;
  readonly port: number;
  readonly bindHosts: string[];
  readonly allowPortFallback: boolean;
  readonly stateDb: StateDb;
  readonly sas: SasPairingManager;
  readonly gate: DeviceGate;
  readonly businessServices: readonly object[];
  readonly connectorVersion: string;
  readonly getCloudDeviceId: () => string | null;
  readonly getDeviceName: () => string;
  readonly getDeviceColor: () => string | null;
  readonly getAdvertisedEndpoints: (portOverride?: number) => LanEndpointSpec[];
  readonly onLog: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export class LanRuntimeService extends Service {
  static readonly name = "lanRuntime";
  static readonly inject = ["hostBus"] as const;

  private readonly config: LanRuntimeServiceConfig;
  private _router: LanRouterHost | null = null;
  private _mesh: Mesh | null = null;
  private _serving: RunningServer | null = null;
  private _gateway: LanGateway | null = null;

  constructor(ctx: Context, config: LanRuntimeServiceConfig) {
    super(ctx, "lanRuntime");
    this.config = config;
  }

  get isRunning(): boolean {
    return this._gateway?.isRunning ?? false;
  }

  get port(): number | null {
    return this._gateway?.port ?? null;
  }

  get internalRouterPort(): number | null {
    return this._router?.isRunning ? this._router.internalPort : null;
  }

  createPairingQr(ttlSeconds?: number): LanPairingQrResult {
    if (!this._gateway?.isRunning) {
      throw new Error("LAN gateway is not running");
    }
    return this._gateway.createPairingQr(ttlSeconds);
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    const cfg = this.config;
    const identity = cfg.stateDb.getOrCreateLanIdentity();

    const lanRouter = new LanRouterHost({
      dataDir: cfg.dataDir,
      ...(cfg.routerBinaryPath ? { binaryPath: cfg.routerBinaryPath } : {}),
    });

    let businessMesh: Mesh | null = null;
    let businessServing: RunningServer | null = null;
    let gateway: LanGateway | null = null;

    try {
      await lanRouter.start();
      businessMesh = new Mesh(new Router(lanRouter.url), {
        credentials: lanRouter.serverCredentials(),
      });
      businessMesh.mount(...cfg.businessServices, {
        instanceId: identity.deviceId,
        accessLog: false,
        strict: true,
        acceptTunnels: true,
        requireE2E: true,
        requireE2EPeer: true,
        e2ePrivateKey: identity.e2ePrivateKey,
        authorizeE2EPeer: (peer) => cfg.gate.authorizeLanE2EPeer(peer),
        onTunnelClosed: (closed) => {
          cfg.gate.closeTunnel(closed.tunnelId, closed.reason);
        },
        interceptors: [cfg.gate.createLanInterceptor()],
      });
      businessServing = await businessMesh.startServing({
        instanceId: identity.deviceId,
        accessLog: false,
        strict: true,
      });

      gateway = new LanGateway({
        stateDb: cfg.stateDb,
        sas: cfg.sas,
        lanRouter,
        getIdentity: () => cfg.stateDb.getOrCreateLanIdentity(),
        getCloudDeviceId: cfg.getCloudDeviceId,
        getDeviceName: cfg.getDeviceName,
        getDeviceColor: cfg.getDeviceColor,
        getPlatform: () => devicePlatform(),
        getConnectorVersion: () => cfg.connectorVersion,
        getEndpoints: (actualPort) => cfg.getAdvertisedEndpoints(actualPort),
        defaultPort: cfg.defaultLanPort,
        onClientPaired: () => {
          this.ctx.hostBus.emit("status:changed");
        },
        onLog: cfg.onLog,
      });

      const bound = await gateway.start({
        port: cfg.port,
        bindHosts: cfg.bindHosts,
        allowPortFallback: cfg.allowPortFallback,
      });

      this._router = lanRouter;
      this._mesh = businessMesh;
      this._serving = businessServing;
      this._gateway = gateway;

      cfg.onLog("info", "LAN gateway started", { port: bound.port, hosts: bound.hosts });
      this.ctx.hostBus.emit("status:changed");
    } catch (err) {
      await gateway?.stop().catch(() => undefined);
      await businessServing?.close({ drain: false }).catch(() => undefined);
      await businessMesh?.close().catch(() => undefined);
      await lanRouter.stop().catch(() => undefined);
      throw err;
    }

    return async () => {
      const gw = this._gateway;
      const srv = this._serving;
      const mesh = this._mesh;
      const router = this._router;
      this._gateway = null;
      this._serving = null;
      this._mesh = null;
      this._router = null;

      cfg.gate.closeAllLanSessions();
      await gw?.stop().catch(() => undefined);
      await srv?.close({ drain: false }).catch(() => undefined);
      await mesh?.close().catch(() => undefined);
      await router?.stop().catch(() => undefined);
      this.ctx.hostBus.emit("status:changed");
    };
  }
}

export interface LanMdnsPluginConfig {
  readonly serviceType: string;
  readonly stateDb: StateDb;
  readonly getDeviceName: () => string;
  readonly getDeviceColor: () => string | null;
  readonly getAdvertisedEndpoints: (portOverride?: number) => LanEndpointSpec[];
  readonly onLog: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

/**
 * Single source of truth for LAN mDNS advertising.
 * Automatically starts once `lanRuntime` is active, re-announces when device
 * name or color changes, and stops before `lanRuntime` tears down.
 */
export const LanMdnsPlugin = {
  name: "lan-mdns",
  inject: ["lanRuntime", "hostBus"] as const,
  async apply(ctx: Context, config: LanMdnsPluginConfig) {
    const mdns = new LanMdnsAdvertiser({
      serviceType: config.serviceType,
      getDescriptor: () => {
        const activePort = ctx.lanRuntime.port;
        if (!activePort) return null;
        const eps = config.getAdvertisedEndpoints(activePort);
        const ipv4s = eps
          .filter((e) => e.kind === "lan" && /^\d+\.\d+\.\d+\.\d+$/.test(e.host))
          .map((e) => e.host);
        return {
          deviceId: config.stateDb.getOrCreateLanIdentity().deviceId,
          deviceName: config.getDeviceName(),
          deviceColor: config.getDeviceColor(),
          platform: devicePlatform(),
          port: activePort,
          ipv4Addresses: ipv4s,
        };
      },
      onLog: (level, msg, fields) => {
        if (level !== "debug") config.onLog(level, msg, fields);
      },
    });

    await mdns.start();

    ctx.hostBus.on("settings:changed", (changed) => {
      if (changed.deviceNameChanged || changed.deviceColorChanged) {
        mdns.announce(120);
      }
    });

    return async () => {
      await mdns.stop().catch(() => undefined);
    };
  },
};

declare module "cordis" {
  interface Context {
    lanRuntime: LanRuntimeService;
  }
}
