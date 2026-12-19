/**
 * Pure-Node client for WorkBuddy's local authenticated IPC (`wbipc`).
 *
 * Discovery: `$WORKBUDDY_CONFIG_DIR/wbipc/endpoint.json` (default `~/.workbuddy/wbipc/endpoint.json`, mode 0600)
 * containing `{ endpoint, ticket }`.
 * Transport: Unix Domain Socket on macOS/Linux; Windows Named Pipe (`\\.\pipe\wbipc-...`) on Windows.
 * Node's `net.createConnection` supports both transports natively without native addons or external processes.
 */

import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 1024 * 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;

export type WbipcErrorCode =
  | "E_NOT_WORKBUDDY"
  | "E_ENDPOINT_UNTRUSTED"
  | "E_CONSENT_REQUIRED"
  | "E_TICKET_INVALID"
  | "E_PROTOCOL_MISMATCH"
  | "E_TIMEOUT"
  | "E_REVOKED"
  | "E_BAD_REQUEST"
  | "E_METHOD_UNKNOWN"
  | "E_INTERNAL"
  | (string & {});

export class WbipcError extends Error {
  readonly code: WbipcErrorCode;
  readonly data: Record<string, unknown>;

  constructor(code: WbipcErrorCode, message: string, data: Record<string, unknown> = {}) {
    super(`${code}: ${message}`);
    this.name = "WbipcError";
    this.code = code;
    this.data = data;
  }
}

export interface WbipcDiscoveryRecord {
  endpoint: string;
  ticket: string;
}

export interface WbipcHttpFetchResponse {
  status: number;
  headers?: Record<string, string | string[]>;
  body: unknown;
}

export interface WbipcClientLike {
  readonly pipes: readonly string[];
  readonly connectionEpoch: string;
  getPipe(name: string): Promise<{ channel: string; methods: string[] }>;
  httpFetch<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    urlPath: string,
    body?: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T>;
  close(): void;
}

export interface ConnectWbipcOptions {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  clientId?: string;
  clientKind?: string;
  clientVersion?: string;
  endpoint?: string;
  ticket?: string;
  handshakeTimeoutMs?: number;
  connectSocket?: (connectPath: string) => net.Socket;
  signal?: AbortSignal;
}

export interface WorkBuddyInstallationProbe {
  path: string | undefined;
  version: string | null;
  running: boolean;
  configDir: string;
  appPath: string | null;
}

export interface ProbeWorkBuddyOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Optional explicit app bundle or executable path configured by the user (`spec.command`). */
  command?: string;
  appPaths?: readonly string[];
}

export function resolveWorkBuddyConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const override = env.WORKBUDDY_CONFIG_DIR?.trim();
  if (override) return override;
  return path.join(homeDir, ".workbuddy");
}

export function workBuddyDiscoveryPath(configDir: string): string {
  return path.join(configDir, "wbipc", "endpoint.json");
}

export function normalizeWbipcConnectPath(endpoint: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = endpoint.trim();
  if (platform === "win32" && trimmed.startsWith("unix:")) {
    return trimmed.slice("unix:".length);
  }
  return trimmed;
}

export function encodeWbipcTranscript(
  role: "server" | "client",
  protocol: number,
  endpoint: string,
  clientNonce: string,
  serverNonce: string,
): Buffer {
  const domain = role === "server" ? "wbipc-s" : "wbipc-c";
  const parts = [domain, String(protocol), endpoint, clientNonce, serverNonce];
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const raw = Buffer.from(part, "utf8");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(raw.length, 0);
    chunks.push(len, raw);
  }
  return Buffer.concat(chunks);
}

export function computeWbipcProof(
  ticket: string,
  role: "server" | "client",
  protocol: number,
  endpoint: string,
  clientNonce: string,
  serverNonce: string,
): string {
  return crypto
    .createHmac("sha256", Buffer.from(ticket, "utf8"))
    .update(encodeWbipcTranscript(role, protocol, endpoint, clientNonce, serverNonce))
    .digest("base64url");
}

