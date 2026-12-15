/**
 * Model providers kept by CC Switch (https://github.com/farion1231/cc-switch, MIT, © Jason Young), read from and
 * written to its database on the device (`~/.cc-switch/cc-switch.db`), with full live-config switching matching CC
 * Switch Desktop: switching a provider updates `is_current` in SQLite, updates `~/.cc-switch/settings.json`'s device
 * pointer, and atomically patches the agent's real native configuration (`~/.claude/settings.json`,
 * `~/.codex/config.toml` + `auth.json`, or `~/.gemini/config/config.json`) while preserving all user settings.
 *
 * Refuses to overwrite live files while CC Switch's local proxy takeover is active for that app.
 */

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";

import { installSqliteWarningFilter } from "../../common/warnings.js";
import {
  AA_MANAGED_PROVIDER_KEY,
  activeLaunchEnvForApp,
  aiSdkNpmForFormat,
  buildGooseCustomProviderJson,
  CC_SWITCH_APPS,
  ccSwitchAppOf,
  formatFromAiSdkNpm,
  gooseConfigDir as resolveGooseConfigDir,
  isValidApiFormat,
  isValidReasoningEffort,
  normalizeProviderModels,
  normalizeProviderModelSpecs,
  patchGooseConfigYaml,
  patchKimiConfigToml,
  patchMinimaxConfigYaml,
  patchOpenCodeFamilyLive,
  patchPiLive,
  patchQwenLive,
  PROVIDER_API_FORMATS,
  providerCapabilitiesForAgent,
  providerCapabilitiesForApp,
  REASONING_EFFORTS,
  xdgConfigHome,
  type ActiveProviderPayload,
  type CcSwitchApp,
  type GooseStash,
  type KimiStash,
  type MinimaxStash,
  type OpenCodeStash,
  type PiStash,
  type ProviderAgentId,
  type ProviderApiFormat,
  type ProviderAppCapabilities,
  type ProviderModelSpec,
  type QwenStash,
  type ReasoningEffort,
} from "./provider-formats.js";

installSqliteWarningFilter();

export {
  CC_SWITCH_APPS,
  ccSwitchAppOf,
  PROVIDER_API_FORMATS,
  providerCapabilitiesForAgent,
  providerCapabilitiesForApp,
  REASONING_EFFORTS,
  type CcSwitchApp,
  type ProviderAgentId,
  type ProviderApiFormat,
  type ProviderAppCapabilities,
  type ProviderModelSpec,
  type ReasoningEffort,
};

/** One provider, as the client sees it: its key never leaves the device (`has_key` only). */
export interface CcSwitchProvider {
  id: string;
  name: string;
  /** Absent for the app's own sign-in (CC Switch's "official" providers): there is nothing to point it at. */
  baseUrl?: string;
  /** API wire format / protocol when applicable (e.g. `openai-completions`, `anthropic-messages`). */
  apiFormat?: ProviderApiFormat;
  /** Primary / default model id. */
  model?: string;
  /** Full configured model id list (primary model first when present). */
  models?: string[];
  /** Optional per-model metadata (display name + reasoning effort) when configured. */
  modelSpecs?: ProviderModelSpec[];
  hasKey: boolean;
  /** It is the app's own sign-in, not an address of its own. */
  official: boolean;
  /** CC Switch has it in use for the app. */
  current: boolean;
  website?: string;
}

export interface CcSwitchProviderInput {
  name: string;
  baseUrl: string;
  /** Kept when absent (editing); required for a new one. */
  apiKey?: string;
  /** API wire format; defaults to the agent's default format when omitted on create, or preserves existing on edit. */
  apiFormat?: ProviderApiFormat;
  /** Primary / default model id. An empty string removes it (when not required by the agent). */
  model?: string;
  /** Optional full list of models for multi-model agents. */
  models?: readonly string[];
  /** Optional per-model metadata (display name + reasoning effort). */
  modelSpecs?: readonly ProviderModelSpec[];
}

export interface CcSwitchList {
  available: boolean;
  providers: CcSwitchProvider[];
}

export interface CcSwitchLaunchEnv {
  env?: Record<string, string>;
  /** What it was pointed at cannot be used (a provider that is gone): no process is started, and this says why. */
  error?: string;
}

export interface CcSwitchSwitchResult {
  providerId: string | null;
  provider: CcSwitchProvider | null;
}

export type CcSwitchErrorReason =
  | "cc_switch_missing"
  | "cc_switch_unreadable"
  | "cc_switch_proxy_active"
  | "provider_not_found"
  | "provider_official"
  | "provider_current"
  | "provider_invalid";

export class CcSwitchError extends Error {
  constructor(
    readonly reason: CcSwitchErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "CcSwitchError";
  }
}

export interface CcSwitchStoreOptions {
  /** Override base home directory (default: `os.homedir()`). */
  homeDir?: string;
  /** Override platform (default: `process.platform`). */
  platform?: NodeJS.Platform;
  /** Override env used when resolving XDG/KIMI/CLAUDE/CODEX paths (default: `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Override `~/.claude` directory (default: `$CLAUDE_CONFIG_DIR` or `~/.claude`). */
  claudeDir?: string;
  /** Override `~/.codex` directory (default: `$CODEX_HOME` or `~/.codex`). */
  codexHome?: string;
  /** Override `~/.gemini/config/config.json` path. */
  agyConfigPath?: string;
  /** Override `~/.pi/agent` directory. */
  piAgentDir?: string;
  /** Override `~/.config/opencode/opencode.json` path. */
  opencodeConfigPath?: string;
  /** Override `~/.minimax/config.yaml` path. */
  minimaxConfigPath?: string;
  /** Override `~/.config/kilo/kilo.json` path. */
  kiloConfigPath?: string;
  /** Override `~/.kimi-code/config.toml` path. */
  kimiConfigPath?: string;
  /** Override `~/.qwen` directory. */
  qwenDir?: string;
  /** Override `~/.config/goose` directory. */
  gooseConfigDir?: string;
  /**
   * Delay (ms) before sweeping empty-string hot-unset tombstones from Claude's `settings.json` so open Claude Code
   * sessions immediately drop removed env vars. Set to `0` for immediate clean writes (default: `5000`).
   */
  tombstoneMs?: number;
}

interface ProviderRow {
  id: string;
  name: string;
  settings_config: string;
  website_url: string | null;
  category: string | null;
  is_current: number;
}

/** What a provider points the app at, read from its `settings_config`. */
interface Target {
  baseUrl?: string;
  apiKey?: string;
  apiFormat?: ProviderApiFormat;
  model?: string;
  models?: string[];
  /** Optional per-model metadata (display name + reasoning effort). */
  modelSpecs?: ProviderModelSpec[];
  /** Preserved Pi rich model specs when reading/updating CC Switch `pi` rows. */
  rawPiModels?: Record<string, unknown>[];
  /** Extra variables besides the address, key and model. */
  env?: Record<string, string>;
}

const IS_POSIX = process.platform !== "win32";
const GOOGLE_GEMINI_API_URL = "https://generativelanguage.googleapis.com";

const SETTINGS_POINTER_KEY: Record<CcSwitchApp, string> = {
  claude: "currentProviderClaude",
  codex: "currentProviderCodex",
  agy: "currentProviderAgy",
  pi: "currentProviderPi",
  opencode: "currentProviderOpenCode",
  minimax: "currentProviderMinimax",
  kilo: "currentProviderKilo",
  kimi: "currentProviderKimi",
  qwen: "currentProviderQwen",
  goose: "currentProviderGoose",
  copilot: "currentProviderCopilot",
};

/** The `providers` table as CC Switch keeps it (what a new database made here gets, so CC Switch can adopt it). */
const CREATE_PROVIDERS_SQL = `
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT NOT NULL,
    app_type TEXT NOT NULL,
    name TEXT NOT NULL,
    settings_config TEXT NOT NULL,
    website_url TEXT,
    category TEXT,
    created_at INTEGER,
    sort_index INTEGER,
    notes TEXT,
    icon TEXT,
    icon_color TEXT,
    meta TEXT NOT NULL DEFAULT '{}',
    is_current BOOLEAN NOT NULL DEFAULT 0,
    in_failover_queue BOOLEAN NOT NULL DEFAULT 0,
    cost_multiplier TEXT NOT NULL DEFAULT '1.0',
    limit_daily_usd TEXT,
    limit_monthly_usd TEXT,
    provider_type TEXT,
    PRIMARY KEY (id, app_type)
  );
`;

// ── Claude Code floor / exclusive / hot-unset keys (matching farion1231/cc-switch) ───────────────────────────────

const CLAUDE_FLOOR_TOP = new Set([
  "apiKeyHelper",
  "apiBaseUrl",
  "primaryModel",
  "smallFastModel",
  "apiKey",
  "model",
  "effortLevel",
  "fallbackModel",
  "modelOverrides",
  "modelPicker",
  "advisorModel",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
]);

const CLAUDE_PROTOCOL_SELECTORS = new Set([
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
]);

const CLAUDE_FLOOR_ENV_PREFIXES = ["ANTHROPIC_", "AWS_", "VERTEX_REGION_"] as const;

const CLAUDE_FLOOR_ENV_KEYS = new Set([
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_SCOPES",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
  "MAX_THINKING_TOKENS",
]);

const CLAUDE_EXCLUSIVE_ENV = new Set([
  "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
  "CLAUDE_CODE_DISABLE_ARTIFACT",
  "ENABLE_TOOL_SEARCH",
  "CLAUDE_CODE_DISABLE_THINKING",
  "DISABLE_INTERLEAVED_THINKING",
  "CLAUDE_CODE_ALWAYS_ENABLE_EFFORT",
  "CLAUDE_CODE_EXTRA_BODY",
  "CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING",
  "CLAUDE_CODE_SUBAGENT_MODEL_FORCE",
  "CLAUDE_CODE_AUTO_MODE_SERVER",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDE_CODE_DISABLE_1M_CONTEXT",
  "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT",
  "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
]);

const CLAUDE_HOT_UNSET_ENV = new Set([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME",
  "ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME",
  "ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION",
  "ANTHROPIC_DEFAULT_FABLE_MODEL",
  "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
  "ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION",
  "CLAUDE_CODE_SUBAGENT_MODEL",
  "MAX_THINKING_TOKENS",
]);

function isClaudeFloorEnv(key: string): boolean {
  return (
    CLAUDE_FLOOR_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
    CLAUDE_PROTOCOL_SELECTORS.has(key) ||
    CLAUDE_FLOOR_ENV_KEYS.has(key) ||
    (key.startsWith("CLAUDE_CODE_SKIP_") && key.endsWith("_AUTH"))
  );
}

// ── Codex floor / exclusive keys (matching farion1231/cc-switch) ─────────────────────────────────────────────────

const CODEX_FLOOR_TOP = new Set([
  "model_provider",
  "openai_base_url",
  "model",
  "review_model",
  "model_reasoning_effort",
  "plan_mode_reasoning_effort",
  "disable_response_storage",
  "model_catalog_json",
  "experimental_bearer_token",
  "base_url",
  "wire_api",
]);

const CODEX_ROW_TOP_FIELDS = ["model", "review_model", "model_reasoning_effort", "plan_mode_reasoning_effort"] as const;

const CODEX_EXCLUSIVE_TOP = new Set([
  "web_search",
  "model_context_window",
  "model_auto_compact_token_limit",
  "model_supports_reasoning_summaries",
  "model_verbosity",
]);

// ── Store ────────────────────────────────────────────────────────────────────────────────────────────────────────

