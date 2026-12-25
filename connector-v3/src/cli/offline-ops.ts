/**
 * Offline data-dir operations for `anywhere-cli` when no `serve` process is running (spec §1.8).
 *
 * Every mutating helper first verifies `connector.lock` is not held by a wedged Connector process
 * (throwing `ConnectorLockError` with `EXIT_LOCK_UNRESPONSIVE = 5` if so), and always closes its
 * SQLite handles in `finally`.
 */

import { InvalidArgumentError, MeshCallError } from "meshcall";

import { assertX25519PublicKey, EXIT_LOCK_UNRESPONSIVE } from "../common/caller.js";
import type { AppChannel } from "../common/channel.js";
import { resolveOnlineDeviceName } from "../common/device-name.js";
import {
  bareOriginControlFallback,
  computeProfileId,
  isPathWithinDir,
  isTempCwd,
  isWorktreeCwd,
  normalizeCliServerUrl,
  resolveDefaultCloudServerUrl,
  resolveScratchDir,
  resolveScratchWorkspacesDir,
} from "../common/paths.js";
import { CONNECTOR_VERSION } from "../common/version.js";
import type { DeviceMode } from "../contracts/timeline-types.js";
import { CloudClient, CloudHttpError } from "../host/cloud-client.js";
import {
  PENDING_LOGIN_KV_KEY,
  type PersistedPendingLogin,
} from "../host/connector-host.js";
import {
  AGENT_CATALOG,
  agentCanSignOut,
  agentSupportsArgs,
  baseArgsForAgent,
  defaultScratchDirsForAgent,
  agentAutoTitle,
  findCatalogAgent,
  scanAgents,
  type ProbeBinary,
} from "../runtime/agents/agent-catalog.js";
import {
  AgentConfigEngine,
  type AgentConfigApplyInput,
  type UpsertLocalProfileInput,
} from "../runtime/agent-config/index.js";
import type {
  LocalAdminAccessLevel,
  LocalAdminAuthStatus,
  LocalAdminLoginStart,
  LocalAdminLoginState,
} from "../services/local-admin-service.js";
import { CacheDb } from "../storage/cache-db.js";
import {
  ConnectorLockError,
  defaultIsConnectorProcess,
  defaultIsPidAlive,
  readLockFile,
} from "../storage/lock.js";
import { LogStore, type LogLevel, type LogListResult } from "../storage/log-store.js";
import {
  StateDb,
  type AgentConfigRecord,
  type AgyAppDataDir,
  type PairedClientRecord,
  type ProfileRecord,
} from "../storage/state-db.js";

export interface OfflineContext {
  dataDir: string;
  channel?: AppChannel;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  defaultServerUrl?: string;
  deviceName?: string;
  probeBinary?: ProbeBinary;
  isPidAlive?: (pid: number) => boolean;
  isConnectorProcess?: (pid: number) => Promise<boolean>;
}

export interface OfflineStatusResult {
  running: false;
  pid: number;
  connector_version: string;
  data_dir: string;
  logged_in: boolean;
  online: false;
  mode: DeviceMode | null;
  needs_enrollment_choice: boolean;
  active_profile_id: string | null;
  server_url: string | null;
  user: { id: string; email?: string; name?: string } | null;
  device_id: string | null;
  device_name: string | null;
  device_color: string | null;
  allow_mcp: boolean;
  allow_local_mcp: boolean;
  allow_cloud_mcp: boolean;
  mcp_url: string | null;
  e2e_public_key: string | null;
  connection: "offline";
  last_error: string | null;
  lock_unresponsive?: boolean;
  lock_pid?: number;
}

export interface OfflineAgentSettingsPatch {
  name?: string;
  command?: string | null;
  args?: string[] | null;
  env_set?: Record<string, string>;
  env_remove?: string[];
  scratch_dirs?: string[] | null;
  agy_app_data_dir?: AgyAppDataDir | null;
  auto_title?: boolean | null;
}

function failedPrecondition(reason: string, message: string): MeshCallError {
  return new MeshCallError("failed_precondition", message, {
    retryable: false,
    details: { reason },
  });
}

function assertClientPubKey(raw: string): string {
  return assertX25519PublicKey(raw, { field: "client_pub_key", reason: "invalid_pub_key" });
}

/** Checks whether `connector.lock` is held by a live but unresponsive Connector process. */
export async function checkWedgedLock(ctx: OfflineContext): Promise<{ pid: number } | null> {
  const lock = readLockFile(ctx.dataDir);
  if (!lock) return null;
  const isAlive = ctx.isPidAlive ?? defaultIsPidAlive;
  if (!isAlive(lock.pid)) return null;
  const isConn = ctx.isConnectorProcess ?? defaultIsConnectorProcess;
  if (await isConn(lock.pid)) {
    return { pid: lock.pid };
  }
  return null;
}

