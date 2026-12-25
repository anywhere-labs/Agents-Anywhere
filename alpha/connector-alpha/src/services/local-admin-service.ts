/**
 * `aa.v3.LocalAdmin` MeshCall RPC schema & validation facade delegating local host administration
 * to `LocalAdminController` (`ConnectorHost`): auth/Device Flow/handoff, online/offline & security
 * mode switching, MCP policy, proxy settings, SAS pairing approvals, LAN peers, and Desktop updates.
 *
 * Invariants:
 * - Surface isolation: mounted ONLY on `LocalMesh` (`127.0.0.1`) for `local_admin` callers;
 *   never exposed on `RemoteMesh` or `LanMesh`.
 * - Secret isolation: `LocalAdminAuthStatusSchema` must never include access/refresh tokens;
 *   token retrieval is isolated to explicit `get_access_token`.
 * - `allow_cloud_mcp` is always `false` while offline or in `encrypted` mode; `setMcpPolicy`
 *   requires at least one of `allow_local_mcp` or `allow_cloud_mcp`.
 *
 * Gotchas:
 * - Updating schemas here also affects `desktop-v3/generated/local-admin.ts` (`yarn contracts:generate`)
 *   and `orches-cli/internal/mcp/local_admin.go`.
 */
import {
  InvalidArgumentError,
  MeshCallError,
  mutates,
  query,
  service,
  stream,
  z,
  type RpcContext,
} from "meshcall";

import { assertX25519PublicKey, getCurrentCaller, mcpForbiddenError, type CallerIdentity } from "../common/caller.js";
import {
  proxyConfigToWire,
  validateProxyConfigInput,
  type ProxyConfig,
  type ProxyMode,
  type ProxySettingsWire,
} from "../common/network-proxy.js";
import { DeviceModeSchema, type DeviceMode } from "../contracts/timeline-types.js";
import { localClientPrincipal, resolveLocalClientScopes } from "../host/local-router-host.js";
import type {
  SasPairingDecision,
  SasPairingEvent,
  SasPairingListener,
  SasPairingResolveResult,
  SasPairingView,
} from "../security/sas-pairing.js";
import {
  LanBindModeSchema,
  LanDiscoveredDeviceSchema,
  LanEndpointSpecSchema,
  LanHelloPayloadSchema,
  LanPairedClientInfoSchema,
  LanPeerInfoSchema,
  LanStatusSchema,
  LAN_PAIRING_PROFILE_ID,
  type LanBindMode,
  type LanDiscoveredDevice,
  type LanHelloPayload,
  type LanPairedClientInfo,
  type LanPeerInfo,
  type LanStatus,
} from "../runtime/lan/types.js";
import type { LanPairingQrResult } from "../runtime/lan/lan-gateway.js";
import type { PollLanPeerPairingResult, StartLanPeerPairingResult } from "../runtime/lan/lan-peer-pool.js";
import type { PairedClientRecord } from "../storage/state-db.js";
import {
  PairedClientInfoSchema,
  PairedClientsListResponseSchema,
  RevokePairedClientResponseSchema,
} from "./device-service.js";

export const LOCAL_ADMIN_SERVICE_NAME = "aa.v3.LocalAdmin";

// ── schemas ──────────────────────────────────────────────────────────────────────────────────────────────────────

export const LocalAdminUserSchema = z
  .object({
    id: z.string(),
    email: z.string().optional(),
    name: z.string().optional(),
  })
  .meta({ id: "LocalAdminUser" });

export const LocalAdminAccessLevelSchema = z.enum(["device", "full"]);
export const LocalAdminConnectionSchema = z.enum(["offline", "connecting", "online", "error"]);
import { ProxyModeSchema, ProxySettingsInputSchema, ProxySettingsSchema } from "../common/proxy-schemas.js";
import {
  DeviceRemoteUpdateStateSchema,
  LocalAdminHostUpdateActionSchema,
  LocalAdminHostUpdateCommandSchema,
  type DeviceRemoteUpdateState,
  type LocalAdminHostUpdateAction,
  type LocalAdminHostUpdateCommand,
} from "../common/remote-update-schemas.js";
export {
  ProxyModeSchema,
  ProxySettingsInputSchema,
  ProxySettingsSchema,
  DeviceRemoteUpdateStateSchema,
  LocalAdminHostUpdateActionSchema,
  LocalAdminHostUpdateCommandSchema,
};
export type { DeviceRemoteUpdateState, LocalAdminHostUpdateAction, LocalAdminHostUpdateCommand };

export const LocalAdminStatusSchema = z
  .object({
    pid: z.number().int().nonnegative(),
    instance_nonce: z.string(),
    host_mode: z.enum(["cli", "rpc"]),
    connector_version: z.string(),
    data_dir: z.string(),
    started_at: z.string(),
    router_url: z.string(),
    http_url: z.string().nullable(),
    logged_in: z.boolean(),
    online: z.boolean(),
    /** Mode of the active profile's binding; `null` before the first enrollment choice. */
    mode: DeviceModeSchema.nullable(),
    /** `true` when logged in to a profile that has no binding yet: `online` must then pick a mode. */
    needs_enrollment_choice: z.boolean(),
    active_profile_id: z.string().nullable(),
    server_url: z.string().nullable(),
    user: LocalAdminUserSchema.nullable(),
    device_id: z.string().nullable(),
    device_name: z.string().nullable(),
    device_color: z.string().nullable(),
    allow_mcp: z.boolean(),
    /** Whether loopback (`127.0.0.1`) Local MCP is enabled on this computer. */
    allow_local_mcp: z.boolean(),
    /** Whether Cloud (`/mcp`) access to this computer is enabled (`false` offline or in `encrypted` mode). */
    allow_cloud_mcp: z.boolean(),
    /** Loopback Streamable HTTP MCP URL (`http://127.0.0.1:<port>/mcp`) while local MCP is active, else `null`. */
    mcp_url: z.string().nullable(),
    e2e_public_key: z.string().nullable(),
    connection: LocalAdminConnectionSchema,
    last_error: z.string().nullable(),
    /** Monotonic counter incremented whenever this device is signed out remotely (credentials revoked/deleted). */
    remote_logout_seq: z.number().int().nonnegative(),
    /** Optional LAN service enabled flag (v3.0.0-beta.9+). */
    lan_enabled: z.boolean().optional(),
    /** Optional LAN gateway running flag (v3.0.0-beta.9+). */
    lan_running: z.boolean().optional(),
    /** Optional active LAN gateway TCP port (v3.0.0-beta.9+). */
    lan_port: z.number().int().min(1).max(65535).nullable().optional(),
    /** Optional profile-independent LAN device id (v3.0.0-beta.9+). */
    lan_device_id: z.string().nullable().optional(),
    /** Optional per-device Product Improvement Program (anonymous telemetry) preference (defaults to true). */
    telemetry_enabled: z.boolean().optional(),
    /** Optional read-only flag: true when AA_TELEMETRY or DO_NOT_TRACK disables telemetry via environment. */
    telemetry_env_disabled: z.boolean().optional(),
  })
  .meta({ id: "LocalAdminStatus" });

export const LocalAdminPendingLoginSchema = z
  .object({
    server_url: z.string(),
    user_code: z.string(),
    verification_uri: z.string(),
    verification_uri_complete: z.string().nullable(),
    access_level: LocalAdminAccessLevelSchema,
    expires_at: z.string(),
  })
  .meta({ id: "LocalAdminPendingLogin" });

/** Never contains an access or refresh token. */
export const LocalAdminAuthStatusSchema = z
  .object({
    logged_in: z.boolean(),
    profile_id: z.string().nullable(),
    server_url: z.string().nullable(),
    user: LocalAdminUserSchema.nullable(),
    access_level: LocalAdminAccessLevelSchema.nullable(),
    expires_at: z.string().nullable(),
    needs_enrollment_choice: z.boolean(),
    pending_login: LocalAdminPendingLoginSchema.nullable(),
  })
  .meta({ id: "LocalAdminAuthStatus" });

