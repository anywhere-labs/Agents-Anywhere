import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { inheritedEnv } from "../../common/child-env.js";
import { ensureSecureDirSync, writeAtomicFileSync } from "../../common/paths.js";
import type { LogStore } from "../../storage/log-store.js";

export type PreviewVisibility = "private" | "public";
export type PreviewStatus = "starting" | "active" | "error" | "closed";

export interface FrpTlsConfig {
  enable?: boolean;
  server_name?: string;
  ca_cert_pem?: string;
  client_cert_pem?: string;
  client_key_pem?: string;
  disable_custom_tls_first_byte?: boolean;
}

export interface PreviewSlotGrant {
  preview_id: string;
  url: string;
  subdomain: string;
  frp_server_addr: string;
  frp_tls_config?: FrpTlsConfig;
  preview_ticket: string;
  visibility: PreviewVisibility;
  expires_at: string;
  title?: string;
}

export interface CreatePreviewSlotInput {
  local_port: number;
  local_host: string;
  visibility: PreviewVisibility;
  ttl_minutes?: number;
  title?: string;
}

export interface UpdatePreviewSlotInput {
  preview_id: string;
  visibility?: PreviewVisibility;
  title?: string;
}

export interface UpdatedPreviewSlot {
  preview_id: string;
  visibility: PreviewVisibility;
  title?: string | null;
  expires_at?: string;
  url?: string;
}

export interface PreviewControlApi {
  createSlot(input: CreatePreviewSlotInput): Promise<PreviewSlotGrant>;
  updateSlot(input: UpdatePreviewSlotInput): Promise<UpdatedPreviewSlot>;
  closeSlot(previewId: string): Promise<void>;
}

export interface FrpcStartParams {
  previewId: string;
  localHost: string;
  localPort: number;
  subdomain: string;
  frpServerAddr: string;
  previewTicket: string;
  tlsConfig?: FrpTlsConfig;
  /** Number of pre-opened idle work connections to frps (reduces first-request RTT; default 3). */
  poolCount?: number;
  /** Optional Host header rewrite target for local dev servers that reject non-localhost Host headers. */
  hostHeaderRewrite?: string;
  /** Optional outbound HTTP/SOCKS5 proxy URL (`transport.proxyURL`) for reaching frps. */
  proxyUrl?: string | null;
  onExit: (code: number | null, signal: NodeJS.Signals | null, error?: Error) => void;
}

export interface FrpcProcessHandle {
  readonly pid?: number | null;
  readonly configPath?: string;
  /** Wait until frpc reports the proxy registered on frps (or exits / times out). Returns false if exited early. */
  waitReady?: (timeoutMs?: number) => Promise<boolean>;
  stop(): Promise<void>;
}

export interface FrpcRunner {
  start(params: FrpcStartParams): Promise<FrpcProcessHandle>;
}

export interface PreviewInfo {
  preview_id: string;
  url: string;
  subdomain: string;
  local_host: string;
  local_port: number;
  visibility: PreviewVisibility;
  status: PreviewStatus;
  title: string | null;
  created_at: string;
  expires_at: string;
  error?: string;
}

export interface PreviewEvent {
  type: "snapshot" | "opened" | "updated" | "closed" | "error";
  preview?: PreviewInfo;
  previews?: PreviewInfo[];
  preview_id?: string;
  error?: string;
}

export type PreviewErrorCode =
  | "invalid_argument"
  | "preview_not_found"
  | "previews_unavailable"
  | "preview_limit_reached"
  | "preview_manager_closed"
  | "control_api_failed"
  | "frpc_failed";

export class PreviewError extends Error {
  readonly code: PreviewErrorCode;

  constructor(code: PreviewErrorCode, message: string, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = "PreviewError";
    this.code = code;
  }
}

export interface DefaultFrpcRunnerOptions {
  dataDir?: string;
  frpcBinary?: string;
  /** Extra args placed before `-c <configPath>` (useful for script-based test stubs). */
  extraArgs?: string[];
  logStore?: LogStore;
  killGraceMs?: number;
}

export interface PreviewManagerOptions {
  controlApi?: PreviewControlApi;
  frpcRunner?: FrpcRunner;
  logStore?: LogStore;
  dataDir?: string;
  frpcBinary?: string;
  killGraceMs?: number;
  maxPreviews?: number;
  /** Max time (ms) `open()` waits for frpc to report `start proxy success` before proceeding (default 3000). */
  readyTimeoutMs?: number;
  /** Optional resolver returning an HTTP/SOCKS5 proxy URL (`transport.proxyURL`) for reaching frps. */
  getProxyUrl?: (frpHost: string, frpPort: number) => Promise<string | null> | string | null;
}

