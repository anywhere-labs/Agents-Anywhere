/**
 * Outbound LAN/VPN Peer Manager & 1-Hop Relay Engine (`LanPeerPool`, Spec §4 & §6).
 *
 * - Pairs with remote LAN/VPN hosts (via `aa-lan://v1` QR token OR manual Commit-Reveal 8-char SAS).
 * - Enforces anti-detour checks: refuses adding self or any device already present in known device IDs.
 * - Maintains pooled `Noise_IK` MeshCall connections to added `lan_peers` using Happy Eyeballs multi-endpoint probing.
 * - Exposes `relayUnary`, `relayStream`, and `relayTerminalAttach` with strict 1-hop allowlist enforcement
 *   (NEVER forwards `lan_list_peers`, `lan_relay_*`, `LocalAdmin`, `DeviceAdmin`, cloud Drive, or cloud Previews).
 */

import { randomBytes, randomUUID } from "node:crypto";

import {
  InvalidArgumentError,
  Mesh,
  MeshCallError,
  PermissionDeniedError,
  Router,
  UnavailableError,
  type DuplexChannel,
  type Metadata,
} from "meshcall";

import { computeSasCode, computeSasCommit, formatSasCode, normalizeSasCode } from "../../common/crockford.js";
import { isLanRelayTargetMethodAllowed } from "../../security/device-gate.js";
import type { StateDb } from "../../storage/state-db.js";
import {
  computeLanTunnelProof,
  dedupeEndpoints,
  formatEndpointHostPort,
  formatWsMeshUrl,
  parseEndpointString,
  parseLanPairingUri,
} from "./crypto.js";
import { lanHttpJsonRequest, probeLanEndpoints } from "./prober.js";
import {
  LAN_HOP_METADATA_KEY,
  resolveDefaultLanPort,
  type LanClientIdentity,
  type LanEndpointSpec,
  type LanHelloPayload,
  type LanPeerInfo,
  type LanPeerRecord,
  type LanPeerStatus,
  type LanRelayedPeerInfo,
} from "./types.js";

const TUNNEL_REFRESH_MARGIN_MS = 60_000;
const OUTBOUND_PAIRING_TTL_MS = 180_000;

interface PendingOutboundPairing {
  pairingId: string;
  endpoint: LanEndpointSpec;
  peerDeviceId: string;
  cloudDeviceId: string | null;
  deviceName: string;
  deviceColor: string | null;
  platform: string | null;
  e2ePublicKey: string;
  endpoints: LanEndpointSpec[];
  nonceC: Uint8Array;
  nonceCB64: string;
  allowRelay: boolean;
  revealed: boolean;
  sasCode: string | null;
  status: "awaiting_allow" | "pending_reveal" | "awaiting_approval" | "approved" | "rejected" | "expired" | "invalidated";
  expiresAtMs: number;
}

interface PooledLanPeerConnection {
  peerDeviceId: string;
  mesh: Mesh;
  activeEndpoint: string;
  activeEndpointKind: LanEndpointSpec["kind"];
  expiresAtMs: number;
  tunnelId: string;
  clockOffsetMs: number;
}

export interface LanPeerPoolOptions {
  stateDb: StateDb;
  getClientIdentity: () => LanClientIdentity;
  getSelfDeviceIds: () => Set<string>;
  getSelfE2EPublicKey: () => string;
  getSelfLanDeviceId: () => string;
  getSelfDeviceName: () => string;
  getDefaultClientLabel: () => string;
  defaultPort?: number;
  onPeerChanged?: (peerDeviceId: string) => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

export interface StartLanPeerPairingInput {
  uri?: string;
  endpoints?: string[];
  clientLabel?: string;
  allowRelay?: boolean;
  /** Additional device IDs already in the caller's device list (cloud devices, etc.) to block detours. */
  knownDeviceIds?: string[];
}

export interface StartLanPeerPairingResult {
  status: "approved" | "awaiting_allow" | "pending_reveal" | "awaiting_approval";
  pairing_id: string | null;
  peer_device_id: string;
  device_name: string;
  sas_code: string | null;
  endpoint: string;
  peer: LanPeerInfo | null;
}

export interface PollLanPeerPairingResult {
  pairing_id: string;
  status: "awaiting_allow" | "pending_reveal" | "awaiting_approval" | "approved" | "rejected" | "expired" | "invalidated";
  sas_code: string | null;
  peer: LanPeerInfo | null;
}

interface LanTunnelOpenResponse {
  tunnel_id: string;
  credential: string;
  device_id: string;
  e2e_public_key: string;
  ws_path?: string;
  expires_at: string;
  endpoints?: LanEndpointSpec[];
}

function mergeEndpoints(
  existing: readonly LanEndpointSpec[],
  discovered: readonly LanEndpointSpec[],
  winning: LanEndpointSpec,
): LanEndpointSpec[] {
  const custom = existing.filter((e) => e.kind === "custom");
  return dedupeEndpoints([...custom, winning, ...discovered, ...existing]);
}

function isRevokedOrAuthError(err: unknown): boolean {
  if (err instanceof MeshCallError) {
    if (err.code === "unauthenticated") return true;
    const reason = (err.details as { reason?: string } | null)?.reason;
    if (reason === "client_revoked" || reason === "client_not_paired" || reason === "e2e_handshake_failed") {
      return true;
    }
  }
  return false;
}

export class LanPeerPool {
  private readonly options: LanPeerPoolOptions;
  private readonly connections = new Map<string, PooledLanPeerConnection>();
  private readonly connecting = new Map<string, Promise<PooledLanPeerConnection>>();
  private readonly peerGenerations = new Map<string, number>();
  private readonly runtimeStatus = new Map<string, { status: LanPeerStatus; lastError: string | null }>();
  private readonly pendingPairings = new Map<string, PendingOutboundPairing>();
  private disposed = false;

