import { MeshCallError, mutates, query, service, z, type RpcContext } from "meshcall";

import { getCurrentCaller, mcpForbiddenError, type CallerIdentity } from "../common/caller.js";
import { CONNECTOR_VERSION } from "../common/version.js";
import { DeviceModeSchema, type DeviceMode } from "../contracts/timeline-types.js";
import type { SasPairingManager } from "../security/sas-pairing.js";

export const DEVICE_ADMIN_SERVICE_NAME = "aa.v3.DeviceAdmin";

// ── schemas ──────────────────────────────────────────────────────────────────────────────────────────────────────

export const DevicePingResponseSchema = z
  .object({
    ok: z.literal(true),
    device_id: z.string().nullable(),
    device_name: z.string().nullable(),
    mode: DeviceModeSchema.nullable(),
    connector_version: z.string(),
    server_time: z.string(),
    uptime_seconds: z.number().int().nonnegative(),
  })
  .meta({ id: "DeviceAdminPingResponse" });

export const DeviceCloseTunnelSessionsResponseSchema = z
  .object({
    closed: z.number().int().nonnegative(),
  })
  .meta({ id: "DeviceAdminCloseTunnelSessionsResponse" });

export const DeviceUpdateInfoSchema = z
  .object({
    current_version: z.string(),
    latest_version: z.string().nullable(),
    update_available: z.boolean(),
    checked_at: z.string(),
    release_url: z.string().nullable(),
  })
  .meta({ id: "DeviceAdminUpdateInfo" });

export const DeviceRenameResponseSchema = z
  .object({
    device_name: z.string(),
  })
  .meta({ id: "DeviceAdminRenameResponse" });

export const DeviceSetColorResponseSchema = z
  .object({
    device_color: z.string().nullable(),
  })
  .meta({ id: "DeviceAdminSetColorResponse" });

export const DeviceForceLogoutResponseSchema = z
  .object({
    ok: z.literal(true),
  })
  .meta({ id: "DeviceAdminForceLogoutResponse" });

export const DeviceRevokeCollaboratorClientsResponseSchema = z
  .object({
    revoked_clients: z.number().int().nonnegative(),
    closed_sessions: z.number().int().nonnegative(),
  })
  .meta({ id: "DeviceAdminRevokeCollaboratorClientsResponse" });

export const DevicePairingStatusSchema = z.enum([
  "awaiting_allow",
  "pending_reveal",
  "awaiting_approval",
  "approved",
  "rejected",
  "expired",
  "invalidated",
]);

export const DevicePairingStartResponseSchema = z
  .object({
    device_id: z.string(),
    status: DevicePairingStatusSchema,
    expires_at: z.string(),
  })
  .meta({ id: "DeviceAdminPairingStartResponse" });

/** Deliberately has no `sas_code`: the code only ever appears on the device-side approval UI. */
export const DevicePairingStatusResponseSchema = z
  .object({
    pairing_id: z.string(),
    device_id: z.string(),
    status: DevicePairingStatusSchema,
    expires_at: z.string(),
    d_pub: z.string().nullable(),
    nonce_d: z.string().nullable(),
  })
  .meta({ id: "DeviceAdminPairingStatusResponse" });

// ── controller ───────────────────────────────────────────────────────────────────────────────────────────────────

/** The currently active, enrolled profile as DeviceAdmin needs to see it. */
export interface DeviceAdminProfile {
  profileId: string;
  deviceId: string;
  deviceName: string;
  mode: DeviceMode;
  /** The profile binding's X25519 public key (base64url, 32 bytes). */
  devicePublicKey: string;
}

export interface CloseTunnelSessionsInput {
  clientPubKey?: string;
  tunnelId?: string;
  reason?: string;
}

export interface RevokeCollaboratorClientsInput {
  shareId?: string;
  userId?: string;
  tunnelIds?: string[];
}

export interface RevokeCollaboratorClientsResult {
  revokedClients: number;
  closedSessions: number;
}

export interface DeviceUpdateInfo {
  current_version: string;
  latest_version: string | null;
  update_available: boolean;
  checked_at: string;
  release_url: string | null;
}

/**
 * What `ConnectorHost` provides to `DeviceAdminService`. None of these may wake sleeping agents
 * (ping in particular must only read cheap in-memory state).
 */
