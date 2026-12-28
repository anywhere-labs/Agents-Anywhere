/**
 * Connector → `server-v3` control plane client (HTTP + `aa.v3.Control/presence`), spec §1.7 / §3 / §5.
 *
 * Everything here is transport only: no persistence, no policy. `fetch` is injectable for tests.
 * Secrets (access / refresh tokens, device secrets) are never put into error messages or logs.
 */

import { Mesh, MeshCallError, Router, UnauthenticatedError } from "meshcall";

import type { DeviceMode } from "../contracts/timeline-types.js";
import type { DevicePlatform } from "../runtime/device/device-ops.js";
import {
  PreviewError,
  type CreatePreviewSlotInput,
  type PreviewControlApi,
  type PreviewSlotGrant,
  type UpdatedPreviewSlot,
  type UpdatePreviewSlotInput,
} from "../runtime/preview/preview-manager.js";

export const CONTROL_SERVICE = "aa.v3.Control";
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

export type CloudAccessLevel = "device" | "full";
type FetchLike = typeof fetch;

// ── errors ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** A non-2xx answer from the control plane. `status` 401 means the credential is wrong or expired. */
export class CloudHttpError extends Error {
  override readonly name = "CloudHttpError";
  constructor(
    readonly status: number,
    message: string,
    readonly body?: unknown,
    readonly code?: string,
  ) {
    super(message);
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

/** `POST /devices/register` answered 409: the generated `device_id` is taken, regenerate the UUID and retry. */
export function isDeviceIdConflict(error: unknown): boolean {
  return error instanceof CloudHttpError && error.status === 409;
}

// ── DTOs ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface DeviceLoginStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  accessLevel: CloudAccessLevel;
  expiresAt: string;
  intervalSeconds: number;
}

export interface CloudUser {
  id: string;
  email?: string;
  name?: string;
}

/** Tokens normalised to the shape persisted in `profiles.auth` (see `ProfileAuthData`). */
export interface CloudAuthTokens {
  accessToken: string;
  refreshToken?: string;
  accessLevel: CloudAccessLevel;
  expiresAt?: string;
  user?: CloudUser;
}

export type DeviceLoginPoll =
  | { status: "pending"; intervalSeconds?: number }
  | { status: "slow_down"; intervalSeconds?: number }
  | { status: "approved"; tokens: CloudAuthTokens & { user: CloudUser } }
  | { status: "denied" }
  | { status: "expired" };

export interface HandoffLoginRequestResult {
  status: string;
  requestSecret: string;
  expiresAt: string;
}

export type HandoffLoginStatus =
  | "pending_scan"
  | "pending_web_confirm"
  | "approved"
  | "rejected"
  | "expired"
  | "consumed";

export interface HandoffLoginStatusResult {
  status: HandoffLoginStatus;
  deviceName?: string;
  expiresAt?: string;
}

export interface RouterTokenEntry {
  router_id: string;
  router_url: string;
  token: string;
  token_id: string;
  expires_at: string;
}

export interface DeviceRouterTokens {
  device_id: string;
  principal: string;
  tokens: RouterTokenEntry[];
  device_name?: string | null;
  device_color?: string | null;
}

export interface CloudDeviceRecord {
  id: string;
  name: string;
  color?: string | null;
  platform: DevicePlatform;
  connector_version: string;
  mode_hint: DeviceMode;
  presence?: "online" | "offline";
  created_at?: string;
  last_seen_at?: string;
  e2e_public_key_hint?: string;
}

export interface RegisteredDevice {
  device: CloudDeviceRecord;
  device_secret: string;
  notice?: string;
}

export interface RegisterDeviceInput {
  /** Connector-generated UUID (per `(server_url, user_id)` profile). */
  deviceId: string;
  name: string;
  color?: string;
  platform: DevicePlatform;
  /** Mandatory, no default. */
  modeHint: DeviceMode;
  connectorVersion: string;
  /** Required by the server in encrypted mode. */
  e2ePublicKeyHint?: string;
}

export interface UpdateDeviceInput {
  name?: string;
  color?: string;
  clearColor?: boolean;
  modeHint?: DeviceMode;
  connectorVersion?: string;
  e2ePublicKeyHint?: string;
}

export interface DriveDownloadTarget {
  method: "GET" | "PUT";
  url: string;
  headers?: Record<string, string>;
  expires_at?: string;
}

export interface DriveDownload {
  file: {
    id: string;
    name?: string;
    size_bytes?: number;
    sha256_hex?: string;
    encryption_mode?: "none" | "account_dek" | "ephemeral_key";
    [key: string]: unknown;
  };
  download: DriveDownloadTarget;
}

export interface CloudClientOptions {
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────

function baseUrl(serverUrl: string): string {
  const trimmed = serverUrl.trim().replace(/\/+$/u, "");
  if (!/^https?:\/\//iu.test(trimmed)) {
    throw new TypeError(`server_url must be an http(s) URL, got "${serverUrl}"`);
  }
  return trimmed;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function errorCodeOf(body: unknown): string | undefined {
  const rec = asRecord(body);
  const detail = rec.detail;
  if (typeof rec.error === "string") return rec.error;
  if (typeof rec.code === "string") return rec.code;
  if (typeof detail === "string") return detail;
  const d = asRecord(detail);
  if (typeof d.code === "string") return d.code;
  if (typeof d.error === "string") return d.error;
  return undefined;
}

function errorDetailOf(body: unknown, text: string): string {
  const rec = asRecord(body);
  const detail = rec.detail;
  if (typeof detail === "string") return detail;
  const d = asRecord(detail);
  if (typeof d.message === "string") return d.message;
  if (typeof rec.error_description === "string") return rec.error_description;
  if (typeof rec.message === "string") return rec.message;
  if (typeof rec.error === "string") return rec.error;
  return text.slice(0, 200);
}

function requireString(body: unknown, field: string, context: string): string {
  const value = asRecord(body)[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new CloudHttpError(502, `${context} answered without ${field}`, undefined);
  }
  return value;
}

function optionalString(body: unknown, field: string): string | undefined {
  const value = asRecord(body)[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function expiryIso(body: unknown, nowMs: number): string | undefined {
  const rec = asRecord(body);
  if (typeof rec.expires_at === "string" && Number.isFinite(Date.parse(rec.expires_at))) {
    return rec.expires_at;
  }
  if (typeof rec.expires_in === "number" && Number.isFinite(rec.expires_in)) {
    return new Date(nowMs + rec.expires_in * 1000).toISOString();
  }
  return undefined;
}

function parseUser(raw: unknown): CloudUser | undefined {
  const rec = asRecord(raw);
  if (typeof rec.id !== "string" || rec.id.length === 0) return undefined;
  const name =
    typeof rec.display_name === "string"
      ? rec.display_name
      : typeof rec.name === "string"
        ? rec.name
        : undefined;
  return {
    id: rec.id,
    ...(typeof rec.email === "string" ? { email: rec.email } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

function parseAccessLevel(raw: unknown, fallback: CloudAccessLevel): CloudAccessLevel {
  return raw === "full" || raw === "device" ? raw : fallback;
}

function parseTokens(body: unknown, fallbackLevel: CloudAccessLevel, nowMs: number): CloudAuthTokens {
  const rec = asRecord(body);
  const user = parseUser(rec.user);
  const expiresAt = expiryIso(rec, nowMs);
  const refreshToken = optionalString(rec, "refresh_token");
  return {
    accessToken: requireString(rec, "access_token", "the control plane"),
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    accessLevel: parseAccessLevel(rec.access_level, fallbackLevel),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(user !== undefined ? { user } : {}),
  };
}

type PollOutcome = "pending" | "slow_down" | "denied" | "expired";

function classifyPollCode(code: string | undefined): PollOutcome | undefined {
  switch (code) {
    case "pending":
    case "authorization_pending":
      return "pending";
    case "slow_down":
      return "slow_down";
    case "denied":
    case "access_denied":
      return "denied";
    case "expired":
    case "expired_token":
    case "device_code_expired":
      return "expired";
    default:
      return undefined;
  }
}

// ── CloudClient (HTTP) ───────────────────────────────────────────────────────────────────────────────────────────

export class CloudClient {
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #now: () => number;

  constructor(options: CloudClientOptions & { now?: () => number } = {}) {
    this.#fetch = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  async #request(
    method: string,
    url: string,
    options: { body?: unknown; headers?: Record<string, string>; allowStatus?: readonly number[] } = {},
  ): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = { accept: "application/json", ...options.headers };
    if (options.body !== undefined) headers["content-type"] = "application/json";
    const response = await this.#fetch(url, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text;
    }
    if (!response.ok && !(options.allowStatus ?? []).includes(response.status)) {
      const route = new URL(url).pathname;
      throw new CloudHttpError(
        response.status,
        `${method} ${route} answered ${response.status}: ${errorDetailOf(parsed, text)}`,
        parsed,
        errorCodeOf(parsed),
      );
    }
    return { status: response.status, body: parsed };
  }

  #bearer(accessToken: string): Record<string, string> {
    return { authorization: `Bearer ${accessToken}` };
  }

  // ── auth ───────────────────────────────────────────────────────────────────────────────────────────────────────

  /** `POST /auth/device/start`: unified Device Flow, nothing is registered or connected yet. */
  async startDeviceLogin(
    serverUrl: string,
    input: { accessLevel?: CloudAccessLevel; clientName?: string } = {},
  ): Promise<DeviceLoginStart> {
    const accessLevel = input.accessLevel ?? "device";
    const { body } = await this.#request("POST", `${baseUrl(serverUrl)}/auth/device/start`, {
      body: {
        access_level: accessLevel,
        ...(input.clientName !== undefined ? { client_name: input.clientName } : {}),
      },
    });
    const verificationUriComplete = optionalString(body, "verification_uri_complete");
    const rec = asRecord(body);
    const interval =
      typeof rec.interval === "number" && rec.interval > 0
        ? rec.interval
        : typeof rec.interval_seconds === "number" && rec.interval_seconds > 0
          ? rec.interval_seconds
          : 1;
    return {
      deviceCode: requireString(body, "device_code", "/auth/device/start"),
      userCode: requireString(body, "user_code", "/auth/device/start"),
      verificationUri: requireString(body, "verification_uri", "/auth/device/start"),
      ...(verificationUriComplete !== undefined ? { verificationUriComplete } : {}),
      accessLevel: parseAccessLevel(rec.access_level, accessLevel),
      expiresAt:
        expiryIso(rec, this.#now()) ?? new Date(this.#now() + 10 * 60_000).toISOString(),
      intervalSeconds: interval,
    };
  }

  /**
   * `POST /auth/device/poll`: the server atomically consumes the one-time credentials on approval.
   * Pending / slow_down / denied / expired are returned as statuses (also when sent as 4xx RFC 8628 errors).
   */
  async pollDeviceLogin(serverUrl: string, deviceCode: string): Promise<DeviceLoginPoll> {
    const { status, body } = await this.#request("POST", `${baseUrl(serverUrl)}/auth/device/poll`, {
      body: { device_code: deviceCode },
      allowStatus: [202, 400, 403, 404, 410, 428, 429],
    });
    const rec = asRecord(body);
    if (status === 200 && typeof rec.access_token === "string") {
      const tokens = parseTokens(rec, "device", this.#now());
      if (tokens.user === undefined) {
        throw new CloudHttpError(502, "/auth/device/poll approved without a user", undefined);
      }
      return { status: "approved", tokens: { ...tokens, user: tokens.user } };
    }
    const outcome =
      classifyPollCode(typeof rec.status === "string" ? rec.status : undefined) ??
      classifyPollCode(errorCodeOf(body)) ??
      (status === 429 ? "slow_down" : undefined);
    const rawInterval =
      typeof rec.interval === "number" && Number.isFinite(rec.interval) && rec.interval > 0
        ? rec.interval
        : typeof rec.interval_seconds === "number" &&
            Number.isFinite(rec.interval_seconds) &&
            rec.interval_seconds > 0
          ? rec.interval_seconds
          : undefined;
    const interval = rawInterval !== undefined ? { intervalSeconds: rawInterval } : {};
    if (outcome === "pending" || outcome === "slow_down") return { status: outcome, ...interval };
    if (outcome === "denied") return { status: "denied" };
    if (outcome === "expired") return { status: "expired" };
    if (status === 202) return { status: "pending", ...interval };
    throw new CloudHttpError(
      status,
      `POST /auth/device/poll answered ${status}: ${errorDetailOf(body, "")}`,
      body,
      errorCodeOf(body),
    );
  }

  /**
   * `POST /auth/mobile-login/request`: claims a Web-issued single-use login token (from a Desktop
   * deep link or mobile QR) so the signed-in browser tab can confirm or reject sign-in.
   */
  async requestHandoffLogin(
    serverUrl: string,
    input: {
      userId: string;
      loginToken: string;
      deviceName: string;
      clientPlatform?: "desktop" | "ios" | "android" | "web";
    },
  ): Promise<HandoffLoginRequestResult> {
    const { body } = await this.#request("POST", `${baseUrl(serverUrl)}/auth/mobile-login/request`, {
      body: {
        user_id: input.userId,
        login_token: input.loginToken,
        device_name: input.deviceName,
        client_platform: input.clientPlatform ?? "desktop",
      },
    });
    const rec = asRecord(body);
    return {
      status: typeof rec.status === "string" ? rec.status : "pending_web_confirm",
      requestSecret: requireString(body, "request_secret", "/auth/mobile-login/request"),
      expiresAt: expiryIso(rec, this.#now()) ?? new Date(this.#now() + 5 * 60_000).toISOString(),
    };
  }

  /**
   * `POST /auth/mobile-login/status`: checks whether the signed-in browser tab has approved or
   * rejected the Desktop handoff login request.
   */
  async pollHandoffLoginStatus(
    serverUrl: string,
    input: { loginToken: string; requestSecret: string },
  ): Promise<HandoffLoginStatusResult> {
    const { status, body } = await this.#request("POST", `${baseUrl(serverUrl)}/auth/mobile-login/status`, {
      body: {
        login_token: input.loginToken,
        request_secret: input.requestSecret,
      },
      allowStatus: [401, 404, 410],
    });
    if (status === 401 || status === 404 || status === 410) {
      return { status: "expired" };
    }
    const rec = asRecord(body);
    const raw = typeof rec.status === "string" ? rec.status : "expired";
    const allowed: ReadonlySet<string> = new Set([
      "pending_scan",
      "pending_web_confirm",
      "approved",
      "rejected",
      "expired",
      "consumed",
    ]);
    const normalized = (allowed.has(raw) ? raw : "expired") as HandoffLoginStatus;
    const deviceName = optionalString(body, "device_name");
    const expiresAt = optionalString(body, "expires_at");
    return {
      status: normalized,
      ...(deviceName !== undefined ? { deviceName } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  }

  /**
   * `POST /auth/mobile-login/exchange`: exchanges an approved handoff login token + claimant
   * secret for full-access user credentials.
   */
  async exchangeHandoffLogin(
    serverUrl: string,
    input: { userId: string; loginToken: string; requestSecret: string },
  ): Promise<CloudAuthTokens & { user: CloudUser }> {
    const { body } = await this.#request("POST", `${baseUrl(serverUrl)}/auth/mobile-login/exchange`, {
      body: {
        user_id: input.userId,
        login_token: input.loginToken,
        request_secret: input.requestSecret,
      },
    });
    const tokens = parseTokens(body, "full", this.#now());
    if (tokens.user === undefined) {
      throw new CloudHttpError(502, "/auth/mobile-login/exchange approved without a user", undefined);
    }
    return { ...tokens, user: tokens.user };
  }

