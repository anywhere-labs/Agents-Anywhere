/**
 * Independent pure-Node encrypted WebSocket + HTTPS publish transport for WorkBuddy `edge-sync`.
 *
 * Authentication is acquired locally via `wbipc` (`wb.request/http.fetch`), requiring no headless browser,
 * no Playwright, and no QR sign-in when WorkBuddy Desktop is running and signed in on this machine.
 *
 * Transport details:
 * - Envelope encryption: AES-256-GCM with AAD `${msgId}|${partIndex}|${partTotal}|${keyVersion}`
 * - Envelope authentication: HMAC-SHA256 verified before decryption via `crypto.timingSafeEqual`
 * - Fragment reassembly: up to 1024 fragments / 32 MiB per message / 64 MiB total buffered
 * - Realtime events: subscribes to `convmsg:<uid>` and `user:<uid>:conversations` for `wb.event.v1` pushes
 * - Strict host allowlist: only `wss://www.workbuddy.cn` and `https://www.workbuddy.cn`
 */

import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AapError } from "@anywhere-labs/aap";

import {
  connectWbipcWithAutoStart,
  type WorkBuddyAppLauncher,
} from "./launcher.js";
import {
  WbipcError,
  readWorkBuddyLocalDeviceId,
  resolveWorkBuddyConfigDir,
  type WbipcClientLike,
} from "./wbipc-client.js";

const ALLOWED_HOST = "www.workbuddy.cn";
const MAX_PAYLOAD_BYTES = 16_000;
const MAX_FRAGMENT_COUNT = 1_024;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
const MAX_INFLIGHT_MESSAGES = 32;
const MAX_ENVELOPE_CIPHERTEXT_CHARS = 2_000_000;
const MAX_WS_LINE_CHARS = 4_000_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 12_000;
const DEFAULT_RPC_TIMEOUT_MS = 12_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_AUTO_START_ONLINE_WAIT_MS = 12_000;
const DEFAULT_AUTO_START_ONLINE_POLL_MS = 1_000;
const CREDENTIAL_REFRESH_SKEW_MS = 60_000;

const MAC_KEY_ORDER = [
  "v",
  "msgId",
  "partIndex",
  "partTotal",
  "eventId",
  "seq",
  "ts",
  "iv",
  "ciphertext",
  "tag",
  "keyVersion",
  "senderDeviceId",
  "eventType",
] as const;

export interface WorkBuddyChannelCredentials {
  cfWsUrl: string;
  apisixPublishUrl: string;
  connectToken: string;
  publishToken: string;
  keyVersion: number | string;
  expiresIn?: number;
  encryptionKeys: Record<string, string>;
  signingKeys: Record<string, string>;
}

export interface WorkBuddyEnvelope {
  v: number;
  msgId: string;
  partIndex: number;
  partTotal: number;
  eventId: string;
  seq?: number;
  ts: number;
  iv: string;
  ciphertext: string;
  tag: string;
  keyVersion: number | string;
  senderDeviceId: string;
  eventType?: string;
  sig: string;
}

export interface WorkBuddyRemoteEvent {
  type: "wb.event.v1";
  event: string;
  eventId?: string;
  deviceId?: string;
  conversationId?: string;
  occurredAt?: number;
  payload: Record<string, unknown>;
}

export interface WorkBuddyTargetInfo {
  uid: string;
  accountLabel: string;
  targetDeviceId: string;
  targetDeviceName: string;
  appVersion: string | null;
  isLocalMachine: boolean;
  configDir: string;
}

export interface WorkBuddyTransport {
  readonly target: WorkBuddyTargetInfo;
  readonly generation: number;
  readonly connected: boolean;
  ensureConnected(signal?: AbortSignal): Promise<void>;
  invoke<T = unknown>(
    method: string,
    args?: readonly unknown[],
    options?: { timeoutMs?: number; readonly?: boolean; signal?: AbortSignal },
  ): Promise<T>;
  onEvent(listener: (event: WorkBuddyRemoteEvent) => void): () => void;
  onDisconnect(listener: (reason: string) => void): () => void;
  close(): Promise<void>;
}

