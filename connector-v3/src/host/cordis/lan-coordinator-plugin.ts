/**
 * `LanCoordinatorService`: Cordis v4 service (`"lanCoordinator"`) owning LAN
 * endpoint resolution, settings reconciliation, pairing QR issuance, and dynamic
 * mounting/disposal of `LanRuntimeService` + `LanMdnsPlugin` child Fibers.
 */

import { Context, Service, type Disposable, type Fiber } from "cordis";
import { MeshCallError } from "meshcall";

import type { ChannelIdentity } from "../../common/channel.js";
import {
  buildAdvertisedEndpoints,
  inspectNetworkInterfaces,
  type LanBindMode,
  type LanEndpointSpec,
  type LanPairingQrResult,
  type LanStatus,
} from "../../runtime/lan/index.js";
import { classifyRuntimeErrorCode } from "../../runtime/telemetry/telemetry-reporter.js";
import "./account-plugin.js";
import "./host-bus.js";
import "./host-lifecycle.js";
import "./infra-plugin.js";
import { LanMdnsPlugin, LanRuntimeService } from "./lan-runtime-plugin.js";
import "./rpc-services-plugin.js";
import "./telemetry-plugin.js";

export interface LanCoordinatorConfig {
  readonly dataDir: string;
  readonly connectorVersion: string;
  readonly channelProfile: ChannelIdentity;
  readonly routerBinaryPath?: string;
  readonly disableMdns?: boolean;
  readonly allowPortFallback?: boolean;
}

export class LanCoordinatorService extends Service {
  static readonly name = "lanCoordinator";
  static readonly inject = [
    "storage",
    "security",
    "rpcServices",
    "hostBus",
    "hostLifecycle",
    "account",
  ] as const;

  private readonly config: LanCoordinatorConfig;
  private lanRuntimeFiber: Fiber<LanRuntimeService> | null = null;
  private lanRuntimeService: LanRuntimeService | null = null;
  private lanMdnsFiber: Fiber | null = null;
  private lanLastError: string | null = null;