  /** `POST /auth/refresh`. A rotated refresh token is returned when the server issues one. */
  async refreshAccessToken(
    serverUrl: string,
    refreshToken: string,
    fallbackAccessLevel: CloudAccessLevel = "device",
  ): Promise<CloudAuthTokens> {
    const { body } = await this.#request("POST", `${baseUrl(serverUrl)}/auth/refresh`, {
      body: { refresh_token: refreshToken },
    });
    return parseTokens(body, fallbackAccessLevel, this.#now());
  }

  /** `POST /auth/logout`: revokes the refresh token server-side. */
  async logoutToken(serverUrl: string, refreshToken: string, accessToken?: string): Promise<void> {
    await this.#request("POST", `${baseUrl(serverUrl)}/auth/logout`, {
      body: { refresh_token: refreshToken },
      ...(accessToken !== undefined ? { headers: this.#bearer(accessToken) } : {}),
    });
  }

  // ── devices ────────────────────────────────────────────────────────────────────────────────────────────────────

  /** `POST /devices/register`. A 409 (`isDeviceIdConflict`) means the caller should regenerate the UUID. */
  async registerDevice(
    serverUrl: string,
    accessToken: string,
    input: RegisterDeviceInput,
  ): Promise<RegisteredDevice> {
    const { body } = await this.#request("POST", `${baseUrl(serverUrl)}/devices/register`, {
      headers: this.#bearer(accessToken),
      body: {
        device_id: input.deviceId,
        name: input.name,
        ...(input.color !== undefined ? { color: input.color } : {}),
        platform: input.platform,
        mode_hint: input.modeHint,
        connector_version: input.connectorVersion,
        ...(input.e2ePublicKeyHint !== undefined ? { e2e_public_key_hint: input.e2ePublicKeyHint } : {}),
      },
    });
    const rec = asRecord(body);
    if (typeof asRecord(rec.device).id !== "string" || typeof rec.device_secret !== "string") {
      throw new CloudHttpError(502, "/devices/register answered without device / device_secret", undefined);
    }
    return rec as unknown as RegisteredDevice;
  }

  /** `GET /devices/:id`. */
  async getDevice(
    serverUrl: string,
    accessToken: string,
    deviceId: string,
  ): Promise<CloudDeviceRecord | undefined> {
    const { body } = await this.#request(
      "GET",
      `${baseUrl(serverUrl)}/devices/${encodeURIComponent(deviceId)}`,
      {
        headers: this.#bearer(accessToken),
      },
    );
    const device = asRecord(body).device ?? body;
    return typeof asRecord(device).id === "string" ? (device as CloudDeviceRecord) : undefined;
  }

  /** `PATCH /devices/:id`. */
  async updateDevice(
    serverUrl: string,
    accessToken: string,
    deviceId: string,
    patch: UpdateDeviceInput,
  ): Promise<CloudDeviceRecord | undefined> {
    const { body } = await this.#request(
      "PATCH",
      `${baseUrl(serverUrl)}/devices/${encodeURIComponent(deviceId)}`,
      {
        headers: this.#bearer(accessToken),
        body: {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.color !== undefined ? { color: patch.color } : {}),
          ...(patch.clearColor ? { clear_color: true } : {}),
          ...(patch.modeHint !== undefined ? { mode_hint: patch.modeHint } : {}),
          ...(patch.connectorVersion !== undefined ? { connector_version: patch.connectorVersion } : {}),
          ...(patch.e2ePublicKeyHint !== undefined ? { e2e_public_key_hint: patch.e2ePublicKeyHint } : {}),
        },
      },
    );
    const device = asRecord(body).device ?? body;
    return typeof asRecord(device).id === "string" ? (device as CloudDeviceRecord) : undefined;
  }

  /** `DELETE /devices/:id` (logout with `--unbind`). A 404 counts as already deleted. */
  async deleteDevice(serverUrl: string, accessToken: string, deviceId: string): Promise<void> {
    await this.#request("DELETE", `${baseUrl(serverUrl)}/devices/${encodeURIComponent(deviceId)}`, {
      headers: this.#bearer(accessToken),
      allowStatus: [404],
    });
  }

  /** `POST /devices/router-token` with the device secret: short-lived MeshCall tokens per edge Router. */
  async fetchRouterTokens(
    serverUrl: string,
    deviceId: string,
    deviceSecret: string,
  ): Promise<DeviceRouterTokens> {
    const { body } = await this.#request("POST", `${baseUrl(serverUrl)}/devices/router-token`, {
      body: { device_id: deviceId, device_secret: deviceSecret },
    });
    const rec = asRecord(body);
    if (!Array.isArray(rec.tokens)) {
      throw new CloudHttpError(502, "/devices/router-token answered without tokens", undefined);
    }
    return rec as unknown as DeviceRouterTokens;
  }

  // ── drive ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** `GET /drive/files/:id/download-url` as this device (`X-AA-Device-Id` / `X-AA-Device-Secret`). */
  async fetchDriveDownloadUrl(
    serverUrl: string,
    input: { deviceId: string; deviceSecret: string; fileId: string },
  ): Promise<DriveDownload> {
    const { body } = await this.#request(
      "GET",
      `${baseUrl(serverUrl)}/drive/files/${encodeURIComponent(input.fileId)}/download-url`,
      {
        headers: { "X-AA-Device-Id": input.deviceId, "X-AA-Device-Secret": input.deviceSecret },
      },
    );
    const rec = asRecord(body);
    if (typeof asRecord(rec.file).id !== "string" || typeof asRecord(rec.download).url !== "string") {
      throw new CloudHttpError(502, "download-url answered without a file / link", undefined);
    }
    return rec as unknown as DriveDownload;
  }

  /** `POST /drive/uploads/:fileId/progress` as this device (`X-AA-Device-Id` / `X-AA-Device-Secret`). */
  async reportDriveUploadProgress(
    serverUrl: string,
    input: {
      deviceId: string;
      deviceSecret: string;
      fileId: string;
      phase?: "hashing" | "uploading" | "completing";
      transferredBytes: number;
      totalBytes?: number;
      bytesPerSecond?: number | null;
    },
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      phase: input.phase ?? "uploading",
      transferred_bytes: Math.max(0, Math.floor(input.transferredBytes)),
    };
    if (input.totalBytes !== undefined && Number.isFinite(input.totalBytes) && input.totalBytes >= 0) {
      payload.total_bytes = Math.floor(input.totalBytes);
    }
    if (
      input.bytesPerSecond !== undefined &&
      input.bytesPerSecond !== null &&
      Number.isFinite(input.bytesPerSecond) &&
      input.bytesPerSecond >= 0
    ) {
      payload.bytes_per_second = Math.floor(input.bytesPerSecond);
    }
    await this.#request(
      "POST",
      `${baseUrl(serverUrl)}/drive/uploads/${encodeURIComponent(input.fileId)}/progress`,
      {
        headers: {
          "X-AA-Device-Id": input.deviceId,
          "X-AA-Device-Secret": input.deviceSecret,
        },
        body: payload,
      },
    );
  }

  // ── previews ───────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * `PreviewControlApi` backed by `POST /previews`, `PATCH /previews/:id`, `DELETE /previews/:id`.
   * `getCredentials` is evaluated per call so token refresh / logout are picked up; it returns `null` when
   * the Connector is offline, which surfaces as `previews_unavailable`.
   */
  createPreviewControlApi(getCredentials: () => CloudApiCredentials | null | Promise<CloudApiCredentials | null>): PreviewControlApi {
    const resolve = async (): Promise<{ base: string; headers: Record<string, string> }> => {
      const credentials = await getCredentials();
      if (!credentials) {
        throw new PreviewError("previews_unavailable", "not logged in to a control plane");
      }
      return {
        base: baseUrl(credentials.serverUrl),
        headers: {
          ...this.#bearer(credentials.accessToken),
          ...(credentials.deviceId !== undefined ? { "X-AA-Device-Id": credentials.deviceId } : {}),
        },
      };
    };
    return {
      createSlot: async (input: CreatePreviewSlotInput): Promise<PreviewSlotGrant> => {
        const { base, headers } = await resolve();
        const { body } = await this.#request("POST", `${base}/previews`, { headers, body: input });
        const rec = asRecord(body);
        for (const field of ["preview_id", "url", "subdomain", "frp_server_addr", "preview_ticket"]) {
          requireString(rec, field, "/previews");
        }
        return rec as unknown as PreviewSlotGrant;
      },
      updateSlot: async (input: UpdatePreviewSlotInput): Promise<UpdatedPreviewSlot> => {
        const { base, headers } = await resolve();
        const { preview_id: previewId, ...patch } = input;
        const { body } = await this.#request("PATCH", `${base}/previews/${encodeURIComponent(previewId)}`, {
          headers,
          body: patch,
        });
        return { preview_id: previewId, ...asRecord(body) } as unknown as UpdatedPreviewSlot;
      },
      closeSlot: async (previewId: string): Promise<void> => {
        const { base, headers } = await resolve();
        await this.#request("DELETE", `${base}/previews/${encodeURIComponent(previewId)}`, {
          headers,
          allowStatus: [404],
        });
      },
    };
  }
}

