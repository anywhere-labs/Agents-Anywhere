/**
 * Central authorization & caller-identity gate enforcing physical isolation across `LocalMesh`,
 * `RemoteMesh`, and `LanMesh`, `Noise_IK` E2EE peer verification, collaborator ACLs, and
 * instantaneous live revocation.
 *
 * Invariants:
 * - Surface isolation: `LocalMesh` never serves `aa.v3.DeviceAdmin`; `RemoteMesh` never serves
 *   `aa.v3.LocalAdmin`. `DIRECT_CALL_FORBIDDEN_SERVICES` (`Agents`, `Logs`, `Previews`) never open
 *   to MCP/control-plane direct calls.
 * - Mandatory pure `Noise_IK`: `authorizeE2EPeer` / `authorizeLanE2EPeer` require `ctx.tunnel.sealed`,
 *   non-empty `peerKey`, and absent `pairingId` (rejecting `Noise_IKpsk2` and `Noise_NK`).
 * - Shrink-only collaborator role: `paired.role === "collaborator"` stays pinned to collaborator
 *   even if the control plane asserts an owner principal; `COLLABORATOR_ALLOWED_METHODS` must mirror
 *   `server-v3`'s `COLLABORATOR_TUNNEL_SERVICE_METHODS` 1:1 (`aa.v3.Logs` is owner-only).
 * - Live revocation: `revokeClient` immediately aborts all tracked in-flight calls/streams via
 *   per-peer `AbortController`.
 *
 * Gotchas:
 * - `LAN_DEVICE_RELAY_METHODS` are allowed strictly at `hop === 0`; `AsyncLocalStorage` (`runWithCaller`)
 *   carries `CallerIdentity` to downstream handlers.
 */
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
  CLIENT_USER_NAME_METADATA_KEY,
  collaboratorForbiddenError,
  lanRelayHopLimitError,
  lanRelayNotPermittedError,
  lanScopeForbiddenError,
  mcpForbiddenError,
  parseClientAuthorPlatform,
  parseClientUserName,
  parseSharePrincipal,
  runWithCaller,
  type CallerIdentity,
  type ClientAuthorPlatform,
  type MeshSurface,
} from "../common/caller.js";
import {
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
} from "../contracts/timeline-types.js";
import { LAN_HOP_METADATA_KEY, LAN_PAIRING_PROFILE_ID } from "../runtime/lan/types.js";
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
  "fs_mkdir",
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

/**
 * Minimal `aap.v1.Sessions` methods permitted for authenticated control-plane `aa.chat.v1` group
 * routing (`aa-via: "chat"`) in normal mode without requiring full `allowCloudMcp` exposure.
 * Strictly forbidden in `encrypted` mode (which always requires a sealed Noise_IK peer tunnel).
 */
export const CHAT_DIRECT_ALLOWED_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // Rolling upgrade only. The previous server uses get_snapshot, new chat only probes get_session.
  [AAP_MESHCALL_SESSIONS_SERVICE, new Set(["get_session", "get_snapshot", "send", "interrupt", "interact"])],
]);

/**
 * Exact collaborator method-level allowlist enforced by Connector `DeviceGate` in BOTH `normal`
 * and `encrypted` modes (mirrors `server-v3` `COLLABORATOR_TUNNEL_SERVICE_METHODS` 1:1).
 * `aa.v3.Logs` is intentionally omitted (owner-only).
 */
export const COLLABORATOR_ALLOWED_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    AAP_MESHCALL_AGENTS_SERVICE,
    new Set(["get_agents", "watch_agents", "inspect_context"]),
  ],
  [
    AAP_MESHCALL_SESSIONS_SERVICE,
    new Set([
      "get_sessions",
      "watch_sessions",
      "get_session",
      "create",
      "rename",
      "fork",
      "rewind",
      "run_action",
      "get_snapshot",
      "get_timeline",
      "watch",
      "send",
      "cancel_queued",
      "promote_queued",
      "interrupt",
      "set_selections",
      "run_command",
      "interact",
      "get_commands",
      "get_slots",
      "watch_slots",
      "get_slot",
      "watch_slot",
    ]),
  ],
  [
    "aa.v3.Device",
    new Set([
      "info",
      "list_projects",
      "fs_list",
      "fs_search",
      "fs_stat",
      "fs_read",
      "fs_write",
      "fs_mkdir",
      "git_status",
      "git_diff",
      "save_attachment",
      "fetch_drive_file",
      "push_drive_file",
      "ensure_project",
      "update_project",
      "set_session_pinned",
      "mark_session_read",
      "set_session_layout",
      "open_session_tab",
      "update_session_tab",
      "close_session_tabs",
      "reorder_session_tabs",
      "rename_session",
      "set_session_archived",
      "export_session_context",
      "watch",
    ]),
  ],
  ["aa.v3.Agents", new Set(["list", "watch", "refresh_sessions", "get_agent_icons"])],
  ["aa.v3.Terminals", new Set(["*"])],
  ["aa.v3.Previews", new Set(["list", "list_ports", "open", "update", "close", "watch"])],
]);