export function computeWbipcTicketId(ticket: string): string {
  return crypto.createHash("sha256").update(ticket, "utf8").digest("hex").slice(0, 16);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function defaultWorkBuddyAppCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/WorkBuddy.app",
      path.join(homeDir, "Applications", "WorkBuddy.app"),
    ];
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? "C:\\Program Files";
    return [
      path.join(localAppData, "Programs", "WorkBuddy", "WorkBuddy.exe"),
      path.join(localAppData, "Programs", "workbuddy", "WorkBuddy.exe"),
      path.join(programFiles, "WorkBuddy", "WorkBuddy.exe"),
    ];
  }
  return ["/opt/WorkBuddy/workbuddy", "/usr/bin/workbuddy"];
}

function isExplicitWorkBuddyAppCommand(command: string | undefined): command is string {
  if (!command) return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower === "workbuddy" || lower === "workbuddy.exe") return false;
  if (lower.endsWith("endpoint.json")) return false;
  return true;
}

export function resolveWorkBuddyAppCandidates(options: ProbeWorkBuddyOptions = {}): string[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const base = options.appPaths ? [...options.appPaths] : defaultWorkBuddyAppCandidates(platform, env, homeDir);
  if (!isExplicitWorkBuddyAppCommand(options.command)) {
    return base;
  }
  const expanded = options.command.trim().replace(/^~(?=$|[\\/])/u, () => homeDir);
  const seen = new Set<string>([platform === "win32" ? expanded.toLowerCase() : expanded]);
  const out = [expanded];
  for (const candidate of base) {
    const key = platform === "win32" ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

/**
 * Finds the installed WorkBuddy Desktop bundle or executable on disk without launching anything.
 */
export function findInstalledWorkBuddyAppPath(options: ProbeWorkBuddyOptions = {}): string | null {
  const candidates = resolveWorkBuddyAppCandidates(options);
  return candidates.find((p) => existsSync(p)) ?? null;
}

async function readMacAppVersion(appPath: string): Promise<string | null> {
  try {
    const plist = await readFile(path.join(appPath, "Contents", "Info.plist"), "utf8");
    const match =
      /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist) ??
      /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist);
    return match?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

const DEFAULT_DISCOVERY_RETRY_DELAYS_MS: readonly number[] = [25, 50, 100];

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
  }
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new WbipcError("E_REVOKED", "wbipc connection cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface ReadWbipcDiscoveryOptions {
  /** Max retries on transient half-written/unparseable discovery JSON (default: 3). */
  retries?: number;
  retryDelaysMs?: readonly number[];
  signal?: AbortSignal;
}

export async function readWbipcDiscovery(
  configDir: string,
  options: ReadWbipcDiscoveryOptions = {},
): Promise<WbipcDiscoveryRecord | null> {
  const filePath = workBuddyDiscoveryPath(configDir);
  const delays = options.retryDelaysMs ?? DEFAULT_DISCOVERY_RETRY_DELAYS_MS;
  const maxRetries = options.retries !== undefined ? Math.max(0, options.retries) : delays.length;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (options.signal?.aborted) {
      throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
    }
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw new WbipcError("E_NOT_WORKBUDDY", `Cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      if (attempt < maxRetries) {
        const delayMs = delays[Math.min(attempt, delays.length - 1)] ?? 50;
        await sleepAbortable(delayMs, options.signal);
        continue;
      }
      throw new WbipcError(
        "E_TICKET_INVALID",
        `Malformed WorkBuddy wbipc discovery file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const obj = asRecord(parsed);
    const endpoint = typeof obj.endpoint === "string" ? obj.endpoint.trim() : "";
    const ticket = typeof obj.ticket === "string" ? obj.ticket.trim() : "";
    if (!endpoint || !ticket) return null;
    return { endpoint, ticket };
  }
  return null;
}

export async function readWorkBuddyLocalDeviceId(configDir: string): Promise<string | null> {
  try {
    const id = (await readFile(path.join(configDir, "device-id"), "utf8")).trim();
    return id || null;
  } catch {
    return null;
  }
}

/**
 * Checks whether WorkBuddy Desktop is installed (or currently exposing a live `wbipc` endpoint) on this device.
 * Never spawns external processes or writes any files.
 */
export async function probeWorkBuddyInstallation(
  options: ProbeWorkBuddyOptions = {},
): Promise<WorkBuddyInstallationProbe> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const configDir = resolveWorkBuddyConfigDir(env, homeDir);
  const appPath = findInstalledWorkBuddyAppPath({
    env,
    platform,
    homeDir,
    ...(options.command ? { command: options.command } : {}),
    ...(options.appPaths ? { appPaths: options.appPaths } : {}),
  });
  const discovery = await readWbipcDiscovery(configDir, { retries: 0 }).catch(() => null);
  const deviceId = await readWorkBuddyLocalDeviceId(configDir);

  let running = false;
  if (discovery) {
    const connectPath = normalizeWbipcConnectPath(discovery.endpoint, platform);
    running = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection(connectPath);
      const timer = setTimeout(() => {
        sock.destroy();
        resolve(false);
      }, 1_000);
      timer.unref?.();
      sock.once("connect", () => {
        clearTimeout(timer);
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        clearTimeout(timer);
        sock.destroy();
        resolve(false);
      });
    });
  }

  let version: string | null = null;
  if (appPath && platform === "darwin") {
    version = await readMacAppVersion(appPath);
  }

  // Require either a live wbipc endpoint, an installed app bundle/binary, or a populated local WorkBuddy profile.
  const installed = running || appPath !== null || (discovery !== null && deviceId !== null);
  const resolvedPath = installed ? (appPath ?? workBuddyDiscoveryPath(configDir)) : undefined;

  return {
    path: resolvedPath,
    version,
    running,
    configDir,
    appPath,
  };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
  onAbort: (() => void) | undefined;
  signal: AbortSignal | undefined;
}