export interface CloudApiCredentials {
  serverUrl: string;
  accessToken: string;
  deviceId?: string;
}

/** Standalone helper matching the plan's `createPreviewControlApi(getCredentials)` shape. */
export function createPreviewControlApi(
  getCredentials: () => CloudApiCredentials | null | Promise<CloudApiCredentials | null>,
  options: CloudClientOptions = {},
): PreviewControlApi {
  return new CloudClient(options).createPreviewControlApi(getCredentials);
}

// ── Presence (aa.v3.Control/presence client stream) ──────────────────────────────────────────────────────────────

export interface PresenceSummary {
  runtimes: string[];
  active_sessions: number;
  pending_approvals: number;
}

export interface PresenceProjectDigest {
  id: string;
  cwd: string;
  name: string;
  updated_at?: string;
}

export interface PresenceSessionDigest {
  id: string;
  agent_id?: string;
  cwd?: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  updated_at?: string;
}

/** Normal-mode only content. Never populated (and always stripped) in encrypted mode. */
export interface PresenceSnapshot {
  summary?: PresenceSummary;
  projects?: PresenceProjectDigest[];
  sessions?: PresenceSessionDigest[];
}

export interface PresenceReport extends PresenceSnapshot {
  orches_cli_installed?: boolean;
  device_id: string;
  platform: DevicePlatform;
  connector_version: string;
  mode_hint: DeviceMode;
  sent_at: string;
  color?: string;
  clear_color?: boolean;
  e2e_public_key_hint?: string;
}