  constructor(options: LanPeerPoolOptions) {
    this.options = options;
  }

  private peerGeneration(peerDeviceId: string): number {
    return this.peerGenerations.get(peerDeviceId) ?? 0;
  }

  private bumpPeerGeneration(peerDeviceId: string): number {
    const next = this.peerGeneration(peerDeviceId) + 1;
    this.peerGenerations.set(peerDeviceId, next);
    return next;
  }

  private currentPeerIfMatching(
    peerDeviceId: string,
    expectedGeneration: number,
    expectedE2EPublicKey: string,
  ): LanPeerRecord | null {
    if (this.disposed) return null;
    if (this.peerGeneration(peerDeviceId) !== expectedGeneration) return null;
    const latest = this.options.stateDb.getLanPeer(peerDeviceId);
    if (!latest || latest.e2ePublicKey !== expectedE2EPublicKey) return null;
    return latest;
  }

  private stalePeerError(peerDeviceId: string): UnavailableError {
    return new UnavailableError(`LAN peer "${peerDeviceId}" was removed or reconfigured while connecting`, {
      retryable: false,
      details: { reason: "lan_peer_stale" },
    });
  }

  private assertNotSelfOrDetour(
    hello: Pick<LanHelloPayload, "device_id" | "cloud_device_id" | "e2e_public_key">,
    knownDeviceIds?: readonly string[],
  ): void {
    const selfIds = this.options.getSelfDeviceIds();
    const selfPub = this.options.getSelfE2EPublicKey();
    if (
      selfIds.has(hello.device_id) ||
      (hello.cloud_device_id && selfIds.has(hello.cloud_device_id)) ||
      hello.e2e_public_key === selfPub
    ) {
      throw new InvalidArgumentError("Cannot add this computer itself as a LAN device", {
        details: { reason: "cannot_add_self" },
      });
    }

    const existingPeers = this.options.stateDb.listLanPeers();
    const existingIds = new Set<string>(knownDeviceIds ?? []);
    for (const peer of existingPeers) {
      existingIds.add(peer.peerDeviceId);
      if (peer.cloudDeviceId) existingIds.add(peer.cloudDeviceId);
    }

    if (
      existingIds.has(hello.device_id) ||
      (hello.cloud_device_id && existingIds.has(hello.cloud_device_id))
    ) {
      throw new MeshCallError(
        "failed_precondition",
        "This device is already in your device list and cannot be added again via LAN",
        {
          retryable: false,
          details: {
            reason: "device_already_in_list",
            device_id: hello.device_id,
            cloud_device_id: hello.cloud_device_id ?? null,
          },
        },
      );
    }
  }

  async probeEndpoints(input: {
    endpoints: string[];
    expectedDeviceId?: string | null;
    expectedE2EPublicKey?: string | null;
  }): Promise<{
    reachable: boolean;
    endpoint: string | null;
    hello: LanHelloPayload | null;
    latency_ms: number | null;
    error: string | null;
  }> {
    const parsed: LanEndpointSpec[] = [];
    const defaultPort = this.options.defaultPort ?? resolveDefaultLanPort();
    for (const raw of input.endpoints) {
      const ep = parseEndpointString(raw, defaultPort, "custom");
      if (ep) parsed.push(ep);
    }
    if (parsed.length === 0) {
      return { reachable: false, endpoint: null, hello: null, latency_ms: null, error: "invalid_endpoints" };
    }
    const res = await probeLanEndpoints(parsed, {
      expectedDeviceId: input.expectedDeviceId,
      expectedE2EPublicKey: input.expectedE2EPublicKey,
    });
    if (!res.ok) {
      return { reachable: false, endpoint: null, hello: null, latency_ms: null, error: res.error };
    }
    return {
      reachable: true,
      endpoint: res.endpointKey,
      hello: res.hello,
      latency_ms: res.latencyMs,
      error: null,
    };
  }