export class CcSwitchStore {
  readonly dir: string;
  readonly dbPath: string;
  readonly settingsPath: string;
  readonly liveStatePath: string;
  readonly codexStashPath: string;
  readonly aaStashPath: string;
  private readonly homeDirOpt: string | undefined;
  private readonly platformOpt: NodeJS.Platform | undefined;
  private readonly envOpt: NodeJS.ProcessEnv | undefined;
  private readonly claudeDirOpt: string | undefined;
  private readonly codexHomeOpt: string | undefined;
  private readonly agyConfigPathOpt: string | undefined;
  private readonly piAgentDirOpt: string | undefined;
  private readonly opencodeConfigPathOpt: string | undefined;
  private readonly minimaxConfigPathOpt: string | undefined;
  private readonly kiloConfigPathOpt: string | undefined;
  private readonly kimiConfigPathOpt: string | undefined;
  private readonly qwenDirOpt: string | undefined;
  private readonly gooseConfigDirOpt: string | undefined;
  private readonly tombstoneMs: number;
  private claudeWriteGen = 0;

  constructor(dir: string = path.join(os.homedir(), ".cc-switch"), options: CcSwitchStoreOptions = {}) {
    this.dir = dir;
    this.dbPath = path.join(dir, "cc-switch.db");
    this.settingsPath = path.join(dir, "settings.json");
    this.liveStatePath = path.join(dir, "live-state.json");
    this.codexStashPath = path.join(dir, "codex-login-stash.json");
    this.aaStashPath = path.join(dir, "aa-provider-stash.json");
    this.homeDirOpt = options.homeDir;
    this.platformOpt = options.platform;
    this.envOpt = options.env;
    this.claudeDirOpt = options.claudeDir;
    this.codexHomeOpt = options.codexHome;
    this.agyConfigPathOpt = options.agyConfigPath;
    this.piAgentDirOpt = options.piAgentDir;
    this.opencodeConfigPathOpt = options.opencodeConfigPath;
    this.minimaxConfigPathOpt = options.minimaxConfigPath;
    this.kiloConfigPathOpt = options.kiloConfigPath;
    this.kimiConfigPathOpt = options.kimiConfigPath;
    this.qwenDirOpt = options.qwenDir;
    this.gooseConfigDirOpt = options.gooseConfigDir;
    this.tombstoneMs = options.tombstoneMs ?? 5_000;
  }

  /** CC Switch has kept providers on this device. */
  get available(): boolean {
    return existsSync(this.dbPath);
  }

  /** The currently active provider id for `app` (local `settings.json` pointer first, fallback to DB `is_current`). */
  currentId(app: CcSwitchApp): string | undefined {
    if (!this.available) return undefined;
    return this.#read((db) => this.#currentIdIn(db, app));
  }

