/**
 * Durable SQLite store (`<dataDir>/state.db`, `0o600`, WAL, `foreign_keys = ON`, `busy_timeout = 5000`)
 * for authoritative, non-reconstructible Connector state: device identity, cloud profiles & E2EE
 * keys, paired clients (cloud + LAN), LAN peers, projects, session metadata/sidecars, agent configs,
 * and provider bindings. Reconstructible caches live separately in `cache-db.ts`.
 *
 * Invariants:
 * - SSOT content barrier: `session_sidecar_items` is strictly metadata-only; `assertNoForbiddenSidecarKeys`
 *   throws `RangeError` on `text`/`content`/`output`/`diff`/`body`/`messages`/`tool_output`/`tool_input`.
 * - Forward-version safety: refuses startup when `PRAGMA user_version > STATE_SCHEMA_VERSION`;
 *   older schemas evolve via idempotent `PRAGMA table_info` + `ALTER TABLE ADD COLUMN`.
 * - `allowMcp` legacy flag stays synchronized with `allowLocalMcp` / `allowCloudMcp`.
 *
 * Gotchas:
 * - Keep new columns nullable or defaulted so older binaries and rolling upgrades remain safe.
 * - One-time `migration:windows_project_paths` normalizes Windows drive paths inside a transaction.
 */
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

import { midpoint } from "../common/fractional-index.js";
import {
  applySlotPreservingOrder,
  mergeSidebarOrderPartition,
  migrateSidebarOrderDeviceId,
  normalizeSidebarOrderState,
  SIDEBAR_ORDER_PARTITION_NAMES,
  type SidebarOrderState,
} from "../common/sidebar-order.js";
import {
  COMPACT_DEGENERATE_SORT_KEYS_MIGRATION,
  MAX_SORT_KEY_LENGTH,
  REPAIR_TAIL_PROJECT_SORT_KEYS_MIGRATION,
  REPAIR_TAIL_SORT_KEYS_MIGRATION,
  canonicalSessionGroupCwd,
  compactDegenerateSortKeyPartitions,
  computeChronologicalProjectSortKey,
  computeChronologicalSessionSortKey,
  rebalanceProjectPartition,
  rebalanceSessionPartition,
  repairDegenerateTailProjectSortKeys,
  repairDegenerateTailSessionSortKeys,
} from "./session-sort-keys.js";
import { DEFAULT_PROXY_CONFIG, normalizeProxyConfig, type ProxyConfig } from "../common/network-proxy.js";
import { generateX25519KeypairSync } from "../runtime/lan/crypto.js";
import {
  normalizeLanSettings,
  type LanClientIdentity,
  type LanEndpointSpec,
  type LanIdentity,
  type LanPairedClientRecord,
  type LanPeerRecord,
  type LanSettings,
} from "../runtime/lan/types.js";
import {
  ensureSecureDirSync,
  normalizeProjectCwd,
  setSecureFileModeSync,
} from "../common/paths.js";
import { installSqliteWarningFilter } from "../common/warnings.js";
import type {
  DeviceMode,
  ProjectRecord,
  SessionLayout,
  SortMode,
  WorkbenchSessionMeta,
} from "../contracts/timeline-types.js";

installSqliteWarningFilter();

const STATE_SCHEMA_VERSION = 1;
const WINDOWS_PROJECT_PATHS_MIGRATION = "migration:windows_project_paths";
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:(?:[\\/]|$)/;

const FORBIDDEN_SIDECAR_KEYS = new Set([
  "text",
  "content",
  "output",
  "diff",
  "body",
  "messages",
  "tool_output",
  "tool_input",
]);

export interface GlobalSettings {
  idleSleepSeconds: number | null;
  sortMode: SortMode;
  defaultCwd: string | null;
  deviceName: string | null;
  /** Semantic device indicator color id (e.g. "emerald", "blue"), or `null` for default hash color. */
  deviceColor: string | null;
  /** Legacy alias kept in sync with `allowLocalMcp` for older readers. */
  allowMcp: boolean;
  /** Local loopback (`127.0.0.1`) MCP preference (default `true`). */
  allowLocalMcp: boolean;
  /** Outbound proxy for connecting to Agents Anywhere services (login, tunnel, drive, previews — never Agents). */
  serviceProxy: ProxyConfig;
  /** Outbound proxy policy for newly opened terminals and one-shot terminal commands (`system` | `custom` | `direct` = do not inject). */
  terminalProxy: ProxyConfig;
  /** Product Improvement Program (anonymous telemetry & diagnostics) per-device toggle (default `true`). */
  telemetryEnabled: boolean;
}

export interface PendingCloudAppearanceSync {
  name: boolean;
  color: boolean;
}

const PENDING_CLOUD_APPEARANCE_SYNC_KV_KEY = "pending_cloud_appearance_sync";
const TELEMETRY_ANON_ID_KV_KEY = "telemetry_anon_id";
const TELEMETRY_ANON_ID_RE = /^[0-9a-f]{32}$/;

interface PersistedTelemetryAnonId {
  month: string;
  anonId: string;
}

function formatUtcYearMonth(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

const DEVICE_COLOR_RE = /^[a-z0-9_-]{1,32}$/;

export function normalizeDeviceColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return DEVICE_COLOR_RE.test(trimmed) ? trimmed : null;
}

export type AgyAppDataDir = "antigravity-cli" | "antigravity";
export type AgyTransport = "acp" | "native";

function parseAgyAppDataDir(raw: unknown): AgyAppDataDir | null {
  return raw === "antigravity-cli" || raw === "antigravity" ? raw : null;
}

function parseAgyTransport(raw: unknown): AgyTransport | null {
  return raw === "acp" || raw === "native" ? raw : null;
}

export interface AgentConfigRecord {
  agentId: string;
  enabled: boolean;
  command: string | null;
  args: string[] | null;
  env: Record<string, string> | null;
  gateway: string | null;
  providerId: string | null;
  /** `null`: inherit built-in catalog defaults; `string[]`: explicit user override. */
  scratchDirs: string[] | null;
  /** Antigravity only: where newly created conversations are stored (`null` defaults to `"antigravity-cli"`). */
  agyAppDataDir: AgyAppDataDir | null;
  /** Antigravity only: transport mode (`null` defaults to `"acp"`; `"native"` opts into Connect RPC + Desktop Sidecar). */
  agyTransport?: AgyTransport | null;
  /** Codex only: opt-in local Go `codex-bridge` + temporary `chatgpt_base_url` patching for Codex Desktop live sessions. */
  codexDesktopBridge?: boolean | null;
  /** Per-agent outbound proxy configuration (`null` defaults to `{ mode: "system", url: null, noProxy: null }`). */
  proxy?: ProxyConfig | null;
  /** Inherit the agent's default when unset. */
  autoTitle?: boolean | null;
  updatedAt: string;
}

export type CustomAgentProtocol = "acp" | "aap";

export interface CustomAgentRecord {
  agentId: string;
  name: string;
  protocol: CustomAgentProtocol;
  command: string;
  args: string[];
  env: Record<string, string>;
  gateway: string | null;
  providerId: string | null;
  scratchDirs: string[];
  proxy?: ProxyConfig | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SessionSidecarItem {
  sessionId: string;
  itemKey: string;
  kind: string;
  turnIndex: number | null;
  summaryHash: string | null;
  authorDeviceId: string | null;
  authorLabel: string | null;
  clientMsgId: string | null;
  createdAt: string;
  extra: Record<string, unknown>;
}

export interface ProfileAuthData {
  accessToken: string;
  refreshToken?: string;
  accessLevel: "device" | "full";
  expiresAt?: string;
  user: {
    id: string;
    email?: string;
    name?: string;
  };
}

export interface ProfileBindingData {
  enrollOnline: boolean;
  mode: DeviceMode;
  deviceId: string;
  deviceSecret?: string;
  e2ePublicKey: string;
  e2ePrivateKey: string;
  /** Legacy combined MCP flag kept populated for backwards compatibility (`allowLocalMcp || allowCloudMcp`). */
  allowMcp: boolean;
  /** Independent loopback (`127.0.0.1`) Local MCP policy; falls back to legacy `allowMcp` when absent. */
  allowLocalMcp?: boolean;
  /** Independent Cloud (`/mcp`) policy in `normal` mode; always `false` in `encrypted` mode. */
  allowCloudMcp?: boolean;
  deviceName: string;
}

export interface PendingLoginData {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  accessLevel: "device" | "full";
  expiresAt: string;
  intervalSeconds: number;
}

export interface ProfileRecord {
  profileId: string;
  serverUrl: string;
  userId: string;
  auth: ProfileAuthData | null;
  binding: ProfileBindingData | null;
  pendingLogin: PendingLoginData | null;
  createdAt: string;
  updatedAt: string;
}

export type PairedClientRole = "owner" | "collaborator";

export interface PairedClientRecord {
  profileId: string;
  clientPubKey: string;
  clientLabel: string;
  platform: string | null;
  pairedAt: string;
  lastSeenAt: string | null;
  role: PairedClientRole;
  shareId: string | null;
  userId: string | null;
  userDisplayName: string | null;
}

export interface AppliedBindingSummary {
  name: string;
  base_url: string;
  key_fingerprint: string;
  format: string;
  models: string[];
  model_names?: Record<string, string>;
  model_reasoning?: Record<string, string>;
}

export interface ProviderBindingRecord {
  agentId: string;
  localProviderId: string;
  sourceProviderId: string;
  sourceFormat: string;
  appliedHash: string;
  appliedSummary: AppliedBindingSummary;
  appliedAt: string;
}

type SqlRow = Record<string, unknown>;

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseNullableJson<T>(raw: unknown): T | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function assertNoForbiddenSidecarKeys(obj: Record<string, unknown>, pathPrefix = ""): void {
  for (const [key, value] of Object.entries(obj)) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_SIDECAR_KEYS.has(lower)) {
      throw new RangeError(
        `Refusing to persist message body field "${pathPrefix}${key}" in session_sidecar_items`,
      );
    }
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      assertNoForbiddenSidecarKeys(value as Record<string, unknown>, `${pathPrefix}${key}.`);
    }
  }
}