export class WbipcClient implements WbipcClientLike {
  readonly pipes: readonly string[];
  readonly connectionEpoch: string;
  private readonly socket: net.Socket;
  private readonly pending = new Map<number, PendingRpc>();
  private requestPipeCache: Promise<{ channel: string; methods: string[] }> | undefined;
  private buffer: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private closed = false;

  private constructor(
    socket: net.Socket,
    pipes: readonly string[],
    connectionEpoch: string,
    initialBuffer: Buffer,
  ) {
    this.socket = socket;
    this.pipes = [...pipes];
    this.connectionEpoch = connectionEpoch;
    this.buffer = initialBuffer;

    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", (err) => this.failAll(new WbipcError("E_REVOKED", `wbipc socket error: ${err.message}`)));
    socket.on("close", () => this.failAll(new WbipcError("E_REVOKED", "wbipc connection closed by host")));

    if (this.buffer.length > 0) {
      this.drainFrames();
    }
  }

  static async connect(options: ConnectWbipcOptions = {}): Promise<WbipcClient> {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const configDir = options.configDir ?? resolveWorkBuddyConfigDir(env);
    let endpoint = options.endpoint?.trim() ?? "";
    let ticket = options.ticket?.trim() ?? "";

    if (!endpoint || !ticket) {
      const found = await readWbipcDiscovery(configDir, {
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (!found) {
        throw new WbipcError(
          "E_NOT_WORKBUDDY",
          "WorkBuddy Desktop is not running or has not initialized wbipc on this device.",
        );
      }
      endpoint = endpoint || found.endpoint;
      ticket = ticket || found.ticket;
    }

    const connectPath = normalizeWbipcConnectPath(endpoint, platform);
    const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const socket = options.connectSocket ? options.connectSocket(connectPath) : net.createConnection(connectPath);

    let buffer = Buffer.alloc(0);
    let settled = false;
    const lineWaiters: Array<{ resolve: (frame: Record<string, unknown>) => void; reject: (err: Error) => void }> = [];

    const failHandshake = (err: Error) => {
      while (lineWaiters.length > 0) {
        lineWaiters.shift()!.reject(err);
      }
    };

    const onHandshakeData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (lineWaiters.length > 0) {
        const nl = buffer.indexOf(0x0a);
        if (nl < 0) {
          if (buffer.length > MAX_FRAME_BYTES) {
            failHandshake(new WbipcError("E_PROTOCOL_MISMATCH", "wbipc handshake frame exceeds maximum size"));
          }
          break;
        }
        const rawLine = buffer.subarray(0, nl);
        buffer = buffer.subarray(nl + 1);
        if (rawLine.length === 0) continue;
        if (rawLine.length > MAX_FRAME_BYTES) {
          failHandshake(new WbipcError("E_PROTOCOL_MISMATCH", "wbipc handshake frame exceeds maximum size"));
          break;
        }
        try {
          const parsed = JSON.parse(rawLine.toString("utf8"));
          lineWaiters.shift()!.resolve(asRecord(parsed));
        } catch {
          failHandshake(new WbipcError("E_ENDPOINT_UNTRUSTED", "malformed wbipc handshake JSON frame"));
          break;
        }
      }
    };

    const onHandshakeError = (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
        failHandshake(
          new WbipcError("E_NOT_WORKBUDDY", "WorkBuddy Desktop wbipc endpoint is not accepting connections."),
        );
      } else {
        failHandshake(new WbipcError("E_NOT_WORKBUDDY", `Failed to connect to WorkBuddy wbipc: ${err.message}`));
      }
    };

    const onHandshakeClose = () => {
      failHandshake(new WbipcError("E_ENDPOINT_UNTRUSTED", "wbipc endpoint closed during handshake"));
    };

    socket.on("data", onHandshakeData);
    socket.on("error", onHandshakeError);
    socket.on("close", onHandshakeClose);

    const readHandshakeFrame = (): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const nl = buffer.indexOf(0x0a);
        if (nl >= 0) {
          const rawLine = buffer.subarray(0, nl);
          buffer = buffer.subarray(nl + 1);
          try {
            resolve(asRecord(JSON.parse(rawLine.toString("utf8"))));
          } catch {
            reject(new WbipcError("E_ENDPOINT_UNTRUSTED", "malformed wbipc handshake JSON frame"));
          }
          return;
        }
        lineWaiters.push({ resolve, reject });
      });

    const deadlineAt = Date.now() + timeoutMs;
    let handshakeTimer: NodeJS.Timeout | undefined;
    const armTimeout = () => {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        failHandshake(new WbipcError("E_ENDPOINT_UNTRUSTED", "wbipc handshake timed out"));
        socket.destroy();
        return;
      }
      handshakeTimer = setTimeout(() => {
        if (settled) return;
        if (Date.now() < deadlineAt) {
          armTimeout();
          return;
        }
        failHandshake(new WbipcError("E_ENDPOINT_UNTRUSTED", "wbipc handshake timed out"));
        socket.destroy();
      }, remaining);
    };
    armTimeout();

    const onAbort = () => {
      failHandshake(new WbipcError("E_REVOKED", "wbipc connection cancelled"));
      socket.destroy();
    };
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(handshakeTimer);
        socket.destroy();
        throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      if (socket.connecting) {
        await new Promise<void>((resolve, reject) => {
          const onConnect = () => {
            cleanup();
            resolve();
          };
          const onErr = (err: NodeJS.ErrnoException) => {
            cleanup();
            if (err.code === "ENOENT" || err.code === "ECONNREFUSED") {
              reject(new WbipcError("E_NOT_WORKBUDDY", "WorkBuddy Desktop wbipc endpoint is not accepting connections."));
            } else {
              reject(new WbipcError("E_NOT_WORKBUDDY", `Failed to connect to WorkBuddy wbipc: ${err.message}`));
            }
          };
          const onCls = () => {
            cleanup();
            reject(new WbipcError("E_NOT_WORKBUDDY", "WorkBuddy Desktop wbipc socket closed before connect"));
          };
          const cleanup = () => {
            socket.off("connect", onConnect);
            socket.off("error", onErr);
            socket.off("close", onCls);
          };
          socket.once("connect", onConnect);
          socket.once("error", onErr);
          socket.once("close", onCls);
        });
      }

      const clientNonce = crypto.randomBytes(16).toString("base64url");
      const hello: Record<string, unknown> = {
        type: "session_hello",
        protocol_min: PROTOCOL_VERSION,
        protocol_max: PROTOCOL_VERSION,
        client_nonce: clientNonce,
        ticket_id: computeWbipcTicketId(ticket),
        client: {
          kind: options.clientKind ?? "tool",
          id: options.clientId ?? "agents-anywhere",
          version: options.clientVersion ?? "3.0.0",
        },
      };
      socket.write(`${JSON.stringify(hello)}\n`);

      const challenge = await readHandshakeFrame();
      if (challenge.type === "session_hello_error") {
        const code = typeof challenge.code === "string" ? challenge.code : "rejected";
        throw new WbipcError(
          code === "protocol_mismatch" ? "E_PROTOCOL_MISMATCH" : "E_TICKET_INVALID",
          `wbipc handshake rejected: ${code}`,
        );
      }
      if (challenge.type !== "session_challenge") {
        throw new WbipcError("E_ENDPOINT_UNTRUSTED", `unexpected wbipc handshake frame: ${String(challenge.type)}`);
      }

      const serverNonce = typeof challenge.server_nonce === "string" ? challenge.server_nonce : "";
      const providedProof = typeof challenge.server_proof === "string" ? challenge.server_proof : "";
      const expectedProof = computeWbipcProof(ticket, "server", PROTOCOL_VERSION, endpoint, clientNonce, serverNonce);
      const expectedBuf = Buffer.from(expectedProof, "utf8");
      const providedBuf = Buffer.from(providedProof, "utf8");
      if (!serverNonce || expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
        throw new WbipcError("E_ENDPOINT_UNTRUSTED", "wbipc endpoint failed to prove ticket possession");
      }

      const clientProof = computeWbipcProof(ticket, "client", PROTOCOL_VERSION, endpoint, clientNonce, serverNonce);
      socket.write(`${JSON.stringify({ type: "session_prove", client_proof: clientProof })}\n`);

      const ack = await readHandshakeFrame();
      if (ack.type !== "session_hello_ack") {
        const code = typeof ack.code === "string" ? ack.code : "rejected";
        throw new WbipcError("E_TICKET_INVALID", `wbipc handshake rejected: ${code}`);
      }

      settled = true;
      clearTimeout(handshakeTimer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.off("data", onHandshakeData);
      socket.off("error", onHandshakeError);
      socket.off("close", onHandshakeClose);

      const pipes = Array.isArray(ack.pipes) ? ack.pipes.filter((p): p is string => typeof p === "string") : [];
      const epoch = typeof ack.connection_epoch === "string" ? ack.connection_epoch : "";
      return new WbipcClient(socket, pipes, epoch, buffer);
    } catch (err) {
      settled = true;
      clearTimeout(handshakeTimer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.off("data", onHandshakeData);
      socket.off("error", onHandshakeError);
      socket.off("close", onHandshakeClose);
      socket.destroy();
      throw err;
    }
  }

  async getPipe(name: string): Promise<{ channel: string; methods: string[] }> {
    const result = asRecord(await this.request("broker/GetPipe", { pipe: name }));
    const channel = typeof result.channel === "string" ? result.channel : "";
    const methods = Array.isArray(result.methods) ? result.methods.filter((m): m is string => typeof m === "string") : [];
    if (!channel) {
      throw new WbipcError("E_INTERNAL", `wbipc broker/GetPipe returned empty channel for ${name}`);
    }
    return { channel, methods };
  }

  private async ensureRequestPipe(): Promise<{ channel: string; methods: string[] }> {
    if (!this.pipes.includes("wb.request")) {
      throw new WbipcError(
        "E_CONSENT_REQUIRED",
        "WorkBuddy host did not expose wb.request; make sure you are signed in to WorkBuddy Desktop.",
      );
    }
    if (!this.requestPipeCache) {
      this.requestPipeCache = this.getPipe("wb.request").catch((err) => {
        this.requestPipeCache = undefined;
        throw err;
      });
    }
    const pipe = await this.requestPipeCache;
    if (!pipe.methods.includes("http.fetch")) {
      throw new WbipcError("E_METHOD_UNKNOWN", "WorkBuddy wb.request pipe does not support http.fetch.");
    }
    return pipe;
  }

  async httpFetch<T = Record<string, unknown>>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    urlPath: string,
    body?: Record<string, unknown>,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const pipe = await this.ensureRequestPipe();
    const params: Record<string, unknown> = { method, path: urlPath };
    if (body !== undefined) {
      params.body_b64 = Buffer.from(JSON.stringify(body), "utf8").toString("base64");
    }
    const raw = asRecord(
      await this.request(`${pipe.channel}/http.fetch`, params, {
        mode: "call",
        timeoutMs: options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    );
    const status = typeof raw.status === "number" ? raw.status : 0;
    const bodyB64 = typeof raw.body_b64 === "string" ? raw.body_b64 : "";
    let decoded: unknown = {};
    if (bodyB64) {
      try {
        decoded = JSON.parse(Buffer.from(bodyB64, "base64").toString("utf8"));
      } catch {
        throw new WbipcError("E_INTERNAL", `WorkBuddy API ${urlPath} returned non-JSON payload (HTTP ${status})`);
      }
    }
    const envelope = asRecord(decoded);
    const apiCode = envelope.code;
    if (status === 401 || status === 403) {
      throw new WbipcError("E_CONSENT_REQUIRED", `WorkBuddy authentication required for ${urlPath} (HTTP ${status})`);
    }
    if (status < 200 || status >= 300 || (apiCode !== undefined && apiCode !== 0 && apiCode !== "0")) {
      const msg =
        typeof envelope.message === "string" && envelope.message
          ? envelope.message
          : typeof envelope.msg === "string" && envelope.msg
            ? envelope.msg
            : `HTTP ${status} code=${String(apiCode ?? "")}`;
      throw new WbipcError("E_INTERNAL", `WorkBuddy API ${urlPath} failed: ${msg}`);
    }
    return (envelope.data !== undefined ? envelope.data : decoded) as T;
  }

  request(
    method: string,
    params: Record<string, unknown>,
    options: { mode?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new WbipcError("E_REVOKED", "wbipc connection closed"));
    }
    const id = this.nextId++;
    const frame: Record<string, unknown> = {
      jsonrpc: "2.0",
      id,
      method,
      params,
      ...(options.mode ? { mode: options.mode } : {}),
    };
    const payload = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
    if (payload.length > MAX_FRAME_BYTES) {
      return Promise.reject(new WbipcError("E_BAD_REQUEST", `wbipc frame exceeds ${MAX_FRAME_BYTES} bytes`));
    }

    return new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
      const deadlineAt = Date.now() + timeoutMs;

      const entry: PendingRpc = {
        resolve,
        reject,
        timer: undefined,
        onAbort: undefined,
        signal: options.signal,
      };

      const cleanupEntry = () => {
        if (entry.timer) clearTimeout(entry.timer);
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        this.pending.delete(id);
      };

      const armTimer = () => {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) {
          cleanupEntry();
          this.sendCancel(id);
          reject(new WbipcError("E_TIMEOUT", `wbipc request timed out after ${timeoutMs}ms: ${method}`));
          return;
        }
        entry.timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          if (Date.now() < deadlineAt) {
            armTimer();
            return;
          }
          cleanupEntry();
          this.sendCancel(id);
          reject(new WbipcError("E_TIMEOUT", `wbipc request timed out after ${timeoutMs}ms: ${method}`));
        }, remaining);
      };
      armTimer();

      if (options.signal) {
        if (options.signal.aborted) {
          cleanupEntry();
          reject(new WbipcError("E_REVOKED", "wbipc request cancelled"));
          return;
        }
        entry.onAbort = () => {
          if (!this.pending.has(id)) return;
          cleanupEntry();
          this.sendCancel(id);
          reject(new WbipcError("E_REVOKED", "wbipc request cancelled"));
        };
        options.signal.addEventListener("abort", entry.onAbort, { once: true });
      }

      this.pending.set(id, entry);
      try {
        this.socket.write(payload);
      } catch (err) {
        cleanupEntry();
        reject(new WbipcError("E_REVOKED", `wbipc write failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.failAll(new WbipcError("E_REVOKED", "wbipc connection closed"));
  }

  private sendCancel(id: number): void {
    if (this.closed) return;
    try {
      this.socket.write(`${JSON.stringify({ jsonrpc: "2.0", method: "$/cancel", params: { id } })}\n`);
    } catch {
      // best-effort cancel
    }
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.drainFrames();
  }

  private drainFrames(): void {
    while (!this.closed) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl < 0) {
        if (this.buffer.length > MAX_FRAME_BYTES) {
          this.failAll(new WbipcError("E_PROTOCOL_MISMATCH", `wbipc frame exceeds ${MAX_FRAME_BYTES} bytes`));
          this.socket.destroy();
        }
        break;
      }
      const line = this.buffer.subarray(0, nl);
      this.buffer = this.buffer.subarray(nl + 1);
      if (line.length === 0) continue;
      if (line.length > MAX_FRAME_BYTES) {
        this.failAll(new WbipcError("E_PROTOCOL_MISMATCH", `wbipc frame exceeds ${MAX_FRAME_BYTES} bytes`));
        this.socket.destroy();
        break;
      }
      let frame: Record<string, unknown>;
      try {
        frame = asRecord(JSON.parse(line.toString("utf8")));
      } catch {
        this.failAll(new WbipcError("E_PROTOCOL_MISMATCH", "malformed wbipc JSON frame"));
        this.socket.destroy();
        break;
      }
      const id = typeof frame.id === "number" ? frame.id : null;
      if (id === null) continue;
      const entry = this.pending.get(id);
      if (!entry) continue;
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      this.pending.delete(id);
      if (frame.error !== undefined) {
        const errObj = asRecord(frame.error);
        const code = typeof errObj.code === "string" ? errObj.code : "E_INTERNAL";
        const message = typeof errObj.message === "string" ? errObj.message : "wbipc request failed";
        entry.reject(new WbipcError(code, message, asRecord(errObj.data)));
      } else {
        entry.resolve(frame.result);
      }
    }
  }

  private failAll(error: WbipcError): void {
    this.closed = true;
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(error);
    }
    this.pending.clear();
  }
}

export interface WorkBuddyAccountSummary {
  uid: string;
  nickname: string | null;
  type: string | null;
}

/**
 * Strictly read-only query of the signed-in WorkBuddy account via local `wbipc`.
 * Never returns or logs credentials, tokens, phone numbers, or OpenIDs.
 */
export async function readWorkBuddyAccountViaWbipc(
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ status: "authenticated" | "unauthenticated" | "not_running"; accountLabel: string | null; error: string | null }> {
  let client: WbipcClient | undefined;
  try {
    client = await WbipcClient.connect({
      ...(options.env ? { env: options.env } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      handshakeTimeoutMs: Math.min(options.timeoutMs ?? 4_000, 5_000),
    });
    const res = await client.httpFetch<{ accounts?: Array<Record<string, unknown>> }>("GET", "/console/accounts", undefined, {
      timeoutMs: options.timeoutMs ?? 5_000,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const accounts = Array.isArray(res.accounts) ? res.accounts : [];
    const selected = accounts.find((a) => a.type === "personal") ?? accounts[0];
    if (!selected || typeof selected.uid !== "string" || !selected.uid) {
      return { status: "unauthenticated", accountLabel: null, error: null };
    }
    const nickname =
      typeof selected.nickname === "string" && selected.nickname.trim() ? selected.nickname.trim() : "WorkBuddy";
    return { status: "authenticated", accountLabel: nickname, error: null };
  } catch (err) {
    if (err instanceof WbipcError) {
      if (err.code === "E_NOT_WORKBUDDY") {
        return { status: "not_running", accountLabel: null, error: null };
      }
      if (err.code === "E_CONSENT_REQUIRED") {
        return { status: "unauthenticated", accountLabel: null, error: err.message };
      }
    }
    return { status: "not_running", accountLabel: null, error: err instanceof Error ? err.message : String(err) };
  } finally {
    client?.close();
  }
}