export interface PresenceLoopOptions {
  probeOrchesCli?: () => Promise<boolean>;
  deviceId: string;
  platform: DevicePlatform;
  connectorVersion: string;
  /** Read at every report: a mode switch shows up in the next one (call `reportNow()`). */
  getMode: () => DeviceMode;
  /** Read at every report: device indicator color (UI chrome metadata, safe in both modes). */
  getColor?: () => string | null;
  /** Optional: true when local color was explicitly cleared and should clear server color too. */
  shouldClearColor?: () => boolean;
  /** Normal mode only. Never called in encrypted mode. */
  getSnapshot?: () => PresenceSnapshot;
  /** Sent as a hint in encrypted mode only. */
  e2ePublicKey?: string;
  tokens: RouterTokenEntry[];
  /** New tokens after a 401 / 4401, imminent expiry, or repeated transport drops (`CloudClient.fetchRouterTokens`). */
  refreshTokens?: () => Promise<RouterTokenEntry[]>;
  /** Invoked when `refreshTokens` rejects with HTTP 401 (device deleted or secret revoked on server). */
  onRevoked?: () => void;
  /** Build the Mesh for an edge Router entry (tests inject a local router here). */
  meshFactory?: (entry: RouterTokenEntry) => Mesh;
  intervalMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  /** Proactively refresh tokens whose `expires_at` is within this margin before dialing. Default 5 min. */
  proactiveRefreshMarginMs?: number;
  /** Backoff used while the control plane does not implement `presence` yet (`method_not_found`). */
  methodMissingBackoffMs?: number;
  log?: (level: "info" | "warn", message: string) => void;
}

