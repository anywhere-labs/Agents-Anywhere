/**
 * Cordis v4 + `meshcall/cordis` LocalAdmin session & background watch Fibers.
 *
 * Each active connection (`managed` or `attached`) mounts one isolated Cordis session Fiber
 * owning:
 *   - `MeshCallClientService` (Router + admin token connection, closed on Fiber dispose)
 *   - `LocalAdminRpcPlugin` (generated `ctx.rpc.localAdmin`, Fiber-scoped cancellation)
 *   - `StatusWatchPlugin` (`watch_status` streaming loop)
 *   - `PairingsWatchPlugin` (`watch_pairings` streaming loop)
 *   - `HostUpdateBridgePlugin` (`watch_host_update_commands` + throttled `report_host_update_state`)
 *   - `TunnelRefreshPlugin` (monotonic-safe wall-clock local tunnel refresh timer)
 *   - `LoginWatchPlugin` (replaceable `login_watch` child Fiber)
 *
 * Disposing the session Fiber atomically tears down every stream, timer, and the Mesh client.
 */

import { setTimeout as delay } from "node:timers/promises";

import type { Context, Fiber } from "cordis";
import { Router } from "meshcall";
import {
  isolateServices,
  MeshCallClientService,
  type CordisRpcClient,
} from "meshcall/cordis";

import type {
  DeviceRemoteUpdateState,
  LocalAdminClient,
  LocalAdminHostUpdateCommand,
  LocalAdminPairingEvent,
  LocalAdminStatus,
} from "../../../generated/local-admin.js";
import { LocalAdminRpcPlugin } from "../../../generated/local-admin-cordis.js";
import type { DesktopLocalConnection } from "../../shared/bridge.js";

const LOCAL_TUNNEL_REFRESH_MARGIN_MS = 5 * 60_000;
const BACKOFF_INITIAL_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

export interface LocalAdminSessionHooks {
  /** Called for each status update pushed by `watch_status`. */
  onStatus: (status: LocalAdminStatus) => Promise<void> | void;
  /** Called if `watch_status` ends cleanly or errors while in `attached` mode. */
  onAttachedDisconnect: () => void;
  /** Returns true when watch loops should retry with backoff after transient disconnects (`managed` mode). */
  shouldRetryWatches: () => boolean;
  /** Returns true when `watch_host_update_commands` should retry (`managed` or `attached`). */
  shouldRetryHostUpdateWatch: () => boolean;
  /** Called for each event pushed by `watch_pairings`. */
  onPairingEvent: (event: LocalAdminPairingEvent) => void;
  /** Optional supplier for Desktop's initial remote update state. */
  getHostUpdateState?: () => DeviceRemoteUpdateState | null;
  /** Optional callback for remote Desktop update commands (`check` | `start` | `cancel` | `install`). */
  onHostUpdateCommand?: (command: LocalAdminHostUpdateCommand) => void | Promise<void>;
  /** Refreshes `local_tunnel` credential when expiring soon or after sleep/wake. */
  onRefreshTunnel: () => Promise<DesktopLocalConnection>;
  /** Reads the currently active `DesktopLocalConnection` snapshot for wall-clock expiry checks. */
  getLocalConnection: () => DesktopLocalConnection | null;
}

// ── Child Watch & Timer Cordis Plugins ───────────────────────────────────────────────────────────────────────────

function StatusWatchPlugin(
  ctx: Context,
  config: Pick<
    LocalAdminSessionHooks,
    "onStatus" | "onAttachedDisconnect" | "shouldRetryWatches"
  >,
): void {
  const signal = ctx.fiber.signal;
  void (async () => {
    let retryAttempt = 0;
    while (!signal.aborted) {
      let receivedAny = false;
      try {
        for await (const st of ctx.rpc.localAdmin.watch_status()) {
          if (signal.aborted) return;
          receivedAny = true;
          retryAttempt = 0;
          await config.onStatus(st);
          if (signal.aborted) return;
        }
      } catch {
        if (signal.aborted) return;
      }

      if (signal.aborted) return;
      if (!config.shouldRetryWatches()) {
        config.onAttachedDisconnect();
        return;
      }

      retryAttempt = receivedAny ? 1 : retryAttempt + 1;
      const backoffMs = Math.min(15_000, 1_000 * 2 ** Math.min(retryAttempt - 1, 4));
      await delay(backoffMs, undefined, { signal }).catch(() => undefined);
    }
  })();
}
StatusWatchPlugin.inject = ["rpc:localAdmin"] as const;