export function isCollaboratorMethodAllowed(serviceName: string, methodName: string): boolean {
  const allowed = COLLABORATOR_ALLOWED_METHODS.get(serviceName);
  if (!allowed) return false;
  return allowed.has("*") || allowed.has(methodName);
}

/**
 * Local business methods on `aa.v3.Device` allowed over `LanMesh` (both direct and 1-hop relayed).
 * Strictly excludes cloud Drive (`fetch_drive_file`, `push_drive_file`), cloud paired-client management
 * (`list_paired_clients`, `revoke_paired_client`), host binary self-update, and relay methods.
 */
export const LAN_DEVICE_BASE_METHODS: ReadonlySet<string> = new Set([
  "info",
  "update_settings",
  "list_projects",
  "ensure_project",
  "update_project",
  "reorder_project",
  "delete_project",
  "set_session_pinned",
  "reorder_session",
  "mark_session_read",
  "set_session_layout",
  "open_session_tab",
  "update_session_tab",
  "close_session_tabs",
  "reorder_session_tabs",
  "rename_session",
  "set_session_archived",
  "export_session_context",
  "get_orches_setup_status",
  "install_orches_cli",
  "uninstall_orches_cli",
  "install_orches_skills",
  "fs_list",
  "fs_search",
  "fs_stat",
  "fs_read",
  "fs_write",
  "git_status",
  "git_diff",
  "save_attachment",
  "watch",
]);

/** 1-hop jump relay methods on `aa.v3.Device` — allowed ONLY for direct (`hop === 0`) callers, NEVER chained. */
export const LAN_DEVICE_RELAY_METHODS: ReadonlySet<string> = new Set([
  "lan_list_peers",
  "lan_relay_unary",
  "lan_relay_stream",
  "lan_relay_terminal_attach",
]);

export const LAN_FULL_ACCESS_SERVICES: ReadonlySet<string> = new Set([
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
  "aa.v3.Agents",
  "aa.v3.Terminals",
  "aa.v3.Logs",
]);

/** Allowed `(service, method)` targets for a 1-hop relayed call (`hop >= 1`): strictly own device services only. */
export function isLanRelayTargetMethodAllowed(serviceName: string, methodName: string): boolean {
  if (LAN_FULL_ACCESS_SERVICES.has(serviceName)) return true;
  if (serviceName === "aa.v3.Device") return LAN_DEVICE_BASE_METHODS.has(methodName);
  return false;
}

/** Allowed `(service, method)` for a direct (`hop === 0`) `LanMesh` client. */
export function isLanDirectMethodAllowed(serviceName: string, methodName: string): boolean {
  if (isLanRelayTargetMethodAllowed(serviceName, methodName)) return true;
  if (serviceName === "aa.v3.Device") return LAN_DEVICE_RELAY_METHODS.has(methodName);
  return false;
}

