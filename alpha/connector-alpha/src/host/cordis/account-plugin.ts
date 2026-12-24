/**
 * `AccountService`: Cordis v4 service owning profile auth, device-code /
 * handoff login flows, token refresh, and login watcher abort lifecycles.
 *
 * Disposing this Fiber aborts every active `watchLogin` stream cleanly.
 */

import { Context, Service, type Disposable } from "cordis";
import { InvalidArgumentError, MeshCallError, UnavailableError } from "meshcall";

import { resolveOnlineDeviceName } from "../../common/device-name.js";
import {
  bareOriginControlFallback,
  computeProfileId,
  normalizeCliServerUrl,
} from "../../common/paths.js";
import type {
  LocalAdminAccessLevel,
  LocalAdminAccessToken,
  LocalAdminAuthStatus,
  LocalAdminLoginHandoffStart,
  LocalAdminLoginStart,
  LocalAdminLoginState,
} from "../../services/local-admin-service.js";
import type { ProfileRecord, StateDb } from "../../storage/state-db.js";
import { CloudHttpError, type CloudClient } from "../cloud-client.js";
import "./host-bus.js";

export const PENDING_LOGIN_KV_KEY = "pending_login";
export const REMOTE_LOGOUT_SEQ_KV_KEY = "remote_logout_seq";
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;

export interface PersistedDeviceCodePendingLogin {
  kind?: "device_code";
  serverUrl: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  accessLevel: LocalAdminAccessLevel;
  expiresAtMs: number;
  intervalSeconds: number;
}

export interface PersistedHandoffPendingLogin {
  kind: "handoff";
  serverUrl: string;
  userId: string;
  loginToken: string;
  requestSecret: string;
  accessLevel: LocalAdminAccessLevel;
  expiresAtMs: number;
  intervalSeconds: number;
}

export type PersistedPendingLogin =
  | PersistedDeviceCodePendingLogin
  | PersistedHandoffPendingLogin;

type PendingLogin = PersistedPendingLogin & {
  settled: LocalAdminLoginState | null;
};

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    const onAbort = () => done();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function classifyCloudError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) return err;
  if (err instanceof CloudHttpError) {
    if (err.status === 401) {
      return new MeshCallError("unauthenticated", err.message, {
        retryable: false,
        details: { status: err.status, reason: err.code ?? "unauthenticated" },
      });
    }
    if (err.status === 403) {
      return new MeshCallError("permission_denied", err.message, {
        retryable: false,
        details: { status: err.status, reason: err.code ?? "permission_denied" },
      });
    }
    if (err.status === 404) {
      return new MeshCallError("not_found", err.message, {
        retryable: false,
        details: { status: err.status, reason: err.code ?? "not_found" },
      });
    }
    if (err.status >= 400 && err.status < 500) {
      return new InvalidArgumentError(err.message, {
        details: { status: err.status, reason: err.code ?? "cloud_http_error" },
      });
    }
    return new UnavailableError(err.message, {
      details: { status: err.status, reason: err.code ?? "cloud_unavailable" },
    });
  }
  return new UnavailableError(err instanceof Error ? err.message : String(err), {
    details: { reason: "server_unreachable" },
  });
}

export function classifyLoginError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) return err;
  if (err instanceof CloudHttpError) {
    if (err.status >= 400 && err.status < 500) {
      return new InvalidArgumentError(err.message, {
        details: { status: err.status, reason: err.code ?? "cloud_http_error" },
      });
    }
    return new UnavailableError(err.message, {
      details: { status: err.status, reason: err.code ?? "cloud_unavailable" },
    });
  }
  return new UnavailableError(err instanceof Error ? err.message : String(err), {
    details: { reason: "server_unreachable" },
  });
}