const DEFAULT_LOCAL_HOST = "127.0.0.1";
const DEFAULT_MAX_PREVIEWS = 16;
const DEFAULT_KILL_GRACE_MS = 2000;
const DEFAULT_READY_TIMEOUT_MS = 3000;
const DEFAULT_FRP_POOL_COUNT = 3;
const LOCAL_HOST_RE = /^[A-Za-z0-9._:\-[\]]{1,255}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function tomlString(value: string): string {
  return JSON.stringify(value);
}

export function parseHostPort(addr: string): { host: string; port: number } {
  const trimmed = addr.trim();
  if (trimmed.length === 0) {
    throw new PreviewError("invalid_argument", "frp_server_addr must not be empty");
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) {
      throw new PreviewError("invalid_argument", `invalid IPv6 frp_server_addr: ${addr}`);
    }
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest === "") return { host, port: 7000 };
    if (!rest.startsWith(":")) {
      throw new PreviewError("invalid_argument", `invalid frp_server_addr: ${addr}`);
    }
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new PreviewError("invalid_argument", `invalid port in frp_server_addr: ${addr}`);
    }
    return { host, port };
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0 && trimmed.indexOf(":") === lastColon) {
    const host = trimmed.slice(0, lastColon);
    const port = Number(trimmed.slice(lastColon + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new PreviewError("invalid_argument", `invalid port in frp_server_addr: ${addr}`);
    }
    return { host, port };
  }
  return { host: trimmed, port: 7000 };
}

export interface FrpcCertPaths {
  caPath?: string;
  certPath?: string;
  keyPath?: string;
}

export function buildFrpcToml(params: FrpcStartParams, certPaths: FrpcCertPaths = {}): string {
  const { host, port } = parseHostPort(params.frpServerAddr);
  const tlsEnable = params.tlsConfig?.enable ?? true;
  const poolCount =
    typeof params.poolCount === "number" && Number.isInteger(params.poolCount) && params.poolCount >= 0
      ? params.poolCount
      : DEFAULT_FRP_POOL_COUNT;
  const proxyName = `preview-${params.previewId.replace(/[^A-Za-z0-9._-]/g, "_")}`;

  const lines: string[] = [
    `serverAddr = ${tomlString(host)}`,
    `serverPort = ${port}`,
    `loginFailExit = true`,
    "",
    `[transport]`,
    `poolCount = ${poolCount}`,
    ...(params.proxyUrl ? [`proxyURL = ${tomlString(params.proxyUrl)}`] : []),
    "",
    `[transport.tls]`,
    `enable = ${tlsEnable ? "true" : "false"}`,
  ];

  if (params.tlsConfig?.disable_custom_tls_first_byte !== undefined) {
    lines.push(
      `disableCustomTLSFirstByte = ${params.tlsConfig.disable_custom_tls_first_byte ? "true" : "false"}`,
    );
  }
  if (params.tlsConfig?.server_name) {
    lines.push(`serverName = ${tomlString(params.tlsConfig.server_name)}`);
  }
  if (certPaths.caPath) {
    lines.push(`trustedCaFile = ${tomlString(certPaths.caPath)}`);
  }
  if (certPaths.certPath) {
    lines.push(`certFile = ${tomlString(certPaths.certPath)}`);
  }
  if (certPaths.keyPath) {
    lines.push(`keyFile = ${tomlString(certPaths.keyPath)}`);
  }

  lines.push(
    "",
    `[metadatas]`,
    `preview_id = ${tomlString(params.previewId)}`,
    `preview_ticket = ${tomlString(params.previewTicket)}`,
    "",
    `[[proxies]]`,
    `name = ${tomlString(proxyName)}`,
    `type = "http"`,
    `localIP = ${tomlString(params.localHost)}`,
    `localPort = ${params.localPort}`,
    `subdomain = ${tomlString(params.subdomain)}`,
  );
  if (params.hostHeaderRewrite?.trim()) {
    lines.push(`hostHeaderRewrite = ${tomlString(params.hostHeaderRewrite.trim())}`);
  }
  lines.push("");

  return lines.join("\n");
}