export const LocalAdminLoginStartSchema = z
  .object({
    server_url: z.string(),
    user_code: z.string(),
    verification_uri: z.string(),
    verification_uri_complete: z.string().nullable(),
    access_level: LocalAdminAccessLevelSchema,
    expires_at: z.string(),
    interval_seconds: z.number().int().positive(),
  })
  .meta({ id: "LocalAdminLoginStart" });

export const LocalAdminLoginHandoffStartSchema = z
  .object({
    server_url: z.string(),
    user_id: z.string(),
    status: z.enum(["pending_web_confirm", "approved", "rejected", "expired"]),
    expires_at: z.string(),
    interval_seconds: z.number().int().positive(),
  })
  .meta({ id: "LocalAdminLoginHandoffStart" });

export const LocalAdminLoginStateSchema = z
  .object({
    status: z.enum(["none", "pending", "slow_down", "approved", "denied", "expired"]),
    interval_seconds: z.number().int().positive().nullable(),
    /** Present once `approved` (and as the settled state afterwards). */
    auth: LocalAdminAuthStatusSchema.nullable(),
  })
  .meta({ id: "LocalAdminLoginState" });

export const LocalAdminLoginCancelResponseSchema = z
  .object({
    cancelled: z.boolean(),
  })
  .meta({ id: "LocalAdminLoginCancelResponse" });

export const LocalAdminAccessTokenSchema = z
  .object({
    access_token: z.string(),
    access_level: LocalAdminAccessLevelSchema,
    expires_at: z.string().nullable(),
    server_url: z.string(),
    user_id: z.string(),
  })
  .meta({ id: "LocalAdminAccessToken" });

export const LocalAdminLogoutResponseSchema = z
  .object({
    logged_out: z.boolean(),
    unbound: z.boolean(),
  })
  .meta({ id: "LocalAdminLogoutResponse" });

export const LocalAdminShutdownResponseSchema = z
  .object({
    accepted: z.literal(true),
    pid: z.number().int().nonnegative(),
  })
  .meta({ id: "LocalAdminShutdownResponse" });

export const LocalAdminMcpResponseSchema = z
  .object({
    allow_mcp: z.boolean(),
    allow_local_mcp: z.boolean(),
    allow_cloud_mcp: z.boolean(),
    mcp_url: z.string().nullable(),
  })
  .meta({ id: "LocalAdminMcpResponse" });

export const LocalAdminLocalMcpConfigSchema = z
  .object({
    allow_mcp: z.boolean(),
    mode: DeviceModeSchema.nullable(),
    url: z.string().nullable(),
    token: z.string().nullable(),
    data_dir: z.string(),
    stdio_command: z.string(),
    stdio_args: z.array(z.string()),
    stdio_env: z.record(z.string(), z.string()),
  })
  .meta({ id: "LocalAdminLocalMcpConfig" });

export const LocalAdminLocalTunnelSchema = z
  .object({
    router_url: z.string(),
    http_url: z.string().nullable(),
    credential: z.string(),
    device_id: z.string(),
    tunnel_id: z.string(),
    principal: z.string(),
    expires_at: z.string(),
  })
  .meta({ id: "LocalAdminLocalTunnel" });

export const LocalAdminLocalTokenSchema = z
  .object({
    token: z.string(),
    token_id: z.string(),
    principal: z.string(),
    router_url: z.string(),
    scopes: z.array(z.string()),
    expires_at: z.string(),
  })
  .meta({ id: "LocalAdminLocalToken" });

export const SasPairingStatusSchema = z.enum([
  "awaiting_allow",
  "pending_reveal",
  "awaiting_approval",
  "approved",
  "rejected",
  "expired",
  "invalidated",
]);

export const LocalAdminPairingSchema = z
  .object({
    profile_id: z.string(),
    device_id: z.string(),
    pairing_id: z.string(),
    status: SasPairingStatusSchema,
    client_pub: z.string(),
    client_label: z.string(),
    platform: z.string().nullable(),
    /** The `XXXX-XXXX` confirmation code: only ever shown on the device side. `null` before reveal. */
    sas_code: z.string().nullable(),
    created_at: z.string(),
    expires_at: z.string(),
    updated_at: z.string(),
    role: z.enum(["owner", "collaborator"]).optional(),
    share_id: z.string().nullable().optional(),
    requester_user_id: z.string().nullable().optional(),
    requester_display_name: z.string().nullable().optional(),
    requester_email: z.string().nullable().optional(),
    /** Optional surface discriminator (`"remote"` for cloud SAS pairing, `"lan"` for LAN pairing). */
    surface: z.enum(["remote", "lan"]).optional(),
  })
  .meta({ id: "LocalAdminPairing" });

export const LocalAdminPairingListSchema = z
  .object({
    pairings: z.array(LocalAdminPairingSchema),
  })
  .meta({ id: "LocalAdminPairingList" });

export const LocalAdminPairingEventSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("snapshot"),
      pairings: z.array(LocalAdminPairingSchema),
    }),
    z.object({
      type: z.literal("pairing_updated"),
      pairing: LocalAdminPairingSchema,
    }),
    z.object({
      type: z.literal("lockout"),
      profile_id: z.string(),
      locked_until: z.string(),
      retry_after_seconds: z.number().int().nonnegative(),
      failure_count: z.number().int().nonnegative(),
      reason: z.enum(["sas_commit_mismatch", "pairing_rejected", "pairing_expired"]),
    }),
  ])
  .meta({ id: "LocalAdminPairingEvent" });

export const LocalAdminResolvePairingResponseSchema = z
  .object({
    pairing_id: z.string(),
    status: SasPairingStatusSchema,
    expires_at: z.string(),
    pairing: LocalAdminPairingSchema,
    paired_client: PairedClientInfoSchema.nullable(),
  })
  .meta({ id: "LocalAdminResolvePairingResponse" });

export const LocalAdminClearCacheResponseSchema = z
  .object({
    cleared: z.literal(true),
  })
  .meta({ id: "LocalAdminClearCacheResponse" });

export const LocalAdminTelemetryResponseSchema = z
  .object({
    telemetry_enabled: z.boolean(),
    telemetry_env_disabled: z.boolean(),
  })
  .meta({ id: "LocalAdminTelemetryResponse" });

export const LocalAdminLanPairingQrSchema = z
  .object({
    uri: z.string(),
    pair_token: z.string(),
    expires_at: z.string(),
    device_id: z.string(),
    device_name: z.string(),
    e2e_public_key: z.string(),
    port: z.number().int().min(1).max(65535),
    endpoints: z.array(LanEndpointSpecSchema),
  })
  .meta({ id: "LocalAdminLanPairingQr" });

export const LocalAdminLanPairedClientsResponseSchema = z
  .object({
    clients: z.array(LanPairedClientInfoSchema),
  })
  .meta({ id: "LocalAdminLanPairedClientsResponse" });

export const LocalAdminLanRevokeResponseSchema = z
  .object({
    revoked: z.boolean(),
  })
  .meta({ id: "LocalAdminLanRevokeResponse" });

export const LocalAdminLanDiscoverResponseSchema = z
  .object({
    devices: z.array(LanDiscoveredDeviceSchema),
  })
  .meta({ id: "LocalAdminLanDiscoverResponse" });

export const LocalAdminLanProbeResponseSchema = z
  .object({
    reachable: z.boolean(),
    endpoint: z.string().nullable(),
    hello: LanHelloPayloadSchema.nullable(),
    latency_ms: z.number().int().nonnegative().nullable(),
    error: z.string().nullable(),
  })
  .meta({ id: "LocalAdminLanProbeResponse" });