export interface DeviceAdminController {
  /** Active enrolled profile (with a binding), or `null` when the device is not enrolled. */
  getActiveProfile(): DeviceAdminProfile | null;
  /** Persist the new name locally (and best-effort in the control plane). */
  renameDevice(deviceName: string): void | Promise<void>;
  /** Persist the new indicator color locally (or `null` to reset to default). */
  setDeviceColor?(deviceColor: string | null): void | Promise<void>;
  /**
   * Immediately sign out this device locally and destroy its stored cloud credentials
   * (triggered when the user signs out this device remotely from another client).
   */
  forceLogout?(reason?: string): void | Promise<void>;
  /**
   * Locally drop tunnel sessions: by client public key, by tunnel id, or all when neither is given.
   * Returns the number of tunnels / sessions closed.
   */
  closeTunnelSessions(input: CloseTunnelSessionsInput): number | Promise<number>;
  /**
   * Shrink-only revocation of collaborator E2EE keys and live collaborator tunnels.
   * Never removes owner paired keys.
   */
  revokeCollaboratorClients?(
    input: RevokeCollaboratorClientsInput,
  ): RevokeCollaboratorClientsResult | Promise<RevokeCollaboratorClientsResult>;
  /** Check for a newer Connector release. */
  checkUpdate(): DeviceUpdateInfo | Promise<DeviceUpdateInfo>;
}

export interface DeviceAdminServiceOptions {
  pairing: SasPairingManager;
  controller: DeviceAdminController;
  connectorVersion?: string;
  /** Process start (ms epoch) for `uptime_seconds`; defaults to service construction time. */
  startedAtMs?: number;
  now?: () => number;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
}

function defaultResolveCaller(ctx: RpcContext): CallerIdentity {
  const current = getCurrentCaller();
  if (current) return current;
  if (ctx.e2e?.peerKey) {
    return {
      surface: "remote",
      kind: "remote_e2e_client",
      clientId: `e2e:${ctx.e2e.peerKey}`,
      e2ePeerKey: ctx.e2e.peerKey,
    };
  }
  if (ctx.tunnel) {
    return {
      surface: "remote",
      kind: "remote_plain_client",
      clientId: `principal:${ctx.tunnel.principal}`,
      tunnelId: ctx.tunnel.id,
      tunnelSealed: ctx.tunnel.sealed,
    };
  }
  const principal = ctx.tokenPrincipal ?? "control_plane";
  if (principal.startsWith("local_")) {
    return { surface: "local", kind: "local_client", clientId: `principal:${principal}`, tokenPrincipal: principal };
  }
  if (principal.startsWith("mcp:") || ctx.metadata["aa-caller"] === "mcp") {
    return { surface: "remote", kind: "mcp", clientId: `principal:${principal}`, tokenPrincipal: principal };
  }
  return {
    surface: "remote",
    kind: "control_plane",
    clientId: `principal:${principal}`,
    ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
  };
}

function failedPrecondition(reason: string, message: string): MeshCallError {
  return new MeshCallError("failed_precondition", message, { retryable: false, details: { reason } });
}

/**
 * `aa.v3.DeviceAdmin` (RemoteMesh only, targeted): the control-plane management channel without business
 * content: liveness, tunnel session teardown, update check, rename and the public SAS pairing relay.
 * It never reads or writes sessions and never changes mode / allow-list on its own.
 */
@service(DEVICE_ADMIN_SERVICE_NAME, {
  targeted: true,
  description:
    "Control-plane management channel of a device: ping, close tunnel sessions, update check, rename, and the public SAS pairing exchange (start / reveal / status). Never exposes sessions, files or the pairing code.",
})
export class DeviceAdminService {
  private readonly pairing: SasPairingManager;
  private readonly controller: DeviceAdminController;
  private readonly connectorVersion: string;
  private readonly startedAtMs: number;
  private readonly now: () => number;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;

  constructor(options: DeviceAdminServiceOptions) {
    this.pairing = options.pairing;
    this.controller = options.controller;
    this.connectorVersion = options.connectorVersion ?? CONNECTOR_VERSION;
    this.now = options.now ?? (() => Date.now());
    this.startedAtMs = options.startedAtMs ?? this.now();
    this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
  }