const DEFAULT_PRESENCE_INTERVAL_MS = 20_000;
const DEFAULT_METHOD_MISSING_BACKOFF_MS = 5 * 60_000;
const DEFAULT_PROACTIVE_REFRESH_MARGIN_MS = 5 * 60_000;

/** True when a router token's `expires_at` is within `marginMs` of now (or already expired). */
export function isRouterTokenExpiringSoon(
  entry: Pick<RouterTokenEntry, "expires_at">,
  nowMs: number = Date.now(),
  marginMs: number = DEFAULT_PROACTIVE_REFRESH_MARGIN_MS,
): boolean {
  const exp = Date.parse(entry.expires_at);
  if (!Number.isFinite(exp)) return false;
  return exp - nowMs <= marginMs;
}

/** The Router or the control plane refused the credential (`401` / `4401`). */
export function isUnauthenticated(error: unknown): boolean {
  if (error instanceof UnauthenticatedError) return true;
  if (error instanceof MeshCallError && error.code === "unauthenticated") return true;
  return /\b4401\b|\b401\b/u.test(String(error));
}

export function isMethodNotFound(error: unknown): boolean {
  return error instanceof MeshCallError && error.code === "method_not_found";
}

export function isDeviceNotFound(error: unknown): boolean {
  if (!(error instanceof MeshCallError)) return false;
  if (error.code === "not_found") return true;
  if (error.code === "invalid_argument" && /\bnot found\b/i.test(error.message)) return true;
  return false;
}

