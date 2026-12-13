import {
  PermissionDeniedError,
  UnauthenticatedError,
  type E2EPeer,
  type RpcContext,
  type ServerCallNext,
  type ServerInterceptor,
} from "meshcall";

import {
  CLIENT_PLATFORM_METADATA_KEY,
  mcpForbiddenError,
  parseClientAuthorPlatform,
  runWithCaller,
  type CallerIdentity,
  type ClientAuthorPlatform,
  type MeshSurface,
} from "../common/caller.js";
import {
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
} from "../contracts/timeline-types.js";
import type { ProfileRecord, StateDb } from "../storage/state-db.js";

export const LOCAL_ADMIN_SERVICE = "aa.v3.LocalAdmin";
export const DEVICE_ADMIN_SERVICE = "aa.v3.DeviceAdmin";

export const BUSINESS_SERVICES: ReadonlySet<string> = new Set([
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
  "aa.v3.Agents",
  "aa.v3.Terminals",
  "aa.v3.Device",
  "aa.v3.Logs",
  "aa.v3.Previews",
]);

/** Business services that always reject MCP and control-plane direct calls even in normal mode. */
export const DIRECT_CALL_FORBIDDEN_SERVICES: ReadonlySet<string> = new Set([
  "aa.v3.Agents",
  "aa.v3.Logs",
  "aa.v3.Previews",
]);

/** Read-only `aa.v3.Device` methods permitted for MCP in normal mode. */
export const DEVICE_READ_ONLY_METHODS: ReadonlySet<string> = new Set([
  "info",
  "status",
  "get_settings",
  "list_projects",
  "list_clients",
  "list_paired_clients",
  "fs_list",
  "fs_stat",
  "fs_read",
  "fs_search",
  "git_status",
  "git_diff",
]);

/** Explicit mutating `aa.v3.Device` methods permitted for MCP when `allowMcp` is enabled (never for `control_plane`). */
export const MCP_DEVICE_WRITE_METHODS: ReadonlySet<string> = new Set([
  "fs_write",
  "push_drive_file",
]);

/** Explicit `aa.v3.Terminals` methods permitted for MCP when `allowMcp` is enabled (never for `control_plane`). */
export const MCP_TERMINAL_METHODS: ReadonlySet<string> = new Set([
  "list",
  "create",
  "close",
  "exec_command",
  "read_output",
  "write_input",
]);

/** Read-only summary methods permitted for control-plane fanout in normal mode (even if `allowMcp` is false). */
export const CONTROL_PLANE_SUMMARY_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [AAP_MESHCALL_SESSIONS_SERVICE, new Set(["get_sessions"])],
  [AAP_MESHCALL_AGENTS_SERVICE, new Set(["get_agents"])],
  ["aa.v3.Device", new Set(["info", "list_projects"])],
]);

const NOISE_IK_PROTOCOL = "Noise_IK_25519_AESGCM_SHA256";
const DEFAULT_PROFILE_SCOPE = "__default__";

export interface RevokedPeerEvent {
  profileId: string;
  clientPubKey: string;
  removed: boolean;
}

export type PeerRevokedListener = (event: RevokedPeerEvent) => void;

export interface DeviceGateOptions {
  stateDb: StateDb;
  /** Override active profile lookup (defaults to `stateDb.getActiveProfileId()`). */
  getActiveProfileId?: () => string | null;
  /** Optional custom predicate for distinguishing `local_admin` vs `local_client` on `LocalMesh`. */
  isLocalAdmin?: (ctx: RpcContext) => boolean;
  /** Optional callback invoked on `revokeClient` (e.g. best-effort control-plane tunnel cleanup). */
  onRevokePeer?: (event: RevokedPeerEvent) => void | Promise<void>;
}

function peerScopeKey(profileId: string, clientPubKey: string): string {
  return `${profileId}\0${clientPubKey}`;
}

function createClientRevokedError(): UnauthenticatedError {
  return new UnauthenticatedError("Client access was revoked", {
    retryable: false,
    details: { reason: "client_revoked" },
  });
}