export class StateDb {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dataDir: string) {
    ensureSecureDirSync(dataDir);
    this.dbPath = path.join(dataDir, "state.db");
    this.db = new DatabaseSync(this.dbPath);
    setSecureFileModeSync(this.dbPath, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
    `);
    this.migrate();
    this.ensureMachineId();
  }

  private migrate(): void {
    const versionRow = this.db.prepare("PRAGMA user_version").get() as SqlRow | undefined;
    const currentVersion = Number(versionRow?.user_version ?? 0);
    if (currentVersion === 0) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS kv (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS last_session_config (
          agent_id TEXT PRIMARY KEY,
          config_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS agent_configs (
          agent_id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0,
          command TEXT,
          args_json TEXT,
          env_json TEXT,
          gateway TEXT,
          provider_id TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS custom_agents (
          agent_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          protocol TEXT NOT NULL DEFAULT 'acp',
          command TEXT NOT NULL,
          args_json TEXT NOT NULL,
          env_json TEXT NOT NULL,
          gateway TEXT,
          provider_id TEXT,
          enabled INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          cwd TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          sort_key TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_projects_recent
          ON projects (archived, pinned DESC, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_projects_manual
          ON projects (archived, pinned DESC, sort_key ASC);

        CREATE TABLE IF NOT EXISTS sessions_meta (
          id TEXT PRIMARY KEY,
          native_session_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          cwd TEXT NOT NULL,
          title TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          sort_key TEXT NOT NULL,
          unread INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0,
          hidden INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          selections_json TEXT NOT NULL DEFAULT '{}',
          layout_json TEXT,
          forked_from TEXT,
          UNIQUE (agent_id, native_session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_recent
          ON sessions_meta (pinned DESC, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_sessions_manual
          ON sessions_meta (pinned DESC, sort_key ASC);
        CREATE INDEX IF NOT EXISTS idx_sessions_cwd
          ON sessions_meta (cwd, pinned DESC, updated_at DESC);

        CREATE TABLE IF NOT EXISTS session_sidecar_items (
          session_id TEXT NOT NULL,
          item_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          turn_index INTEGER,
          summary_hash TEXT,
          author_device_id TEXT,
          author_label TEXT,
          client_msg_id TEXT,
          created_at TEXT NOT NULL,
          extra_json TEXT NOT NULL DEFAULT '{}',
          PRIMARY KEY (session_id, item_key),
          FOREIGN KEY (session_id) REFERENCES sessions_meta(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_sidecar_client_msg
          ON session_sidecar_items (session_id, client_msg_id);

        CREATE TABLE IF NOT EXISTS profiles (
          profile_id TEXT PRIMARY KEY,
          server_url TEXT NOT NULL,
          user_id TEXT NOT NULL,
          auth_json TEXT,
          binding_json TEXT,
          pending_login_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS paired_clients (
          profile_id TEXT NOT NULL,
          client_pub_key TEXT NOT NULL,
          client_label TEXT NOT NULL,
          platform TEXT,
          paired_at TEXT NOT NULL,
          last_seen_at TEXT,
          role TEXT NOT NULL DEFAULT 'owner',
          share_id TEXT,
          user_id TEXT,
          user_display_name TEXT,
          PRIMARY KEY (profile_id, client_pub_key),
          FOREIGN KEY (profile_id) REFERENCES profiles(profile_id) ON DELETE CASCADE
        );

        PRAGMA user_version = ${STATE_SCHEMA_VERSION};
      `);
    } else if (currentVersion > STATE_SCHEMA_VERSION) {
      throw new Error(
        `state.db schema version ${currentVersion} is newer than supported version ${STATE_SCHEMA_VERSION}`,
      );
    }
    const cols = this.db.prepare("PRAGMA table_info(sessions_meta)").all() as SqlRow[];
    if (!cols.some((c) => String(c.name) === "custom_title")) {
      this.db.exec("ALTER TABLE sessions_meta ADD COLUMN custom_title TEXT;");
    }
    if (!cols.some((c) => String(c.name) === "layout_json")) {
      this.db.exec("ALTER TABLE sessions_meta ADD COLUMN layout_json TEXT;");
    }
    if (!cols.some((c) => String(c.name) === "archived")) {
      this.db.exec("ALTER TABLE sessions_meta ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;");
    }
    if (!cols.some((c) => String(c.name) === "hidden")) {
      this.db.exec("ALTER TABLE sessions_meta ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;");
    }
    const agentConfigCols = this.db.prepare("PRAGMA table_info(agent_configs)").all() as SqlRow[];
    if (!agentConfigCols.some((c) => String(c.name) === "scratch_dirs_json")) {
      this.db.exec("ALTER TABLE agent_configs ADD COLUMN scratch_dirs_json TEXT;");
    }
    if (!agentConfigCols.some((c) => String(c.name) === "agy_app_data_dir")) {
      this.db.exec("ALTER TABLE agent_configs ADD COLUMN agy_app_data_dir TEXT;");
    }
    if (!agentConfigCols.some((c) => String(c.name) === "proxy_json")) {
      this.db.exec("ALTER TABLE agent_configs ADD COLUMN proxy_json TEXT;");
    }
    if (!agentConfigCols.some((c) => String(c.name) === "auto_title")) {
      this.db.exec("ALTER TABLE agent_configs ADD COLUMN auto_title INTEGER;");
    }
    if (!agentConfigCols.some((c) => String(c.name) === "agy_transport")) {
      this.db.exec("ALTER TABLE agent_configs ADD COLUMN agy_transport TEXT;");
    }
    if (!agentConfigCols.some((c) => String(c.name) === "codex_desktop_bridge")) {
      this.db.exec("ALTER TABLE agent_configs ADD COLUMN codex_desktop_bridge INTEGER;");
    }
    const customAgentCols = this.db.prepare("PRAGMA table_info(custom_agents)").all() as SqlRow[];
    if (!customAgentCols.some((c) => String(c.name) === "scratch_dirs_json")) {
      this.db.exec("ALTER TABLE custom_agents ADD COLUMN scratch_dirs_json TEXT;");
    }
    if (!customAgentCols.some((c) => String(c.name) === "proxy_json")) {
      this.db.exec("ALTER TABLE custom_agents ADD COLUMN proxy_json TEXT;");
    }
    const projectCols = this.db.prepare("PRAGMA table_info(projects)").all() as SqlRow[];
    if (!projectCols.some((c) => String(c.name) === "manual")) {
      this.db.exec("ALTER TABLE projects ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;");
    }
    const pairedCols = this.db.prepare("PRAGMA table_info(paired_clients)").all() as SqlRow[];
    if (!pairedCols.some((c) => String(c.name) === "role")) {
      this.db.exec("ALTER TABLE paired_clients ADD COLUMN role TEXT NOT NULL DEFAULT 'owner';");
    }
    if (!pairedCols.some((c) => String(c.name) === "share_id")) {
      this.db.exec("ALTER TABLE paired_clients ADD COLUMN share_id TEXT;");
    }
    if (!pairedCols.some((c) => String(c.name) === "user_id")) {
      this.db.exec("ALTER TABLE paired_clients ADD COLUMN user_id TEXT;");
    }
    if (!pairedCols.some((c) => String(c.name) === "user_display_name")) {
      this.db.exec("ALTER TABLE paired_clients ADD COLUMN user_display_name TEXT;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dismissed_sessions (
        id TEXT PRIMARY KEY,
        dismissed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_bindings (
        agent_id TEXT NOT NULL,
        local_provider_id TEXT NOT NULL,
        source_provider_id TEXT NOT NULL,
        source_format TEXT NOT NULL,
        applied_hash TEXT NOT NULL,
        applied_summary_json TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, local_provider_id)
      );
      CREATE INDEX IF NOT EXISTS idx_provider_bindings_source
        ON provider_bindings (source_provider_id);

      CREATE TABLE IF NOT EXISTS lan_paired_clients (
        client_pub_key TEXT PRIMARY KEY,
        client_label TEXT NOT NULL,
        platform TEXT,
        allow_relay_through INTEGER NOT NULL DEFAULT 1,
        paired_at TEXT NOT NULL,
        last_seen_at TEXT
      );

      CREATE TABLE IF NOT EXISTS lan_peers (
        peer_device_id TEXT PRIMARY KEY,
        cloud_device_id TEXT,
        name TEXT NOT NULL,
        device_color TEXT,
        platform TEXT,
        e2e_public_key TEXT NOT NULL,
        endpoints_json TEXT NOT NULL DEFAULT '[]',
        last_good_endpoint TEXT,
        pinned_endpoint TEXT,
        allow_relay INTEGER NOT NULL DEFAULT 1,
        added_at TEXT NOT NULL,
        last_connected_at TEXT
      );
    `);
    if (!this.getKv<boolean>(WINDOWS_PROJECT_PATHS_MIGRATION)) {
      this.transaction(() => {
        this.normalizeStoredWindowsPaths();
        this.setKv(WINDOWS_PROJECT_PATHS_MIGRATION, true);
      });
    }
    if (!this.getKv<boolean>(REPAIR_TAIL_SORT_KEYS_MIGRATION)) {
      this.transaction(() => {
        repairDegenerateTailSessionSortKeys(this.db);
        this.setKv(REPAIR_TAIL_SORT_KEYS_MIGRATION, true);
      });
    }
    if (!this.getKv<boolean>(REPAIR_TAIL_PROJECT_SORT_KEYS_MIGRATION)) {
      this.transaction(() => {
        repairDegenerateTailProjectSortKeys(this.db);
        this.setKv(REPAIR_TAIL_PROJECT_SORT_KEYS_MIGRATION, true);
      });
    }
    if (!this.getKv<boolean>(COMPACT_DEGENERATE_SORT_KEYS_MIGRATION)) {
      this.transaction(() => {
        compactDegenerateSortKeyPartitions(this.db);
        this.setKv(COMPACT_DEGENERATE_SORT_KEYS_MIGRATION, true);
      });
    }
  }

  private normalizeStoredWindowsPaths(): void {
    const groups = new Map<string, ProjectRecord[]>();
    const projects = this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC, id ASC").all() as SqlRow[];
    for (const row of projects) {
      const project = this.mapProject(row);
      if (!WINDOWS_DRIVE_PATH.test(project.cwd)) continue;
      const cwd = normalizeProjectCwd(project.cwd, "win32");
      const group = groups.get(cwd) ?? [];
      group.push(project);
      groups.set(cwd, group);
    }
    const remove = this.db.prepare("DELETE FROM projects WHERE id = ?");
    const update = this.db.prepare(
      "UPDATE projects SET cwd = ?, name = ?, pinned = ?, sort_key = ?, archived = ?, manual = ?, created_at = ?, updated_at = ? WHERE id = ?",
    );
    for (const [cwd, group] of groups) {
      const latest = group[0]!;
      if (group.length === 1 && latest.cwd === cwd) continue;
      const survivor = group.find((project) => project.cwd === cwd) ?? latest;
      const custom = group.find((project) => project.name !== (path.win32.basename(project.cwd) || project.cwd));
      const pinned = group.find((project) => project.pinned);
      const manual = group.find((project) => project.manual);
      const createdAt = group.reduce((oldest, project) => project.created_at < oldest ? project.created_at : oldest, latest.created_at);
      for (const project of group) {
        if (project.id !== survivor.id) remove.run(project.id);
      }
      update.run(
        cwd,
        custom?.name ?? (path.win32.basename(cwd) || cwd),
        pinned ? 1 : 0,
        (pinned ?? manual ?? survivor).sort_key,
        group.every((project) => project.archived) ? 1 : 0,
        manual ? 1 : 0,
        createdAt,
        latest.updated_at,
        survivor.id,
      );
    }

    const updateSession = this.db.prepare("UPDATE sessions_meta SET cwd = ? WHERE cwd = ?");
    const sessions = this.db.prepare("SELECT DISTINCT cwd FROM sessions_meta").all() as SqlRow[];
    for (const row of sessions) {
      const cwd = String(row.cwd);
      if (!WINDOWS_DRIVE_PATH.test(cwd)) continue;
      const normalized = normalizeProjectCwd(cwd, "win32");
      if (normalized !== cwd) updateSession.run(normalized, cwd);
    }
  }

  private ensureMachineId(): void {
    const existing = this.getKv<string>("machine_id");
    if (!existing) {
      this.setKv("machine_id", randomUUID());
    }
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // --- KV / Global settings ---

  getKv<T>(key: string): T | null {
    const row = this.db.prepare("SELECT value_json FROM kv WHERE key = ?").get(key) as
      | SqlRow
      | undefined;
    if (!row) return null;
    return parseNullableJson<T>(row.value_json);
  }

  setKv(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), nowIso());
  }

  getMachineId(): string {
    const id = this.getKv<string>("machine_id");
    if (!id) {
      const created = randomUUID();
      this.setKv("machine_id", created);
      return created;
    }
    return id;
  }

  getActiveProfileId(): string | null {
    return this.getKv<string | null>("active_profile_id");
  }

  setActiveProfileId(profileId: string | null): void {
    this.setKv("active_profile_id", profileId);
  }

  getEffectiveSelfDeviceId(): string {
    const activeProfileId = this.getActiveProfileId();
    const activeProfile = activeProfileId ? this.getProfile(activeProfileId) : null;
    return activeProfile?.binding?.deviceId ?? this.getMachineId();
  }

  getSidebarOrder(): SidebarOrderState {
    const raw = this.getKv<unknown>("sidebar_order");
    const normalized = normalizeSidebarOrderState(raw);
    const machineId = this.getMachineId();
    const selfDeviceId = this.getEffectiveSelfDeviceId();
    if (selfDeviceId !== machineId) {
      const migrated = migrateSidebarOrderDeviceId(normalized, machineId, selfDeviceId);
      if (migrated.changed) {
        this.setKv("sidebar_order", migrated.state);
        return migrated.state;
      }
    }
    return normalized;
  }

  mergeSidebarOrder(
    patch: SidebarOrderState,
    opts?: { scopedDeviceIds?: readonly string[] },
  ): { state: SidebarOrderState; changed: boolean } {
    return this.transaction(() => {
      const current = this.getSidebarOrder();
      const scopedSet =
        opts?.scopedDeviceIds && opts.scopedDeviceIds.length > 0
          ? new Set(opts.scopedDeviceIds)
          : undefined;
      const next: SidebarOrderState = { ...current };
      let changed = false;
      for (const name of SIDEBAR_ORDER_PARTITION_NAMES) {
        const incoming = patch[name];
        if (!incoming) continue;
        const merged = mergeSidebarOrderPartition(
          name,
          current[name],
          incoming,
          scopedSet ? { scopedDeviceIds: scopedSet } : undefined,
        );
        if (merged.changed) {
          next[name] = merged.partition;
          changed = true;
        }
      }
      if (changed) {
        this.setKv("sidebar_order", next);
      }
      return { state: next, changed };
    });
  }

  /**
   * Keeps this device's own relative entries inside `sidebar_order` aligned when a single-device
   * reorder (`reorderProject` / pinned `reorderSession`) arrives from a remote drill-down or mobile
   * client that did not separately push `set_sidebar_order`. Returns true only when relative order
   * actually changed (zero extra revision bump when `set_sidebar_order` already applied the move).
   */
  syncSelfDeviceInSidebarOrder(
    partitionName: "projects" | "pinned_projects" | "pinned_sessions",
    selfOrderedKeys: readonly string[],
  ): boolean {
    if (selfOrderedKeys.length === 0) return false;
    const current = this.getSidebarOrder();
    const existing = current[partitionName];
    if (!existing || existing.ids.length === 0) return false;
    const selfDeviceId = this.getEffectiveSelfDeviceId();
    const selfPrefix = `${selfDeviceId}:`;
    const orderedSet = new Set(selfOrderedKeys);
    const existingSelfOverlapping = existing.ids.filter(
      (k) => k.startsWith(selfPrefix) && orderedSet.has(k),
    );
    const targetOverlapping = selfOrderedKeys.filter((k) => existing.ids.includes(k));
    if (
      existingSelfOverlapping.length === targetOverlapping.length &&
      existingSelfOverlapping.every((k, i) => k === targetOverlapping[i])
    ) {
      return false;
    }
    const nextIds = applySlotPreservingOrder(existing.ids, selfOrderedKeys);
    const now = nowIso();
    const nextPart = {
      ids: nextIds,
      watermark: existing.watermark && existing.watermark >= now ? existing.watermark : now,
      revision: existing.revision + 1,
      updated_at: now,
    };
    this.setKv("sidebar_order", { ...current, [partitionName]: nextPart });
    return true;
  }

  /** Strips this Connector's own device keys from `sidebar_order.projects` (e.g. when switching back to `recent` mode). */
  clearSelfDeviceProjectsFromSidebarOrder(): boolean {
    const current = this.getSidebarOrder();
    const existing = current.projects;
    if (!existing || existing.ids.length === 0) return false;
    const selfPrefix = `${this.getEffectiveSelfDeviceId()}:`;
    const nextIds = existing.ids.filter((k) => !k.startsWith(selfPrefix));
    if (nextIds.length === existing.ids.length) return false;
    const now = nowIso();
    const nextPart = {
      ids: nextIds,
      watermark: existing.watermark && existing.watermark >= now ? existing.watermark : now,
      revision: existing.revision + 1,
      updated_at: now,
    };
    this.setKv("sidebar_order", { ...current, projects: nextPart });
    return true;
  }

  getSettings(): GlobalSettings {
    const saved = this.getKv<Partial<GlobalSettings>>("settings") ?? {};
    const allowLocalMcp =
      typeof saved.allowLocalMcp === "boolean"
        ? saved.allowLocalMcp
        : typeof saved.allowMcp === "boolean"
          ? saved.allowMcp
          : true;
    return {
      idleSleepSeconds: saved.idleSleepSeconds === undefined ? 1800 : saved.idleSleepSeconds,
      sortMode: saved.sortMode === "manual" ? "manual" : "recent",
      defaultCwd: saved.defaultCwd ?? null,
      deviceName: typeof saved.deviceName === "string" && saved.deviceName.trim().length > 0 ? saved.deviceName.trim() : null,
      deviceColor: normalizeDeviceColor(saved.deviceColor),
      allowMcp: allowLocalMcp,
      allowLocalMcp,
      serviceProxy: normalizeProxyConfig(saved.serviceProxy, DEFAULT_PROXY_CONFIG),
      terminalProxy: normalizeProxyConfig(saved.terminalProxy, DEFAULT_PROXY_CONFIG),
      telemetryEnabled: typeof saved.telemetryEnabled === "boolean" ? saved.telemetryEnabled : true,
    };
  }

  /**
   * Returns a monthly-rotating 32-char lowercase hex anonymous ID for telemetry, stored
   * separately from `machine_id` / `device_id` and automatically regenerated whenever UTC `YYYY-MM` changes.
   */
  getOrRotateTelemetryAnonId(now: Date = new Date()): string {
    const currentMonth = formatUtcYearMonth(now);
    const existing = this.getKv<Partial<PersistedTelemetryAnonId>>(TELEMETRY_ANON_ID_KV_KEY);
    if (
      existing &&
      existing.month === currentMonth &&
      typeof existing.anonId === "string" &&
      TELEMETRY_ANON_ID_RE.test(existing.anonId)
    ) {
      return existing.anonId;
    }
    const nextAnonId = randomBytes(16).toString("hex");
    this.setKv(TELEMETRY_ANON_ID_KV_KEY, {
      month: currentMonth,
      anonId: nextAnonId,
    } satisfies PersistedTelemetryAnonId);
    return nextAnonId;
  }

  /**
   * Effective loopback (`127.0.0.1`) Local MCP policy across offline (`binding == null`),
   * standard (`normal`), and end-to-end encrypted (`encrypted`) modes.
   */
  getEffectiveAllowLocalMcp(binding?: ProfileBindingData | null): boolean {
    if (binding) {
      return typeof binding.allowLocalMcp === "boolean" ? binding.allowLocalMcp : binding.allowMcp;
    }
    return this.getSettings().allowLocalMcp;
  }

  /**
   * Effective Cloud (`/mcp`) policy. Always `false` when offline/unbound or in `encrypted` mode
   * (zero-trust invariant: encrypted devices never accept Cloud MCP calls).
   */
  getEffectiveAllowCloudMcp(binding?: ProfileBindingData | null): boolean {
    if (!binding || binding.mode === "encrypted") {
      return false;
    }
    return typeof binding.allowCloudMcp === "boolean" ? binding.allowCloudMcp : binding.allowMcp;
  }

  /**
   * Legacy combined MCP flag (`true` if either Local MCP or Cloud MCP is enabled).
   * Prefer `getEffectiveAllowLocalMcp` / `getEffectiveAllowCloudMcp` for enforcement.
   */
  getEffectiveAllowMcp(binding?: ProfileBindingData | null): boolean {
    return this.getEffectiveAllowLocalMcp(binding) || this.getEffectiveAllowCloudMcp(binding);
  }

  getOrCreateLocalMcpToken(): string {
    const existing = this.getKv<string>("local_mcp_token");
    if (typeof existing === "string" && existing.startsWith("aamcp_local_") && existing.length >= 24) {
      return existing;
    }
    return this.rotateLocalMcpToken();
  }

  rotateLocalMcpToken(): string {
    const token = `aamcp_local_${randomBytes(32).toString("base64url")}`;
    this.setKv("local_mcp_token", token);
    return token;
  }

  getPendingCloudAppearanceSync(): PendingCloudAppearanceSync {
    const raw = this.getKv<Partial<PendingCloudAppearanceSync>>(PENDING_CLOUD_APPEARANCE_SYNC_KV_KEY);
    return {
      name: raw?.name === true,
      color: raw?.color === true,
    };
  }

  markPendingCloudAppearanceSync(patch: Partial<PendingCloudAppearanceSync>): PendingCloudAppearanceSync {
    const cur = this.getPendingCloudAppearanceSync();
    const next: PendingCloudAppearanceSync = {
      name: patch.name === undefined ? cur.name : Boolean(patch.name),
      color: patch.color === undefined ? cur.color : Boolean(patch.color),
    };
    if (!next.name && !next.color) {
      this.setKv(PENDING_CLOUD_APPEARANCE_SYNC_KV_KEY, null);
    } else {
      this.setKv(PENDING_CLOUD_APPEARANCE_SYNC_KV_KEY, next);
    }
    return next;
  }

  clearPendingCloudAppearanceSync(fields?: { name?: boolean; color?: boolean }): PendingCloudAppearanceSync {
    if (!fields) {
      this.setKv(PENDING_CLOUD_APPEARANCE_SYNC_KV_KEY, null);
      return { name: false, color: false };
    }
    return this.markPendingCloudAppearanceSync({
      ...(fields.name ? { name: false } : {}),
      ...(fields.color ? { color: false } : {}),
    });
  }

  updateSettings(
    patch: Partial<GlobalSettings>,
    options?: { markCloudSync?: boolean },
  ): GlobalSettings {
    const current = this.getSettings();
    const normalizedName =
      patch.deviceName === undefined
        ? current.deviceName
        : patch.deviceName === null || patch.deviceName.trim().length === 0
          ? null
          : patch.deviceName.trim();
    const normalizedColor =
      patch.deviceColor === undefined
        ? current.deviceColor
        : patch.deviceColor === null
          ? null
          : normalizeDeviceColor(patch.deviceColor);
    const nextAllowLocalMcp =
      typeof patch.allowLocalMcp === "boolean"
        ? patch.allowLocalMcp
        : typeof patch.allowMcp === "boolean"
          ? patch.allowMcp
          : current.allowLocalMcp;
    const next: GlobalSettings = {
      idleSleepSeconds:
        patch.idleSleepSeconds === undefined ? current.idleSleepSeconds : patch.idleSleepSeconds,
      sortMode: patch.sortMode ?? current.sortMode,
      defaultCwd: patch.defaultCwd === undefined ? current.defaultCwd : patch.defaultCwd,
      deviceName: normalizedName,
      deviceColor: normalizedColor,
      allowMcp: nextAllowLocalMcp,
      allowLocalMcp: nextAllowLocalMcp,
      serviceProxy:
        patch.serviceProxy === undefined
          ? current.serviceProxy
          : normalizeProxyConfig(patch.serviceProxy, DEFAULT_PROXY_CONFIG),
      terminalProxy:
        patch.terminalProxy === undefined
          ? current.terminalProxy
          : normalizeProxyConfig(patch.terminalProxy, DEFAULT_PROXY_CONFIG),
      telemetryEnabled:
        typeof patch.telemetryEnabled === "boolean" ? patch.telemetryEnabled : current.telemetryEnabled,
    };
    this.setKv("settings", next);
    if (options?.markCloudSync !== false) {
      const nameChanged = patch.deviceName !== undefined && normalizedName !== current.deviceName && normalizedName !== null;
      const colorChanged = patch.deviceColor !== undefined && normalizedColor !== current.deviceColor;
      if (nameChanged || colorChanged) {
        this.markPendingCloudAppearanceSync({
          ...(nameChanged ? { name: true } : {}),
          ...(colorChanged ? { color: true } : {}),
        });
      }
    }
    if (patch.deviceName !== undefined && normalizedName !== null) {
      const activeProfileId = this.getActiveProfileId();
      if (activeProfileId) {
        const profile = this.getProfile(activeProfileId);
        if (profile?.binding) {
          this.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
            ...profile.binding,
            deviceName: normalizedName,
          });
        }
      }
    }
    return next;
  }

  // --- Last session config ---

  getLastSessionConfig(agentId: string): Record<string, unknown> | null {
    const row = this.db
      .prepare("SELECT config_json FROM last_session_config WHERE agent_id = ?")
      .get(agentId) as SqlRow | undefined;
    if (!row) return null;
    return parseNullableJson<Record<string, unknown>>(row.config_json);
  }

  setLastSessionConfig(agentId: string, config: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO last_session_config (agent_id, config_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
      )
      .run(agentId, JSON.stringify(config), nowIso());
  }

  deleteLastSessionConfig(agentId: string): void {
    this.db.prepare("DELETE FROM last_session_config WHERE agent_id = ?").run(agentId);
  }

  // --- Agent configs & custom agents ---

  private mapAgentConfig(row: SqlRow): AgentConfigRecord {
    const rawProxy = parseNullableJson<Partial<ProxyConfig>>(row.proxy_json);
    return {
      agentId: String(row.agent_id),
      enabled: Number(row.enabled) === 1,
      command: row.command === null ? null : String(row.command),
      args: parseNullableJson<string[]>(row.args_json),
      env: parseNullableJson<Record<string, string>>(row.env_json),
      gateway: row.gateway === null ? null : String(row.gateway),
      providerId: row.provider_id === null ? null : String(row.provider_id),
      scratchDirs: parseNullableJson<string[]>(row.scratch_dirs_json),
      agyAppDataDir: parseAgyAppDataDir(row.agy_app_data_dir),
      agyTransport: parseAgyTransport(row.agy_transport),
      codexDesktopBridge: row.codex_desktop_bridge == null ? null : Number(row.codex_desktop_bridge) === 1,
      proxy: rawProxy ? normalizeProxyConfig(rawProxy, DEFAULT_PROXY_CONFIG) : null,
      autoTitle: row.auto_title == null ? null : Number(row.auto_title) === 1,
      updatedAt: String(row.updated_at),
    };
  }

  getAgentConfig(agentId: string): AgentConfigRecord | null {
    const row = this.db
      .prepare("SELECT * FROM agent_configs WHERE agent_id = ?")
      .get(agentId) as SqlRow | undefined;
    return row ? this.mapAgentConfig(row) : null;
  }

  listAgentConfigs(): AgentConfigRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_configs ORDER BY agent_id ASC")
      .all() as SqlRow[];
    return rows.map((r) => this.mapAgentConfig(r));
  }

  upsertAgentConfig(
    agentId: string,
    patch: Partial<Omit<AgentConfigRecord, "agentId" | "updatedAt">>,
  ): AgentConfigRecord {
    const existing = this.getAgentConfig(agentId);
    const updatedAt = nowIso();
    const merged: AgentConfigRecord = {
      agentId,
      enabled: patch.enabled ?? existing?.enabled ?? false,
      command: patch.command === undefined ? (existing?.command ?? null) : patch.command,
      args: patch.args === undefined ? (existing?.args ?? null) : patch.args,
      env: patch.env === undefined ? (existing?.env ?? null) : patch.env,
      gateway: patch.gateway === undefined ? (existing?.gateway ?? null) : patch.gateway,
      providerId: patch.providerId === undefined ? (existing?.providerId ?? null) : patch.providerId,
      scratchDirs: patch.scratchDirs === undefined ? (existing?.scratchDirs ?? null) : patch.scratchDirs,
      agyAppDataDir: patch.agyAppDataDir === undefined ? (existing?.agyAppDataDir ?? null) : patch.agyAppDataDir,
      agyTransport: patch.agyTransport === undefined ? (existing?.agyTransport ?? null) : patch.agyTransport,
      codexDesktopBridge:
        patch.codexDesktopBridge === undefined ? (existing?.codexDesktopBridge ?? null) : patch.codexDesktopBridge,
      proxy: patch.proxy === undefined ? (existing?.proxy ?? null) : patch.proxy,
      autoTitle: patch.autoTitle === undefined ? (existing?.autoTitle ?? null) : patch.autoTitle,
      updatedAt,
    };
    this.db
      .prepare(
        `INSERT INTO agent_configs (agent_id, enabled, command, args_json, env_json, gateway, provider_id, scratch_dirs_json, agy_app_data_dir, agy_transport, codex_desktop_bridge, proxy_json, auto_title, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           enabled = excluded.enabled,
           command = excluded.command,
           args_json = excluded.args_json,
           env_json = excluded.env_json,
           gateway = excluded.gateway,
           provider_id = excluded.provider_id,
           scratch_dirs_json = excluded.scratch_dirs_json,
           agy_app_data_dir = excluded.agy_app_data_dir,
           agy_transport = excluded.agy_transport,
           codex_desktop_bridge = excluded.codex_desktop_bridge,
           proxy_json = excluded.proxy_json,
           auto_title = excluded.auto_title,
           updated_at = excluded.updated_at`,
      )
      .run(
        merged.agentId,
        merged.enabled ? 1 : 0,
        merged.command,
        merged.args === null ? null : JSON.stringify(merged.args),
        merged.env === null ? null : JSON.stringify(merged.env),
        merged.gateway,
        merged.providerId,
        merged.scratchDirs === null ? null : JSON.stringify(merged.scratchDirs),
        merged.agyAppDataDir,
        merged.agyTransport ?? null,
        merged.codexDesktopBridge == null ? null : Number(merged.codexDesktopBridge),
        merged.proxy == null ? null : JSON.stringify(merged.proxy),
        merged.autoTitle == null ? null : Number(merged.autoTitle),
        merged.updatedAt,
      );
    return merged;
  }

  private mapCustomAgent(row: SqlRow): CustomAgentRecord {
    const rawProxy = parseNullableJson<Partial<ProxyConfig>>(row.proxy_json);
    return {
      agentId: String(row.agent_id),
      name: String(row.name),
      protocol: row.protocol === "aap" ? "aap" : "acp",
      command: String(row.command),
      args: parseJson<string[]>(row.args_json, []),
      env: parseJson<Record<string, string>>(row.env_json, {}),
      gateway: row.gateway === null ? null : String(row.gateway),
      providerId: row.provider_id === null ? null : String(row.provider_id),
      scratchDirs: parseJson<string[]>(row.scratch_dirs_json, []),
      proxy: rawProxy ? normalizeProxyConfig(rawProxy, DEFAULT_PROXY_CONFIG) : null,
      enabled: Number(row.enabled) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listCustomAgents(): CustomAgentRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM custom_agents ORDER BY created_at ASC, agent_id ASC")
      .all() as SqlRow[];
    return rows.map((r) => this.mapCustomAgent(r));
  }

  getCustomAgent(agentId: string): CustomAgentRecord | null {
    const row = this.db
      .prepare("SELECT * FROM custom_agents WHERE agent_id = ?")
      .get(agentId) as SqlRow | undefined;
    return row ? this.mapCustomAgent(row) : null;
  }

  upsertCustomAgent(
    input: Omit<CustomAgentRecord, "createdAt" | "updatedAt" | "protocol" | "scratchDirs" | "gateway" | "providerId" | "proxy"> & {
      protocol?: CustomAgentProtocol;
      scratchDirs?: string[];
      gateway?: string | null;
      providerId?: string | null;
      proxy?: ProxyConfig | null;
    },
  ): CustomAgentRecord {
    const existing = this.getCustomAgent(input.agentId);
    const protocol: CustomAgentProtocol = input.protocol ?? existing?.protocol ?? "acp";
    const scratchDirs = input.scratchDirs ?? existing?.scratchDirs ?? [];
    const gateway = input.gateway === undefined ? (existing?.gateway ?? null) : input.gateway;
    const providerId = input.providerId === undefined ? (existing?.providerId ?? null) : input.providerId;
    const proxy = input.proxy === undefined ? (existing?.proxy ?? null) : input.proxy;
    const now = nowIso();
    const createdAt = existing?.createdAt ?? now;
    this.db
      .prepare(
        `INSERT INTO custom_agents (agent_id, name, protocol, command, args_json, env_json, gateway, provider_id, scratch_dirs_json, proxy_json, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           name = excluded.name,
           protocol = excluded.protocol,
           command = excluded.command,
           args_json = excluded.args_json,
           env_json = excluded.env_json,
           gateway = excluded.gateway,
           provider_id = excluded.provider_id,
           scratch_dirs_json = excluded.scratch_dirs_json,
           proxy_json = excluded.proxy_json,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.agentId,
        input.name,
        protocol,
        input.command,
        JSON.stringify(input.args),
        JSON.stringify(input.env),
        gateway,
        providerId,
        JSON.stringify(scratchDirs),
        proxy === null ? null : JSON.stringify(proxy),
        input.enabled ? 1 : 0,
        createdAt,
        now,
      );
    return { ...input, protocol, scratchDirs, gateway, providerId, proxy, createdAt, updatedAt: now };
  }

  removeCustomAgent(agentId: string): boolean {
    const res = this.db.prepare("DELETE FROM custom_agents WHERE agent_id = ?").run(agentId);
    return Number(res.changes) > 0;
  }

  // --- Projects ---

  private mapProject(row: SqlRow): ProjectRecord {
    return {
      id: String(row.id),
      cwd: String(row.cwd),
      name: String(row.name),
      pinned: Number(row.pinned) === 1,
      sort_key: String(row.sort_key),
      archived: Number(row.archived) === 1,
      manual: Number(row.manual ?? 0) === 1,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
      | SqlRow
      | undefined;
    return row ? this.mapProject(row) : null;
  }

  getProjectByCwd(cwd: string): ProjectRecord | null {
    const normalized = normalizeProjectCwd(cwd);
    const row = this.db.prepare("SELECT * FROM projects WHERE cwd = ?").get(normalized) as
      | SqlRow
      | undefined;
    return row ? this.mapProject(row) : null;
  }

  private firstProjectSortKey(pinned: boolean): string | null {
    const row = this.db
      .prepare("SELECT sort_key FROM projects WHERE pinned = ? AND archived = 0 AND sort_key != '' ORDER BY sort_key ASC LIMIT 1")
      .get(pinned ? 1 : 0) as SqlRow | undefined;
    return row ? String(row.sort_key) : null;
  }

  private computeHeadProjectSortKey(pinned: boolean): string {
    let firstKey = this.firstProjectSortKey(pinned);
    if (!firstKey) return midpoint(null, null);
    let candidate = midpoint(null, firstKey);
    if (candidate.length > MAX_SORT_KEY_LENGTH) {
      rebalanceProjectPartition(this.db, pinned, { recentBaseline: false });
      firstKey = this.firstProjectSortKey(pinned);
      candidate = midpoint(null, firstKey);
    }
    return candidate;
  }

  private lastProjectSortKey(pinned: boolean): string | null {
    const row = this.db
      .prepare("SELECT sort_key FROM projects WHERE pinned = ? ORDER BY sort_key DESC LIMIT 1")
      .get(pinned ? 1 : 0) as SqlRow | undefined;
    return row ? String(row.sort_key) : null;
  }

  touchProjectUpdatedAt(cwd: string, updatedAt: string): void {
    const normalized = normalizeProjectCwd(cwd);
    const trimmed = updatedAt.trim();
    if (!trimmed) return;
    this.db
      .prepare("UPDATE projects SET updated_at = ? WHERE cwd = ? AND updated_at < ?")
      .run(trimmed, normalized, trimmed);
  }

  ensureProjectForCwd(
    cwd: string,
    customName?: string,
    opts?: {
      unarchive?: boolean;
      manual?: boolean;
      updatedAt?: string;
      /**
       * Where to place a brand-new (or freshly unarchived) project in manual `sort_key` order:
       * - `"start"`: always at the very top of unpinned projects (default when no historical `updatedAt` is supplied);
       * - `"chronological"`: natural `updated_at DESC` bracket (default when historical `updatedAt` is supplied);
       * - `"end"`: explicitly append after the last existing row.
       */
      insertAt?: "start" | "chronological" | "end";
      /** When true, bumps an existing project's `updated_at` if `opts.updatedAt` is newer. */
      bumpUpdatedAt?: boolean;
      /**
       * When true, promotes an existing auto-discovered (`manual = 0`, `pinned = 0`, `archived = 0`)
       * project to the top of the unpinned manual partition — used when a watch `session_upsert`
       * raced ahead of `createSession`/`forkSession` for a brand-new project directory.
       */
      promoteAutoProject?: boolean;
    },
  ): ProjectRecord {
    const normalized = normalizeProjectCwd(cwd);
    const existing = this.getProjectByCwd(normalized);
    if (existing) {
      const needsManual = Boolean(opts?.manual) && !existing.manual;
      const needsUnarchive = Boolean(opts?.unarchive) && existing.archived;
      const incomingUpdatedAt = opts?.updatedAt?.trim();
      const shouldBumpTime = Boolean(opts?.bumpUpdatedAt && incomingUpdatedAt && incomingUpdatedAt > existing.updated_at);
      const shouldPromoteAuto = Boolean(
        opts?.promoteAutoProject && !existing.manual && !existing.pinned && !existing.archived,
      );
      if (needsManual || needsUnarchive) {
        const updated = this.updateProject(existing.id, {
          ...(needsUnarchive ? { archived: false } : {}),
          ...(needsManual ? { manual: true } : {}),
          ...(customName?.trim() ? { name: customName.trim() } : {}),
          ...(shouldBumpTime && incomingUpdatedAt ? { updatedAt: incomingUpdatedAt } : {}),
        });
        if (updated) return updated;
      } else if (shouldPromoteAuto) {
        const firstKey = this.firstProjectSortKey(false);
        const nextSortKey =
          firstKey && existing.sort_key !== firstKey
            ? this.computeHeadProjectSortKey(false)
            : existing.sort_key;
        const nextUpdatedAt = shouldBumpTime && incomingUpdatedAt ? incomingUpdatedAt : existing.updated_at;
        if (nextSortKey !== existing.sort_key || nextUpdatedAt !== existing.updated_at) {
          this.db
            .prepare("UPDATE projects SET sort_key = ?, updated_at = ? WHERE id = ?")
            .run(nextSortKey, nextUpdatedAt, existing.id);
          return { ...existing, sort_key: nextSortKey, updated_at: nextUpdatedAt };
        }
      } else if (shouldBumpTime && incomingUpdatedAt) {
        this.db
          .prepare("UPDATE projects SET updated_at = ? WHERE id = ?")
          .run(incomingUpdatedAt, existing.id);
        return { ...existing, updated_at: incomingUpdatedAt };
      }
      return existing;
    }

    const now = nowIso();
    const explicitUpdatedAt = opts?.updatedAt?.trim() || "";
    const updatedAt = explicitUpdatedAt || now;
    const id = randomUUID();
    const name = customName?.trim() || path.basename(normalized) || normalized;
    const insertAt = opts?.insertAt ?? (explicitUpdatedAt ? "chronological" : "start");
    const sortKey =
      insertAt === "start"
        ? this.computeHeadProjectSortKey(false)
        : insertAt === "end"
          ? midpoint(this.lastProjectSortKey(false), null)
          : computeChronologicalProjectSortKey(this.db, false, updatedAt);
    const manual = Boolean(opts?.manual);
    this.db
      .prepare(
        `INSERT INTO projects (id, cwd, name, pinned, sort_key, archived, manual, created_at, updated_at)
         VALUES (?, ?, ?, 0, ?, 0, ?, ?, ?)`,
      )
      .run(id, normalized, name, sortKey, manual ? 1 : 0, now, updatedAt);
    return {
      id,
      cwd: normalized,
      name,
      pinned: false,
      sort_key: sortKey,
      archived: false,
      manual,
      created_at: now,
      updated_at: updatedAt,
    };
  }

  listProjects(opts?: { includeArchived?: boolean; sortMode?: SortMode }): ProjectRecord[] {
    const includeArchived = opts?.includeArchived ?? false;
    const sortMode = opts?.sortMode ?? this.getSettings().sortMode;
    const where = includeArchived ? "" : "WHERE archived = 0";
    // Both modes keep pinned items at the top ordered by sort_key ASC;
    // unpinned items follow updated_at DESC in `recent` mode or sort_key ASC in `manual` mode.
    const orderBy =
      sortMode === "manual"
        ? "ORDER BY pinned DESC, sort_key ASC, updated_at DESC, id ASC"
        : "ORDER BY pinned DESC, CASE WHEN pinned = 1 THEN sort_key ELSE '' END ASC, updated_at DESC, id ASC";
    const rows = this.db.prepare(`SELECT * FROM projects ${where} ${orderBy}`).all() as SqlRow[];
    return rows.map((r) => this.mapProject(r));
  }

  updateProject(
    id: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean; manual?: boolean; updatedAt?: string; sortKey?: string },
  ): ProjectRecord | null {
    const existing = this.getProject(id);
    if (!existing) return null;
    const nextArchived = patch.archived ?? existing.archived;
    const restoringFromArchive = existing.archived && !nextArchived;
    // Hiding a project automatically unpins it unless the caller explicitly sets `pinned`.
    const nextPinned =
      patch.pinned !== undefined
        ? patch.pinned
        : patch.archived === true
          ? false
          : existing.pinned;
    // Preserve true last activity time on pin/unpin/rename so unpinning an older project returns it
    // to its real chronological slot; restoring from archive bumps to now so it surfaces at the top.
    const updatedAt =
      patch.updatedAt ??
      (restoringFromArchive
        ? (() => {
            const now = nowIso();
            return now > existing.updated_at ? now : existing.updated_at;
          })()
        : existing.updated_at);
    let nextSortKey = patch.sortKey ?? existing.sort_key;
    if (patch.sortKey === undefined) {
      if (restoringFromArchive) {
        nextSortKey = this.computeHeadProjectSortKey(nextPinned);
      } else if (nextPinned !== existing.pinned) {
        nextSortKey = nextPinned
          ? this.computeHeadProjectSortKey(true)
          : computeChronologicalProjectSortKey(this.db, false, updatedAt);
      }
    }
    const nextName = patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
    const nextManual =
      patch.manual ??
      (existing.manual || patch.name !== undefined || patch.pinned !== undefined || patch.archived !== undefined);
    this.db
      .prepare(
        `UPDATE projects SET name = ?, pinned = ?, sort_key = ?, archived = ?, manual = ?, updated_at = ? WHERE id = ?`,
      )
      .run(nextName, nextPinned ? 1 : 0, nextSortKey, nextArchived ? 1 : 0, nextManual ? 1 : 0, updatedAt, id);
    return {
      ...existing,
      name: nextName,
      pinned: nextPinned,
      sort_key: nextSortKey,
      archived: nextArchived,
      manual: nextManual,
      updated_at: updatedAt,
    };
  }

  reorderProject(
    id: string,
    prevId: string | null,
    nextId: string | null,
    orderedIds?: readonly string[],
  ): ProjectRecord | null {
    return this.transaction(() => {
      const target = this.getProject(id);
      if (!target) return null;
      const prev = prevId ? this.getProject(prevId) : null;
      const next = nextId ? this.getProject(nextId) : null;
      if (prevId && !prev) throw new RangeError(`Unknown prev project: ${prevId}`);
      if (nextId && !next) throw new RangeError(`Unknown next project: ${nextId}`);
      if (prev && prev.pinned !== target.pinned) {
        throw new RangeError("Cannot reorder project across pinned/unpinned partitions");
      }
      if (next && next.pinned !== target.pinned) {
        throw new RangeError("Cannot reorder project across pinned/unpinned partitions");
      }

      const hasOrderedIds = Boolean(orderedIds && orderedIds.length > 0 && orderedIds.includes(id));
      const isRecentToManual = !target.pinned && this.getSettings().sortMode === "recent";
      const hasOrderConflict =
        (prev !== null && next !== null && prev.sort_key >= next.sort_key) ||
        (prev !== null && !prev.sort_key) ||
        (next !== null && !next.sort_key);

      let needsFullRebalance = hasOrderedIds || isRecentToManual || hasOrderConflict;
      let fastKey: string | null = null;
      if (!needsFullRebalance) {
        fastKey = midpoint(prev?.sort_key ?? null, next?.sort_key ?? null);
        if (fastKey.length > MAX_SORT_KEY_LENGTH) {
          needsFullRebalance = true;
        }
      }

      if (needsFullRebalance) {
        if (hasOrderedIds && orderedIds) {
          rebalanceProjectPartition(this.db, target.pinned, {
            orderedIds,
            recentBaseline: false,
          });
        } else {
          // Legacy (prevId, nextId) without orderedIds:
          // - In `recent` mode (unpinned), freeze current chronological order before moving target.
          // - In `manual` mode or pinned partition, STRICTLY preserve existing `sort_key ASC` order
          //   (never wipe manual order with `updated_at DESC`!).
          const baselineOrder = isRecentToManual
            ? "ORDER BY updated_at DESC, id ASC"
            : "ORDER BY CASE WHEN sort_key != '' THEN 0 ELSE 1 END ASC, sort_key ASC, updated_at DESC, id ASC";
          const rows = this.db
            .prepare(`SELECT id FROM projects WHERE pinned = ? ${baselineOrder}`)
            .all(target.pinned ? 1 : 0) as SqlRow[];
          const without = rows.map((r) => String(r.id)).filter((rowId) => rowId !== id);
          let insertAt = 0;
          if (prevId) {
            const pIdx = without.indexOf(prevId);
            insertAt = pIdx >= 0 ? pIdx + 1 : without.length;
          } else if (nextId) {
            const nIdx = without.indexOf(nextId);
            insertAt = nIdx >= 0 ? nIdx : 0;
          }
          const nextSeq = [...without.slice(0, insertAt), id, ...without.slice(insertAt)];
          rebalanceProjectPartition(this.db, target.pinned, {
            orderedIds: nextSeq,
            recentBaseline: false,
          });
        }
        this.db.prepare("UPDATE projects SET manual = 1 WHERE id = ?").run(id);
        return this.getProject(id);
      }

      this.db.prepare("UPDATE projects SET sort_key = ?, manual = 1 WHERE id = ?").run(fastKey!, id);
      return { ...target, sort_key: fastKey!, manual: true };
    });
  }

  deleteProject(id: string): boolean {
    const res = this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  /** Remove auto-discovered (`manual = 0`, `pinned = 0`) project entries whose cwd matches a scratch directory. */
  pruneAutoProjectsMatching(shouldPrune: (cwd: string) => boolean): number {
    const rows = this.db
      .prepare("SELECT id, cwd FROM projects WHERE manual = 0 AND pinned = 0")
      .all() as SqlRow[];
    const stmt = this.db.prepare("DELETE FROM projects WHERE id = ?");
    let removed = 0;
    for (const row of rows) {
      if (shouldPrune(String(row.cwd))) {
        removed += Number(stmt.run(String(row.id)).changes);
      }
    }
    return removed;
  }

  // --- Sessions meta ---

  private mapSessionMeta(row: SqlRow): WorkbenchSessionMeta {
    const customTitle =
      typeof row.custom_title === "string" && row.custom_title.trim().length > 0
        ? row.custom_title
        : null;
    return {
      id: String(row.id),
      native_session_id: String(row.native_session_id),
      agent_id: String(row.agent_id),
      cwd: String(row.cwd),
      title: customTitle ?? String(row.title),
      pinned: Number(row.pinned) === 1,
      sort_key: String(row.sort_key),
      unread: Number(row.unread) === 1,
      archived: Number(row.archived) === 1,
      hidden: Number(row.hidden) === 1,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      selections: parseJson<Record<string, unknown>>(row.selections_json, {}),
      layout: parseNullableJson<SessionLayout>(row.layout_json),
      ...(row.forked_from !== null ? { forked_from: String(row.forked_from) } : {}),
    };
  }

  canAutoTitleSession(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM sessions_meta WHERE id = ? AND custom_title IS NULL").get(id);
  }

  setSessionCustomTitle(id: string, customTitle: string): WorkbenchSessionMeta | null {
    const existing = this.getSessionMeta(id);
    if (!existing) return null;
    const trimmed = customTitle.trim();
    if (!trimmed) return existing;
    this.db
      .prepare("UPDATE sessions_meta SET title = ?, custom_title = ? WHERE id = ?")
      .run(trimmed, trimmed, id);
    return { ...existing, title: trimmed };
  }

  private firstSessionSortKey(pinned: boolean, cwd?: string): string | null {
    if (!pinned && cwd) {
      const canonical = canonicalSessionGroupCwd(cwd);
      const rows = this.db
        .prepare(
          "SELECT cwd, sort_key FROM sessions_meta WHERE pinned = 0 AND archived = 0 AND hidden = 0 AND sort_key != '' ORDER BY sort_key ASC, id ASC",
        )
        .all() as SqlRow[];
      const hit = rows.find((r) => canonicalSessionGroupCwd(String(r.cwd ?? "")) === canonical);
      if (hit) return String(hit.sort_key);
    }
    const row = this.db
      .prepare(
        "SELECT sort_key FROM sessions_meta WHERE pinned = ? AND archived = 0 AND hidden = 0 AND sort_key != '' ORDER BY sort_key ASC LIMIT 1",
      )
      .get(pinned ? 1 : 0) as SqlRow | undefined;
    return row ? String(row.sort_key) : null;
  }

  private computeHeadSessionSortKey(pinned: boolean, cwd?: string): string {
    let firstKey = this.firstSessionSortKey(pinned, cwd);
    if (!firstKey) return midpoint(null, null);
    let candidate = midpoint(null, firstKey);
    if (candidate.length > MAX_SORT_KEY_LENGTH) {
      rebalanceSessionPartition(this.db, pinned, pinned ? undefined : cwd, { recentBaseline: false });
      firstKey = this.firstSessionSortKey(pinned, cwd);
      candidate = midpoint(null, firstKey);
    }
    return candidate;
  }

  private lastSessionSortKey(pinned: boolean): string | null {
    const row = this.db
      .prepare("SELECT sort_key FROM sessions_meta WHERE pinned = ? ORDER BY sort_key DESC LIMIT 1")
      .get(pinned ? 1 : 0) as SqlRow | undefined;
    return row ? String(row.sort_key) : null;
  }

  getSessionMeta(id: string): WorkbenchSessionMeta | null {
    const row = this.db.prepare("SELECT * FROM sessions_meta WHERE id = ?").get(id) as
      | SqlRow
      | undefined;
    return row ? this.mapSessionMeta(row) : null;
  }

  getSessionMetaByNative(agentId: string, nativeSessionId: string): WorkbenchSessionMeta | null {
    const row = this.db
      .prepare("SELECT * FROM sessions_meta WHERE agent_id = ? AND native_session_id = ?")
      .get(agentId, nativeSessionId) as SqlRow | undefined;
    return row ? this.mapSessionMeta(row) : null;
  }

  /** Older Codex versions omit forkedFromId. Strip only the matching agent prefix. */
  getNativeForkParent(agentId: string, nativeSessionId: string): string | undefined {
    const parent = this.getSessionMetaByNative(agentId, nativeSessionId)?.forked_from;
    const prefix = agentId + ":";
    if (!parent?.startsWith(prefix)) return undefined;
    const id = parent.slice(prefix.length);
    return id && id !== nativeSessionId ? id : undefined;
  }

  upsertSessionMeta(input: {
    id?: string;
    nativeSessionId: string;
    agentId: string;
    cwd: string;
    title: string;
    pinned?: boolean;
    unread?: boolean;
    createdAt?: string;
    updatedAt?: string;
    selections?: Record<string, unknown>;
    forkedFrom?: string | null;
    /**
     * Where to assign `sort_key` for brand-new rows:
     * - `"start"` for newly created/forked sessions;
     * - `"chronological"` (default) places discovered/restored sessions by `updated_at DESC` within `(pinned, cwd)`;
     * - `"end"` explicitly appends after the last existing row.
     */
    insertAt?: "start" | "chronological" | "end";
  }): WorkbenchSessionMeta {
    const normalizedCwd = normalizeProjectCwd(input.cwd);
    const existing =
      (input.id ? this.getSessionMeta(input.id) : null) ??
      this.getSessionMetaByNative(input.agentId, input.nativeSessionId);
    const now = nowIso();
    const nonEmptyIso = (value?: string): string | undefined => {
      const trimmed = value?.trim();
      return trimmed ? trimmed : undefined;
    };
    if (existing) {
      const nextPinned = input.pinned ?? existing.pinned;
      const incomingCreatedAt = nonEmptyIso(input.createdAt);
      const incomingUpdatedAt = nonEmptyIso(input.updatedAt);
      const nextUpdatedAt = incomingUpdatedAt ?? (existing.updated_at || now);
      let sortKey = existing.sort_key;
      if (input.pinned !== undefined && input.pinned !== existing.pinned) {
        sortKey = nextPinned
          ? this.computeHeadSessionSortKey(true)
          : computeChronologicalSessionSortKey(this.db, false, normalizedCwd, nextUpdatedAt);
      } else if (input.insertAt === "start") {
        const firstKey = this.firstSessionSortKey(nextPinned, normalizedCwd);
        if (firstKey && existing.sort_key !== firstKey) {
          sortKey = this.computeHeadSessionSortKey(nextPinned, normalizedCwd);
        }
      }
      let nextCreatedAt = existing.created_at || incomingCreatedAt || nextUpdatedAt;
      if (incomingCreatedAt && incomingCreatedAt < nextCreatedAt) nextCreatedAt = incomingCreatedAt;
      if (nextUpdatedAt < nextCreatedAt) nextCreatedAt = nextUpdatedAt;
      const updated: WorkbenchSessionMeta = {
        ...existing,
        cwd: normalizedCwd,
        title: input.title,
        pinned: nextPinned,
        sort_key: sortKey,
        unread: input.unread ?? existing.unread,
        created_at: nextCreatedAt,
        updated_at: nextUpdatedAt,
        selections: input.selections ?? existing.selections,
        ...(input.forkedFrom !== undefined
          ? input.forkedFrom
            ? { forked_from: input.forkedFrom }
            : {}
          : existing.forked_from
            ? { forked_from: existing.forked_from }
            : {}),
      };
      this.db
        .prepare(
          `UPDATE sessions_meta
           SET cwd = ?, title = ?, pinned = ?, sort_key = ?, unread = ?, created_at = ?, updated_at = ?, selections_json = ?, forked_from = ?
           WHERE id = ?`,
        )
        .run(
          updated.cwd,
          updated.title,
          updated.pinned ? 1 : 0,
          updated.sort_key,
          updated.unread ? 1 : 0,
          updated.created_at,
          updated.updated_at,
          JSON.stringify(updated.selections),
          updated.forked_from ?? null,
          updated.id,
        );
      return updated;
    }

    const id = input.id ?? `${input.agentId}:${input.nativeSessionId}`;
    const pinned = input.pinned ?? false;
    const incomingCreated = nonEmptyIso(input.createdAt);
    const incomingUpdated = nonEmptyIso(input.updatedAt);
    const updatedAt = incomingUpdated ?? incomingCreated ?? now;
    const createdAt = incomingCreated && incomingCreated <= updatedAt ? incomingCreated : updatedAt;
    const sortKey =
      input.insertAt === "start"
        ? this.computeHeadSessionSortKey(pinned, normalizedCwd)
        : input.insertAt === "end"
          ? midpoint(this.lastSessionSortKey(pinned), null)
          : computeChronologicalSessionSortKey(this.db, pinned, normalizedCwd, updatedAt);
    const selections = input.selections ?? {};
    const unread = input.unread ?? false;
    this.db
      .prepare(
        `INSERT INTO sessions_meta (id, native_session_id, agent_id, cwd, title, pinned, sort_key, unread, created_at, updated_at, selections_json, forked_from)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.nativeSessionId,
        input.agentId,
        normalizedCwd,
        input.title,
        pinned ? 1 : 0,
        sortKey,
        unread ? 1 : 0,
        createdAt,
        updatedAt,
        JSON.stringify(selections),
        input.forkedFrom ?? null,
      );
    return {
      id,
      native_session_id: input.nativeSessionId,
      agent_id: input.agentId,
      cwd: normalizedCwd,
      title: input.title,
      pinned,
      sort_key: sortKey,
      unread,
      archived: false,
      hidden: false,
      layout: null,
      created_at: createdAt,
      updated_at: updatedAt,
      selections,
      ...(input.forkedFrom ? { forked_from: input.forkedFrom } : {}),
    };
  }

  listSessionsMeta(opts?: {
    cwd?: string;
    agentId?: string;
    sortMode?: SortMode;
    excludeHidden?: boolean;
    limit?: number;
  }): WorkbenchSessionMeta[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts?.cwd) {
      clauses.push("cwd = ?");
      params.push(normalizeProjectCwd(opts.cwd));
    }
    if (opts?.agentId) {
      clauses.push("agent_id = ?");
      params.push(opts.agentId);
    }
    if (opts?.excludeHidden) {
      clauses.push("hidden = 0");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sortMode = opts?.sortMode ?? this.getSettings().sortMode;
    const orderBy =
      sortMode === "manual"
        ? "ORDER BY pinned DESC, sort_key ASC, updated_at DESC, id ASC"
        : "ORDER BY pinned DESC, CASE WHEN pinned = 1 THEN sort_key ELSE '' END ASC, updated_at DESC, id ASC";
    const limitClause =
      typeof opts?.limit === "number" && Number.isInteger(opts.limit) && opts.limit > 0
        ? " LIMIT ?"
        : "";
    if (limitClause) {
      params.push(opts!.limit!);
    }
    const rows = this.db
      .prepare(`SELECT * FROM sessions_meta ${where} ${orderBy}${limitClause}`)
      .all(...params) as SqlRow[];
    return rows.map((r) => this.mapSessionMeta(r));
  }

  updateSessionMeta(
    id: string,
    patch: {
      title?: string;
      pinned?: boolean;
      unread?: boolean;
      archived?: boolean;
      hidden?: boolean;
      updatedAt?: string;
      selections?: Record<string, unknown>;
      layout?: SessionLayout | null;
    },
  ): WorkbenchSessionMeta | null {
    const existing = this.getSessionMeta(id);
    if (!existing) return null;
    const nextArchived = patch.archived ?? existing.archived;
    const nextHidden = patch.hidden ?? existing.hidden;
    const restoringFromHidden =
      (existing.archived && !nextArchived && !nextHidden) ||
      (existing.hidden && !nextHidden && !nextArchived);
    // Hiding a conversation automatically unpins it unless the caller explicitly sets `pinned`.
    const nextPinned =
      patch.pinned !== undefined
        ? patch.pinned
        : patch.archived === true || patch.hidden === true
          ? false
          : existing.pinned;
    const nextUpdatedAt =
      patch.updatedAt ??
      (restoringFromHidden
        ? (() => {
            const now = nowIso();
            return now > existing.updated_at ? now : existing.updated_at;
          })()
        : existing.updated_at);
    let sortKey = existing.sort_key;
    if (restoringFromHidden) {
      sortKey = this.computeHeadSessionSortKey(nextPinned, existing.cwd);
    } else if (nextPinned !== existing.pinned) {
      sortKey = nextPinned
        ? this.computeHeadSessionSortKey(true)
        : computeChronologicalSessionSortKey(this.db, false, existing.cwd, nextUpdatedAt);
    }
    const updated: WorkbenchSessionMeta = {
      ...existing,
      title: patch.title ?? existing.title,
      pinned: nextPinned,
      sort_key: sortKey,
      unread: patch.unread ?? existing.unread,
      archived: nextArchived,
      hidden: patch.hidden ?? existing.hidden,
      updated_at: nextUpdatedAt,
      selections: patch.selections ?? existing.selections,
      layout: patch.layout !== undefined ? patch.layout : existing.layout,
    };
    this.db
      .prepare(
        `UPDATE sessions_meta SET title = ?, pinned = ?, sort_key = ?, unread = ?, archived = ?, hidden = ?, updated_at = ?, selections_json = ?, layout_json = ? WHERE id = ?`,
      )
      .run(
        updated.title,
        updated.pinned ? 1 : 0,
        updated.sort_key,
        updated.unread ? 1 : 0,
        updated.archived ? 1 : 0,
        updated.hidden ? 1 : 0,
        updated.updated_at,
        JSON.stringify(updated.selections),
        updated.layout ? JSON.stringify(updated.layout) : null,
        id,
      );
    return updated;
  }

  reorderSession(
    id: string,
    prevId: string | null,
    nextId: string | null,
    orderedIds?: readonly string[],
  ): WorkbenchSessionMeta | null {
    return this.transaction(() => {
      const target = this.getSessionMeta(id);
      if (!target) return null;
      const prev = prevId ? this.getSessionMeta(prevId) : null;
      const next = nextId ? this.getSessionMeta(nextId) : null;
      if (prevId && !prev) throw new RangeError(`Unknown prev session: ${prevId}`);
      if (nextId && !next) throw new RangeError(`Unknown next session: ${nextId}`);
      if (prev && prev.pinned !== target.pinned) {
        throw new RangeError("Cannot reorder session across pinned/unpinned partitions");
      }
      if (next && next.pinned !== target.pinned) {
        throw new RangeError("Cannot reorder session across pinned/unpinned partitions");
      }

      const hasOrderedIds = Boolean(orderedIds && orderedIds.length > 0 && orderedIds.includes(id));
      const isRecentToManual = !target.pinned && this.getSettings().sortMode === "recent";
      const hasOrderConflict =
        (prev !== null && next !== null && prev.sort_key >= next.sort_key) ||
        (prev !== null && !prev.sort_key) ||
        (next !== null && !next.sort_key);

      let needsFullRebalance = hasOrderedIds || isRecentToManual || hasOrderConflict;
      let fastKey: string | null = null;
      if (!needsFullRebalance) {
        fastKey = midpoint(prev?.sort_key ?? null, next?.sort_key ?? null);
        if (fastKey.length > MAX_SORT_KEY_LENGTH) {
          needsFullRebalance = true;
        }
      }

      if (needsFullRebalance) {
        const scopeCwd = target.pinned ? undefined : target.cwd;
        if (hasOrderedIds && orderedIds) {
          rebalanceSessionPartition(this.db, target.pinned, scopeCwd, {
            orderedIds,
            recentBaseline: false,
          });
        } else {
          const baselineOrder = isRecentToManual
            ? "ORDER BY updated_at DESC, id ASC"
            : "ORDER BY CASE WHEN sort_key != '' THEN 0 ELSE 1 END ASC, sort_key ASC, updated_at DESC, id ASC";
          const canonicalCwd = !target.pinned && scopeCwd ? canonicalSessionGroupCwd(scopeCwd) : null;
          const allRows = this.db
            .prepare(`SELECT id, cwd FROM sessions_meta WHERE pinned = ? ${baselineOrder}`)
            .all(target.pinned ? 1 : 0) as SqlRow[];
          const scopedRows = canonicalCwd
            ? allRows.filter((r) => canonicalSessionGroupCwd(String(r.cwd ?? "")) === canonicalCwd)
            : allRows;
          const without = scopedRows.map((r) => String(r.id)).filter((rowId) => rowId !== id);
          let insertAt = 0;
          if (prevId) {
            const pIdx = without.indexOf(prevId);
            insertAt = pIdx >= 0 ? pIdx + 1 : without.length;
          } else if (nextId) {
            const nIdx = without.indexOf(nextId);
            insertAt = nIdx >= 0 ? nIdx : 0;
          }
          const nextSeq = [...without.slice(0, insertAt), id, ...without.slice(insertAt)];
          rebalanceSessionPartition(this.db, target.pinned, scopeCwd, {
            orderedIds: nextSeq,
            recentBaseline: false,
          });
        }
        return this.getSessionMeta(id);
      }

      this.db.prepare("UPDATE sessions_meta SET sort_key = ? WHERE id = ?").run(fastKey!, id);
      return { ...target, sort_key: fastKey! };
    });
  }

  deleteSessionMeta(id: string): boolean {
    const res = this.db.prepare("DELETE FROM sessions_meta WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  dismissSession(id: string): void {
    this.db
      .prepare(
        `INSERT INTO dismissed_sessions (id, dismissed_at) VALUES (?, ?)
         ON CONFLICT(id) DO UPDATE SET dismissed_at = excluded.dismissed_at`,
      )
      .run(id, nowIso());
  }

  undismissSession(id: string): void {
    this.db.prepare("DELETE FROM dismissed_sessions WHERE id = ?").run(id);
  }

  isSessionDismissed(id: string): boolean {
    const row = this.db
      .prepare("SELECT 1 FROM dismissed_sessions WHERE id = ?")
      .get(id) as SqlRow | undefined;
    return row !== undefined;
  }

  // --- Session sidecar items (auxiliary attribution ONLY — zero message bodies) ---

  private mapSidecarItem(row: SqlRow): SessionSidecarItem {
    return {
      sessionId: String(row.session_id),
      itemKey: String(row.item_key),
      kind: String(row.kind),
      turnIndex: row.turn_index === null ? null : Number(row.turn_index),
      summaryHash: row.summary_hash === null ? null : String(row.summary_hash),
      authorDeviceId: row.author_device_id === null ? null : String(row.author_device_id),
      authorLabel: row.author_label === null ? null : String(row.author_label),
      clientMsgId: row.client_msg_id === null ? null : String(row.client_msg_id),
      createdAt: String(row.created_at),
      extra: parseJson<Record<string, unknown>>(row.extra_json, {}),
    };
  }

  upsertSidecarItem(input: {
    sessionId: string;
    itemKey: string;
    kind: string;
    turnIndex?: number | null;
    summaryHash?: string | null;
    authorDeviceId?: string | null;
    authorLabel?: string | null;
    clientMsgId?: string | null;
    createdAt?: string;
    extra?: Record<string, unknown>;
  }): SessionSidecarItem {
    const extra = input.extra ?? {};
    assertNoForbiddenSidecarKeys(extra);
    const createdAt = input.createdAt ?? nowIso();
    this.db
      .prepare(
        `INSERT INTO session_sidecar_items
           (session_id, item_key, kind, turn_index, summary_hash, author_device_id, author_label, client_msg_id, created_at, extra_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, item_key) DO UPDATE SET
           kind = excluded.kind,
           turn_index = excluded.turn_index,
           summary_hash = excluded.summary_hash,
           author_device_id = excluded.author_device_id,
           author_label = excluded.author_label,
           client_msg_id = excluded.client_msg_id,
           extra_json = excluded.extra_json`,
      )
      .run(
        input.sessionId,
        input.itemKey,
        input.kind,
        input.turnIndex ?? null,
        input.summaryHash ?? null,
        input.authorDeviceId ?? null,
        input.authorLabel ?? null,
        input.clientMsgId ?? null,
        createdAt,
        JSON.stringify(extra),
      );
    return {
      sessionId: input.sessionId,
      itemKey: input.itemKey,
      kind: input.kind,
      turnIndex: input.turnIndex ?? null,
      summaryHash: input.summaryHash ?? null,
      authorDeviceId: input.authorDeviceId ?? null,
      authorLabel: input.authorLabel ?? null,
      clientMsgId: input.clientMsgId ?? null,
      createdAt,
      extra,
    };
  }

  listSidecarItems(sessionId: string): SessionSidecarItem[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM session_sidecar_items WHERE session_id = ? ORDER BY created_at ASC, item_key ASC",
      )
      .all(sessionId) as SqlRow[];
    return rows.map((r) => this.mapSidecarItem(r));
  }

  findSidecarByClientMsgId(sessionId: string, clientMsgId: string): SessionSidecarItem | null {
    const row = this.db
      .prepare(
        "SELECT * FROM session_sidecar_items WHERE session_id = ? AND client_msg_id = ? LIMIT 1",
      )
      .get(sessionId, clientMsgId) as SqlRow | undefined;
    return row ? this.mapSidecarItem(row) : null;
  }

  // --- Profiles & paired clients ---

  private mapProfile(row: SqlRow): ProfileRecord {
    return {
      profileId: String(row.profile_id),
      serverUrl: String(row.server_url),
      userId: String(row.user_id),
      auth: parseNullableJson<ProfileAuthData>(row.auth_json),
      binding: parseNullableJson<ProfileBindingData>(row.binding_json),
      pendingLogin: parseNullableJson<PendingLoginData>(row.pending_login_json),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getProfile(profileId: string): ProfileRecord | null {
    const row = this.db
      .prepare("SELECT * FROM profiles WHERE profile_id = ?")
      .get(profileId) as SqlRow | undefined;
    return row ? this.mapProfile(row) : null;
  }

  listProfiles(): ProfileRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM profiles ORDER BY updated_at DESC")
      .all() as SqlRow[];
    return rows.map((r) => this.mapProfile(r));
  }

  upsertProfileAuth(
    profileId: string,
    serverUrl: string,
    userId: string,
    auth: ProfileAuthData,
  ): ProfileRecord {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO profiles (profile_id, server_url, user_id, auth_json, pending_login_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           server_url = excluded.server_url,
           user_id = excluded.user_id,
           auth_json = excluded.auth_json,
           pending_login_json = NULL,
           updated_at = excluded.updated_at`,
      )
      .run(profileId, serverUrl, userId, JSON.stringify(auth), now, now);
    return this.getProfile(profileId)!;
  }

  /** Normal logout: clears user auth while preserving binding, device keys, and paired client allowlist. */
  clearProfileAuth(profileId: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE profiles SET auth_json = NULL, pending_login_json = NULL, updated_at = ? WHERE profile_id = ?",
      )
      .run(nowIso(), profileId);
    return Number(res.changes) > 0;
  }

  /**
   * Clears a stale or server-revoked device binding while preserving user auth so the device can
   * re-enroll cleanly without signing out. Also removes paired clients bound to the revoked keys.
   */
  clearProfileBinding(profileId: string): boolean {
    return this.transaction(() => {
      this.db.prepare("DELETE FROM paired_clients WHERE profile_id = ?").run(profileId);
      const res = this.db
        .prepare("UPDATE profiles SET binding_json = NULL, updated_at = ? WHERE profile_id = ?")
        .run(nowIso(), profileId);
      return Number(res.changes) > 0;
    });
  }

  upsertProfileBinding(
    profileId: string,
    serverUrl: string,
    userId: string,
    binding: ProfileBindingData,
  ): ProfileRecord {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO profiles (profile_id, server_url, user_id, binding_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           binding_json = excluded.binding_json,
           updated_at = excluded.updated_at`,
      )
      .run(profileId, serverUrl, userId, JSON.stringify(binding), now, now);
    return this.getProfile(profileId)!;
  }

  setPendingLogin(
    profileId: string,
    serverUrl: string,
    userId: string,
    pending: PendingLoginData | null,
  ): ProfileRecord {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO profiles (profile_id, server_url, user_id, pending_login_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(profile_id) DO UPDATE SET
           pending_login_json = excluded.pending_login_json,
           updated_at = excluded.updated_at`,
      )
      .run(profileId, serverUrl, userId, pending ? JSON.stringify(pending) : null, now, now);
    return this.getProfile(profileId)!;
  }

  /** Unbind: removes the profile and cascades deletion of its paired_clients. */
  deleteProfile(profileId: string): boolean {
    return this.transaction(() => {
      if (this.getActiveProfileId() === profileId) {
        this.setActiveProfileId(null);
      }
      const res = this.db.prepare("DELETE FROM profiles WHERE profile_id = ?").run(profileId);
      return Number(res.changes) > 0;
    });
  }

  private mapPairedClient(row: SqlRow): PairedClientRecord {
    return {
      profileId: String(row.profile_id),
      clientPubKey: String(row.client_pub_key),
      clientLabel: String(row.client_label),
      platform: row.platform === null ? null : String(row.platform),
      pairedAt: String(row.paired_at),
      lastSeenAt: row.last_seen_at === null ? null : String(row.last_seen_at),
      role: row.role === "collaborator" ? "collaborator" : "owner",
      shareId: row.share_id == null ? null : String(row.share_id),
      userId: row.user_id == null ? null : String(row.user_id),
      userDisplayName: row.user_display_name == null ? null : String(row.user_display_name),
    };
  }

  listPairedClients(profileId: string): PairedClientRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM paired_clients WHERE profile_id = ? ORDER BY paired_at DESC")
      .all(profileId) as SqlRow[];
    return rows.map((r) => this.mapPairedClient(r));
  }

  getPairedClient(profileId: string, clientPubKey: string): PairedClientRecord | null {
    const row = this.db
      .prepare("SELECT * FROM paired_clients WHERE profile_id = ? AND client_pub_key = ?")
      .get(profileId, clientPubKey) as SqlRow | undefined;
    return row ? this.mapPairedClient(row) : null;
  }

  upsertPairedClient(input: {
    profileId: string;
    clientPubKey: string;
    clientLabel: string;
    platform?: string | null;
    pairedAt?: string;
    lastSeenAt?: string | null;
    role?: PairedClientRole;
    shareId?: string | null;
    userId?: string | null;
    userDisplayName?: string | null;
  }): PairedClientRecord {
    const pairedAt = input.pairedAt ?? nowIso();
    const role: PairedClientRole = input.role === "collaborator" ? "collaborator" : "owner";
    this.db
      .prepare(
        `INSERT INTO paired_clients (
           profile_id, client_pub_key, client_label, platform, paired_at, last_seen_at,
           role, share_id, user_id, user_display_name
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(profile_id, client_pub_key) DO UPDATE SET
           client_label = excluded.client_label,
           platform = excluded.platform,
           last_seen_at = COALESCE(excluded.last_seen_at, paired_clients.last_seen_at),
           role = excluded.role,
           share_id = excluded.share_id,
           user_id = excluded.user_id,
           user_display_name = excluded.user_display_name`,
      )
      .run(
        input.profileId,
        input.clientPubKey,
        input.clientLabel,
        input.platform ?? null,
        pairedAt,
        input.lastSeenAt ?? null,
        role,
        role === "collaborator" ? (input.shareId ?? null) : null,
        input.userId ?? null,
        input.userDisplayName ?? null,
      );
    return this.getPairedClient(input.profileId, input.clientPubKey)!;
  }

  touchPairedClient(profileId: string, clientPubKey: string, seenAt = nowIso()): void {
    this.db
      .prepare(
        "UPDATE paired_clients SET last_seen_at = ? WHERE profile_id = ? AND client_pub_key = ?",
      )
      .run(seenAt, profileId, clientPubKey);
  }

  revokePairedClient(profileId: string, clientPubKey: string): boolean {
    const res = this.db
      .prepare("DELETE FROM paired_clients WHERE profile_id = ? AND client_pub_key = ?")
      .run(profileId, clientPubKey);
    return Number(res.changes) > 0;
  }

  /**
   * Shrink-only revocation for shared-device collaborators: strictly requires `role = 'collaborator'`
   * AND at least one selector (`shareId` or `userId`), so control-plane revocation signals can NEVER
   * delete the device owner's paired clients.
   */
  revokeCollaboratorClients(
    profileId: string,
    filter: { shareId?: string; userId?: string },
  ): string[] {
    const clauses: string[] = [];
    const params: string[] = [profileId];
    if (filter.shareId && filter.shareId.trim().length > 0) {
      clauses.push("share_id = ?");
      params.push(filter.shareId.trim());
    }
    if (filter.userId && filter.userId.trim().length > 0) {
      clauses.push("user_id = ?");
      params.push(filter.userId.trim());
    }
    if (clauses.length === 0) return [];
    const whereSql = `profile_id = ? AND role = 'collaborator' AND (${clauses.join(" OR ")})`;
    const matching = this.db
      .prepare(`SELECT client_pub_key FROM paired_clients WHERE ${whereSql}`)
      .all(...params) as SqlRow[];
    if (matching.length === 0) return [];
    const keys = matching.map((r) => String(r.client_pub_key));
    this.db.prepare(`DELETE FROM paired_clients WHERE ${whereSql}`).run(...params);
    return keys;
  }

  // --- Model Gateway provider bindings (no raw secrets ever stored here) ---

  private mapProviderBinding(row: SqlRow): ProviderBindingRecord {
    const summary = parseJson<AppliedBindingSummary>(row.applied_summary_json, {
      name: "",
      base_url: "",
      key_fingerprint: "",
      format: String(row.source_format),
      models: [],
    });
    return {
      agentId: String(row.agent_id),
      localProviderId: String(row.local_provider_id),
      sourceProviderId: String(row.source_provider_id),
      sourceFormat: String(row.source_format),
      appliedHash: String(row.applied_hash),
      appliedSummary: summary,
      appliedAt: String(row.applied_at),
    };
  }

  listProviderBindings(): ProviderBindingRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM provider_bindings ORDER BY applied_at DESC, agent_id ASC, local_provider_id ASC")
      .all() as SqlRow[];
    return rows.map((r) => this.mapProviderBinding(r));
  }

  listProviderBindingsForAgent(agentId: string): ProviderBindingRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM provider_bindings WHERE agent_id = ? ORDER BY applied_at DESC, local_provider_id ASC")
      .all(agentId) as SqlRow[];
    return rows.map((r) => this.mapProviderBinding(r));
  }

  getProviderBinding(agentId: string, localProviderId: string): ProviderBindingRecord | null {
    const row = this.db
      .prepare("SELECT * FROM provider_bindings WHERE agent_id = ? AND local_provider_id = ?")
      .get(agentId, localProviderId) as SqlRow | undefined;
    return row ? this.mapProviderBinding(row) : null;
  }

  upsertProviderBinding(input: {
    agentId: string;
    localProviderId: string;
    sourceProviderId: string;
    sourceFormat: string;
    appliedHash: string;
    appliedSummary: AppliedBindingSummary;
    appliedAt?: string;
  }): ProviderBindingRecord {
    const appliedAt = input.appliedAt ?? nowIso();
    // Strictly sanitize summary so no extraneous fields can leak into state.db.
    const sanitizedSummary: AppliedBindingSummary = {
      name: input.appliedSummary.name,
      base_url: input.appliedSummary.base_url,
      key_fingerprint: input.appliedSummary.key_fingerprint.slice(0, 16),
      format: input.appliedSummary.format,
      models: [...input.appliedSummary.models],
      ...(input.appliedSummary.model_names && Object.keys(input.appliedSummary.model_names).length > 0
        ? { model_names: { ...input.appliedSummary.model_names } }
        : {}),
      ...(input.appliedSummary.model_reasoning && Object.keys(input.appliedSummary.model_reasoning).length > 0
        ? { model_reasoning: { ...input.appliedSummary.model_reasoning } }
        : {}),
    };
    this.db
      .prepare(
        `INSERT INTO provider_bindings (
           agent_id, local_provider_id, source_provider_id, source_format,
           applied_hash, applied_summary_json, applied_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, local_provider_id) DO UPDATE SET
           source_provider_id = excluded.source_provider_id,
           source_format = excluded.source_format,
           applied_hash = excluded.applied_hash,
           applied_summary_json = excluded.applied_summary_json,
           applied_at = excluded.applied_at`,
      )
      .run(
        input.agentId,
        input.localProviderId,
        input.sourceProviderId,
        input.sourceFormat,
        input.appliedHash,
        JSON.stringify(sanitizedSummary),
        appliedAt,
      );
    return this.getProviderBinding(input.agentId, input.localProviderId)!;
  }

  deleteProviderBinding(agentId: string, localProviderId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM provider_bindings WHERE agent_id = ? AND local_provider_id = ?")
      .run(agentId, localProviderId);
    return Number(res.changes) > 0;
  }

  // --- LAN service identity, settings, paired clients, and outbound peers (decoupled from cloud profiles) ---

  getOrCreateLanIdentity(): LanIdentity {
    const existing = this.getKv<LanIdentity>("lan_identity");
    if (
      existing &&
      typeof existing.deviceId === "string" &&
      existing.deviceId.length > 0 &&
      typeof existing.e2ePublicKey === "string" &&
      existing.e2ePublicKey.length > 0 &&
      typeof existing.e2ePrivateKey === "string" &&
      existing.e2ePrivateKey.length > 0
    ) {
      return existing;
    }
    const keys = generateX25519KeypairSync();
    const created: LanIdentity = {
      deviceId: this.getMachineId(),
      e2ePublicKey: keys.publicKey,
      e2ePrivateKey: keys.privateKey,
      createdAt: nowIso(),
    };
    this.setKv("lan_identity", created);
    return created;
  }

  getOrCreateLanClientIdentity(): LanClientIdentity {
    const existing = this.getKv<LanClientIdentity>("lan_client_identity");
    if (
      existing &&
      typeof existing.clientPublicKey === "string" &&
      existing.clientPublicKey.length > 0 &&
      typeof existing.clientPrivateKey === "string" &&
      existing.clientPrivateKey.length > 0
    ) {
      return existing;
    }
    const keys = generateX25519KeypairSync();
    const created: LanClientIdentity = {
      clientPublicKey: keys.publicKey,
      clientPrivateKey: keys.privateKey,
      createdAt: nowIso(),
    };
    this.setKv("lan_client_identity", created);
    return created;
  }

  getLanSettings(defaultPort?: number): LanSettings {
    const saved = this.getKv<Partial<LanSettings>>("lan_settings");
    return normalizeLanSettings(saved, defaultPort);
  }

  updateLanSettings(patch: Partial<LanSettings>, defaultPort?: number): LanSettings {
    const current = this.getLanSettings(defaultPort);
    const next = normalizeLanSettings({ ...current, ...patch }, defaultPort);
    this.setKv("lan_settings", next);
    return next;
  }

  private mapLanPairedClient(row: SqlRow): LanPairedClientRecord {
    return {
      clientPubKey: String(row.client_pub_key),
      clientLabel: String(row.client_label),
      platform: row.platform === null || row.platform === undefined ? null : String(row.platform),
      allowRelayThrough: Number(row.allow_relay_through) !== 0,
      pairedAt: String(row.paired_at),
      lastSeenAt: row.last_seen_at === null || row.last_seen_at === undefined ? null : String(row.last_seen_at),
    };
  }

  listLanPairedClients(): LanPairedClientRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM lan_paired_clients ORDER BY paired_at DESC, client_pub_key ASC")
      .all() as SqlRow[];
    return rows.map((r) => this.mapLanPairedClient(r));
  }

  getLanPairedClient(clientPubKey: string): LanPairedClientRecord | null {
    const row = this.db
      .prepare("SELECT * FROM lan_paired_clients WHERE client_pub_key = ?")
      .get(clientPubKey) as SqlRow | undefined;
    return row ? this.mapLanPairedClient(row) : null;
  }

  upsertLanPairedClient(input: {
    clientPubKey: string;
    clientLabel: string;
    platform?: string | null;
    allowRelayThrough?: boolean;
    pairedAt?: string;
  }): LanPairedClientRecord {
    const now = input.pairedAt ?? nowIso();
    const existing = this.getLanPairedClient(input.clientPubKey);
    const allowRelay = input.allowRelayThrough ?? existing?.allowRelayThrough ?? true;
    this.db
      .prepare(
        `INSERT INTO lan_paired_clients (
           client_pub_key, client_label, platform, allow_relay_through, paired_at, last_seen_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(client_pub_key) DO UPDATE SET
           client_label = excluded.client_label,
           platform = COALESCE(excluded.platform, lan_paired_clients.platform),
           allow_relay_through = excluded.allow_relay_through,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        input.clientPubKey,
        input.clientLabel,
        input.platform ?? null,
        allowRelay ? 1 : 0,
        existing?.pairedAt ?? now,
        now,
      );
    return this.getLanPairedClient(input.clientPubKey)!;
  }

  updateLanPairedClient(
    clientPubKey: string,
    patch: { allowRelayThrough?: boolean; clientLabel?: string },
  ): LanPairedClientRecord | null {
    const existing = this.getLanPairedClient(clientPubKey);
    if (!existing) return null;
    const nextAllow = patch.allowRelayThrough ?? existing.allowRelayThrough;
    const nextLabel = patch.clientLabel?.trim() || existing.clientLabel;
    this.db
      .prepare("UPDATE lan_paired_clients SET allow_relay_through = ?, client_label = ? WHERE client_pub_key = ?")
      .run(nextAllow ? 1 : 0, nextLabel, clientPubKey);
    return this.getLanPairedClient(clientPubKey);
  }

  touchLanPairedClient(clientPubKey: string): void {
    this.db
      .prepare("UPDATE lan_paired_clients SET last_seen_at = ? WHERE client_pub_key = ?")
      .run(nowIso(), clientPubKey);
  }

  deleteLanPairedClient(clientPubKey: string): boolean {
    const res = this.db
      .prepare("DELETE FROM lan_paired_clients WHERE client_pub_key = ?")
      .run(clientPubKey);
    return Number(res.changes) > 0;
  }

  private mapLanPeer(row: SqlRow): LanPeerRecord {
    return {
      peerDeviceId: String(row.peer_device_id),
      cloudDeviceId: row.cloud_device_id === null || row.cloud_device_id === undefined ? null : String(row.cloud_device_id),
      name: String(row.name),
      deviceColor: row.device_color === null || row.device_color === undefined ? null : String(row.device_color),
      platform: row.platform === null || row.platform === undefined ? null : String(row.platform),
      e2ePublicKey: String(row.e2e_public_key),
      endpoints: parseJson<LanEndpointSpec[]>(row.endpoints_json, []),
      lastGoodEndpoint:
        row.last_good_endpoint === null || row.last_good_endpoint === undefined ? null : String(row.last_good_endpoint),
      pinnedEndpoint:
        row.pinned_endpoint === null || row.pinned_endpoint === undefined ? null : String(row.pinned_endpoint),
      allowRelay: Number(row.allow_relay) !== 0,
      addedAt: String(row.added_at),
      lastConnectedAt:
        row.last_connected_at === null || row.last_connected_at === undefined ? null : String(row.last_connected_at),
    };
  }

  listLanPeers(): LanPeerRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM lan_peers ORDER BY added_at ASC, peer_device_id ASC")
      .all() as SqlRow[];
    return rows.map((r) => this.mapLanPeer(r));
  }

  getLanPeer(peerDeviceId: string): LanPeerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM lan_peers WHERE peer_device_id = ?")
      .get(peerDeviceId) as SqlRow | undefined;
    return row ? this.mapLanPeer(row) : null;
  }

  upsertLanPeer(input: {
    peerDeviceId: string;
    cloudDeviceId?: string | null;
    name: string;
    deviceColor?: string | null;
    platform?: string | null;
    e2ePublicKey: string;
    endpoints: LanEndpointSpec[];
    lastGoodEndpoint?: string | null;
    pinnedEndpoint?: string | null;
    allowRelay?: boolean;
    addedAt?: string;
    lastConnectedAt?: string | null;
  }): LanPeerRecord {
    const existing = this.getLanPeer(input.peerDeviceId);
    const addedAt = input.addedAt ?? existing?.addedAt ?? nowIso();
    const allowRelay = input.allowRelay ?? existing?.allowRelay ?? true;
    const pinnedEndpoint = input.pinnedEndpoint !== undefined ? input.pinnedEndpoint : (existing?.pinnedEndpoint ?? null);
    const lastGoodEndpoint =
      input.lastGoodEndpoint !== undefined ? input.lastGoodEndpoint : (existing?.lastGoodEndpoint ?? null);
    const lastConnectedAt =
      input.lastConnectedAt !== undefined ? input.lastConnectedAt : (existing?.lastConnectedAt ?? null);
    const cloudDeviceId = input.cloudDeviceId !== undefined ? input.cloudDeviceId : (existing?.cloudDeviceId ?? null);
    const deviceColor = input.deviceColor !== undefined ? input.deviceColor : (existing?.deviceColor ?? null);
    const platform = input.platform !== undefined ? input.platform : (existing?.platform ?? null);

    this.db
      .prepare(
        `INSERT INTO lan_peers (
           peer_device_id, cloud_device_id, name, device_color, platform,
           e2e_public_key, endpoints_json, last_good_endpoint, pinned_endpoint,
           allow_relay, added_at, last_connected_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer_device_id) DO UPDATE SET
           cloud_device_id = excluded.cloud_device_id,
           name = excluded.name,
           device_color = excluded.device_color,
           platform = excluded.platform,
           e2e_public_key = excluded.e2e_public_key,
           endpoints_json = excluded.endpoints_json,
           last_good_endpoint = excluded.last_good_endpoint,
           pinned_endpoint = excluded.pinned_endpoint,
           allow_relay = excluded.allow_relay,
           last_connected_at = excluded.last_connected_at`,
      )
      .run(
        input.peerDeviceId,
        cloudDeviceId,
        input.name,
        deviceColor,
        platform,
        input.e2ePublicKey,
        JSON.stringify(input.endpoints),
        lastGoodEndpoint,
        pinnedEndpoint,
        allowRelay ? 1 : 0,
        addedAt,
        lastConnectedAt,
      );
    return this.getLanPeer(input.peerDeviceId)!;
  }

  deleteLanPeer(peerDeviceId: string): boolean {
    const res = this.db.prepare("DELETE FROM lan_peers WHERE peer_device_id = ?").run(peerDeviceId);
    return Number(res.changes) > 0;
  }
}