export function parseLanHopHeader(raw: unknown): number {
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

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
  private readonly tunnelControllers = new Map<string, AbortController>();
  private readonly activeTunnelCallCounts = new Map<string, number>();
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

  private getOrCreateTunnelController(tunnelId: string): AbortController {
    let controller = this.tunnelControllers.get(tunnelId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.tunnelControllers.set(tunnelId, controller);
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
   * MeshCall `authorizeE2EPeer` hook for `LanMesh`.
   * Always requires sealed `Noise_IK` (never `IKpsk2`, never `NK`) and verifies against the
   * profile-independent `lan_paired_clients` table.
   */
  authorizeLanE2EPeer(peer: E2EPeer): boolean {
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

    const paired = this.stateDb.getLanPairedClient(peer.peerKey);
    if (!paired) {
      return false;
    }

    this.revokedPeers.delete(peerScopeKey(LAN_PAIRING_PROFILE_ID, peer.peerKey));
    this.stateDb.touchLanPairedClient(peer.peerKey);
    return true;
  }

  /**
   * Classifies the caller identity strictly by physical mesh surface (`local` vs `remote`)
   * and router-verified context (`tunnel`, `e2e`, `tokenPrincipal`).
   */
  resolveCaller(surface: MeshSurface, ctx: RpcContext): CallerIdentity {
    const declaredPlatform = parseClientAuthorPlatform(ctx.metadata[CLIENT_PLATFORM_METADATA_KEY]);
    const declaredUserName = parseClientUserName(ctx.metadata[CLIENT_USER_NAME_METADATA_KEY]);
    const activeProfile = this.getActiveProfile();
    const ownerUserId = activeProfile?.userId;
    const ownerDisplayName = activeProfile?.auth?.user.name || activeProfile?.auth?.user.email || undefined;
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
        role: "owner",
        ...(ownerUserId ? { userId: ownerUserId } : {}),
        ...(ownerDisplayName ? { userDisplayName: ownerDisplayName } : {}),
        ...(clientPlatform ? { clientPlatform } : {}),
        ...(ctx.tunnel ? { tunnelId: ctx.tunnel.id, tunnelSealed: ctx.tunnel.sealed } : {}),
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
      };
    }

    if (surface === "lan") {
      const peerKey = ctx.e2e?.peerKey ?? undefined;
      const paired = peerKey ? this.stateDb.getLanPairedClient(peerKey) : null;
      const clientPlatform = declaredPlatform ?? parseClientAuthorPlatform(paired?.platform);
      const lanHop = parseLanHopHeader(ctx.metadata[LAN_HOP_METADATA_KEY]);
      return {
        surface: "lan",
        kind: "lan_e2e_client",
        clientId: peerKey ? `lan:${peerKey}` : "lan:unauthenticated",
        ...(paired ? { label: paired.clientLabel } : {}),
        ...(clientPlatform ? { clientPlatform } : {}),
        role: "owner",
        ...(peerKey ? { e2ePeerKey: peerKey } : {}),
        ...(ctx.tunnel ? { tunnelId: ctx.tunnel.id, tunnelSealed: ctx.tunnel.sealed } : {}),
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
        lanHop,
      };
    }

    // surface === "remote"
    const parsedShare = parseSharePrincipal(ctx.tunnel?.principal);
    if (ctx.tunnel?.sealed === true && ctx.e2e?.peerKey != null && ctx.e2e.peerKey.length > 0) {
      const paired = activeProfile
        ? this.stateDb.getPairedClient(activeProfile.profileId, ctx.e2e.peerKey)
        : null;
      const clientPlatform = declaredPlatform ?? parseClientAuthorPlatform(paired?.platform);
      // Hard E2EE invariant: local `paired.role === "collaborator"` ALWAYS pins the peer to collaborator
      // even if a compromised control plane tries to pass an owner tunnel principal (shrink-only).
      const effectiveRole =
        paired?.role === "collaborator" || parsedShare !== null ? "collaborator" : "owner";
      const shareId = paired?.shareId ?? parsedShare?.shareId ?? undefined;
      const userId =
        effectiveRole === "collaborator"
          ? (paired?.userId ?? parsedShare?.userId ?? undefined)
          : ownerUserId;
      const userDisplayName =
        effectiveRole === "collaborator"
          ? (paired?.userDisplayName ?? declaredUserName ?? paired?.clientLabel ?? undefined)
          : ownerDisplayName;
      return {
        surface: "remote",
        kind: "remote_e2e_client",
        clientId: `e2e:${ctx.e2e.peerKey}`,
        ...(paired ? { label: paired.clientLabel } : {}),
        ...(clientPlatform ? { clientPlatform } : {}),
        role: effectiveRole,
        ...(shareId ? { shareId } : {}),
        ...(userId ? { userId } : {}),
        ...(userDisplayName ? { userDisplayName } : {}),
        e2ePeerKey: ctx.e2e.peerKey,
        tunnelId: ctx.tunnel.id,
        tunnelSealed: true,
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
      };
    }

    if (ctx.tunnel !== null) {
      const principal = ctx.tunnel.principal;
      const clientId = principal.startsWith("principal:") ? principal : `principal:${principal}`;
      const effectiveRole = parsedShare !== null ? "collaborator" : "owner";
      const userId = effectiveRole === "collaborator" ? parsedShare?.userId : ownerUserId;
      const userDisplayName =
        effectiveRole === "collaborator" ? declaredUserName : ownerDisplayName;
      return {
        surface: "remote",
        kind: "remote_plain_client",
        clientId,
        label: principal,
        ...(declaredPlatform ? { clientPlatform: declaredPlatform } : {}),
        role: effectiveRole,
        ...(parsedShare ? { shareId: parsedShare.shareId } : {}),
        ...(userId ? { userId } : {}),
        ...(userDisplayName ? { userDisplayName } : {}),
        tunnelId: ctx.tunnel.id,
        tunnelSealed: ctx.tunnel.sealed,
        ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
      };
    }

    if (
      ctx.tokenPrincipal?.startsWith("mcp:") ||
      ctx.metadata["aa-caller"] === "mcp" ||
      (ctx.tokenPrincipal === null && ctx.metadata["aa-via"] === "chat")
    ) {
      const principal =
        ctx.tokenPrincipal ?? (ctx.metadata["aa-via"] === "chat" ? "chat" : "mcp");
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

  /** Revokes a LAN paired client and immediately aborts all of its active `LanMesh` calls/streams. */
  revokeLanClient(clientPubKey: string): boolean {
    const removed = this.stateDb.deleteLanPairedClient(clientPubKey);
    const revokeError = createClientRevokedError();
    const scopeKey = peerScopeKey(LAN_PAIRING_PROFILE_ID, clientPubKey);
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
    return removed;
  }

  /** Closes all active `LanMesh` peer sessions (e.g. when LAN service is turned off). */
  closeAllLanSessions(): number {
    return this.closePeerSessions(LAN_PAIRING_PROFILE_ID);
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

  /**
   * Immediately aborts all in-flight calls and streams arriving over `tunnelId`
   * (triggered on `onTunnelClosed` from MeshCall Router or explicit `DeviceAdmin/close_tunnel_sessions`).
   */
  closeTunnel(tunnelId: string, reason = "tunnel_closed"): number {
    const cleaned = tunnelId.trim();
    if (!cleaned) return 0;
    const controller = this.tunnelControllers.get(cleaned);
    const active = this.activeTunnelCallCounts.get(cleaned) ?? 0;
    if (controller) {
      this.tunnelControllers.delete(cleaned);
      controller.abort(
        new UnauthenticatedError("Tunnel session was closed", {
          retryable: false,
          details: { reason },
        }),
      );
    }
    return active;
  }

  /** Immediately aborts all active tunnel-scoped calls and streams across every remote tunnel. */
  closeAllTunnels(reason = "sessions_closed"): number {
    const err = new UnauthenticatedError("Tunnel sessions were closed by the device", {
      retryable: true,
      details: { reason },
    });
    let count = 0;
    for (const [tid, controller] of [...this.tunnelControllers.entries()]) {
      count += this.activeTunnelCallCounts.get(tid) ?? 0;
      this.tunnelControllers.delete(tid);
      controller.abort(err);
    }
    return count;
  }

  /**
   * Shrink-only revocation for collaborator E2EE clients & live tunnels.
   * Strictly deletes ONLY `role = 'collaborator'` rows in `StateDb` (NEVER touches owner keys),
   * aborts in-flight calls/streams for every revoked collaborator key and tunnel id, and notifies listeners.
   */
  revokeCollaboratorClients(
    profileId: string,
    input: { shareId?: string; userId?: string; tunnelIds?: string[] },
  ): { revokedClients: number; closedSessions: number } {
    const revokedKeys = this.stateDb.revokeCollaboratorClients(profileId, {
      ...(input.shareId ? { shareId: input.shareId } : {}),
      ...(input.userId ? { userId: input.userId } : {}),
    });
    const revokeError = createClientRevokedError();
    let closedSessions = 0;

    for (const clientPubKey of revokedKeys) {
      const scopeKey = peerScopeKey(profileId, clientPubKey);
      this.revokedPeers.add(scopeKey);
      if (this.revokedPeers.size > 512) {
        const oldest = this.revokedPeers.values().next().value;
        if (oldest !== undefined) this.revokedPeers.delete(oldest);
      }
      closedSessions += this.activeCallCounts.get(scopeKey) ?? 0;
      const controller = this.peerControllers.get(scopeKey);
      if (controller) {
        this.peerControllers.delete(scopeKey);
        controller.abort(revokeError);
      }
      const event: RevokedPeerEvent = { profileId, clientPubKey, removed: true };
      for (const listener of [...this.peerRevokedListeners]) {
        try {
          listener(event);
        } catch {
          // Isolate subscriber failures.
        }
      }
    }

    for (const tid of input.tunnelIds ?? []) {
      closedSessions += this.closeTunnel(tid, "share_revoked");
    }

    return {
      revokedClients: revokedKeys.length,
      closedSessions,
    };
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

  /**
   * Server interceptor for `LanMesh` (independent LAN permission surface, Spec §6):
   * - Requires sealed `Noise_IK` tunnel + `lan_paired_clients` membership (zero plaintext exceptions).
   * - Strictly forbids `LocalAdmin`, `DeviceAdmin`, `Previews`, cloud Drive, cloud paired-client ops,
   *   and host binary self-update.
   * - Enforces strict 1-hop invariant: when `aa-lan-hop >= 1`, unconditionally blocks `lan_list_peers`
   *   and all `lan_relay_*` methods, and verifies target machine opt-in (`allowBeingRelayed && allowRelayThrough`).
   */
  createLanInterceptor(): ServerInterceptor {
    return async (ctx: RpcContext, _request: unknown, next: ServerCallNext): Promise<unknown> => {
      const caller = this.resolveCaller("lan", ctx);
      this.callers.set(ctx, caller);

      return runWithCaller(caller, async () => {
        if (ctx.service === LOCAL_ADMIN_SERVICE || ctx.service === DEVICE_ADMIN_SERVICE) {
          throw lanScopeForbiddenError(ctx.service, ctx.method);
        }

        if (
          ctx.tunnel?.sealed !== true ||
          ctx.e2e === null ||
          ctx.e2e.peerKey === null ||
          ctx.e2e.peerKey.length === 0 ||
          (ctx.e2e.pairingId !== null && ctx.e2e.pairingId !== "")
        ) {
          throw createE2EPeerRequiredError("Authenticated LAN Noise_IK peer is required");
        }

        const peerKey = ctx.e2e.peerKey;
        const scopeKey = peerScopeKey(LAN_PAIRING_PROFILE_ID, peerKey);
        const paired = this.stateDb.getLanPairedClient(peerKey);
        if (!paired) {
          if (this.revokedPeers.has(scopeKey)) {
            throw createClientRevokedError();
          }
          throw new UnauthenticatedError("Client peer key is not paired for LAN access", {
            retryable: false,
            details: { reason: "client_not_paired" },
          });
        }

        const hop = caller.lanHop ?? 0;
        if (hop >= 1) {
          if (ctx.service === "aa.v3.Device" && LAN_DEVICE_RELAY_METHODS.has(ctx.method)) {
            throw lanRelayHopLimitError();
          }
          if (!isLanRelayTargetMethodAllowed(ctx.service, ctx.method)) {
            throw lanScopeForbiddenError(ctx.service, ctx.method);
          }
          const lanSettings = this.stateDb.getLanSettings();
          if (!lanSettings.allowBeingRelayed || !paired.allowRelayThrough) {
            throw lanRelayNotPermittedError(
              "lan_relay_not_permitted_by_target",
              "Target device does not allow jump-host relayed access",
            );
          }
        } else if (!isLanDirectMethodAllowed(ctx.service, ctx.method)) {
          throw lanScopeForbiddenError(ctx.service, ctx.method);
        }

        return this.runWithPeerRevocation(LAN_PAIRING_PROFILE_ID, peerKey, ctx.tunnel.id, next);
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

          if (
            (paired.role === "collaborator" || caller.role === "collaborator") &&
            !isCollaboratorMethodAllowed(ctx.service, ctx.method)
          ) {
            throw collaboratorForbiddenError(ctx.service, ctx.method);
          }

          return this.runWithPeerRevocation(profile.profileId, peerKey, ctx.tunnel.id, next);
        }

        if (mode === "normal") {
          if (ctx.tunnel !== null) {
            if (
              caller.role === "collaborator" &&
              !isCollaboratorMethodAllowed(ctx.service, ctx.method)
            ) {
              throw collaboratorForbiddenError(ctx.service, ctx.method);
            }
            return this.runWithTunnelAbort(ctx.tunnel.id, next);
          }

          if (DIRECT_CALL_FORBIDDEN_SERVICES.has(ctx.service)) {
            throw mcpForbiddenError(ctx.service);
          }

          // Server-side `aa.chat.v1` group routing (`aa-via: "chat"`) is strictly scoped to
          // the chat allowlist in normal mode, independent of `allowCloudMcp`.
          // Require `tokenPrincipal === null` so no scoped token (current `mcp:*` or future
          // non-`mcp:` scoped tokens) can ever bypass `allowCloudMcp` by setting `aa-via: "chat"`.
          const isChatDirectCall =
            ctx.tokenPrincipal === null && ctx.metadata["aa-via"] === "chat";
          if (isChatDirectCall) {
            if (CHAT_DIRECT_ALLOWED_METHODS.get(ctx.service)?.has(ctx.method)) {
              return next();
            }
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
    tunnelId: string | undefined,
    next: ServerCallNext,
  ): Promise<unknown> {
    const scopeKey = peerScopeKey(profileId, peerKey);
    const controller = this.getOrCreatePeerController(profileId, peerKey);
    const peerSignal = controller.signal;
    const tunnelController = tunnelId ? this.getOrCreateTunnelController(tunnelId) : null;
    const tunnelSignal = tunnelController?.signal ?? null;

    if (peerSignal.aborted) {
      throw createClientRevokedError();
    }
    if (tunnelSignal?.aborted) {
      const reason = tunnelSignal.reason;
      throw reason instanceof UnauthenticatedError ? reason : createClientRevokedError();
    }

    this.activeCallCounts.set(scopeKey, (this.activeCallCounts.get(scopeKey) ?? 0) + 1);
    if (tunnelId) {
      this.activeTunnelCallCounts.set(tunnelId, (this.activeTunnelCallCounts.get(tunnelId) ?? 0) + 1);
    }

    let onPeerAbort: (() => void) | undefined;
    let onTunnelAbort: (() => void) | undefined;
    const revokedPromise = new Promise<never>((_resolve, reject) => {
      onPeerAbort = () => {
        const reason = peerSignal.reason;
        reject(reason instanceof UnauthenticatedError ? reason : createClientRevokedError());
      };
      peerSignal.addEventListener("abort", onPeerAbort, { once: true });
      if (tunnelSignal) {
        onTunnelAbort = () => {
          const reason = tunnelSignal.reason;
          reject(reason instanceof UnauthenticatedError ? reason : createClientRevokedError());
        };
        tunnelSignal.addEventListener("abort", onTunnelAbort, { once: true });
      }
    });
    revokedPromise.catch(() => undefined);

    const callPromise = Promise.resolve().then(() => next());
    callPromise.catch(() => undefined);

    try {
      return await Promise.race([callPromise, revokedPromise]);
    } finally {
      if (onPeerAbort) {
        peerSignal.removeEventListener("abort", onPeerAbort);
      }
      if (tunnelSignal && onTunnelAbort) {
        tunnelSignal.removeEventListener("abort", onTunnelAbort);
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
      if (tunnelId) {
        this.releaseTunnelCallCount(tunnelId);
      }
    }
  }

  private async runWithTunnelAbort(
    tunnelId: string,
    next: ServerCallNext,
  ): Promise<unknown> {
    const controller = this.getOrCreateTunnelController(tunnelId);
    const signal = controller.signal;
    if (signal.aborted) {
      const reason = signal.reason;
      throw reason instanceof UnauthenticatedError ? reason : createClientRevokedError();
    }
    this.activeTunnelCallCounts.set(tunnelId, (this.activeTunnelCallCounts.get(tunnelId) ?? 0) + 1);
    let onAbort: (() => void) | undefined;
    const abortedPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        const reason = signal.reason;
        reject(reason instanceof UnauthenticatedError ? reason : createClientRevokedError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    abortedPromise.catch(() => undefined);

    const callPromise = Promise.resolve().then(() => next());
    callPromise.catch(() => undefined);

    try {
      return await Promise.race([callPromise, abortedPromise]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      this.releaseTunnelCallCount(tunnelId);
    }
  }

  private releaseTunnelCallCount(tunnelId: string): void {
    const nextCount = (this.activeTunnelCallCounts.get(tunnelId) ?? 1) - 1;
    if (nextCount <= 0) {
      this.activeTunnelCallCounts.delete(tunnelId);
      if (this.tunnelControllers.size > 512) {
        for (const [k, ctrl] of this.tunnelControllers) {
          if (this.tunnelControllers.size <= 256) break;
          if ((this.activeTunnelCallCounts.get(k) ?? 0) === 0 && !ctrl.signal.aborted) {
            this.tunnelControllers.delete(k);
          }
        }
      }
    } else {
      this.activeTunnelCallCounts.set(tunnelId, nextCount);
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
    for (const controller of this.tunnelControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
    }
    this.tunnelControllers.clear();
    this.activeTunnelCallCounts.clear();
  }
}