export const LocalAdminLanPeerPairStartResponseSchema = z
  .object({
    status: z.enum(["approved", "awaiting_allow", "pending_reveal", "awaiting_approval"]),
    pairing_id: z.string().nullable(),
    peer_device_id: z.string(),
    device_name: z.string(),
    sas_code: z.string().nullable(),
    endpoint: z.string(),
    peer: LanPeerInfoSchema.nullable(),
  })
  .meta({ id: "LocalAdminLanPeerPairStartResponse" });

export const LocalAdminLanPeerPairPollResponseSchema = z
  .object({
    pairing_id: z.string(),
    status: SasPairingStatusSchema,
    sas_code: z.string().nullable(),
    peer: LanPeerInfoSchema.nullable(),
  })
  .meta({ id: "LocalAdminLanPeerPairPollResponse" });

export const LocalAdminLanPeerPairCancelResponseSchema = z
  .object({
    cancelled: z.boolean(),
  })
  .meta({ id: "LocalAdminLanPeerPairCancelResponse" });

export const LocalAdminLanPeersResponseSchema = z
  .object({
    peers: z.array(LanPeerInfoSchema),
  })
  .meta({ id: "LocalAdminLanPeersResponse" });

export const LocalAdminLanPeerRemoveResponseSchema = z
  .object({
    removed: z.boolean(),
  })
  .meta({ id: "LocalAdminLanPeerRemoveResponse" });

export type LocalAdminStatus = z.infer<typeof LocalAdminStatusSchema>;
export type LocalAdminAuthStatus = z.infer<typeof LocalAdminAuthStatusSchema>;
export type LocalAdminLoginStart = z.infer<typeof LocalAdminLoginStartSchema>;
export type LocalAdminLoginHandoffStart = z.infer<typeof LocalAdminLoginHandoffStartSchema>;
export type LocalAdminLoginState = z.infer<typeof LocalAdminLoginStateSchema>;
export type LocalAdminLoginCancelResponse = z.infer<typeof LocalAdminLoginCancelResponseSchema>;
export type LocalAdminAccessToken = z.infer<typeof LocalAdminAccessTokenSchema>;
export type LocalAdminLocalTunnel = z.infer<typeof LocalAdminLocalTunnelSchema>;
export type LocalAdminLocalToken = z.infer<typeof LocalAdminLocalTokenSchema>;
export type LocalAdminLocalMcpConfig = z.infer<typeof LocalAdminLocalMcpConfigSchema>;
export type LocalAdminAccessLevel = z.infer<typeof LocalAdminAccessLevelSchema>;
export type LocalAdminPairing = z.infer<typeof LocalAdminPairingSchema>;
export type LocalAdminTelemetryResponse = z.infer<typeof LocalAdminTelemetryResponseSchema>;

// ── controller ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface LocalAdminLocalClientOptions {
  /** Already validated: a subset of the 7 business services. */
  scopes: string[];
  ttlSeconds?: number;
  /** Optional label (validated); becomes principal `local_client[:label]`. */
  principal?: string;
}

/**
 * What `ConnectorHost` implements. The service validates arguments, enforces `local_admin` callers and shapes
 * responses; every state change (profiles, tokens, pairing, router, cache) lives behind this interface.
 *
 * Errors thrown by the controller should be `MeshCallError`s (e.g. `failed_precondition`).
 */
export interface LocalAdminController {
  // lifecycle
  getStatus(): LocalAdminStatus | Promise<LocalAdminStatus>;
  /** Called on every status change; returns an unsubscribe function. */
  subscribeStatus(listener: (status: LocalAdminStatus) => void): () => void;
  /** Gracefully stop the Connector (invoked shortly after the `shutdown` response is sent). */
  shutdown(reason?: string): void | Promise<void>;

  // account
  getAuthStatus(): LocalAdminAuthStatus | Promise<LocalAdminAuthStatus>;
  loginStart(input: { serverUrl?: string; accessLevel: LocalAdminAccessLevel }): Promise<LocalAdminLoginStart>;
  /** Claim a Web-initiated Desktop Deep Link handoff login token (`POST /auth/mobile-login/request`). */
  loginHandoffStart(input: {
    serverUrl: string;
    userId: string;
    loginToken: string;
  }): Promise<LocalAdminLoginHandoffStart>;
  /** One poll of the pending login (`status: "none"` when there is none). */
  loginPoll(): Promise<LocalAdminLoginState>;
  /** Cancel any in-progress pending login and stop background polling. */
  loginCancel(): Promise<{ cancelled: boolean }> | { cancelled: boolean };
  /** Poll until a terminal state; must end (or throw) when `signal` aborts. */
  watchLogin(signal: AbortSignal): AsyncIterable<LocalAdminLoginState>;
  /** Auto-refreshed full user token. Only called while logged in. */
  getAccessToken(input: { minValiditySeconds?: number }): Promise<LocalAdminAccessToken>;
  logout(input: { unbind: boolean }): Promise<{ loggedOut: boolean; unbound: boolean }>;

  // online / mode
  /** `mode` is always present when `needs_enrollment_choice` was true. */
  goOnline(input: { mode?: DeviceMode }): Promise<void>;
  goOffline(): Promise<void>;
  switchMode(mode: DeviceMode): Promise<void>;
  /** Returns the new `allow_mcp`. Works offline, in normal mode, and (for loopback Local MCP only) in encrypted mode. */
  setMcp(allow: boolean): Promise<boolean>;
  /** Update Local (`127.0.0.1`) and/or Cloud (`/mcp`) MCP policies independently. */
  setMcpPolicy(input: {
    allowLocalMcp?: boolean;
    allowCloudMcp?: boolean;
  }): Promise<{ allowMcp: boolean; allowLocalMcp: boolean; allowCloudMcp: boolean }>;
  /** Local MCP endpoint + Bearer token + stdio launcher configuration (admin-only). */
  getLocalMcpConfig(): Promise<LocalAdminLocalMcpConfig> | LocalAdminLocalMcpConfig;
  /** Rotate the local MCP Bearer token and return the updated local MCP configuration. */
  rotateLocalMcpToken(): Promise<LocalAdminLocalMcpConfig> | LocalAdminLocalMcpConfig;
  /** Outbound network proxy for Agents Anywhere services (login, tunnel, drive, previews — never Agents). */
  getServiceProxy(): ProxyConfig | Promise<ProxyConfig>;
  /** Persist and immediately apply the service proxy configuration (reconnects cloud tunnel if online). */
  setServiceProxy(input: ProxyConfig): ProxyConfig | Promise<ProxyConfig>;
  /** Report the attached Desktop host's current update state so remote owners can observe progress. */
  reportHostUpdateState(state: DeviceRemoteUpdateState): DeviceRemoteUpdateState | Promise<DeviceRemoteUpdateState>;
  /** Subscribe to remote-triggered Desktop host update commands (`check` | `start` | `cancel` | `install`). */
  watchHostUpdateCommands(listener: (command: LocalAdminHostUpdateCommand) => void): () => void;

