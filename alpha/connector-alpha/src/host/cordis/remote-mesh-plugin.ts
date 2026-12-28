/**
 * `RemoteMeshService` & its 4 reactive dependent plugins:
 *  - `PresencePlugin`          (`inject: ["remoteMesh", "hostBus"]`)
 *  - `PushDispatcherPlugin`    (`inject: ["hostBus"]` + `ctx.inject(["remoteMesh"])`)
 *  - `RemoteLinkMonitorPlugin` (`inject: ["remoteMesh", "hostBus"]`)
 *  - `CloudAppearanceSyncPlugin` (`inject: ["remoteMesh", "hostBus"]`)
 *
 * Mounting `RemoteMeshService` activates the entire remote cloud subsystem.
 * Disposing `RemoteMeshService` guarantees Cordis unloads Presence, LinkMonitor,
 * Push remote context, and CloudAppearanceSync FIRST, then closes `RunningServer`
 * and `Mesh` — eliminating `#remoteGeneration` / `#remoteLinkMonitor` races.
 */

import { Context, Service, type Disposable } from "cordis";
import { Mesh, Router, type MountOptions, type RunningServer } from "meshcall";

import { orchesCliOnPath } from "../../cli/orches-installer.js";
import type { AppChannel } from "../../common/channel.js";
import type { DeviceMode } from "../../contracts/timeline-types.js";
import { devicePlatform } from "../../runtime/device/device-ops.js";
import type { MultiAgentAapHub } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { DeviceGate } from "../../security/device-gate.js";
import type { DeviceAdminService } from "../../services/device-admin-service.js";
import type { ProfileRecord, StateDb } from "../../storage/state-db.js";

export type ActiveProfileBinding = NonNullable<ProfileRecord["binding"]>;
import {
  ChatActivityReporter,
  DEFAULT_CHAT_TRACKED_REFRESH_INTERVAL_MS,
} from "../chat-activity-reporter.js";
import {
  CONTROL_SERVICE,
  PresenceLoop,
  type CloudClient,
  type PresenceSnapshot,
  type RouterTokenEntry,
} from "../cloud-client.js";
import { SessionPushDispatcher } from "../push-notify.js";
import "./host-bus.js";

export interface RemoteMeshServiceConfig {
  readonly profile: ProfileRecord;
  readonly binding: ActiveProfileBinding;
  readonly initialTokens: RouterTokenEntry[];
  readonly getCachedRouterToken: () => { token: string; expiresAtMs: number } | null;
  readonly fetchLatestRouterTokens: () => Promise<RouterTokenEntry[]>;
  readonly isRevokedCredentialsError: (err: unknown) => boolean;
  readonly onRevoked: (profileId: string) => void;
  readonly buildRemoteMesh?: (
    entry: RouterTokenEntry,
    credentials: { token: () => Promise<string> },
  ) => Mesh;
  readonly deviceAdminService: DeviceAdminService;
  readonly businessServices: readonly object[];
  readonly gate: DeviceGate;
}

export class RemoteMeshService extends Service {
  static readonly name = "remoteMesh";
  static readonly inject = ["hostBus"] as const;

  readonly profile: ProfileRecord;
  readonly binding: ActiveProfileBinding;
  readonly initialTokens: RouterTokenEntry[];

  private readonly config: RemoteMeshServiceConfig;
  private _mesh: Mesh | null = null;
  private _serving: RunningServer | null = null;
  private _currentToken: string | null = null;

  constructor(ctx: Context, config: RemoteMeshServiceConfig) {
    super(ctx, "remoteMesh");
    this.config = config;
    this.profile = config.profile;
    this.binding = config.binding;
    this.initialTokens = config.initialTokens;
    this._currentToken = config.initialTokens[0]?.token ?? null;
  }

  get mesh(): Mesh | null {
    return this._mesh;
  }

  get serving(): RunningServer | null {
    return this._serving;
  }

  get currentToken(): string | null {
    return this._currentToken;
  }