const FATAL_FRPC_REJECTION_RE =
  /preview slot not found or expired|invalid preview ticket|register control error:.*(?:not found|expired|revoked|unauthorized|forbidden)/i;
const READY_FRPC_RE = /start proxy success/i;

function pipeLinesToLogStore(
  stream: NodeJS.ReadableStream | null,
  logStore: LogStore | undefined,
  level: "info" | "warn",
  previewId: string,
  onFatalRejection?: (line: string) => void,
  onReady?: () => void,
): void {
  if (!stream) return;
  if (!logStore && !onFatalRejection && !onReady) {
    // Always drain child pipes so frpc cannot deadlock on a full OS pipe buffer.
    stream.resume();
    return;
  }
  let remainder = "";
  let fatalFired = false;
  let readyFired = false;
  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    logStore?.log(level, "frpc", trimmed, { preview_id: previewId });
    if (!readyFired && onReady && READY_FRPC_RE.test(trimmed)) {
      readyFired = true;
      onReady();
    }
    if (!fatalFired && onFatalRejection && FATAL_FRPC_REJECTION_RE.test(trimmed)) {
      fatalFired = true;
      onFatalRejection(trimmed);
    }
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    remainder += chunk;
    const lines = remainder.split(/\r?\n/);
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      handleLine(line);
    }
  });
  stream.on("end", () => {
    handleLine(remainder);
    remainder = "";
  });
}

function sweepOrphanedFrpcDirs(baseTempDir: string, logStore?: LogStore): void {
  if (!existsSync(baseTempDir)) return;
  let entries: string[];
  try {
    entries = readdirSync(baseTempDir);
  } catch {
    return;
  }
  for (const name of entries) {
    const runDir = path.join(baseTempDir, name);
    const pidFile = path.join(runDir, "frpc.pid");
    if (!existsSync(pidFile)) continue;
    let pid = 0;
    try {
      pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    } catch {
      pid = 0;
    }
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      continue;
    }
    const cleanupDir = () => {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };
    const isWindows = process.platform === "win32";
    const checkCmd = isWindows ? "tasklist" : "ps";
    const checkArgs = isWindows
      ? ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]
      : ["-p", String(pid), "-o", "command="];
    try {
      const proc = execFile(checkCmd, checkArgs, { timeout: 1500, windowsHide: true }, (err, stdout) => {
        if (!err && /frpc/i.test(stdout)) {
          try {
            process.kill(pid, "SIGTERM");
            logStore?.warn("frpc", `terminated orphaned frpc process from previous run`, { pid });
          } catch {
            // already gone
          }
        }
        cleanupDir();
      });
      proc.unref?.();
    } catch {
      cleanupDir();
    }
  }
}

export class DefaultFrpcRunner implements FrpcRunner {
  private readonly baseTempDir: string;
  private readonly frpcBinary: string;
  private readonly extraArgs: string[];
  private readonly logStore?: LogStore;
  private readonly killGraceMs: number;

  constructor(options: DefaultFrpcRunnerOptions = {}) {
    this.baseTempDir = options.dataDir
      ? path.join(path.resolve(options.dataDir), "previews")
      : path.join(os.tmpdir(), "aa-connector-v3-previews");
    const envFrpc = process.env.AA_FRPC_BIN?.trim();
    this.frpcBinary = options.frpcBinary ?? (envFrpc || "frpc");
    this.extraArgs = options.extraArgs ?? [];
    this.logStore = options.logStore;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    if (options.dataDir) {
      sweepOrphanedFrpcDirs(this.baseTempDir, this.logStore);
    }
  }

  async start(params: FrpcStartParams): Promise<FrpcProcessHandle> {
    const safeId = SAFE_ID_RE.test(params.previewId)
      ? params.previewId
      : params.previewId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64) || "preview";
    const runDir = path.join(
      this.baseTempDir,
      `${safeId}-${randomBytes(6).toString("hex")}`,
    );
    ensureSecureDirSync(runDir);

    const certPaths: FrpcCertPaths = {};
    const configPath = path.join(runDir, "frpc.toml");
    const cleanupFiles = () => {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    };