  // local access
  openLocalTunnel(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalTunnel>;
  issueLocalToken(input: LocalAdminLocalClientOptions): Promise<LocalAdminLocalToken>;

  // pairing (active profile)
  listPairings(includeTerminal: boolean): SasPairingView[];
  /** Events of the active profile. */
  watchPairings(listener: SasPairingListener): () => void;
  resolvePairing(input: {
    pairingId: string;
    decision: SasPairingDecision;
    expectedSasCode?: string;
  }): SasPairingResolveResult;

  // paired clients (active profile; throw `failed_precondition` / `no_active_profile` without one)
  listClients(): { profileId: string | null; clients: PairedClientRecord[] };
  addClient(input: { clientPubKey: string; clientLabel: string; platform?: string }): PairedClientRecord;
  /** Also drops the client's live sessions locally. */
  revokeClient(clientPubKey: string): boolean;

  clearCache(): void | Promise<void>;

  // Product Improvement Program (anonymous telemetry)
  setTelemetry?(enabled: boolean): Promise<{ telemetryEnabled: boolean; telemetryEnvDisabled: boolean }> | { telemetryEnabled: boolean; telemetryEnvDisabled: boolean };

  // LAN service & outbound LAN/VPN peers (independent of cloud profiles)
  getLanStatus?(): LanStatus | Promise<LanStatus>;
  updateLanSettings?(patch: {
    enabled?: boolean;
    port?: number;
    bindMode?: LanBindMode;
    selectedInterfaces?: string[];
    customEndpoints?: string[];
    mdnsEnabled?: boolean;
    allowJumpRelay?: boolean;
    allowBeingRelayed?: boolean;
  }): Promise<LanStatus>;
  createLanPairingQr?(ttlSeconds?: number): LanPairingQrResult | Promise<LanPairingQrResult>;
  listLanPairedClients?(): LanPairedClientInfo[];
  updateLanPairedClient?(input: {
    clientPubKey: string;
    allowRelayThrough?: boolean;
    clientLabel?: string;
  }): LanPairedClientInfo;
  revokeLanPairedClient?(clientPubKey: string): boolean;
  discoverLanDevices?(input: { timeoutMs?: number; knownDeviceIds?: string[] }): Promise<LanDiscoveredDevice[]>;
  probeLanEndpoints?(input: {
    endpoints: string[];
    expectedDeviceId?: string;
    expectedE2EPublicKey?: string;
  }): Promise<{
    reachable: boolean;
    endpoint: string | null;
    hello: LanHelloPayload | null;
    latency_ms: number | null;
    error: string | null;
  }>;
  startLanPeerPairing?(input: {
    uri?: string;
    endpoints?: string[];
    clientLabel?: string;
    allowRelay?: boolean;
    knownDeviceIds?: string[];
  }): Promise<StartLanPeerPairingResult>;
  pollLanPeerPairing?(pairingId: string): Promise<PollLanPeerPairingResult>;
  cancelLanPeerPairing?(pairingId: string): boolean;
  listLanPeers?(): LanPeerInfo[];
  updateLanPeer?(input: {
    peerDeviceId: string;
    allowRelay?: boolean;
    pinnedEndpoint?: string | null;
    customEndpoints?: string[];
    name?: string;
  }): LanPeerInfo;
  removeLanPeer?(peerDeviceId: string): Promise<boolean>;
  reconnectLanPeer?(peerDeviceId: string): Promise<LanPeerInfo>;
}

export interface LocalAdminServiceOptions {
  controller: LocalAdminController;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
  /** Delay between the `shutdown` response and the actual controller shutdown (default 100 ms). */
  shutdownDelayMs?: number;
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────

function defaultResolveCaller(ctx: RpcContext): CallerIdentity {
  const current = getCurrentCaller();
  if (current) return current;
  if (ctx.tunnel) {
    return {
      surface: "remote",
      kind: "remote_plain_client",
      clientId: `principal:${ctx.tunnel.principal}`,
      tunnelId: ctx.tunnel.id,
      tunnelSealed: ctx.tunnel.sealed,
    };
  }
  const principal = ctx.tokenPrincipal;
  if (principal?.startsWith("mcp:") || ctx.metadata["aa-caller"] === "mcp") {
    return { surface: "remote", kind: "mcp", clientId: `principal:${principal ?? "mcp"}` };
  }
  if (principal && (principal === "local_client" || principal.startsWith("local_client:"))) {
    return { surface: "local", kind: "local_client", clientId: `principal:${principal}`, tokenPrincipal: principal };
  }
  return {
    surface: "local",
    kind: "local_admin",
    clientId: "local:admin",
    ...(principal ? { tokenPrincipal: principal } : {}),
  };
}

function failedPrecondition(reason: string, message: string): MeshCallError {
  return new MeshCallError("failed_precondition", message, { retryable: false, details: { reason } });
}

function assertClientPubKey(value: string): string {
  return assertX25519PublicKey(value, { field: "client_pub_key", reason: "invalid_client_pub_key" });
}

/** Single-consumer async queue bridging a push-based subscription to an async generator. */
class EventQueue<T> {
  readonly #items: T[] = [];
  #wake: (() => void) | undefined;
  #closed = false;

  push(item: T): void {
    if (this.#closed) return;
    this.#items.push(item);
    this.#notify();
  }

  close(): void {
    this.#closed = true;
    this.#notify();
  }

  #notify(): void {
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  async *drain(signal: AbortSignal): AsyncGenerator<T> {
    const onAbort = () => this.close();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      while (true) {
        while (this.#items.length > 0) {
          if (signal.aborted) return;
          yield this.#items.shift()!;
        }
        if (this.#closed || signal.aborted) return;
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
      }
    } finally {
      this.#closed = true;
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function toPairingView(view: SasPairingView): z.infer<typeof LocalAdminPairingSchema> {
  return {
    profile_id: view.profile_id,
    device_id: view.device_id,
    pairing_id: view.pairing_id,
    status: view.status,
    client_pub: view.client_pub,
    client_label: view.client_label,
    platform: view.platform,
    sas_code: view.sas_code,
    created_at: view.created_at,
    expires_at: view.expires_at,
    updated_at: view.updated_at,
    role: view.role,
    share_id: view.share_id,
    requester_user_id: view.requester_user_id,
    requester_display_name: view.requester_display_name,
    requester_email: view.requester_email,
    surface: view.profile_id === LAN_PAIRING_PROFILE_ID ? ("lan" as const) : ("remote" as const),
  };
}

function toClientInfo(record: PairedClientRecord): z.infer<typeof PairedClientInfoSchema> {
  return {
    client_pub_key: record.clientPubKey,
    client_label: record.clientLabel,
    platform: record.platform,
    paired_at: record.pairedAt,
    last_seen_at: record.lastSeenAt,
    role: record.role,
    share_id: record.shareId,
    user_id: record.userId,
    user_display_name: record.userDisplayName,
  };
}

function toPairingEvent(event: SasPairingEvent): z.infer<typeof LocalAdminPairingEventSchema> {
  if (event.type === "pairing_updated") {
    return { type: "pairing_updated", pairing: toPairingView(event.pairing) };
  }
  return {
    type: "lockout",
    profile_id: event.profile_id,
    locked_until: event.locked_until,
    retry_after_seconds: event.retry_after_seconds,
    failure_count: event.failure_count,
    reason: event.reason,
  };
}

// ── service ──────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `aa.v3.LocalAdmin` (LocalMesh only, `targeted: false`): lifecycle, account login + token custody, explicit
 * online / mode choice, local tunnels / tokens, SAS pairing approval, paired-client allow-list and cache clearing.
 * Only the local host (Desktop main process / CLI) may call it; every method re-checks `caller.kind ===
 * "local_admin"` behind the router scopes and `DeviceGate`.
 */
@service(LOCAL_ADMIN_SERVICE_NAME, {
  targeted: false,
  description:
    "Local-only administration of this Connector for the Desktop main process and CLI: lifecycle and shutdown, account login and token custody, explicit online/mode enrollment, local tunnels and tokens, SAS pairing approval, paired client allow-list and cache clearing.",
})
export class LocalAdminService {
  private readonly controller: LocalAdminController;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;
  private readonly shutdownDelayMs: number;

  constructor(options: LocalAdminServiceOptions) {
    this.controller = options.controller;
    this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
    this.shutdownDelayMs = options.shutdownDelayMs ?? 100;
  }

  /** Defense in depth: LocalAdmin is never reachable for tunnels, local clients, MCP or the control plane. */
  private assertLocalAdmin(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "local_admin") return caller;
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError(LOCAL_ADMIN_SERVICE_NAME);
    }
    throw new MeshCallError("permission_denied", `${LOCAL_ADMIN_SERVICE_NAME} requires a local admin caller`, {
      retryable: false,
      details: { reason: "local_admin_only", caller_kind: caller.kind },
    });
  }

  private async requireLoggedIn(): Promise<LocalAdminAuthStatus> {
    const auth = await this.controller.getAuthStatus();
    if (!auth.logged_in) throw failedPrecondition("not_logged_in", "Not logged in to a server");
    return auth;
  }

  // ── lifecycle ──────────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "Connector status: pid, instance nonce, host mode, version, data dir, login / online state, mode and whether an enrollment choice is pending.",
    output: LocalAdminStatusSchema,
  })
  async status(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return this.controller.getStatus();
  }