  async startPairing(input: StartLanPeerPairingInput): Promise<StartLanPeerPairingResult> {
    let endpoints: LanEndpointSpec[] = [];
    let expectedDeviceId: string | null = null;
    let expectedE2EPub: string | null = null;
    let pairToken: string | undefined;

    if (input.uri && input.uri.trim().length > 0) {
      const parsedUri = parseLanPairingUri(input.uri.trim());
      if (!parsedUri) {
        throw new InvalidArgumentError("Invalid aa-lan:// pairing URI", {
          details: { field: "uri", reason: "invalid_pairing_uri" },
        });
      }
      endpoints = [...parsedUri.endpoints];
      expectedDeviceId = parsedUri.deviceId;
      expectedE2EPub = parsedUri.e2ePublicKey;
      pairToken = parsedUri.pairToken;
    }

    if (input.endpoints && input.endpoints.length > 0) {
      const defaultPort = this.options.defaultPort ?? resolveDefaultLanPort();
      for (const raw of input.endpoints) {
        const parsed = parseEndpointString(raw, defaultPort, "custom");
        if (parsed) endpoints.push(parsed);
      }
    }

    endpoints = dedupeEndpoints(endpoints);
    if (endpoints.length === 0) {
      throw new InvalidArgumentError("At least one valid LAN endpoint or pairing URI is required", {
        details: { field: "endpoints", reason: "no_endpoints" },
      });
    }

    const probe = await probeLanEndpoints(endpoints, {
      expectedDeviceId,
      expectedE2EPublicKey: expectedE2EPub,
    });
    if (!probe.ok) {
      throw new UnavailableError(`Unable to reach LAN device: ${probe.error}`, {
        retryable: true,
        details: { reason: probe.mismatchDetected ? "lan_identity_mismatch" : "lan_unreachable", detail: probe.error },
      });
    }

    const hello = probe.hello;
    this.assertNotSelfOrDetour(hello, input.knownDeviceIds);

    const clientIdentity = this.options.getClientIdentity();
    const pairingId = `lanp_${randomUUID().replace(/-/g, "")}`;
    const nonceC = randomBytes(32);
    const nonceCB64 = nonceC.toString("base64url");
    const commit = Buffer.from(
      computeSasCommit({
        deviceId: hello.device_id,
        pairingId,
        clientPub: Buffer.from(clientIdentity.clientPublicKey, "base64url"),
        nonceC,
      }),
    ).toString("base64url");

    const clientLabel = (input.clientLabel?.trim() || this.options.getDefaultClientLabel()).slice(0, 80);
    const startRes = await lanHttpJsonRequest<{
      pairing_id?: string;
      device_id?: string;
      status?: string;
      expires_at?: string;
      error?: string;
      message?: string;
    }>({
      host: probe.endpoint.host,
      port: probe.endpoint.port,
      method: "POST",
      path: "/lan/pair/start",
      body: {
        pairing_id: pairingId,
        client_pub: clientIdentity.clientPublicKey,
        client_label: clientLabel,
        platform: "desktop",
        commit,
        ...(pairToken ? { pair_token: pairToken } : {}),
      },
      timeoutMs: 6_000,
    });

    if (startRes.status !== 200) {
      const reason = startRes.body?.error || `http_${startRes.status}`;
      throw new MeshCallError(
        startRes.status === 403 ? "permission_denied" : startRes.status === 429 ? "resource_exhausted" : "failed_precondition",
        startRes.body?.message || `LAN pairing rejected (${reason})`,
        { retryable: false, details: { reason } },
      );
    }

    const mergedEndpoints = mergeEndpoints(endpoints, hello.endpoints, probe.endpoint);

    if (startRes.body.status === "approved") {
      if (this.disposed) {
        throw new UnavailableError("LanPeerPool is disposed", { retryable: false });
      }
      this.bumpPeerGeneration(hello.device_id);
      this.connecting.delete(hello.device_id);
      const oldConn = this.connections.get(hello.device_id);
      this.connections.delete(hello.device_id);
      if (oldConn) {
        await oldConn.mesh.close().catch(() => undefined);
      }
      if (this.disposed) {
        throw new UnavailableError("LanPeerPool is disposed", { retryable: false });
      }
      const saved = this.options.stateDb.upsertLanPeer({
        peerDeviceId: hello.device_id,
        cloudDeviceId: hello.cloud_device_id ?? null,
        name: hello.device_name || hello.device_id.slice(0, 8),
        deviceColor: hello.device_color ?? null,
        platform: hello.platform || null,
        e2ePublicKey: hello.e2e_public_key,
        endpoints: mergedEndpoints,
        lastGoodEndpoint: probe.endpointKey,
        pinnedEndpoint: null,
        allowRelay: input.allowRelay ?? true,
      });
      this.runtimeStatus.set(saved.peerDeviceId, { status: "online", lastError: null });
      this.options.onPeerChanged?.(saved.peerDeviceId);
      return {
        status: "approved",
        pairing_id: null,
        peer_device_id: saved.peerDeviceId,
        device_name: saved.name,
        sas_code: null,
        endpoint: probe.endpointKey,
        peer: this.toPeerInfo(saved),
      };
    }

    const pending: PendingOutboundPairing = {
      pairingId,
      endpoint: probe.endpoint,
      peerDeviceId: hello.device_id,
      cloudDeviceId: hello.cloud_device_id ?? null,
      deviceName: hello.device_name || hello.device_id.slice(0, 8),
      deviceColor: hello.device_color ?? null,
      platform: hello.platform || null,
      e2ePublicKey: hello.e2e_public_key,
      endpoints: mergedEndpoints,
      nonceC,
      nonceCB64,
      allowRelay: input.allowRelay ?? true,
      revealed: false,
      sasCode: null,
      status: "awaiting_allow",
      expiresAtMs: startRes.body.expires_at ? Date.parse(startRes.body.expires_at) : Date.now() + OUTBOUND_PAIRING_TTL_MS,
    };
    this.pendingPairings.set(pairingId, pending);

    return {
      status: "awaiting_allow",
      pairing_id: pairingId,
      peer_device_id: pending.peerDeviceId,
      device_name: pending.deviceName,
      sas_code: null,
      endpoint: probe.endpointKey,
      peer: null,
    };
  }