export interface WorkBuddyChannelOptions {
  env?: NodeJS.ProcessEnv;
  configDir?: string;
  targetDeviceId?: string;
  deviceName?: string;
  /** Optional explicit app bundle or executable path configured by the user (`spec.command`). */
  command?: string;
  /** Auto-launch installed WorkBuddy Desktop when wbipc is not running (default: true). */
  autoStart?: boolean;
  launchTimeoutMs?: number;
  launchPollIntervalMs?: number;
  onlineReadyTimeoutMs?: number;
  onlinePollIntervalMs?: number;
  appPaths?: readonly string[];
  launchApp?: WorkBuddyAppLauncher;
  connectWbipc?: (signal?: AbortSignal) => Promise<WbipcClientLike>;
  createWebSocket?: (url: string) => WebSocket;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onStderr?: (line: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function resolveScopeKey(table: Record<string, string>, channel: string): string {
  if (table[channel]) return table[channel]!;
  const colon = channel.indexOf(":");
  const hash = channel.indexOf("#");
  if (hash > colon && colon > 0) {
    const scoped = channel.slice(0, colon + 1) + channel.slice(hash);
    if (table[scoped]) return table[scoped]!;
  }
  const wildcard = `${channel.slice(0, channel.lastIndexOf(":") + 1)}*`;
  if (table[wildcard]) return table[wildcard]!;
  throw new Error(`CHANNEL_SCOPE_NOT_GRANTED:${channel}`);
}

function canonicalSignedBytes(envelope: Record<string, unknown>): Buffer {
  const ordered: Record<string, unknown> = {};
  for (const key of MAC_KEY_ORDER) {
    if (envelope[key] !== undefined) {
      ordered[key] = envelope[key];
    }
  }
  return Buffer.from(JSON.stringify(ordered), "utf8");
}

function envelopeAad(envelope: Pick<WorkBuddyEnvelope, "msgId" | "partIndex" | "partTotal" | "keyVersion">): Buffer {
  return Buffer.from(`${envelope.msgId}|${envelope.partIndex}|${envelope.partTotal}|${envelope.keyVersion}`, "utf8");
}

export function sealWorkBuddyEnvelope(
  payload: unknown,
  credentials: Pick<WorkBuddyChannelCredentials, "keyVersion" | "encryptionKeys" | "signingKeys">,
  channel: string,
  senderDeviceId: string,
): WorkBuddyEnvelope {
  const plain = Buffer.from(JSON.stringify(payload), "utf8");
  if (plain.length > MAX_PAYLOAD_BYTES) {
    throw new AapError("payload_too_large", "WorkBuddy remote command payload exceeds 16 KiB limit.");
  }
  const iv = crypto.randomBytes(12);
  const partial: Omit<WorkBuddyEnvelope, "ciphertext" | "tag" | "sig"> & {
    ciphertext?: string;
    tag?: string;
    sig?: string;
  } = {
    v: 1,
    msgId: crypto.randomUUID(),
    partIndex: 0,
    partTotal: 1,
    eventId: crypto.randomUUID(),
    ts: Date.now(),
    iv: iv.toString("base64"),
    keyVersion: credentials.keyVersion,
    senderDeviceId,
  };
  const encKey = Buffer.from(resolveScopeKey(credentials.encryptionKeys, channel), "base64");
  const cipher = crypto.createCipheriv("aes-256-gcm", encKey, iv);
  cipher.setAAD(envelopeAad(partial));
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const authTag = cipher.getAuthTag();
  partial.ciphertext = encrypted.toString("base64");
  partial.tag = authTag.toString("base64");

  const signKey = Buffer.from(resolveScopeKey(credentials.signingKeys, channel), "base64");
  partial.sig = crypto.createHmac("sha256", signKey).update(canonicalSignedBytes(partial)).digest("base64");
  return partial as WorkBuddyEnvelope;
}

export function openWorkBuddyEnvelope(
  envelope: Record<string, unknown>,
  credentials: Pick<WorkBuddyChannelCredentials, "keyVersion" | "encryptionKeys" | "signingKeys">,
  channel: string,
): Buffer {
  const partTotal = envelope.partTotal;
  const partIndex = envelope.partIndex;
  if (
    envelope.v !== 1 ||
    envelope.keyVersion !== credentials.keyVersion ||
    typeof partTotal !== "number" ||
    !Number.isInteger(partTotal) ||
    partTotal < 1 ||
    partTotal > MAX_FRAGMENT_COUNT ||
    typeof partIndex !== "number" ||
    !Number.isInteger(partIndex) ||
    partIndex < 0 ||
    partIndex >= partTotal ||
    typeof envelope.msgId !== "string" ||
    typeof envelope.iv !== "string" ||
    typeof envelope.tag !== "string" ||
    typeof envelope.sig !== "string"
  ) {
    throw new Error("INVALID_ENVELOPE");
  }
  if (typeof envelope.ciphertext !== "string" || envelope.ciphertext.length > MAX_ENVELOPE_CIPHERTEXT_CHARS) {
    throw new Error("ENVELOPE_TOO_LARGE");
  }

  const signKey = Buffer.from(resolveScopeKey(credentials.signingKeys, channel), "base64");
  const expectedSig = crypto.createHmac("sha256", signKey).update(canonicalSignedBytes(envelope)).digest();
  const actualSig = Buffer.from(envelope.sig, "base64");
  if (expectedSig.length !== actualSig.length || !crypto.timingSafeEqual(expectedSig, actualSig)) {
    throw new Error("INVALID_SIGNATURE");
  }

  const encKey = Buffer.from(resolveScopeKey(credentials.encryptionKeys, channel), "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", encKey, Buffer.from(envelope.iv, "base64"));
  decipher.setAAD(
    envelopeAad({
      msgId: envelope.msgId,
      partIndex,
      partTotal,
      keyVersion: envelope.keyVersion as number | string,
    }),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]);
}

function assertAllowedUrl(raw: string, expectedProtocol: "wss:" | "https:"): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AapError("internal", `Invalid WorkBuddy channel URL: ${raw}`);
  }
  if (parsed.protocol !== expectedProtocol || parsed.hostname !== ALLOWED_HOST) {
    throw new AapError("internal", `Untrusted WorkBuddy channel host: ${parsed.hostname}`);
  }
  return parsed;
}