    try {
      if (params.tlsConfig?.ca_cert_pem) {
        certPaths.caPath = path.join(runDir, "ca.pem");
        writeAtomicFileSync(certPaths.caPath, params.tlsConfig.ca_cert_pem, 0o600);
      }
      if (params.tlsConfig?.client_cert_pem) {
        certPaths.certPath = path.join(runDir, "client.pem");
        writeAtomicFileSync(certPaths.certPath, params.tlsConfig.client_cert_pem, 0o600);
      }
      if (params.tlsConfig?.client_key_pem) {
        certPaths.keyPath = path.join(runDir, "client-key.pem");
        writeAtomicFileSync(certPaths.keyPath, params.tlsConfig.client_key_pem, 0o600);
      }

      const toml = buildFrpcToml(params, certPaths);
      writeAtomicFileSync(configPath, toml, 0o600);
    } catch (err) {
      cleanupFiles();
      throw new PreviewError(
        "frpc_failed",
        `failed to write frpc config: ${(err as Error).message}`,
        { cause: err },
      );
    }

    const formatSpawnError = (err: unknown): string => {
      const e = err as NodeJS.ErrnoException;
      if (e?.code === "ENOENT") {
        return `frpc binary not found (${this.frpcBinary}). Install frpc on PATH or set AA_FRPC_BIN to its path.`;
      }
      if (e?.code === "EACCES") {
        return `frpc binary is not executable (${this.frpcBinary}): ${e.message}`;
      }
      return `failed to start frpc (${this.frpcBinary}): ${e?.message ?? String(err)}`;
    };

    let child: ChildProcess;
    try {
      child = spawn(this.frpcBinary, [...this.extraArgs, "-c", configPath], {
        stdio: ["ignore", "pipe", "pipe"],
        env: inheritedEnv(),
        windowsHide: true,
      });
    } catch (err) {
      cleanupFiles();
      const message = formatSpawnError(err);
      this.logStore?.warn("frpc", message, { preview_id: params.previewId });
      throw new PreviewError("frpc_failed", message, {
        cause: err,
      });
    }

    let exited = false;
    let stopping = false;
    let fatalReason: string | null = null;
    let readySettled = false;
    let readyOk = false;
    const readyWaiters = new Set<(ok: boolean) => void>();
    const settleReady = (ok: boolean) => {
      if (readySettled) return;
      readySettled = true;
      readyOk = ok;
      for (const fn of readyWaiters) fn(ok);
      readyWaiters.clear();
    };
    const onFatalRejection = (line: string) => {
      if (exited || stopping) return;
      fatalReason = line;
      settleReady(false);
      try {
        child.kill("SIGTERM");
      } catch {
        // already dead
      }
      const forceTimer = setTimeout(() => {
        if (!exited) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
      }, this.killGraceMs);
      forceTimer.unref();
    };

    const onReady = () => settleReady(true);
    pipeLinesToLogStore(child.stderr, this.logStore, "warn", params.previewId, onFatalRejection, onReady);
    pipeLinesToLogStore(child.stdout, this.logStore, "info", params.previewId, onFatalRejection, onReady);

    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off("error", onError);
          resolve();
        };
        const onError = (err: Error) => {
          child.off("spawn", onSpawn);
          reject(err);
        };
        child.once("spawn", onSpawn);
        child.once("error", onError);
      });
    } catch (err) {
      cleanupFiles();
      const message = formatSpawnError(err);
      this.logStore?.warn("frpc", message, { preview_id: params.previewId });
      throw new PreviewError("frpc_failed", message, {
        cause: err,
      });
    }

    if (child.pid !== undefined) {
      try {
        writeAtomicFileSync(path.join(runDir, "frpc.pid"), `${child.pid}\n`, 0o600);
      } catch {
        // best-effort pid tracking for crash recovery
      }
    }

    let resolveExit: (() => void) | undefined;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    child.once("exit", (code, signal) => {
      exited = true;
      settleReady(false);
      cleanupFiles();
      resolveExit?.();
      if (!stopping) {
        params.onExit(code, signal, fatalReason ? new Error(fatalReason) : undefined);
      }
    });

    child.on("error", (err) => {
      if (!exited) {
        exited = true;
        settleReady(false);
        cleanupFiles();
        resolveExit?.();
        if (!stopping) {
          params.onExit(null, null, err);
        }
      }
    });

    const killGraceMs = this.killGraceMs;
    return {
      get pid() {
        return child.pid ?? null;
      },
      configPath,
      waitReady(timeoutMs = DEFAULT_READY_TIMEOUT_MS): Promise<boolean> {
        if (exited) return Promise.resolve(false);
        if (readySettled) return Promise.resolve(readyOk);
        if (timeoutMs <= 0) return Promise.resolve(!exited);
        return new Promise<boolean>((resolve) => {
          const done = (ok: boolean) => {
            clearTimeout(timer);
            readyWaiters.delete(done);
            resolve(ok);
          };
          const timer = setTimeout(() => {
            readyWaiters.delete(done);
            resolve(!exited && !fatalReason);
          }, timeoutMs);
          timer.unref();
          readyWaiters.add(done);
        });
      },
      async stop(): Promise<void> {
        stopping = true;
        if (!exited) {
          try {
            child.kill("SIGTERM");
          } catch {
            // already dead
          }
          const killTimer = setTimeout(() => {
            if (!exited) {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
          }, killGraceMs);
          killTimer.unref();
          try {
            await exitPromise;
          } finally {
            clearTimeout(killTimer);
          }
        }
        cleanupFiles();
      },
    };
  }
}