export async function assertNotWedged(ctx: OfflineContext): Promise<void> {
  const wedged = await checkWedgedLock(ctx);
  if (wedged) {
    throw new ConnectorLockError({
      code: "lock_held_unresponsive",
      exitCode: EXIT_LOCK_UNRESPONSIVE,
      message: `A Connector process (pid ${wedged.pid}) holds ${ctx.dataDir}/connector.lock but LocalAdmin is unresponsive`,
      dataDir: ctx.dataDir,
      pid: wedged.pid,
    });
  }
}

function withStateDb<T>(dataDir: string, fn: (db: StateDb) => T): T {
  const db = new StateDb(dataDir);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function withStateDbAsync<T>(dataDir: string, fn: (db: StateDb) => Promise<T>): Promise<T> {
  const db = new StateDb(dataDir);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

function activeProfileOf(db: StateDb): ProfileRecord | null {
  const id = db.getActiveProfileId();
  return id ? db.getProfile(id) : null;
}

function authStatusOf(db: StateDb): LocalAdminAuthStatus {
  const profile = activeProfileOf(db);
  const pending = db.getKv<PersistedPendingLogin>(PENDING_LOGIN_KV_KEY);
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
      pending && pending.kind !== "handoff" && typeof pending.expiresAtMs === "number" && pending.expiresAtMs > Date.now()
        ? {
            server_url: pending.serverUrl,
            user_code: pending.userCode,
            verification_uri: pending.verificationUri,
            verification_uri_complete: pending.verificationUriComplete,
            access_level: pending.accessLevel,
            expires_at: new Date(pending.expiresAtMs).toISOString(),
          }
        : null,
  };
}

function toClientInfo(record: PairedClientRecord) {
  return {
    client_pub_key: record.clientPubKey,
    client_label: record.clientLabel,
    platform: record.platform,
    paired_at: record.pairedAt,
    last_seen_at: record.lastSeenAt,
  };
}

function createCloud(ctx: OfflineContext): CloudClient {
  return new CloudClient({ ...(ctx.fetchImpl ? { fetchImpl: ctx.fetchImpl } : {}) });
}

// ── status ───────────────────────────────────────────────────────────────────────────────────────────────────────

export async function offlineStatus(ctx: OfflineContext): Promise<OfflineStatusResult> {
  const wedged = await checkWedgedLock(ctx);
  return withStateDb(ctx.dataDir, (db) => {
    const profile = activeProfileOf(db);
    const binding = profile?.binding ?? null;
    return {
      running: false,
      pid: 0,
      connector_version: CONNECTOR_VERSION,
      data_dir: ctx.dataDir,
      logged_in: Boolean(profile?.auth),
      online: false,
      mode: binding?.mode ?? null,
      needs_enrollment_choice: Boolean(profile?.auth) && !binding,
      active_profile_id: profile?.profileId ?? null,
      server_url: profile?.serverUrl ?? null,
      user: profile?.auth
        ? {
            id: profile.userId,
            ...(profile.auth.user.email ? { email: profile.auth.user.email } : {}),
            ...(profile.auth.user.name ? { name: profile.auth.user.name } : {}),
          }
        : null,
      device_id: binding?.deviceId ?? null,
      device_name: db.getSettings().deviceName ?? binding?.deviceName ?? null,
      device_color: db.getSettings().deviceColor,
      allow_mcp: db.getEffectiveAllowMcp(binding),
      allow_local_mcp: db.getEffectiveAllowLocalMcp(binding),
      allow_cloud_mcp: db.getEffectiveAllowCloudMcp(binding),
      mcp_url: null,
      e2e_public_key: binding?.e2ePublicKey ?? null,
      connection: "offline",
      last_error: wedged ? `Connector process ${wedged.pid} holds lock but LocalAdmin is unresponsive` : null,
      ...(wedged ? { lock_unresponsive: true, lock_pid: wedged.pid } : {}),
    };
  });
}

// ── login / logout ───────────────────────────────────────────────────────────────────────────────────────────────

export async function offlineLoginStatus(ctx: OfflineContext): Promise<LocalAdminAuthStatus> {
  return withStateDb(ctx.dataDir, (db) => authStatusOf(db));
}

export async function offlineLoginStart(
  ctx: OfflineContext,
  input: { serverUrl?: string; accessLevel?: LocalAdminAccessLevel },
): Promise<LocalAdminLoginStart> {
  await assertNotWedged(ctx);
  const accessLevel: LocalAdminAccessLevel = input.accessLevel ?? "device";
  const env = ctx.env ?? process.env;
  return withStateDbAsync(ctx.dataDir, async (db) => {
    const rawServer =
      input.serverUrl !== undefined
        ? input.serverUrl
        : (activeProfileOf(db)?.serverUrl ||
            ctx.defaultServerUrl ||
            env.AA_SERVER_URL?.trim() ||
            resolveDefaultCloudServerUrl({
              ...(ctx.channel !== undefined ? { channel: ctx.channel } : {}),
              env,
            }));
    let serverUrl = normalizeCliServerUrl(rawServer);
    if (serverUrl === "") {
      throw new InvalidArgumentError("server_url is required (pass --server or set AA_SERVER_URL)", {
        details: { field: "server_url", reason: "server_url_required" },
      });
    }
    if (!/^https?:\/\//iu.test(serverUrl)) {
      throw new InvalidArgumentError("server_url must be an http(s) URL", {
        details: { field: "server_url", reason: "invalid_server_url" },
      });
    }
    const cloud = createCloud(ctx);
    const clientName = resolveOnlineDeviceName({
      localDeviceName: db.getSettings().deviceName,
      optionDeviceName: ctx.deviceName,
      bindingDeviceName: activeProfileOf(db)?.binding?.deviceName,
    });
    let started;
    try {
      started = await cloud.startDeviceLogin(serverUrl, {
        accessLevel,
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
        started = await cloud.startDeviceLogin(fallbackUrl, {
          accessLevel,
          clientName,
        });
        serverUrl = fallbackUrl;
      } else {
        throw err;
      }
    }
    const persisted: PersistedPendingLogin = {
      serverUrl,
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      verificationUri: started.verificationUri,
      verificationUriComplete: started.verificationUriComplete ?? null,
      accessLevel,
      expiresAtMs: Date.parse(started.expiresAt),
      intervalSeconds: started.intervalSeconds,
    };
    db.setKv(PENDING_LOGIN_KV_KEY, persisted);
    return {
      server_url: serverUrl,
      user_code: started.userCode,
      verification_uri: started.verificationUri,
      verification_uri_complete: started.verificationUriComplete ?? null,
      access_level: accessLevel,
      expires_at: started.expiresAt,
      interval_seconds: started.intervalSeconds,
    };
  });
}

export async function offlineLoginPoll(ctx: OfflineContext): Promise<LocalAdminLoginState> {
  await assertNotWedged(ctx);
  return withStateDbAsync(ctx.dataDir, async (db) => {
    const pending = db.getKv<PersistedPendingLogin>(PENDING_LOGIN_KV_KEY);
    if (!pending) {
      const auth = authStatusOf(db);
      return { status: "none", interval_seconds: null, auth: auth.logged_in ? auth : null };
    }
    if (pending.expiresAtMs <= Date.now()) {
      db.setKv(PENDING_LOGIN_KV_KEY, null);
      return { status: "expired", interval_seconds: null, auth: null };
    }
    const cloud = createCloud(ctx);
    if (pending.kind === "handoff") {
      const handoff = await cloud.pollHandoffLoginStatus(pending.serverUrl, {
        loginToken: pending.loginToken,
        requestSecret: pending.requestSecret,
      });
      if (handoff.status === "pending_scan" || handoff.status === "pending_web_confirm") {
        return { status: "pending", interval_seconds: pending.intervalSeconds, auth: null };
      }
      if (handoff.status === "rejected") {
        db.setKv(PENDING_LOGIN_KV_KEY, null);
        return { status: "denied", interval_seconds: null, auth: null };
      }
      if (handoff.status === "expired" || handoff.status === "consumed") {
        db.setKv(PENDING_LOGIN_KV_KEY, null);
        return { status: "expired", interval_seconds: null, auth: null };
      }
      const tokens = await cloud.exchangeHandoffLogin(pending.serverUrl, {
        userId: pending.userId,
        loginToken: pending.loginToken,
        requestSecret: pending.requestSecret,
      });
      const user = tokens.user;
      const profileId = computeProfileId(pending.serverUrl, user.id);
      db.upsertProfileAuth(profileId, pending.serverUrl, user.id, {
        accessToken: tokens.accessToken,
        ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
        accessLevel: tokens.accessLevel ?? pending.accessLevel,
        ...(tokens.expiresAt ? { expiresAt: tokens.expiresAt } : {}),
        user,
      });
      db.setActiveProfileId(profileId);
      db.setKv(PENDING_LOGIN_KV_KEY, null);
      return { status: "approved", interval_seconds: null, auth: authStatusOf(db) };
    }
    const result = await cloud.pollDeviceLogin(pending.serverUrl, pending.deviceCode);
    switch (result.status) {
      case "pending":
      case "slow_down": {
        const nextInterval = result.intervalSeconds ?? pending.intervalSeconds;
        if (nextInterval !== pending.intervalSeconds) {
          db.setKv(PENDING_LOGIN_KV_KEY, { ...pending, intervalSeconds: nextInterval });
        }
        return { status: result.status, interval_seconds: nextInterval, auth: null };
      }
      case "denied":
      case "expired": {
        db.setKv(PENDING_LOGIN_KV_KEY, null);
        return { status: result.status, interval_seconds: null, auth: null };
      }
      case "approved": {
        const user = result.tokens.user;
        const profileId = computeProfileId(pending.serverUrl, user.id);
        db.upsertProfileAuth(profileId, pending.serverUrl, user.id, {
          accessToken: result.tokens.accessToken,
          ...(result.tokens.refreshToken ? { refreshToken: result.tokens.refreshToken } : {}),
          accessLevel: result.tokens.accessLevel ?? pending.accessLevel,
          ...(result.tokens.expiresAt ? { expiresAt: result.tokens.expiresAt } : {}),
          user,
        });
        db.setActiveProfileId(profileId);
        db.setKv(PENDING_LOGIN_KV_KEY, null);
        return { status: "approved", interval_seconds: null, auth: authStatusOf(db) };
      }
    }
  });
}

export async function offlineLogout(
  ctx: OfflineContext,
  input: { unbind: boolean },
): Promise<{ logged_out: boolean; unbound: boolean }> {
  await assertNotWedged(ctx);
  return withStateDbAsync(ctx.dataDir, async (db) => {
    const profile = activeProfileOf(db);
    db.setKv(PENDING_LOGIN_KV_KEY, null);
    if (!profile) return { logged_out: false, unbound: false };
    const cloud = createCloud(ctx);
    const auth = profile.auth;
    let unbound = false;
    if (input.unbind) {
      if (auth && profile.binding) {
        await cloud.deleteDevice(profile.serverUrl, auth.accessToken, profile.binding.deviceId).catch(() => undefined);
      }
    }
    if (auth?.refreshToken) {
      await cloud.logoutToken(profile.serverUrl, auth.refreshToken, auth.accessToken).catch(() => undefined);
    }
    if (input.unbind) {
      unbound = db.deleteProfile(profile.profileId);
    } else {
      db.clearProfileAuth(profile.profileId);
      db.setActiveProfileId(null);
    }
    return { logged_out: true, unbound };
  });
}

// ── mode / mcp ───────────────────────────────────────────────────────────────────────────────────────────────────

export async function offlineMode(
  ctx: OfflineContext,
  nextMode?: DeviceMode,
): Promise<{
  mode: DeviceMode | null;
  allow_mcp: boolean;
  allow_local_mcp: boolean;
  allow_cloud_mcp: boolean;
  device_id: string | null;
}> {
  if (nextMode !== undefined) await assertNotWedged(ctx);
  return withStateDbAsync(ctx.dataDir, async (db) => {
    const profile = activeProfileOf(db);
    if (nextMode === undefined) {
      const binding = profile?.binding ?? null;
      return {
        mode: binding?.mode ?? null,
        allow_mcp: db.getEffectiveAllowMcp(binding),
        allow_local_mcp: db.getEffectiveAllowLocalMcp(binding),
        allow_cloud_mcp: db.getEffectiveAllowCloudMcp(binding),
        device_id: binding?.deviceId ?? null,
      };
    }
    if (!profile?.binding) {
      throw failedPrecondition("not_enrolled", "Profile has no enrollment yet; enroll via 'anywhere-cli online --mode <encrypted|normal>'");
    }
    const binding = profile.binding;
    const allowLocalMcp =
      nextMode === "encrypted"
        ? false
        : binding.mode === "encrypted"
          ? true
          : db.getEffectiveAllowLocalMcp(binding);
    const allowCloudMcp =
      nextMode === "encrypted"
        ? false
        : binding.mode === "encrypted"
          ? true
          : db.getEffectiveAllowCloudMcp(binding);
    const allowMcp = allowLocalMcp || allowCloudMcp;
    if (
      binding.mode !== nextMode ||
      binding.allowMcp !== allowMcp ||
      binding.allowLocalMcp !== allowLocalMcp ||
      binding.allowCloudMcp !== allowCloudMcp
    ) {
      db.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
        ...binding,
        mode: nextMode,
        allowMcp,
        allowLocalMcp,
        allowCloudMcp,
      });
      if (nextMode === "normal") {
        db.updateSettings({ allowLocalMcp, allowMcp: allowLocalMcp });
      }
      if (profile.auth) {
        const cloud = createCloud(ctx);
        await cloud
          .updateDevice(profile.serverUrl, profile.auth.accessToken, binding.deviceId, {
            modeHint: nextMode,
            ...(nextMode === "encrypted" ? { e2ePublicKeyHint: binding.e2ePublicKey } : {}),
          })
          .catch(() => undefined);
      }
    }
    return {
      mode: nextMode,
      allow_mcp: allowMcp,
      allow_local_mcp: allowLocalMcp,
      allow_cloud_mcp: allowCloudMcp,
      device_id: binding.deviceId,
    };
  });
}