  /** Defense in depth behind `DeviceGate`: only the control plane (no tunnel, no MCP, never the local host). */
  private assertControlPlane(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "control_plane") return caller;
    if (caller.kind === "mcp") throw mcpForbiddenError(DEVICE_ADMIN_SERVICE_NAME);
    throw new MeshCallError(
      "permission_denied",
      `${DEVICE_ADMIN_SERVICE_NAME} is only available to the control plane on the remote mesh`,
      {
        retryable: false,
        details: { reason: "control_plane_only", caller_kind: caller.kind },
      },
    );
  }

  /** Profile + binding required for pairing; encrypted mode only (normal mode accepts tunnels directly). */
  private requirePairingProfile() {
    const profile = this.controller.getActiveProfile();
    if (!profile) throw failedPrecondition("device_not_enrolled", "Device is not enrolled for remote access");
    if (profile.mode !== "encrypted") {
      throw failedPrecondition(
        "pairing_not_required",
        "Pairing is only used by encrypted-mode devices; normal-mode devices accept client tunnels directly",
      );
    }
    return profile;
  }

  @query({
    description:
      "Liveness check returning device id, name, mode, connector version and uptime. Pure in-memory read: never wakes sleeping agents.",
    output: DevicePingResponseSchema,
  })
  async ping(ctx: RpcContext) {
    this.assertControlPlane(ctx);
    const profile = this.controller.getActiveProfile();
    const nowMs = this.now();
    return {
      ok: true as const,
      device_id: profile?.deviceId ?? null,
      device_name: profile?.deviceName ?? null,
      mode: profile?.mode ?? null,
      connector_version: this.connectorVersion,
      server_time: new Date(nowMs).toISOString(),
      uptime_seconds: Math.max(0, Math.floor((nowMs - this.startedAtMs) / 1000)),
    };
  }

  @mutates({
    description:
      "Locally close tunnel sessions of a paired client public key or a tunnel id; with neither, close every tunnel session (clients may reconnect).",
    idempotent: true,
    destructive: false,
    input: {
      client_pub_key: z.string().min(1).max(256).optional(),
      tunnel_id: z.string().min(1).max(256).optional(),
      reason: z.string().max(256).optional(),
    },
    output: DeviceCloseTunnelSessionsResponseSchema,
  })
  async close_tunnel_sessions(
    client_pub_key: string | undefined,
    tunnel_id: string | undefined,
    reason: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertControlPlane(ctx);
    const closed = await this.controller.closeTunnelSessions({
      ...(client_pub_key !== undefined ? { clientPubKey: client_pub_key } : {}),
      ...(tunnel_id !== undefined ? { tunnelId: tunnel_id } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    return { closed };
  }

  @query({
    description: "Check whether a newer Connector release is available.",
    output: DeviceUpdateInfoSchema,
  })
  async check_update(ctx: RpcContext) {
    this.assertControlPlane(ctx);
    return this.controller.checkUpdate();
  }

  @mutates({
    description: "Rename this device locally; the new name is mirrored to the control plane by the Connector.",
    idempotent: true,
    input: {
      device_name: z.string().trim().min(1).max(128),
    },
    output: DeviceRenameResponseSchema,
  })
  async rename(device_name: string, ctx: RpcContext) {
    this.assertControlPlane(ctx);
    const name = device_name.trim();
    if (name.length === 0) {
      throw new MeshCallError("invalid_argument", "device_name must not be blank", {
        retryable: false,
        details: { field: "device_name", reason: "invalid_argument" },
      });
    }
    if (!this.controller.getActiveProfile()) {
      throw failedPrecondition("device_not_enrolled", "Device is not enrolled for remote access");
    }
    await this.controller.renameDevice(name);
    return { device_name: name };
  }

  @mutates({
    description: "Persist this device's indicator color locally (or null to clear).",
    idempotent: true,
    input: {
      device_color: z.string().trim().regex(/^[a-z0-9_-]{1,32}$/).nullable(),
    },
    output: DeviceSetColorResponseSchema,
  })
  async set_color(device_color: string | null, ctx: RpcContext) {
    this.assertControlPlane(ctx);
    const normalized = device_color === null ? null : device_color.trim().toLowerCase();
    if (!this.controller.getActiveProfile()) {
      throw failedPrecondition("device_not_enrolled", "Device is not enrolled for remote access");
    }
    if (this.controller.setDeviceColor) {
      await this.controller.setDeviceColor(normalized);
    }
    return { device_color: normalized };
  }

  @mutates({
    description:
      "Sign out this device locally and destroy its stored cloud credentials after remote sign-out on the control plane.",
    idempotent: true,
    destructive: true,
    input: {
      reason: z.string().max(256).optional(),
    },
    output: DeviceForceLogoutResponseSchema,
  })
  async force_logout(reason: string | undefined, ctx: RpcContext) {
    this.assertControlPlane(ctx);
    if (this.controller.forceLogout) {
      await this.controller.forceLogout(reason);
    }
    return { ok: true as const };
  }

  @mutates({
    description:
      "Shrink-only collaborator revocation: delete collaborator paired E2EE keys matching share_id or user_id and drop their active tunnels. Never removes owner keys.",
    idempotent: true,
    destructive: true,
    input: {
      share_id: z.string().min(1).max(128).optional(),
      user_id: z.string().min(1).max(128).optional(),
      tunnel_ids: z.array(z.string().min(1).max(256)).max(64).optional(),
    },
    output: DeviceRevokeCollaboratorClientsResponseSchema,
  })
  async revoke_collaborator_clients(
    share_id: string | undefined,
    user_id: string | undefined,
    tunnel_ids: string[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertControlPlane(ctx);
    if (!this.controller.revokeCollaboratorClients) {
      let closed = 0;
      for (const tid of tunnel_ids ?? []) {
        closed += await this.controller.closeTunnelSessions({ tunnelId: tid, reason: "share_revoked" });
      }
      return { revoked_clients: 0, closed_sessions: closed };
    }
    const res = await this.controller.revokeCollaboratorClients({
      ...(share_id !== undefined ? { shareId: share_id } : {}),
      ...(user_id !== undefined ? { userId: user_id } : {}),
      ...(tunnel_ids !== undefined ? { tunnelIds: tunnel_ids } : {}),
    });
    return {
      revoked_clients: res.revokedClients,
      closed_sessions: res.closedSessions,
    };
  }

  @mutates({
    description:
      "SAS pairing step 1: register the client's pairing request and commitment; awaits target device user Allow before releasing device public key and nonce_d.",
    input: {
      pairing_id: z.string().min(1).max(256),
      c_pub: z.string().min(1).max(64),
      client_label: z.string().trim().min(1).max(128),
      commit: z.string().min(1).max(64),
      platform: z.string().max(32).optional(),
      role: z.enum(["owner", "collaborator"]).optional(),
      share_id: z.string().min(1).max(128).optional(),
      requester_user_id: z.string().min(1).max(128).optional(),
      requester_display_name: z.string().max(256).optional(),
      requester_email: z.string().max(320).optional(),
    },
    output: DevicePairingStartResponseSchema,
  })
  async pairing_start(
    pairing_id: string,
    c_pub: string,
    client_label: string,
    commit: string,
    platform: string | undefined,
    role: "owner" | "collaborator" | undefined,
    share_id: string | undefined,
    requester_user_id: string | undefined,
    requester_display_name: string | undefined,
    requester_email: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertControlPlane(ctx);
    const profile = this.requirePairingProfile();
    const started = this.pairing.pairingStart({
      profileId: profile.profileId,
      deviceId: profile.deviceId,
      devicePubKeyBase64Url: profile.devicePublicKey,
      pairingId: pairing_id,
      clientPubKeyBase64Url: c_pub,
      clientLabel: client_label.trim(),
      platform: platform ?? null,
      commitBase64Url: commit,
      ...(role !== undefined ? { role } : {}),
      ...(share_id !== undefined ? { shareId: share_id } : {}),
      ...(requester_user_id !== undefined ? { requesterUserId: requester_user_id } : {}),
      ...(requester_display_name !== undefined ? { requesterDisplayName: requester_display_name } : {}),
      ...(requester_email !== undefined ? { requesterEmail: requester_email } : {}),
    });
    return {
      device_id: started.device_id,
      status: started.status,
      expires_at: started.expires_at,
    };
  }

  @mutates({
    description:
      "SAS pairing step 3: single-use reveal of nonce_c after target device Allow; verifies the commitment. The confirmation code is never returned here.",
    input: {
      pairing_id: z.string().min(1).max(256),
      nonce_c: z.string().min(1).max(64),
    },
    output: DevicePairingStatusResponseSchema,
  })
  async pairing_reveal(pairing_id: string, nonce_c: string, ctx: RpcContext) {
    this.assertControlPlane(ctx);
    const profile = this.requirePairingProfile();
    const result = this.pairing.pairingReveal({
      profileId: profile.profileId,
      pairingId: pairing_id,
      nonceCBase64Url: nonce_c,
    });
    return {
      pairing_id: result.pairing_id,
      device_id: result.device_id,
      status: result.status,
      expires_at: result.expires_at,
      d_pub: result.d_pub,
      nonce_d: result.nonce_d,
    };
  }

  @query({
    description:
      "Advisory pairing status for UI polling (whether the target device user allowed key exchange or confirmed the code). Never a trust signal and never returns the confirmation code.",
    input: {
      pairing_id: z.string().min(1).max(256),
    },
    output: DevicePairingStatusResponseSchema,
  })
  async pairing_status(pairing_id: string, ctx: RpcContext) {
    this.assertControlPlane(ctx);
    const profile = this.controller.getActiveProfile();
    if (!profile) throw failedPrecondition("device_not_enrolled", "Device is not enrolled for remote access");
    const result = this.pairing.pairingStatus({ profileId: profile.profileId, pairingId: pairing_id });
    return {
      pairing_id: result.pairing_id,
      device_id: result.device_id,
      status: result.status,
      expires_at: result.expires_at,
      d_pub: result.d_pub,
      nonce_d: result.nonce_d,
    };
  }
}