interface FragmentBucket {
  parts: Map<number, Buffer>;
  total: number;
  bytes: number;
}

interface ActiveSocketState {
  ws: WebSocket;
  creds: WorkBuddyChannelCredentials;
  clientDeviceId: string;
  expiresAt: number;
  rpcId: number;
  pendingRpc: Map<number, { resolve: (frame: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>;
  replyListeners: Map<string, { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }>;
  fragments: Map<string, FragmentBucket>;
  closed: boolean;
}

function isTransientTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /^(?:CHANNEL_CLOSED|WEBSOCKET_FAILED|CONNECT_TIMEOUT|PUBLISH_NETWORK_FAILED|PUBLISH_TIMEOUT|PUBLISH_HTTP_50[234]|RPC_TIMEOUT)/u.test(
    msg,
  );
}

function mapConnectionError(err: unknown): AapError {
  if (err instanceof AapError) return err;
  if (err instanceof WbipcError) {
    if (err.code === "E_NOT_WORKBUDDY") {
      return new AapError(
        "internal",
        "WorkBuddy Desktop is not running on this computer. Start WorkBuddy Desktop and enable 'Allow mobile access to this device'.",
        { details: { reason: "workbuddy_not_running" } },
      );
    }
    if (err.code === "E_CONSENT_REQUIRED") {
      return new AapError(
        "unauthenticated",
        "WorkBuddy Desktop requires sign-in or authorization. Open WorkBuddy Desktop and confirm you are signed in.",
        { details: { reason: "agent_auth_required" } },
      );
    }
    if (err.code === "E_ENDPOINT_UNTRUSTED") {
      return new AapError("internal", "WorkBuddy local IPC endpoint failed authenticity verification.");
    }
  }
  return new AapError("internal", err instanceof Error ? err.message : String(err));
}

export class WorkBuddyChannel implements WorkBuddyTransport {
  private readonly env: NodeJS.ProcessEnv;
  private readonly configDir: string;
  private readonly explicitTargetDeviceId: string | undefined;
  private readonly deviceName: string;
  private readonly connectWbipcFn: (signal?: AbortSignal) => Promise<{ client: WbipcClientLike; autoLaunched: boolean }>;
  private readonly onlineReadyTimeoutMs: number;
  private readonly onlinePollIntervalMs: number;
  private readonly createWebSocketFn: (url: string) => WebSocket;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly onStderr: ((line: string) => void) | undefined;

  private readonly eventListeners = new Set<(event: WorkBuddyRemoteEvent) => void>();
  private readonly disconnectListeners = new Set<(reason: string) => void>();

  private active: ActiveSocketState | undefined;
  private connecting: Promise<void> | undefined;
  private closed = false;
  private _generation = 0;
  private _target: WorkBuddyTargetInfo;

  private constructor(options: WorkBuddyChannelOptions, initialTarget: WorkBuddyTargetInfo) {
    this.env = options.env ?? process.env;
    this.configDir = initialTarget.configDir;
    this.explicitTargetDeviceId =
      options.targetDeviceId?.trim() || this.env.WORKBUDDY_TARGET_DEVICE_ID?.trim() || undefined;
    this.deviceName = options.deviceName?.trim() || `Agents Anywhere (${os.hostname()})`;
    this.onlineReadyTimeoutMs = options.onlineReadyTimeoutMs ?? DEFAULT_AUTO_START_ONLINE_WAIT_MS;
    this.onlinePollIntervalMs = options.onlinePollIntervalMs ?? DEFAULT_AUTO_START_ONLINE_POLL_MS;
    this.connectWbipcFn =
      options.connectWbipc && options.autoStart !== true && !options.launchApp
        ? async (signal) => ({ client: await options.connectWbipc!(signal), autoLaunched: false })
        : (signal) =>
            connectWbipcWithAutoStart({
              configDir: this.configDir,
              env: this.env,
              ...(options.command ? { command: options.command } : {}),
              ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
              ...(options.launchTimeoutMs !== undefined ? { launchTimeoutMs: options.launchTimeoutMs } : {}),
              ...(options.launchPollIntervalMs !== undefined ? { pollIntervalMs: options.launchPollIntervalMs } : {}),
              ...(options.appPaths ? { appPaths: options.appPaths } : {}),
              ...(options.connectWbipc ? { connectWbipc: options.connectWbipc } : {}),
              ...(options.launchApp ? { launchApp: options.launchApp } : {}),
              ...(options.now ? { now: options.now } : {}),
              ...(options.onStderr ? { onStderr: options.onStderr } : {}),
              ...(signal ? { signal } : {}),
            });
    this.createWebSocketFn = options.createWebSocket ?? ((url) => new WebSocket(url));
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.onStderr = options.onStderr;
    this._target = initialTarget;
  }