  get isRouterConnected(): boolean {
    if (this._serving === null) return false;
    const server = (this._serving as { server?: { routerConnected?: boolean } }).server;
    if (typeof server?.routerConnected === "boolean") {
      return server.routerConnected;
    }
    return true;
  }

  async [Service.init](): Promise<Disposable<Promise<void>>> {
    const cfg = this.config;
    const entry = cfg.initialTokens[0]!;
    // Consume the prefetched token once for the initial dial. Every subsequent
    // invocation happens on reconnect (router restart, close 4401, network drop),
    // so always request a brand-new token instead of replaying a dead cached token.
    let initialTokenPending = true;
    const credentials = {
      token: async () => {
        if (initialTokenPending) {
          initialTokenPending = false;
          const cached = cfg.getCachedRouterToken();
          if (cached && cached.expiresAtMs - Date.now() > 30_000) {
            this._currentToken = cached.token;
            return cached.token;
          }
        }
        try {
          const fresh = await cfg.fetchLatestRouterTokens();
          if (!this.ctx.fiber.signal.aborted) {
            this.ctx.hostBus.emit("remote:tokens_refreshed", fresh);
          }
          this._currentToken = fresh[0]!.token;
          return fresh[0]!.token;
        } catch (err) {
          if (!this.ctx.fiber.signal.aborted && cfg.isRevokedCredentialsError(err)) {
            cfg.onRevoked(cfg.profile.profileId);
          }
          throw err;
        }
      },
    };

    const mesh = cfg.buildRemoteMesh
      ? cfg.buildRemoteMesh(entry, credentials)
      : new Mesh(new Router(entry.router_url), { token: credentials.token });

    const common = {
      instanceId: cfg.binding.deviceId,
      accessLog: false,
      strict: true,
      interceptors: [cfg.gate.createRemoteInterceptor()],
    };
    mesh.mount(cfg.deviceAdminService, common);
    const businessMount: MountOptions = {
      ...common,
      acceptTunnels: true,
      onTunnelClosed: (closed) => {
        cfg.gate.closeTunnel(closed.tunnelId, closed.reason);
      },
      ...(cfg.binding.mode === "encrypted"
        ? {
            requireE2E: true,
            requireE2EPeer: true,
            e2ePrivateKey: cfg.binding.e2ePrivateKey,
            authorizeE2EPeer: (peer: Parameters<DeviceGate["authorizeE2EPeer"]>[0]) =>
              cfg.gate.authorizeE2EPeer(peer),
          }
        : {}),
    };
    mesh.mount(...cfg.businessServices, businessMount);

    let serving: RunningServer;
    try {
      serving = await mesh.startServing({
        instanceId: cfg.binding.deviceId,
        accessLog: false,
        strict: true,
      });
    } catch (serveErr) {
      await mesh.close().catch(() => undefined);
      throw serveErr;
    }

    if (this.ctx.fiber.signal.aborted) {
      await serving.close({ drain: false }).catch(() => undefined);
      await mesh.close().catch(() => undefined);
      return async () => undefined;
    }

    this._mesh = mesh;
    this._serving = serving;

    return async () => {
      const srv = this._serving;
      const m = this._mesh;
      this._serving = null;
      this._mesh = null;
      await srv?.close({ drain: false }).catch(() => undefined);
      await m?.close().catch(() => undefined);
      if (srv || m) {
        this.ctx.hostBus.emit("status:changed");
      }
    };
  }
}

// ---------------------------------------------------------------------------
// Dependent plugin 1: PresenceLoop (activates automatically with RemoteMesh)
// ---------------------------------------------------------------------------

export interface PresencePluginConfig {
  readonly channel: AppChannel;
  readonly connectorVersion: string;
  readonly stateDb: StateDb;
  readonly hub: MultiAgentAapHub;
  readonly getMode: (fallback: DeviceMode) => DeviceMode;
  readonly fetchLatestRouterTokens: () => Promise<RouterTokenEntry[]>;
  readonly onRevoked: (profileId: string) => void;
  readonly presenceIntervalMs?: number;
  readonly log: (level: "info" | "warn", message: string) => void;
}