  async pollPairing(pairingId: string): Promise<PollLanPeerPairingResult> {
    const pending = this.pendingPairings.get(pairingId);
    if (!pending) {
      throw new MeshCallError("not_found", "Unknown LAN pairing session", {
        retryable: false,
        details: { reason: "pairing_not_found" },
      });
    }
    if (Date.now() > pending.expiresAtMs) {
      this.pendingPairings.delete(pairingId);
      return { pairing_id: pairingId, status: "expired", sas_code: pending.sasCode, peer: null };
    }

    const statusRes = await lanHttpJsonRequest<{
      status?: PendingOutboundPairing["status"];
      d_pub?: string | null;
      nonce_d?: string | null;
      error?: string;
    }>({
      host: pending.endpoint.host,
      port: pending.endpoint.port,
      method: "POST",
      path: "/lan/pair/status",
      body: { pairing_id: pairingId },
      timeoutMs: 5_000,
    });

    if (statusRes.status !== 200 || !statusRes.body?.status) {
      if (statusRes.status === 404) {
        this.pendingPairings.delete(pairingId);
        return { pairing_id: pairingId, status: "expired", sas_code: pending.sasCode, peer: null };
      }
      throw new UnavailableError(`Failed to poll LAN pairing status (HTTP ${statusRes.status})`, { retryable: true });
    }

    let nextStatus = statusRes.body.status;
    if (nextStatus === "pending_reveal" && !pending.revealed && statusRes.body.d_pub && statusRes.body.nonce_d) {
      if (statusRes.body.d_pub !== pending.e2ePublicKey) {
        this.pendingPairings.delete(pairingId);
        throw new PermissionDeniedError("LAN device public key changed during pairing", {
          retryable: false,
          details: { reason: "lan_identity_mismatch" },
        });
      }
      const clientIdentity = this.options.getClientIdentity();
      const rawSas = computeSasCode({
        deviceId: pending.peerDeviceId,
        pairingId: pending.pairingId,
        clientPub: Buffer.from(clientIdentity.clientPublicKey, "base64url"),
        devicePub: Buffer.from(pending.e2ePublicKey, "base64url"),
        nonceC: pending.nonceC,
        nonceD: Buffer.from(statusRes.body.nonce_d, "base64url"),
      });
      pending.sasCode = formatSasCode(normalizeSasCode(rawSas));

      const revealRes = await lanHttpJsonRequest<{ status?: PendingOutboundPairing["status"] }>({
        host: pending.endpoint.host,
        port: pending.endpoint.port,
        method: "POST",
        path: "/lan/pair/reveal",
        body: { pairing_id: pairingId, nonce_c: pending.nonceCB64 },
        timeoutMs: 5_000,
      });
      if (revealRes.status === 200) {
        pending.revealed = true;
        nextStatus = revealRes.body?.status ?? "awaiting_approval";
      }
    }

    pending.status = nextStatus;

    if (nextStatus === "approved") {
      this.pendingPairings.delete(pairingId);
      if (this.disposed) {
        throw new UnavailableError("LanPeerPool is disposed", { retryable: false });
      }
      this.bumpPeerGeneration(pending.peerDeviceId);
      this.connecting.delete(pending.peerDeviceId);
      const oldConn = this.connections.get(pending.peerDeviceId);
      this.connections.delete(pending.peerDeviceId);
      if (oldConn) {
        await oldConn.mesh.close().catch(() => undefined);
      }
      if (this.disposed) {
        throw new UnavailableError("LanPeerPool is disposed", { retryable: false });
      }
      const saved = this.options.stateDb.upsertLanPeer({
        peerDeviceId: pending.peerDeviceId,
        cloudDeviceId: pending.cloudDeviceId,
        name: pending.deviceName,
        deviceColor: pending.deviceColor,
        platform: pending.platform,
        e2ePublicKey: pending.e2ePublicKey,
        endpoints: pending.endpoints,
        lastGoodEndpoint: formatEndpointHostPort(pending.endpoint.host, pending.endpoint.port),
        pinnedEndpoint: null,
        allowRelay: pending.allowRelay,
      });
      this.runtimeStatus.set(saved.peerDeviceId, { status: "online", lastError: null });
      this.options.onPeerChanged?.(saved.peerDeviceId);
      return {
        pairing_id: pairingId,
        status: "approved",
        sas_code: pending.sasCode,
        peer: this.toPeerInfo(saved),
      };
    }

    if (nextStatus === "rejected" || nextStatus === "expired" || nextStatus === "invalidated") {
      this.pendingPairings.delete(pairingId);
    }

    return {
      pairing_id: pairingId,
      status: nextStatus,
      sas_code: pending.sasCode,
      peer: null,
    };
  }