  /** Batch-read active provider ids for multiple apps with a single SQLite open and settings read. */
  currentIds(apps: readonly CcSwitchApp[]): Partial<Record<CcSwitchApp, string>> {
    const out: Partial<Record<CcSwitchApp, string>> = {};
    if (!this.available || apps.length === 0) return out;
    const settings = this.#readCcSettings();
    return this.#read((db) => {
      for (const app of apps) {
        const id = this.#currentIdIn(db, app, settings);
        if (id !== undefined) out[app] = id;
      }
      return out;
    });
  }

  /** Whether CC Switch's local proxy takeover is actively managing `app`. */
  isProxyTakeoverActive(app: CcSwitchApp): boolean {
    if (this.#isLiveStateProxy(app)) return true;
    if (!this.available) return false;
    try {
      return this.#read((db) => this.#isDbProxyTakeover(db, app));
    } catch {
      return false;
    }
  }

  /** Batch-inspect current provider ids, existing provider ids, and proxy takeover state in one DB open. */
  inspectApps(apps: readonly CcSwitchApp[]): {
    currentIds: Partial<Record<CcSwitchApp, string>>;
    existingIdsByApp: Partial<Record<CcSwitchApp, Set<string>>>;
    proxyActive: Partial<Record<CcSwitchApp, boolean>>;
  } {
    const currentIds: Partial<Record<CcSwitchApp, string>> = {};
    const existingIdsByApp: Partial<Record<CcSwitchApp, Set<string>>> = {};
    const proxyActive: Partial<Record<CcSwitchApp, boolean>> = {};
    if (apps.length === 0) return { currentIds, existingIdsByApp, proxyActive };

    const liveStateApps = this.#readLiveStateApps();
    for (const app of apps) {
      const entry = asRecord(liveStateApps?.[app]);
      proxyActive[app] = entry?.mode === "proxy";
    }
    if (!this.available) {
      return { currentIds, existingIdsByApp, proxyActive };
    }
    const settings = this.#readCcSettings();
    this.#read((db) => {
      const hasProxyTable = Boolean(
        db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'proxy_config'").get(),
      );
      for (const app of apps) {
        const id = this.#currentIdIn(db, app, settings);
        if (id !== undefined) currentIds[app] = id;
        const rows = db.prepare("SELECT id FROM providers WHERE app_type = ?").all(app) as { id?: string }[];
        const ids = new Set<string>();
        for (const row of rows) {
          if (typeof row.id === "string") ids.add(row.id);
        }
        existingIdsByApp[app] = ids;
        if (!proxyActive[app] && hasProxyTable) {
          const row = db
            .prepare("SELECT live_takeover_active FROM proxy_config WHERE app_type = ?")
            .get(app) as { live_takeover_active?: number } | undefined;
          if (row?.live_takeover_active) proxyActive[app] = true;
        }
      }
    });
    return { currentIds, existingIdsByApp, proxyActive };
  }

  /** The app's providers; a device without CC Switch has none (`available: false`, never an error). */
  list(app: CcSwitchApp): CcSwitchList {
    if (!this.available) return { available: false, providers: [] };
    return {
      available: true,
      providers: this.#read((db) => {
        const activeId = this.#currentIdIn(db, app);
        const rows = db
          .prepare(
            "SELECT id, name, settings_config, website_url, category, is_current FROM providers WHERE app_type = ? ORDER BY COALESCE(sort_index, 2147483647), created_at, name",
          )
          .all(app) as unknown as ProviderRow[];
        return rows.map((row) => toProvider(app, row, activeId));
      }),
    };
  }

  /** One provider as the client sees it. */
  get(app: CcSwitchApp, id: string): CcSwitchProvider | undefined {
    if (!this.available) return undefined;
    return this.#read((db) => {
      const row = this.#rowIn(db, app, id);
      if (!row) return undefined;
      return toProvider(app, row, this.#currentIdIn(db, app));
    });
  }

  /**
   * Switch `app` globally to `id` (or `null` for official/native login), matching CC Switch Desktop:
   * guards against active local proxy takeover, atomically patches the agent's live config on disk while keeping all
   * user settings intact, updates `providers.is_current` in SQLite, and syncs `~/.cc-switch/settings.json`.
   */
  switch(app: CcSwitchApp, id: string | null): CcSwitchSwitchResult {
    if (id !== null && !this.available) {
      throw new CcSwitchError("cc_switch_missing", "CC Switch has no providers on this device");
    }
    this.#assertNotProxyTakeover(app);

    if (!this.available) {
      // No CC Switch DB yet, switching to native/official login just clears live provider config cleanly.
      this.#applyLiveConfig(app, undefined, undefined);
      return { providerId: null, provider: null };
    }

    return this.#write((db) => {
      const prevId = this.#currentIdIn(db, app);
      const prevRow = prevId !== undefined ? this.#rowIn(db, app, prevId) : undefined;

      let targetRow: ProviderRow | undefined;
      if (id !== null) {
        targetRow = this.#rowIn(db, app, id);
        if (targetRow === undefined) {
          throw new CcSwitchError("provider_not_found", `there is no CC Switch provider ${id}`);
        }
      } else {
        // When `id === null`, prefer an existing official row for this app if one exists.
        const rows = db
          .prepare("SELECT id, name, settings_config, website_url, category, is_current FROM providers WHERE app_type = ?")
          .all(app) as unknown as ProviderRow[];
        targetRow = rows.find((row) => isOfficialRow(app, row));
      }

      // Apply live configuration on disk first; if file write fails, DB and pointer remain untouched.
      this.#applyLiveConfig(app, prevRow, targetRow);

      db.prepare("UPDATE providers SET is_current = 0 WHERE app_type = ?").run(app);
      if (targetRow !== undefined) {
        db.prepare("UPDATE providers SET is_current = 1 WHERE app_type = ? AND id = ?").run(app, targetRow.id);
      }
      this.#writeSettingsPointer(app, targetRow?.id ?? null);

      const finalId = targetRow?.id ?? null;
      return {
        providerId: finalId,
        provider: targetRow ? toProvider(app, targetRow, targetRow.id) : null,
      };
    });
  }

  /**
   * The environment of a process of the app started through a specific provider override (`error` when unusable).
   * Kept for legacy callers; normal global switching uses {@link switch} so the agent reads its native live config.
   */
  resolveLaunchEnv(app: CcSwitchApp, id: string): CcSwitchLaunchEnv {
    let row: ProviderRow | undefined;
    try {
      row = this.available ? this.#read((db) => this.#rowIn(db, app, id)) : undefined;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (row === undefined) return { error: `the CC Switch provider it uses is gone (${id})` };
    const target = targetOf(app, row);
    if (target.baseUrl === undefined || !target.apiKey) {
      return { error: `the CC Switch provider "${row.name}" has no address or key of its own` };
    }
    if (app === "claude") {
      return {
        env: {
          ANTHROPIC_API_KEY: "",
          ANTHROPIC_CUSTOM_HEADERS: "",
          CLAUDE_CODE_USE_BEDROCK: "",
          CLAUDE_CODE_USE_VERTEX: "",
          ...(target.env ?? {}),
          ANTHROPIC_BASE_URL: target.baseUrl,
          ANTHROPIC_AUTH_TOKEN: target.apiKey,
          ...(target.model !== undefined ? { ANTHROPIC_MODEL: target.model } : {}),
        },
      };
    }
    if (app === "agy") {
      return {
        env: {
          GOOGLE_GEMINI_BASE_URL: target.baseUrl.replace(/\/+$/u, ""),
          GEMINI_API_KEY: target.apiKey,
          ...(target.model !== undefined ? { GEMINI_MODEL: target.model } : {}),
        },
      };
    }
    return {
      env: {
        OPENAI_BASE_URL: target.baseUrl.replace(/\/+$/u, ""),
        OPENAI_API_KEY: target.apiKey,
        ...(target.model !== undefined ? { CODEX_CONFIG: JSON.stringify({ model: target.model }) } : {}),
      },
    };
  }

  /** The provider's name, or undefined when it is not there. */
  nameOf(app: CcSwitchApp, id: string): string | undefined {
    try {
      return this.get(app, id)?.name;
    } catch {
      return undefined;
    }
  }

  /**
   * Extra process environment variables required by env-backed BYOK agents (`copilot`, `qwen`, `goose`)
   * when a non-official provider is active for `agentId`. Returns `undefined` when official/inactive.
   */
  activeLaunchEnv(agentId: string): Record<string, string> | undefined {
    const app = ccSwitchAppOf(agentId);
    if (!app || (app !== "copilot" && app !== "qwen" && app !== "goose")) return undefined;
    if (!this.available) return undefined;
    try {
      return this.#read((db) => {
        const activeId = this.#currentIdIn(db, app);
        if (!activeId) return undefined;
        const row = this.#rowIn(db, app, activeId);
        if (!row || isOfficialRow(app, row)) return undefined;
        const payload = toActivePayload(app, row);
        return activeLaunchEnvForApp(app, payload);
      });
    } catch {
      return undefined;
    }
  }

  /**
   * Managed model-ID prefix written to an agent's native config when a non-official AA provider is active
   * (e.g. `custom_provider:aa-active/` for MiniMax Code, `aa-active/` for Pi / OpenCode / Kilo / Kimi).
   * Returns `undefined` when the official provider is active or when the agent does not prefix model IDs.
   */
  activeManagedModelPrefix(agentId: string): string | undefined {
    const app = ccSwitchAppOf(agentId);
    if (!app) return undefined;
    const prefix =
      app === "minimax"
        ? `custom_provider:${AA_MANAGED_PROVIDER_KEY}/`
        : app === "pi" || app === "opencode" || app === "kilo" || app === "kimi"
          ? `${AA_MANAGED_PROVIDER_KEY}/`
          : undefined;
    if (!prefix || !this.available) return undefined;
    try {
      return this.#read((db) => {
        const activeId = this.#currentIdIn(db, app);
        if (!activeId) return undefined;
        const row = this.#rowIn(db, app, activeId);
        if (!row || isOfficialRow(app, row)) return undefined;
        return prefix;
      });
    } catch {
      return undefined;
    }
  }

  /** Add a provider (no `id`) or change one of the user's own; re-applies live config when editing the active one. */
  save(app: CcSwitchApp, input: CcSwitchProviderInput, id?: string): CcSwitchProvider {
    const caps = providerCapabilitiesForApp(app);
    const name = input.name.trim();
    const baseUrl = input.baseUrl.trim();
    if (name === "" || baseUrl === "") throw new CcSwitchError("provider_invalid", "a provider needs a name and an address");
    if (id === undefined && !input.apiKey) throw new CcSwitchError("provider_invalid", "a new provider needs a key");
    if (input.apiFormat !== undefined && !caps.supportedFormats.includes(input.apiFormat)) {
      throw new CcSwitchError("provider_invalid", `unsupported API format "${input.apiFormat}" for ${app}`);
    }
    const normalizedModels = normalizeProviderModelSpecs(
      input.model === "" ? undefined : input.model,
      input.models,
      input.modelSpecs,
    );
    if (caps.requiresModel && normalizedModels.models.length === 0) {
      throw new CcSwitchError("provider_invalid", `${app} requires at least one model ID`);
    }
    const effectiveFormat = input.apiFormat ?? caps.defaultFormat;
    return this.#write(
      (db) => {
        const activeId = this.#currentIdIn(db, app);
        if (id === undefined) {
          const newId = randomUUID();
          const order = db
            .prepare("SELECT COALESCE(MAX(sort_index), -1) + 1 AS next FROM providers WHERE app_type = ?")
            .get(app) as { next: number };
          const config = newSettings(
            app,
            name,
            baseUrl,
            input.apiKey as string,
            effectiveFormat,
            normalizedModels.model,
            normalizedModels.models,
            input.modelSpecs !== undefined ? normalizedModels.modelSpecs : undefined,
          );
          db.prepare(
            "INSERT INTO providers (id, app_type, name, settings_config, created_at, sort_index, meta, is_current) VALUES (?, ?, ?, ?, ?, ?, '{}', 0)",
          ).run(newId, app, name, JSON.stringify(config), Date.now(), order.next);
          return toProvider(app, this.#rowIn(db, app, newId) as ProviderRow, activeId);
        }
        const row = this.#rowIn(db, app, id);
        if (row === undefined) throw new CcSwitchError("provider_not_found", `there is no CC Switch provider ${id}`);
        if (isOfficialRow(app, row)) {
          throw new CcSwitchError("provider_official", `"${row.name}" is ${app}'s own sign-in and cannot be edited`);
        }
        const config = changedSettings(
          app,
          parseJson(row.settings_config),
          name,
          baseUrl,
          input.apiKey || undefined,
          input.apiFormat,
          input.model,
          input.models,
          input.modelSpecs !== undefined ? normalizedModels.modelSpecs : undefined,
        );
        const updatedRow: ProviderRow = { ...row, name, settings_config: JSON.stringify(config) };
        if (activeId === id) {
          this.#assertNotProxyTakeover(app);
          this.#applyLiveConfig(app, row, updatedRow);
        }
        db.prepare("UPDATE providers SET name = ?, settings_config = ? WHERE id = ? AND app_type = ?").run(name, updatedRow.settings_config, id, app);
        return toProvider(app, this.#rowIn(db, app, id) as ProviderRow, activeId);
      },
      { createIfMissing: id === undefined },
    );
  }

  /** Remove a provider; refuses the active provider or official rows (matching CC Switch). */
  remove(app: CcSwitchApp, id: string): { removed: boolean } {
    if (!this.available) return { removed: false };
    return this.#write((db) => {
      const row = this.#rowIn(db, app, id);
      if (row === undefined) return { removed: false };
      const activeId = this.#currentIdIn(db, app);
      if (row.is_current || activeId === id) {
        throw new CcSwitchError("provider_current", `"${row.name}" is currently active: switch to another provider first`);
      }
      if (isOfficialRow(app, row)) {
        throw new CcSwitchError("provider_official", `"${row.name}" is ${app}'s own sign-in and cannot be removed`);
      }
      const hasEndpoints = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'provider_endpoints'").get();
      if (hasEndpoints) db.prepare("DELETE FROM provider_endpoints WHERE provider_id = ? AND app_type = ?").run(id, app);
      db.prepare("DELETE FROM providers WHERE id = ? AND app_type = ?").run(id, app);
      return { removed: true };
    });
  }

  // ── Live config application ────────────────────────────────────────────────────────────────────────────────────

  #homeDir(): string {
    return this.homeDirOpt ?? os.homedir();
  }

  #env(): NodeJS.ProcessEnv {
    return this.envOpt ?? process.env;
  }

  #platform(): NodeJS.Platform {
    return this.platformOpt ?? process.platform;
  }

  #claudeSettingsPath(): string {
    const dir = this.claudeDirOpt ?? this.#env().CLAUDE_CONFIG_DIR ?? path.join(this.#homeDir(), ".claude");
    const primary = path.join(dir, "settings.json");
    if (existsSync(primary)) return primary;
    const legacy = path.join(dir, "claude.json");
    return existsSync(legacy) ? legacy : primary;
  }

  #codexHome(): string {
    return this.codexHomeOpt ?? this.#env().CODEX_HOME ?? path.join(this.#homeDir(), ".codex");
  }

  #agyConfigPath(): string {
    return this.agyConfigPathOpt ?? path.join(this.#homeDir(), ".gemini", "config", "config.json");
  }

  #piAgentDir(): string {
    return this.piAgentDirOpt ?? this.#env().PI_CODING_AGENT_DIR ?? path.join(this.#homeDir(), ".pi", "agent");
  }

  #opencodeConfigPath(): string {
    if (this.opencodeConfigPathOpt) return this.opencodeConfigPathOpt;
    return path.join(xdgConfigHome(this.#homeDir(), this.#env()), "opencode", "opencode.json");
  }

  #minimaxConfigPath(): string {
    return this.minimaxConfigPathOpt ?? path.join(this.#homeDir(), ".minimax", "config.yaml");
  }

  #kiloConfigPath(): string {
    if (this.kiloConfigPathOpt) return this.kiloConfigPathOpt;
    const dir = path.join(xdgConfigHome(this.#homeDir(), this.#env()), "kilo");
    const primary = path.join(dir, "kilo.json");
    if (existsSync(primary)) return primary;
    const legacy = path.join(dir, "opencode.json");
    return existsSync(legacy) ? legacy : primary;
  }

  #kimiConfigPath(): string {
    if (this.kimiConfigPathOpt) return this.kimiConfigPathOpt;
    const kimiHome = this.#env().KIMI_CODE_HOME?.trim() || path.join(this.#homeDir(), ".kimi-code");
    return path.join(kimiHome, "config.toml");
  }

  #qwenDir(): string {
    return this.qwenDirOpt ?? path.join(this.#homeDir(), ".qwen");
  }

  #gooseConfigDir(): string {
    return this.gooseConfigDirOpt ?? resolveGooseConfigDir(this.#homeDir(), this.#platform(), this.#env());
  }

  #readAaStash(): Record<string, unknown> {
    if (!existsSync(this.aaStashPath)) return {};
    try {
      return parseJsonStrict(readFileSync(this.aaStashPath, "utf8"));
    } catch {
      return {};
    }
  }

  #writeAaStashKey(key: string, value: unknown): void {
    const stash = this.#readAaStash();
    if (value === undefined) {
      if (!(key in stash)) return;
      delete stash[key];
    } else {
      stash[key] = value;
    }
    writePrivateAtomic(this.aaStashPath, `${JSON.stringify(stash, null, 2)}\n`);
  }

  #readCcSettings(): Record<string, unknown> {
    if (!existsSync(this.settingsPath)) return {};
    try {
      return parseJsonStrict(readFileSync(this.settingsPath, "utf8"));
    } catch {
      return {};
    }
  }

  #writeSettingsPointer(app: CcSwitchApp, providerId: string | null): void {
    if (!existsSync(this.settingsPath)) return;
    let settings: Record<string, unknown>;
    try {
      settings = parseJsonStrict(readFileSync(this.settingsPath, "utf8"));
    } catch {
      return;
    }
    const key = SETTINGS_POINTER_KEY[app];
    if (providerId === null) delete settings[key];
    else settings[key] = providerId;
    writePrivateAtomic(this.settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }

  #readLiveStateApps(): Record<string, unknown> | undefined {
    if (!existsSync(this.liveStatePath)) return undefined;
    try {
      const liveState = parseJsonStrict(readFileSync(this.liveStatePath, "utf8"));
      return asRecord(liveState.apps);
    } catch {
      return undefined;
    }
  }

  #isLiveStateProxy(app: CcSwitchApp): boolean {
    const apps = this.#readLiveStateApps();
    const entry = asRecord(apps?.[app]);
    return entry?.mode === "proxy";
  }

  #isDbProxyTakeover(db: DatabaseSync, app: CcSwitchApp): boolean {
    const hasTable = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'proxy_config'").get();
    if (!hasTable) return false;
    const row = db
      .prepare("SELECT live_takeover_active FROM proxy_config WHERE app_type = ?")
      .get(app) as { live_takeover_active?: number } | undefined;
    return Boolean(row?.live_takeover_active);
  }

  #assertNotProxyTakeover(app: CcSwitchApp): void {
    if (this.#isLiveStateProxy(app)) {
      throw new CcSwitchError("cc_switch_proxy_active", `CC Switch local proxy is managing ${app}: switch or disable proxy in CC Switch first`);
    }
    if (this.available) {
      const takeover = this.#read((db) => this.#isDbProxyTakeover(db, app));
      if (takeover) {
        throw new CcSwitchError("cc_switch_proxy_active", `CC Switch local proxy is managing ${app}: switch or disable proxy in CC Switch first`);
      }
    }
  }

  #applyLiveConfig(app: CcSwitchApp, prev: ProviderRow | undefined, target: ProviderRow | undefined): void {
    if (app === "claude") {
      this.#applyClaudeLive(prev, target);
      return;
    }
    if (app === "codex") {
      this.#applyCodexLive(prev, target);
      return;
    }
    if (app === "agy") {
      this.#applyAgyLive(prev, target);
      return;
    }
    const payload = target && !isOfficialRow(app, target) ? toActivePayload(app, target) : undefined;
    if (target && !isOfficialRow(app, target) && !payload) {
      throw new CcSwitchError("provider_invalid", `provider "${target.name}" is missing base_url or api_key`);
    }
    if (app === "pi") {
      this.#applyPiLive(payload);
    } else if (app === "opencode") {
      this.#applyOpenCodeFamilyLive(this.#opencodeConfigPath(), "opencode", "https://opencode.ai/config.json", payload);
    } else if (app === "kilo") {
      this.#applyOpenCodeFamilyLive(this.#kiloConfigPath(), "kilo", "https://app.kilo.ai/config.json", payload);
    } else if (app === "minimax") {
      this.#applyMinimaxLive(payload);
    } else if (app === "kimi") {
      this.#applyKimiLive(payload);
    } else if (app === "qwen") {
      this.#applyQwenLive(payload);
    } else if (app === "goose") {
      this.#applyGooseLive(payload);
    }
    // `copilot` is pure launch-env BYOK (`activeLaunchEnv("copilot")`); no native file write required.
  }

  #applyPiLive(target: ActiveProviderPayload | undefined): void {
    const dir = this.#piAgentDir();
    const modelsPath = path.join(dir, "models.json");
    const settingsPath = path.join(dir, "settings.json");
    if (!target && !existsSync(modelsPath) && !existsSync(settingsPath)) return;
    const modelsDoc = readJsonObjectOrEmpty(modelsPath, "Pi models.json");
    const settingsDoc = readJsonObjectOrEmpty(settingsPath, "Pi settings.json");
    const prevStash = asRecord(this.#readAaStash().pi) as PiStash | undefined;
    const res = patchPiLive(modelsDoc, settingsDoc, target, prevStash);
    writePrivateAtomic(modelsPath, `${JSON.stringify(res.modelsDoc, null, 2)}\n`);
    writePrivateAtomic(settingsPath, `${JSON.stringify(res.settingsDoc, null, 2)}\n`);
    this.#writeAaStashKey("pi", res.nextStash);
  }

  #applyOpenCodeFamilyLive(
    configPath: string,
    stashKey: "opencode" | "kilo",
    schemaUrl: string,
    target: ActiveProviderPayload | undefined,
  ): void {
    if (!target && !existsSync(configPath)) return;
    const doc = readJsonObjectOrEmpty(configPath, `${stashKey} config`);
    const prevStash = asRecord(this.#readAaStash()[stashKey]) as OpenCodeStash | undefined;
    const res = patchOpenCodeFamilyLive(doc, target, prevStash, schemaUrl);
    writePrivateAtomic(configPath, `${JSON.stringify(res.configDoc, null, 2)}\n`);
    this.#writeAaStashKey(stashKey, res.nextStash);
  }

  #applyMinimaxLive(target: ActiveProviderPayload | undefined): void {
    const configPath = this.#minimaxConfigPath();
    if (!target && !existsSync(configPath)) return;
    const existingText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const prevStash = asRecord(this.#readAaStash().minimax) as MinimaxStash | undefined;
    const res = patchMinimaxConfigYaml(existingText, target, prevStash);
    writePrivateAtomic(configPath, res.yaml);
    this.#writeAaStashKey("minimax", res.nextStash);
  }

  #applyKimiLive(target: ActiveProviderPayload | undefined): void {
    const configPath = this.#kimiConfigPath();
    if (!target && !existsSync(configPath)) return;
    const existingText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const prevStash = asRecord(this.#readAaStash().kimi) as KimiStash | undefined;
    const res = patchKimiConfigToml(existingText, target, prevStash);
    writePrivateAtomic(configPath, res.toml);
    this.#writeAaStashKey("kimi", res.nextStash);
  }

  #applyQwenLive(target: ActiveProviderPayload | undefined): void {
    const dir = this.#qwenDir();
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    if (!target && !existsSync(settingsPath) && !existsSync(envPath)) return;
    const settingsDoc = readJsonObjectOrEmpty(settingsPath, "Qwen settings.json");
    const envText = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
    const prevStash = asRecord(this.#readAaStash().qwen) as QwenStash | undefined;
    const res = patchQwenLive(settingsDoc, envText, target, prevStash);
    writePrivateAtomic(settingsPath, `${JSON.stringify(res.settingsDoc, null, 2)}\n`);
    if (res.envText || existsSync(envPath)) {
      writePrivateAtomic(envPath, res.envText);
    }
    this.#writeAaStashKey("qwen", res.nextStash);
  }

  #applyGooseLive(target: ActiveProviderPayload | undefined): void {
    const dir = this.#gooseConfigDir();
    const configPath = path.join(dir, "config.yaml");
    const customPath = path.join(dir, "custom_providers", `${AA_MANAGED_PROVIDER_KEY}.json`);
    if (!target && !existsSync(configPath) && !existsSync(customPath)) return;
    const existingText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const prevStash = asRecord(this.#readAaStash().goose) as GooseStash | undefined;
    const res = patchGooseConfigYaml(existingText, target, prevStash);
    if (target) {
      writePrivateAtomic(customPath, `${JSON.stringify(buildGooseCustomProviderJson(target), null, 2)}\n`);
    } else if (existsSync(customPath)) {
      try {
        unlinkSync(customPath);
      } catch {
        // Ignore cleanup errors if already removed.
      }
    }
    if (res.yaml || existsSync(configPath)) {
      writePrivateAtomic(configPath, res.yaml);
    }
    this.#writeAaStashKey("goose", res.nextStash);
  }

  #applyClaudeLive(prevRow: ProviderRow | undefined, targetRow: ProviderRow | undefined): void {
    const filePath = this.#claudeSettingsPath();
    const live = readJsonObjectOrEmpty(filePath, "Claude settings.json");
    const prevProj = prevRow ? claudeProjection(parseJson(prevRow.settings_config)) : undefined;
    const targetProj =
      targetRow && !isOfficialRow("claude", targetRow)
        ? claudeProjection(parseJson(targetRow.settings_config))
        : emptyClaudeProjection();

    const prevLiveEnv = asRecord(live.env) ? { ...(live.env as Record<string, unknown>) } : {};

    // 1. Clear floor top-level keys, then apply target top-level floor keys.
    for (const key of CLAUDE_FLOOR_TOP) delete live[key];
    for (const [key, value] of Object.entries(targetProj.top)) live[key] = value;

    // 2. Patch `env`: clear floor keys, drop prev's unchanged exclusive keys, apply target floor + exclusive keys.
    const nextEnv: Record<string, unknown> = { ...prevLiveEnv };
    for (const key of Object.keys(nextEnv)) {
      if (isClaudeFloorEnv(key)) delete nextEnv[key];
    }
    if (prevProj) {
      for (const [key, prevVal] of Object.entries(prevProj.exclusive)) {
        if (jsonEqual(nextEnv[key], prevVal)) delete nextEnv[key];
      }
    }
    for (const [key, value] of Object.entries(targetProj.env)) nextEnv[key] = value;
    for (const [key, value] of Object.entries(targetProj.exclusive)) nextEnv[key] = value;

    // 3. Hot-unset tombstones so running Claude Code sessions drop removed connection/key vars immediately.
    const tombstones: string[] = [];
    if (this.tombstoneMs > 0) {
      for (const key of CLAUDE_HOT_UNSET_ENV) {
        if (typeof prevLiveEnv[key] === "string" && prevLiveEnv[key] !== "" && !(key in nextEnv)) {
          nextEnv[key] = "";
          tombstones.push(key);
        }
      }
    }

    if (Object.keys(nextEnv).length > 0 || "env" in live) {
      live.env = nextEnv;
    }

    const gen = ++this.claudeWriteGen;
    writePrivateAtomic(filePath, `${JSON.stringify(live, null, 2)}\n`);

    if (tombstones.length > 0) {
      this.#scheduleClaudeTombstoneSweep(filePath, tombstones, gen, Date.now() + this.tombstoneMs);
    }
  }

  #scheduleClaudeTombstoneSweep(filePath: string, keys: string[], gen: number, deadlineMs: number): void {
    const remaining = Math.max(1, deadlineMs - Date.now());
    const timer = setTimeout(() => {
      if (Date.now() < deadlineMs) {
        this.#scheduleClaudeTombstoneSweep(filePath, keys, gen, deadlineMs);
        return;
      }
      if (this.claudeWriteGen !== gen) return;
      try {
        if (!existsSync(filePath)) return;
        const current = parseJsonStrict(readFileSync(filePath, "utf8"));
        const env = asRecord(current.env);
        if (!env) return;
        let changed = false;
        for (const key of keys) {
          if (env[key] === "") {
            delete env[key];
            changed = true;
          }
        }
        if (changed) {
          writePrivateAtomic(filePath, `${JSON.stringify(current, null, 2)}\n`);
        }
      } catch {
        // Best-effort cleanup; empty strings are treated as unset by Claude Code.
      }
    }, remaining);
    timer.unref();
  }

  #applyCodexLive(prevRow: ProviderRow | undefined, targetRow: ProviderRow | undefined): void {
    const codexHome = this.#codexHome();
    const configPath = path.join(codexHome, "config.toml");
    const authPath = path.join(codexHome, "auth.json");
    const existingText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";

    const ccSettings = this.#readCcSettings();
    const unifyHistory = ccSettings.unifyCodexSessionHistory === true;
    const preserveOfficialAuth = ccSettings.preserveCodexOfficialAuthOnSwitch !== false;

    const prevParsed = prevRow ? parseCodexProvider(prevRow) : undefined;
    const targetIsOfficial = targetRow === undefined || isOfficialRow("codex", targetRow);
    const targetParsed = targetRow ? parseCodexProvider(targetRow) : undefined;

    // 1. Handle `auth.json` (preserving ChatGPT OAuth login by default, matching CC Switch).
    if (targetIsOfficial) {
      if (!existsSync(authPath)) {
        this.#restoreCodexStashIfPresent(authPath);
      }
    } else if (!preserveOfficialAuth && existsSync(authPath)) {
      this.#stashCodexAuthIfOAuth(authPath);
    }
    const loginOnDisk = codexAuthHasOAuthLogin(authPath);

    // 2. Patch `config.toml` preserving all user sections and non-floor top-level keys.
    const doc = splitTomlDocument(existingText);

    // Clear floor top-level keys and unchanged prev exclusive keys.
    const prevExclusive = prevParsed?.exclusive ?? {};
    doc.topLines = filterTomlTopLines(doc.topLines, (key, rawValue) => {
      if (CODEX_FLOOR_TOP.has(key)) return false;
      if (CODEX_EXCLUSIVE_TOP.has(key) && key in prevExclusive && rawValue.trim() === prevExclusive[key]?.trim()) {
        return false;
      }
      return true;
    });

    // Remove CC Switch's provider sections (and previous provider's table if custom).
    const tablesToDrop = new Set(["model_providers.custom", "model_providers.cc-switch-official"]);
    if (prevParsed?.tableId && prevParsed.tableId !== "openai") {
      tablesToDrop.add(`model_providers.${prevParsed.tableId}`);
    }
    doc.sections = doc.sections.filter((sec) => !tablesToDrop.has(sec.name));

    const newTopEntries: string[] = [];
    if (targetParsed) {
      for (const field of CODEX_ROW_TOP_FIELDS) {
        const raw = targetParsed.top[field];
        if (raw !== undefined) newTopEntries.push(`${field} = ${raw}`);
      }
      for (const [key, raw] of Object.entries(targetParsed.exclusive)) {
        // Avoid duplicating if user already kept a custom value on top-level.
        doc.topLines = filterTomlTopLines(doc.topLines, (existingKey) => existingKey !== key);
        newTopEntries.push(`${key} = ${raw}`);
      }
    }

    let customSection: TomlSection | undefined;
    if (targetIsOfficial) {
      if (unifyHistory) {
        newTopEntries.push('model_provider = "custom"');
        customSection = {
          name: "model_providers.custom",
          headerLine: "[model_providers.custom]",
          bodyLines: [
            'name = "OpenAI"',
            "requires_openai_auth = true",
            "supports_websockets = true",
            'wire_api = "responses"',
          ],
        };
      }
    } else if (targetParsed) {
      if (!targetParsed.baseUrl) {
        throw new CcSwitchError("provider_invalid", `Codex provider "${targetRow!.name}" has no base_url`);
      }
      newTopEntries.push('model_provider = "custom"');
      const bodyLines: string[] = [
        `name = ${tomlString(targetRow!.name)}`,
        `base_url = ${tomlString(targetParsed.baseUrl)}`,
        `wire_api = ${tomlString(targetParsed.wireApi ?? "responses")}`,
      ];
      if (targetParsed.envKey) {
        bodyLines.push(`env_key = ${tomlString(targetParsed.envKey)}`);
        bodyLines.push(`requires_openai_auth = ${loginOnDisk ? "true" : "false"}`);
      } else if (targetParsed.apiKey) {
        bodyLines.push(`requires_openai_auth = ${loginOnDisk ? "true" : "false"}`);
        bodyLines.push(`experimental_bearer_token = ${tomlString(targetParsed.apiKey)}`);
      } else {
        bodyLines.push("requires_openai_auth = false");
      }
      for (const [k, rawVal] of Object.entries(targetParsed.extraTableEntries)) {
        bodyLines.push(`${k} = ${rawVal}`);
      }
      customSection = {
        name: "model_providers.custom",
        headerLine: "[model_providers.custom]",
        bodyLines,
      };
    }

    if (newTopEntries.length > 0) {
      let insertAt = doc.topLines.length;
      while (insertAt > 0 && doc.topLines[insertAt - 1]!.trim() === "") insertAt--;
      doc.topLines.splice(insertAt, 0, ...newTopEntries);
    }
    if (customSection) {
      doc.sections.push(customSection);
    }

    const rendered = renderTomlDocument(doc);
    writePrivateAtomic(configPath, rendered);
  }

  #stashCodexAuthIfOAuth(authPath: string): void {
    try {
      const auth = parseJsonStrict(readFileSync(authPath, "utf8"));
      if (!hasOAuthTokens(auth)) return;
      const stash = existsSync(this.codexStashPath) ? parseJson(readFileSync(this.codexStashPath, "utf8")) : {};
      const logins = asRecord(stash.logins) ? { ...(stash.logins as Record<string, unknown>) } : {};
      const tokens = asRecord(auth.tokens);
      const id = (typeof tokens?.account_id === "string" && tokens.account_id) || "default";
      logins[id] = auth;
      writePrivateAtomic(
        this.codexStashPath,
        `${JSON.stringify({ logins, last: id, version: 1 }, null, 2)}\n`,
      );
      unlinkSync(authPath);
    } catch {
      // Never lose auth.json if stashing fails.
    }
  }

  #restoreCodexStashIfPresent(authPath: string): void {
    if (!existsSync(this.codexStashPath)) return;
    try {
      const stash = parseJsonStrict(readFileSync(this.codexStashPath, "utf8"));
      const logins = asRecord(stash.logins);
      const last = typeof stash.last === "string" ? stash.last : undefined;
      const candidate = (last && logins?.[last]) || (logins ? Object.values(logins)[0] : undefined);
      if (candidate && asRecord(candidate)) {
        writePrivateAtomic(authPath, `${JSON.stringify(candidate, null, 2)}\n`);
      }
    } catch {
      // Best-effort restore.
    }
  }

  #applyAgyLive(prevRow: ProviderRow | undefined, targetRow: ProviderRow | undefined): void {
    const filePath = this.#agyConfigPath();
    const prevProj = prevRow ? agyProjection(parseJson(prevRow.settings_config), isOfficialRow("agy", prevRow)) : undefined;
    const targetProj = targetRow
      ? agyProjection(parseJson(targetRow.settings_config), isOfficialRow("agy", targetRow))
      : { gateway: undefined, models: undefined, caCertPath: undefined };

    if (!targetProj.gateway && !targetProj.caCertPath && !existsSync(filePath)) {
      return;
    }

    const live = readJsonObjectOrEmpty(filePath, "Antigravity config.json");
    delete live.gateway;
    delete live.models;
    if (prevProj?.caCertPath !== undefined && live.caCertPath === prevProj.caCertPath) {
      delete live.caCertPath;
    }
    if (targetProj.gateway) {
      live.gateway = targetProj.gateway;
      if (targetProj.models !== undefined) live.models = targetProj.models;
    }
    if (targetProj.caCertPath !== undefined) {
      live.caCertPath = targetProj.caCertPath;
    }

    writePrivateAtomic(filePath, `${JSON.stringify(live, null, 2)}\n`);
  }

  // ── SQLite helpers ─────────────────────────────────────────────────────────────────────────────────────────────

  #currentIdIn(
    db: DatabaseSync,
    app: CcSwitchApp,
    settings = this.#readCcSettings(),
  ): string | undefined {
    const localId = settings[SETTINGS_POINTER_KEY[app]];
    if (typeof localId === "string" && localId.trim() !== "") {
      if (this.#rowIn(db, app, localId) !== undefined) return localId;
    }
    const row = db
      .prepare("SELECT id FROM providers WHERE app_type = ? AND is_current = 1 LIMIT 1")
      .get(app) as { id?: string } | undefined;
    return typeof row?.id === "string" ? row.id : undefined;
  }

  #rowIn(db: DatabaseSync, app: CcSwitchApp, id: string): ProviderRow | undefined {
    return db
      .prepare("SELECT id, name, settings_config, website_url, category, is_current FROM providers WHERE app_type = ? AND id = ?")
      .get(app, id) as unknown as ProviderRow | undefined;
  }

  #open(readOnly: boolean, createIfMissing = false): DatabaseSync {
    if (!existsSync(this.dbPath)) {
      if (!createIfMissing) throw new CcSwitchError("cc_switch_missing", "CC Switch has no providers on this device");
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (IS_POSIX) chmodSync(this.dir, 0o700);
      try {
        const fresh = new DatabaseSync(this.dbPath);
        fresh.exec(CREATE_PROVIDERS_SQL);
        fresh.close();
        if (IS_POSIX) chmodSync(this.dbPath, 0o600);
      } catch (error) {
        throw new CcSwitchError("cc_switch_unreadable", `CC Switch's database cannot be created: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      const db = new DatabaseSync(this.dbPath, { readOnly });
      db.exec(`PRAGMA busy_timeout = ${readOnly ? 500 : 5000}`);
      return db;
    } catch (error) {
      throw new CcSwitchError("cc_switch_unreadable", `CC Switch's database cannot be opened: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #read<T>(run: (db: DatabaseSync) => T): T {
    const db = this.#open(true);
    try {
      return run(db);
    } finally {
      db.close();
    }
  }

  #write<T>(run: (db: DatabaseSync) => T, options: { createIfMissing?: boolean } = {}): T {
    const db = this.#open(false, options.createIfMissing === true);
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = run(db);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    } finally {
      db.close();
    }
  }
}