export const PresencePlugin = {
  name: "remote-presence",
  inject: ["remoteMesh", "hostBus"] as const,
  apply(ctx: Context, config: PresencePluginConfig) {
    const { profile, binding, initialTokens } = ctx.remoteMesh;
    const presence = new PresenceLoop({
      probeOrchesCli: () => orchesCliOnPath({ channel: config.channel }),
      deviceId: binding.deviceId,
      platform: devicePlatform(),
      connectorVersion: config.connectorVersion,
      getMode: () => config.getMode(binding.mode),
      getColor: () =>
        config.stateDb.getPendingCloudAppearanceSync().color
          ? config.stateDb.getSettings().deviceColor
          : null,
      shouldClearColor: () =>
        config.stateDb.getPendingCloudAppearanceSync().color &&
        config.stateDb.getSettings().deviceColor === null,
      e2ePublicKey: binding.e2ePublicKey,
      getSnapshot: (): PresenceSnapshot => {
        const sessions = config.stateDb.listSessionsMeta({
          excludeHidden: true,
          limit: 50,
        });
        return {
          summary: config.hub.getPresenceSummary(),
          projects: config.stateDb
            .listProjects()
            .map((p) => ({ id: p.id, cwd: p.cwd, name: p.name, updated_at: p.updated_at })),
          sessions: sessions.map((s) => ({
            id: s.id,
            agent_id: s.agent_id,
            cwd: s.cwd,
            title: s.title,
            pinned: s.pinned,
            archived: s.archived,
            updated_at: s.updated_at,
          })),
        } as PresenceSnapshot;
      },
      tokens: initialTokens,
      refreshTokens: config.fetchLatestRouterTokens,
      onRevoked: () => {
        if (!ctx.fiber.signal.aborted) {
          config.onRevoked(profile.profileId);
        }
      },
      ...(config.presenceIntervalMs !== undefined ? { intervalMs: config.presenceIntervalMs } : {}),
      log: config.log,
    });

    presence.start();
    ctx.hostBus.on("device:orches_checked", () => { void presence.refreshOrchesCli(); });

    ctx.hostBus.on("settings:changed", () => presence.reportNow());
    ctx.hostBus.on("projects:changed", () => presence.reportNow());
    ctx.hostBus.on("hub:runtime_changed", () => presence.reportNow());
    ctx.hostBus.on("attention", () => presence.reportNow());
    ctx.hostBus.on("remote:link_restored", () => presence.reportNow());
    ctx.hostBus.on("remote:tokens_refreshed", (tokens) => presence.updateTokens(tokens));

    return async () => {
      await presence.stop().catch(() => undefined);
    };
  },
};

// ---------------------------------------------------------------------------
// Dependent plugin 2: SessionPushDispatcher (preserves dedup across reconnects,
// binds delivery context & connection-state reset strictly to `remoteMesh`)
// ---------------------------------------------------------------------------

export interface PushDispatcherPluginConfig {
  readonly cooldownMs: number;
  readonly timeoutMs: number;
  readonly getDeviceName: () => string;
  readonly log: (level: "info" | "warn", message: string) => void;
}