  cancelPairing(pairingId: string): boolean {
    return this.pendingPairings.delete(pairingId);
  }

  listPeers(): LanPeerInfo[] {
    return this.options.stateDb.listLanPeers().map((peer) => this.toPeerInfo(peer));
  }

  listRelayedPeers(options: { includeDisabled: boolean; relayHostDeviceId?: string }): LanRelayedPeerInfo[] {
    const selfId = options.relayHostDeviceId ?? this.options.getSelfLanDeviceId();
    const selfName = this.options.getSelfDeviceName();
    const peers = this.options.stateDb.listLanPeers();
    const result: LanRelayedPeerInfo[] = [];
    for (const peer of peers) {
      if (!options.includeDisabled && !peer.allowRelay) continue;
      result.push(this.toRelayedPeerInfo(peer, selfId, selfName));
    }
    return result;
  }

  toRelayedPeerInfo(peer: LanPeerRecord, relayHostDeviceId?: string, relayHostName?: string): LanRelayedPeerInfo {
    const info = this.toPeerInfo(peer);
    return {
      peer_device_id: info.peer_device_id,
      cloud_device_id: info.cloud_device_id ?? null,
      name: info.name,
      device_color: info.device_color ?? null,
      platform: info.platform,
      e2e_public_key: info.e2e_public_key,
      status: info.status,
      last_error: info.last_error,
      relay_host_device_id: relayHostDeviceId ?? this.options.getSelfLanDeviceId(),
      relay_host_name: relayHostName ?? this.options.getSelfDeviceName(),
      allow_relay: info.allow_relay,
      active_endpoint: info.active_endpoint ?? null,
      active_endpoint_kind: info.active_endpoint_kind ?? null,
    };
  }

  setPeerAllowRelay(
    peerDeviceId: string,
    allowRelay: boolean,
    relayHostDeviceId?: string,
  ): LanRelayedPeerInfo {
    const existing = this.options.stateDb.getLanPeer(peerDeviceId);
    if (!existing) {
      throw new MeshCallError("not_found", `Unknown LAN peer: ${peerDeviceId}`, {
        retryable: false,
        details: { reason: "lan_peer_not_found" },
      });
    }
    const updated = this.options.stateDb.upsertLanPeer({
      ...existing,
      allowRelay,
    });
    this.options.onPeerChanged?.(peerDeviceId);
    return this.toRelayedPeerInfo(updated, relayHostDeviceId);
  }

  toPeerInfo(peer: LanPeerRecord): LanPeerInfo {
    const conn = this.connections.get(peer.peerDeviceId);
    const rt = this.runtimeStatus.get(peer.peerDeviceId);
    const status: LanPeerStatus = conn
      ? "online"
      : this.connecting.has(peer.peerDeviceId)
        ? "connecting"
        : (rt?.status ?? "offline");
    return {
      peer_device_id: peer.peerDeviceId,
      cloud_device_id: peer.cloudDeviceId,
      name: peer.name,
      device_color: peer.deviceColor,
      platform: peer.platform,
      e2e_public_key: peer.e2ePublicKey,
      endpoints: peer.endpoints,
      last_good_endpoint: peer.lastGoodEndpoint,
      pinned_endpoint: peer.pinnedEndpoint,
      active_endpoint: conn?.activeEndpoint ?? peer.lastGoodEndpoint,
      active_endpoint_kind: conn?.activeEndpointKind ?? null,
      allow_relay: peer.allowRelay,
      status,
      last_error: conn ? null : (rt?.lastError ?? null),
      added_at: peer.addedAt,
      last_connected_at: peer.lastConnectedAt,
    };
  }

  async disconnectPeer(peerDeviceId: string): Promise<void> {
    this.bumpPeerGeneration(peerDeviceId);
    this.connecting.delete(peerDeviceId);
    const conn = this.connections.get(peerDeviceId);
    this.connections.delete(peerDeviceId);
    if (conn) {
      await conn.mesh.close().catch(() => undefined);
    }
  }

  async removePeer(peerDeviceId: string): Promise<boolean> {
    this.bumpPeerGeneration(peerDeviceId);
    this.connecting.delete(peerDeviceId);
    this.runtimeStatus.delete(peerDeviceId);
    const removed = this.options.stateDb.deleteLanPeer(peerDeviceId);
    const conn = this.connections.get(peerDeviceId);
    this.connections.delete(peerDeviceId);
    if (conn) {
      await conn.mesh.close().catch(() => undefined);
    }
    if (removed) this.options.onPeerChanged?.(peerDeviceId);
    return removed;
  }