  static async connect(options: WorkBuddyChannelOptions = {}, signal?: AbortSignal): Promise<WorkBuddyChannel> {
    const env = options.env ?? process.env;
    const configDir = options.configDir ?? resolveWorkBuddyConfigDir(env);
    const placeholder: WorkBuddyTargetInfo = {
      uid: "",
      accountLabel: "WorkBuddy",
      targetDeviceId: "",
      targetDeviceName: "WorkBuddy",
      appVersion: null,
      isLocalMachine: true,
      configDir,
    };
    const channel = new WorkBuddyChannel(options, placeholder);
    await channel.ensureConnected(signal);
    return channel;
  }

  get target(): WorkBuddyTargetInfo {
    return this._target;
  }

  get generation(): number {
    return this._generation;
  }

  get connected(): boolean {
    return Boolean(this.active && !this.active.closed && this.active.ws.readyState === WebSocket.OPEN);
  }

  onEvent(listener: (event: WorkBuddyRemoteEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  async ensureConnected(signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new AapError("cancelled", "WorkBuddy channel is closed.");
    }
    if (
      this.active &&
      !this.active.closed &&
      this.active.ws.readyState === WebSocket.OPEN &&
      this.now() < this.active.expiresAt
    ) {
      return;
    }
    if (!this.connecting) {
      this.connecting = this.establish(signal)
        .catch((err) => {
          throw mapConnectionError(err);
        })
        .finally(() => {
          this.connecting = undefined;
        });
    }
    await this.connecting;
  }

  async invoke<T = unknown>(
    method: string,
    args: readonly unknown[] = [],
    options: { timeoutMs?: number; readonly?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const attempt = async (): Promise<T> => {
      await this.ensureConnected(options.signal);
      const state = this.active;
      if (!state || state.closed || state.ws.readyState !== WebSocket.OPEN) {
        throw new Error("CHANNEL_CLOSED");
      }
      return this.requestOnState<T>(state, method, args, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, options.signal);
    };

    try {
      return await attempt();
    } catch (err) {
      if (options.readonly && isTransientTransportError(err) && !this.closed && !options.signal?.aborted) {
        this.teardownActive(new Error("CHANNEL_CLOSED"), false);
        return await attempt();
      }
      throw mapConnectionError(err);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.teardownActive(new Error("CHANNEL_CLOSED"), false);
    this.eventListeners.clear();
    this.disconnectListeners.clear();
  }

  private async establish(signal?: AbortSignal): Promise<void> {
    const { client: ipc, autoLaunched } = await this.connectWbipcFn(signal);
    let uid: string;
    let accountLabel: string;
    let targetDeviceId: string;
    let targetDeviceName: string;
    let appVersion: string | null = null;
    let isLocalMachine = true;
    let creds: WorkBuddyChannelCredentials;
    const clientDeviceId = crypto.randomUUID();

    try {
      const onlineDeadlineAt = autoLaunched ? this.now() + this.onlineReadyTimeoutMs : this.now();
      const waitRetryTick = async (): Promise<boolean> => {
        if (!autoLaunched || this.closed || signal?.aborted || this.now() >= onlineDeadlineAt) {
          return false;
        }
        const waitMs = Math.min(this.onlinePollIntervalMs, Math.max(0, onlineDeadlineAt - this.now()));
        if (waitMs <= 0) return false;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, waitMs);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new AapError("cancelled", "WorkBuddy connection cancelled."));
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        });
        return !this.closed && !signal?.aborted;
      };
      const isColdStartTransientWbipcError = (err: unknown): boolean =>
        err instanceof WbipcError &&
        (err.code === "E_UPSTREAM" ||
          err.code === "E_INTERNAL" ||
          err.code === "E_TIMEOUT" ||
          err.code === "E_METHOD_UNKNOWN");
      const httpFetchWithColdStartRetry = async <T = Record<string, unknown>>(
        method: "GET" | "POST",
        urlPath: string,
        body?: Record<string, unknown>,
      ): Promise<T> => {
        while (true) {
          try {
            return await ipc.httpFetch<T>(method, urlPath, body, {
              timeoutMs: 15_000,
              ...(signal ? { signal } : {}),
            });
          } catch (err) {
            if (isColdStartTransientWbipcError(err) && (await waitRetryTick())) {
              continue;
            }
            throw err;
          }
        }
      };

      while (true) {
        const accountRes = await httpFetchWithColdStartRetry<{ accounts?: Array<Record<string, unknown>> }>(
          "GET",
          "/console/accounts",
        );
        const accounts = Array.isArray(accountRes.accounts) ? accountRes.accounts : [];
        const account = accounts.find((a) => a.type === "personal") ?? accounts[0];
        uid = typeof account?.uid === "string" ? account.uid.trim() : "";
        if (uid) {
          accountLabel =
            typeof account?.nickname === "string" && account.nickname.trim() ? account.nickname.trim() : "WorkBuddy";
          break;
        }
        if (await waitRetryTick()) {
          continue;
        }
        throw new AapError("unauthenticated", "WorkBuddy Desktop is not signed in. Sign in to WorkBuddy Desktop and try again.", {
          details: { reason: "agent_auth_required" },
        });
      }

      const localDeviceId = await readWorkBuddyLocalDeviceId(this.configDir);
      const desiredId = this.explicitTargetDeviceId ?? localDeviceId;

      let chosen: Record<string, unknown> | undefined;
      while (true) {
        const devicesRes = await httpFetchWithColdStartRetry<{ devices?: Array<Record<string, unknown>> }>(
          "GET",
          "/console/as/conversation-sync/devices/online",
        );
        const allDevices = Array.isArray(devicesRes.devices) ? devicesRes.devices : [];

        if (desiredId) {
          chosen = allDevices.find((d) => d.deviceId === desiredId);
          // If the user explicitly turned off remote access (`remoteViewFlag === 0`), fail immediately without waiting.
          if (chosen && Number(chosen.remoteViewFlag) !== 1) {
            throw new AapError(
              "internal",
              "WorkBuddy remote access is turned off on this computer. Open WorkBuddy Desktop Settings and enable 'Allow mobile access to this device'.",
              { details: { reason: "workbuddy_remote_disabled" } },
            );
          }
          const isOnlineNow = Boolean(
            chosen && chosen.onlineFlag !== false && chosen.onlineFlag !== 0,
          );
          if (isOnlineNow) {
            break;
          }
          // Right after auto-launching WorkBuddy Desktop, its own edge-sync registration can lag wbipc by a few seconds.
          if (await waitRetryTick()) {
            continue;
          }
          if (chosen && (chosen.onlineFlag === false || chosen.onlineFlag === 0)) {
            throw new AapError(
              "internal",
              "WorkBuddy remote access is turned off on this computer. Open WorkBuddy Desktop Settings and enable 'Allow mobile access to this device'.",
              { details: { reason: "workbuddy_remote_disabled" } },
            );
          }
          if (!chosen && !this.explicitTargetDeviceId) {
            // Local device id not present in online list — surface an actionable error rather than silently hijacking another machine.
            throw new AapError(
              "internal",
              "This computer's WorkBuddy instance is not online for remote sync. Make sure WorkBuddy Desktop is running and 'Allow mobile access to this device' is enabled.",
              { details: { reason: "workbuddy_remote_disabled" } },
            );
          }
          break;
        } else {
          chosen = allDevices.find(
            (d) =>
              d.deviceType === "local" &&
              Number(d.remoteViewFlag) === 1 &&
              d.onlineFlag !== false &&
              d.onlineFlag !== 0 &&
              typeof d.deviceId === "string" &&
              d.deviceId.trim() !== "",
          );
          if (chosen || !(await waitRetryTick())) {
            break;
          }
        }
      }

      if (!chosen || typeof chosen.deviceId !== "string" || !chosen.deviceId) {
        throw new AapError(
          "internal",
          this.explicitTargetDeviceId
            ? `Target WorkBuddy device ${this.explicitTargetDeviceId} is offline or does not allow remote access.`
            : "No online WorkBuddy device found. Open WorkBuddy Desktop and enable 'Allow mobile access to this device'.",
          { details: { reason: "workbuddy_device_unavailable" } },
        );
      }

      targetDeviceId = chosen.deviceId;
      targetDeviceName =
        typeof chosen.displayName === "string" && chosen.displayName.trim() ? chosen.displayName.trim() : "WorkBuddy";
      appVersion = typeof chosen.appVersion === "string" && chosen.appVersion.trim() ? chosen.appVersion.trim() : null;
      isLocalMachine = Boolean(localDeviceId && targetDeviceId === localDeviceId);

      creds = await httpFetchWithColdStartRetry<WorkBuddyChannelCredentials>(
        "POST",
        "/edge-cloud/credentials",
        {
          userId: uid,
          deviceId: clientDeviceId,
          clientType: "web",
          deviceName: this.deviceName,
          useDefaultScopes: true,
          scopes: [`executor:${targetDeviceId}`],
          chSdkVersion: "2.3.1",
        },
      );
    } finally {
      ipc.close();
    }