  @stream({
    description:
      "Stream the Connector status: the current status first, then a full status on every change (drives tray and UI).",
    output: LocalAdminStatusSchema,
  })
  async *watch_status(ctx: RpcContext): AsyncIterable<LocalAdminStatus> {
    this.assertLocalAdmin(ctx);
    if (ctx.signal.aborted) return;
    const queue = new EventQueue<LocalAdminStatus>();
    const unsubscribe = this.controller.subscribeStatus((status) => queue.push(status));
    try {
      queue.push(await this.controller.getStatus());
      yield* queue.drain(ctx.signal);
    } finally {
      unsubscribe();
    }
  }

  @mutates({
    description:
      "Gracefully shut the Connector down shortly after this call returns; every client and tunnel is disconnected.",
    destructive: true,
    output: LocalAdminShutdownResponseSchema,
    input: {
      reason: z.string().max(256).optional(),
    },
  })
  async shutdown(reason: string | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const { pid } = await this.controller.getStatus();
    const timer = setTimeout(() => {
      void Promise.resolve(this.controller.shutdown(reason)).catch(() => undefined);
    }, this.shutdownDelayMs);
    timer.unref();
    return { accepted: true as const, pid };
  }

  // ── account ────────────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "Login state of the active profile (server, user, access level, expiry, pending login). Never returns tokens.",
    output: LocalAdminAuthStatusSchema,
  })
  async auth_status(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return this.controller.getAuthStatus();
  }

  @mutates({
    description:
      "Start the unified Device Flow login (no device is registered and nothing connects yet); returns the user code and verification link.",
    input: {
      server_url: z.string().url().optional(),
      access_level: LocalAdminAccessLevelSchema.optional(),
    },
    output: LocalAdminLoginStartSchema,
  })
  async login_start(server_url: string | undefined, access_level: LocalAdminAccessLevel | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (server_url !== undefined && !/^https?:\/\//iu.test(server_url)) {
      throw new InvalidArgumentError("server_url must be an http(s) URL", {
        details: { field: "server_url", reason: "invalid_server_url" },
      });
    }
    return this.controller.loginStart({
      ...(server_url !== undefined ? { serverUrl: server_url } : {}),
      accessLevel: access_level ?? "device",
    });
  }

  @mutates({
    description:
      "Claim a Web-initiated single-use desktop login token so the signed-in browser tab can confirm and complete login via login_poll/login_watch.",
    input: {
      server_url: z.string().url(),
      user_id: z.string().min(1).max(128),
      login_token: z.string().min(20).max(256),
    },
    output: LocalAdminLoginHandoffStartSchema,
  })
  async login_handoff_start(server_url: string, user_id: string, login_token: string, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (!/^https?:\/\//iu.test(server_url)) {
      throw new InvalidArgumentError("server_url must be an http(s) URL", {
        details: { field: "server_url", reason: "invalid_server_url" },
      });
    }
    return this.controller.loginHandoffStart({
      serverUrl: server_url,
      userId: user_id.trim(),
      loginToken: login_token.trim(),
    });
  }

  @mutates({
    description:
      "Poll the pending login once; on approval the credentials are stored for the profile and the state becomes approved.",
    output: LocalAdminLoginStateSchema,
  })
  async login_poll(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return this.controller.loginPoll();
  }

  @mutates({
    description:
      "Cancel any pending Device Flow login, clearing the pending code and ending active login_watch streams.",
    idempotent: true,
    output: LocalAdminLoginCancelResponseSchema,
  })
  async login_cancel(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return this.controller.loginCancel();
  }

  @stream({
    description:
      "Stream login progress until the pending login is approved, denied or expired (the stream ends after the terminal state).",
    output: LocalAdminLoginStateSchema,
  })
  async *login_watch(ctx: RpcContext): AsyncIterable<LocalAdminLoginState> {
    this.assertLocalAdmin(ctx);
    if (ctx.signal.aborted) return;
    for await (const state of this.controller.watchLogin(ctx.signal)) {
      if (ctx.signal.aborted) return;
      yield state;
    }
  }

  @mutates({
    description:
      "Return the auto-refreshed full-level user access token held for the active profile so the Desktop host can call the Server with it.",
    idempotent: true,
    input: {
      min_validity_seconds: z.number().int().min(0).max(3600).optional(),
    },
    output: LocalAdminAccessTokenSchema,
  })
  async get_access_token(min_validity_seconds: number | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    await this.requireLoggedIn();
    return this.controller.getAccessToken({
      ...(min_validity_seconds !== undefined ? { minValiditySeconds: min_validity_seconds } : {}),
    });
  }

  @mutates({
    description:
      "Log out: disconnect from the control plane, revoke the refresh token and clear credentials. With unbind=true also delete the device on the Server and its profile, keys and paired clients.",
    destructive: true,
    idempotent: true,
    input: {
      unbind: z.boolean().optional(),
    },
    output: LocalAdminLogoutResponseSchema,
  })
  async logout(unbind: boolean | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const result = await this.controller.logout({ unbind: unbind ?? false });
    return { logged_out: result.loggedOut, unbound: result.unbound };
  }