  async reconnectPeer(peerDeviceId: string): Promise<LanPeerInfo> {
    await this.disconnectPeer(peerDeviceId);
    const peer = this.options.stateDb.getLanPeer(peerDeviceId);
    if (!peer) {
      throw new MeshCallError("not_found", `Unknown LAN peer: ${peerDeviceId}`, {
        retryable: false,
        details: { reason: "lan_peer_not_found" },
      });
    }
    try {
      await this.ensureConnection(peerDeviceId);
    } catch {
      // Status & lastError recorded inside ensureConnection
    }
    const updated = this.options.stateDb.getLanPeer(peerDeviceId) ?? peer;
    return this.toPeerInfo(updated);
  }

  private async openFreshTunnel(
    endpoint: LanEndpointSpec,
    peer: LanPeerRecord,
    clockOffsetMs = 0,
  ): Promise<{ opened: LanTunnelOpenResponse; clockOffsetMs: number }> {
    const clientIdentity = this.options.getClientIdentity();

    const attempt = async (offsetMs: number) => {
      const timestampMs = Date.now() + offsetMs;
      const nonce = randomBytes(16).toString("base64url");
      const proof = computeLanTunnelProof({
        privateKeyBase64Url: clientIdentity.clientPrivateKey,
        peerPublicKeyBase64Url: peer.e2ePublicKey,
        deviceId: peer.peerDeviceId,
        clientPubKeyBase64Url: clientIdentity.clientPublicKey,
        timestampMs,
        nonce,
      });
      return lanHttpJsonRequest<LanTunnelOpenResponse & { error?: string; message?: string; server_time_ms?: number }>({
        host: endpoint.host,
        port: endpoint.port,
        method: "POST",
        path: "/lan/tunnel/open",
        body: {
          client_pub: clientIdentity.clientPublicKey,
          timestamp_ms: timestampMs,
          nonce,
          proof,
        },
        timeoutMs: 6_000,
      });
    };

    let res = await attempt(clockOffsetMs);
    if (res.status === 401 && res.body?.error === "timestamp_skew" && typeof res.body.server_time_ms === "number") {
      const nextOffset = res.body.server_time_ms - Date.now();
      res = await attempt(nextOffset);
      clockOffsetMs = nextOffset;
    }

    if (res.status === 403 && res.body?.error === "client_not_paired") {
      throw new MeshCallError("unauthenticated", "LAN pairing was revoked on target device", {
        retryable: false,
        details: { reason: "client_revoked" },
      });
    }
    if (res.status !== 200 || !res.body?.credential) {
      throw new UnavailableError(res.body?.message || `Failed to open LAN tunnel (HTTP ${res.status})`, {
        retryable: res.status >= 500 || res.status === 429,
        details: { reason: res.body?.error || "lan_tunnel_open_failed" },
      });
    }

    return { opened: res.body, clockOffsetMs };
  }

  async ensureConnection(peerDeviceId: string): Promise<PooledLanPeerConnection> {
    if (this.disposed) {
      throw new UnavailableError("LanPeerPool is disposed", { retryable: false });
    }
    const existing = this.connections.get(peerDeviceId);
    if (existing && existing.expiresAtMs - Date.now() > TUNNEL_REFRESH_MARGIN_MS) {
      return existing;
    }

    const inflight = this.connecting.get(peerDeviceId);
    if (inflight) return inflight;

    const generation = this.peerGeneration(peerDeviceId);
    let task!: Promise<PooledLanPeerConnection>;
    task = this.doConnect(peerDeviceId, generation).finally(() => {
      if (this.connecting.get(peerDeviceId) === task) {
        this.connecting.delete(peerDeviceId);
      }
    });
    this.connecting.set(peerDeviceId, task);
    return task;
  }