  constructor(ctx: Context, config: LanCoordinatorConfig) {
    super(ctx, "lanCoordinator");
    this.config = config;
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      await this.stopRuntime().catch(() => undefined);
    };
  }

  get isRunning(): boolean {
    return this.lanRuntimeService?.isRunning ?? false;
  }

  get port(): number | null {
    return this.lanRuntimeService?.port ?? null;
  }

  get internalRouterPort(): number | null {
    return this.lanRuntimeService?.internalRouterPort ?? null;
  }

  get lastError(): string | null {
    return this.lanLastError;
  }

  advertisedEndpoints(portOverride?: number): LanEndpointSpec[] {
    const settings = this.ctx.storage.stateDb.getLanSettings(
      this.config.channelProfile.defaultLanPort,
    );
    const port = portOverride ?? this.lanRuntimeService?.port ?? settings.port;
    if (!port || port <= 0) return [];
    return buildAdvertisedEndpoints(settings, port, inspectNetworkInterfaces());
  }

  private resolveBindHosts(): string[] {
    const settings = this.ctx.storage.stateDb.getLanSettings(
      this.config.channelProfile.defaultLanPort,
    );
    if (settings.bindMode !== "selected" || settings.selectedInterfaces.length === 0) {
      return ["0.0.0.0"];
    }
    const selected = new Set(settings.selectedInterfaces);
    const ifaces = inspectNetworkInterfaces().filter((iface) => selected.has(iface.name));
    const addrs = [...new Set(ifaces.map((i) => i.address))];
    if (addrs.length === 0) {
      throw new MeshCallError(
        "failed_precondition",
        "No active IP addresses found for the selected network interfaces",
        { retryable: false, details: { reason: "no_selected_interface_addresses" } },
      );
    }
    return addrs;
  }

  async syncMdns(enabled: boolean): Promise<void> {
    const shouldRun =
      enabled && !this.config.disableMdns && Boolean(this.lanRuntimeService?.isRunning);
    if (shouldRun) {
      if (!this.lanMdnsFiber) {
        const fiber = this.ctx.use(LanMdnsPlugin, {
          serviceType: this.config.channelProfile.lanMdnsServiceType,
          stateDb: this.ctx.storage.stateDb,
          getDeviceName: () => this.ctx.hostLifecycle.activeDeviceName(),
          getDeviceColor: () => this.ctx.storage.stateDb.getSettings().deviceColor,
          getAdvertisedEndpoints: (portOverride) => this.advertisedEndpoints(portOverride),
          onLog: (level, message, fields) => this.ctx.hostLifecycle.log(level, message, fields),
        });
        this.lanMdnsFiber = fiber;
        try {
          await fiber;
        } catch (err) {
          if (this.lanMdnsFiber === fiber) this.lanMdnsFiber = null;
          await fiber.dispose().catch(() => undefined);
          throw err;
        }
      }
    } else if (this.lanMdnsFiber) {
      const fiber = this.lanMdnsFiber;
      this.lanMdnsFiber = null;
      await fiber.dispose().catch(() => undefined);
    }
  }

  async startRuntime(): Promise<void> {
    if (this.lanRuntimeService?.isRunning) return;
    const lanStartedAt = Date.now();
    const stateDb = this.ctx.storage.stateDb;
    const settings = stateDb.getLanSettings(this.config.channelProfile.defaultLanPort);
    try {
      const bindHosts = this.resolveBindHosts();
      const fiber = this.ctx.use(LanRuntimeService, {
        dataDir: this.config.dataDir,
        ...(this.config.routerBinaryPath
          ? { routerBinaryPath: this.config.routerBinaryPath }
          : {}),
        defaultLanPort: this.config.channelProfile.defaultLanPort,
        port: settings.port,
        bindHosts,
        allowPortFallback: this.config.allowPortFallback !== false,
        stateDb,
        sas: this.ctx.security.sas,
        gate: this.ctx.security.gate,
        businessServices: this.ctx.rpcServices.lanBusinessServices,
        connectorVersion: this.config.connectorVersion,
        getCloudDeviceId: () => this.ctx.account.activeProfile()?.binding?.deviceId ?? null,
        getDeviceName: () => this.ctx.hostLifecycle.activeDeviceName(),
        getDeviceColor: () => stateDb.getSettings().deviceColor,
        getAdvertisedEndpoints: (portOverride) => this.advertisedEndpoints(portOverride),
        onLog: (level, message, fields) => this.ctx.hostLifecycle.log(level, message, fields),
      });
      this.lanRuntimeFiber = fiber;
      try {
        this.lanRuntimeService = await fiber;
      } catch (err) {
        if (this.lanRuntimeFiber === fiber) {
          this.lanRuntimeFiber = null;
          this.lanRuntimeService = null;
        }
        await fiber.dispose().catch(() => undefined);
        throw err;
      }
      this.lanLastError = null;
      await this.syncMdns(settings.mdnsEnabled);
      this.ctx.get("telemetry")?.reporter.recordConnectionResult({
        connection: "lan",
        outcome: "ok",
        latencyMs: Date.now() - lanStartedAt,
      });
      this.ctx.hostBus.emit("status:changed");
    } catch (err) {
      await this.stopRuntime().catch(() => undefined);
      this.lanLastError = err instanceof Error ? err.message : String(err);
      this.ctx.get("telemetry")?.reporter.recordConnectionResult({
        connection: "lan",
        outcome: "error",
        latencyMs: Date.now() - lanStartedAt,
        errorCode: classifyRuntimeErrorCode(err),
      });
      this.ctx.hostBus.emit("status:changed");
      throw err;
    }
  }

  async stopRuntime(): Promise<void> {
    const mdnsFiber = this.lanMdnsFiber;
    const lanFiber = this.lanRuntimeFiber;
    this.lanMdnsFiber = null;
    this.lanRuntimeFiber = null;
    this.lanRuntimeService = null;
    await mdnsFiber?.dispose().catch(() => undefined);
    await lanFiber?.dispose().catch(() => undefined);
  }

  /** Boot-time best-effort LAN startup when `settings.enabled` is persisted true. */
  async startIfEnabledOnBoot(): Promise<void> {
    const settings = this.ctx.storage.stateDb.getLanSettings(
      this.config.channelProfile.defaultLanPort,
    );
    if (!settings.enabled) return;
    await this.startRuntime().catch((err) => {
      this.lanLastError = err instanceof Error ? err.message : String(err);
      this.ctx.hostLifecycle.log("warn", "LAN service failed to start on boot", { error: this.lanLastError });
    });
  }

  getLanStatus(): LanStatus {
    const stateDb = this.ctx.storage.stateDb;
    const settings = stateDb.getLanSettings(this.config.channelProfile.defaultLanPort);
    const identity = stateDb.getOrCreateLanIdentity();
    const interfaces = inspectNetworkInterfaces();
    const actualPort = this.lanRuntimeService?.port ?? null;
    const effectivePort =
      actualPort ?? (settings.port > 0 ? settings.port : this.config.channelProfile.defaultLanPort);
    const endpoints = buildAdvertisedEndpoints(settings, effectivePort, interfaces);
    return {
      enabled: settings.enabled,
      running: this.lanRuntimeService?.isRunning ?? false,
      port: settings.port,
      actual_port: actualPort,
      bind_mode: settings.bindMode,
      selected_interfaces: settings.selectedInterfaces,
      custom_endpoints: settings.customEndpoints,
      mdns_enabled: settings.mdnsEnabled,
      allow_jump_relay: settings.allowJumpRelay,
      allow_being_relayed: settings.allowBeingRelayed,
      device_id: identity.deviceId,
      device_name: this.ctx.hostLifecycle.activeDeviceName(),
      device_color: stateDb.getSettings().deviceColor,
      e2e_public_key: identity.e2ePublicKey,
      endpoints,
      interfaces,
      paired_clients_count: stateDb.listLanPairedClients().length,
      peers_count: stateDb.listLanPeers().length,
      last_error: this.lanLastError,
    };
  }

  async updateLanSettings(patch: {
    enabled?: boolean;
    port?: number;
    bindMode?: LanBindMode;
    selectedInterfaces?: string[];
    customEndpoints?: string[];
    mdnsEnabled?: boolean;
    allowJumpRelay?: boolean;
    allowBeingRelayed?: boolean;
  }): Promise<LanStatus> {
    return this.ctx.hostLifecycle.exclusive(async () => {
      const stateDb = this.ctx.storage.stateDb;
      const defaultPort = this.config.channelProfile.defaultLanPort;
      const prev = stateDb.getLanSettings(defaultPort);
      const next = stateDb.updateLanSettings(patch, defaultPort);
      const needsRestart =
        prev.port !== next.port ||
        prev.bindMode !== next.bindMode ||
        JSON.stringify(prev.selectedInterfaces) !== JSON.stringify(next.selectedInterfaces);

      if (!next.enabled) {
        this.lanLastError = null;
        await this.stopRuntime();
      } else if (!this.lanRuntimeService?.isRunning || needsRestart) {
        await this.stopRuntime();
        await this.startRuntime();
      } else if (prev.mdnsEnabled !== next.mdnsEnabled) {
        await this.syncMdns(next.mdnsEnabled);
      }
      this.ctx.hostBus.emit("device:settings_changed");
      this.ctx.hostBus.emit("status:changed");
      return this.getLanStatus();
    });
  }

  createPairingQr(ttlSeconds?: number): LanPairingQrResult {
    if (!this.lanRuntimeService?.isRunning) {
      throw new MeshCallError(
        "failed_precondition",
        "Enable the LAN service before generating a pairing QR",
        {
          retryable: false,
          details: { reason: "lan_not_running" },
        },
      );
    }
    return this.lanRuntimeService.createPairingQr(ttlSeconds);
  }
}

declare module "cordis" {
  interface Context {
    lanCoordinator: LanCoordinatorService;
  }
}