    if (this.closed || signal?.aborted) {
      throw new AapError("cancelled", "WorkBuddy connection cancelled.");
    }

    const wsUrl = assertAllowedUrl(creds.cfWsUrl, "wss:");
    assertAllowedUrl(creds.apisixPublishUrl, "https:");

    const ws = this.createWebSocketFn(wsUrl.toString());
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + DEFAULT_CONNECT_TIMEOUT_MS;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        ws.removeEventListener("open", onOpen);
        ws.removeEventListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("WEBSOCKET_FAILED"));
      };
      const onAbort = () => {
        cleanup();
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new AapError("cancelled", "WorkBuddy WebSocket connection cancelled."));
      };
      const arm = () => {
        const rem = deadline - Date.now();
        if (rem <= 0) {
          cleanup();
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error("CONNECT_TIMEOUT"));
          return;
        }
        timer = setTimeout(() => {
          if (Date.now() < deadline) {
            arm();
            return;
          }
          cleanup();
          try {
            ws.close();
          } catch {
            // ignore
          }
          reject(new Error("CONNECT_TIMEOUT"));
        }, rem);
      };
      arm();
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
    });

    const ttlSec = typeof creds.expiresIn === "number" && creds.expiresIn > 0 ? creds.expiresIn : 1_800;
    const state: ActiveSocketState = {
      ws,
      creds,
      clientDeviceId,
      expiresAt: this.now() + Math.max(10_000, ttlSec * 1_000 - CREDENTIAL_REFRESH_SKEW_MS),
      rpcId: 0,
      pendingRpc: new Map(),
      replyListeners: new Map(),
      fragments: new Map(),
      closed: false,
    };

    ws.addEventListener("message", (event) => {
      this.handleMessage(state, event.data);
    });
    ws.addEventListener("close", () => {
      if (state.closed) return;
      state.closed = true;
      const err = new Error("CHANNEL_CLOSED");
      this.rejectStatePending(state, err);
      if (this.active === state) {
        this.active = undefined;
        if (!this.closed) {
          for (const cb of [...this.disconnectListeners]) cb("WorkBuddy channel disconnected");
        }
      }
    });

    try {
      await this.wsRpc(state, "connect", {
        token: creds.connectToken,
        data: { deviceId: clientDeviceId, clientType: "web" },
      });

      // Best-effort subscribe to realtime push channels (`convmsg:<uid>` & `user:<uid>:conversations`).
      for (const realtimeChannel of [`convmsg:${uid}`, `user:${uid}:conversations`]) {
        try {
          await this.wsRpc(state, "subscribe", { channel: realtimeChannel });
        } catch (err) {
          this.onStderr?.(`[workbuddy] realtime subscribe skipped (${realtimeChannel.split(":")[0]}): ${String(err)}`);
        }
      }
    } catch (err) {
      state.closed = true;
      this.rejectStatePending(state, err instanceof Error ? err : new Error(String(err)));
      try {
        ws.close();
      } catch {
        // ignore
      }
      throw err;
    }

    const previous = this.active;
    this.active = state;
    this._target = {
      uid,
      accountLabel,
      targetDeviceId,
      targetDeviceName,
      appVersion,
      isLocalMachine,
      configDir: this.configDir,
    };
    this._generation += 1;

    if (previous && previous !== state) {
      previous.closed = true;
      this.rejectStatePending(previous, new Error("CHANNEL_REPLACED"));
      try {
        previous.ws.close();
      } catch {
        // ignore
      }
    }
  }

  private teardownActive(error: Error, notifyDisconnect: boolean): void {
    const state = this.active;
    this.active = undefined;
    if (!state) return;
    state.closed = true;
    this.rejectStatePending(state, error);
    try {
      state.ws.close();
    } catch {
      // ignore
    }
    if (notifyDisconnect) {
      for (const cb of [...this.disconnectListeners]) cb(error.message);
    }
  }

  private rejectStatePending(state: ActiveSocketState, error: Error): void {
    for (const item of state.pendingRpc.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    state.pendingRpc.clear();
    for (const listener of state.replyListeners.values()) {
      listener.reject(error);
    }
    state.replyListeners.clear();
    state.fragments.clear();
  }

  private wsRpc(state: ActiveSocketState, method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (state.closed || state.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("CHANNEL_CLOSED"));
        return;
      }
      const id = ++state.rpcId;
      const timer = setTimeout(() => {
        state.pendingRpc.delete(id);
        reject(new Error("RPC_TIMEOUT"));
      }, DEFAULT_RPC_TIMEOUT_MS);
      state.pendingRpc.set(id, { resolve, reject, timer });
      try {
        state.ws.send(JSON.stringify({ id, [method]: params }));
      } catch (err) {
        clearTimeout(timer);
        state.pendingRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async requestOnState<T>(
    state: ActiveSocketState,
    type: string,
    args: readonly unknown[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const targetDeviceId = this._target.targetDeviceId;
    const uid = this._target.uid;
    const channel = `executor:${targetDeviceId}`;
    const requestId = crypto.randomUUID();
    const replyChannel = `reply:${requestId}#${uid}`;

    let timer: NodeJS.Timeout | undefined;
    let received = false;
    let receivedReply: Record<string, unknown> | undefined;

    const responsePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const deadline = Date.now() + timeoutMs;
      const arm = () => {
        const rem = deadline - Date.now();
        if (rem <= 0) {
          reject(new Error(`REMOTE_TIMEOUT:${type}`));
          return;
        }
        timer = setTimeout(() => {
          if (Date.now() < deadline) {
            arm();
            return;
          }
          reject(new Error(`REMOTE_TIMEOUT:${type}`));
        }, rem);
      };
      arm();

      const onAbort = () => {
        reject(new AapError("cancelled", `WorkBuddy request ${type} cancelled`));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      state.replyListeners.set(replyChannel, {
        resolve: (value) => {
          received = true;
          receivedReply = value;
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      });
    });
    // Prevent unhandled rejection if HTTP publish fails after a reply races in.
    responsePromise.catch(() => undefined);

    try {
      await this.wsRpc(state, "subscribe", { channel: replyChannel });
      const envelope = sealWorkBuddyEnvelope(
        { type, args, requestId, replyChannel },
        state.creds,
        channel,
        state.clientDeviceId,
      );
      const publishUrl = assertAllowedUrl(state.creds.apisixPublishUrl, "https:");

      let publishBody: Record<string, unknown>;
      try {
        const res = await this.fetchImpl(publishUrl, {
          method: "POST",
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000),
          headers: {
            "Content-Type": "application/json",
            "X-Channel": channel,
            "X-Channel-Scope": "executor",
            "X-User-Id": uid,
            Authorization: `Bearer ${state.creds.publishToken}`,
          },
          body: JSON.stringify({ channel, data: envelope }),
        });
        if (!res.ok) {
          throw new Error(`PUBLISH_HTTP_${res.status}`);
        }
        publishBody = asRecord(await res.json());
      } catch (err) {
        // An authenticated reply can arrive over WS before the HTTP publish ack returns; honor the reply and never retry.
        if (received && receivedReply !== undefined) {
          return unwrapCommandReply<T>(type, receivedReply);
        }
        if (err instanceof TypeError) throw new Error("PUBLISH_NETWORK_FAILED");
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          throw new Error("PUBLISH_TIMEOUT");
        }
        throw err;
      }

      if (publishBody.error || (publishBody.code !== undefined && publishBody.code !== 0)) {
        throw new Error("PUBLISH_REJECTED");
      }

      const reply = await responsePromise;
      return unwrapCommandReply<T>(type, reply);
    } finally {
      if (timer) clearTimeout(timer);
      state.replyListeners.delete(replyChannel);
      for (const key of [...state.fragments.keys()]) {
        if (key.startsWith(`${replyChannel}/`)) state.fragments.delete(key);
      }
      if (!state.closed && state.ws.readyState === WebSocket.OPEN) {
        void this.wsRpc(state, "unsubscribe", { channel: replyChannel }).catch(() => undefined);
      }
    }
  }

  private handleMessage(state: ActiveSocketState, raw: unknown): void {
    if (typeof raw !== "string") return;
    for (const line of raw.split("\n")) {
      if (!line) continue;
      if (line.length > MAX_WS_LINE_CHARS) {
        this.onStderr?.("[workbuddy] dropped oversized WS frame");
        continue;
      }
      let frame: Record<string, unknown>;
      try {
        frame = asRecord(JSON.parse(line));
      } catch {
        continue;
      }
      if (Object.keys(frame).length === 0) {
        try {
          state.ws.send("{}");
        } catch {
          // ignore heartbeat reply error
        }
        continue;
      }
      if (typeof frame.id === "number") {
        const pending = state.pendingRpc.get(frame.id);
        if (pending) {
          clearTimeout(pending.timer);
          state.pendingRpc.delete(frame.id);
          if (frame.error !== undefined) {
            const errObj = asRecord(frame.error);
            pending.reject(new Error(`CHANNEL_RPC_${String(errObj.code ?? "ERROR")}`));
          } else {
            pending.resolve(frame);
          }
        }
      }
      const push = asRecord(frame.push);
      const pub = asRecord(push.pub);
      const pushChannel = typeof push.channel === "string" ? push.channel : "";
      if (!pushChannel || !pub.data || typeof pub.data !== "object") continue;

      const isReply = state.replyListeners.has(pushChannel);
      const isRealtime =
        pushChannel === `convmsg:${this._target.uid}` ||
        pushChannel === `user:${this._target.uid}:conversations`;
      if (!isReply && !isRealtime) continue;

      try {
        const env = asRecord(pub.data);
        const plain = openWorkBuddyEnvelope(env, state.creds, pushChannel);
        const msgKey = `${pushChannel}/${String(env.msgId)}`;
        const partTotal = env.partTotal as number;
        const partIndex = env.partIndex as number;

        let bucket = state.fragments.get(msgKey);
        if (!bucket) {
          if (state.fragments.size >= MAX_INFLIGHT_MESSAGES) {
            // Evict oldest incomplete bucket to avoid wedging realtime channel
            const oldestKey = state.fragments.keys().next().value;
            if (oldestKey !== undefined) state.fragments.delete(oldestKey);
          }
          bucket = { parts: new Map(), total: partTotal, bytes: 0 };
          state.fragments.set(msgKey, bucket);
        }
        if (bucket.total !== partTotal) {
          state.fragments.delete(msgKey);
          continue;
        }
        if (!bucket.parts.has(partIndex)) {
          bucket.parts.set(partIndex, plain);
          bucket.bytes += plain.length;
        }
        if (bucket.bytes > MAX_MESSAGE_BYTES) {
          state.fragments.delete(msgKey);
          continue;
        }
        let totalBuffered = 0;
        for (const item of state.fragments.values()) totalBuffered += item.bytes;
        if (totalBuffered > MAX_BUFFERED_BYTES) {
          state.fragments.clear();
          continue;
        }
        if (bucket.parts.size === bucket.total) {
          const ordered: Buffer[] = [];
          for (let i = 0; i < bucket.total; i += 1) {
            ordered.push(bucket.parts.get(i)!);
          }
          state.fragments.delete(msgKey);
          const decoded = asRecord(JSON.parse(Buffer.concat(ordered).toString("utf8")));
          if (isReply) {
            state.replyListeners.get(pushChannel)?.resolve(decoded);
          } else {
            this.dispatchRealtimePush(decoded);
          }
        }
      } catch (err) {
        if (isReply) {
          state.replyListeners.get(pushChannel)?.reject(err instanceof Error ? err : new Error(String(err)));
        } else {
          this.onStderr?.(`[workbuddy] ignored invalid push on ${pushChannel.split(":")[0]}: ${String(err)}`);
        }
      }
    }
  }

  private dispatchRealtimePush(decoded: Record<string, unknown>): void {
    if (decoded.type !== "wb.event.v1" || typeof decoded.event !== "string") return;
    // Ignore pushes emitted by other machines signed into the same WorkBuddy account.
    if (
      typeof decoded.deviceId === "string" &&
      decoded.deviceId &&
      this._target.targetDeviceId &&
      decoded.deviceId !== this._target.targetDeviceId
    ) {
      return;
    }
    const event: WorkBuddyRemoteEvent = {
      type: "wb.event.v1",
      event: decoded.event,
      ...(typeof decoded.eventId === "string" ? { eventId: decoded.eventId } : {}),
      ...(typeof decoded.deviceId === "string" ? { deviceId: decoded.deviceId } : {}),
      ...(typeof decoded.conversationId === "string" ? { conversationId: decoded.conversationId } : {}),
      ...(typeof decoded.occurredAt === "number" ? { occurredAt: decoded.occurredAt } : {}),
      payload: asRecord(decoded.payload),
    };
    for (const listener of [...this.eventListeners]) {
      try {
        listener(event);
      } catch (err) {
        this.onStderr?.(`[workbuddy] event listener error: ${String(err)}`);
      }
    }
  }
}