  private async doConnect(peerDeviceId: string, generation: number): Promise<PooledLanPeerConnection> {
    if (this.disposed || this.peerGeneration(peerDeviceId) !== generation) {
      throw this.stalePeerError(peerDeviceId);
    }
    const peer = this.options.stateDb.getLanPeer(peerDeviceId);
    if (!peer) {
      throw new MeshCallError("not_found", `Unknown LAN peer: ${peerDeviceId}`, {
        retryable: false,
        details: { reason: "lan_peer_not_found" },
      });
    }

    this.runtimeStatus.set(peerDeviceId, { status: "connecting", lastError: null });

    const probe = await probeLanEndpoints(peer.endpoints, {
      lastGoodEndpoint: peer.lastGoodEndpoint,
      pinnedEndpoint: peer.pinnedEndpoint,
      expectedDeviceId: peer.peerDeviceId,
      expectedE2EPublicKey: peer.e2ePublicKey,
    });
    if (!this.currentPeerIfMatching(peerDeviceId, generation, peer.e2ePublicKey)) {
      throw this.stalePeerError(peerDeviceId);
    }
    if (!probe.ok) {
      this.runtimeStatus.set(peerDeviceId, { status: "offline", lastError: probe.error });
      this.options.onPeerChanged?.(peerDeviceId);
      throw new UnavailableError(`LAN peer "${peer.name}" is unreachable (${probe.error})`, {
        retryable: true,
        details: { reason: "lan_peer_unreachable", detail: probe.error },
      });
    }

    const initialClockOffset = probe.hello.server_time_ms - Date.now();
    let opened: LanTunnelOpenResponse;
    let clockOffsetMs = Math.abs(initialClockOffset) > 60_000 ? initialClockOffset : 0;
    try {
      const tunnelResult = await this.openFreshTunnel(probe.endpoint, peer, clockOffsetMs);
      opened = tunnelResult.opened;
      clockOffsetMs = tunnelResult.clockOffsetMs;
    } catch (err) {
      if (this.currentPeerIfMatching(peerDeviceId, generation, peer.e2ePublicKey)) {
        const revoked = isRevokedOrAuthError(err);
        this.runtimeStatus.set(peerDeviceId, {
          status: revoked ? "revoked" : "error",
          lastError: err instanceof Error ? err.message : String(err),
        });
        this.options.onPeerChanged?.(peerDeviceId);
      }
      throw err;
    }

    if (!this.currentPeerIfMatching(peerDeviceId, generation, peer.e2ePublicKey)) {
      throw this.stalePeerError(peerDeviceId);
    }

    const wsUrl = formatWsMeshUrl(probe.endpoint.host, probe.endpoint.port, opened.ws_path ?? "/mesh");
    const clientIdentity = this.options.getClientIdentity();
    let mesh: Mesh;
    try {
      mesh = await Mesh.connect(new Router(wsUrl), {
        tunnel: opened.credential,
        e2eKey: peer.e2ePublicKey,
        e2eIdentity: {
          privateKey: clientIdentity.clientPrivateKey,
          instanceId: peer.peerDeviceId,
        },
        retry: false,
      });
    } catch (err) {
      if (this.currentPeerIfMatching(peerDeviceId, generation, peer.e2ePublicKey)) {
        const revoked = isRevokedOrAuthError(err);
        this.runtimeStatus.set(peerDeviceId, {
          status: revoked ? "revoked" : "error",
          lastError: err instanceof Error ? err.message : String(err),
        });
        this.options.onPeerChanged?.(peerDeviceId);
      }
      throw err;
    }

    // Re-verify peer identity & generation synchronously before committing to SQLite or active pool.
    // If removed, re-paired, reconfigured, or disposed while connecting, close the new mesh and discard.
    const latestPeer = this.currentPeerIfMatching(peerDeviceId, generation, peer.e2ePublicKey);
    if (!latestPeer) {
      await mesh.close().catch(() => undefined);
      throw this.stalePeerError(peerDeviceId);
    }

    const old = this.connections.get(peerDeviceId);
    const refreshedEndpoints = mergeEndpoints(
      latestPeer.endpoints,
      opened.endpoints ?? probe.hello.endpoints,
      probe.endpoint,
    );
    const nowIso = new Date().toISOString();
    this.options.stateDb.upsertLanPeer({
      ...latestPeer,
      cloudDeviceId: probe.hello.cloud_device_id ?? latestPeer.cloudDeviceId,
      name: probe.hello.device_name || latestPeer.name,
      deviceColor: probe.hello.device_color ?? latestPeer.deviceColor,
      platform: probe.hello.platform || latestPeer.platform,
      endpoints: refreshedEndpoints,
      lastGoodEndpoint: probe.endpointKey,
      lastConnectedAt: nowIso,
    });

    const conn: PooledLanPeerConnection = {
      peerDeviceId,
      mesh,
      activeEndpoint: probe.endpointKey,
      activeEndpointKind: probe.endpoint.kind,
      expiresAtMs: Date.parse(opened.expires_at) || Date.now() + 3600_000,
      tunnelId: opened.tunnel_id,
      clockOffsetMs,
    };
    this.connections.set(peerDeviceId, conn);
    this.runtimeStatus.set(peerDeviceId, { status: "online", lastError: null });
    this.options.onPeerChanged?.(peerDeviceId);
    if (old && old !== conn) {
      await old.mesh.close().catch(() => undefined);
    }
    return conn;
  }

  private assertRelayServiceMethodAllowed(service: string, method: string): void {
    if (!isLanRelayTargetMethodAllowed(service, method)) {
      throw new PermissionDeniedError(`Method ${service}/${method} is not permitted over LAN relay`, {
        retryable: false,
        details: { reason: "lan_scope_forbidden", service, method },
      });
    }
  }

  private buildForwardMetadata(hop: number, callerMetadata?: Readonly<Metadata>): Metadata {
    const out: Metadata = {};
    if (callerMetadata) {
      const plat = callerMetadata["aa-client-platform"];
      if (typeof plat === "string" && plat.trim()) out["aa-client-platform"] = plat.trim();
      const userName = callerMetadata["aa-client-user-name"];
      if (typeof userName === "string" && userName.trim()) out["aa-client-user-name"] = userName.trim();
    }
    if (hop > 0) {
      out[LAN_HOP_METADATA_KEY] = String(hop);
    }
    return out;
  }

