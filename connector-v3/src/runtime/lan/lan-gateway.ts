/**
 * Single-port LAN HTTP + WebSocket Gateway (`LanGateway`, Spec §2.1 & §5).
 *
 * Exposes all LAN pairing, tunnel issuance, discovery hello, and `/mesh` WebSocket upgrade
 * on ONE configurable TCP port (default 17420, auto-fallback 17420..17440):
 *   - `GET  /lan/hello`         — public minimal descriptor (zero account/session/peer data)
 *   - `POST /lan/pair/start`    — one-time QR pair token OR Commit-Reveal SAS pairing (`__lan__` bucket)
 *   - `POST /lan/pair/status`   — advisory pairing status poll
 *   - `POST /lan/pair/reveal`   — Commit-Reveal `nonce_c` reveal
 *   - `POST /lan/tunnel/open`   — X25519+HMAC proof verified tunnel minting (`mtun_e2e_...`)
 *   - `WS   /mesh`              — raw TCP socket pipe to internal loopback `LanRouterHost`
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net, { type Socket } from "node:net";

import { MeshCallError } from "meshcall";

import type { SasPairingManager } from "../../security/sas-pairing.js";
import type { StateDb } from "../../storage/state-db.js";
import {
  decodeBase64Url32Strict,
  encodeLanPairingUri,
  fingerprintClientPubKey,
  verifyLanTunnelProof,
} from "./crypto.js";
import type { LanRouterHost } from "./lan-router-host.js";
import {
  DEFAULT_LAN_QR_TTL_SECONDS,
  LAN_PAIRING_PROFILE_ID,
  LAN_PORT_FALLBACK_RANGE,
  LAN_PROTOCOL_VERSION,
  LAN_TUNNEL_TTL_SECONDS,
  MAX_LAN_QR_TTL_SECONDS,
  resolveDefaultLanPort,
  type LanEndpointSpec,
  type LanHelloPayload,
  type LanIdentity,
  type LanPairedClientRecord,
} from "./types.js";

const MAX_JSON_BODY_BYTES = 64 * 1024;
const TUNNEL_TIMESTAMP_SKEW_MS = 5 * 60_000;
const TUNNEL_NONCE_TTL_MS = 10 * 60_000;
const MAX_ACTIVE_PAIR_TOKENS = 8;

interface PairTokenEntry {
  token: string;
  expiresAtMs: number;
}

export interface LanGatewayOptions {
  stateDb: StateDb;
  sas: SasPairingManager;
  lanRouter: LanRouterHost;
  getIdentity: () => LanIdentity;
  getCloudDeviceId: () => string | null;
  getDeviceName: () => string;
  getDeviceColor: () => string | null;
  getPlatform: () => string;
  getConnectorVersion: () => string;
  getEndpoints: (actualPort: number) => LanEndpointSpec[];
  defaultPort?: number;
  onClientPaired?: (client: LanPairedClientRecord, method: "qr_token" | "sas") => void;
  onLog?: (level: "info" | "warn", msg: string, fields?: Record<string, unknown>) => void;
}

export interface LanGatewayBindOptions {
  port: number;
  bindHosts: string[];
  allowPortFallback?: boolean;
}

export interface LanPairingQrResult {
  uri: string;
  pair_token: string;
  expires_at: string;
  device_id: string;
  device_name: string;
  e2e_public_key: string;
  port: number;
  endpoints: LanEndpointSpec[];
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  const payload = Buffer.from(`${JSON.stringify(body)}\n`, "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.byteLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw Object.assign(new Error("Request body too large"), { httpStatus: 413, errorCode: "payload_too_large" });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error("Invalid JSON body"), { httpStatus: 400, errorCode: "invalid_json" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw Object.assign(new Error("JSON body must be an object"), { httpStatus: 400, errorCode: "invalid_json" });
  }
  return parsed as Record<string, unknown>;
}

function meshErrorToHttpStatus(err: MeshCallError): number {
  switch (err.code) {
    case "invalid_argument":
      return 400;
    case "unauthenticated":
      return 401;
    case "permission_denied":
      return 403;
    case "not_found":
      return 404;
    case "failed_precondition":
      return 409;
    case "resource_exhausted":
      return 429;
    default:
      return 500;
  }
}

export class LanGateway {
  private readonly options: LanGatewayOptions;
  private servers: Server[] = [];
  private activeSockets = new Set<Socket>();
  private actualPort: number | null = null;
  private boundHosts: string[] = [];
  private pairTokens: PairTokenEntry[] = [];
  private seenNonces = new Map<string, number>();

  constructor(options: LanGatewayOptions) {
    this.options = options;
  }

  get isRunning(): boolean {
    return this.servers.length > 0 && this.actualPort !== null;
  }

  get port(): number | null {
    return this.actualPort;
  }

  get hosts(): string[] {
    return [...this.boundHosts];
  }

  async start(bind: LanGatewayBindOptions): Promise<{ port: number; hosts: string[] }> {
    if (this.isRunning) {
      return { port: this.actualPort!, hosts: [...this.boundHosts] };
    }
    const hosts = bind.bindHosts.length > 0 ? [...new Set(bind.bindHosts)] : ["0.0.0.0"];
    const basePort = bind.port;
    const maxAttempts = basePort === 0 || bind.allowPortFallback === false ? 1 : LAN_PORT_FALLBACK_RANGE + 1;

    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const candidatePort = basePort === 0 ? 0 : basePort + attempt;
      if (candidatePort > 65535) break;
      try {
        const result = await this.tryBindAll(hosts, candidatePort);
        this.servers = result.servers;
        this.actualPort = result.port;
        this.boundHosts = hosts;
        return { port: result.port, hosts: [...hosts] };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "EADDRINUSE" && code !== "EACCES") {
          throw lastErr;
        }
      }
    }

    // Final ephemeral fallback if preferred range was entirely occupied and fallback is allowed
    if (basePort > 0 && bind.allowPortFallback !== false) {
      const result = await this.tryBindAll(hosts, 0);
      this.servers = result.servers;
      this.actualPort = result.port;
      this.boundHosts = hosts;
      return { port: result.port, hosts: [...hosts] };
    }

    throw lastErr ?? new Error("Failed to bind LAN gateway");
  }

  private async tryBindAll(hosts: string[], port: number): Promise<{ servers: Server[]; port: number }> {
    const created: Server[] = [];
    let resolvedPort = port;
    try {
      for (const host of hosts) {
        const srv = http.createServer((req, res) => {
          void this.handleHttpRequest(req, res);
        });
        srv.on("upgrade", (req, socket, head) => {
          this.handleUpgrade(req, socket as Socket, head);
        });
        srv.on("connection", (socket) => {
          this.activeSockets.add(socket);
          socket.once("close", () => this.activeSockets.delete(socket));
        });
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            srv.off("listening", onListening);
            reject(err);
          };
          const onListening = () => {
            srv.off("error", onError);
            resolve();
          };
          srv.once("error", onError);
          srv.once("listening", onListening);
          srv.listen(resolvedPort, host);
        });
        const addr = srv.address();
        if (addr && typeof addr === "object") {
          resolvedPort = addr.port;
        }
        created.push(srv);
      }
      return { servers: created, port: resolvedPort };
    } catch (err) {
      await Promise.all(
        created.map(
          (srv) =>
            new Promise<void>((resolve) => {
              srv.close(() => resolve());
            }),
        ),
      );
      throw err;
    }
  }

  async stop(): Promise<void> {
    const servers = this.servers;
    this.servers = [];
    this.actualPort = null;
    this.boundHosts = [];
    this.pairTokens = [];
    for (const sock of [...this.activeSockets]) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    await Promise.all(
      servers.map(
        (srv) =>
          new Promise<void>((resolve) => {
            try {
              srv.close(() => resolve());
            } catch {
              resolve();
            }
          }),
      ),
    );
  }

  /** Creates a single-use short-lived pairing token + `aa-lan://v1?...` URI for QR display / CLI. */
  createPairingQr(ttlSeconds: number = DEFAULT_LAN_QR_TTL_SECONDS): LanPairingQrResult {
    if (!this.isRunning || this.actualPort === null) {
      throw new MeshCallError("failed_precondition", "LAN service is not running", {
        retryable: false,
        details: { reason: "lan_not_running" },
      });
    }
    const clampedTtl = Math.max(30, Math.min(Math.floor(ttlSeconds), MAX_LAN_QR_TTL_SECONDS));
    const now = Date.now();
    this.prunePairTokens(now);
    const token = randomBytes(16).toString("base64url");
    const expiresAtMs = now + clampedTtl * 1000;
    this.pairTokens.push({ token, expiresAtMs });
    if (this.pairTokens.length > MAX_ACTIVE_PAIR_TOKENS) {
      this.pairTokens.splice(0, this.pairTokens.length - MAX_ACTIVE_PAIR_TOKENS);
    }

    const identity = this.options.getIdentity();
    const deviceName = this.options.getDeviceName();
    const deviceColor = this.options.getDeviceColor();
    const endpoints = this.options.getEndpoints(this.actualPort);
    const uri = encodeLanPairingUri({
      version: 1,
      deviceId: identity.deviceId,
      e2ePublicKey: identity.e2ePublicKey,
      port: this.actualPort,
      endpoints: endpoints.length > 0 ? endpoints : [{ host: "127.0.0.1", port: this.actualPort, kind: "lan" }],
      deviceName,
      ...(deviceColor ? { deviceColor } : {}),
      pairToken: token,
    });

    return {
      uri,
      pair_token: token,
      expires_at: new Date(expiresAtMs).toISOString(),
      device_id: identity.deviceId,
      device_name: deviceName,
      e2e_public_key: identity.e2ePublicKey,
      port: this.actualPort,
      endpoints,
    };
  }

  private prunePairTokens(nowMs: number): void {
    this.pairTokens = this.pairTokens.filter((entry) => entry.expiresAtMs > nowMs);
  }

  private consumePairToken(candidate: string): boolean {
    const now = Date.now();
    this.prunePairTokens(now);
    const candBuf = Buffer.from(candidate, "utf8");
    for (let i = 0; i < this.pairTokens.length; i++) {
      const entry = this.pairTokens[i]!;
      const entryBuf = Buffer.from(entry.token, "utf8");
      if (candBuf.byteLength === entryBuf.byteLength && timingSafeEqual(candBuf, entryBuf)) {
        this.pairTokens.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  private pruneNonces(nowMs: number): void {
    for (const [nonce, expiresAt] of this.seenNonces.entries()) {
      if (expiresAt <= nowMs) this.seenNonces.delete(nonce);
    }
  }

  private buildHelloPayload(): LanHelloPayload {
    const identity = this.options.getIdentity();
    const port = this.actualPort ?? this.options.defaultPort ?? resolveDefaultLanPort();
    return {
      protocol_version: LAN_PROTOCOL_VERSION,
      device_id: identity.deviceId,
      cloud_device_id: this.options.getCloudDeviceId(),
      device_name: this.options.getDeviceName(),
      device_color: this.options.getDeviceColor(),
      platform: this.options.getPlatform(),
      connector_version: this.options.getConnectorVersion(),
      e2e_public_key: identity.e2ePublicKey,
      endpoints: this.options.getEndpoints(port),
      server_time_ms: Date.now(),
    };
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;

    try {
      if (method === "GET" && pathname === "/lan/hello") {
        sendJson(res, 200, this.buildHelloPayload() as unknown as Record<string, unknown>);
        return;
      }

      if (method === "POST" && pathname === "/lan/pair/start") {
        await this.handlePairStart(req, res);
        return;
      }

      if (method === "POST" && pathname === "/lan/pair/status") {
        await this.handlePairStatus(req, res);
        return;
      }

      if (method === "POST" && pathname === "/lan/pair/reveal") {
        await this.handlePairReveal(req, res);
        return;
      }

      if (method === "POST" && pathname === "/lan/tunnel/open") {
        await this.handleTunnelOpen(req, res);
        return;
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (err instanceof MeshCallError) {
        const reason =
          err.details && typeof err.details === "object" && "reason" in err.details
            ? String((err.details as { reason?: unknown }).reason)
            : err.code;
        sendJson(res, meshErrorToHttpStatus(err), { error: reason, message: err.message });
        return;
      }
      const status = typeof (err as { httpStatus?: unknown })?.httpStatus === "number"
        ? (err as { httpStatus: number }).httpStatus
        : 500;
      const code = typeof (err as { errorCode?: unknown })?.errorCode === "string"
        ? (err as { errorCode: string }).errorCode
        : "internal_error";
      sendJson(res, status, { error: code, message: err instanceof Error ? err.message : String(err) });
    }
  }

  private async handlePairStart(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const pairingId = typeof body.pairing_id === "string" ? body.pairing_id.trim() : "";
    const clientPub = typeof body.client_pub === "string" ? body.client_pub.trim() : "";
    const clientLabel = typeof body.client_label === "string" ? body.client_label.trim() : "";
    const platform = typeof body.platform === "string" && body.platform.trim() ? body.platform.trim() : null;
    const commit = typeof body.commit === "string" ? body.commit.trim() : "";
    const pairToken = typeof body.pair_token === "string" && body.pair_token.trim() ? body.pair_token.trim() : undefined;

    if (!pairingId || !clientPub || !clientLabel) {
      sendJson(res, 400, { error: "invalid_argument", message: "pairing_id, client_pub, and client_label are required" });
      return;
    }

    try {
      decodeBase64Url32Strict(clientPub, "client_pub");
    } catch (err) {
      sendJson(res, 400, { error: "invalid_client_pub", message: err instanceof Error ? err.message : String(err) });
      return;
    }

    const identity = this.options.getIdentity();

    if (pairToken !== undefined) {
      if (!this.consumePairToken(pairToken)) {
        sendJson(res, 403, { error: "invalid_pair_token", message: "Pairing token is invalid, expired, or already used" });
        return;
      }
      const paired = this.options.stateDb.upsertLanPairedClient({
        clientPubKey: clientPub,
        clientLabel: clientLabel.slice(0, 80),
        platform,
      });
      this.options.onClientPaired?.(paired, "qr_token");
      this.options.onLog?.("info", "LAN client paired via QR token", {
        client_label: paired.clientLabel,
        platform: paired.platform,
      });
      sendJson(res, 200, {
        pairing_id: pairingId,
        device_id: identity.deviceId,
        e2e_public_key: identity.e2ePublicKey,
        status: "approved",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      return;
    }

    if (!commit) {
      sendJson(res, 400, { error: "invalid_argument", message: "commit is required for SAS pairing" });
      return;
    }

    const result = this.options.sas.pairingStart({
      profileId: LAN_PAIRING_PROFILE_ID,
      deviceId: identity.deviceId,
      devicePubKeyBase64Url: identity.e2ePublicKey,
      pairingId,
      clientPubKeyBase64Url: clientPub,
      clientLabel: clientLabel.slice(0, 80),
      platform,
      commitBase64Url: commit,
      role: "owner",
    });

    sendJson(res, 200, {
      pairing_id: pairingId,
      device_id: result.device_id,
      status: result.status,
      expires_at: result.expires_at,
    });
  }

  private async handlePairStatus(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const pairingId = typeof body.pairing_id === "string" ? body.pairing_id.trim() : "";
    if (!pairingId) {
      sendJson(res, 400, { error: "invalid_argument", message: "pairing_id is required" });
      return;
    }
    const result = this.options.sas.pairingStatus({
      profileId: LAN_PAIRING_PROFILE_ID,
      pairingId,
    });
    sendJson(res, 200, result as unknown as Record<string, unknown>);
  }

  private async handlePairReveal(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const pairingId = typeof body.pairing_id === "string" ? body.pairing_id.trim() : "";
    const nonceC = typeof body.nonce_c === "string" ? body.nonce_c.trim() : "";
    if (!pairingId || !nonceC) {
      sendJson(res, 400, { error: "invalid_argument", message: "pairing_id and nonce_c are required" });
      return;
    }
    const result = this.options.sas.pairingReveal({
      profileId: LAN_PAIRING_PROFILE_ID,
      pairingId,
      nonceCBase64Url: nonceC,
    });
    sendJson(res, 200, result as unknown as Record<string, unknown>);
  }

  private async handleTunnelOpen(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const clientPub = typeof body.client_pub === "string" ? body.client_pub.trim() : "";
    const timestampMs = typeof body.timestamp_ms === "number" ? body.timestamp_ms : Number.NaN;
    const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
    const proof = typeof body.proof === "string" ? body.proof.trim() : "";

    if (!clientPub || !Number.isFinite(timestampMs) || nonce.length < 16 || nonce.length > 128 || !proof) {
      sendJson(res, 400, { error: "invalid_argument", message: "client_pub, timestamp_ms, nonce (>=16 chars), and proof are required" });
      return;
    }

    const paired = this.options.stateDb.getLanPairedClient(clientPub);
    if (!paired) {
      sendJson(res, 403, { error: "client_not_paired", message: "Client is not paired with this LAN host" });
      return;
    }

    const nowMs = Date.now();
    if (Math.abs(nowMs - timestampMs) > TUNNEL_TIMESTAMP_SKEW_MS) {
      sendJson(res, 401, {
        error: "timestamp_skew",
        message: "Client clock skew exceeds 5 minutes",
        server_time_ms: nowMs,
      });
      return;
    }

    this.pruneNonces(nowMs);
    const nonceKey = `${clientPub}:${nonce}`;
    if (this.seenNonces.has(nonceKey)) {
      sendJson(res, 401, { error: "nonce_replayed", message: "Tunnel open nonce already used" });
      return;
    }

    const identity = this.options.getIdentity();
    const ok = verifyLanTunnelProof({
      privateKeyBase64Url: identity.e2ePrivateKey,
      peerPublicKeyBase64Url: clientPub,
      deviceId: identity.deviceId,
      clientPubKeyBase64Url: clientPub,
      timestampMs,
      nonce,
      proof,
    });
    if (!ok) {
      sendJson(res, 401, { error: "invalid_proof", message: "Tunnel authentication proof failed" });
      return;
    }

    this.seenNonces.set(nonceKey, nowMs + TUNNEL_NONCE_TTL_MS);
    this.options.stateDb.touchLanPairedClient(clientPub);

    const principal = `lan_client:${fingerprintClientPubKey(clientPub)}`;
    const opened = await this.options.lanRouter.openSealedLanTunnel({
      instanceId: identity.deviceId,
      e2eKey: identity.e2ePublicKey,
      principal,
      ttlSeconds: LAN_TUNNEL_TTL_SECONDS,
    });

    const port = this.actualPort ?? this.options.defaultPort ?? resolveDefaultLanPort();
    sendJson(res, 200, {
      tunnel_id: opened.tunnel_id,
      credential: opened.credential,
      device_id: identity.deviceId,
      e2e_public_key: identity.e2ePublicKey,
      ws_path: "/mesh",
      expires_at: new Date(opened.expires_at_unix_ms).toISOString(),
      endpoints: this.options.getEndpoints(port),
    });
  }

  private handleUpgrade(req: IncomingMessage, clientSocket: Socket, head: Buffer): void {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    if (parsed.pathname !== "/mesh" || !this.options.lanRouter.isRunning) {
      clientSocket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }

    const routerPort = this.options.lanRouter.internalPort;
    const upstream = net.connect({ host: "127.0.0.1", port: routerPort });
    this.activeSockets.add(clientSocket);
    this.activeSockets.add(upstream);

    const cleanup = () => {
      this.activeSockets.delete(clientSocket);
      this.activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    upstream.once("error", () => {
      if (!clientSocket.destroyed) {
        try {
          clientSocket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        } catch {
          // ignore
        }
      }
      cleanup();
    });
    clientSocket.once("error", cleanup);
    upstream.once("close", cleanup);
    clientSocket.once("close", cleanup);

    upstream.once("connect", () => {
      const targetPath = `/${parsed.search}`;
      const lines = [`GET ${targetPath} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i]!;
        const val = req.rawHeaders[i + 1] ?? "";
        if (key.toLowerCase() === "host") {
          lines.push(`Host: 127.0.0.1:${routerPort}`);
        } else {
          lines.push(`${key}: ${val}`);
        }
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.byteLength > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
  }
}