/** Jittered exponential backoff: `base · 2^attempt`, capped, ±50 %. */
export function backoffDelay(
  attempt: number,
  initialMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxMs, initialMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling * (0.5 + random() * 0.5));
}

/**
 * Keeps one `aa.v3.Control/presence` client stream open on one edge Router at a time, failing over and
 * refreshing tokens on 401. Encrypted devices send only identity + public-key hint, never summary / projects /
 * sessions (stripped here, before anything leaves the device).
 */
export class PresenceLoop {
  readonly #options: PresenceLoopOptions;
  #tokens: RouterTokenEntry[];
  #stopped = true;
  #loop: Promise<void> | undefined;
  #mesh: Mesh | undefined;
  #wake: (() => void) | undefined;
  #stopController = new AbortController();
  #reportsSent = 0;
  #reportRequested = false;
  #cliInstalled: boolean | undefined;
  #cliCheckedAt = 0;
  #cliProbeRevision = 0;
  #lastError: string | undefined;
  #lastRefreshAtMs = 0;

  constructor(options: PresenceLoopOptions) {
    this.#options = options;
    this.#tokens = [...options.tokens];
  }

  get reportsSent(): number {
    return this.#reportsSent;
  }

  get lastError(): string | undefined {
    return this.#lastError;
  }