  // ── online / mode ──────────────────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Enroll / connect to the control plane. The first enrollment of a profile requires an explicit mode (encrypted or normal, no default).",
    idempotent: true,
    input: {
      mode: DeviceModeSchema.optional(),
    },
    output: LocalAdminStatusSchema,
  })
  async online(mode: DeviceMode | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const status = await this.controller.getStatus();
    if (!status.logged_in) throw failedPrecondition("not_logged_in", "Log in before going online");
    if (mode === undefined && status.needs_enrollment_choice) {
      throw new InvalidArgumentError("mode is required on the first enrollment of this profile", {
        details: { field: "mode", reason: "mode_required", allowed: ["encrypted", "normal"] },
      });
    }
    if (mode !== undefined && status.mode !== null && status.mode !== mode) {
      throw failedPrecondition("mode_already_set", "Profile is already enrolled with another mode; use switch_mode");
    }
    await this.controller.goOnline(mode !== undefined ? { mode } : {});
    return this.controller.getStatus();
  }

  @mutates({
    description: "Disconnect from the control plane and return to offline (local-only) operation; the enrollment is kept.",
    idempotent: true,
    output: LocalAdminStatusSchema,
  })
  async offline(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    await this.controller.goOffline();
    return this.controller.getStatus();
  }

  @mutates({
    description:
      "Switch an enrolled profile between encrypted and normal mode; the connection is re-established under the new policy.",
    idempotent: true,
    input: {
      mode: DeviceModeSchema,
    },
    output: LocalAdminStatusSchema,
  })
  async switch_mode(mode: DeviceMode, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const status = await this.controller.getStatus();
    if (status.mode === null) throw failedPrecondition("not_enrolled", "Profile has no enrollment yet; use online");
    if (status.mode !== mode) await this.controller.switchMode(mode);
    return this.controller.getStatus();
  }

  @mutates({
    description:
      "Allow or deny MCP access to this device (in encrypted mode, controls only local 127.0.0.1 loopback MCP; Cloud MCP stays disabled).",
    idempotent: true,
    input: {
      allow: z.boolean(),
    },
    output: LocalAdminMcpResponseSchema,
  })
  async set_mcp(allow: boolean, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const next = await this.controller.setMcp(allow);
    const updated = await this.controller.getStatus();
    return {
      allow_mcp: next,
      allow_local_mcp: updated.allow_local_mcp,
      allow_cloud_mcp: updated.allow_cloud_mcp,
      mcp_url: updated.mcp_url,
    };
  }

  @mutates({
    description:
      "Independently update Local (127.0.0.1 loopback) and/or Cloud (/mcp) external tool access policies. Enabling Cloud MCP requires online standard protection and is rejected in end-to-end encrypted mode.",
    idempotent: true,
    input: {
      allow_local_mcp: z.boolean().optional(),
      allow_cloud_mcp: z.boolean().optional(),
    },
    output: LocalAdminMcpResponseSchema,
  })
  async set_mcp_policy(
    allow_local_mcp: boolean | undefined,
    allow_cloud_mcp: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertLocalAdmin(ctx);
    if (allow_local_mcp === undefined && allow_cloud_mcp === undefined) {
      throw new InvalidArgumentError("At least one of allow_local_mcp or allow_cloud_mcp is required", {
        details: { field: "allow_local_mcp", reason: "empty_mcp_policy_patch" },
      });
    }
    const next = await this.controller.setMcpPolicy({
      ...(allow_local_mcp !== undefined ? { allowLocalMcp: allow_local_mcp } : {}),
      ...(allow_cloud_mcp !== undefined ? { allowCloudMcp: allow_cloud_mcp } : {}),
    });
    const updated = await this.controller.getStatus();
    return {
      allow_mcp: next.allowMcp,
      allow_local_mcp: next.allowLocalMcp,
      allow_cloud_mcp: next.allowCloudMcp,
      mcp_url: updated.mcp_url,
    };
  }

  @query({
    description:
      "Return the local MCP Streamable HTTP endpoint, Bearer token, and stdio command configuration for external clients and Orches.",
    output: LocalAdminLocalMcpConfigSchema,
  })
  async get_local_mcp(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return this.controller.getLocalMcpConfig();
  }

  @mutates({
    description: "Rotate the local MCP Bearer token and return the updated local MCP configuration.",
    idempotent: false,
    output: LocalAdminLocalMcpConfigSchema,
  })
  async rotate_local_mcp_token(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return this.controller.rotateLocalMcpToken();
  }

  // ── local access ───────────────────────────────────────────────────────────────────────────────────────────────

  private localClientOptions(
    scopes: string[] | undefined,
    ttlSeconds: number | undefined,
    principal: string | undefined,
  ): LocalAdminLocalClientOptions {
    const resolved = resolveLocalClientScopes(scopes);
    if (principal !== undefined) localClientPrincipal(principal); // validates the label
    return {
      scopes: resolved,
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      ...(principal !== undefined ? { principal } : {}),
    };
  }

  @mutates({
    description:
      "Open a plain local tunnel (mtun_) to this device's business services for a local client such as the Desktop renderer; scopes are limited to the business services.",
    input: {
      scopes: z.array(z.string().min(1)).min(1).max(16).optional(),
      ttl_seconds: z.number().int().min(60).max(86_400).optional(),
      principal: z.string().min(1).max(80).optional(),
    },
    output: LocalAdminLocalTunnelSchema,
  })
  async open_local_tunnel(
    scopes: string[] | undefined,
    ttl_seconds: number | undefined,
    principal: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertLocalAdmin(ctx);
    return this.controller.openLocalTunnel(this.localClientOptions(scopes, ttl_seconds, principal));
  }

  @mutates({
    description:
      "Issue a scoped local Router token (mt_) for a local client or SDK; scopes are limited to the business services and never include LocalAdmin or DeviceAdmin.",
    input: {
      scopes: z.array(z.string().min(1)).min(1).max(16).optional(),
      ttl_seconds: z.number().int().min(60).max(86_400).optional(),
      principal: z.string().min(1).max(80).optional(),
    },
    output: LocalAdminLocalTokenSchema,
  })
  async issue_local_token(
    scopes: string[] | undefined,
    ttl_seconds: number | undefined,
    principal: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertLocalAdmin(ctx);
    return this.controller.issueLocalToken(this.localClientOptions(scopes, ttl_seconds, principal));
  }

  // ── pairing ────────────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "List SAS pairings of the active profile, including the confirmation code for those awaiting approval (device side only).",
    input: {
      include_terminal: z.boolean().optional(),
    },
    output: LocalAdminPairingListSchema,
  })
  async list_pairings(include_terminal: boolean | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return { pairings: this.controller.listPairings(include_terminal ?? false).map(toPairingView) };
  }

  @stream({
    description:
      "Stream pairing approvals: a snapshot of active pairings first, then every pairing update and brute-force lockout alert.",
    output: LocalAdminPairingEventSchema,
  })
  async *watch_pairings(ctx: RpcContext): AsyncIterable<z.infer<typeof LocalAdminPairingEventSchema>> {
    this.assertLocalAdmin(ctx);
    if (ctx.signal.aborted) return;
    const queue = new EventQueue<z.infer<typeof LocalAdminPairingEventSchema>>();
    // Subscribe before taking the snapshot so no update falls between the two.
    const unsubscribe = this.controller.watchPairings((event) => queue.push(toPairingEvent(event)));
    try {
      yield { type: "snapshot", pairings: this.controller.listPairings(false).map(toPairingView) };
      yield* queue.drain(ctx.signal);
    } finally {
      unsubscribe();
    }
  }

  @mutates({
    description:
      "Allow, approve, or reject a SAS pairing as the local user. Allow unlocks key exchange (pending_reveal); approve while awaiting_approval adds the client to the allow-list (optional sas_code must match).",
    input: {
      pairing_id: z.string().min(1).max(256),
      decision: z.enum(["allow", "approve", "reject"]),
      sas_code: z.string().min(1).max(32).optional(),
    },
    output: LocalAdminResolvePairingResponseSchema,
  })
  async resolve_pairing(
    pairing_id: string,
    decision: SasPairingDecision,
    sas_code: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertLocalAdmin(ctx);
    const result = this.controller.resolvePairing({
      pairingId: pairing_id,
      decision,
      ...(sas_code !== undefined ? { expectedSasCode: sas_code } : {}),
    });
    return {
      pairing_id: result.pairing_id,
      status: result.status,
      expires_at: result.expires_at,
      pairing: toPairingView(result.pairing),
      paired_client: result.paired_client ? toClientInfo(result.paired_client) : null,
    };
  }

  // ── paired clients ─────────────────────────────────────────────────────────────────────────────────────────────

  @query({
    description: "List paired client public keys allowed to connect to the active profile in encrypted mode.",
    output: PairedClientsListResponseSchema,
  })
  async list_clients(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const { profileId, clients } = this.controller.listClients();
    return { profile_id: profileId, clients: clients.map(toClientInfo) };
  }

  @mutates({
    description:
      "Add a client public key to the active profile's allow-list without a SAS pairing (headless provisioning by the local user).",
    idempotent: true,
    input: {
      client_pub_key: z.string().min(1).max(64),
      client_label: z.string().trim().min(1).max(128),
      platform: z.string().max(32).optional(),
    },
    output: PairedClientInfoSchema,
  })
  async add_client(client_pub_key: string, client_label: string, platform: string | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const record = this.controller.addClient({
      clientPubKey: assertClientPubKey(client_pub_key),
      clientLabel: client_label.trim(),
      ...(platform !== undefined ? { platform } : {}),
    });
    return toClientInfo(record);
  }

  @mutates({
    description:
      "Revoke a paired client: remove its public key from the allow-list and immediately drop its live sessions.",
    destructive: true,
    idempotent: true,
    input: {
      client_pub_key: z.string().min(1).max(64),
    },
    output: RevokePairedClientResponseSchema,
  })
  async revoke_client(client_pub_key: string, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return { client_pub_key, revoked: this.controller.revokeClient(client_pub_key) };
  }

  // ── service network proxy ──────────────────────────────────────────────────────────────────────────────────────

  @query({
    description:
      "Read this device's outbound proxy configuration for connecting to Agents Anywhere services (login, tunnel, cloud drive, previews). Never applies to Agents.",
    output: ProxySettingsSchema,
  })
  async get_service_proxy(ctx: RpcContext): Promise<ProxySettingsWire> {
    this.assertLocalAdmin(ctx);
    const config = await this.controller.getServiceProxy();
    return proxyConfigToWire(config);
  }

  @mutates({
    description:
      "Configure this device's outbound proxy for Agents Anywhere services (`system` | `direct` | `custom`). Immediately applied to control-plane requests and cloud tunnels without affecting Agent subprocesses.",
    idempotent: true,
    input: {
      mode: ProxyModeSchema,
      url: z.string().nullable().optional(),
      no_proxy: z.string().nullable().optional(),
    },
    output: ProxySettingsSchema,
  })
  async set_service_proxy(
    mode: ProxyMode,
    url: string | null | undefined,
    no_proxy: string | null | undefined,
    ctx: RpcContext,
  ): Promise<ProxySettingsWire> {
    this.assertLocalAdmin(ctx);
    let validated: ProxyConfig;
    try {
      validated = validateProxyConfigInput({ mode, url, no_proxy });
    } catch (err) {
      throw new InvalidArgumentError(err instanceof Error ? err.message : "Invalid proxy settings", {
        details: { field: "url", reason: "invalid_proxy" },
      });
    }
    const saved = await this.controller.setServiceProxy(validated);
    return proxyConfigToWire(saved);
  }

  // ── host Desktop remote update bridge ──────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Report the attached Desktop host's update status and download progress so remote owners can monitor and control updates via aa.v3.Device.",
    idempotent: true,
    input: {
      state: DeviceRemoteUpdateStateSchema,
    },
    output: DeviceRemoteUpdateStateSchema,
  })
  async report_host_update_state(state: DeviceRemoteUpdateState, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    return this.controller.reportHostUpdateState(state);
  }

  @stream({
    description:
      "Stream remote-triggered Desktop host update commands (check, start, cancel, install). When this stream disconnects, the Connector reverts remote update support to unsupported.",
    output: LocalAdminHostUpdateCommandSchema,
  })
  async *watch_host_update_commands(ctx: RpcContext): AsyncIterable<LocalAdminHostUpdateCommand> {
    this.assertLocalAdmin(ctx);
    if (ctx.signal.aborted) return;
    const queue = new EventQueue<LocalAdminHostUpdateCommand>();
    const unsubscribe = this.controller.watchHostUpdateCommands((command) => queue.push(command));
    try {
      yield* queue.drain(ctx.signal);
    } finally {
      unsubscribe();
    }
  }

  // ── cache ──────────────────────────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description: "Delete the rebuildable disk cache (agent scan, capabilities, cached session lists); state.db is untouched.",
    idempotent: true,
    output: LocalAdminClearCacheResponseSchema,
  })
  async clear_cache(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    await this.controller.clearCache();
    return { cleared: true as const };
  }

  // ── telemetry ──────────────────────────────────────────────────────────────────────────────────────────────────

  @mutates({
    description:
      "Enable or disable this device's Product Improvement Program (anonymous telemetry & diagnostics) preference. Environment opt-out variables (AA_TELEMETRY / DO_NOT_TRACK) still take precedence when set.",
    idempotent: true,
    input: {
      enabled: z.boolean(),
    },
    output: LocalAdminTelemetryResponseSchema,
  })
  async set_telemetry(enabled: boolean, ctx: RpcContext): Promise<LocalAdminTelemetryResponse> {
    this.assertLocalAdmin(ctx);
    if (!this.controller.setTelemetry) {
      throw new MeshCallError("unimplemented", "Telemetry preference control is not available on this Connector", {
        retryable: false,
      });
    }
    const result = await this.controller.setTelemetry(enabled);
    return {
      telemetry_enabled: result.telemetryEnabled,
      telemetry_env_disabled: result.telemetryEnvDisabled,
    };
  }

  // ── LAN service & outbound LAN/VPN peers ───────────────────────────────────────────────────────────────────────

  @query({
    description:
      "Return the independent LAN/VPN service status, bound port, detected network interfaces, advertised endpoints, and relay settings.",
    output: LanStatusSchema,
  })
  async lan_status(ctx: RpcContext): Promise<LanStatus> {
    this.assertLocalAdmin(ctx);
    if (!this.controller.getLanStatus) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return await this.controller.getLanStatus();
  }

  @mutates({
    description:
      "Update and immediately apply LAN/VPN service settings (enable/disable, port, bind interfaces, custom endpoints, mDNS, 1-hop jump relay toggles).",
    idempotent: true,
    input: {
      enabled: z.boolean().optional(),
      port: z.number().int().min(0).max(65535).optional(),
      bind_mode: LanBindModeSchema.optional(),
      selected_interfaces: z.array(z.string().min(1).max(64)).optional(),
      custom_endpoints: z.array(z.string().min(1).max(255)).optional(),
      mdns_enabled: z.boolean().optional(),
      allow_jump_relay: z.boolean().optional(),
      allow_being_relayed: z.boolean().optional(),
    },
    output: LanStatusSchema,
  })
  async lan_update_settings(
    enabled: boolean | undefined,
    port: number | undefined,
    bind_mode: LanBindMode | undefined,
    selected_interfaces: string[] | undefined,
    custom_endpoints: string[] | undefined,
    mdns_enabled: boolean | undefined,
    allow_jump_relay: boolean | undefined,
    allow_being_relayed: boolean | undefined,
    ctx: RpcContext,
  ): Promise<LanStatus> {
    this.assertLocalAdmin(ctx);
    if (!this.controller.updateLanSettings) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return await this.controller.updateLanSettings({
      ...(enabled !== undefined ? { enabled } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(bind_mode !== undefined ? { bindMode: bind_mode } : {}),
      ...(selected_interfaces !== undefined ? { selectedInterfaces: selected_interfaces } : {}),
      ...(custom_endpoints !== undefined ? { customEndpoints: custom_endpoints } : {}),
      ...(mdns_enabled !== undefined ? { mdnsEnabled: mdns_enabled } : {}),
      ...(allow_jump_relay !== undefined ? { allowJumpRelay: allow_jump_relay } : {}),
      ...(allow_being_relayed !== undefined ? { allowBeingRelayed: allow_being_relayed } : {}),
    });
  }

  @mutates({
    description:
      "Generate a short-lived single-use LAN pairing QR URI (`aa-lan://v1?...`) bundling all advertised LAN/VPN endpoints and a one-time pairing token.",
    idempotent: false,
    input: {
      ttl_seconds: z.number().int().min(30).max(1800).optional(),
    },
    output: LocalAdminLanPairingQrSchema,
  })
  async lan_create_pairing_qr(ttl_seconds: number | undefined, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.createLanPairingQr) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return await this.controller.createLanPairingQr(ttl_seconds);
  }

  @query({
    description: "List paired inbound LAN clients (stored independently from cloud account paired clients).",
    output: LocalAdminLanPairedClientsResponseSchema,
  })
  async lan_list_paired_clients(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.listLanPairedClients) {
      return { clients: [] };
    }
    return { clients: this.controller.listLanPairedClients() };
  }

  @mutates({
    description: "Update a paired inbound LAN client's label or whether it may relay 1-hop jump calls into this device.",
    idempotent: true,
    input: {
      client_pub_key: z.string().min(1),
      allow_relay_through: z.boolean().optional(),
      client_label: z.string().trim().min(1).max(80).optional(),
    },
    output: LanPairedClientInfoSchema,
  })
  async lan_update_paired_client(
    client_pub_key: string,
    allow_relay_through: boolean | undefined,
    client_label: string | undefined,
    ctx: RpcContext,
  ): Promise<LanPairedClientInfo> {
    this.assertLocalAdmin(ctx);
    const key = assertX25519PublicKey(client_pub_key);
    if (!this.controller.updateLanPairedClient) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return this.controller.updateLanPairedClient({
      clientPubKey: key,
      ...(allow_relay_through !== undefined ? { allowRelayThrough: allow_relay_through } : {}),
      ...(client_label !== undefined ? { clientLabel: client_label } : {}),
    });
  }

  @mutates({
    description: "Revoke a paired inbound LAN client and immediately abort its active LanMesh sessions.",
    destructive: true,
    input: {
      client_pub_key: z.string().min(1),
    },
    output: LocalAdminLanRevokeResponseSchema,
  })
  async lan_revoke_paired_client(client_pub_key: string, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    const key = assertX25519PublicKey(client_pub_key);
    if (!this.controller.revokeLanPairedClient) {
      return { revoked: false };
    }
    return { revoked: this.controller.revokeLanPairedClient(key) };
  }

  @query({
    description: "Discover nearby Agents Anywhere LAN hosts via mDNS (`_agents-anywhere._tcp.local`).",
    input: {
      timeout_ms: z.number().int().min(300).max(8000).optional(),
      known_device_ids: z.array(z.string().min(1)).optional(),
    },
    output: LocalAdminLanDiscoverResponseSchema,
  })
  async lan_discover(
    timeout_ms: number | undefined,
    known_device_ids: string[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.discoverLanDevices) {
      return { devices: [] };
    }
    const devices = await this.controller.discoverLanDevices({
      ...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
      ...(known_device_ids !== undefined ? { knownDeviceIds: known_device_ids } : {}),
    });
    return { devices };
  }

  @query({
    description: "Probe one or more candidate LAN/VPN endpoints and verify the host's `/lan/hello` descriptor.",
    input: {
      endpoints: z.array(z.string().min(1)).min(1).max(16),
      expected_device_id: z.string().min(1).optional(),
      expected_e2e_public_key: z.string().min(1).optional(),
    },
    output: LocalAdminLanProbeResponseSchema,
  })
  async lan_probe(
    endpoints: string[],
    expected_device_id: string | undefined,
    expected_e2e_public_key: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.probeLanEndpoints) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return await this.controller.probeLanEndpoints({
      endpoints,
      ...(expected_device_id !== undefined ? { expectedDeviceId: expected_device_id } : {}),
      ...(expected_e2e_public_key !== undefined ? { expectedE2EPublicKey: expected_e2e_public_key } : {}),
    });
  }

  @mutates({
    description:
      "Start pairing with a remote LAN/VPN device using an `aa-lan://v1` URI or manual host:port list. Refuses adding self or devices already in the caller's device list.",
    idempotent: false,
    input: {
      uri: z.string().optional(),
      endpoints: z.array(z.string().min(1)).max(16).optional(),
      client_label: z.string().trim().min(1).max(80).optional(),
      allow_relay: z.boolean().optional(),
      known_device_ids: z.array(z.string().min(1)).optional(),
    },
    output: LocalAdminLanPeerPairStartResponseSchema,
  })
  async lan_peer_pair_start(
    uri: string | undefined,
    endpoints: string[] | undefined,
    client_label: string | undefined,
    allow_relay: boolean | undefined,
    known_device_ids: string[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.startLanPeerPairing) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return await this.controller.startLanPeerPairing({
      ...(uri !== undefined ? { uri } : {}),
      ...(endpoints !== undefined ? { endpoints } : {}),
      ...(client_label !== undefined ? { clientLabel: client_label } : {}),
      ...(allow_relay !== undefined ? { allowRelay: allow_relay } : {}),
      ...(known_device_ids !== undefined ? { knownDeviceIds: known_device_ids } : {}),
    });
  }

  @mutates({
    description: "Poll an in-progress outbound LAN SAS pairing session (automatically reveals nonce_c once host allows).",
    idempotent: true,
    input: {
      pairing_id: z.string().min(1),
    },
    output: LocalAdminLanPeerPairPollResponseSchema,
  })
  async lan_peer_pair_poll(pairing_id: string, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.pollLanPeerPairing) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return await this.controller.pollLanPeerPairing(pairing_id);
  }

  @mutates({
    description: "Cancel an in-progress outbound LAN SAS pairing session.",
    idempotent: true,
    input: {
      pairing_id: z.string().min(1),
    },
    output: LocalAdminLanPeerPairCancelResponseSchema,
  })
  async lan_peer_pair_cancel(pairing_id: string, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.cancelLanPeerPairing) {
      return { cancelled: false };
    }
    return { cancelled: this.controller.cancelLanPeerPairing(pairing_id) };
  }

  @query({
    description: "List outbound LAN/VPN peers added to this machine (independent of cloud accounts).",
    output: LocalAdminLanPeersResponseSchema,
  })
  async lan_peer_list(ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.listLanPeers) {
      return { peers: [] };
    }
    return { peers: this.controller.listLanPeers() };
  }

  @mutates({
    description: "Update a saved LAN/VPN peer (per-peer jump relay toggle, pinned endpoint, custom endpoints, or display name).",
    idempotent: true,
    input: {
      peer_device_id: z.string().min(1),
      allow_relay: z.boolean().optional(),
      pinned_endpoint: z.string().nullable().optional(),
      custom_endpoints: z.array(z.string().min(1)).max(16).optional(),
      name: z.string().trim().min(1).max(120).optional(),
    },
    output: LanPeerInfoSchema,
  })
  async lan_peer_update(
    peer_device_id: string,
    allow_relay: boolean | undefined,
    pinned_endpoint: string | null | undefined,
    custom_endpoints: string[] | undefined,
    name: string | undefined,
    ctx: RpcContext,
  ): Promise<LanPeerInfo> {
    this.assertLocalAdmin(ctx);
    if (!this.controller.updateLanPeer) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return this.controller.updateLanPeer({
      peerDeviceId: peer_device_id,
      ...(allow_relay !== undefined ? { allowRelay: allow_relay } : {}),
      ...(pinned_endpoint !== undefined ? { pinnedEndpoint: pinned_endpoint } : {}),
      ...(custom_endpoints !== undefined ? { customEndpoints: custom_endpoints } : {}),
      ...(name !== undefined ? { name } : {}),
    });
  }

  @mutates({
    description: "Remove a saved LAN/VPN peer and close its outbound encrypted tunnel.",
    destructive: true,
    input: {
      peer_device_id: z.string().min(1),
    },
    output: LocalAdminLanPeerRemoveResponseSchema,
  })
  async lan_peer_remove(peer_device_id: string, ctx: RpcContext) {
    this.assertLocalAdmin(ctx);
    if (!this.controller.removeLanPeer) {
      return { removed: false };
    }
    return { removed: await this.controller.removeLanPeer(peer_device_id) };
  }

  @mutates({
    description: "Force-reconnect and re-probe a saved LAN/VPN peer.",
    idempotent: true,
    input: {
      peer_device_id: z.string().min(1),
    },
    output: LanPeerInfoSchema,
  })
  async lan_peer_reconnect(peer_device_id: string, ctx: RpcContext): Promise<LanPeerInfo> {
    this.assertLocalAdmin(ctx);
    if (!this.controller.reconnectLanPeer) {
      throw new MeshCallError("unimplemented", "LAN service is not available on this Connector", { retryable: false });
    }
    return await this.controller.reconnectLanPeer(peer_device_id);
  }
}