interface ActivePreview {
  info: PreviewInfo;
  handle: FrpcProcessHandle;
  expiryTimer?: NodeJS.Timeout;
  closing: boolean;
}

export interface OpenPreviewOptions {
  local_port: number;
  local_host?: string;
  visibility?: PreviewVisibility;
  ttl_minutes?: number;
  title?: string;
}

export interface UpdatePreviewOptions {
  visibility?: PreviewVisibility;
  title?: string;
}

export class PreviewManager {
  private readonly controlApi?: PreviewControlApi;
  private readonly frpcRunner: FrpcRunner;
  private readonly logStore?: LogStore;
  private readonly maxPreviews: number;
  private readonly readyTimeoutMs: number;
  private readonly getProxyUrl?: (frpHost: string, frpPort: number) => Promise<string | null> | string | null;
  private readonly previews = new Map<string, ActivePreview>();
  private readonly listeners = new Set<(event: PreviewEvent) => void>();
  private disposed = false;

  constructor(options: PreviewManagerOptions = {}) {
    this.controlApi = options.controlApi;
    this.logStore = options.logStore;
    this.maxPreviews = options.maxPreviews ?? DEFAULT_MAX_PREVIEWS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.getProxyUrl = options.getProxyUrl;
    this.frpcRunner =
      options.frpcRunner ??
      new DefaultFrpcRunner({
        dataDir: options.dataDir,
        frpcBinary: options.frpcBinary,
        logStore: options.logStore,
        killGraceMs: options.killGraceMs,
      });
  }

  list(): PreviewInfo[] {
    return [...this.previews.values()].map((p) => ({ ...p.info }));
  }

  get(previewId: string): PreviewInfo | null {
    const entry = this.previews.get(previewId);
    return entry ? { ...entry.info } : null;
  }

  async open(options: OpenPreviewOptions): Promise<PreviewInfo> {
    if (this.disposed) {
      throw new PreviewError("preview_manager_closed", "preview manager is disposed");
    }
    if (!this.controlApi) {
      throw new PreviewError(
        "previews_unavailable",
        "preview control API is not configured (connect to a Server with preview gateway enabled)",
      );
    }
    if (this.previews.size >= this.maxPreviews) {
      throw new PreviewError(
        "preview_limit_reached",
        `maximum of ${this.maxPreviews} active previews reached`,
      );
    }

    const localPort = options.local_port;
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      throw new PreviewError("invalid_argument", "local_port must be an integer between 1 and 65535");
    }
    const localHost = (options.local_host ?? DEFAULT_LOCAL_HOST).trim();
    if (!LOCAL_HOST_RE.test(localHost)) {
      throw new PreviewError("invalid_argument", `invalid local_host: ${localHost}`);
    }
    const visibility: PreviewVisibility = options.visibility ?? "private";
    if (visibility !== "private" && visibility !== "public") {
      throw new PreviewError("invalid_argument", 'visibility must be "private" or "public"');
    }
    if (
      options.ttl_minutes !== undefined &&
      (!Number.isInteger(options.ttl_minutes) ||
        options.ttl_minutes < 1 ||
        options.ttl_minutes > 1440)
    ) {
      throw new PreviewError(
        "invalid_argument",
        "ttl_minutes must be an integer between 1 and 1440",
      );
    }