function createE2EPeerRequiredError(
  message = "Authenticated E2E peer is required",
): PermissionDeniedError {
  return new PermissionDeniedError(message, {
    retryable: false,
    details: { reason: "e2e_peer_required" },
  });
}

function isLocalClientPrincipal(principal: string | null): boolean {
  if (!principal) return false;
  return (
    principal === "local_client" ||
    principal.startsWith("local_client:") ||
    principal.startsWith("client:")
  );
}

function isLocalAdminPrincipal(principal: string | null): boolean {
  if (!principal) return false;
  return (
    principal === "local_admin" ||
    principal.startsWith("local_admin:") ||
    principal === "admin" ||
    principal.startsWith("admin:")
  );
}

/**
 * Enforces `LocalMesh` vs `RemoteMesh` physical separation and device security policy
 * per AA v3 architecture spec §1.1, §1.2, and §1.9.
 *
 * - `LocalMesh`: `aa.v3.LocalAdmin` requires local admin credentials (never a tunnel);
 *   the 7 business services (`aap.v1.Agents`, `aap.v1.Sessions`, `aa.v3.{Agents,Terminals,Device,Logs,Previews}`)
 *   are available locally without pairing; `aa.v3.DeviceAdmin` is refused.
 * - `RemoteMesh`:
 *   - `aa.v3.LocalAdmin` is always refused.
 *   - `aa.v3.DeviceAdmin` is allowed only for non-tunnel control-plane callers in both modes.
 *   - Business 7 services:
 *     - `encrypted` mode: requires sealed `Noise_IK` E2E tunnel (`ctx.tunnel?.sealed && ctx.e2e?.peerKey`)
 *       whose `peerKey` is currently present in `StateDb.getPairedClient`. Every in-flight call/stream
 *       is raced against a per-peer revocation signal so `revokeClient` immediately aborts active work.
 *     - `normal` mode: accepts client tunnels; rejects direct non-tunnel calls to `aa.v3.Agents`,
 *       `Logs`, `Previews`, stream-only `Terminals`, and admin `Device` methods with `mcpForbiddenError`;
 *       gates MCP calls (including files, Drive push, one-shot shell, and non-stream terminal ops) on
 *       `binding.allowMcp === true`; permits control-plane read-only summary methods
 *       (`aap.v1.Sessions/get_sessions`, `aap.v1.Agents/get_agents`, `aa.v3.Device/info`, `aa.v3.Device/list_projects`).
 */
export class DeviceGate {
  private readonly stateDb: StateDb;
  private readonly getActiveProfileIdFn: () => string | null;
  private readonly isLocalAdminFn?: (ctx: RpcContext) => boolean;
  private readonly onRevokePeerFn?: (event: RevokedPeerEvent) => void | Promise<void>;

  private readonly callers = new WeakMap<RpcContext, CallerIdentity>();
  private readonly peerControllers = new Map<string, AbortController>();
  private readonly activeCallCounts = new Map<string, number>();
  private readonly revokedPeers = new Set<string>();
  private readonly peerRevokedListeners = new Set<PeerRevokedListener>();

  constructor(options: DeviceGateOptions) {
    this.stateDb = options.stateDb;
    this.getActiveProfileIdFn =
      options.getActiveProfileId ?? (() => this.stateDb.getActiveProfileId());
    this.isLocalAdminFn = options.isLocalAdmin;
    this.onRevokePeerFn = options.onRevokePeer;
  }

  private getActiveProfile(): ProfileRecord | null {
    const profileId = this.getActiveProfileIdFn();
    if (!profileId) return null;
    return this.stateDb.getProfile(profileId);
  }

  private resolveScopeProfileId(profileId?: string): string {
    return profileId ?? this.getActiveProfileIdFn() ?? DEFAULT_PROFILE_SCOPE;
  }

