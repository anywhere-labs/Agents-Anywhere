import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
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
  onExit: (code: number | null, signal: NodeJS.Signals | null, error?: Error) => void;
}

export interface FrpcProcessHandle {
  readonly pid?: number | null;
  readonly configPath?: string;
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
}

const DEFAULT_LOCAL_HOST = "127.0.0.1";
const DEFAULT_MAX_PREVIEWS = 16;
const DEFAULT_KILL_GRACE_MS = 2000;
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
  const proxyName = `preview-${params.previewId.replace(/[^A-Za-z0-9._-]/g, "_")}`;

  const lines: string[] = [
    `serverAddr = ${tomlString(host)}`,
    `serverPort = ${port}`,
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
    "",
  );

  return lines.join("\n");
}

function pipeLinesToLogStore(
  stream: NodeJS.ReadableStream | null,
  logStore: LogStore | undefined,
  level: "info" | "warn",
  previewId: string,
): void {
  if (!stream || !logStore) return;
  let remainder = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    remainder += chunk;
    const lines = remainder.split(/\r?\n/);
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        logStore.log(level, "frpc", trimmed, { preview_id: previewId });
      }
    }
  });
  stream.on("end", () => {
    const trimmed = remainder.trim();
    if (trimmed.length > 0) {
      logStore.log(level, "frpc", trimmed, { preview_id: previewId });
    }
    remainder = "";
  });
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
    this.frpcBinary = options.frpcBinary ?? process.env.AA_FRPC_BIN ?? "frpc";
    this.extraArgs = options.extraArgs ?? [];
    this.logStore = options.logStore;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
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

    let child: ChildProcess;
    try {
      child = spawn(this.frpcBinary, [...this.extraArgs, "-c", configPath], {
        stdio: ["ignore", "pipe", "pipe"],
        env: inheritedEnv(),
        windowsHide: true,
      });
    } catch (err) {
      cleanupFiles();
      throw new PreviewError("frpc_failed", `failed to spawn frpc: ${(err as Error).message}`, {
        cause: err,
      });
    }

    pipeLinesToLogStore(child.stderr, this.logStore, "warn", params.previewId);
    pipeLinesToLogStore(child.stdout, this.logStore, "info", params.previewId);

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
      throw new PreviewError("frpc_failed", `failed to start frpc: ${(err as Error).message}`, {
        cause: err,
      });
    }

    let exited = false;
    let stopping = false;
    let resolveExit: (() => void) | undefined;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    child.once("exit", (code, signal) => {
      exited = true;
      cleanupFiles();
      resolveExit?.();
      if (!stopping) {
        params.onExit(code, signal);
      }
    });

    child.on("error", (err) => {
      if (!exited) {
        exited = true;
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
  private readonly previews = new Map<string, ActivePreview>();
  private readonly listeners = new Set<(event: PreviewEvent) => void>();
  private disposed = false;

  constructor(options: PreviewManagerOptions = {}) {
    this.controlApi = options.controlApi;
    this.logStore = options.logStore;
    this.maxPreviews = options.maxPreviews ?? DEFAULT_MAX_PREVIEWS;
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

    let handle: FrpcProcessHandle;
    try {
      handle = await this.frpcRunner.start({
        previewId: grant.preview_id,
        localHost,
        localPort,
        subdomain: grant.subdomain,
        frpServerAddr: grant.frp_server_addr,
        previewTicket: grant.preview_ticket,
        tlsConfig: grant.frp_tls_config,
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

    const info: PreviewInfo = {
      preview_id: grant.preview_id,
      url: grant.url,
      subdomain: grant.subdomain,
      local_host: localHost,
      local_port: localPort,
      visibility: grant.visibility,
      status: "active",
      title: grant.title ?? options.title ?? null,
      created_at: new Date().toISOString(),
      expires_at: grant.expires_at,
    };

    const entry: ActivePreview = {
      info,
      handle,
      closing: false,
    };

    const expiresMs = Date.parse(grant.expires_at) - Date.now();
    if (Number.isFinite(expiresMs) && expiresMs > 0 && expiresMs <= 7 * 24 * 3600 * 1000) {
      entry.expiryTimer = setTimeout(() => {
        void this.close(grant.preview_id).catch(() => undefined);
      }, expiresMs);
      entry.expiryTimer.unref();
    }

    this.previews.set(grant.preview_id, entry);
    this.logStore?.info("previews", `opened preview ${grant.preview_id} -> ${localHost}:${localPort}`, {
      preview_id: grant.preview_id,
      visibility: info.visibility,
    });
    this.emit({ type: "opened", preview: { ...info }, preview_id: info.preview_id });
    return { ...info };
  }

  async update(previewId: string, options: UpdatePreviewOptions): Promise<PreviewInfo> {
    if (!this.controlApi) {
      throw new PreviewError("previews_unavailable", "preview control API is not configured");
    }
    const entry = this.previews.get(previewId);
    if (!entry) {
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

    const snapshot = { ...entry.info };
    this.emit({ type: "updated", preview: snapshot, preview_id: previewId });
    return snapshot;
  }

  async close(previewId: string): Promise<void> {
    const entry = this.previews.get(previewId);
    if (!entry) {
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
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = undefined;
    }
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