// ── Projections & row parsing ────────────────────────────────────────────────────────────────────────────────────

function isOfficialRow(app: CcSwitchApp, row: ProviderRow): boolean {
  if (row.category?.trim().toLowerCase() === "official") return true;
  const target = targetOf(app, row);
  return target.baseUrl === undefined && !target.apiKey;
}

function toProvider(app: CcSwitchApp, row: ProviderRow, activeId: string | undefined): CcSwitchProvider {
  const target = targetOf(app, row);
  const official = isOfficialRow(app, row);
  const normalizedModels = normalizeProviderModelSpecs(target.model, target.models, target.modelSpecs);
  return {
    id: row.id,
    name: row.name,
    ...(target.baseUrl !== undefined ? { baseUrl: target.baseUrl } : {}),
    ...(target.apiFormat !== undefined ? { apiFormat: target.apiFormat } : {}),
    ...(normalizedModels.model !== undefined ? { model: normalizedModels.model } : {}),
    ...(normalizedModels.models.length > 0 ? { models: normalizedModels.models } : {}),
    ...(hasRichSpecs(normalizedModels.modelSpecs) ? { modelSpecs: normalizedModels.modelSpecs } : {}),
    hasKey: Boolean(target.apiKey),
    official,
    current: activeId !== undefined ? row.id === activeId : Boolean(row.is_current),
    ...(row.website_url ? { website: row.website_url } : {}),
  };
}