  get running(): boolean {
    return !this.#stopped;
  }

  updateTokens(tokens: RouterTokenEntry[]): void {
    this.#tokens = [...tokens];
  }

  /** The report as it would be sent now (encrypted mode: content-free). */
  buildReport(): PresenceReport {
    const mode = this.#options.getMode();
    const color = this.#options.getColor?.() ?? null;
    const clearColor = !color && Boolean(this.#options.shouldClearColor?.());
    const report: PresenceReport = {
      ...(this.#cliInstalled !== undefined ? { orches_cli_installed: this.#cliInstalled } : {}),
      device_id: this.#options.deviceId,
      platform: this.#options.platform,
      connector_version: this.#options.connectorVersion,
      mode_hint: mode,
      sent_at: new Date().toISOString(),
      ...(color ? { color } : {}),
      ...(clearColor ? { clear_color: true } : {}),
    };
    if (mode === "encrypted") {
      if (this.#options.e2ePublicKey) report.e2e_public_key_hint = this.#options.e2ePublicKey;
      return report;
    }
    const snapshot = this.#options.getSnapshot?.();
    if (snapshot?.summary) {
      report.summary = {
        runtimes: [...snapshot.summary.runtimes],
        active_sessions: snapshot.summary.active_sessions,
        pending_approvals: snapshot.summary.pending_approvals,
      };
    }
    if (snapshot?.projects) report.projects = snapshot.projects.map((p) => ({ ...p }));
    if (snapshot?.sessions) report.sessions = snapshot.sessions.map((s) => ({ ...s }));
    return report;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#stopController = new AbortController();
    this.#loop = this.#run();
  }

  // Coalesce rapid runtime updates. Owner setup checks always bypass this cache.
  async refreshOrchesCli(immediate = true): Promise<void> {
    if (!this.#options.probeOrchesCli || (!immediate && Date.now() - this.#cliCheckedAt < 1000)) return;
    const revision = ++this.#cliProbeRevision;
    // Timeout or a failed probe is inconclusive. Only a completed scan can report removal.
    let timer: NodeJS.Timeout | undefined;
    const installed = await Promise.race([
      this.#options.probeOrchesCli().catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 500);
        timer.unref();
      }),
    ]).finally(() => clearTimeout(timer));
    if (revision !== this.#cliProbeRevision || installed === undefined) return;
    this.#cliCheckedAt = Date.now();
    const changed = installed !== this.#cliInstalled;
    this.#cliInstalled = installed;
    if (changed && immediate) this.reportNow();
  }

  /** Send a report now (after a mode switch, a rename or a session list change). */
  reportNow(): void {
    this.#reportRequested = true;
    const wake = this.#wake;
    this.#wake = undefined;
    wake?.();
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#stopController.abort();
    this.reportNow();
    const mesh = this.#mesh;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.#loop,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 2000);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    await mesh?.close().catch(() => undefined);
  }

  #createMesh(entry: RouterTokenEntry): Mesh {
    if (this.#options.meshFactory) return this.#options.meshFactory(entry);
    return new Mesh(new Router(entry.router_url), entry.token ? { token: entry.token } : {});
  }

  async #run(): Promise<void> {
    const initial = this.#options.initialBackoffMs ?? 1000;
    const max = this.#options.maxBackoffMs ?? 30_000;
    const missingBackoff = this.#options.methodMissingBackoffMs ?? DEFAULT_METHOD_MISSING_BACKOFF_MS;
    const refreshMarginMs = this.#options.proactiveRefreshMarginMs ?? DEFAULT_PROACTIVE_REFRESH_MARGIN_MS;
    let attempt = 0;
    let consecutiveFailures = 0;
    let index = 0;
    let loggedMissing = false;
    while (!this.#stopped) {
      let entry = this.#tokens[index % Math.max(1, this.#tokens.length)];
      if (
        entry !== undefined &&
        isRouterTokenExpiringSoon(entry, Date.now(), refreshMarginMs) &&
        Date.now() - this.#lastRefreshAtMs > 30_000
      ) {
        await this.#refresh();
        if (this.#stopped) break;
        entry = this.#tokens[index % Math.max(1, this.#tokens.length)];
      }
      if (entry === undefined) {
        await this.#sleep(backoffDelay(++attempt, initial, max));
        if (this.#stopped) break;
        await this.#refresh();
        continue;
      }
      const mesh = this.#createMesh(entry);
      this.#mesh = mesh;
      let healthy = false;
      try {
        await mesh.clientStream(CONTROL_SERVICE, "presence", {}, this.#reports(() => {
          healthy = true;
          consecutiveFailures = 0;
        }));
        attempt = 0;
        consecutiveFailures = 0;
        this.#lastError = undefined;
      } catch (error) {
        if (this.#stopped) break;
        this.#lastError = String(error);
        if (healthy) attempt = 0;
        if (isMethodNotFound(error)) {
          if (!loggedMissing) {
            this.#log("warn", `control plane on ${entry.router_id} does not implement ${CONTROL_SERVICE}/presence yet`);
            loggedMissing = true;
          }
          await this.#sleep(missingBackoff);
        } else {
          consecutiveFailures += 1;
          this.#log("warn", `presence stream on ${entry.router_id} ended: ${String(error)}`);
          if (isUnauthenticated(error) || isDeviceNotFound(error) || consecutiveFailures >= 2) {
            await this.#refresh();
            if (this.#stopped) break;
          }
          if (!isUnauthenticated(error)) index++;
          await this.#sleep(backoffDelay(++attempt, initial, max));
        }
      } finally {
        if (this.#mesh === mesh) this.#mesh = undefined;
        await mesh.close().catch(() => undefined);
      }
    }
  }

  async *#reports(onSent: () => void): AsyncGenerator<PresenceReport> {
    const interval = this.#options.intervalMs ?? DEFAULT_PRESENCE_INTERVAL_MS;
    while (!this.#stopped) {
      await this.refreshOrchesCli(false);
      if (this.#stopped) return;
      this.#reportRequested = false;
      yield this.buildReport();
      this.#reportsSent++;
      onSent();
      if (this.#stopped || this.#reportRequested) continue;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, interval);
        timer.unref();
        const onAbort = () => done();
        this.#stopController.signal.addEventListener("abort", onAbort, { once: true });
        const self = this;
        function done() {
          clearTimeout(timer);
          self.#stopController.signal.removeEventListener("abort", onAbort);
          resolve();
        }
        this.#wake = done;
      });
    }
  }

  async #refresh(): Promise<void> {
    if (this.#options.refreshTokens === undefined) return;
    try {
      const refreshed = await this.#options.refreshTokens();
      this.#lastRefreshAtMs = Date.now();
      if (refreshed.length > 0) {
        this.#tokens = [...refreshed];
      }
    } catch (error) {
      if (error instanceof CloudHttpError && error.status === 401) {
        this.#log("warn", "device credentials rejected while refreshing router tokens; stopping presence loop");
        this.#stopped = true;
        this.#stopController.abort();
        this.#options.onRevoked?.();
        return;
      }
      this.#log("warn", `could not refresh router tokens: ${String(error)}`);
    }
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      if (this.#stopController.signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      timer.unref();
      const signal = this.#stopController.signal;
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    });
  }

  #log(level: "info" | "warn", message: string): void {
    this.#options.log?.(level, message);
  }
}