function PairingsWatchPlugin(
  ctx: Context,
  config: Pick<LocalAdminSessionHooks, "onPairingEvent" | "shouldRetryWatches">,
): void {
  const signal = ctx.fiber.signal;
  void (async () => {
    let retryAttempt = 0;
    while (!signal.aborted) {
      let receivedAny = false;
      try {
        for await (const ev of ctx.rpc.localAdmin.watch_pairings()) {
          if (signal.aborted) return;
          receivedAny = true;
          retryAttempt = 0;
          config.onPairingEvent(ev);
        }
      } catch {
        if (signal.aborted) return;
      }

      if (signal.aborted || !config.shouldRetryWatches()) return;
      retryAttempt = receivedAny ? 1 : retryAttempt + 1;
      const backoffMs = Math.min(15_000, 1_000 * 2 ** Math.min(retryAttempt - 1, 4));
      await delay(backoffMs, undefined, { signal }).catch(() => undefined);
    }
  })();
}
PairingsWatchPlugin.inject = ["rpc:localAdmin"] as const;

interface HostUpdateBridgeController {
  report(state: DeviceRemoteUpdateState): void;
}

function HostUpdateBridgePlugin(
  ctx: Context,
  config: {
    getHostUpdateState?: () => DeviceRemoteUpdateState | null;
    onHostUpdateCommand?: (command: LocalAdminHostUpdateCommand) => void | Promise<void>;
    shouldRetryHostUpdateWatch: () => boolean;
    onControllerReady: (controller: HostUpdateBridgeController) => void;
  },
): void {
  const signal = ctx.fiber.signal;
  let throttleTimer: NodeJS.Timeout | null = null;
  let lastSentAtMs = 0;
  let pendingState: DeviceRemoteUpdateState | null = null;
  let lastReportedStatus: DeviceRemoteUpdateState["status"] | null = null;

  const flush = async (): Promise<void> => {
    if (signal.aborted || !pendingState) return;
    const state = pendingState;
    lastSentAtMs = Date.now();
    lastReportedStatus = state.status;
    try {
      await ctx.rpc.localAdmin.report_host_update_state(state);
    } catch {
      // Best-effort sync (e.g. older attached connector or transient reconnect).
    }
  };

  const controller: HostUpdateBridgeController = {
    report(state: DeviceRemoteUpdateState): void {
      if (signal.aborted) return;
      pendingState = { ...state };
      const statusChanged = lastReportedStatus !== state.status;
      const now = Date.now();
      const minIntervalMs = state.status === "downloading" ? 250 : 0;
      const elapsed = now - lastSentAtMs;

      if (statusChanged || elapsed >= minIntervalMs) {
        if (throttleTimer) {
          clearTimeout(throttleTimer);
          throttleTimer = null;
        }
        void flush();
        return;
      }

      if (!throttleTimer) {
        throttleTimer = setTimeout(() => {
          throttleTimer = null;
          void flush();
        }, Math.max(20, minIntervalMs - elapsed));
        throttleTimer.unref();
      }
    },
  };

  ctx.effect(() => {
    return () => {
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
    };
  }, "hostUpdateBridge.throttleTimer");

  config.onControllerReady(controller);

  if (!config.getHostUpdateState && !config.onHostUpdateCommand) return;

  void (async () => {
    let retryAttempt = 0;
    while (!signal.aborted) {
      let receivedAny = false;
      try {
        const stream = ctx.rpc.localAdmin.watch_host_update_commands();
        // Push initial host update state right after opening the command stream so Connector
        // marks this device as remote-update capable immediately.
        const initialState = config.getHostUpdateState?.();
        if (initialState && !signal.aborted) {
          pendingState = { ...initialState };
          lastReportedStatus = null;
          void flush();
        }
        for await (const cmd of stream) {
          if (signal.aborted) return;
          receivedAny = true;
          retryAttempt = 0;
          void Promise.resolve(config.onHostUpdateCommand?.(cmd)).catch(() => undefined);
        }
      } catch {
        if (signal.aborted) return;
      }

      if (signal.aborted || !config.shouldRetryHostUpdateWatch()) return;
      retryAttempt = receivedAny ? 1 : retryAttempt + 1;
      const backoffMs = Math.min(15_000, 1_000 * 2 ** Math.min(retryAttempt - 1, 4));
      await delay(backoffMs, undefined, { signal }).catch(() => undefined);
    }
  })();
}
HostUpdateBridgePlugin.inject = ["rpc:localAdmin"] as const;