function toActivePayload(app: CcSwitchApp, row: ProviderRow): ActiveProviderPayload | undefined {
  const target = targetOf(app, row);
  if (!target.baseUrl || !target.apiKey) return undefined;
  const caps = providerCapabilitiesForApp(app);
  const normalized = normalizeProviderModelSpecs(target.model, target.models, target.modelSpecs);
  return {
    name: row.name,
    baseUrl: target.baseUrl,
    apiKey: target.apiKey,
    apiFormat: target.apiFormat ?? caps.defaultFormat,
    ...(normalized.model !== undefined ? { model: normalized.model } : {}),
    models: normalized.models,
    ...(normalized.modelSpecs.length > 0 ? { modelSpecs: normalized.modelSpecs } : {}),
    ...(target.rawPiModels ? { rawPiModels: target.rawPiModels } : {}),
  };
}

interface ClaudeProjection {
  top: Record<string, unknown>;
  env: Record<string, unknown>;
  exclusive: Record<string, unknown>;
}

function emptyClaudeProjection(): ClaudeProjection {
  return { top: {}, env: {}, exclusive: {} };
}

function claudeProjection(settings: Record<string, unknown>): ClaudeProjection {
  const top: Record<string, unknown> = {};
  const env: Record<string, unknown> = {};
  const exclusive: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(settings)) {
    if (CLAUDE_FLOOR_TOP.has(key)) top[key] = value;
  }
  const rawEnv = asRecord(settings.env);
  if (rawEnv) {
    for (const [key, value] of Object.entries(rawEnv)) {
      if (isClaudeFloorEnv(key)) env[key] = value;
      else if (CLAUDE_EXCLUSIVE_ENV.has(key)) exclusive[key] = value;
    }
  }
  const bedrock = env.CLAUDE_CODE_USE_BEDROCK;
  if ((bedrock === true || bedrock === 1 || bedrock === "1" || bedrock === "true") && "apiKey" in top) {
    if (!("AWS_BEARER_TOKEN_BEDROCK" in env)) {
      env.AWS_BEARER_TOKEN_BEDROCK = top.apiKey;
    }
    delete top.apiKey;
  }
  return { top, env, exclusive };
}

interface AgyProjectionResult {
  gateway?: Record<string, unknown>;
  models?: unknown;
  caCertPath?: string;
}

function agyProjection(settings: Record<string, unknown>, official: boolean): AgyProjectionResult {
  if (official) return {};
  const env = strings(settings.env);
  const apiKey = env.GEMINI_API_KEY?.trim();
  if (!apiKey) return {};
  const opts = asRecord(settings.gateway);
  const wireProtocol = opts?.wireProtocol === "openai" ? "openai" : "genai";
  const rawUrl = env.GOOGLE_GEMINI_BASE_URL?.trim() || GOOGLE_GEMINI_API_URL;
  const url = rawUrl.replace(/\/+$/u, "");

  const customHeaders: Record<string, string> = {};
  const rawHeaders = asRecord(opts?.customHeaders);
  if (rawHeaders) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (typeof v === "string") customHeaders[k] = v;
    }
  }
  if (wireProtocol === "genai") {
    const hasGoogKey = Object.keys(customHeaders).some((k) => k.toLowerCase() === "x-goog-api-key");
    if (!hasGoogKey) customHeaders["x-goog-api-key"] = apiKey;
  }

  const gateway: Record<string, unknown> = {
    enabled: true,
    url,
    apiKey,
    wireProtocol,
    ...(Object.keys(customHeaders).length > 0 ? { customHeaders } : {}),
  };

  const caCertPath = typeof opts?.caCertPath === "string" && opts.caCertPath.trim() ? opts.caCertPath.trim() : undefined;
  let models: unknown = undefined;
  if (Array.isArray(opts?.models) && opts.models.length > 0) {
    const defaultModel = typeof opts.defaultModel === "string" && opts.defaultModel.trim() ? opts.defaultModel.trim() : undefined;
    models = {
      ...(defaultModel ? { default: defaultModel } : {}),
      available: opts.models,
    };
  }
  return { gateway, ...(models !== undefined ? { models } : {}), ...(caCertPath ? { caCertPath } : {}) };
}