export interface AccountServiceConfig {
  readonly stateDb: StateDb;
  readonly cloud: CloudClient;
  readonly defaultServerUrl?: string;
  readonly channelDefaultCloudServerUrl: string;
  readonly optionDeviceName?: string;
  readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly syncLocalInstance: () => Promise<void>;
  readonly syncLocalMcpServer: () => Promise<void>;
  readonly disconnectRemote: () => Promise<void>;
  readonly maybeAutoConnectRemote: (options?: { allowFullLogoutOnRevoked?: boolean }) => Promise<void>;
  readonly clearRouterToken: () => void;
  readonly setOfflineConnection: () => void;
  readonly log: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export class AccountService extends Service {
  static readonly name = "account";
  static readonly inject = ["hostBus"] as const;

  private readonly config: AccountServiceConfig;
  private pendingLogin: PendingLogin | null = null;
  private readonly loginWatchAborts = new Set<AbortController>();

  constructor(ctx: Context, config: AccountServiceConfig) {
    super(ctx, "account");
    this.config = config;
    const savedPending = config.stateDb.getKv<PersistedPendingLogin>(PENDING_LOGIN_KV_KEY);
    if (
      savedPending &&
      typeof savedPending.expiresAtMs === "number" &&
      Number.isFinite(savedPending.expiresAtMs)
    ) {
      if (savedPending.expiresAtMs > Date.now()) {
        this.pendingLogin = { ...savedPending, settled: null };
      } else {
        config.stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
      }
    } else if (savedPending) {
      config.stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
    }
  }

  [Service.init](): Disposable {
    return () => {
      this.abortLoginWatchers();
    };
  }

  abortLoginWatchers(): void {
    for (const ac of [...this.loginWatchAborts]) {
      ac.abort();
    }
    this.loginWatchAborts.clear();
  }

  clearPendingLogin(): void {
    this.pendingLogin = null;
    this.config.stateDb.setKv(PENDING_LOGIN_KV_KEY, null);
  }

  getRemoteLogoutSeq(): number {
    const raw = this.config.stateDb.getKv<number>(REMOTE_LOGOUT_SEQ_KV_KEY);
    return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
  }

  bumpRemoteLogoutSeq(): number {
    const next = this.getRemoteLogoutSeq() + 1;
    this.config.stateDb.setKv(REMOTE_LOGOUT_SEQ_KV_KEY, next);
    return next;
  }

  activeProfile(): ProfileRecord | null {
    const id = this.config.stateDb.getActiveProfileId();
    return id ? this.config.stateDb.getProfile(id) : null;
  }

  requireProfile(): ProfileRecord {
    const profile = this.activeProfile();
    if (!profile) {
      throw new MeshCallError("failed_precondition", "No active profile (log in first)", {
        retryable: false,
        details: { reason: "no_active_profile" },
      });
    }
    return profile;
  }

  cloudCredentials(): { serverUrl: string; accessToken: string; deviceId?: string } | null {
    const profile = this.activeProfile();
    if (!profile?.auth) return null;
    return {
      serverUrl: profile.serverUrl,
      accessToken: profile.auth.accessToken,
      ...(profile.binding ? { deviceId: profile.binding.deviceId } : {}),
    };
  }

  async freshAuth(
    profile: ProfileRecord,
    minValidityMs: number = ACCESS_TOKEN_REFRESH_MARGIN_MS,
  ): Promise<ProfileRecord> {
    const auth = profile.auth;
    if (!auth) {
      throw new MeshCallError("unauthenticated", "Not logged in", {
        retryable: false,
        details: { reason: "not_logged_in" },
      });
    }
    const expiresAt = auth.expiresAt ? Date.parse(auth.expiresAt) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(expiresAt) && expiresAt - Date.now() > minValidityMs) return profile;
    if (!auth.refreshToken) {
      if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
        this.config.stateDb.clearProfileAuth(profile.profileId);
        this.ctx.hostBus.emit("status:changed");
        throw new MeshCallError("unauthenticated", "Session expired; please sign in again", {
          retryable: false,
          details: { reason: "session_expired" },
        });
      }
      return profile;
    }
    let tokens;
    try {
      tokens = await this.config.cloud.refreshAccessToken(
        profile.serverUrl,
        auth.refreshToken,
        auth.accessLevel,
      );
    } catch (err) {
      if (err instanceof CloudHttpError && (err.status === 401 || err.status === 403)) {
        this.config.log("warn", "refresh token rejected by control plane; clearing stored auth", {
          status: err.status,
          profile_id: profile.profileId,
        });
        this.config.stateDb.clearProfileAuth(profile.profileId);
        this.ctx.hostBus.emit("status:changed");
        throw new MeshCallError("unauthenticated", "Session expired; please sign in again", {
          retryable: false,
          details: { reason: "session_expired" },
        });
      }
      throw err;
    }
    return this.config.stateDb.upsertProfileAuth(profile.profileId, profile.serverUrl, profile.userId, {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? auth.refreshToken,
      accessLevel: tokens.accessLevel ?? auth.accessLevel,
      ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
      user: tokens.user ?? auth.user,
    });
  }

  getAuthStatus(): LocalAdminAuthStatus {
    const profile = this.activeProfile();
    const pending = this.pendingLogin;
    return {
      logged_in: Boolean(profile?.auth),
      profile_id: profile?.profileId ?? null,
      server_url: profile?.serverUrl ?? null,
      user: profile?.auth
        ? {
            id: profile.userId,
            ...(profile.auth.user.email ? { email: profile.auth.user.email } : {}),
            ...(profile.auth.user.name ? { name: profile.auth.user.name } : {}),
          }
        : null,
      access_level: profile?.auth?.accessLevel ?? null,
      expires_at: profile?.auth?.expiresAt ?? null,
      needs_enrollment_choice: Boolean(profile?.auth) && !profile?.binding,
      pending_login:
        pending && pending.kind !== "handoff" && pending.expiresAtMs > Date.now()
          ? {
              server_url: pending.serverUrl,
              user_code: pending.userCode,
              verification_uri: pending.verificationUri,
              verification_uri_complete: pending.verificationUriComplete,
              access_level: pending.accessLevel,
              expires_at: new Date(pending.expiresAtMs).toISOString(),
            }
          : null,
    } as LocalAdminAuthStatus;
  }

  async loginStart(input: {
    serverUrl?: string;
    accessLevel: LocalAdminAccessLevel;
  }): Promise<LocalAdminLoginStart> {
    return this.config.exclusive(async () => {
      const rawServer =
        input.serverUrl !== undefined
          ? input.serverUrl
          : this.activeProfile()?.serverUrl ||
            this.config.defaultServerUrl ||
            process.env.AA_SERVER_URL?.trim() ||
            this.config.channelDefaultCloudServerUrl;
      let serverUrl = normalizeCliServerUrl(rawServer);
      if (serverUrl === "") {
        throw new InvalidArgumentError(
          "server_url is required (no active profile or default server configured)",
          { details: { reason: "server_url_required" } },
        );
      }
      const clientName = resolveOnlineDeviceName({
        localDeviceName: this.config.stateDb.getSettings().deviceName,
        ...(this.config.optionDeviceName !== undefined
          ? { optionDeviceName: this.config.optionDeviceName }
          : {}),
        bindingDeviceName: this.activeProfile()?.binding?.deviceName,
      });
      let started;
      try {
        started = await this.config.cloud.startDeviceLogin(serverUrl, {
          accessLevel: input.accessLevel,
          clientName,
        });
      } catch (err) {
        const fallbackUrl = bareOriginControlFallback(serverUrl);
        const shouldRetryWithControlPrefix =
          fallbackUrl !== null &&
          err instanceof CloudHttpError &&
          (err.status === 404 ||
            err.status === 405 ||
            (err.status === 502 && err.message.includes("answered without device_code")));
        if (shouldRetryWithControlPrefix && fallbackUrl) {
          try {
            started = await this.config.cloud.startDeviceLogin(fallbackUrl, {
              accessLevel: input.accessLevel,
              clientName,
            });
            serverUrl = fallbackUrl;
          } catch (retryErr) {
            throw classifyLoginError(retryErr);
          }
        } else {
          throw classifyLoginError(err);
        }
      }
      this.abortLoginWatchers();

      const parsedExpiresAt = Date.parse(started.expiresAt);
      const expiresAtMs = Number.isFinite(parsedExpiresAt)
        ? parsedExpiresAt
        : Date.now() + 10 * 60_000;
      const persisted: PersistedPendingLogin = {
        serverUrl,
        deviceCode: started.deviceCode,
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        verificationUriComplete: started.verificationUriComplete ?? null,
        accessLevel: input.accessLevel,
        expiresAtMs,
        intervalSeconds: started.intervalSeconds,
      };
      this.pendingLogin = { ...persisted, settled: null };
      this.config.stateDb.setKv(PENDING_LOGIN_KV_KEY, persisted);
      this.ctx.hostBus.emit("status:changed");
      return {
        server_url: serverUrl,
        user_code: started.userCode,
        verification_uri: started.verificationUri,
        verification_uri_complete: started.verificationUriComplete ?? null,
        access_level: input.accessLevel,
        expires_at: new Date(expiresAtMs).toISOString(),
        interval_seconds: started.intervalSeconds,
      };
    });
  }

  async loginHandoffStart(input: {
    serverUrl: string;
    userId: string;
    loginToken: string;
  }): Promise<LocalAdminLoginHandoffStart> {
    return this.config.exclusive(async () => {
      let serverUrl = normalizeCliServerUrl(input.serverUrl);
      if (serverUrl === "") {
        throw new InvalidArgumentError("server_url is required", {
          details: { field: "server_url", reason: "server_url_required" },
        });
      }
      const deviceName = resolveOnlineDeviceName({
        localDeviceName: this.config.stateDb.getSettings().deviceName,
        ...(this.config.optionDeviceName !== undefined
          ? { optionDeviceName: this.config.optionDeviceName }
          : {}),
        bindingDeviceName: this.activeProfile()?.binding?.deviceName,
      });
      let claimed;
      try {
        claimed = await this.config.cloud.requestHandoffLogin(serverUrl, {
          userId: input.userId,
          loginToken: input.loginToken,
          deviceName,
          clientPlatform: "desktop",
        });
      } catch (err) {
        const fallbackUrl = bareOriginControlFallback(serverUrl);
        const shouldRetryWithControlPrefix =
          fallbackUrl !== null &&
          err instanceof CloudHttpError &&
          (err.status === 404 ||
            err.status === 405 ||
            (err.status === 502 && err.message.includes("answered without request_secret")));
        if (shouldRetryWithControlPrefix && fallbackUrl) {
          try {
            claimed = await this.config.cloud.requestHandoffLogin(fallbackUrl, {
              userId: input.userId,
              loginToken: input.loginToken,
              deviceName,
              clientPlatform: "desktop",
            });
            serverUrl = fallbackUrl;
          } catch (retryErr) {
            throw classifyLoginError(retryErr);
          }
        } else {
          throw classifyLoginError(err);
        }
      }

      this.abortLoginWatchers();

      const parsedExpiresAt = Date.parse(claimed.expiresAt);
      const expiresAtMs = Number.isFinite(parsedExpiresAt)
        ? parsedExpiresAt
        : Date.now() + 5 * 60_000;
      const persisted: PersistedHandoffPendingLogin = {
        kind: "handoff",
        serverUrl,
        userId: input.userId,
        loginToken: input.loginToken,
        requestSecret: claimed.requestSecret,
        accessLevel: "full",
        expiresAtMs,
        intervalSeconds: 2,
      };
      this.pendingLogin = { ...persisted, settled: null };
      this.config.stateDb.setKv(PENDING_LOGIN_KV_KEY, persisted);
      this.ctx.hostBus.emit("status:changed");

      const status =
        claimed.status === "approved" ||
        claimed.status === "rejected" ||
        claimed.status === "expired"
          ? claimed.status
          : "pending_web_confirm";
      return {
        server_url: serverUrl,
        user_id: input.userId,
        status,
        expires_at: new Date(expiresAtMs).toISOString(),
        interval_seconds: persisted.intervalSeconds,
      };
    });
  }

  private async finalizeApprovedLogin(
    serverUrl: string,
    tokens: {
      accessToken: string;
      refreshToken?: string;
      accessLevel?: LocalAdminAccessLevel;
      expiresAt?: string;
      user: { id: string; email?: string; name?: string };
    },
    fallbackAccessLevel: LocalAdminAccessLevel,
  ): Promise<LocalAdminLoginState> {
    const user = tokens.user;
    const profileId = computeProfileId(serverUrl, user.id);
    this.config.stateDb.upsertProfileAuth(profileId, serverUrl, user.id, {
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      accessLevel: tokens.accessLevel ?? fallbackAccessLevel,
      ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
      user,
    });
    this.config.stateDb.setActiveProfileId(profileId);
    this.clearPendingLogin();
    await this.config.syncLocalInstance();
    const settled: LocalAdminLoginState = {
      status: "approved",
      interval_seconds: null,
      auth: this.getAuthStatus(),
    };
    this.ctx.hostBus.emit("status:changed");
    void this.config.maybeAutoConnectRemote({ allowFullLogoutOnRevoked: false });
    return settled;
  }

  async loginPoll(): Promise<LocalAdminLoginState> {
    return this.config.exclusive(async () => {
      const pending = this.pendingLogin;
      if (!pending) {
        const auth = this.getAuthStatus();
        return {
          status: "none",
          interval_seconds: null,
          auth: auth.logged_in ? auth : null,
        };
      }
      if (pending.settled) return pending.settled;
      if (!Number.isFinite(pending.expiresAtMs) || pending.expiresAtMs <= Date.now()) {
        this.clearPendingLogin();
        return { status: "expired", interval_seconds: null, auth: null };
      }
      if (pending.kind === "handoff") {
        const handoff = await this.config.cloud.pollHandoffLoginStatus(pending.serverUrl, {
          loginToken: pending.loginToken,
          requestSecret: pending.requestSecret,
        });
        if (handoff.status === "pending_scan" || handoff.status === "pending_web_confirm") {
          return { status: "pending", interval_seconds: pending.intervalSeconds, auth: null };
        }
        if (handoff.status === "rejected") {
          this.clearPendingLogin();
          return { status: "denied", interval_seconds: null, auth: null };
        }
        if (handoff.status === "expired" || handoff.status === "consumed") {
          this.clearPendingLogin();
          return { status: "expired", interval_seconds: null, auth: null };
        }
        const tokens = await this.config.cloud.exchangeHandoffLogin(pending.serverUrl, {
          userId: pending.userId,
          loginToken: pending.loginToken,
          requestSecret: pending.requestSecret,
        });
        return this.finalizeApprovedLogin(pending.serverUrl, tokens, pending.accessLevel);
      }
      const result = await this.config.cloud.pollDeviceLogin(pending.serverUrl, pending.deviceCode);
      switch (result.status) {
        case "pending":
        case "slow_down": {
          const nextInterval =
            result.intervalSeconds ??
            (result.status === "slow_down"
              ? Math.min(60, Math.max(5, (pending.intervalSeconds || 5) + 5))
              : pending.intervalSeconds);
          if (nextInterval !== pending.intervalSeconds) {
            pending.intervalSeconds = nextInterval;
            const { settled: _settled, ...persisted } = pending;
            this.config.stateDb.setKv(PENDING_LOGIN_KV_KEY, persisted);
          }
          return { status: result.status, interval_seconds: pending.intervalSeconds, auth: null };
        }
        case "denied":
        case "expired": {
          this.clearPendingLogin();
          return { status: result.status, interval_seconds: null, auth: null };
        }
        case "approved": {
          return this.finalizeApprovedLogin(
            pending.serverUrl,
            result.tokens,
            pending.accessLevel,
          );
        }
      }
    });
  }

  async loginCancel(): Promise<{ cancelled: boolean }> {
    return this.config.exclusive(async () => {
      const hadPending = this.pendingLogin !== null;
      this.clearPendingLogin();
      this.abortLoginWatchers();
      if (hadPending) {
        this.ctx.hostBus.emit("status:changed");
      }
      return { cancelled: hadPending };
    });
  }

  async *watchLogin(signal: AbortSignal): AsyncIterable<LocalAdminLoginState> {
    const localAbort = new AbortController();
    const onParentAbort = () => localAbort.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    this.loginWatchAborts.add(localAbort);
    try {
      let last: string | null = null;
      while (!localAbort.signal.aborted) {
        const state = await this.loginPoll();
        if (localAbort.signal.aborted) return;
        if (state.status !== last) {
          last = state.status;
          yield state;
        }
        if (
          state.status === "approved" ||
          state.status === "denied" ||
          state.status === "expired" ||
          state.status === "none"
        ) {
          return;
        }
        await sleep((state.interval_seconds ?? 1) * 1000, localAbort.signal);
      }
    } finally {
      signal.removeEventListener("abort", onParentAbort);
      this.loginWatchAborts.delete(localAbort);
    }
  }

  async getAccessToken(input: { minValiditySeconds?: number }): Promise<LocalAdminAccessToken> {
    return this.config.exclusive(async () => {
      try {
        let profile = this.requireProfile();
        if (!profile.auth) {
          throw new MeshCallError("unauthenticated", "Not logged in", {
            retryable: false,
            details: { reason: "not_logged_in" },
          });
        }
        profile = await this.freshAuth(
          profile,
          Math.max(ACCESS_TOKEN_REFRESH_MARGIN_MS, (input.minValiditySeconds ?? 0) * 1000),
        );
        const auth = profile.auth!;
        return {
          access_token: auth.accessToken,
          access_level: auth.accessLevel,
          expires_at: auth.expiresAt ?? null,
          server_url: profile.serverUrl,
          user_id: profile.userId,
        };
      } catch (err) {
        throw classifyCloudError(err);
      }
    });
  }

  async logout(input: { unbind: boolean }): Promise<{ loggedOut: boolean; unbound: boolean }> {
    return this.config.exclusive(async () => {
      const initial = this.activeProfile();
      if (!initial) return { loggedOut: false, unbound: false };
      let profile: ProfileRecord = initial;
      await this.config.disconnectRemote();
      if (input.unbind && profile.auth && profile.binding) {
        const deviceId = profile.binding.deviceId;
        profile = await this.freshAuth(profile).catch(() => profile);
        const token = profile.auth?.accessToken;
        if (token) {
          await this.config.cloud
            .deleteDevice(profile.serverUrl, token, deviceId)
            .catch((error) =>
              this.config.log("warn", `device delete during logout failed: ${String(error)}`),
            );
        }
      }
      const auth = profile.auth;
      if (auth?.refreshToken) {
        await this.config.cloud
          .logoutToken(profile.serverUrl, auth.refreshToken, auth.accessToken)
          .catch(() => undefined);
      }
      let unbound = false;
      if (input.unbind) {
        unbound = this.config.stateDb.deleteProfile(profile.profileId);
      } else {
        this.config.stateDb.clearProfileAuth(profile.profileId);
        this.config.stateDb.setActiveProfileId(null);
      }
      this.clearPendingLogin();
      this.config.clearRouterToken();
      await this.config.syncLocalInstance();
      await this.config.syncLocalMcpServer();
      this.config.setOfflineConnection();
      return { loggedOut: true, unbound };
    });
  }
}

declare module "cordis" {
  interface Context {
    account: AccountService;
  }
}