  private getOrCreatePeerController(profileId: string, peerKey: string): AbortController {
    const key = peerScopeKey(profileId, peerKey);
    let controller = this.peerControllers.get(key);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.peerControllers.set(key, controller);
    }
    return controller;
  }

  /**
   * MeshCall `authorizeE2EPeer` hook for `RemoteMesh`.
   * Strictly rejects `Noise_IKpsk2` (any `peer.pairingId`) and `Noise_NK` (`peerKey === null`).
   * Only allows paired `Noise_IK` peers currently present in the active profile's `paired_clients`.
   */
  authorizeE2EPeer(peer: E2EPeer): boolean {
    if (peer.pairingId !== null && peer.pairingId !== undefined && peer.pairingId !== "") {
      return false;
    }
    if (peer.protocol !== NOISE_IK_PROTOCOL) {
      return false;
    }
    if (peer.peerKey === null || peer.peerKey.length === 0) {
      return false;
    }
    if (peer.tunnel && !peer.tunnel.sealed) {
      return false;
    }

    const profile = this.getActiveProfile();
    if (!profile || !profile.binding) {
      return false;
    }

    const paired = this.stateDb.getPairedClient(profile.profileId, peer.peerKey);
    if (!paired) {
      return false;
    }

    this.revokedPeers.delete(peerScopeKey(profile.profileId, peer.peerKey));
    this.stateDb.touchPairedClient(profile.profileId, peer.peerKey);
    return true;
  }

  /**
   * Classifies the caller identity strictly by physical mesh surface (`local` vs `remote`)
   * and router-verified context (`tunnel`, `e2e`, `tokenPrincipal`).
   */
  resolveCaller(surface: MeshSurface, ctx: RpcContext): CallerIdentity {
    const declaredPlatform = parseClientAuthorPlatform(ctx.metadata[CLIENT_PLATFORM_METADATA_KEY]);
    if (surface === "local") {
      const machineId = this.stateDb.getMachineId();
      const clientId = `local:${machineId}`;
      const isAdmin = this.isLocalAdminFn
        ? this.isLocalAdminFn(ctx)
        : ctx.tunnel === null &&
          !isLocalClientPrincipal(ctx.tokenPrincipal) &&
          (isLocalAdminPrincipal(ctx.tokenPrincipal) ||
            ctx.service === LOCAL_ADMIN_SERVICE ||
            ctx.tokenPrincipal === null);
      const localPrincipal = ctx.tunnel?.principal || ctx.tokenPrincipal || "";
      const inferredLocalPlatform: ClientAuthorPlatform | undefined = isAdmin || localPrincipal === "local_client:desktop"
        ? "desktop"
        : localPrincipal === "local_client:web"
          ? "web"
          : localPrincipal === "local_client:cli" || localPrincipal === "local_client"
            ? "cli"
            : undefined;
      const clientPlatform = declaredPlatform ?? inferredLocalPlatform;

      return {
        surface: "local",
        kind: isAdmin ? "local_admin" : "local_client",
        clientId,
        label: isAdmin
          ? "Local Admin"
          : (ctx.tunnel?.principal || ctx.tokenPrincipal || "Local Client"),
        ...(clientPlatform ? { clientPlatform } : {}),
        ...(ctx.tunnel ? { tunnelId: ctx.tunnel.id, tunnelSealed: ctx.tunnel.sealed } : {}),
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
      };
    }

    // surface === "remote"
    if (ctx.tunnel?.sealed === true && ctx.e2e?.peerKey != null && ctx.e2e.peerKey.length > 0) {
      const profile = this.getActiveProfile();
      const paired = profile
        ? this.stateDb.getPairedClient(profile.profileId, ctx.e2e.peerKey)
        : null;
      const clientPlatform = declaredPlatform ?? parseClientAuthorPlatform(paired?.platform);
      return {
        surface: "remote",
        kind: "remote_e2e_client",
        clientId: `e2e:${ctx.e2e.peerKey}`,
        ...(paired ? { label: paired.clientLabel } : {}),
        ...(clientPlatform ? { clientPlatform } : {}),
        e2ePeerKey: ctx.e2e.peerKey,
        tunnelId: ctx.tunnel.id,
        tunnelSealed: true,
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
      };
    }

    if (ctx.tunnel !== null) {
      const principal = ctx.tunnel.principal;
      const clientId = principal.startsWith("principal:") ? principal : `principal:${principal}`;
      return {
        surface: "remote",
        kind: "remote_plain_client",
        clientId,
        label: principal,
        ...(declaredPlatform ? { clientPlatform: declaredPlatform } : {}),
        tunnelId: ctx.tunnel.id,
        tunnelSealed: ctx.tunnel.sealed,
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
      };
    }

    if (ctx.tokenPrincipal?.startsWith("mcp:") || ctx.metadata["aa-caller"] === "mcp") {
      const principal = ctx.tokenPrincipal ?? "mcp";
      const clientPlatform = declaredPlatform ?? "mcp";
      return {
        surface: "remote",
        kind: "mcp",
        clientId: `principal:${principal}`,
        label: principal,
        clientPlatform,
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
      };
    }

    const principal = ctx.tokenPrincipal ?? "control_plane";
    return {
      surface: "remote",
      kind: "control_plane",
      clientId: `principal:${principal}`,
      label: principal,
      ...(declaredPlatform ? { clientPlatform: declaredPlatform } : {}),
      ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
    };
  }

  /** Returns the `CallerIdentity` cached by the local or remote interceptor for `ctx`. */
  getCaller(ctx: RpcContext): CallerIdentity | undefined {
    return this.callers.get(ctx);
  }

  /**
   * Returns a live `AbortSignal` for the given E2E `peerKey` (scoped to `profileId` or
   * the currently active profile). Aborts immediately when `revokeClient` is called.
   */
  getPeerAbortSignal(peerKey: string, profileId?: string): AbortSignal {
    const pid = this.resolveScopeProfileId(profileId);
    return this.getOrCreatePeerController(pid, peerKey).signal;
  }

  /** Subscribes to peer revocation events. Returns an unsubscribe function. */
  onPeerRevoked(listener: PeerRevokedListener): () => void {
    this.peerRevokedListeners.add(listener);
    return () => {
      this.peerRevokedListeners.delete(listener);
    };
  }

  /** Returns the current number of tracked in-flight calls/streams for a peer. */
  getActivePeerCallCount(peerKey: string, profileId?: string): number {
    const pid = this.resolveScopeProfileId(profileId);
    return this.activeCallCounts.get(peerScopeKey(pid, peerKey)) ?? 0;
  }

  /**
   * Revokes a paired client:
   * 1. Removes `(profileId, clientPubKey)` from `StateDb`.
   * 2. Immediately aborts all in-flight calls/streams for `clientPubKey` (rejecting with
   *    `UnauthenticatedError("Client access was revoked", { details: { reason: "client_revoked" } })`).
   * 3. Notifies `onPeerRevoked` subscribers and optional `onRevokePeer` callback.
   */
  revokeClient(profileId: string, clientPubKey: string): boolean {
    const removed = this.stateDb.revokePairedClient(profileId, clientPubKey);
    const revokeError = createClientRevokedError();

    const scopeKey = peerScopeKey(profileId, clientPubKey);
    this.revokedPeers.add(scopeKey);
    if (this.revokedPeers.size > 512) {
      const oldest = this.revokedPeers.values().next().value;
      if (oldest !== undefined) this.revokedPeers.delete(oldest);
    }

    const controller = this.peerControllers.get(scopeKey);
    if (controller) {
      this.peerControllers.delete(scopeKey);
      controller.abort(revokeError);
    }

    // Also abort any controller registered while no active profile was set.
    const defaultScopeKey = peerScopeKey(DEFAULT_PROFILE_SCOPE, clientPubKey);
    if (defaultScopeKey !== scopeKey) {
      const defaultController = this.peerControllers.get(defaultScopeKey);
      if (defaultController) {
        this.peerControllers.delete(defaultScopeKey);
        defaultController.abort(revokeError);
      }
    }

    const event: RevokedPeerEvent = { profileId, clientPubKey, removed };
    for (const listener of [...this.peerRevokedListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber failures.
      }
    }

    if (this.onRevokePeerFn) {
      try {
        const res = this.onRevokePeerFn(event);
        if (res && typeof (res as Promise<void>).catch === "function") {
          (res as Promise<void>).catch(() => undefined);
        }
      } catch {
        // Isolate callback failures.
      }
    }

    return removed;
  }

  /**
   * Aborts the in-flight calls/streams of one paired client (or of every client of `profileId` when
   * `clientPubKey` is omitted) WITHOUT touching the allowlist: the client may simply reconnect.
   * Returns how many in-flight calls were tracked at that moment.
   */
  closePeerSessions(profileId: string, clientPubKey?: string): number {
    const error = new UnauthenticatedError("Client sessions were closed by the device", {
      retryable: true,
      details: { reason: "sessions_closed" },
    });
    let count = 0;
    for (const [key, controller] of [...this.peerControllers.entries()]) {
      const [pid, peer] = key.split("\0");
      if (pid !== profileId) continue;
      if (clientPubKey !== undefined && peer !== clientPubKey) continue;
      count += this.activeCallCounts.get(key) ?? 0;
      this.peerControllers.delete(key);
      controller.abort(error);
    }
    return count;
  }

  /** Server interceptor for `LocalMesh`. */
  createLocalInterceptor(): ServerInterceptor {
    return async (ctx: RpcContext, _request: unknown, next: ServerCallNext): Promise<unknown> => {
      const caller = this.resolveCaller("local", ctx);
      this.callers.set(ctx, caller);

      return runWithCaller(caller, async () => {
        if (ctx.service === DEVICE_ADMIN_SERVICE) {
          throw new PermissionDeniedError("aa.v3.DeviceAdmin is only available on RemoteMesh", {
            retryable: false,
            details: { reason: "remote_only_service", service: ctx.service },
          });
        }

        if (ctx.service === LOCAL_ADMIN_SERVICE) {
          if (caller.kind !== "local_admin" || ctx.tunnel !== null) {
            throw new PermissionDeniedError("aa.v3.LocalAdmin requires local admin credentials", {
              retryable: false,
              details: { reason: "local_admin_required", service: ctx.service },
            });
          }
          return next();
        }

        if (BUSINESS_SERVICES.has(ctx.service)) {
          return next();
        }

        throw new PermissionDeniedError(`Service ${ctx.service} is not allowed on LocalMesh`, {
          retryable: false,
          details: { reason: "service_not_allowed", service: ctx.service },
        });
      });
    };
  }

  /** Server interceptor for `RemoteMesh`. */
  createRemoteInterceptor(): ServerInterceptor {
    return async (ctx: RpcContext, _request: unknown, next: ServerCallNext): Promise<unknown> => {
      const caller = this.resolveCaller("remote", ctx);
      this.callers.set(ctx, caller);

      return runWithCaller(caller, async () => {
        if (ctx.service === LOCAL_ADMIN_SERVICE) {
          throw new PermissionDeniedError("aa.v3.LocalAdmin is only available on LocalMesh", {
            retryable: false,
            details: { reason: "local_only_service", service: ctx.service },
          });
        }

        if (ctx.service === DEVICE_ADMIN_SERVICE) {
          if (ctx.tunnel !== null) {
            throw new PermissionDeniedError("aa.v3.DeviceAdmin does not accept client tunnels", {
              retryable: false,
              details: { reason: "tunnel_forbidden", service: ctx.service },
            });
          }
          if (caller.kind === "mcp") {
            throw mcpForbiddenError(ctx.service);
          }
          return next();
        }

        if (!BUSINESS_SERVICES.has(ctx.service)) {
          throw new PermissionDeniedError(`Service ${ctx.service} is not allowed on RemoteMesh`, {
            retryable: false,
            details: { reason: "service_not_allowed", service: ctx.service },
          });
        }

        const profile = this.getActiveProfile();
        if (!profile || !profile.binding) {
          throw new PermissionDeniedError("Device has no active online binding", {
            retryable: false,
            details: { reason: "device_not_bound" },
          });
        }

        const { mode } = profile.binding;
        const allowCloudMcp = this.stateDb.getEffectiveAllowCloudMcp(profile.binding);

        if (mode === "encrypted") {
          if (
            ctx.tunnel?.sealed !== true ||
            ctx.e2e === null ||
            ctx.e2e.peerKey === null ||
            ctx.e2e.peerKey.length === 0 ||
            (ctx.e2e.pairingId !== null && ctx.e2e.pairingId !== "")
          ) {
            throw createE2EPeerRequiredError();
          }

          const peerKey = ctx.e2e.peerKey;
          const scopeKey = peerScopeKey(profile.profileId, peerKey);
          const paired = this.stateDb.getPairedClient(profile.profileId, peerKey);
          if (!paired) {
            if (this.revokedPeers.has(scopeKey)) {
              throw createClientRevokedError();
            }
            throw new UnauthenticatedError("Client peer key is not paired", {
              retryable: false,
              details: { reason: "client_not_paired" },
            });
          }

          return this.runWithPeerRevocation(profile.profileId, peerKey, next);
        }

        if (mode === "normal") {
          if (ctx.tunnel !== null) {
            return next();
          }

          if (DIRECT_CALL_FORBIDDEN_SERVICES.has(ctx.service)) {
            throw mcpForbiddenError(ctx.service);
          }

          if (caller.kind === "mcp") {
            const mcpMethodAllowed =
              ctx.service === AAP_MESHCALL_AGENTS_SERVICE ||
              ctx.service === AAP_MESHCALL_SESSIONS_SERVICE ||
              (ctx.service === "aa.v3.Device" &&
                (DEVICE_READ_ONLY_METHODS.has(ctx.method) ||
                  MCP_DEVICE_WRITE_METHODS.has(ctx.method))) ||
              (ctx.service === "aa.v3.Terminals" && MCP_TERMINAL_METHODS.has(ctx.method));

            if (!mcpMethodAllowed) {
              throw mcpForbiddenError(ctx.service);
            }

            if (!allowCloudMcp) {
              throw new PermissionDeniedError("Cloud MCP access is disabled for this device", {
                retryable: false,
                details: { reason: "mcp_disabled" },
              });
            }
            return next();
          }

          // control_plane direct read-only summary methods
          if (CONTROL_PLANE_SUMMARY_METHODS.get(ctx.service)?.has(ctx.method)) {
            return next();
          }

          throw mcpForbiddenError(ctx.service);
        }

        throw new PermissionDeniedError("Unsupported device security mode", {
          retryable: false,
          details: { reason: "invalid_device_mode" },
        });
      });
    };
  }

  private async runWithPeerRevocation(
    profileId: string,
    peerKey: string,
    next: ServerCallNext,
  ): Promise<unknown> {
    const scopeKey = peerScopeKey(profileId, peerKey);
    const controller = this.getOrCreatePeerController(profileId, peerKey);
    const peerSignal = controller.signal;

    if (peerSignal.aborted) {
      throw createClientRevokedError();
    }

    this.activeCallCounts.set(scopeKey, (this.activeCallCounts.get(scopeKey) ?? 0) + 1);

    let onAbort: (() => void) | undefined;
    const revokedPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        const reason = peerSignal.reason;
        reject(reason instanceof UnauthenticatedError ? reason : createClientRevokedError());
      };
      peerSignal.addEventListener("abort", onAbort, { once: true });
    });
    revokedPromise.catch(() => undefined);

    const callPromise = Promise.resolve().then(() => next());
    callPromise.catch(() => undefined);

    try {
      return await Promise.race([callPromise, revokedPromise]);
    } finally {
      if (onAbort) {
        peerSignal.removeEventListener("abort", onAbort);
      }
      const nextCount = (this.activeCallCounts.get(scopeKey) ?? 1) - 1;
      if (nextCount <= 0) {
        this.activeCallCounts.delete(scopeKey);
        if (this.peerControllers.size > 512) {
          for (const [k, ctrl] of this.peerControllers) {
            if (this.peerControllers.size <= 256) break;
            if ((this.activeCallCounts.get(k) ?? 0) === 0 && !ctrl.signal.aborted) {
              this.peerControllers.delete(k);
            }
          }
        }
      } else {
        this.activeCallCounts.set(scopeKey, nextCount);
      }
    }
  }

  /** Cleans up active revocation controllers and listeners. */
  dispose(): void {
    this.peerRevokedListeners.clear();
    const err = createClientRevokedError();
    for (const controller of this.peerControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
    }
    this.peerControllers.clear();
    this.activeCallCounts.clear();
  }
}
