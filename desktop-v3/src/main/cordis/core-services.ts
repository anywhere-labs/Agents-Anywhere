/**
 * Electron-free Cordis v4 core services for Desktop main process:
 *   - `DesktopSettingsService` (`"desktopSettings"`): wraps `SettingsStore`, locale/tr helpers, reactive `settings:changed`.
 *   - `DesktopNetworkPolicyService` (`"networkPolicy"`): dynamic origin & MeshCall WS endpoint allowlists + proxy auth state.
 *   - `DesktopConnectorService` (`"connector"`): wraps `ConnectorSupervisor` on the shared Cordis Context, bridges events onto `desktopBus`.
 *   - `DesktopUpdatesService` (`"updates"`): wraps `DesktopUpdateService`, bridges state onto `desktopBus` + `connector`, handles remote commands.
 *
 * All four services have ZERO Electron imports so they can be composed and tested directly in Node.
 */

import { Context, Service } from "cordis";

import type { DeviceRemoteUpdateState } from "../../../generated/local-admin.js";
import type {
  DesktopLocale,
  DesktopSettings,
  DesktopUpdateState,
} from "../../shared/bridge.js";
import { isLoopbackOrLinkLocalHost } from "../app-protocol.js";
import {
  ConnectorSupervisor,
  type ConnectorSupervisorOptions,
} from "../connector-supervisor.js";
import {
  applyDesktopServiceProxy,
  type DesktopProxyAuth,
  type ElectronProxySessionLike,
} from "../network-proxy.js";
import {
  assertSafeConfigKey,
  isReservedConfigMetaKey,
  isSensitiveConfigKey,
} from "../client-config-contract.js";
import { SettingsStore } from "../settings-store.js";
import {
  DesktopUpdateService,
  toDeviceRemoteUpdateState,
  type DesktopUpdateServiceOptions,
} from "../update-service.js";
import type { DesktopBusService } from "./desktop-bus.js";

// ── DesktopSettingsService ───────────────────────────────────────────────────────────────────────────────────────

export interface DesktopSettingsServiceConfig {
  readonly store: SettingsStore;
  readonly builtInDefaultControlUrl: string;
}

export class DesktopSettingsService extends Service {
  static override readonly name = "desktopSettings";
  static readonly inject = ["desktopBus"] as const;

  readonly store: SettingsStore;
  readonly builtInDefaultControlUrl: string;
  private readonly _bus: DesktopBusService;

  constructor(ctx: Context, config: DesktopSettingsServiceConfig) {
    super(ctx, "desktopSettings");
    this.store = config.store;
    this.builtInDefaultControlUrl = config.builtInDefaultControlUrl;
    this._bus = ctx.desktopBus;
  }

  get schemaVersion(): number {
    return this.store.schemaVersion;
  }

  isSensitiveKey(keyId: string): boolean {
    return isSensitiveConfigKey(keyId);
  }

  isReservedMetaKey(keyId: string): boolean {
    return isReservedConfigMetaKey(keyId);
  }

  assertSafeKey(keyId: string): void {
    assertSafeConfigKey(keyId);
  }

  get(): DesktopSettings {
    return this.store.get();
  }

  update(patch: Partial<DesktopSettings>): DesktopSettings {
    const prev = this.store.get();
    const next = this.store.update(patch);
    this._bus.emit("settings:changed", { prev, next, patch });
    return next;
  }

  reset(): DesktopSettings {
    const prev = this.store.get();
    const next = this.store.reset();
    this._bus.emit("settings:changed", { prev, next, patch: next });
    return next;
  }

  locale(): DesktopLocale {
    return this.store.get().locale === "en" ? "en" : "zh-CN";
  }

  tr = (zh: string, en: string): string => {
    return this.locale() === "en" ? en : zh;
  };
}

// ── DesktopNetworkPolicyService ──────────────────────────────────────────────────────────────────────────────────