export async function offlineMcp(
  ctx: OfflineContext,
  allow?: boolean,
  scope: "all" | "local" | "cloud" = "all",
): Promise<{
  allow_mcp: boolean;
  allow_local_mcp: boolean;
  allow_cloud_mcp: boolean;
  mode: DeviceMode | null;
  mcp_url: string | null;
}> {
  if (allow !== undefined) await assertNotWedged(ctx);
  return withStateDb(ctx.dataDir, (db) => {
    const profile = activeProfileOf(db);
    const binding = profile?.binding ?? null;
    if (allow === undefined) {
      return {
        allow_mcp: db.getEffectiveAllowMcp(binding),
        allow_local_mcp: db.getEffectiveAllowLocalMcp(binding),
        allow_cloud_mcp: db.getEffectiveAllowCloudMcp(binding),
        mode: binding?.mode ?? null,
        mcp_url: null,
      };
    }
    const touchLocal = scope === "all" || scope === "local";
    const touchCloud = scope === "cloud" || (scope === "all" && binding?.mode === "normal");
    if (scope === "cloud" && allow) {
      if (!binding) {
        throw failedPrecondition("not_enrolled", "Enable remote access before allowing Cloud MCP");
      }
      if (binding.mode === "encrypted") {
        throw failedPrecondition(
          "cloud_mcp_forbidden_in_encrypted_mode",
          "Cloud MCP is disabled in end-to-end encrypted mode",
        );
      }
    }
    const nextLocal = touchLocal ? allow : db.getEffectiveAllowLocalMcp(binding);
    const nextCloud =
      binding?.mode === "normal"
        ? touchCloud
          ? allow
          : db.getEffectiveAllowCloudMcp(binding)
        : false;
    const nextCombined = nextLocal || nextCloud;
    if (profile && binding) {
      db.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
        ...binding,
        allowMcp: nextCombined,
        allowLocalMcp: nextLocal,
        allowCloudMcp: nextCloud,
      });
    }
    if (touchLocal) {
      db.updateSettings({ allowLocalMcp: nextLocal, allowMcp: nextLocal });
    }
    return {
      allow_mcp: nextCombined,
      allow_local_mcp: nextLocal,
      allow_cloud_mcp: nextCloud,
      mode: binding?.mode ?? null,
      mcp_url: null,
    };
  });
}