    let grant: PreviewSlotGrant;
    try {
      grant = await this.controlApi.createSlot({
        local_port: localPort,
        local_host: localHost,
        visibility,
        ...(options.ttl_minutes !== undefined ? { ttl_minutes: options.ttl_minutes } : {}),
        ...(options.title !== undefined ? { title: options.title } : {}),
      });
    } catch (err) {
      if (err instanceof PreviewError) throw err;
      throw new PreviewError(
        "control_api_failed",
        `failed to allocate preview slot: ${(err as Error).message}`,
        { cause: err },
      );
    }

    if (this.disposed) {
      await this.controlApi.closeSlot(grant.preview_id).catch(() => undefined);
      throw new PreviewError("preview_manager_closed", "preview manager is disposed");
    }

    let handle: FrpcProcessHandle;
    try {
      let proxyUrl: string | null = null;
      if (this.getProxyUrl) {
        const parsedFrp = parseHostPort(grant.frp_server_addr);
        proxyUrl = (await Promise.resolve(this.getProxyUrl(parsedFrp.host, parsedFrp.port)).catch(() => null)) ?? null;
      }
      handle = await this.frpcRunner.start({
        previewId: grant.preview_id,
        localHost,
        localPort,
        subdomain: grant.subdomain,
        frpServerAddr: grant.frp_server_addr,
        previewTicket: grant.preview_ticket,
        tlsConfig: grant.frp_tls_config,
        ...(proxyUrl ? { proxyUrl } : {}),
        onExit: (code, signal, error) => {
          this.handleUnexpectedFrpcExit(grant.preview_id, code, signal, error);
        },
      });
    } catch (err) {
      await this.controlApi.closeSlot(grant.preview_id).catch(() => undefined);
      if (err instanceof PreviewError) throw err;
      throw new PreviewError(
        "frpc_failed",
        `failed to launch frpc for preview ${grant.preview_id}: ${(err as Error).message}`,
        { cause: err },
      );
    }

    if (this.disposed || this.previews.size >= this.maxPreviews) {
      const closed = this.disposed;
      await handle.stop().catch(() => undefined);
      await this.controlApi.closeSlot(grant.preview_id).catch(() => undefined);
      throw closed
        ? new PreviewError("preview_manager_closed", "preview manager is disposed")
        : new PreviewError(
            "preview_limit_reached",
            `maximum of ${this.maxPreviews} active previews reached`,
          );
    }

    const info: PreviewInfo = {
      preview_id: grant.preview_id,
      url: grant.url,
      subdomain: grant.subdomain,
      local_host: localHost,
      local_port: localPort,
      visibility: grant.visibility,
      status: handle.waitReady ? "starting" : "active",
      title: grant.title ?? options.title ?? null,
      created_at: new Date().toISOString(),
      expires_at: grant.expires_at,
    };

    const entry: ActivePreview = {
      info,
      handle,
      closing: false,
    };

    this.previews.set(grant.preview_id, entry);

    // Wait briefly for frpc to confirm proxy registration (`start proxy success`) before reporting active so
    // immediate clicks on the preview URL do not race tunnel cold-start.
    if (handle.waitReady) {
      const ready = await handle.waitReady(this.readyTimeoutMs);
      if (this.disposed || entry.closing || this.previews.get(grant.preview_id) !== entry) {
        await handle.stop().catch(() => undefined);
        await this.controlApi.closeSlot(grant.preview_id).catch(() => undefined);
        throw new PreviewError(
          "frpc_failed",
          `frpc exited before preview ${grant.preview_id} became ready`,
        );
      }
      if (!ready) {
        this.previews.delete(grant.preview_id);
        await handle.stop().catch(() => undefined);
        await this.controlApi.closeSlot(grant.preview_id).catch(() => undefined);
        throw new PreviewError(
          "frpc_failed",
          `frpc failed to register preview ${grant.preview_id} with frps`,
        );
      }
      entry.info.status = "active";
    }