function unwrapCommandReply<T>(method: string, reply: Record<string, unknown>): T {
  // Handle both `{ success: true, result }` and `{ payload: { success: true, result } }` envelopes.
  const body =
    reply.payload !== undefined && typeof reply.payload === "object" && !Array.isArray(reply.payload)
      ? asRecord(reply.payload)
      : reply;
  if (body.success === false) {
    const rawMsg =
      typeof body.error === "string" && body.error
        ? body.error
        : typeof body.message === "string" && body.message
          ? body.message
          : typeof body.code === "string" && body.code
            ? body.code
            : `WorkBuddy rejected ${method}`;
    if (/not supported|unknown method|unsupported/iu.test(rawMsg)) {
      throw new AapError("unsupported_capability", rawMsg);
    }
    if (/desktop/iu.test(rawMsg) && /plugin authorization/iu.test(rawMsg)) {
      throw new AapError("unsupported_capability", rawMsg);
    }
    throw new AapError("internal", rawMsg, { details: { remote_rejected: true, method } });
  }
  const result = body.result;
  if (result !== undefined && typeof result === "object" && result !== null && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (rec.errorCode !== undefined && rec.errorCode !== null && rec.errorCode !== "" && rec.errorCode !== 0 && rec.errorCode !== "0") {
      const msg = typeof rec.errorMessage === "string" && rec.errorMessage ? rec.errorMessage : `WorkBuddy error ${String(rec.errorCode)}`;
      throw new AapError("internal", msg, { details: { remote_rejected: true, method } });
    }
  }
  return result as T;
}

/** Reads a local file for inline image/resource attachment when running on the same machine. */
export async function readLocalAttachmentBytes(filePath: string, maxBytes: number): Promise<Buffer> {
  const buf = await readFile(path.resolve(filePath));
  if (buf.length > maxBytes) {
    throw new AapError("payload_too_large", `Attachment exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
  }
  return buf;
}