export const PushDispatcherPlugin = {
  name: "remote-push-dispatcher",
  inject: ["hostBus"] as const,
  apply(ctx: Context, config: PushDispatcherPluginConfig) {
    let activeRemote: RemoteMeshService | null = null;

    const dispatcher = new SessionPushDispatcher({
      controlService: CONTROL_SERVICE,
      getContext: () => {
        const remote = activeRemote;
        if (!remote || !remote.mesh || !remote.isRouterConnected) return null;
        return {
          deviceId: remote.binding.deviceId,
          deviceSalt: remote.binding.deviceSecret || remote.binding.deviceId,
          mode: remote.binding.mode,
          deviceName: config.getDeviceName(),
          mesh: remote.mesh,
        };
      },
      onAttentionEvent: () => ctx.hostBus.emit("attention"),
      cooldownMs: config.cooldownMs,
      timeoutMs: config.timeoutMs,
      log: config.log,
    });

    ctx.hostBus.on("session:notification", (event) => {
      dispatcher.enqueue(event);
    });

    // Attach to `remoteMesh` whenever online; automatically reset connection
    // capability flags when `remoteMesh` unloads while preserving `event_id` dedup.
    ctx.inject(["remoteMesh"], (remoteCtx) => {
      activeRemote = remoteCtx.remoteMesh;
      return () => {
        activeRemote = null;
        dispatcher.resetConnectionState();
      };
    });
  },
};

// ---------------------------------------------------------------------------
// Dependent plugin 2b: ChatActivityReporterPlugin (tracks room-bound sessions
// in normal mode and reports content-free AA 1v1 private-chat notices)
// ---------------------------------------------------------------------------

export interface ChatActivityReporterPluginConfig {
  readonly refreshIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly onPermissionDeniedRefresh?: (failedToken: string) => Promise<boolean>;
  readonly log: (level: "debug" | "info" | "warn", message: string) => void;
}

export const ChatActivityReporterPlugin = {
  name: "remote-chat-activity-reporter",
  inject: ["hostBus"] as const,
  apply(ctx: Context, config: ChatActivityReporterPluginConfig) {
    let activeRemote: RemoteMeshService | null = null;

    const reporter = new ChatActivityReporter({
      getContext: () => {
        const remote = activeRemote;
        if (!remote || !remote.mesh || !remote.isRouterConnected) return null;
        return {
          deviceId: remote.binding.deviceId,
          mode: remote.binding.mode,
          mesh: remote.mesh,
          routerToken: remote.currentToken,
        };
      },
      ...(config.onPermissionDeniedRefresh
        ? { onPermissionDeniedRefresh: config.onPermissionDeniedRefresh }
        : {}),
      refreshIntervalMs: config.refreshIntervalMs ?? DEFAULT_CHAT_TRACKED_REFRESH_INTERVAL_MS,
      ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
      log: config.log,
    });

    ctx.hostBus.on("remote:link_lost", () => reporter.onDisconnected());
    ctx.hostBus.on("session:send_accepted", (event) => {
      reporter.handleSessionSendAccepted(event);
    });
    ctx.hostBus.on("remote:link_restored", () => {
      reporter.onConnected();
    });

    ctx.inject(["remoteMesh"], (remoteCtx) => {
      activeRemote = remoteCtx.remoteMesh;
      reporter.onConnected();
      return () => {
        activeRemote = null;
        reporter.onDisconnected();
      };
    });

    return async () => {
      activeRemote = null;
      reporter.dispose();
      await reporter.drain().catch(() => undefined);
    };
  },
};

// ---------------------------------------------------------------------------
// Dependent plugin 3: RemoteLinkMonitor (auto-clears timer on unload)
// ---------------------------------------------------------------------------

export interface RemoteLinkMonitorPluginConfig {
  readonly intervalMs: number;
  readonly onLinkLost: () => void;
  readonly onLinkRestored: () => void;
  readonly isCurrentlyOnline: () => boolean;
}

export const RemoteLinkMonitorPlugin = {
  name: "remote-link-monitor",
  inject: ["remoteMesh", "hostBus"] as const,
  apply(ctx: Context, config: RemoteLinkMonitorPluginConfig) {
    if (config.intervalMs <= 0) return;

    const timer = setInterval(() => {
      if (ctx.fiber.signal.aborted) return;
      const connected = ctx.remoteMesh.isRouterConnected;
      if (!connected && config.isCurrentlyOnline()) {
        config.onLinkLost();
        ctx.hostBus.emit("remote:link_lost");
      } else if (connected && !config.isCurrentlyOnline()) {
        config.onLinkRestored();
        ctx.hostBus.emit("remote:link_restored");
      }
    }, config.intervalMs);
    timer.unref();

    return () => {
      clearInterval(timer);
    };
  },
};