interface TunnelRefreshController {
  schedule(conn: DesktopLocalConnection | null): void;
  checkFreshness(): void;
}

function TunnelRefreshPlugin(
  ctx: Context,
  config: {
    getLocalConnection: () => DesktopLocalConnection | null;
    onRefreshTunnel: () => Promise<DesktopLocalConnection>;
    onControllerReady: (controller: TunnelRefreshController) => void;
  },
): void {
  const signal = ctx.fiber.signal;
  let refreshTimer: NodeJS.Timeout | null = null;
  let retryAttempts = 0;

  const clearTimer = (): void => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  };

  const schedule = (conn: DesktopLocalConnection | null): void => {
    clearTimer();
    if (!conn || signal.aborted) return;
    const targetWallMs = Date.parse(conn.expiresAt) - LOCAL_TUNNEL_REFRESH_MARGIN_MS;
    const msUntilRefresh = Math.max(10_000, targetWallMs - Date.now());
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      if (signal.aborted) return;
      // Re-check wall clock on timer fire (setTimeout is monotonic; OS sleep/clock skew can fire early).
      const remaining = targetWallMs - Date.now();
      if (remaining > 1_000) {
        schedule(config.getLocalConnection());
        return;
      }
      void config
        .onRefreshTunnel()
        .then((nextConn) => {
          retryAttempts = 0;
          if (!signal.aborted) schedule(nextConn);
        })
        .catch(() => {
          if (signal.aborted) return;
          retryAttempts += 1;
          const retryMs = Math.min(
            BACKOFF_MAX_MS,
            BACKOFF_INITIAL_MS * 2 ** Math.min(retryAttempts - 1, 5),
          );
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            if (!signal.aborted) schedule(config.getLocalConnection());
          }, retryMs);
          refreshTimer.unref();
        });
    }, Math.min(msUntilRefresh, 2_147_000_000));
    refreshTimer.unref();
  };

  const checkFreshness = (): void => {
    const conn = config.getLocalConnection();
    if (signal.aborted || !conn) return;
    const targetWallMs = Date.parse(conn.expiresAt) - LOCAL_TUNNEL_REFRESH_MARGIN_MS;
    if (!Number.isFinite(targetWallMs) || Date.now() >= targetWallMs) {
      void config
        .onRefreshTunnel()
        .then((nextConn) => {
          retryAttempts = 0;
          if (!signal.aborted) schedule(nextConn);
        })
        .catch(() => {
          if (!signal.aborted) schedule(config.getLocalConnection());
        });
    } else {
      schedule(conn);
    }
  };

  ctx.effect(() => clearTimer, "tunnelRefresh.timer");
  config.onControllerReady({ schedule, checkFreshness });
  schedule(config.getLocalConnection());
}
TunnelRefreshPlugin.inject = ["rpc:localAdmin"] as const;

function LoginWatchPlugin(
  ctx: Context,
  config: { onApproved: (status: LocalAdminStatus) => void },
): void {
  const signal = ctx.fiber.signal;
  void (async () => {
    try {
      for await (const state of ctx.rpc.localAdmin.login_watch()) {
        if (signal.aborted) return;
        if (state.status === "approved") {
          const fresh = await ctx.rpc.localAdmin.status().catch(() => null);
          if (fresh && !signal.aborted) {
            config.onApproved(fresh);
          }
          return;
        }
        if (state.status === "denied" || state.status === "expired" || state.status === "none") {
          return;
        }
      }
    } catch {
      // ignore cancel/close
    }
  })();
}
LoginWatchPlugin.inject = ["rpc:localAdmin"] as const;

// ── Active LocalAdmin Session Handle ─────────────────────────────────────────────────────────────────────────────