  async relayUnary(options: {
    peerDeviceId: string;
    service: string;
    method: string;
    payload: unknown;
    hop: number;
    timeoutMs?: number;
    callerMetadata?: Readonly<Metadata>;
    signal?: AbortSignal;
  }): Promise<unknown> {
    this.assertRelayServiceMethodAllowed(options.service, options.method);
    const conn = await this.ensureConnection(options.peerDeviceId);
    const metadata = this.buildForwardMetadata(options.hop, options.callerMetadata);
    try {
      return await conn.mesh.unary(options.service, options.method, options.payload ?? {}, {
        instance: options.peerDeviceId,
        metadata,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      if (isRevokedOrAuthError(err)) {
        if (this.connections.get(options.peerDeviceId) === conn) {
          await this.disconnectPeer(options.peerDeviceId);
        }
        if (!this.disposed && this.options.stateDb.getLanPeer(options.peerDeviceId)) {
          this.runtimeStatus.set(options.peerDeviceId, {
            status: "revoked",
            lastError: err instanceof Error ? err.message : String(err),
          });
          this.options.onPeerChanged?.(options.peerDeviceId);
        }
      } else if (err instanceof UnavailableError) {
        if (this.connections.get(options.peerDeviceId) === conn) {
          await this.disconnectPeer(options.peerDeviceId);
        }
        if (!this.disposed && this.options.stateDb.getLanPeer(options.peerDeviceId)) {
          this.runtimeStatus.set(options.peerDeviceId, {
            status: "offline",
            lastError: err.message,
          });
          this.options.onPeerChanged?.(options.peerDeviceId);
        }
      }
      throw err;
    }
  }

  async *relayStream(options: {
    peerDeviceId: string;
    service: string;
    method: string;
    payload: unknown;
    hop: number;
    callerMetadata?: Readonly<Metadata>;
    signal?: AbortSignal;
  }): AsyncGenerator<unknown, void, void> {
    this.assertRelayServiceMethodAllowed(options.service, options.method);
    const conn = await this.ensureConnection(options.peerDeviceId);
    const metadata = this.buildForwardMetadata(options.hop, options.callerMetadata);
    const stream = conn.mesh.serverStream<unknown, unknown>(
      options.service,
      options.method,
      options.payload ?? {},
      {
        instance: options.peerDeviceId,
        metadata,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );
    const onAbort = () => {
      void stream.cancel("caller_aborted").catch(() => undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      for await (const item of stream) {
        yield item;
      }
    } catch (err) {
      if (isRevokedOrAuthError(err)) {
        if (this.connections.get(options.peerDeviceId) === conn) {
          await this.disconnectPeer(options.peerDeviceId);
        }
        if (!this.disposed && this.options.stateDb.getLanPeer(options.peerDeviceId)) {
          this.runtimeStatus.set(options.peerDeviceId, {
            status: "revoked",
            lastError: err instanceof Error ? err.message : String(err),
          });
          this.options.onPeerChanged?.(options.peerDeviceId);
        }
      }
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      await stream.cancel("stream_closed").catch(() => undefined);
    }
  }

  async relayTerminalAttach<InFrame, OutFrame>(options: {
    peerDeviceId: string;
    request: Record<string, unknown>;
    hop: number;
    callerMetadata?: Readonly<Metadata>;
    channel: DuplexChannel<InFrame, OutFrame>;
    signal?: AbortSignal;
  }): Promise<void> {
    this.assertRelayServiceMethodAllowed("aa.v3.Terminals", "attach");
    const conn = await this.ensureConnection(options.peerDeviceId);
    const metadata = this.buildForwardMetadata(options.hop, options.callerMetadata);
    if (!conn.mesh.duplex) {
      throw new UnavailableError("Target LAN connection does not support duplex streams", { retryable: false });
    }
    const upstream = conn.mesh.duplex<Record<string, unknown>, InFrame, OutFrame>(
      "aa.v3.Terminals",
      "attach",
      options.request,
      {
        instance: options.peerDeviceId,
        metadata,
        ...(options.signal ? { signal: options.signal } : {}),
      },
    );

    const onAbort = () => {
      void upstream.cancel("caller_aborted").catch(() => undefined);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const pumpIn = (async () => {
      try {
        for await (const frame of options.channel) {
          await upstream.send(frame);
        }
        await upstream.closeSend().catch(() => undefined);
      } catch {
        // channel ended
      }
    })();

    const pumpOut = (async () => {
      for await (const frame of upstream) {
        await options.channel.send(frame);
      }
    })();

    try {
      await Promise.all([pumpOut, pumpIn.catch(() => undefined)]);
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      await upstream.cancel("relay_ended").catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const allPeerIds = new Set<string>([
      ...this.connections.keys(),
      ...this.connecting.keys(),
      ...this.runtimeStatus.keys(),
      ...this.peerGenerations.keys(),
    ]);
    for (const peerId of allPeerIds) {
      this.bumpPeerGeneration(peerId);
    }
    this.connecting.clear();
    this.runtimeStatus.clear();
    this.pendingPairings.clear();
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.all(conns.map((c) => c.mesh.close().catch(() => undefined)));
  }
}