// ── clients ──────────────────────────────────────────────────────────────────────────────────────────────────────

export async function offlineListClients(ctx: OfflineContext) {
  return withStateDb(ctx.dataDir, (db) => {
    const profile = activeProfileOf(db);
    if (!profile) return { profile_id: null as string | null, clients: [] as ReturnType<typeof toClientInfo>[] };
    return {
      profile_id: profile.profileId,
      clients: db.listPairedClients(profile.profileId).map(toClientInfo),
    };
  });
}

export async function offlineAddClient(
  ctx: OfflineContext,
  input: { clientPubKey: string; clientLabel: string; platform?: string },
) {
  await assertNotWedged(ctx);
  const pubKey = assertClientPubKey(input.clientPubKey);
  const label = input.clientLabel.trim();
  if (!label) {
    throw new InvalidArgumentError("client_label must not be empty", {
      details: { field: "client_label", reason: "invalid_client_label" },
    });
  }
  return withStateDb(ctx.dataDir, (db) => {
    const profile = activeProfileOf(db);
    if (!profile) {
      throw failedPrecondition("no_active_profile", "No active profile (log in first)");
    }
    const record = db.upsertPairedClient({
      profileId: profile.profileId,
      clientPubKey: pubKey,
      clientLabel: label,
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
    return toClientInfo(record);
  });
}

export async function offlineRevokeClient(ctx: OfflineContext, clientPubKey: string) {
  await assertNotWedged(ctx);
  return withStateDb(ctx.dataDir, (db) => {
    const profile = activeProfileOf(db);
    if (!profile) {
      throw failedPrecondition("no_active_profile", "No active profile (log in first)");
    }
    return {
      client_pub_key: clientPubKey,
      revoked: db.revokePairedClient(profile.profileId, clientPubKey),
    };
  });
}

// ── agents (offline list & settings) ─────────────────────────────────────────────────────────────────────────────

function effectiveCustomAgent(db: StateDb, agentId: string) {
  if (findCatalogAgent(AGENT_CATALOG, agentId) !== undefined) return null;
  return db.getCustomAgent(agentId);
}

function agentSettingsView(db: StateDb, agentId: string) {
  const custom = effectiveCustomAgent(db, agentId);
  if (custom) {
    return {
      agent_id: agentId,
      kind: "custom" as const,
      name: custom.name,
      protocol: custom.protocol,
      enabled: custom.enabled,
      command: custom.command,
      args: custom.args,
      supports_args: true,
      base_args: [] as string[],
      env_keys: Object.keys(custom.env).sort(),
      scratch_dirs: [...custom.scratchDirs],
      default_scratch_dirs: [] as string[],
      agy_app_data_dir: null as AgyAppDataDir | null,
      updated_at: custom.updatedAt,
    };
  }
  const catalogAgent = findCatalogAgent(AGENT_CATALOG, agentId);
  if (!catalogAgent) {
    throw new MeshCallError("not_found", `Unknown agent: ${agentId}`, {
      retryable: false,
      details: { reason: "agent_not_found", agent_id: agentId },
    });
  }
  const config = db.getAgentConfig(agentId);
  const defaults = defaultScratchDirsForAgent(AGENT_CATALOG, agentId);
  const supportsArgs = agentSupportsArgs(AGENT_CATALOG, agentId, null);
  return {
    agent_id: agentId,
    kind: "builtin" as const,
    name: catalogAgent.name,
    protocol: catalogAgent.protocol,
    enabled: config?.enabled ?? false,
    command: config?.command ?? null,
    args: supportsArgs ? (config?.args ?? null) : null,
    supports_args: supportsArgs,
    base_args: baseArgsForAgent(AGENT_CATALOG, agentId, null),
    env_keys: Object.keys(config?.env ?? {}).sort(),
    scratch_dirs: config && config.scratchDirs !== null ? [...config.scratchDirs] : defaults,
    default_scratch_dirs: defaults,
    agy_app_data_dir: agentId === "antigravity" ? (config?.agyAppDataDir ?? "antigravity-cli") : null,
    auto_title: agentAutoTitle(catalogAgent, config),
    updated_at: config?.updatedAt ?? null,
  };
}

export async function offlineListAgents(ctx: OfflineContext, forceRefresh = false) {
  const db = new StateDb(ctx.dataDir);
  const cacheDb = new CacheDb(ctx.dataDir);
  const agentConfig = new AgentConfigEngine({ dataDir: ctx.dataDir, ...(ctx.env ? { env: ctx.env } : {}) });
  try {
    const catalogIds = new Set(AGENT_CATALOG.map((a) => a.id));
    const customAgents = db.listCustomAgents().filter((a) => !catalogIds.has(a.agentId));
    const agentConfigs = new Map<string, Pick<AgentConfigRecord, "command" | "args" | "env">>();
    for (const agent of AGENT_CATALOG) {
      const cfg = db.getAgentConfig(agent.id);
      if (cfg) agentConfigs.set(agent.id, { command: cfg.command, args: cfg.args, env: cfg.env });
    }
    const scan = await scanAgents({
      catalog: AGENT_CATALOG,
      customAgents,
      cacheDb,
      forceRefresh,
      ...(agentConfigs.size > 0 ? { agentConfigs } : {}),
      env: ctx.env ?? process.env,
      ...(ctx.probeBinary ? { probeBinary: ctx.probeBinary } : {}),
    });
    const scanMap = new Map(scan.map((e) => [e.agent_id, e]));
    const ids = [...AGENT_CATALOG.map((a) => a.id), ...customAgents.map((a) => a.agentId)];
    const agents = ids.map((id) => {
      const custom = effectiveCustomAgent(db, id);
      const catalog = findCatalogAgent(AGENT_CATALOG, id);
      const cfg = db.getAgentConfig(id);
      const entry = scanMap.get(id);
      const providerId =
        agentConfig.backups.getManagedState(id)?.profileId ?? agentConfig.legacyCurrentId(id) ?? null;
      const installed = entry?.installed ?? false;
      const customized = Boolean(
        !custom &&
          cfg &&
          (cfg.command !== null ||
            (agentSupportsArgs(AGENT_CATALOG, id, null) && cfg.args !== null && cfg.args.length > 0) ||
            (cfg.env !== null && Object.keys(cfg.env).length > 0)),
      );
      return {
        agent_id: id,
        name: custom?.name ?? catalog?.name ?? id,
        kind: custom ? ("custom" as const) : ("builtin" as const),
        protocol: custom?.protocol ?? catalog?.protocol ?? ("acp" as const),
        enabled: custom ? custom.enabled : (cfg?.enabled ?? false),
        status: "disabled" as const,
        sleeping: false,
        restart_required: false,
        protocol_version: null,
        last_error: null,
        provider_id: providerId,
        installed,
        program: entry?.program ?? null,
        missing: entry?.missing ?? null,
        version: entry?.version ?? null,
        website: entry?.website ?? null,
        login: entry?.login ?? null,
        install_methods: entry?.install_methods ?? [],
        customized,
        can_sign_out: installed && agentCanSignOut(AGENT_CATALOG, id),
        agy_app_data_dir: !custom && id === "antigravity" ? (cfg?.agyAppDataDir ?? "antigravity-cli") : null,
        auto_title: agentAutoTitle(catalog, cfg),
      };
    });
    return { agents };
  } finally {
    cacheDb.close();
    db.close();
  }
}

export async function offlineSwitchProvider(
  ctx: OfflineContext,
  agentId: string,
  providerId: string | null,
) {
  await assertNotWedged(ctx);
  const engine = new AgentConfigEngine({ dataDir: ctx.dataDir, ...(ctx.env ? { env: ctx.env } : {}) });
  const cacheDb = new CacheDb(ctx.dataDir);
  try {
    const switched = engine.legacySwitchProvider(agentId, providerId);
    cacheDb.invalidateSubscriptionUsage(agentId);
    cacheDb.invalidateAgentCaps(agentId);
    return {
      agent_id: agentId,
      provider_id: switched.providerId,
      restart_required: false,
      restarted: false,
    };
  } finally {
    cacheDb.close();
  }
}

// ── Native Agent Config & Local Profile offline operations ──────────────────────────────────────────────────────

function createOfflineAgentConfigEngine(ctx: OfflineContext): AgentConfigEngine {
  return new AgentConfigEngine({
    dataDir: ctx.dataDir,
    ...(ctx.env ? { env: ctx.env } : {}),
  });
}

export async function offlineListAgentConfigs(ctx: OfflineContext, agentIds?: readonly string[]) {
  const engine = createOfflineAgentConfigEngine(ctx);
  return { configs: engine.listConfigs(agentIds) };
}

export async function offlineInspectAgentConfig(ctx: OfflineContext, agentId: string) {
  const engine = createOfflineAgentConfigEngine(ctx);
  return engine.inspect(agentId);
}

export async function offlineDiffAgentConfig(
  ctx: OfflineContext,
  agentId: string,
  input: AgentConfigApplyInput,
) {
  const engine = createOfflineAgentConfigEngine(ctx);
  return engine.diff(agentId, input);
}

export async function offlineApplyAgentConfig(
  ctx: OfflineContext,
  agentId: string,
  input: AgentConfigApplyInput,
  options: { skipOfficialAuth?: boolean } = {},
) {
  await assertNotWedged(ctx);
  const engine = createOfflineAgentConfigEngine(ctx);
  if (agentId.trim().toLowerCase() === "all") {
    return engine.applyAll(input, options);
  }
  return engine.apply(agentId, input);
}

export async function offlineRestoreAgentConfig(ctx: OfflineContext, agentId: string) {
  await assertNotWedged(ctx);
  const engine = createOfflineAgentConfigEngine(ctx);
  if (agentId.trim().toLowerCase() === "all") {
    const results = engine.restoreAll();
    return {
      agent_id: "all",
      restored: true,
      had_backup: results.some((r) => r.had_backup),
      files_restored: results.flatMap((r) => r.files_restored),
      inspection: null,
      results,
    };
  }
  return engine.restore(agentId);
}

export async function offlineListLocalProfiles(ctx: OfflineContext) {
  const engine = createOfflineAgentConfigEngine(ctx);
  return { profiles: engine.listLocalProfiles() };
}

export async function offlineShowLocalProfile(ctx: OfflineContext, idOrName: string) {
  const engine = createOfflineAgentConfigEngine(ctx);
  return engine.getLocalProfileSummary(idOrName) ?? null;
}

export async function offlineUpsertLocalProfile(ctx: OfflineContext, input: UpsertLocalProfileInput) {
  await assertNotWedged(ctx);
  const engine = createOfflineAgentConfigEngine(ctx);
  return engine.upsertLocalProfile(input);
}

export async function offlineDeleteLocalProfile(ctx: OfflineContext, idOrName: string) {
  await assertNotWedged(ctx);
  const engine = createOfflineAgentConfigEngine(ctx);
  const res = engine.deleteLocalProfile(idOrName);
  return { profile_id: res.id ?? idOrName, removed: res.removed };
}

export async function offlineAgentSettings(
  ctx: OfflineContext,
  agentId: string,
  patch?: OfflineAgentSettingsPatch,
) {
  if (patch && Object.keys(patch).length > 0) {
    await assertNotWedged(ctx);
  }
  const db = new StateDb(ctx.dataDir);
  const cacheDb = new CacheDb(ctx.dataDir);
  try {
    if (!patch || Object.keys(patch).length === 0) {
      return agentSettingsView(db, agentId);
    }
    const custom = effectiveCustomAgent(db, agentId);
    const catalog = findCatalogAgent(AGENT_CATALOG, agentId);
    if (!custom && !catalog) {
      throw new MeshCallError("not_found", `Unknown agent: ${agentId}`, {
        retryable: false,
        details: { reason: "agent_not_found", agent_id: agentId },
      });
    }
    if (!agentSupportsArgs(AGENT_CATALOG, agentId, custom) && patch.args !== undefined && patch.args !== null && patch.args.length > 0) {
      throw new InvalidArgumentError(`${agentId} does not support custom CLI arguments`, {
        details: { reason: "args_unsupported" },
      });
    }
    if (patch.agy_app_data_dir !== undefined && patch.agy_app_data_dir !== null && agentId !== "antigravity") {
      throw new InvalidArgumentError(`${agentId} does not support agy_app_data_dir`, {
        details: { reason: "agy_app_data_dir_unsupported" },
      });
    }
    if (patch.auto_title !== undefined && agentAutoTitle(catalog, null) === undefined) {
      throw new InvalidArgumentError(`${agentId} does not support auto_title`, {
        details: { reason: "auto_title_unsupported" },
      });
    }
    let normalizedScratchDirs: string[] | null | undefined = undefined;
    if (patch.scratch_dirs !== undefined) {
      if (patch.scratch_dirs === null) {
        normalizedScratchDirs = null;
      } else {
        const deduped: string[] = [];
        for (const raw of patch.scratch_dirs) {
          if (!raw.trim()) continue;
          let resolved: string;
          try {
            resolved = resolveScratchDir(raw);
          } catch (err) {
            throw new InvalidArgumentError(
              err instanceof Error ? err.message : "Invalid scratch directory",
              { details: { reason: "scratch_dir_too_broad" } },
            );
          }
          if (!deduped.includes(resolved)) deduped.push(resolved);
        }
        normalizedScratchDirs = deduped;
      }
    }
    const touchesEnv = patch.env_set !== undefined || patch.env_remove !== undefined;
    const mergeEnv = (current: Record<string, string> | null | undefined): Record<string, string> => {
      const next = { ...(current ?? {}), ...(patch.env_set ?? {}) };
      for (const key of patch.env_remove ?? []) delete next[key];
      return next;
    };
    if (custom) {
      if (patch.command === null) {
        throw new InvalidArgumentError("a custom agent needs a command", {
          details: { reason: "command_required" },
        });
      }
      db.upsertCustomAgent({
        agentId: custom.agentId,
        name: patch.name ?? custom.name,
        protocol: custom.protocol,
        command: patch.command ?? custom.command,
        args: patch.args === undefined ? custom.args : (patch.args ?? []),
        env: touchesEnv ? mergeEnv(custom.env) : custom.env,
        scratchDirs: normalizedScratchDirs === undefined ? custom.scratchDirs : (normalizedScratchDirs ?? []),
        enabled: custom.enabled,
      });
    } else {
      const existing = db.getAgentConfig(agentId);
      db.upsertAgentConfig(agentId, {
        ...(patch.command !== undefined ? { command: patch.command } : {}),
        ...(patch.args !== undefined ? { args: patch.args } : {}),
        ...(touchesEnv ? { env: mergeEnv(existing?.env) } : {}),
        ...(normalizedScratchDirs !== undefined ? { scratchDirs: normalizedScratchDirs } : {}),
        ...(patch.agy_app_data_dir !== undefined ? { agyAppDataDir: patch.agy_app_data_dir } : {}),
        ...(patch.auto_title !== undefined ? { autoTitle: patch.auto_title } : {}),
      });
    }
    if (normalizedScratchDirs !== undefined) {
      const scratchRoot = resolveScratchWorkspacesDir(ctx.dataDir);
      const allScratchDirs = new Set<string>();
      for (const a of AGENT_CATALOG) {
        const cfg = db.getAgentConfig(a.id);
        const dirs = cfg && cfg.scratchDirs !== null ? cfg.scratchDirs : defaultScratchDirsForAgent(AGENT_CATALOG, a.id);
        for (const dir of dirs) allScratchDirs.add(dir);
      }
      const catalogIds = new Set(AGENT_CATALOG.map((a) => a.id));
      for (const c of db.listCustomAgents()) {
        if (catalogIds.has(c.agentId)) continue;
        for (const dir of c.scratchDirs) allScratchDirs.add(dir);
      }
      const dirs = [...allScratchDirs];
      db.pruneAutoProjectsMatching(
        (cwd) =>
          isPathWithinDir(cwd, scratchRoot) ||
          isTempCwd(cwd) ||
          isWorktreeCwd(cwd) ||
          dirs.some((dir) => isPathWithinDir(cwd, dir)),
      );
    }
    const launchChanged = patch.command !== undefined || patch.args !== undefined || touchesEnv;
    if (touchesEnv) cacheDb.invalidateSubscriptionUsage(agentId);
    if (launchChanged) {
      cacheDb.invalidateAgentCaps(agentId);
      cacheDb.invalidateAgentsScan();
    }
    return {
      settings: agentSettingsView(db, agentId),
      restart_required: false,
      restarted: false,
    };
  } finally {
    cacheDb.close();
    db.close();
  }
}

// ── logs & cache ─────────────────────────────────────────────────────────────────────────────────────────────────

export function offlineLogs(
  ctx: OfflineContext,
  options: { lines?: number; level?: LogLevel; source?: string },
): LogListResult {
  return LogStore.readOffline(ctx.dataDir, {
    limit: options.lines ?? 100,
    ...(options.level ? { min_level: options.level } : {}),
    ...(options.source ? { source: options.source } : {}),
  });
}

export async function offlineClearCache(ctx: OfflineContext): Promise<{ cleared: true }> {
  await assertNotWedged(ctx);
  const cacheDb = new CacheDb(ctx.dataDir);
  try {
    cacheDb.clearAll();
    return { cleared: true };
  } finally {
    cacheDb.close();
  }
}