export function originOf(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function wsHostOf(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export class DesktopNetworkPolicyService extends Service {
  static override readonly name = "networkPolicy";
  static readonly inject = ["desktopSettings"] as const;

  /** Origins explicitly authorized for `/api/remote?url=...` proxy calls (never arbitrary localhost). */
  readonly allowedRemoteOrigins = new Set<string>();
  /** Exact MeshCall WebSocket `host:port` endpoints permitted to have `Origin` stripped on upgrade. */
  readonly allowedWsHosts = new Set<string>();
  activeProxyAuth: DesktopProxyAuth | null = null;

  private readonly _settings: DesktopSettingsService;

  constructor(ctx: Context) {
    super(ctx, "networkPolicy");
    this._settings = ctx.desktopSettings;
  }

  effectiveControlUrl(statusServerUrl?: string | null): string {
    return this._settings.get().controlUrl || statusServerUrl || "";
  }

  isAllowedRemoteOrigin(
    origin: string,
    parsed: URL,
    statusServerUrl?: string | null,
  ): boolean {
    const configuredControlOrigin = originOf(this._settings.get().controlUrl);
    const statusControlOrigin = originOf(statusServerUrl);
    if (origin === configuredControlOrigin || origin === statusControlOrigin) {
      return true;
    }
    if (!this.allowedRemoteOrigins.has(origin)) {
      return false;
    }
    // Never allow dynamically registered origins to hit loopback/link-local unless explicitly set as controlUrl.
    if (isLoopbackOrLinkLocalHost(parsed.hostname)) {
      return false;
    }
    return true;
  }

  registerAllowedRemoteOrigin(raw: string): void {
    const parsed = (() => {
      try {
        return new URL(raw);
      } catch {
        return null;
      }
    })();
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return;
    if (isLoopbackOrLinkLocalHost(parsed.hostname)) {
      const ctrl = originOf(this._settings.get().controlUrl);
      if (parsed.origin !== ctrl) return;
    }
    this.allowedRemoteOrigins.add(parsed.origin);
  }

  registerAllowedWsEndpoint(raw: string): void {
    const host = wsHostOf(raw);
    if (host) this.allowedWsHosts.add(host);
  }

  isAllowedMeshWsUrl(rawUrl: string, localRouterUrl?: string | null): boolean {
    const target = wsHostOf(rawUrl);
    if (!target) return false;
    const localRouter = wsHostOf(localRouterUrl);
    if (localRouter && target === localRouter) return true;
    return this.allowedWsHosts.has(target);
  }

  clearAllowlists(): void {
    this.allowedRemoteOrigins.clear();
    this.allowedWsHosts.clear();
  }

  async applyServiceProxy(
    sessions: readonly ElectronProxySessionLike[],
    nextSettings: Pick<
      DesktopSettings,
      "serviceProxyMode" | "serviceProxyUrl" | "serviceProxyNoProxy"
    > = this._settings.get(),
  ): Promise<void> {
    const plan = await applyDesktopServiceProxy(nextSettings, sessions);
    this.activeProxyAuth = plan.proxyAuth;
  }
}

// ── DesktopConnectorService ──────────────────────────────────────────────────────────────────────────────────────

export type DesktopConnectorServiceConfig = Omit<
  ConnectorSupervisorOptions,
  | "cordisContext"
  | "getHostUpdateState"
  | "onHostUpdateCommand"
  | "onConflict"
  | "onPairingApprovalNeeded"
  | "onPairingLockout"
  | "onQuitRequested"
>;

export class DesktopConnectorService extends Service {
  static override readonly name = "connector";
  static readonly inject = ["desktopBus"] as const;

  readonly supervisor: ConnectorSupervisor;
  private readonly _bus: DesktopBusService;
  private _latestRemoteUpdateState: DeviceRemoteUpdateState | null = null;
  private _stopped = false;
  private _stopPromise: Promise<void> | null = null;

  constructor(ctx: Context, config: DesktopConnectorServiceConfig) {
    super(ctx, "connector");
    this._bus = ctx.desktopBus;

    this.supervisor = new ConnectorSupervisor({
      ...config,
      cordisContext: ctx,
      getHostUpdateState: () => this._latestRemoteUpdateState,
      onHostUpdateCommand: (cmd) => {
        this._bus.emit("connector:host_update_command", cmd);
      },
      onConflict: (conflict) => {
        this._bus.emit("connector:conflict", conflict);
      },
      onPairingApprovalNeeded: (pairing) => {
        this._bus.emit("connector:pairing_approval_needed", pairing);
      },
      onPairingLockout: (event) => {
        this._bus.emit("connector:pairing_lockout", event);
      },
      onQuitRequested: () => {
        this._bus.emit("connector:quit_requested");
      },
    });
  }

  [Service.init]() {
    const onState = (state: ReturnType<ConnectorSupervisor["getState"]>) => {
      this._bus.emit("connector:state", state);
    };
    const onLocalConnection = (conn: ReturnType<ConnectorSupervisor["getState"]>["localConnection"]) => {
      this._bus.emit("connector:local_connection", conn);
    };
    const onPairingEvent = (event: Parameters<DesktopBusService["emit"]>[1]) => {
      this._bus.emit(
        "connector:pairing_event",
        event as Parameters<DesktopBusService["emit"] & ((e: "connector:pairing_event", p: never) => void)>[1],
      );
    };

    this.supervisor.on("state", onState);
    this.supervisor.on("localConnection", onLocalConnection);
    this.supervisor.on("pairingEvent", onPairingEvent);

    // Keep Connector's cached remote update state in sync whenever updates emit state on desktopBus.
    const unsubUpdate = this._bus.on("update:state", (updateState) => {
      const mapped = toDeviceRemoteUpdateState(updateState);
      this._latestRemoteUpdateState = mapped;
      this.supervisor.reportHostUpdateState(mapped);
    });

    const unsubResume = this._bus.on("system:resume", () => {
      this.supervisor.checkTunnelFreshness();
    });

    return async () => {
      unsubUpdate();
      unsubResume();
      this.supervisor.off("state", onState);
      this.supervisor.off("localConnection", onLocalConnection);
      this.supervisor.off("pairingEvent", onPairingEvent);
      await this.stopForQuitOnce();
    };
  }

  get isStoppedForQuit(): boolean {
    return this._stopped;
  }

  /** Idempotently stops the supervisor once (shared between update quit-and-install and normal app quit). */
  async stopForQuitOnce(): Promise<void> {
    if (this._stopped) {
      if (this._stopPromise) await this._stopPromise.catch(() => undefined);
      return;
    }
    this._stopped = true;
    const stopPromise = this.supervisor.stopForQuit().catch(() => undefined);
    this._stopPromise = stopPromise;
    try {
      await stopPromise;
    } finally {
      if (this._stopPromise === stopPromise) {
        this._stopPromise = null;
      }
    }
  }

  /** Resumes the supervisor after a failed quit-and-install attempt. */
  async resumeAfterFailedQuitInstall(): Promise<void> {
    if (this._stopPromise) {
      await this._stopPromise.catch(() => undefined);
    }
    if (this._stopped) {
      this._stopped = false;
      void this.supervisor.start().catch(() => undefined);
    }
  }
}

// ── DesktopUpdatesService ────────────────────────────────────────────────────────────────────────────────────────

export type DesktopUpdatesServiceConfig = Omit<DesktopUpdateServiceOptions, "onState"> & {
  /** Optional extra callback invoked after publishing `update:state` on `desktopBus`. */
  onState?: (state: DesktopUpdateState) => void;
};

export class DesktopUpdatesService extends Service {
  static override readonly name = "updates";
  static readonly inject = ["desktopBus", "connector"] as const;

  readonly service: DesktopUpdateService;
  private readonly _bus: DesktopBusService;

  constructor(ctx: Context, config: DesktopUpdatesServiceConfig) {
    super(ctx, "updates");
    this._bus = ctx.desktopBus;
    const extraOnState = config.onState;

    this.service = new DesktopUpdateService({
      ...config,
      onState: (state: DesktopUpdateState) => {
        this._bus.emit("update:state", state);
        extraOnState?.(state);
      },
    });
  }

  [Service.init]() {
    // Publish initial snapshot immediately so connector knows remote-update capability right away.
    this._bus.emit("update:state", this.service.getState());

    const unsubCommand = this._bus.on("connector:host_update_command", (cmd) => {
      if (cmd.action === "check") {
        void this.service.check({ manual: true, silent: true });
      } else if (cmd.action === "start") {
        void this.service.startRemoteUpdate();
      } else if (cmd.action === "cancel") {
        this.service.cancel();
      } else if (cmd.action === "install") {
        void this.service.install({ silent: true });
      }
    });

    const unsubResume = this._bus.on("system:resume", () => {
      void this.service.checkNowIfOverdue();
    });

    return () => {
      unsubCommand();
      unsubResume();
      if (this.service.getState().status !== "installing") {
        this.service.dispose();
      }
    };
  }
}

declare module "cordis" {
  interface Context {
    desktopSettings: DesktopSettingsService;
    networkPolicy: DesktopNetworkPolicyService;
    connector: DesktopConnectorService;
    updates: DesktopUpdatesService;
  }
}