    this.armExpiryTimer(entry);
    this.logStore?.info("previews", `opened preview ${grant.preview_id} -> ${localHost}:${localPort}`, {
      preview_id: grant.preview_id,
      visibility: info.visibility,
    });
    this.emit({ type: "opened", preview: { ...info }, preview_id: info.preview_id });
    return { ...info };
  }

  private armExpiryTimer(entry: ActivePreview): void {
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = undefined;
    }
    const expiresAtMs = Date.parse(entry.info.expires_at);
    if (!Number.isFinite(expiresAtMs)) return;
    if (expiresAtMs - Date.now() > 7 * 24 * 3600 * 1000) return;

    const scheduleCheck = () => {
      if (this.disposed || entry.closing || this.previews.get(entry.info.preview_id) !== entry) {
        return;
      }
      const remainingMs = expiresAtMs - Date.now();
      if (remainingMs <= 0) {
        entry.expiryTimer = undefined;
        void this.close(entry.info.preview_id).catch(() => undefined);
        return;
      }
      // Cap each monotonic slice at 60s so laptop sleep/wake notices wall-clock expiry promptly.
      entry.expiryTimer = setTimeout(scheduleCheck, Math.min(remainingMs, 60_000));
      entry.expiryTimer.unref();
    };
    scheduleCheck();
  }

  async update(previewId: string, options: UpdatePreviewOptions): Promise<PreviewInfo> {
    if (!this.controlApi) {
      throw new PreviewError("previews_unavailable", "preview control API is not configured");
    }
    const entry = this.previews.get(previewId);
    if (!entry || entry.closing) {
      throw new PreviewError("preview_not_found", `preview not found: ${previewId}`);
    }
    if (
      options.visibility !== undefined &&
      options.visibility !== "private" &&
      options.visibility !== "public"
    ) {
      throw new PreviewError("invalid_argument", 'visibility must be "private" or "public"');
    }

    let updated: UpdatedPreviewSlot;
    try {
      updated = await this.controlApi.updateSlot({
        preview_id: previewId,
        ...(options.visibility !== undefined ? { visibility: options.visibility } : {}),
        ...(options.title !== undefined ? { title: options.title } : {}),
      });
    } catch (err) {
      if (err instanceof PreviewError) throw err;
      throw new PreviewError(
        "control_api_failed",
        `failed to update preview ${previewId}: ${(err as Error).message}`,
        { cause: err },
      );
    }

    if (this.disposed || entry.closing || this.previews.get(previewId) !== entry) {
      throw new PreviewError("preview_not_found", `preview not found: ${previewId}`);
    }

    entry.info = {
      ...entry.info,
      visibility: updated.visibility ?? options.visibility ?? entry.info.visibility,
      title:
        updated.title !== undefined
          ? updated.title
          : options.title !== undefined
            ? options.title
            : entry.info.title,
      expires_at: updated.expires_at ?? entry.info.expires_at,
      url: updated.url ?? entry.info.url,
    };
    if (updated.expires_at !== undefined) {
      this.armExpiryTimer(entry);
    }

    const snapshot = { ...entry.info };
    this.emit({ type: "updated", preview: snapshot, preview_id: previewId });
    return snapshot;
  }

  async close(previewId: string): Promise<void> {
    const entry = this.previews.get(previewId);
    if (!entry || entry.closing) {
      throw new PreviewError("preview_not_found", `preview not found: ${previewId}`);
    }
    entry.closing = true;
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = undefined;
    }
    this.previews.delete(previewId);

    try {
      await entry.handle.stop();
    } catch {
      // best-effort process cleanup
    }
    if (this.controlApi) {
      await this.controlApi.closeSlot(previewId).catch(() => undefined);
    }

    const closedInfo: PreviewInfo = { ...entry.info, status: "closed" };
    this.logStore?.info("previews", `closed preview ${previewId}`, { preview_id: previewId });
    this.emit({ type: "closed", preview_id: previewId, preview: closedInfo });
  }

  subscribe(listener: (event: PreviewEvent) => void): () => void {
    // Emit initial snapshot atomically before adding live listener.
    listener({ type: "snapshot", previews: this.list() });
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    const ids = [...this.previews.keys()];
    await Promise.all(ids.map((id) => this.close(id).catch(() => undefined)));
    this.listeners.clear();
  }

  private handleUnexpectedFrpcExit(
    previewId: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: Error,
  ): void {
    const entry = this.previews.get(previewId);
    if (!entry || entry.closing) return;
    entry.closing = true;
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = undefined;
    }
    this.previews.delete(previewId);
    const reason = error
      ? `frpc error: ${error.message}`
      : `frpc exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`;
    entry.info = {
      ...entry.info,
      status: "error",
      error: reason,
    };
    this.logStore?.error("frpc", reason, { preview_id: previewId });
    this.emit({
      type: "error",
      preview_id: previewId,
      preview: { ...entry.info },
      error: reason,
    });
    if (this.controlApi) {
      void this.controlApi.closeSlot(previewId).catch(() => undefined);
    }
  }

  private emit(event: PreviewEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }
}