// ---------------------------------------------------------------------------
// Dependent plugin 4: CloudAppearanceSync (coalesced sync on connect/restore/edit)
// ---------------------------------------------------------------------------

export interface CloudAppearanceSyncPluginConfig {
  readonly stateDb: StateDb;
  readonly cloud: CloudClient;
  readonly getActiveProfile: () => ProfileRecord | null;
  readonly getDeviceName: () => string;
  readonly freshAuth: (profile: ProfileRecord) => Promise<ProfileRecord>;
  readonly log: (level: "info" | "warn", message: string) => void;
}

export const CloudAppearanceSyncPlugin = {
  name: "cloud-appearance-sync",
  inject: ["hostBus"] as const,
  apply(ctx: Context, config: CloudAppearanceSyncPluginConfig) {
    let requested = false;
    let inFlight: Promise<void> | null = null;

    const syncNow = (): Promise<void> => {
      requested = true;
      if (inFlight) return inFlight;

      const run = (async () => {
        while (requested && !ctx.fiber.signal.aborted) {
          requested = false;
          const profile = config.getActiveProfile();
          const binding = profile?.binding;
          if (!profile?.auth || !binding?.enrollOnline) return;
          const pending = config.stateDb.getPendingCloudAppearanceSync();
          if (!pending.name && !pending.color) return;

          const targetName = pending.name ? config.getDeviceName() : undefined;
          const targetColor = pending.color ? config.stateDb.getSettings().deviceColor : undefined;
          try {
            const fresh = await config.freshAuth(profile);
            const accessToken = fresh.auth?.accessToken;
            if (!accessToken || ctx.fiber.signal.aborted) return;
            await config.cloud.updateDevice(profile.serverUrl, accessToken, binding.deviceId, {
              ...(pending.name && targetName ? { name: targetName } : {}),
              ...(pending.color
                ? targetColor
                  ? { color: targetColor }
                  : { clearColor: true }
                : {}),
            });
            if (ctx.fiber.signal.aborted) return;

            const clearFields: { name?: boolean; color?: boolean } = {};
            if (pending.name && config.getDeviceName() === targetName) {
              clearFields.name = true;
            }
            if (pending.color && config.stateDb.getSettings().deviceColor === targetColor) {
              clearFields.color = true;
            }
            if (clearFields.name || clearFields.color) {
              config.stateDb.clearPendingCloudAppearanceSync(clearFields);
            }
            const stillPending = config.stateDb.getPendingCloudAppearanceSync();
            if (stillPending.name || stillPending.color) {
              requested = true;
            }
          } catch (error) {
            config.log("warn", `device appearance sync failed: ${String(error)}`);
            return;
          }
        }
      })().finally(() => {
        inFlight = null;
      });

      inFlight = run;
      if (ctx.fiber.isLive) {
        void ctx.fiber.task(() => run.catch(() => undefined));
      }
      return run;
    };

    // Whenever RemoteMesh comes online, flush any pending appearance edits.
    ctx.inject(["remoteMesh"], () => {
      const pending = config.stateDb.getPendingCloudAppearanceSync();
      if (pending.name || pending.color) {
        void syncNow();
      }
    });

    ctx.hostBus.on("remote:link_restored", () => {
      const pending = config.stateDb.getPendingCloudAppearanceSync();
      if (pending.name || pending.color) {
        void syncNow();
      }
    });

    ctx.hostBus.on("settings:changed", (changed) => {
      if (changed.skipCloudAppearanceSync) return;
      if (changed.deviceNameChanged || changed.deviceColorChanged) {
        void syncNow();
      }
    });
  },
};

declare module "cordis" {
  interface Context {
    remoteMesh: RemoteMeshService;
  }
}