interface ParsedCodexProvider {
  tableId?: string;
  baseUrl?: string;
  apiKey?: string;
  wireApi?: string;
  envKey?: string;
  top: Record<string, string>;
  exclusive: Record<string, string>;
  extraTableEntries: Record<string, string>;
}

const CODEX_STANDARD_TABLE_KEYS = new Set([
  "name",
  "base_url",
  "wire_api",
  "env_key",
  "requires_openai_auth",
  "experimental_bearer_token",
]);

function parseCodexProvider(row: ProviderRow): ParsedCodexProvider {
  const settings = parseJson(row.settings_config);
  const auth = strings(settings.auth);
  const configText = typeof settings.config === "string" ? settings.config : "";
  const doc = splitTomlDocument(configText);
  const toml = readToml(configText);

  const top: Record<string, string> = {};
  const exclusive: Record<string, string> = {};
  for (const line of doc.topLines) {
    const parsed = parseTomlAssignmentLine(line);
    if (!parsed) continue;
    if ((CODEX_ROW_TOP_FIELDS as readonly string[]).includes(parsed.key)) top[parsed.key] = parsed.rawValue;
    if (CODEX_EXCLUSIVE_TOP.has(parsed.key)) exclusive[parsed.key] = parsed.rawValue;
  }

  const tableId = toml.root.model_provider;
  const tableKey = tableId ? `model_providers.${tableId}` : undefined;
  const table = tableKey ? toml.tables[tableKey] : undefined;
  const baseUrl = table?.base_url?.trim() || toml.root.openai_base_url?.trim() || toml.root.base_url?.trim() || undefined;
  const wireApi = table?.wire_api?.trim() || toml.root.wire_api?.trim() || undefined;
  const envKey = table?.env_key?.trim() || undefined;
  const apiKey =
    table?.experimental_bearer_token?.trim() ||
    toml.root.experimental_bearer_token?.trim() ||
    auth.OPENAI_API_KEY?.trim() ||
    (envKey ? auth[envKey]?.trim() : undefined) ||
    undefined;

  const extraTableEntries: Record<string, string> = {};
  if (tableKey) {
    const sec = doc.sections.find((s) => s.name === tableKey);
    if (sec) {
      for (const line of sec.bodyLines) {
        const parsed = parseTomlAssignmentLine(line);
        if (!parsed || CODEX_STANDARD_TABLE_KEYS.has(parsed.key)) continue;
        extraTableEntries[parsed.key] = parsed.rawValue;
      }
    }
  }

  return {
    ...(tableId ? { tableId } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(wireApi ? { wireApi } : {}),
    ...(envKey ? { envKey } : {}),
    top,
    exclusive,
    extraTableEntries,
  };
}

function hasOAuthTokens(auth: Record<string, unknown>): boolean {
  const tokens = asRecord(auth.tokens);
  return typeof tokens?.access_token === "string" && tokens.access_token.trim() !== "";
}

function codexAuthHasOAuthLogin(authPath: string): boolean {
  if (!existsSync(authPath)) return false;
  try {
    return hasOAuthTokens(parseJsonStrict(readFileSync(authPath, "utf8")));
  } catch {
    return false;
  }
}

function readJsonObjectOrEmpty(filePath: string, label: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  try {
    return parseJsonStrict(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new CcSwitchError("cc_switch_unreadable", `${label} cannot be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function writePrivateAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    if (IS_POSIX) chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw new CcSwitchError("cc_switch_unreadable", `Could not write ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseJsonStrict(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("expected a JSON object");
  }
  return value as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function strings(value: unknown): Record<string, string> {
  if (value === null || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

const CLAUDE_KEYS = new Set(["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_MODEL"]);

function hasRichSpecs(specs: readonly ProviderModelSpec[] | undefined): boolean {
  if (!specs || specs.length === 0) return false;
  return specs.some((s) => (s.name !== undefined && s.name !== s.id) || s.reasoning !== undefined);
}

function parseStoredModelSpecs(raw: unknown): ProviderModelSpec[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ProviderModelSpec[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.id !== "string" || !rec.id.trim()) continue;
    const id = rec.id.trim();
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined;
    const reasoning = isValidReasoningEffort(rec.reasoning) ? rec.reasoning : undefined;
    out.push({
      id,
      ...(name ? { name } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function primaryReasoningOf(
  model: string | undefined,
  modelSpecs: readonly ProviderModelSpec[] | undefined,
): ReasoningEffort | undefined {
  if (!modelSpecs || modelSpecs.length === 0) return undefined;
  const match = model ? modelSpecs.find((s) => s.id === model) : modelSpecs[0];
  return match && isValidReasoningEffort(match.reasoning) ? match.reasoning : undefined;
}

function applyClaudeReasoning(
  targetConfig: Record<string, unknown>,
  env: Record<string, unknown>,
  reasoning: ReasoningEffort | undefined,
): void {
  if (reasoning === "off") {
    env.MAX_THINKING_TOKENS = "0";
    delete targetConfig.effortLevel;
  } else if (reasoning === "minimal") {
    targetConfig.effortLevel = "low";
    delete env.MAX_THINKING_TOKENS;
  } else if (reasoning === "low" || reasoning === "medium" || reasoning === "high") {
    targetConfig.effortLevel = reasoning;
    delete env.MAX_THINKING_TOKENS;
  } else if (reasoning === "xhigh" || reasoning === "max") {
    // Claude Code effortLevel caps at `high`; degrade gracefully when sharing a multi-agent profile.
    targetConfig.effortLevel = "high";
    delete env.MAX_THINKING_TOKENS;
  } else {
    delete targetConfig.effortLevel;
    if (env.MAX_THINKING_TOKENS === "0") delete env.MAX_THINKING_TOKENS;
  }
}

function codexReasoningFor(reasoning: ReasoningEffort | undefined): string | undefined {
  if (reasoning === "minimal" || reasoning === "low" || reasoning === "medium" || reasoning === "high" || reasoning === "xhigh") {
    return reasoning;
  }
  if (reasoning === "max") {
    return "xhigh";
  }
  return undefined;
}

function buildOpenCodeModelEntry(
  id: string,
  spec: ProviderModelSpec | undefined,
  fallback?: Record<string, unknown>,
): Record<string, unknown> {
  if (!spec) {
    return fallback ? { ...fallback } : { name: id };
  }
  const entry: Record<string, unknown> = { ...(fallback ?? {}), name: spec.name?.trim() || id };
  if (spec.reasoning !== undefined && spec.reasoning !== null) {
    entry.reasoning = spec.reasoning !== "off";
    if (spec.reasoning !== "off") {
      const prevOpts = asRecord(entry.options) ? { ...(entry.options as Record<string, unknown>) } : {};
      prevOpts.reasoningEffort = spec.reasoning;
      entry.options = prevOpts;
    } else {
      const prevOpts = asRecord(entry.options) ? { ...(entry.options as Record<string, unknown>) } : undefined;
      if (prevOpts && "reasoningEffort" in prevOpts) {
        delete prevOpts.reasoningEffort;
        if (Object.keys(prevOpts).length > 0) entry.options = prevOpts;
        else delete entry.options;
      }
    }
  } else {
    delete entry.reasoning;
    const prevOpts = asRecord(entry.options) ? { ...(entry.options as Record<string, unknown>) } : undefined;
    if (prevOpts && "reasoningEffort" in prevOpts) {
      delete prevOpts.reasoningEffort;
      if (Object.keys(prevOpts).length > 0) entry.options = prevOpts;
      else delete entry.options;
    }
  }
  return entry;
}

function targetOf(app: CcSwitchApp, row: ProviderRow): Target {
  const config = parseJson(row.settings_config);
  if (app === "claude") {
    const env = strings(config.env);
    const baseUrl = env.ANTHROPIC_BASE_URL?.trim() || undefined;
    const rest = Object.fromEntries(Object.entries(env).filter(([key]) => !CLAUDE_KEYS.has(key)));
    const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY;
    const claudeReasoning: ReasoningEffort | undefined =
      env.MAX_THINKING_TOKENS === "0"
        ? "off"
        : isValidReasoningEffort(config.effortLevel)
          ? config.effortLevel
          : undefined;
    const modelSpecs =
      env.ANTHROPIC_MODEL && claudeReasoning !== undefined
        ? [{ id: env.ANTHROPIC_MODEL, reasoning: claudeReasoning }]
        : undefined;
    return {
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      apiFormat: "anthropic-messages",
      ...(env.ANTHROPIC_MODEL ? { model: env.ANTHROPIC_MODEL, models: [env.ANTHROPIC_MODEL] } : {}),
      ...(modelSpecs ? { modelSpecs } : {}),
      ...(Object.keys(rest).length > 0 ? { env: rest } : {}),
    };
  }
  if (app === "agy") {
    const env = strings(config.env);
    const gateway = asRecord(config.gateway);
    const baseUrl = env.GOOGLE_GEMINI_BASE_URL?.trim() || undefined;
    const apiKey = env.GEMINI_API_KEY?.trim() || undefined;
    const apiFormat: ProviderApiFormat =
      gateway?.wireProtocol === "openai" ? "openai-completions" : "google-generative-ai";
    const rawModels = Array.isArray(gateway?.models)
      ? gateway.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : [];
    const primary =
      (typeof gateway?.defaultModel === "string" && gateway.defaultModel.trim()) ||
      env.GEMINI_MODEL?.trim() ||
      rawModels[0] ||
      undefined;
    const normalized = normalizeProviderModels(primary, rawModels);
    return {
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      apiFormat,
      ...(normalized.model ? { model: normalized.model } : {}),
      ...(normalized.models.length > 0 ? { models: normalized.models } : {}),
    };
  }
  if (app === "codex") {
    const auth = strings(config.auth);
    const toml = readToml(typeof config.config === "string" ? config.config : "");
    const providerId = toml.root.model_provider;
    const table = providerId !== undefined ? toml.tables[`model_providers.${providerId}`] : undefined;
    const baseUrl = table?.base_url?.trim() || toml.root.openai_base_url?.trim() || toml.root.base_url?.trim() || undefined;
    const wireApi = table?.wire_api?.trim() || toml.root.wire_api?.trim();
    const apiFormat: ProviderApiFormat = wireApi === "chat" ? "openai-completions" : "openai-responses";
    const envKey = table?.env_key;
    const apiKey =
      table?.experimental_bearer_token?.trim() ||
      toml.root.experimental_bearer_token?.trim() ||
      auth.OPENAI_API_KEY?.trim() ||
      (envKey !== undefined ? auth[envKey]?.trim() : undefined) ||
      undefined;
    const codexReasoning = isValidReasoningEffort(toml.root.model_reasoning_effort)
      ? toml.root.model_reasoning_effort
      : undefined;
    const modelSpecs =
      toml.root.model && codexReasoning !== undefined
        ? [{ id: toml.root.model, reasoning: codexReasoning }]
        : undefined;
    return {
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      apiFormat,
      ...(toml.root.model ? { model: toml.root.model, models: [toml.root.model] } : {}),
      ...(modelSpecs ? { modelSpecs } : {}),
    };
  }
  if (app === "pi") {
    const baseUrl = typeof config.baseUrl === "string" && config.baseUrl.trim() ? config.baseUrl.trim() : undefined;
    const apiKey = typeof config.apiKey === "string" && config.apiKey.trim() ? config.apiKey.trim() : undefined;
    const apiFormat: ProviderApiFormat = isValidApiFormat(config.api) ? config.api : "openai-completions";
    const rawPiModels: Record<string, unknown>[] = [];
    const modelIds: string[] = [];
    const derivedSpecs: ProviderModelSpec[] = [];
    if (Array.isArray(config.models)) {
      for (const m of config.models) {
        if (typeof m === "string" && m.trim()) {
          modelIds.push(m.trim());
        } else if (asRecord(m) && typeof m.id === "string" && m.id.trim()) {
          const id = m.id.trim();
          rawPiModels.push(m);
          modelIds.push(id);
          const displayName = typeof m.name === "string" && m.name.trim() && m.name.trim() !== id ? m.name.trim() : undefined;
          if (displayName) derivedSpecs.push({ id, name: displayName });
        }
      }
    }
    const storedSpecs = parseStoredModelSpecs(config.aaModelSpecs);
    const primary = typeof config.defaultModel === "string" && config.defaultModel.trim() ? config.defaultModel.trim() : modelIds[0];
    const normalized = normalizeProviderModelSpecs(primary, modelIds, storedSpecs ?? (derivedSpecs.length > 0 ? derivedSpecs : undefined));
    return {
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      apiFormat,
      ...(normalized.model ? { model: normalized.model } : {}),
      ...(normalized.models.length > 0 ? { models: normalized.models } : {}),
      ...(hasRichSpecs(normalized.modelSpecs) ? { modelSpecs: normalized.modelSpecs } : {}),
      ...(rawPiModels.length > 0 ? { rawPiModels } : {}),
    };
  }
  if (app === "opencode" || app === "kilo") {
    const options = asRecord(config.options);
    const baseUrl =
      (typeof options?.baseURL === "string" && options.baseURL.trim()) ||
      (typeof config.baseUrl === "string" && config.baseUrl.trim()) ||
      undefined;
    const apiKey =
      (typeof options?.apiKey === "string" && options.apiKey.trim()) ||
      (typeof config.apiKey === "string" && config.apiKey.trim()) ||
      undefined;
    const apiFormat: ProviderApiFormat = isValidApiFormat(config.apiFormat)
      ? config.apiFormat
      : formatFromAiSdkNpm(config.npm);
    const rawModelsMap = asRecord(config.models);
    const modelIds = rawModelsMap
      ? Object.keys(rawModelsMap).filter((k) => k.trim() !== "")
      : Array.isArray(config.models)
        ? config.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
        : [];
    const parsedSpecs: ProviderModelSpec[] = [];
    if (rawModelsMap) {
      for (const id of modelIds) {
        const rec = asRecord(rawModelsMap[id]);
        if (!rec) continue;
        const displayName = typeof rec.name === "string" && rec.name.trim() && rec.name.trim() !== id ? rec.name.trim() : undefined;
        const mOpts = asRecord(rec.options);
        const reasoning: ReasoningEffort | undefined =
          rec.reasoning === false
            ? "off"
            : isValidReasoningEffort(mOpts?.reasoningEffort)
              ? mOpts.reasoningEffort
              : undefined;
        if (displayName || reasoning !== undefined) {
          parsedSpecs.push({
            id,
            ...(displayName ? { name: displayName } : {}),
            ...(reasoning !== undefined ? { reasoning } : {}),
          });
        }
      }
    }
    const primary =
      (typeof config.defaultModel === "string" && config.defaultModel.trim()) ||
      (typeof config.model === "string" && config.model.trim()) ||
      modelIds[0];
    const normalized = normalizeProviderModelSpecs(primary, modelIds, parsedSpecs.length > 0 ? parsedSpecs : undefined);
    return {
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      apiFormat,
      ...(normalized.model ? { model: normalized.model } : {}),
      ...(normalized.models.length > 0 ? { models: normalized.models } : {}),
      ...(hasRichSpecs(normalized.modelSpecs) ? { modelSpecs: normalized.modelSpecs } : {}),
    };
  }

  // Canonical AA format (`minimax`, `kimi`, `qwen`, `goose`, `copilot`)
  const caps = providerCapabilitiesForApp(app);
  const baseUrl = typeof config.baseUrl === "string" && config.baseUrl.trim() ? config.baseUrl.trim() : undefined;
  const apiKey = typeof config.apiKey === "string" && config.apiKey.trim() ? config.apiKey.trim() : undefined;
  const apiFormat: ProviderApiFormat = isValidApiFormat(config.apiFormat) ? config.apiFormat : caps.defaultFormat;
  const rawModels = Array.isArray(config.models)
    ? config.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
    : [];
  const primary = (typeof config.model === "string" && config.model.trim()) || rawModels[0] || undefined;
  const storedSpecs = parseStoredModelSpecs(config.modelSpecs);
  const normalized = normalizeProviderModelSpecs(primary, rawModels, storedSpecs);
  return {
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    apiFormat,
    ...(normalized.model ? { model: normalized.model } : {}),
    ...(normalized.models.length > 0 ? { models: normalized.models } : {}),
    ...(hasRichSpecs(normalized.modelSpecs) ? { modelSpecs: normalized.modelSpecs } : {}),
  };
}

/** A provider as CC Switch / AA writes a new custom one. */
function newSettings(
  app: CcSwitchApp,
  name: string,
  baseUrl: string,
  apiKey: string,
  apiFormat: ProviderApiFormat,
  model: string | undefined,
  models: readonly string[],
  modelSpecs?: readonly ProviderModelSpec[],
): Record<string, unknown> {
  if (app === "claude") {
    const env: Record<string, unknown> = {
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ...(model !== undefined ? { ANTHROPIC_MODEL: model } : {}),
    };
    const out: Record<string, unknown> = { env };
    const reasoning = primaryReasoningOf(model, modelSpecs);
    if (reasoning !== undefined) {
      applyClaudeReasoning(out, env, reasoning);
    }
    return out;
  }
  if (app === "agy") {
    const wireProtocol = apiFormat === "openai-completions" ? "openai" : "genai";
    const normalized = normalizeProviderModels(model, models);
    return {
      env: {
        GOOGLE_GEMINI_BASE_URL: baseUrl,
        GEMINI_API_KEY: apiKey,
        ...(normalized.model !== undefined ? { GEMINI_MODEL: normalized.model } : {}),
      },
      gateway: {
        wireProtocol,
        ...(normalized.model !== undefined ? { defaultModel: normalized.model } : {}),
        ...(normalized.models.length > 0 ? { models: normalized.models } : {}),
      },
    };
  }
  if (app === "codex") {
    const wireApi = apiFormat === "openai-completions" ? "chat" : "responses";
    const effort = codexReasoningFor(primaryReasoningOf(model, modelSpecs));
    const lines = [
      'model_provider = "custom"',
      ...(model !== undefined ? [`model = ${tomlString(model)}`] : []),
      ...(effort !== undefined ? [`model_reasoning_effort = ${tomlString(effort)}`] : []),
      "",
      "[model_providers.custom]",
      'name = "custom"',
      `base_url = ${tomlString(baseUrl)}`,
      `wire_api = ${tomlString(wireApi)}`,
      "requires_openai_auth = true",
      "",
    ];
    return { auth: { OPENAI_API_KEY: apiKey }, config: lines.join("\n") };
  }
  if (app === "pi") {
    const normalized = normalizeProviderModelSpecs(model, models, modelSpecs);
    const specById = new Map(normalized.modelSpecs.map((s) => [s.id, s]));
    return {
      name,
      baseUrl,
      api: apiFormat,
      apiKey,
      ...(normalized.model ? { defaultModel: normalized.model } : {}),
      models: normalized.models.map((id) => {
        const spec = specById.get(id);
        return {
          id,
          name: spec?.name?.trim() || id,
          ...(spec?.reasoning !== undefined && spec.reasoning !== null
            ? { reasoning: spec.reasoning !== "off" }
            : {}),
        };
      }),
      ...(hasRichSpecs(normalized.modelSpecs) ? { aaModelSpecs: normalized.modelSpecs } : {}),
    };
  }
  if (app === "opencode" || app === "kilo") {
    const normalized = normalizeProviderModelSpecs(model, models, modelSpecs);
    const specById = new Map(normalized.modelSpecs.map((s) => [s.id, s]));
    return {
      npm: aiSdkNpmForFormat(apiFormat),
      apiFormat,
      name,
      options: { baseURL: baseUrl, apiKey },
      ...(normalized.model ? { defaultModel: normalized.model } : {}),
      models: Object.fromEntries(
        normalized.models.map((id) => [id, buildOpenCodeModelEntry(id, specById.get(id))]),
      ),
    };
  }
  const normalized = normalizeProviderModelSpecs(model, models, modelSpecs);
  return {
    name,
    baseUrl,
    apiKey,
    apiFormat,
    ...(normalized.model ? { model: normalized.model } : {}),
    models: normalized.models,
    ...(hasRichSpecs(normalized.modelSpecs) ? { modelSpecs: normalized.modelSpecs } : {}),
  };
}

/** A provider with a new address, key, format or models; everything else it says stays. */
function changedSettings(
  app: CcSwitchApp,
  config: Record<string, unknown>,
  name: string,
  baseUrl: string,
  apiKey: string | undefined,
  apiFormat: ProviderApiFormat | undefined,
  model: string | undefined,
  models: readonly string[] | undefined,
  modelSpecs?: readonly ProviderModelSpec[],
): Record<string, unknown> {
  if (app === "claude") {
    const out: Record<string, unknown> = { ...config };
    const env: Record<string, unknown> = { ...((config.env as Record<string, unknown> | undefined) ?? {}), ANTHROPIC_BASE_URL: baseUrl };
    if (apiKey !== undefined) {
      if (env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) env.ANTHROPIC_API_KEY = apiKey;
      else env.ANTHROPIC_AUTH_TOKEN = apiKey;
    }
    if (model === "") delete env.ANTHROPIC_MODEL;
    else if (model !== undefined) env.ANTHROPIC_MODEL = model;
    if (modelSpecs !== undefined) {
      const effectiveModel = typeof env.ANTHROPIC_MODEL === "string" ? env.ANTHROPIC_MODEL : undefined;
      applyClaudeReasoning(out, env, primaryReasoningOf(effectiveModel, modelSpecs));
    }
    out.env = env;
    return out;
  }
  if (app === "agy") {
    const env: Record<string, unknown> = { ...((config.env as Record<string, unknown> | undefined) ?? {}), GOOGLE_GEMINI_BASE_URL: baseUrl };
    if (apiKey !== undefined) env.GEMINI_API_KEY = apiKey;
    const prevGateway = asRecord(config.gateway) ? { ...(config.gateway as Record<string, unknown>) } : undefined;
    const prevDefault =
      (typeof prevGateway?.defaultModel === "string" && prevGateway.defaultModel.trim()) ||
      (typeof (config.env as Record<string, unknown> | undefined)?.GEMINI_MODEL === "string"
        ? String((config.env as Record<string, unknown>).GEMINI_MODEL).trim()
        : undefined);
    let gateway = prevGateway;
    if (apiFormat !== undefined) {
      gateway = { ...(gateway ?? {}), wireProtocol: apiFormat === "openai-completions" ? "openai" : "genai" };
    }
    if (models !== undefined) {
      const normalized = normalizeProviderModels(model === "" ? undefined : model, models);
      if (normalized.model) env.GEMINI_MODEL = normalized.model;
      else delete env.GEMINI_MODEL;
      gateway = { wireProtocol: "genai", ...(gateway ?? {}) };
      if (normalized.model) gateway.defaultModel = normalized.model;
      else delete gateway.defaultModel;
      if (normalized.models.length > 0) gateway.models = normalized.models;
      else delete gateway.models;
    } else if (model === "") {
      delete env.GEMINI_MODEL;
      if (gateway) {
        delete gateway.defaultModel;
        if (Array.isArray(gateway.models) && gateway.models.length === 1 && prevDefault && gateway.models[0] === prevDefault) {
          delete gateway.models;
        }
      }
    } else if (model !== undefined) {
      env.GEMINI_MODEL = model;
      gateway = { wireProtocol: "genai", ...(gateway ?? {}), defaultModel: model };
      const existingModels = Array.isArray(gateway.models)
        ? gateway.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
        : [];
      if (existingModels.length === 0) {
        gateway.models = [model];
      } else if (existingModels.length === 1 && prevDefault && existingModels[0] === prevDefault) {
        gateway.models = [model];
      } else if (!existingModels.includes(model)) {
        gateway.models = [model, ...existingModels];
      }
    }
    return { ...config, env, ...(gateway ? { gateway } : {}) };
  }
  if (app === "codex") {
    let text = typeof config.config === "string" ? config.config : "";
    const parsedRoot = readToml(text).root;
    const providerId = parsedRoot.model_provider ?? "custom";
    text = setTomlValue(text, `model_providers.${providerId}`, "base_url", baseUrl);
    if (apiFormat !== undefined) {
      text = setTomlValue(text, `model_providers.${providerId}`, "wire_api", apiFormat === "openai-completions" ? "chat" : "responses");
    }
    if (model !== undefined) text = setTomlValue(text, "", "model", model === "" ? undefined : model);
    if (modelSpecs !== undefined) {
      const effectiveModel = model === "" ? undefined : (model ?? parsedRoot.model);
      const effort = codexReasoningFor(primaryReasoningOf(effectiveModel, modelSpecs));
      text = setTomlValue(text, "", "model_reasoning_effort", effort);
    }
    const auth = { ...((config.auth as object | undefined) ?? {}), ...(apiKey !== undefined ? { OPENAI_API_KEY: apiKey } : {}) };
    return { ...config, auth, config: text };
  }
  if (app === "pi") {
    const existingRawModels = Array.isArray(config.models) ? config.models : [];
    const richById = new Map<string, Record<string, unknown>>();
    const existingIds: string[] = [];
    for (const m of existingRawModels) {
      if (typeof m === "string" && m.trim()) {
        existingIds.push(m.trim());
      } else if (asRecord(m) && typeof m.id === "string" && m.id.trim()) {
        richById.set(m.id.trim(), m);
        existingIds.push(m.id.trim());
      }
    }
    const existingSpecs = parseStoredModelSpecs(config.aaModelSpecs);
    const effectiveSpecs = modelSpecs !== undefined ? modelSpecs : existingSpecs;
    const nextNormalized =
      models !== undefined || model !== undefined || modelSpecs !== undefined
        ? normalizeProviderModelSpecs(model === "" ? undefined : model, models ?? (modelSpecs !== undefined ? undefined : existingIds), effectiveSpecs)
        : normalizeProviderModelSpecs(
            typeof config.defaultModel === "string" ? config.defaultModel : existingIds[0],
            existingIds,
            effectiveSpecs,
          );
    const specById = new Map(nextNormalized.modelSpecs.map((s) => [s.id, s]));
    const nextModels = nextNormalized.models.map((id) => {
      const prevObj = richById.get(id);
      const spec = modelSpecs !== undefined ? specById.get(id) : undefined;
      if (spec) {
        const displayName = spec.name?.trim() || id;
        const baseObj: Record<string, unknown> = prevObj ? { ...prevObj } : {};
        if (spec.reasoning !== undefined && spec.reasoning !== null) {
          baseObj.reasoning = spec.reasoning !== "off";
        } else {
          delete baseObj.reasoning;
        }
        return { ...baseObj, id, name: displayName };
      }
      return prevObj ? { ...prevObj, id, name: typeof prevObj.name === "string" ? prevObj.name : id } : { id, name: id };
    });
    const out: Record<string, unknown> = {
      ...config,
      name,
      baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      api: apiFormat ?? (isValidApiFormat(config.api) ? config.api : "openai-completions"),
      ...(nextNormalized.model ? { defaultModel: nextNormalized.model } : {}),
      models: nextModels,
    };
    if (hasRichSpecs(nextNormalized.modelSpecs)) {
      out.aaModelSpecs = nextNormalized.modelSpecs;
    } else {
      delete out.aaModelSpecs;
    }
    return out;
  }
  if (app === "opencode" || app === "kilo") {
    const prevOpts = asRecord(config.options) ? { ...(config.options as Record<string, unknown>) } : {};
    prevOpts.baseURL = baseUrl;
    if (apiKey !== undefined) prevOpts.apiKey = apiKey;
    const nextFormat: ProviderApiFormat =
      apiFormat ?? (isValidApiFormat(config.apiFormat) ? config.apiFormat : formatFromAiSdkNpm(config.npm));
    const prevModelsMap = asRecord(config.models) ? { ...(config.models as Record<string, unknown>) } : {};
    const prevIds = Object.keys(prevModelsMap);
    const nextNormalized =
      models !== undefined || model !== undefined || modelSpecs !== undefined
        ? normalizeProviderModelSpecs(model === "" ? undefined : model, models ?? (modelSpecs !== undefined ? undefined : prevIds), modelSpecs)
        : normalizeProviderModelSpecs(
            typeof config.defaultModel === "string" ? config.defaultModel : prevIds[0],
            prevIds,
            undefined,
          );
    const specById = new Map(nextNormalized.modelSpecs.map((s) => [s.id, s]));
    const nextModelsMap: Record<string, unknown> = {};
    for (const id of nextNormalized.models) {
      const prevEntry = asRecord(prevModelsMap[id]);
      nextModelsMap[id] =
        modelSpecs !== undefined
          ? buildOpenCodeModelEntry(id, specById.get(id), prevEntry)
          : (prevEntry ?? { name: id });
    }
    return {
      ...config,
      npm: aiSdkNpmForFormat(nextFormat),
      apiFormat: nextFormat,
      name,
      options: prevOpts,
      ...(nextNormalized.model ? { defaultModel: nextNormalized.model } : {}),
      models: nextModelsMap,
    };
  }

  // Canonical AA format (`minimax`, `kimi`, `qwen`, `goose`, `copilot`)
  const caps = providerCapabilitiesForApp(app);
  const prevModels = Array.isArray(config.models)
    ? config.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
    : [];
  const existingSpecs = parseStoredModelSpecs(config.modelSpecs);
  const effectiveSpecs = modelSpecs !== undefined ? modelSpecs : existingSpecs;
  const nextNormalized =
    models !== undefined || model !== undefined || modelSpecs !== undefined
      ? normalizeProviderModelSpecs(model === "" ? undefined : model, models ?? (modelSpecs !== undefined ? undefined : prevModels), effectiveSpecs)
      : normalizeProviderModelSpecs(typeof config.model === "string" ? config.model : prevModels[0], prevModels, effectiveSpecs);
  const out: Record<string, unknown> = {
    ...config,
    name,
    baseUrl,
    ...(apiKey !== undefined ? { apiKey } : {}),
    apiFormat: apiFormat ?? (isValidApiFormat(config.apiFormat) ? config.apiFormat : caps.defaultFormat),
    ...(nextNormalized.model ? { model: nextNormalized.model } : {}),
    models: nextNormalized.models,
  };
  if (hasRichSpecs(nextNormalized.modelSpecs)) {
    out.modelSpecs = nextNormalized.modelSpecs;
  } else {
    delete out.modelSpecs;
  }
  return out;
}

// ── Section-preserving TOML helpers for Codex `config.toml` ──────────────────────────────────────────────────────

interface Toml {
  root: Record<string, string>;
  tables: Record<string, Record<string, string>>;
}

interface TomlSection {
  name: string;
  headerLine: string;
  bodyLines: string[];
}

interface TomlDocument {
  topLines: string[];
  sections: TomlSection[];
}

const HEADER = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/u;
const ASSIGN = /^\s*([A-Za-z0-9_\-."]+?)\s*=\s*(.*?)\s*$/u;

function tableName(raw: string): string {
  return raw
    .split(".")
    .map((part) => part.trim().replace(/^"(.*)"$/u, "$1").replace(/^'(.*)'$/u, "$1"))
    .join(".");
}

function parseTomlAssignmentLine(line: string): { key: string; rawValue: string } | undefined {
  if (line.trim().startsWith("#")) return undefined;
  const assign = ASSIGN.exec(line);
  if (!assign) return undefined;
  return { key: tableName(assign[1] as string), rawValue: assign[2] as string };
}

function splitTomlDocument(text: string): TomlDocument {
  if (!text) return { topLines: [], sections: [] };
  const lines = text.split(/\r?\n/u);
  const topLines: string[] = [];
  const sections: TomlSection[] = [];
  let current: TomlSection | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const header = HEADER.exec(line);
    if (header && !trimmed.startsWith("[[")) {
      current = { name: tableName(header[1] as string), headerLine: line, bodyLines: [] };
      sections.push(current);
      continue;
    }
    if (current) current.bodyLines.push(line);
    else topLines.push(line);
  }
  return { topLines, sections };
}

function filterTomlTopLines(lines: string[], keep: (key: string, rawValue: string) => boolean): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const parsed = parseTomlAssignmentLine(line);
    if (parsed && !keep(parsed.key, parsed.rawValue)) continue;
    out.push(line);
  }
  return out;
}

function renderTomlDocument(doc: TomlDocument): string {
  const trimTrailingBlanks = (lines: string[]) => {
    const copy = [...lines];
    while (copy.length > 0 && copy[copy.length - 1]!.trim() === "") copy.pop();
    return copy;
  };
  const blocks: string[] = [];
  const top = trimTrailingBlanks(doc.topLines);
  if (top.length > 0) blocks.push(top.join("\n"));
  for (const sec of doc.sections) {
    const body = trimTrailingBlanks(sec.bodyLines);
    blocks.push(body.length > 0 ? `${sec.headerLine}\n${body.join("\n")}` : sec.headerLine);
  }
  return blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "";
}

function tomlValue(raw: string): string | undefined {
  const double = /^"((?:[^"\\]|\\.)*)"/u.exec(raw);
  if (double) {
    try {
      return JSON.parse(`"${double[1]}"`) as string;
    } catch {
      return undefined;
    }
  }
  const single = /^'([^']*)'/u.exec(raw);
  if (single) return single[1];
  return undefined;
}

export function readToml(text: string): Toml {
  const toml: Toml = { root: {}, tables: {} };
  let table: Record<string, string> = toml.root;
  for (const line of text.split(/\r?\n/u)) {
    const header = HEADER.exec(line);
    if (header && !line.trim().startsWith("[[")) {
      const name = tableName(header[1] as string);
      table = toml.tables[name] ??= {};
      continue;
    }
    const assign = ASSIGN.exec(line);
    if (!assign || line.trim().startsWith("#")) continue;
    const value = tomlValue(assign[2] as string);
    if (value !== undefined) table[tableName(assign[1] as string)] = value;
  }
  return toml;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** Set (or with `undefined` remove) `key` in `table` ("" for the top level), adding the table when it is not there. */
export function setTomlValue(text: string, table: string, key: string, value: string | undefined): string {
  const lines = text.split(/\r?\n/u);
  const entry = value === undefined ? undefined : `${key} = ${tomlString(value)}`;
  let start = table === "" ? 0 : -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const header = HEADER.exec(lines[i] as string);
    if (!header) continue;
    if (start !== -1) {
      end = i;
      break;
    }
    if (tableName(header[1] as string) === table) start = i + 1;
  }
  if (start === -1) {
    return entry === undefined ? text : `${text.replace(/\n*$/u, "")}\n\n[${table}]\n${entry}\n`;
  }
  for (let i = start; i < end; i++) {
    const line = lines[i] as string;
    const assign = ASSIGN.exec(line);
    if (assign && !line.trim().startsWith("#") && tableName(assign[1] as string) === key) {
      if (entry === undefined) lines.splice(i, 1);
      else lines[i] = entry;
      return lines.join("\n");
    }
  }
  if (entry === undefined) return text;
  let at = end;
  while (at > start && (lines[at - 1] as string).trim() === "") at--;
  lines.splice(at, 0, entry);
  return lines.join("\n");
}