export interface ActiveLocalAdminSession {
  readonly fiber: Fiber;
  readonly ctx: Context;
  readonly admin: CordisRpcClient<LocalAdminClient>;
  startBackgroundPlugins(hooks: LocalAdminSessionHooks): Promise<void>;
  reportHostUpdateState(state: DeviceRemoteUpdateState): void;
  scheduleTunnelRefresh(conn: DesktopLocalConnection | null): void;
  checkTunnelFreshness(): void;
  startLoginWatch(onApproved: (status: LocalAdminStatus) => void): void;
  cancelLoginWatch(): void;
  dispose(): Promise<void>;
}

/**
 * Opens an isolated Cordis v4 LocalAdmin RPC session (`MeshCallClientService` + `LocalAdminRpcPlugin`).
 * If connecting fails, the session Fiber is automatically disposed and the underlying error is rethrown.
 */
export async function createLocalAdminSession(
  parentCtx: Context,
  config: { routerUrl: string; adminToken: string },
): Promise<ActiveLocalAdminSession> {
  const isolated = isolateServices(parentCtx, ["meshcallClient", "rpc:localAdmin"]);

  let sessionCtx!: Context;
  let adminCtx!: Context;
  const fiber = isolated.use(async (ctx) => {
    sessionCtx = ctx;
    await ctx.use(MeshCallClientService, {
      router: new Router(config.routerUrl),
      meshOptions: { token: config.adminToken, retry: false },
    });
    await ctx.use(LocalAdminRpcPlugin);
    await ctx.use({
      name: "localAdminAccessor",
      inject: ["rpc:localAdmin"],
      apply(childCtx) {
        adminCtx = childCtx;
      },
    });
  });

  try {
    await fiber;
  } catch (err) {
    await fiber.dispose().catch(() => undefined);
    throw err;
  }

  let hostUpdateController: HostUpdateBridgeController | null = null;
  let tunnelRefreshController: TunnelRefreshController | null = null;
  let loginWatchFiber: Fiber | null = null;
  let disposed = false;

  const session: ActiveLocalAdminSession = {
    fiber,
    ctx: sessionCtx,
    get admin() {
      return adminCtx.rpc.localAdmin;
    },
    async startBackgroundPlugins(hooks: LocalAdminSessionHooks): Promise<void> {
      if (disposed || !fiber.isLive) return;
      await Promise.all([
        sessionCtx.use(StatusWatchPlugin, {
          onStatus: hooks.onStatus,
          onAttachedDisconnect: hooks.onAttachedDisconnect,
          shouldRetryWatches: hooks.shouldRetryWatches,
        }),
        sessionCtx.use(PairingsWatchPlugin, {
          onPairingEvent: hooks.onPairingEvent,
          shouldRetryWatches: hooks.shouldRetryWatches,
        }),
        sessionCtx.use(HostUpdateBridgePlugin, {
          getHostUpdateState: hooks.getHostUpdateState,
          onHostUpdateCommand: hooks.onHostUpdateCommand,
          shouldRetryHostUpdateWatch: hooks.shouldRetryHostUpdateWatch,
          onControllerReady: (ctrl) => {
            hostUpdateController = ctrl;
          },
        }),
        sessionCtx.use(TunnelRefreshPlugin, {
          getLocalConnection: hooks.getLocalConnection,
          onRefreshTunnel: hooks.onRefreshTunnel,
          onControllerReady: (ctrl) => {
            tunnelRefreshController = ctrl;
          },
        }),
      ]);
    },
    reportHostUpdateState(state: DeviceRemoteUpdateState): void {
      if (disposed) return;
      hostUpdateController?.report(state);
    },
    scheduleTunnelRefresh(conn: DesktopLocalConnection | null): void {
      if (disposed) return;
      tunnelRefreshController?.schedule(conn);
    },
    checkTunnelFreshness(): void {
      if (disposed) return;
      tunnelRefreshController?.checkFreshness();
    },
    startLoginWatch(onApproved: (status: LocalAdminStatus) => void): void {
      if (disposed || !fiber.isLive) return;
      const prev = loginWatchFiber;
      loginWatchFiber = null;
      if (prev) void prev.dispose().catch(() => undefined);
      loginWatchFiber = sessionCtx.use(LoginWatchPlugin, { onApproved });
    },
    cancelLoginWatch(): void {
      const prev = loginWatchFiber;
      loginWatchFiber = null;
      if (prev) void prev.dispose().catch(() => undefined);
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      loginWatchFiber = null;
      hostUpdateController = null;
      tunnelRefreshController = null;
      await fiber.dispose().catch(() => undefined);
    },
  };

  return session;
}
