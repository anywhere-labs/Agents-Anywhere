/**
 * First-party native configuration drivers for all built-in AA agents + Gemini CLI.
 *
 * - 13 writable drivers (`claude`, `codex`, `gemini`, `antigravity`, `pi`, `omp`, `opencode`,
 *   `kilo`, `kimi`, `qwen`, `goose`, `minimax`, `copilot`): implement pure `inspect`, `planApply`
 *   (shared by `diff` and `apply` so dry-run never diverges from actual writes), and surgical
 *   `planRestore` (restores pre-takeover fields while preserving later user edits).
 * - 7 read-only inspectable drivers (`dsh`, `cursor`, `workbuddy`, `codebuddy`, `qoder`,
 *   `amp`, `auggie`): honestly report `supportsModelConfig: false` while still diagnosing
 *   `official_auth` / `custom_external` / `external_proxy` / `unconfigured` from real files.
 */

import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  aiSdkNpmForFormat,
  buildGooseCustomProviderJson,
  formatFromAiSdkNpm,
  gooseConfigDir as resolveGooseConfigDir,
  kimiTypeForFormat,
  patchGooseConfigYaml,
  patchMinimaxConfigYaml,
  qwenProtoForFormat,
  xdgConfigHome,
  type ActiveProviderPayload,
  type GooseStash,
  type MinimaxStash,
} from "../agents/provider-formats.js";
import {
  extractTomlKeyValues,
  filterTomlLines,
  isLocalhostProxyUrl,
  isOfficialAnthropicUrl,
  isRecord,
  keyFingerprint,
  normalizeBaseUrl,
  parseDotEnv,
  parseOmpConfigYaml,
  parseOmpModelsYaml,
  patchDotEnvKeys,
  patchOmpConfigYaml,
  patchOmpModelsYaml,
  readJsonObjectOrEmpty,
  readJsonObjectOrNull,
  readOmpSqliteAuthProviders,
  readTextIfExists,
  renderTomlDocument,
  resolveOmpAgentDir,
  splitTomlDocument,
  tomlString,
  type OmpProviderEntry,
} from "./fs-utils.js";
import {
  AA_CODEX_PROVIDER_KEY,
  AA_GOOSE_API_KEY_ENV,
  AA_MANAGED_KEY,
  AA_MANAGED_PROTOCOL_KEYS,
  AA_QWEN_API_KEY_ENV,
  ALL_AA_MANAGED_KEYS,
  type AgentConfigBackupRecord,
  type AgentConfigCapabilities,
  type AgentConfigEnvOptions,
  type AgentConfigFileChange,
  type AgentConfigInspection,
  type AgentConfigMode,
  type AgentManagedStateRecord,
  type AgentModelSpec,
  type ProviderApiFormat,
  type ResolvedApplyPlan,
} from "./types.js";
import { cleanModelDisplayName, stripModelProviderPrefix } from "./vendor-models.js";

export interface PlannedFileOp {
  path: string;
  /** `null` means delete the file (when empty and created by AA). */
  content: string | null;
  action: "create" | "update" | "delete" | "unchanged";
  changes: string[];
}

export interface PlannedMutation {
  fileOps: PlannedFileOp[];
  backupData: Record<string, unknown>;
  fileExisted: Record<string, boolean>;
  managedProviderKeys?: string[];
  launchEnv?: Record<string, string>;
  /** Claude hot-unset tombstone keys to sweep after `tombstoneMs` when non-empty. */
  claudeTombstones?: { filePath: string; keys: string[] };
}

export interface DriverContext {
  homeDir: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  options: AgentConfigEnvOptions;
  managedState: AgentManagedStateRecord | null;
  backup: AgentConfigBackupRecord | null;
}

export interface NativeAgentDriver {
  readonly capabilities: AgentConfigCapabilities;
  configPaths(ctx: DriverContext): string[];
  inspect(ctx: DriverContext): AgentConfigInspection;
  planApply?(ctx: DriverContext, plan: ResolvedApplyPlan): PlannedMutation;
  planRestore?(ctx: DriverContext, backup: AgentConfigBackupRecord | null): PlannedMutation;
}

const ALL_FOUR_FORMATS: readonly ProviderApiFormat[] = [
  "anthropic-messages",
  "openai-responses",
  "openai-completions",
  "google-generative-ai",
];

// ── Path resolution helpers ──────────────────────────────────────────────────────────────────────────────────────

function claudeSettingsPath(ctx: DriverContext): string {
  const dir = ctx.options.claudeDir ?? ctx.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(ctx.homeDir, ".claude");
  const primary = path.join(dir, "settings.json");
  if (existsSync(primary)) return primary;
  const legacy = path.join(dir, "claude.json");
  return existsSync(legacy) ? legacy : primary;
}

function claudeDirOf(ctx: DriverContext): string {
  return ctx.options.claudeDir ?? ctx.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(ctx.homeDir, ".claude");
}

function codexHomeOf(ctx: DriverContext): string {
  return ctx.options.codexHome ?? ctx.env.CODEX_HOME?.trim() ?? path.join(ctx.homeDir, ".codex");
}

function geminiDirOf(ctx: DriverContext): string {
  return ctx.options.geminiDir ?? path.join(ctx.homeDir, ".gemini");
}

function agyConfigPathOf(ctx: DriverContext): string {
  return ctx.options.agyConfigPath ?? path.join(geminiDirOf(ctx), "config", "config.json");
}

function piAgentDirOf(ctx: DriverContext): string {
  return ctx.options.piAgentDir ?? ctx.env.PI_CODING_AGENT_DIR?.trim() ?? path.join(ctx.homeDir, ".pi", "agent");
}

function ompAgentDirOf(ctx: DriverContext): string {
  return resolveOmpAgentDir(ctx.homeDir, ctx.env, ctx.options.ompAgentDir);
}

function opencodeConfigPathOf(ctx: DriverContext): string {
  return ctx.options.opencodeConfigPath ?? path.join(xdgConfigHome(ctx.homeDir, ctx.env), "opencode", "opencode.json");
}

function kiloConfigPathOf(ctx: DriverContext): string {
  if (ctx.options.kiloConfigPath) return ctx.options.kiloConfigPath;
  const dir = path.join(xdgConfigHome(ctx.homeDir, ctx.env), "kilo");
  const primary = path.join(dir, "kilo.json");
  if (existsSync(primary)) return primary;
  const legacy = path.join(dir, "opencode.json");
  return existsSync(legacy) ? legacy : primary;
}

function kimiConfigPathOf(ctx: DriverContext): string {
  if (ctx.options.kimiConfigPath) return ctx.options.kimiConfigPath;
  const envHome = ctx.env.KIMI_CODE_HOME?.trim();
  if (envHome) return path.join(envHome, "config.toml");
  const kimiCodePath = path.join(ctx.homeDir, ".kimi-code", "config.toml");
  const kimiShortPath = path.join(ctx.homeDir, ".kimi", "config.toml");
  if (existsSync(kimiCodePath)) return kimiCodePath;
  if (existsSync(kimiShortPath)) return kimiShortPath;
  return kimiShortPath;
}

function qwenDirOf(ctx: DriverContext): string {
  return ctx.options.qwenDir ?? path.join(ctx.homeDir, ".qwen");
}

function gooseDirOf(ctx: DriverContext): string {
  return ctx.options.gooseConfigDir ?? resolveGooseConfigDir(ctx.homeDir, ctx.platform, ctx.env);
}

function minimaxConfigPathOf(ctx: DriverContext): string {
  return ctx.options.minimaxConfigPath ?? path.join(ctx.homeDir, ".minimax", "config.yaml");
}

function copilotDirOf(ctx: DriverContext): string {
  return ctx.options.copilotDir ?? path.join(ctx.homeDir, ".copilot");
}

function dshDirOf(ctx: DriverContext): string {
  return ctx.options.dshDir ?? path.join(ctx.homeDir, ".dsh");
}

function baseInspection(
  caps: AgentConfigCapabilities,
  ctx: DriverContext,
  paths: string[],
  fields: Partial<AgentConfigInspection> = {},
): AgentConfigInspection {
  return {
    agent_id: caps.agentId,
    supports_model_config: caps.supportsModelConfig,
    can_inspect: caps.canInspect,
    mode: "unconfigured",
    supported_formats: [...caps.supportedFormats],
    default_format: caps.defaultFormat,
    supports_multi_model: caps.supportsMultiModel,
    requires_model: caps.requiresModel,
    config_paths: paths,
    active_profile_id: null,
    active_profile_name: null,
    active_format: null,
    base_url: null,
    has_key: false,
    key_fingerprint: null,
    default_model: null,
    models: [],
    has_backup: ctx.backup !== null,
    backup_created_at: ctx.backup?.createdAt ?? null,
    proxy_url: null,
    warning: null,
    ...fields,
  };
}

function computeFileOp(
  filePath: string,
  nextContent: string | null,
  changes: string[],
): PlannedFileOp {
  const prev = readTextIfExists(filePath);
  if (nextContent === null) {
    if (prev === null) {
      return { path: filePath, content: null, action: "unchanged", changes: [] };
    }
    return { path: filePath, content: null, action: "delete", changes };
  }
  if (prev === null) {
    return { path: filePath, content: nextContent, action: "create", changes };
  }
  if (prev === nextContent) {
    return { path: filePath, content: nextContent, action: "unchanged", changes: [] };
  }
  return { path: filePath, content: nextContent, action: "update", changes };
}

export function fileOpsToChanges(ops: readonly PlannedFileOp[]): AgentConfigFileChange[] {
  return ops.map((op) => ({
    path: op.path,
    action: op.action,
    changes: op.changes,
  }));
}

// ── 1. Claude Code (`~/.claude/settings.json`) ───────────────────────────────────────────────────────────────────

const CLAUDE_MANAGED_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
] as const;

const CLAUDE_HOT_UNSET_KEYS = new Set<string>([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
]);

function hasClaudeOfficialLogin(ctx: DriverContext): boolean {
  const dir = claudeDirOf(ctx);
  if (existsSync(path.join(dir, ".credentials.json"))) return true;
  const legacy = readJsonObjectOrNull(path.join(ctx.homeDir, ".claude.json"));
  if (legacy && (isRecord(legacy.oauthAccount) || typeof legacy.primaryApiKey === "string")) return true;
  return false;
}

const claudeDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "claude",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["anthropic-messages"],
    defaultFormat: "anthropic-messages",
    supportsMultiModel: false,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    return [claudeSettingsPath(ctx)];
  },
  inspect(ctx) {
    const filePath = claudeSettingsPath(ctx);
    const live = readJsonObjectOrNull(filePath);
    const envObj = isRecord(live?.env) ? (live.env as Record<string, unknown>) : {};
    const rawUrl = typeof envObj.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL.trim() : "";
    const rawKey =
      (typeof envObj.ANTHROPIC_AUTH_TOKEN === "string" ? envObj.ANTHROPIC_AUTH_TOKEN.trim() : "") ||
      (typeof envObj.ANTHROPIC_API_KEY === "string" ? envObj.ANTHROPIC_API_KEY.trim() : "");
    const rawModel =
      (typeof envObj.ANTHROPIC_MODEL === "string" ? envObj.ANTHROPIC_MODEL.trim() : "") ||
      (typeof live?.model === "string" ? live.model.trim() : "");

    const models: AgentModelSpec[] = [];
    const seen = new Set<string>();
    const addModel = (m: unknown) => {
      if (typeof m !== "string") return;
      const clean = m.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      models.push({ id: clean });
    };
    addModel(rawModel);
    addModel(envObj.ANTHROPIC_DEFAULT_OPUS_MODEL);
    addModel(envObj.ANTHROPIC_DEFAULT_SONNET_MODEL);
    addModel(envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL);
    addModel(envObj.ANTHROPIC_SMALL_FAST_MODEL);

    const fp = keyFingerprint(rawKey);
    const managed = ctx.managedState;
    const isProxy = isLocalhostProxyUrl(rawUrl);

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Points to local proxy ${rawUrl}. Apply a direct Profile or restore original settings.`;
    } else if (
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl) &&
      (!managed.keyFingerprint || !fp || managed.keyFingerprint === fp)
    ) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (hasClaudeOfficialLogin(ctx)) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [filePath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: rawUrl || rawKey ? "anthropic-messages" : null,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: fp,
      default_model: rawModel || null,
      models: mode === "aa_profile" && managed?.models.length ? managed.models : models,
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const filePath = claudeSettingsPath(ctx);
    const existed = existsSync(filePath);
    const live = readJsonObjectOrEmpty(filePath);
    const prevEnv = isRecord(live.env) ? { ...(live.env as Record<string, unknown>) } : {};

    // Backup only affected keys so later user permissions/hooks/MCP survive restore.
    const backupEnv: Record<string, unknown> = {};
    for (const k of CLAUDE_MANAGED_ENV_KEYS) {
      if (k in prevEnv) backupEnv[k] = prevEnv[k];
    }
    const backupData: Record<string, unknown> = {
      env: backupEnv,
      ...(live.model !== undefined ? { model: live.model } : {}),
      ...(live.effortLevel !== undefined ? { effortLevel: live.effortLevel } : {}),
    };

    const nextLive: Record<string, unknown> = { ...live };
    const nextEnv: Record<string, unknown> = { ...prevEnv };

    // Remove conflicting protocol selectors and stale ANTHROPIC_API_KEY (prefer ANTHROPIC_AUTH_TOKEN).
    for (const key of [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_GATEWAY",
      "ANTHROPIC_MODEL",
      "ANTHROPIC_SMALL_FAST_MODEL",
      "ANTHROPIC_DEFAULT_OPUS_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    ]) {
      delete nextEnv[key];
    }
    delete nextLive.model;

    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    nextEnv.ANTHROPIC_BASE_URL = baseUrl;
    nextEnv.ANTHROPIC_AUTH_TOKEN = plan.primaryApiKey;

    if (!isOfficialAnthropicUrl(baseUrl)) {
      nextEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    } else {
      delete nextEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    }

    const changes: string[] = [
      `env.ANTHROPIC_BASE_URL = ${baseUrl}`,
      "env.ANTHROPIC_AUTH_TOKEN = [redacted]",
    ];
    if (nextEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === "1") {
      changes.push("env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = 1");
    }

    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    if (defaultModel) {
      nextEnv.ANTHROPIC_MODEL = defaultModel;
      changes.push(`env.ANTHROPIC_MODEL = ${defaultModel}`);
    }

    const opus = plan.models.find((m) => /opus/iu.test(m.id));
    const sonnet = plan.models.find((m) => /sonnet/iu.test(m.id));
    const haiku = plan.models.find((m) => /haiku/iu.test(m.id));
    if (opus) {
      nextEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = opus.id;
      changes.push(`env.ANTHROPIC_DEFAULT_OPUS_MODEL = ${opus.id}`);
    }
    if (sonnet) {
      nextEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = sonnet.id;
      changes.push(`env.ANTHROPIC_DEFAULT_SONNET_MODEL = ${sonnet.id}`);
    }
    if (haiku) {
      nextEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = haiku.id;
      nextEnv.ANTHROPIC_SMALL_FAST_MODEL = haiku.id;
      changes.push(`env.ANTHROPIC_SMALL_FAST_MODEL = ${haiku.id}`);
    }

    const primarySpec = defaultModel ? plan.models.find((m) => m.id === defaultModel) : plan.models[0];
    if (primarySpec?.reasoning && primarySpec.reasoning !== "off") {
      const level =
        primarySpec.reasoning === "minimal"
          ? "low"
          : primarySpec.reasoning === "xhigh" || primarySpec.reasoning === "max"
            ? "high"
            : primarySpec.reasoning;
      nextLive.effortLevel = level;
      changes.push(`effortLevel = ${level}`);
    }

    const tombstones: string[] = [];
    const tombstoneMs = ctx.options.tombstoneMs ?? 0;
    if (tombstoneMs > 0) {
      for (const k of CLAUDE_HOT_UNSET_KEYS) {
        if (typeof prevEnv[k] === "string" && prevEnv[k] !== "" && !(k in nextEnv)) {
          nextEnv[k] = "";
          tombstones.push(k);
        }
      }
    }

    nextLive.env = nextEnv;
    const content = `${JSON.stringify(nextLive, null, 2)}\n`;
    return {
      fileOps: [computeFileOp(filePath, content, changes)],
      backupData,
      fileExisted: { [filePath]: existed },
      ...(tombstones.length > 0 ? { claudeTombstones: { filePath, keys: tombstones } } : {}),
    };
  },
  planRestore(ctx, backup) {
    const filePath = claudeSettingsPath(ctx);
    if (!existsSync(filePath)) {
      return { fileOps: [], backupData: {}, fileExisted: {} };
    }
    const live = readJsonObjectOrEmpty(filePath);
    const nextLive: Record<string, unknown> = { ...live };
    const nextEnv: Record<string, unknown> = isRecord(live.env) ? { ...(live.env as Record<string, unknown>) } : {};

    for (const k of CLAUDE_MANAGED_ENV_KEYS) {
      delete nextEnv[k];
    }
    delete nextLive.effortLevel;

    const savedEnv = isRecord(backup?.driverData?.env)
      ? (backup!.driverData.env as Record<string, unknown>)
      : {};
    for (const [k, v] of Object.entries(savedEnv)) {
      nextEnv[k] = v;
    }
    if (backup?.driverData?.model !== undefined) {
      nextLive.model = backup.driverData.model;
    }
    if (backup?.driverData?.effortLevel !== undefined) {
      nextLive.effortLevel = backup.driverData.effortLevel;
    }

    if (Object.keys(nextEnv).length > 0) {
      nextLive.env = nextEnv;
    } else {
      delete nextLive.env;
    }

    const wasCreatedByAa = backup?.fileExisted?.[filePath] === false;
    if (wasCreatedByAa && Object.keys(nextLive).length === 0) {
      return {
        fileOps: [computeFileOp(filePath, null, ["remove AA-created settings.json"])],
        backupData: {},
        fileExisted: {},
      };
    }

    const content = `${JSON.stringify(nextLive, null, 2)}\n`;
    return {
      fileOps: [computeFileOp(filePath, content, ["restore Claude Code auth & model env fields"])],
      backupData: {},
      fileExisted: {},
    };
  },
};

// ── 2. Codex (`~/.codex/config.toml` + `~/.codex/auth.json`) ─────────────────────────────────────────────────────

const CODEX_MANAGED_TOP_KEYS = new Set([
  "model_provider",
  "openai_base_url",
  "model",
  "model_reasoning_effort",
]);

function hasCodexOAuthLogin(authPath: string): boolean {
  const auth = readJsonObjectOrNull(authPath);
  if (!auth) return false;
  if (isRecord(auth.tokens)) {
    const tokenFields = [auth.tokens.access_token, auth.tokens.refresh_token, auth.tokens.id_token];
    if (tokenFields.some((v) => typeof v === "string" && v.trim().length > 0)) return true;
  }
  if (typeof auth.access_token === "string" && auth.access_token.trim().length > 0) return true;
  if (typeof auth.refresh_token === "string" && auth.refresh_token.trim().length > 0) return true;
  return false;
}

function hasCodexAuthLogin(authPath: string): boolean {
  if (hasCodexOAuthLogin(authPath)) return true;
  const auth = readJsonObjectOrNull(authPath);
  return typeof auth?.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim().length > 0;
}

const codexDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "codex",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["openai-responses", "openai-completions"],
    defaultFormat: "openai-responses",
    supportsMultiModel: false,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    const home = codexHomeOf(ctx);
    return [path.join(home, "config.toml"), path.join(home, "auth.json")];
  },
  inspect(ctx) {
    const home = codexHomeOf(ctx);
    const configPath = path.join(home, "config.toml");
    const authPath = path.join(home, "auth.json");
    const tomlText = readTextIfExists(configPath) ?? "";
    const doc = splitTomlDocument(tomlText);
    const topKv = extractTomlKeyValues(doc.topLines);
    const providerKey = topKv.model_provider?.trim() || "";
    const activeSec = providerKey
      ? doc.sections.find((s) => s.name === `model_providers.${providerKey}`)
      : undefined;
    const secKv = activeSec ? extractTomlKeyValues(activeSec.bodyLines) : {};

    const rawUrl = secKv.base_url?.trim() || topKv.openai_base_url?.trim() || "";
    const wireApi = secKv.wire_api?.trim() || "";
    const format: ProviderApiFormat | null = rawUrl
      ? wireApi === "chat"
        ? "openai-completions"
        : "openai-responses"
      : null;

    const auth = readJsonObjectOrNull(authPath);
    const authApiKey = typeof auth?.OPENAI_API_KEY === "string" ? auth.OPENAI_API_KEY.trim() : "";
    const rawKey = secKv.experimental_bearer_token?.trim() || authApiKey;
    const fp = keyFingerprint(rawKey);
    const defaultModel = topKv.model?.trim() || null;

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    const hasOAuth = hasCodexOAuthLogin(authPath);

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Codex points to local proxy ${rawUrl}. Apply a direct Profile or restore original settings.`;
    } else if (
      (providerKey === AA_CODEX_PROVIDER_KEY || providerKey === "custom") &&
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl)
    ) {
      mode = "aa_profile";
    } else if (rawUrl || (authApiKey && !hasOAuth)) {
      mode = "custom_external";
    } else if (hasOAuth) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [configPath, authPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: format,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: fp,
      default_model: defaultModel,
      models:
        mode === "aa_profile" && managed?.models.length
          ? managed.models
          : defaultModel
            ? [{ id: defaultModel }]
            : [],
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const home = codexHomeOf(ctx);
    const configPath = path.join(home, "config.toml");
    const authPath = path.join(home, "auth.json");
    const existed = existsSync(configPath);
    const existingText = readTextIfExists(configPath) ?? "";
    const doc = splitTomlDocument(existingText);
    const prevTopKv = extractTomlKeyValues(doc.topLines);
    const prevProviderKey = prevTopKv.model_provider?.trim();
    const prevActiveSection = prevProviderKey
      ? doc.sections.find((s) => s.name === `model_providers.${prevProviderKey}`)
      : undefined;
    const prevSecKv = prevActiveSection ? extractTomlKeyValues(prevActiveSection.bodyLines) : {};
    const storeMode = prevTopKv.cli_auth_credentials_store?.trim().toLowerCase() ?? "";
    // Preserve Codex's existing ChatGPT/API-key login state (matching CC Switch): when auth is present,
    // `requires_openai_auth = true` keeps `codex app-server` `account/read` & `getAuthStatus` signed in
    // while `experimental_bearer_token` still routes API requests with the Profile key. When no login
    // exists on disk, keep `requires_openai_auth = false` so Codex does not block demanding sign-in.
    const preserveLogin =
      hasCodexAuthLogin(authPath) ||
      ((storeMode === "keyring" || storeMode === "auto") && prevSecKv.requires_openai_auth?.trim() === "true");

    const backupData: Record<string, unknown> = {
      topLines: doc.topLines.filter((line) => {
        const kv = extractTomlKeyValues([line]);
        return Object.keys(kv).some((k) => CODEX_MANAGED_TOP_KEYS.has(k));
      }),
      ...(prevActiveSection
        ? {
            prevProviderSection: {
              name: prevActiveSection.name,
              headerLine: prevActiveSection.headerLine,
              bodyLines: prevActiveSection.bodyLines,
            },
          }
        : {}),
    };

    const nextTop = filterTomlLines(doc.topLines, (key) => !CODEX_MANAGED_TOP_KEYS.has(key));
    const dropSections = new Set<string>([`model_providers.${AA_CODEX_PROVIDER_KEY}`]);
    if (prevProviderKey === "magpie" || prevProviderKey === "custom") {
      dropSections.add(`model_providers.${prevProviderKey}`);
    }
    const nextSections = doc.sections.filter((sec) => !dropSections.has(sec.name));

    const wireApi = plan.primaryFormat === "openai-completions" ? "chat" : "responses";
    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    const primarySpec = defaultModel ? plan.models.find((m) => m.id === defaultModel) : plan.models[0];

    const newTopEntries: string[] = [`model_provider = ${tomlString(AA_CODEX_PROVIDER_KEY)}`];
    const requiresOpenaiAuth = preserveLogin ? "true" : "false";
    const changes: string[] = [
      `model_provider = "${AA_CODEX_PROVIDER_KEY}"`,
      `[model_providers.${AA_CODEX_PROVIDER_KEY}].base_url = ${baseUrl}`,
      `[model_providers.${AA_CODEX_PROVIDER_KEY}].wire_api = ${wireApi}`,
      `[model_providers.${AA_CODEX_PROVIDER_KEY}].requires_openai_auth = ${requiresOpenaiAuth}`,
    ];
    if (defaultModel) {
      newTopEntries.push(`model = ${tomlString(defaultModel)}`);
      changes.push(`model = ${defaultModel}`);
    }
    if (primarySpec?.reasoning && primarySpec.reasoning !== "off") {
      const effort = primarySpec.reasoning === "max" ? "xhigh" : primarySpec.reasoning;
      newTopEntries.push(`model_reasoning_effort = ${tomlString(effort)}`);
      changes.push(`model_reasoning_effort = ${effort}`);
    }

    let insertAt = nextTop.length;
    while (insertAt > 0 && nextTop[insertAt - 1]!.trim() === "") insertAt -= 1;
    nextTop.splice(insertAt, 0, ...newTopEntries);

    nextSections.push({
      name: `model_providers.${AA_CODEX_PROVIDER_KEY}`,
      headerLine: `[model_providers.${AA_CODEX_PROVIDER_KEY}]`,
      bodyLines: [
        `name = ${tomlString(plan.profileName)}`,
        `base_url = ${tomlString(baseUrl)}`,
        `wire_api = ${tomlString(wireApi)}`,
        `requires_openai_auth = ${requiresOpenaiAuth}`,
        `experimental_bearer_token = ${tomlString(plan.primaryApiKey)}`,
      ],
    });

    const rendered = renderTomlDocument({ topLines: nextTop, sections: nextSections });
    return {
      fileOps: [computeFileOp(configPath, rendered, changes)],
      backupData,
      fileExisted: { [configPath]: existed },
      managedProviderKeys: [AA_CODEX_PROVIDER_KEY],
    };
  },
  planRestore(ctx, backup) {
    const home = codexHomeOf(ctx);
    const configPath = path.join(home, "config.toml");
    if (!existsSync(configPath)) return { fileOps: [], backupData: {}, fileExisted: {} };
    const existingText = readTextIfExists(configPath) ?? "";
    const doc = splitTomlDocument(existingText);

    const nextTop = filterTomlLines(doc.topLines, (key) => !CODEX_MANAGED_TOP_KEYS.has(key));
    const nextSections = doc.sections.filter(
      (sec) => sec.name !== `model_providers.${AA_CODEX_PROVIDER_KEY}` && sec.name !== "model_providers.magpie",
    );

    const savedTopLines = Array.isArray(backup?.driverData?.topLines)
      ? (backup!.driverData.topLines as string[]).filter((x) => typeof x === "string")
      : [];
    if (savedTopLines.length > 0) {
      let insertAt = nextTop.length;
      while (insertAt > 0 && nextTop[insertAt - 1]!.trim() === "") insertAt -= 1;
      nextTop.splice(insertAt, 0, ...savedTopLines);
    }

    const savedSec = isRecord(backup?.driverData?.prevProviderSection)
      ? (backup!.driverData.prevProviderSection as {
          name?: string;
          headerLine?: string;
          bodyLines?: string[];
        })
      : null;
    if (savedSec?.name && savedSec.headerLine && Array.isArray(savedSec.bodyLines)) {
      if (!nextSections.some((s) => s.name === savedSec.name)) {
        nextSections.push({
          name: savedSec.name,
          headerLine: savedSec.headerLine,
          bodyLines: savedSec.bodyLines,
        });
      }
    }

    const rendered = renderTomlDocument({ topLines: nextTop, sections: nextSections });
    const wasCreatedByAa = backup?.fileExisted?.[configPath] === false;
    if (wasCreatedByAa && !rendered.trim()) {
      return {
        fileOps: [computeFileOp(configPath, null, ["remove AA-created config.toml"])],
        backupData: {},
        fileExisted: {},
      };
    }

    return {
      fileOps: [computeFileOp(configPath, rendered, ["remove [model_providers.aa] and restore original Codex provider"])],
      backupData: {},
      fileExisted: {},
    };
  },
};

// ── 3. Gemini CLI (`~/.gemini/settings.json` + `~/.gemini/.env`) ─────────────────────────────────────────────────

const geminiDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "gemini",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["google-generative-ai"],
    defaultFormat: "google-generative-ai",
    supportsMultiModel: false,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    const dir = geminiDirOf(ctx);
    return [path.join(dir, "settings.json"), path.join(dir, ".env")];
  },
  inspect(ctx) {
    const dir = geminiDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const settings = readJsonObjectOrNull(settingsPath);
    const envVars = parseDotEnv(readTextIfExists(envPath) ?? "");

    const rawUrl = envVars.GOOGLE_GEMINI_BASE_URL?.trim() || "";
    const rawKey = envVars.GEMINI_API_KEY?.trim() || "";
    const modelBlock = isRecord(settings?.model) ? settings.model : undefined;
    const defaultModel =
      (typeof modelBlock?.name === "string" && modelBlock.name.trim()) ||
      envVars.GEMINI_MODEL?.trim() ||
      null;

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    const hasOAuth =
      existsSync(path.join(dir, "oauth_creds.json")) || existsSync(path.join(dir, "google_accounts.json"));

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Gemini CLI points to local proxy ${rawUrl}.`;
    } else if (
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl)
    ) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (hasOAuth) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [settingsPath, envPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: rawUrl || rawKey ? "google-generative-ai" : null,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: defaultModel,
      models:
        mode === "aa_profile" && managed?.models.length
          ? managed.models
          : defaultModel
            ? [{ id: defaultModel }]
            : [],
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const dir = geminiDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const settingsExisted = existsSync(settingsPath);
    const envExisted = existsSync(envPath);

    const prevSettings = readJsonObjectOrEmpty(settingsPath);
    const prevEnvText = readTextIfExists(envPath) ?? "";
    const prevEnv = parseDotEnv(prevEnvText);
    const prevSec = isRecord(prevSettings.security) ? prevSettings.security : {};
    const prevAuth = isRecord(prevSec.auth) ? prevSec.auth : {};
    const prevModel = isRecord(prevSettings.model) ? prevSettings.model : {};

    const backupData: Record<string, unknown> = {
      selectedType: typeof prevAuth.selectedType === "string" ? prevAuth.selectedType : undefined,
      modelName: typeof prevModel.name === "string" ? prevModel.name : undefined,
      env: {
        GOOGLE_GEMINI_BASE_URL: prevEnv.GOOGLE_GEMINI_BASE_URL,
        GEMINI_API_KEY: prevEnv.GEMINI_API_KEY,
        GEMINI_MODEL: prevEnv.GEMINI_MODEL,
      },
    };

    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;

    const nextSettings: Record<string, unknown> = { ...prevSettings };
    nextSettings.security = {
      ...prevSec,
      auth: { ...prevAuth, selectedType: "gemini-api-key" },
    };
    if (defaultModel) {
      nextSettings.model = { ...prevModel, name: defaultModel };
    }

    const nextEnvText = patchDotEnvKeys(prevEnvText, {
      GOOGLE_GEMINI_BASE_URL: baseUrl,
      GEMINI_API_KEY: plan.primaryApiKey,
      GEMINI_MODEL: defaultModel,
    });

    const settingsChanges = ["security.auth.selectedType = gemini-api-key"];
    if (defaultModel) settingsChanges.push(`model.name = ${defaultModel}`);
    const envChanges = [
      `GOOGLE_GEMINI_BASE_URL = ${baseUrl}`,
      "GEMINI_API_KEY = [redacted]",
      ...(defaultModel ? [`GEMINI_MODEL = ${defaultModel}`] : []),
    ];

    return {
      fileOps: [
        computeFileOp(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, settingsChanges),
        computeFileOp(envPath, nextEnvText, envChanges),
      ],
      backupData,
      fileExisted: { [settingsPath]: settingsExisted, [envPath]: envExisted },
    };
  },
  planRestore(ctx, backup) {
    const dir = geminiDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const ops: PlannedFileOp[] = [];

    if (existsSync(settingsPath)) {
      const next = readJsonObjectOrEmpty(settingsPath);
      const sec = isRecord(next.security) ? { ...next.security } : {};
      const auth = isRecord(sec.auth) ? { ...sec.auth } : {};
      if (typeof backup?.driverData?.selectedType === "string") {
        auth.selectedType = backup.driverData.selectedType;
      } else {
        delete auth.selectedType;
      }
      if (Object.keys(auth).length > 0) sec.auth = auth;
      else delete sec.auth;
      if (Object.keys(sec).length > 0) next.security = sec;
      else delete next.security;

      const modelBlock = isRecord(next.model) ? { ...next.model } : {};
      if (typeof backup?.driverData?.modelName === "string") {
        modelBlock.name = backup.driverData.modelName;
      } else {
        delete modelBlock.name;
      }
      if (Object.keys(modelBlock).length > 0) next.model = modelBlock;
      else delete next.model;

      const content =
        backup?.fileExisted?.[settingsPath] === false && Object.keys(next).length === 0
          ? null
          : `${JSON.stringify(next, null, 2)}\n`;
      ops.push(computeFileOp(settingsPath, content, ["restore Gemini CLI settings.json"]));
    }

    if (existsSync(envPath)) {
      const savedEnv = isRecord(backup?.driverData?.env)
        ? (backup!.driverData.env as Record<string, string | undefined>)
        : {};
      const nextEnvText = patchDotEnvKeys(readTextIfExists(envPath) ?? "", {
        GOOGLE_GEMINI_BASE_URL: savedEnv.GOOGLE_GEMINI_BASE_URL,
        GEMINI_API_KEY: savedEnv.GEMINI_API_KEY,
        GEMINI_MODEL: savedEnv.GEMINI_MODEL,
      });
      const content =
        backup?.fileExisted?.[envPath] === false && !nextEnvText.trim() ? null : nextEnvText;
      ops.push(computeFileOp(envPath, content, ["restore Gemini CLI .env"]));
    }

    return { fileOps: ops, backupData: {}, fileExisted: {} };
  },
};

// ── 4. Antigravity (`~/.gemini/config/config.json`) ──────────────────────────────────────────────────────────────

const antigravityDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "antigravity",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["google-generative-ai", "openai-completions"],
    defaultFormat: "google-generative-ai",
    supportsMultiModel: true,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    return [agyConfigPathOf(ctx)];
  },
  inspect(ctx) {
    const filePath = agyConfigPathOf(ctx);
    const live = readJsonObjectOrNull(filePath);
    const gw = isRecord(live?.gateway) ? live.gateway : undefined;
    const enabled = gw?.enabled !== false;
    const rawUrl = enabled && typeof gw?.url === "string" ? gw.url.trim() : "";
    const rawKey = enabled && typeof gw?.apiKey === "string" ? gw.apiKey.trim() : "";
    const rawProto = typeof gw?.protocol === "string" ? gw.protocol.trim() : "";
    const activeFormat: ProviderApiFormat | null = rawUrl
      ? rawProto === "openai"
        ? "openai-completions"
        : "google-generative-ai"
      : null;

    const models: AgentModelSpec[] = [];
    if (Array.isArray(live?.models)) {
      for (const item of live.models) {
        if (typeof item === "string" && item.trim()) models.push({ id: item.trim() });
        else if (isRecord(item) && typeof item.id === "string" && item.id.trim()) {
          const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined;
          models.push({ id: item.id.trim(), ...(name ? { name } : {}) });
        }
      }
    }

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    const hasGoogleAuth = existsSync(path.join(geminiDirOf(ctx), "google_accounts.json"));

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Antigravity gateway points to local proxy ${rawUrl}.`;
    } else if (
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl)
    ) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (hasGoogleAuth) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [filePath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: activeFormat,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: models[0]?.id ?? null,
      models,
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const filePath = agyConfigPathOf(ctx);
    const existed = existsSync(filePath);
    const live = readJsonObjectOrEmpty(filePath);
    const backupData: Record<string, unknown> = {
      ...(live.gateway !== undefined ? { gateway: live.gateway } : {}),
      ...(live.models !== undefined ? { models: live.models } : {}),
    };

    const nextLive: Record<string, unknown> = { ...live };
    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    const protocol = plan.primaryFormat === "openai-completions" ? "openai" : "gemini";
    nextLive.gateway = {
      enabled: true,
      url: baseUrl,
      apiKey: plan.primaryApiKey,
      protocol,
    };
    const changes = [`gateway.url = ${baseUrl}`, `gateway.protocol = ${protocol}`];
    if (plan.models.length > 0) {
      nextLive.models = plan.models.map((m) => ({
        id: m.id,
        name: cleanModelDisplayName(m.name?.trim() || m.id),
      }));
      changes.push(`models = [${plan.models.map((m) => m.id).join(", ")}]`);
    } else {
      delete nextLive.models;
    }

    return {
      fileOps: [computeFileOp(filePath, `${JSON.stringify(nextLive, null, 2)}\n`, changes)],
      backupData,
      fileExisted: { [filePath]: existed },
    };
  },
  planRestore(ctx, backup) {
    const filePath = agyConfigPathOf(ctx);
    if (!existsSync(filePath)) return { fileOps: [], backupData: {}, fileExisted: {} };
    const next = readJsonObjectOrEmpty(filePath);
    delete next.gateway;
    delete next.models;
    if (backup?.driverData?.gateway !== undefined) next.gateway = backup.driverData.gateway;
    if (backup?.driverData?.models !== undefined) next.models = backup.driverData.models;

    const content =
      backup?.fileExisted?.[filePath] === false && Object.keys(next).length === 0
        ? null
        : `${JSON.stringify(next, null, 2)}\n`;
    return {
      fileOps: [computeFileOp(filePath, content, ["restore Antigravity gateway config"])],
      backupData: {},
      fileExisted: {},
    };
  },
};

// ── 5. Pi (`~/.pi/agent/models.json` + `~/.pi/agent/settings.json`) ──────────────────────────────────────────────

function providerKeyForGroup(totalGroups: number, format: ProviderApiFormat): string {
  return totalGroups > 1 ? AA_MANAGED_PROTOCOL_KEYS[format] : AA_MANAGED_KEY;
}

const piDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "pi",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ALL_FOUR_FORMATS,
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    supportsMultiProtocol: true,
  },
  configPaths(ctx) {
    const dir = piAgentDirOf(ctx);
    return [path.join(dir, "models.json"), path.join(dir, "settings.json")];
  },
  inspect(ctx) {
    const dir = piAgentDirOf(ctx);
    const modelsPath = path.join(dir, "models.json");
    const settingsPath = path.join(dir, "settings.json");
    const modelsDoc = readJsonObjectOrNull(modelsPath);
    const settingsDoc = readJsonObjectOrNull(settingsPath);
    const providers = isRecord(modelsDoc?.providers) ? modelsDoc.providers : {};

    const defaultProvider =
      typeof settingsDoc?.defaultProvider === "string" ? settingsDoc.defaultProvider.trim() : "";
    const defaultModel =
      typeof settingsDoc?.defaultModel === "string" ? settingsDoc.defaultModel.trim() : null;
    const activeProv = defaultProvider && isRecord(providers[defaultProvider]) ? providers[defaultProvider] : null;

    const rawUrl = typeof activeProv?.baseUrl === "string" ? activeProv.baseUrl.trim() : "";
    const rawKey = typeof activeProv?.apiKey === "string" ? activeProv.apiKey.trim() : "";
    const rawApi = typeof activeProv?.api === "string" ? (activeProv.api as ProviderApiFormat) : null;

    const models: AgentModelSpec[] = [];
    const inspectProviders = ALL_AA_MANAGED_KEYS.has(defaultProvider)
      ? Object.entries(providers).filter(([k]) => ALL_AA_MANAGED_KEYS.has(k))
      : activeProv
        ? [[defaultProvider, activeProv] as const]
        : [];
    for (const [, pVal] of inspectProviders) {
      if (!isRecord(pVal) || !Array.isArray(pVal.models)) continue;
      for (const m of pVal.models) {
        if (isRecord(m) && typeof m.id === "string" && m.id.trim()) {
          const id = m.id.trim();
          const name = typeof m.name === "string" && m.name.trim() && m.name.trim() !== id ? m.name.trim() : undefined;
          models.push({ id, ...(name ? { name } : {}) });
        }
      }
    }

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Pi provider "${defaultProvider}" points to local proxy ${rawUrl}.`;
    } else if (ALL_AA_MANAGED_KEYS.has(defaultProvider) && managed) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (defaultProvider || existsSync(path.join(dir, "auth.json"))) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [modelsPath, settingsPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: rawApi,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: defaultModel,
      models,
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const dir = piAgentDirOf(ctx);
    const modelsPath = path.join(dir, "models.json");
    const settingsPath = path.join(dir, "settings.json");
    const modelsExisted = existsSync(modelsPath);
    const settingsExisted = existsSync(settingsPath);

    const prevModelsDoc = readJsonObjectOrEmpty(modelsPath);
    const prevSettingsDoc = readJsonObjectOrEmpty(settingsPath);
    const prevProviders = isRecord(prevModelsDoc.providers) ? { ...prevModelsDoc.providers } : {};

    const backupData: Record<string, unknown> = {
      defaultProvider:
        typeof prevSettingsDoc.defaultProvider === "string" ? prevSettingsDoc.defaultProvider : undefined,
      defaultModel:
        typeof prevSettingsDoc.defaultModel === "string" ? prevSettingsDoc.defaultModel : undefined,
      defaultThinkingLevel:
        typeof prevSettingsDoc.defaultThinkingLevel === "string" ? prevSettingsDoc.defaultThinkingLevel : undefined,
    };

    const nextProviders: Record<string, unknown> = { ...prevProviders };
    for (const k of ALL_AA_MANAGED_KEYS) delete nextProviders[k];
    // Clean up stale Magpie provider entry if defaultProvider pointed to it.
    if (typeof prevSettingsDoc.defaultProvider === "string") {
      const prevDef = prevSettingsDoc.defaultProvider;
      const prevObj = prevProviders[prevDef];
      if (isRecord(prevObj) && typeof prevObj.baseUrl === "string" && isLocalhostProxyUrl(prevObj.baseUrl)) {
        backupData.prevProxyProvider = { key: prevDef, value: prevObj };
        delete nextProviders[prevDef];
      }
    }

    const managedKeys: string[] = [];
    const modelChanges: string[] = [];
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    let defaultProviderKey = providerKeyForGroup(plan.groups.length, plan.primaryFormat);

    for (const group of plan.groups) {
      const pKey = providerKeyForGroup(plan.groups.length, group.format);
      managedKeys.push(pKey);
      if (defaultModel && group.models.some((m) => m.id === defaultModel)) {
        defaultProviderKey = pKey;
      }
      const piModels = group.models.map((m) => ({
        id: m.id,
        name: cleanModelDisplayName(m.name?.trim() || m.id),
        ...(m.reasoning !== undefined && m.reasoning !== null ? { reasoning: m.reasoning !== "off" } : {}),
      }));
      nextProviders[pKey] = {
        name: plan.profileName,
        baseUrl: normalizeBaseUrl(group.baseUrl),
        api: group.format,
        apiKey: group.apiKey,
        models: piModels,
      };
      modelChanges.push(
        `providers.${pKey}: ${group.format} -> ${normalizeBaseUrl(group.baseUrl)} (${piModels.length} models)`,
      );
    }

    const nextModelsDoc: Record<string, unknown> = { ...prevModelsDoc, providers: nextProviders };
    const nextSettingsDoc: Record<string, unknown> = { ...prevSettingsDoc };
    nextSettingsDoc.defaultProvider = defaultProviderKey;
    const settingsChanges = [`defaultProvider = ${defaultProviderKey}`];
    if (defaultModel) {
      nextSettingsDoc.defaultModel = defaultModel;
      settingsChanges.push(`defaultModel = ${defaultModel}`);
    } else {
      delete nextSettingsDoc.defaultModel;
    }
    const primarySpec = defaultModel ? plan.models.find((m) => m.id === defaultModel) : plan.models[0];
    if (primarySpec?.reasoning) {
      nextSettingsDoc.defaultThinkingLevel = primarySpec.reasoning;
      settingsChanges.push(`defaultThinkingLevel = ${primarySpec.reasoning}`);
    }

    return {
      fileOps: [
        computeFileOp(modelsPath, `${JSON.stringify(nextModelsDoc, null, 2)}\n`, modelChanges),
        computeFileOp(settingsPath, `${JSON.stringify(nextSettingsDoc, null, 2)}\n`, settingsChanges),
      ],
      backupData,
      fileExisted: { [modelsPath]: modelsExisted, [settingsPath]: settingsExisted },
      managedProviderKeys: managedKeys,
    };
  },
  planRestore(ctx, backup) {
    const dir = piAgentDirOf(ctx);
    const modelsPath = path.join(dir, "models.json");
    const settingsPath = path.join(dir, "settings.json");
    const ops: PlannedFileOp[] = [];

    if (existsSync(modelsPath)) {
      const doc = readJsonObjectOrEmpty(modelsPath);
      const providers = isRecord(doc.providers) ? { ...doc.providers } : {};
      for (const k of ALL_AA_MANAGED_KEYS) delete providers[k];
      doc.providers = providers;
      const content =
        backup?.fileExisted?.[modelsPath] === false && Object.keys(providers).length === 0
          ? null
          : `${JSON.stringify(doc, null, 2)}\n`;
      ops.push(computeFileOp(modelsPath, content, ["remove AA managed providers from Pi models.json"]));
    }

    if (existsSync(settingsPath)) {
      const doc = readJsonObjectOrEmpty(settingsPath);
      if (typeof backup?.driverData?.defaultProvider === "string") {
        doc.defaultProvider = backup.driverData.defaultProvider;
      } else {
        delete doc.defaultProvider;
      }
      if (typeof backup?.driverData?.defaultModel === "string") {
        doc.defaultModel = backup.driverData.defaultModel;
      } else {
        delete doc.defaultModel;
      }
      if (typeof backup?.driverData?.defaultThinkingLevel === "string") {
        doc.defaultThinkingLevel = backup.driverData.defaultThinkingLevel;
      } else {
        delete doc.defaultThinkingLevel;
      }
      const content =
        backup?.fileExisted?.[settingsPath] === false && Object.keys(doc).length === 0
          ? null
          : `${JSON.stringify(doc, null, 2)}\n`;
      ops.push(computeFileOp(settingsPath, content, ["restore Pi defaultProvider and defaultModel"]));
    }

    return { fileOps: ops, backupData: {}, fileExisted: {} };
  },
};

// ── 5b. Oh My Pi (`~/.omp/agent/models.yml` + `~/.omp/agent/config.yml`) ─────────────────────────────────────────

function splitOmpModelSelector(selector: string | undefined): { provider: string; model: string | null } {
  const clean = selector?.trim() ?? "";
  if (!clean) return { provider: "", model: null };
  const slash = clean.indexOf("/");
  if (slash <= 0) return { provider: "", model: clean };
  return {
    provider: clean.slice(0, slash).trim(),
    model: clean.slice(slash + 1).trim() || null,
  };
}

function readOmpModelsMap(dir: string): Record<string, OmpProviderEntry> {
  const ymlPath = path.join(dir, "models.yml");
  const ymlText = readTextIfExists(ymlPath);
  if (ymlText !== null) {
    return parseOmpModelsYaml(ymlText);
  }
  const jsonDoc = readJsonObjectOrNull(path.join(dir, "models.json"));
  const providers = isRecord(jsonDoc?.providers) ? jsonDoc.providers : {};
  const out: Record<string, OmpProviderEntry> = {};
  for (const [key, raw] of Object.entries(providers)) {
    if (!isRecord(raw)) continue;
    const models: OmpProviderEntry["models"] = [];
    if (Array.isArray(raw.models)) {
      for (const m of raw.models) {
        if (isRecord(m) && typeof m.id === "string" && m.id.trim()) {
          models.push({
            id: m.id.trim(),
            ...(typeof m.name === "string" && m.name.trim() ? { name: m.name.trim() } : {}),
            ...(typeof m.api === "string" && m.api.trim() ? { api: m.api.trim() } : {}),
            ...(typeof m.baseUrl === "string" && m.baseUrl.trim() ? { baseUrl: m.baseUrl.trim() } : {}),
            ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
          });
        }
      }
    }
    out[key] = {
      ...(typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? { baseUrl: raw.baseUrl.trim() } : {}),
      ...(typeof raw.apiKey === "string" && raw.apiKey.trim() ? { apiKey: raw.apiKey.trim() } : {}),
      ...(typeof raw.api === "string" && raw.api.trim() ? { api: raw.api.trim() } : {}),
      models,
    };
  }
  return out;
}

const ompDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "omp",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ALL_FOUR_FORMATS,
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    supportsMultiProtocol: true,
  },
  configPaths(ctx) {
    const dir = ompAgentDirOf(ctx);
    return [path.join(dir, "models.yml"), path.join(dir, "config.yml")];
  },
  inspect(ctx) {
    const dir = ompAgentDirOf(ctx);
    const modelsPath = path.join(dir, "models.yml");
    const configPath = path.join(dir, "config.yml");
    const providers = readOmpModelsMap(dir);
    const configSummary = parseOmpConfigYaml(readTextIfExists(configPath) ?? "");

    const { provider: defaultProvider, model: defaultModel } = splitOmpModelSelector(configSummary.defaultModelRole);
    const activeProv = defaultProvider ? (providers[defaultProvider] ?? null) : null;

    const rawUrl = activeProv?.baseUrl?.trim() ?? "";
    const rawKey = activeProv?.apiKey?.trim() ?? "";
    const rawApi =
      activeProv?.api && (ALL_FOUR_FORMATS as readonly string[]).includes(activeProv.api)
        ? (activeProv.api as ProviderApiFormat)
        : null;

    const models: AgentModelSpec[] = [];
    const inspectProviders = ALL_AA_MANAGED_KEYS.has(defaultProvider)
      ? Object.entries(providers).filter(([k]) => ALL_AA_MANAGED_KEYS.has(k))
      : activeProv
        ? [[defaultProvider, activeProv] as const]
        : [];
    for (const [, pVal] of inspectProviders) {
      for (const m of pVal.models) {
        if (!m.id.trim()) continue;
        const id = m.id.trim();
        const name = m.name?.trim() && m.name.trim() !== id ? m.name.trim() : undefined;
        models.push({ id, ...(name ? { name } : {}) });
      }
    }

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    const hasOmpSqliteAuth = readOmpSqliteAuthProviders(path.join(dir, "agent.db")).length > 0;
    const hasLegacyAuthJson = existsSync(path.join(dir, "auth.json"));

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Oh My Pi provider "${defaultProvider}" points to local proxy ${rawUrl}.`;
    } else if (ALL_AA_MANAGED_KEYS.has(defaultProvider) && managed) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (defaultProvider || hasOmpSqliteAuth || hasLegacyAuthJson) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [modelsPath, configPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: rawApi,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: defaultModel,
      models,
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const dir = ompAgentDirOf(ctx);
    const modelsPath = path.join(dir, "models.yml");
    const configPath = path.join(dir, "config.yml");
    const modelsExisted = existsSync(modelsPath);
    const configExisted = existsSync(configPath);

    const prevModelsText = readTextIfExists(modelsPath) ?? "";
    const prevConfigText = readTextIfExists(configPath) ?? "";
    const prevProviders = parseOmpModelsYaml(prevModelsText);
    const prevConfigSummary = parseOmpConfigYaml(prevConfigText);

    const backupData: Record<string, unknown> = {
      defaultModelRole: prevConfigSummary.defaultModelRole,
      defaultThinkingLevel: prevConfigSummary.defaultThinkingLevel,
    };

    const removeKeys = new Set<string>(ALL_AA_MANAGED_KEYS);
    const prevSelector = splitOmpModelSelector(prevConfigSummary.defaultModelRole);
    if (prevSelector.provider) {
      const prevObj = prevProviders[prevSelector.provider];
      if (prevObj?.baseUrl && isLocalhostProxyUrl(prevObj.baseUrl)) {
        backupData.prevProxyProvider = { key: prevSelector.provider, value: prevObj };
        removeKeys.add(prevSelector.provider);
      }
    }

    const nextProviders: Record<string, OmpProviderEntry> = {};
    const managedKeys: string[] = [];
    const modelChanges: string[] = [];
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    let defaultProviderKey = providerKeyForGroup(plan.groups.length, plan.primaryFormat);

    for (const group of plan.groups) {
      const pKey = providerKeyForGroup(plan.groups.length, group.format);
      managedKeys.push(pKey);
      if (defaultModel && group.models.some((m) => m.id === defaultModel)) {
        defaultProviderKey = pKey;
      }
      const ompModels: OmpProviderEntry["models"] = group.models
        .filter((m) => m.id.trim().length > 0)
        .map((m) => {
          const cleanId = m.id.trim();
          const cleanName = cleanModelDisplayName(m.name?.trim() || cleanId) || cleanId;
          return {
            id: cleanId,
            name: cleanName,
            ...(m.reasoning !== undefined && m.reasoning !== null ? { reasoning: m.reasoning !== "off" } : {}),
          };
        });
      const baseUrl = normalizeBaseUrl(group.baseUrl);
      nextProviders[pKey] = {
        baseUrl,
        apiKey: group.apiKey.trim(),
        api: group.format,
        models: ompModels,
      };
      modelChanges.push(`providers.${pKey}: ${group.format} -> ${baseUrl} (${ompModels.length} models)`);
    }

    const nextModelsYaml = patchOmpModelsYaml(prevModelsText, {
      removeKeys,
      setProviders: nextProviders,
    });

    const nextRole = defaultModel ? `${defaultProviderKey}/${defaultModel}` : null;
    const primarySpec = defaultModel ? plan.models.find((m) => m.id === defaultModel) : plan.models[0];
    const nextThinking = primarySpec?.reasoning ?? undefined;

    const nextConfigYaml = patchOmpConfigYaml(prevConfigText, {
      defaultModelRole: nextRole,
      ...(nextThinking !== undefined ? { defaultThinkingLevel: nextThinking } : {}),
    });

    const configChanges: string[] = [];
    if (nextRole) configChanges.push(`modelRoles.default = ${nextRole}`);
    if (nextThinking !== undefined) configChanges.push(`defaultThinkingLevel = ${nextThinking}`);

    return {
      fileOps: [
        computeFileOp(modelsPath, nextModelsYaml, modelChanges),
        computeFileOp(configPath, nextConfigYaml, configChanges),
      ],
      backupData,
      fileExisted: { [modelsPath]: modelsExisted, [configPath]: configExisted },
      managedProviderKeys: [
        defaultProviderKey,
        ...managedKeys.filter((k) => k !== defaultProviderKey),
      ],
    };
  },
  planRestore(ctx, backup) {
    const dir = ompAgentDirOf(ctx);
    const modelsPath = path.join(dir, "models.yml");
    const configPath = path.join(dir, "config.yml");
    const ops: PlannedFileOp[] = [];

    if (existsSync(modelsPath)) {
      const prevText = readTextIfExists(modelsPath) ?? "";
      const nextText = patchOmpModelsYaml(prevText, { removeKeys: ALL_AA_MANAGED_KEYS });
      const content = backup?.fileExisted?.[modelsPath] === false && !nextText.trim() ? null : nextText;
      ops.push(computeFileOp(modelsPath, content, ["remove AA managed providers from Oh My Pi models.yml"]));
    }

    if (existsSync(configPath)) {
      const prevText = readTextIfExists(configPath) ?? "";
      const nextText = patchOmpConfigYaml(prevText, {
        defaultModelRole:
          typeof backup?.driverData?.defaultModelRole === "string"
            ? backup.driverData.defaultModelRole
            : null,
        defaultThinkingLevel:
          typeof backup?.driverData?.defaultThinkingLevel === "string"
            ? backup.driverData.defaultThinkingLevel
            : null,
      });
      const content = backup?.fileExisted?.[configPath] === false && !nextText.trim() ? null : nextText;
      ops.push(computeFileOp(configPath, content, ["restore Oh My Pi modelRoles.default and defaultThinkingLevel"]));
    }

    return { fileOps: ops, backupData: {}, fileExisted: {} };
  },
};

// ── 6 & 7. OpenCode (`opencode.json`) & Kilo Code (`kilo.json`) ──────────────────────────────────────────────────

function makeOpenCodeFamilyDriver(
  agentId: "opencode" | "kilo",
  schemaUrl: string,
  pathResolver: (ctx: DriverContext) => string,
): NativeAgentDriver {
  return {
    capabilities: {
      agentId,
      supportsModelConfig: true,
      canInspect: true,
      supportedFormats: ALL_FOUR_FORMATS,
      defaultFormat: "openai-completions",
      supportsMultiModel: true,
      requiresModel: true,
      supportsMultiProtocol: true,
    },
    configPaths(ctx) {
      return [pathResolver(ctx)];
    },
    inspect(ctx) {
      const configPath = pathResolver(ctx);
      const doc = readJsonObjectOrNull(configPath);
      const providers = isRecord(doc?.provider) ? doc.provider : {};
      const modelStr = typeof doc?.model === "string" ? doc.model.trim() : "";
      const slashIdx = modelStr.indexOf("/");
      const providerKey = slashIdx > 0 ? modelStr.slice(0, slashIdx) : "";
      const defaultModel = slashIdx > 0 ? modelStr.slice(slashIdx + 1) : modelStr || null;
      const activeProv = providerKey && isRecord(providers[providerKey]) ? providers[providerKey] : null;
      const opts = isRecord(activeProv?.options) ? activeProv.options : {};
      const rawUrl = typeof opts.baseURL === "string" ? opts.baseURL.trim() : "";
      const rawKey = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";
      const format: ProviderApiFormat | null = activeProv ? formatFromAiSdkNpm(activeProv.npm) : null;

      const models: AgentModelSpec[] = [];
      const inspectProviders = ALL_AA_MANAGED_KEYS.has(providerKey)
        ? Object.entries(providers).filter(([k]) => ALL_AA_MANAGED_KEYS.has(k))
        : activeProv
          ? [[providerKey, activeProv] as const]
          : [];
      for (const [, pVal] of inspectProviders) {
        if (!isRecord(pVal) || !isRecord(pVal.models)) continue;
        for (const [mId, mVal] of Object.entries(pVal.models)) {
          const name =
            isRecord(mVal) && typeof mVal.name === "string" && mVal.name.trim() && mVal.name.trim() !== mId
              ? mVal.name.trim()
              : undefined;
          models.push({ id: mId, ...(name ? { name } : {}) });
        }
      }

      const isProxy = isLocalhostProxyUrl(rawUrl);
      const managed = ctx.managedState;
      let mode: AgentConfigMode = "unconfigured";
      let warning: string | null = null;
      if (isProxy) {
        mode = "external_proxy";
        warning = `${agentId} provider "${providerKey}" points to local proxy ${rawUrl}.`;
      } else if (ALL_AA_MANAGED_KEYS.has(providerKey) && managed) {
        mode = "aa_profile";
      } else if (rawUrl || rawKey) {
        mode = "custom_external";
      } else if (modelStr) {
        mode = "official_auth";
      }

      return baseInspection(this.capabilities, ctx, [configPath], {
        mode,
        active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
        active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
        active_format: format,
        base_url: rawUrl || null,
        has_key: rawKey.length > 0,
        key_fingerprint: keyFingerprint(rawKey),
        default_model: defaultModel,
        models,
        proxy_url: isProxy ? rawUrl : null,
        warning,
      });
    },
    planApply(ctx, plan) {
      const configPath = pathResolver(ctx);
      const existed = existsSync(configPath);
      const prevDoc = readJsonObjectOrEmpty(configPath);
      const nextDoc: Record<string, unknown> = { ...prevDoc };
      if (typeof nextDoc.$schema !== "string") nextDoc.$schema = schemaUrl;

      const prevProviders = isRecord(prevDoc.provider) ? { ...prevDoc.provider } : {};
      const nextProviders: Record<string, unknown> = { ...prevProviders };
      for (const k of ALL_AA_MANAGED_KEYS) delete nextProviders[k];

      const backupData: Record<string, unknown> = {
        model: typeof prevDoc.model === "string" ? prevDoc.model : undefined,
      };

      const managedKeys: string[] = [];
      const changes: string[] = [];
      const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
      let defaultProviderKey = providerKeyForGroup(plan.groups.length, plan.primaryFormat);

      for (const group of plan.groups) {
        const pKey = providerKeyForGroup(plan.groups.length, group.format);
        managedKeys.push(pKey);
        if (defaultModel && group.models.some((m) => m.id === defaultModel)) {
          defaultProviderKey = pKey;
        }
        const modelsMap: Record<string, Record<string, unknown>> = {};
        for (const m of group.models) {
          const entry: Record<string, unknown> = {
            name: cleanModelDisplayName(m.name?.trim() || m.id),
          };
          if (m.reasoning !== undefined && m.reasoning !== null) {
            entry.reasoning = m.reasoning !== "off";
            if (m.reasoning !== "off") {
              entry.options = { reasoningEffort: m.reasoning };
            }
          }
          modelsMap[m.id] = entry;
        }
        nextProviders[pKey] = {
          npm: aiSdkNpmForFormat(group.format),
          name: plan.profileName,
          options: {
            baseURL: normalizeBaseUrl(group.baseUrl),
            apiKey: group.apiKey,
          },
          models: modelsMap,
        };
        changes.push(
          `provider.${pKey}: ${group.format} -> ${normalizeBaseUrl(group.baseUrl)} (${group.models.length} models)`,
        );
      }

      nextDoc.provider = nextProviders;
      if (defaultModel) {
        nextDoc.model = `${defaultProviderKey}/${defaultModel}`;
        changes.push(`model = ${defaultProviderKey}/${defaultModel}`);
      }

      return {
        fileOps: [computeFileOp(configPath, `${JSON.stringify(nextDoc, null, 2)}\n`, changes)],
        backupData,
        fileExisted: { [configPath]: existed },
        managedProviderKeys: managedKeys,
      };
    },
    planRestore(ctx, backup) {
      const configPath = pathResolver(ctx);
      if (!existsSync(configPath)) return { fileOps: [], backupData: {}, fileExisted: {} };
      const doc = readJsonObjectOrEmpty(configPath);
      const providers = isRecord(doc.provider) ? { ...doc.provider } : {};
      for (const k of ALL_AA_MANAGED_KEYS) delete providers[k];
      if (Object.keys(providers).length > 0) doc.provider = providers;
      else delete doc.provider;

      if (typeof backup?.driverData?.model === "string") {
        doc.model = backup.driverData.model;
      } else {
        delete doc.model;
      }

      const content =
        backup?.fileExisted?.[configPath] === false &&
        Object.keys(doc).filter((k) => k !== "$schema").length === 0
          ? null
          : `${JSON.stringify(doc, null, 2)}\n`;
      return {
        fileOps: [computeFileOp(configPath, content, [`restore ${agentId} provider config`])],
        backupData: {},
        fileExisted: {},
      };
    },
  };
}

const opencodeDriver = makeOpenCodeFamilyDriver(
  "opencode",
  "https://opencode.ai/config.json",
  opencodeConfigPathOf,
);

const kiloDriver = makeOpenCodeFamilyDriver(
  "kilo",
  "https://app.kilo.ai/config.json",
  kiloConfigPathOf,
);

// ── 8. Kimi Code (`~/.kimi/config.toml` or `~/.kimi-code/config.toml`) ───────────────────────────────────────────

function formatFromKimiType(kimiType: string | undefined): ProviderApiFormat {
  if (kimiType === "anthropic") return "anthropic-messages";
  if (kimiType === "openai_responses") return "openai-responses";
  if (kimiType === "google-genai") return "google-generative-ai";
  return "openai-completions";
}

const kimiDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "kimi",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ALL_FOUR_FORMATS,
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    supportsMultiProtocol: true,
  },
  configPaths(ctx) {
    return [kimiConfigPathOf(ctx)];
  },
  inspect(ctx) {
    const configPath = kimiConfigPathOf(ctx);
    const tomlText = readTextIfExists(configPath) ?? "";
    const doc = splitTomlDocument(tomlText);
    const topKv = extractTomlKeyValues(doc.topLines);
    const defaultModelRef = topKv.default_model?.trim() || "";

    const slashIdx = defaultModelRef.indexOf("/");
    const activeProviderKey = slashIdx > 0 ? defaultModelRef.slice(0, slashIdx) : "";
    const activeModelId = slashIdx > 0 ? defaultModelRef.slice(slashIdx + 1) : defaultModelRef || null;

    const providerSec = activeProviderKey
      ? doc.sections.find((s) => s.name === `providers.${activeProviderKey}`)
      : undefined;
    const pKv = providerSec ? extractTomlKeyValues(providerSec.bodyLines) : {};
    const rawUrl = pKv.base_url?.trim() || "";
    const rawKey = pKv.api_key?.trim() || "";
    const activeFormat = providerSec ? formatFromKimiType(pKv.type) : null;

    const models: AgentModelSpec[] = [];
    for (const sec of doc.sections) {
      if (!sec.name.startsWith("models.")) continue;
      const mKv = extractTomlKeyValues(sec.bodyLines);
      if (ALL_AA_MANAGED_KEYS.has(activeProviderKey)) {
        if (!mKv.provider || !ALL_AA_MANAGED_KEYS.has(mKv.provider)) continue;
      } else if (activeProviderKey && mKv.provider !== activeProviderKey) {
        continue;
      }
      if (mKv.model) models.push({ id: mKv.model });
    }

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Kimi Code provider "${activeProviderKey}" points to local proxy ${rawUrl}.`;
    } else if (ALL_AA_MANAGED_KEYS.has(activeProviderKey) && managed) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (defaultModelRef) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [configPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: activeFormat,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: activeModelId,
      models,
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const configPath = kimiConfigPathOf(ctx);
    const existed = existsSync(configPath);
    const existingText = readTextIfExists(configPath) ?? "";
    const doc = splitTomlDocument(existingText);
    const prevTopKv = extractTomlKeyValues(doc.topLines);
    const backupData: Record<string, unknown> = {
      defaultModel: prevTopKv.default_model,
    };

    const nextTop = filterTomlLines(doc.topLines, (k) => k !== "default_model");
    const nextSections = doc.sections.filter((sec) => {
      for (const k of ALL_AA_MANAGED_KEYS) {
        if (sec.name === `providers.${k}` || sec.name.startsWith(`models.${k}/`)) return false;
      }
      return true;
    });

    const managedKeys: string[] = [];
    const changes: string[] = [];
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    let defaultProviderKey = providerKeyForGroup(plan.groups.length, plan.primaryFormat);

    for (const group of plan.groups) {
      const pKey = providerKeyForGroup(plan.groups.length, group.format);
      managedKeys.push(pKey);
      if (defaultModel && group.models.some((m) => m.id === defaultModel)) {
        defaultProviderKey = pKey;
      }
      nextSections.push({
        name: `providers.${pKey}`,
        headerLine: `[providers.${pKey}]`,
        bodyLines: [
          `type = ${tomlString(kimiTypeForFormat(group.format))}`,
          `base_url = ${tomlString(normalizeBaseUrl(group.baseUrl))}`,
          `api_key = ${tomlString(group.apiKey)}`,
        ],
      });
      for (const m of group.models) {
        const alias = `${pKey}/${m.id}`;
        nextSections.push({
          name: `models.${alias}`,
          headerLine: `[models.${tomlString(alias)}]`,
          bodyLines: [
            `provider = ${tomlString(pKey)}`,
            `model = ${tomlString(m.id)}`,
            "max_context_size = 128000",
          ],
        });
      }
      changes.push(
        `[providers.${pKey}]: ${group.format} -> ${normalizeBaseUrl(group.baseUrl)} (${group.models.length} models)`,
      );
    }

    if (defaultModel) {
      let insertAt = nextTop.length;
      while (insertAt > 0 && nextTop[insertAt - 1]!.trim() === "") insertAt -= 1;
      nextTop.splice(insertAt, 0, `default_model = ${tomlString(`${defaultProviderKey}/${defaultModel}`)}`);
      changes.push(`default_model = ${defaultProviderKey}/${defaultModel}`);
    }

    const rendered = renderTomlDocument({ topLines: nextTop, sections: nextSections });
    return {
      fileOps: [computeFileOp(configPath, rendered, changes)],
      backupData,
      fileExisted: { [configPath]: existed },
      managedProviderKeys: managedKeys,
    };
  },
  planRestore(ctx, backup) {
    const configPath = kimiConfigPathOf(ctx);
    if (!existsSync(configPath)) return { fileOps: [], backupData: {}, fileExisted: {} };
    const doc = splitTomlDocument(readTextIfExists(configPath) ?? "");
    const nextTop = filterTomlLines(doc.topLines, (k) => k !== "default_model");
    const nextSections = doc.sections.filter((sec) => {
      for (const k of ALL_AA_MANAGED_KEYS) {
        if (sec.name === `providers.${k}` || sec.name.startsWith(`models.${k}/`)) return false;
      }
      return true;
    });
    if (typeof backup?.driverData?.defaultModel === "string" && backup.driverData.defaultModel.trim()) {
      let insertAt = nextTop.length;
      while (insertAt > 0 && nextTop[insertAt - 1]!.trim() === "") insertAt -= 1;
      nextTop.splice(insertAt, 0, `default_model = ${tomlString(backup.driverData.defaultModel.trim())}`);
    }
    const rendered = renderTomlDocument({ topLines: nextTop, sections: nextSections });
    const content = backup?.fileExisted?.[configPath] === false && !rendered.trim() ? null : rendered;
    return {
      fileOps: [computeFileOp(configPath, content, ["restore Kimi Code config.toml"])],
      backupData: {},
      fileExisted: {},
    };
  },
};

// ── 9. Qwen Code (`~/.qwen/settings.json` + `~/.qwen/.env`) ──────────────────────────────────────────────────────

const qwenDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "qwen",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["openai-completions", "anthropic-messages", "google-generative-ai"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    supportsMultiProtocol: true,
  },
  configPaths(ctx) {
    const dir = qwenDirOf(ctx);
    return [path.join(dir, "settings.json"), path.join(dir, ".env")];
  },
  inspect(ctx) {
    const dir = qwenDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const settings = readJsonObjectOrNull(settingsPath);
    const envVars = parseDotEnv(readTextIfExists(envPath) ?? "");
    const modelBlock = isRecord(settings?.model) ? settings.model : undefined;
    const defaultModel = typeof modelBlock?.name === "string" ? modelBlock.name.trim() : null;
    const providers = isRecord(settings?.modelProviders) ? settings.modelProviders : {};

    let rawUrl = "";
    let rawKey = envVars[AA_QWEN_API_KEY_ENV]?.trim() || "";
    let hasAaEntry = false;
    let activeFormat: ProviderApiFormat | null = null;
    const models: AgentModelSpec[] = [];

    for (const [protoKey, rawList] of Object.entries(providers)) {
      if (!Array.isArray(rawList)) continue;
      for (const item of rawList) {
        if (!isRecord(item) || typeof item.id !== "string") continue;
        const isManagedEntry =
          typeof item.envKey === "string" && item.envKey.startsWith(AA_QWEN_API_KEY_ENV);
        if (isManagedEntry) {
          hasAaEntry = true;
          if (!rawUrl && typeof item.baseUrl === "string") rawUrl = item.baseUrl.trim();
          if (!rawKey && typeof item.envKey === "string" && envVars[item.envKey]) {
            rawKey = envVars[item.envKey]!.trim();
          }
          if (!activeFormat) {
            activeFormat =
              protoKey === "anthropic"
                ? "anthropic-messages"
                : protoKey === "gemini"
                  ? "google-generative-ai"
                  : "openai-completions";
          }
          const name =
            typeof item.name === "string" && item.name.trim() && item.name.trim() !== item.id
              ? item.name.trim()
              : undefined;
          models.push({ id: item.id, ...(name ? { name } : {}) });
        } else if (!rawUrl && item.id === defaultModel && typeof item.baseUrl === "string") {
          rawUrl = item.baseUrl.trim();
        }
      }
    }

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    const hasOAuth = existsSync(path.join(dir, "oauth_creds.json"));
    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Qwen Code model provider points to local proxy ${rawUrl}.`;
    } else if (hasAaEntry && managed) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (hasOAuth) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [settingsPath, envPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: activeFormat,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: defaultModel,
      models,
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const dir = qwenDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const settingsExisted = existsSync(settingsPath);
    const envExisted = existsSync(envPath);

    const prevSettings = readJsonObjectOrEmpty(settingsPath);
    const prevEnvText = readTextIfExists(envPath) ?? "";
    const prevSec = isRecord(prevSettings.security) ? prevSettings.security : {};
    const prevAuth = isRecord(prevSec.auth) ? prevSec.auth : {};
    const prevModel = isRecord(prevSettings.model) ? prevSettings.model : {};

    const backupData: Record<string, unknown> = {
      selectedType: typeof prevAuth.selectedType === "string" ? prevAuth.selectedType : undefined,
      modelName: typeof prevModel.name === "string" ? prevModel.name : undefined,
    };

    const nextSettings: Record<string, unknown> = { ...prevSettings };
    const providers: Record<string, unknown> = isRecord(nextSettings.modelProviders)
      ? { ...nextSettings.modelProviders }
      : {};
    // Strip any previous AA-managed Qwen model entries while keeping user entries intact.
    for (const [protoKey, rawList] of Object.entries(providers)) {
      if (!Array.isArray(rawList)) continue;
      const kept = rawList.filter(
        (item) => !(isRecord(item) && typeof item.envKey === "string" && item.envKey.startsWith(AA_QWEN_API_KEY_ENV)),
      );
      if (kept.length > 0) providers[protoKey] = kept;
      else delete providers[protoKey];
    }

    const envUpdates: Record<string, string | undefined> = {
      [AA_QWEN_API_KEY_ENV]: plan.primaryApiKey,
    };
    const settingsChanges: string[] = [];
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    let selectedProto = qwenProtoForFormat(plan.primaryFormat);

    for (const group of plan.groups) {
      const proto = qwenProtoForFormat(group.format);
      if (defaultModel && group.models.some((m) => m.id === defaultModel)) {
        selectedProto = proto;
      }
      const envKey =
        group.apiKey === plan.primaryApiKey
          ? AA_QWEN_API_KEY_ENV
          : `${AA_QWEN_API_KEY_ENV}_${proto.toUpperCase()}`;
      envUpdates[envKey] = group.apiKey;
      const existingList = Array.isArray(providers[proto]) ? [...(providers[proto] as unknown[])] : [];
      for (const m of group.models) {
        existingList.push({
          id: m.id,
          name: cleanModelDisplayName(m.name?.trim() || m.id),
          baseUrl: normalizeBaseUrl(group.baseUrl),
          envKey,
        });
      }
      providers[proto] = existingList;
      settingsChanges.push(
        `modelProviders.${proto}: ${normalizeBaseUrl(group.baseUrl)} (${group.models.length} models)`,
      );
    }

    nextSettings.modelProviders = providers;
    nextSettings.security = { ...prevSec, auth: { ...prevAuth, selectedType: selectedProto } };
    if (defaultModel) {
      nextSettings.model = { ...prevModel, name: defaultModel };
      settingsChanges.push(`model.name = ${defaultModel}`);
    }

    const nextEnvText = patchDotEnvKeys(prevEnvText, envUpdates);
    const launchEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(envUpdates)) {
      if (v) launchEnv[k] = v;
    }

    return {
      fileOps: [
        computeFileOp(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, settingsChanges),
        computeFileOp(envPath, nextEnvText, [`${AA_QWEN_API_KEY_ENV} = [redacted]`]),
      ],
      backupData,
      fileExisted: { [settingsPath]: settingsExisted, [envPath]: envExisted },
      launchEnv,
    };
  },
  planRestore(ctx, backup) {
    const dir = qwenDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const ops: PlannedFileOp[] = [];

    if (existsSync(settingsPath)) {
      const next = readJsonObjectOrEmpty(settingsPath);
      const providers = isRecord(next.modelProviders) ? { ...next.modelProviders } : {};
      for (const [protoKey, rawList] of Object.entries(providers)) {
        if (!Array.isArray(rawList)) continue;
        const kept = rawList.filter(
          (item) => !(isRecord(item) && typeof item.envKey === "string" && item.envKey.startsWith(AA_QWEN_API_KEY_ENV)),
        );
        if (kept.length > 0) providers[protoKey] = kept;
        else delete providers[protoKey];
      }
      if (Object.keys(providers).length > 0) next.modelProviders = providers;
      else delete next.modelProviders;

      const sec = isRecord(next.security) ? { ...next.security } : {};
      const auth = isRecord(sec.auth) ? { ...sec.auth } : {};
      if (typeof backup?.driverData?.selectedType === "string") auth.selectedType = backup.driverData.selectedType;
      else delete auth.selectedType;
      if (Object.keys(auth).length > 0) sec.auth = auth;
      else delete sec.auth;
      if (Object.keys(sec).length > 0) next.security = sec;
      else delete next.security;

      const modelBlock = isRecord(next.model) ? { ...next.model } : {};
      if (typeof backup?.driverData?.modelName === "string") modelBlock.name = backup.driverData.modelName;
      else delete modelBlock.name;
      if (Object.keys(modelBlock).length > 0) next.model = modelBlock;
      else delete next.model;

      const content =
        backup?.fileExisted?.[settingsPath] === false && Object.keys(next).length === 0
          ? null
          : `${JSON.stringify(next, null, 2)}\n`;
      ops.push(computeFileOp(settingsPath, content, ["restore Qwen Code settings.json"]));
    }

    if (existsSync(envPath)) {
      const nextEnvText = patchDotEnvKeys(readTextIfExists(envPath) ?? "", {
        [AA_QWEN_API_KEY_ENV]: undefined,
        [`${AA_QWEN_API_KEY_ENV}_OPENAI`]: undefined,
        [`${AA_QWEN_API_KEY_ENV}_ANTHROPIC`]: undefined,
        [`${AA_QWEN_API_KEY_ENV}_GEMINI`]: undefined,
      });
      const content = backup?.fileExisted?.[envPath] === false && !nextEnvText.trim() ? null : nextEnvText;
      ops.push(computeFileOp(envPath, content, ["remove AA_QWEN_API_KEY from Qwen .env"]));
    }

    return { fileOps: ops, backupData: {}, fileExisted: {} };
  },
};

// ── 10. Goose (`custom_providers/aa-active.json` + `config.yaml` + `secrets.yaml`) ───────────────────────────────

function patchSimpleYamlKey(existingText: string, key: string, value: string | undefined): string {
  const lines = existingText ? existingText.split(/\r?\n/u) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}:(?:\\s.*)?$`, "u");
  const kept = lines.filter((line) => !re.test(line));
  if (value !== undefined) {
    kept.push(`${key}: ${JSON.stringify(value)}`);
  }
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

const gooseDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "goose",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["openai-completions", "anthropic-messages"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    const dir = gooseDirOf(ctx);
    return [
      path.join(dir, "config.yaml"),
      path.join(dir, "custom_providers", `${AA_MANAGED_KEY}.json`),
      path.join(dir, "secrets.yaml"),
    ];
  },
  inspect(ctx) {
    const dir = gooseDirOf(ctx);
    const configPath = path.join(dir, "config.yaml");
    const customPath = path.join(dir, "custom_providers", `${AA_MANAGED_KEY}.json`);
    const secretsPath = path.join(dir, "secrets.yaml");

    const yamlText = readTextIfExists(configPath) ?? "";
    const providerMatch = /^GOOSE_PROVIDER:\s*(.+)$/mu.exec(yamlText);
    const modelMatch = /^GOOSE_MODEL:\s*(.+)$/mu.exec(yamlText);
    const activeProvider = providerMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || "";
    const defaultModel = modelMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || null;

    const customDoc = readJsonObjectOrNull(customPath);
    const rawUrl =
      activeProvider === AA_MANAGED_KEY && typeof customDoc?.base_url === "string"
        ? customDoc.base_url.trim()
        : "";
    const activeFormat: ProviderApiFormat | null =
      activeProvider === AA_MANAGED_KEY
        ? customDoc?.engine === "anthropic"
          ? "anthropic-messages"
          : "openai-completions"
        : null;

    const secretsText = readTextIfExists(secretsPath) ?? "";
    const secretMatch = new RegExp(`^${AA_GOOSE_API_KEY_ENV}:\\s*(.+)$`, "mu").exec(secretsText);
    const rawKey = secretMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || "";

    const models: AgentModelSpec[] = [];
    if (Array.isArray(customDoc?.models)) {
      for (const m of customDoc.models) {
        if (isRecord(m) && typeof m.name === "string" && m.name.trim()) {
          models.push({ id: m.name.trim() });
        }
      }
    }

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Goose custom provider points to local proxy ${rawUrl}.`;
    } else if (activeProvider === AA_MANAGED_KEY && managed) {
      mode = "aa_profile";
    } else if (activeProvider) {
      mode = "custom_external";
    }

    return baseInspection(this.capabilities, ctx, [configPath, customPath, secretsPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: activeFormat,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0 || Boolean(managed?.keyFingerprint),
      key_fingerprint: keyFingerprint(rawKey) ?? (mode === "aa_profile" ? (managed?.keyFingerprint ?? null) : null),
      default_model: defaultModel,
      models,
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const dir = gooseDirOf(ctx);
    const configPath = path.join(dir, "config.yaml");
    const customPath = path.join(dir, "custom_providers", `${AA_MANAGED_KEY}.json`);
    const secretsPath = path.join(dir, "secrets.yaml");

    const existingYaml = readTextIfExists(configPath) ?? "";
    const existingSecrets = readTextIfExists(secretsPath) ?? "";

    const payload: ActiveProviderPayload = {
      name: plan.profileName,
      baseUrl: normalizeBaseUrl(plan.primaryBaseUrl),
      apiKey: plan.primaryApiKey,
      apiFormat: plan.primaryFormat,
      ...(plan.defaultModel ? { model: plan.defaultModel } : {}),
      models: plan.models.map((m) => m.id),
      modelSpecs: plan.models,
    };

    const patched = patchGooseConfigYaml(existingYaml, payload, undefined);
    const customJson = `${JSON.stringify(buildGooseCustomProviderJson(payload), null, 2)}\n`;
    const nextSecrets = patchSimpleYamlKey(existingSecrets, AA_GOOSE_API_KEY_ENV, plan.primaryApiKey);

    return {
      fileOps: [
        computeFileOp(customPath, customJson, [`write custom_providers/${AA_MANAGED_KEY}.json (${payload.baseUrl})`]),
        computeFileOp(configPath, patched.yaml, [
          `GOOSE_PROVIDER = ${AA_MANAGED_KEY}`,
          ...(payload.models[0] ? [`GOOSE_MODEL = ${payload.models[0]}`] : []),
        ]),
        computeFileOp(secretsPath, nextSecrets, [`${AA_GOOSE_API_KEY_ENV} = [redacted]`]),
      ],
      backupData: { stash: patched.nextStash ?? {} },
      fileExisted: {
        [configPath]: existsSync(configPath),
        [customPath]: existsSync(customPath),
        [secretsPath]: existsSync(secretsPath),
      },
      launchEnv: {
        [AA_GOOSE_API_KEY_ENV]: plan.primaryApiKey,
        GOOSE_PROVIDER: AA_MANAGED_KEY,
        ...(payload.models[0] ? { GOOSE_MODEL: payload.models[0] } : {}),
      },
    };
  },
  planRestore(ctx, backup) {
    const dir = gooseDirOf(ctx);
    const configPath = path.join(dir, "config.yaml");
    const customPath = path.join(dir, "custom_providers", `${AA_MANAGED_KEY}.json`);
    const secretsPath = path.join(dir, "secrets.yaml");
    const ops: PlannedFileOp[] = [];

    if (existsSync(customPath)) {
      ops.push(computeFileOp(customPath, null, [`remove custom_providers/${AA_MANAGED_KEY}.json`]));
    }
    if (existsSync(configPath)) {
      const prevStash = isRecord(backup?.driverData?.stash)
        ? (backup!.driverData.stash as GooseStash)
        : undefined;
      const patched = patchGooseConfigYaml(readTextIfExists(configPath) ?? "", undefined, prevStash);
      const content =
        backup?.fileExisted?.[configPath] === false && !patched.yaml.trim() ? null : patched.yaml;
      ops.push(computeFileOp(configPath, content, ["restore Goose config.yaml"]));
    }
    if (existsSync(secretsPath)) {
      const nextSecrets = patchSimpleYamlKey(readTextIfExists(secretsPath) ?? "", AA_GOOSE_API_KEY_ENV, undefined);
      const content =
        backup?.fileExisted?.[secretsPath] === false && !nextSecrets.trim() ? null : nextSecrets;
      ops.push(computeFileOp(secretsPath, content, ["remove AA_GOOSE_API_KEY from Goose secrets.yaml"]));
    }

    return { fileOps: ops, backupData: {}, fileExisted: {} };
  },
};

// ── 11. MiniMax Code (`~/.minimax/config.yaml`) ──────────────────────────────────────────────────────────────────

const minimaxDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "minimax",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ALL_FOUR_FORMATS,
    defaultFormat: "anthropic-messages",
    supportsMultiModel: true,
    requiresModel: true,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    return [minimaxConfigPathOf(ctx)];
  },
  inspect(ctx) {
    const configPath = minimaxConfigPathOf(ctx);
    const yamlText = readTextIfExists(configPath) ?? "";
    const dmMatch = /^defaultModel:\s*(.+)$/mu.exec(yamlText);
    const defaultModelRaw = dmMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || "";
    const isAaManaged = defaultModelRaw.startsWith(`custom_provider:${AA_MANAGED_KEY}/`);
    const bareModel = defaultModelRaw ? stripModelProviderPrefix(defaultModelRaw) : null;

    // Extract active custom_provider baseURL/apiKey/api if present.
    const urlMatch = /^\s+baseURL:\s*(.+)$/mu.exec(yamlText);
    const keyMatch = /^\s+apiKey:\s*(.+)$/mu.exec(yamlText);
    const apiMatch = /^\s+api:\s*(.+)$/mu.exec(yamlText);
    const rawUrl = urlMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || "";
    const rawKey = keyMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || "";
    const rawApi = apiMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || "";
    const activeFormat = (
      ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"].includes(rawApi)
        ? rawApi
        : null
    ) as ProviderApiFormat | null;

    const isProxy = isLocalhostProxyUrl(rawUrl) || defaultModelRaw.startsWith("custom_provider:magpie/");
    const managed = ctx.managedState;
    const authDir = path.join(path.dirname(configPath), "auth");
    const hasOfficialAuth = existsSync(authDir) && readdirSync(authDir).length > 0;

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `MiniMax Code points to local proxy ${rawUrl || defaultModelRaw}.`;
    } else if (isAaManaged && managed) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (hasOfficialAuth || defaultModelRaw) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [configPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: activeFormat,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: bareModel,
      models:
        mode === "aa_profile" && managed?.models.length
          ? managed.models
          : bareModel
            ? [{ id: bareModel }]
            : [],
      proxy_url: isProxy ? rawUrl || "http://127.0.0.1:3425" : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const configPath = minimaxConfigPathOf(ctx);
    const existed = existsSync(configPath);
    const existingText = readTextIfExists(configPath) ?? "";
    const payload: ActiveProviderPayload = {
      name: plan.profileName,
      baseUrl: normalizeBaseUrl(plan.primaryBaseUrl),
      apiKey: plan.primaryApiKey,
      apiFormat: plan.primaryFormat,
      ...(plan.defaultModel ? { model: plan.defaultModel } : {}),
      models: plan.models.map((m) => m.id),
      modelSpecs: plan.models,
    };
    const patched = patchMinimaxConfigYaml(existingText, payload, undefined);
    return {
      fileOps: [
        computeFileOp(configPath, patched.yaml, [
          `custom_provider.${AA_MANAGED_KEY}.baseURL = ${payload.baseUrl}`,
          ...(payload.models[0] ? [`defaultModel = custom_provider:${AA_MANAGED_KEY}/${payload.models[0]}`] : []),
        ]),
      ],
      backupData: { stash: patched.nextStash ?? {} },
      fileExisted: { [configPath]: existed },
      managedProviderKeys: [AA_MANAGED_KEY],
    };
  },
  planRestore(ctx, backup) {
    const configPath = minimaxConfigPathOf(ctx);
    if (!existsSync(configPath)) return { fileOps: [], backupData: {}, fileExisted: {} };
    const prevStash = isRecord(backup?.driverData?.stash)
      ? (backup!.driverData.stash as MinimaxStash)
      : undefined;
    const patched = patchMinimaxConfigYaml(readTextIfExists(configPath) ?? "", undefined, prevStash);
    const content = backup?.fileExisted?.[configPath] === false && !patched.yaml.trim() ? null : patched.yaml;
    return {
      fileOps: [computeFileOp(configPath, content, ["restore MiniMax Code config.yaml"])],
      backupData: {},
      fileExisted: {},
    };
  },
};

// ── 12. GitHub Copilot (`~/.copilot/config.json` + Connector launch env) ─────────────────────────────────────────

const copilotDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "copilot",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["openai-completions", "anthropic-messages"],
    defaultFormat: "openai-completions",
    supportsMultiModel: false,
    requiresModel: true,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    return [path.join(copilotDirOf(ctx), "config.json")];
  },
  inspect(ctx) {
    const configPath = path.join(copilotDirOf(ctx), "config.json");
    const managed = ctx.managedState;
    const envUrl = ctx.env.COPILOT_PROVIDER_BASE_URL?.trim() || "";
    const envKey = ctx.env.COPILOT_PROVIDER_API_KEY?.trim() || "";
    const hasGhAuth =
      existsSync(path.join(xdgConfigHome(ctx.homeDir, ctx.env), "github-copilot", "hosts.json")) ||
      existsSync(path.join(xdgConfigHome(ctx.homeDir, ctx.env), "github-copilot", "apps.json")) ||
      existsSync(configPath);

    const rawUrl = managed?.baseUrl || envUrl;
    const isProxy = isLocalhostProxyUrl(rawUrl);

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Copilot BYOK points to local proxy ${rawUrl}.`;
    } else if (managed) {
      mode = "aa_profile";
    } else if (envUrl || envKey) {
      mode = "custom_external";
    } else if (hasGhAuth) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [configPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: mode === "aa_profile" ? (managed?.format ?? null) : null,
      base_url: rawUrl || null,
      has_key: Boolean(managed?.keyFingerprint || envKey),
      key_fingerprint: managed?.keyFingerprint ?? keyFingerprint(envKey),
      default_model: managed?.defaultModel ?? (ctx.env.COPILOT_MODEL?.trim() || null),
      models: managed?.models ?? [],
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const configPath = path.join(copilotDirOf(ctx), "config.json");
    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;
    return {
      fileOps: [],
      backupData: {},
      fileExisted: { [configPath]: existsSync(configPath) },
      launchEnv: {
        COPILOT_PROVIDER_TYPE: plan.primaryFormat === "anthropic-messages" ? "anthropic" : "openai",
        COPILOT_PROVIDER_BASE_URL: baseUrl,
        COPILOT_PROVIDER_API_KEY: plan.primaryApiKey,
        ...(defaultModel ? { COPILOT_MODEL: defaultModel } : {}),
      },
    };
  },
  planRestore() {
    return { fileOps: [], backupData: {}, fileExisted: {} };
  },
};

// ── 13–19. Read-only inspectable drivers (honestly report `supportsModelConfig: false`, full diagnostics) ────────

const dshDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "dsh",
    supportsModelConfig: false,
    canInspect: true,
    supportedFormats: [],
    defaultFormat: null,
    supportsMultiModel: false,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    const dir = dshDirOf(ctx);
    return [
      path.join(dir, "profiles", "desktop", "cordis.patch.yml"),
      path.join(dir, ".credentials.yaml"),
    ];
  },
  inspect(ctx) {
    const dir = dshDirOf(ctx);
    const patchPath = path.join(dir, "profiles", "desktop", "cordis.patch.yml");
    const credsPath = path.join(dir, ".credentials.yaml");
    const patchText = readTextIfExists(patchPath) ?? "";
    const credsText = readTextIfExists(credsPath) ?? "";

    const modelMatch = /id:\s*agent-default-model[\s\S]*?model:\s*([^\r\n#]+)/u.exec(patchText);
    const defaultModel = modelMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || null;
    const urlMatches = [...patchText.matchAll(/baseURL:\s*([^\r\n#]+)/gu)].map((m) =>
      m[1]!.trim().replace(/^["']|["']$/gu, ""),
    );
    const proxyUrl = urlMatches.find((u) => isLocalhostProxyUrl(u)) ?? null;
    const firstUrl = proxyUrl ?? urlMatches[0] ?? null;

    const hasOfficial =
      credsText.includes("deepseek-account-platform/") || credsText.includes("tokens-anywhere/account");

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (proxyUrl) {
      mode = "external_proxy";
      warning = `DSH profile points to local proxy ${proxyUrl}. Manage providers inside DSH Desktop.`;
    } else if (firstUrl) {
      mode = "custom_external";
    } else if (hasOfficial) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [patchPath, credsPath], {
      mode,
      base_url: firstUrl,
      has_key: hasOfficial || Boolean(firstUrl),
      default_model: defaultModel,
      models: defaultModel ? [{ id: defaultModel }] : [],
      proxy_url: proxyUrl,
      warning,
    });
  },
};

function makeReadOnlyAccountDriver(
  agentId: string,
  resolvePaths: (ctx: DriverContext) => { configPath: string; authIndicatorPaths?: string[]; envKeyNames: string[]; envUrlNames?: string[] },
): NativeAgentDriver {
  return {
    capabilities: {
      agentId,
      supportsModelConfig: false,
      canInspect: true,
      supportedFormats: [],
      defaultFormat: null,
      supportsMultiModel: false,
      requiresModel: false,
      supportsMultiProtocol: false,
    },
    configPaths(ctx) {
      return [resolvePaths(ctx).configPath];
    },
    inspect(ctx) {
      const { configPath, authIndicatorPaths = [], envKeyNames, envUrlNames = [] } = resolvePaths(ctx);
      const doc = readJsonObjectOrNull(configPath);
      const envUrl = envUrlNames.map((k) => ctx.env[k]?.trim()).find(Boolean) || "";
      const envKey = envKeyNames.map((k) => ctx.env[k]?.trim()).find(Boolean) || "";
      const jsonUrl =
        (typeof doc?.baseUrl === "string" && doc.baseUrl.trim()) ||
        (typeof doc?.baseURL === "string" && doc.baseURL.trim()) ||
        (typeof doc?.apiBaseUrl === "string" && doc.apiBaseUrl.trim()) ||
        "";
      const rawUrl = jsonUrl || envUrl;
      const isProxy = isLocalhostProxyUrl(rawUrl);
      const hasAuthFile = authIndicatorPaths.some((p) => existsSync(p));

      let mode: AgentConfigMode = "unconfigured";
      let warning: string | null = null;
      if (isProxy) {
        mode = "external_proxy";
        warning = `${agentId} points to local proxy ${rawUrl}.`;
      } else if (rawUrl || envKey) {
        mode = "custom_external";
      } else if (hasAuthFile) {
        mode = "official_auth";
      }

      return baseInspection(this.capabilities, ctx, [configPath], {
        mode,
        base_url: rawUrl || null,
        has_key: Boolean(envKey || hasAuthFile),
        key_fingerprint: keyFingerprint(envKey),
        proxy_url: isProxy ? rawUrl : null,
        warning,
      });
    },
  };
}

const cursorDriver = makeReadOnlyAccountDriver("cursor", (ctx) => {
  const dir = ctx.options.cursorDir ?? path.join(ctx.homeDir, ".cursor");
  return {
    configPath: path.join(dir, "cli-config.json"),
    authIndicatorPaths: [path.join(dir, "agent-cli-state.json")],
    envKeyNames: ["CURSOR_API_KEY"],
    envUrlNames: ["CURSOR_BASE_URL"],
  };
});

const workbuddyDriver = makeReadOnlyAccountDriver("workbuddy", (ctx) => {
  const dir = ctx.options.workbuddyDir ?? path.join(ctx.homeDir, ".workbuddy");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "auth")],
    envKeyNames: ["WORKBUDDY_API_KEY"],
  };
});

const codebuddyDriver = makeReadOnlyAccountDriver("codebuddy", (ctx) => {
  const dir = ctx.options.codebuddyDir ?? path.join(ctx.homeDir, ".codebuddy");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "user-state.json")],
    envKeyNames: ["CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"],
    envUrlNames: ["CODEBUDDY_BASE_URL"],
  };
});

const qoderDriver = makeReadOnlyAccountDriver("qoder", (ctx) => {
  const dir = ctx.options.qoderDir ?? path.join(ctx.homeDir, ".qoder");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "auth.json"), path.join(dir, "config.json")],
    envKeyNames: ["QODER_API_KEY"],
    envUrlNames: ["QODER_BASE_URL"],
  };
});

const ampDriver = makeReadOnlyAccountDriver("amp", (ctx) => {
  const dir = ctx.options.ampDir ?? path.join(xdgConfigHome(ctx.homeDir, ctx.env), "amp");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "secrets.json")],
    envKeyNames: ["AMP_API_KEY"],
  };
});

const auggieDriver = makeReadOnlyAccountDriver("auggie", (ctx) => {
  const dir = ctx.options.auggieDir ?? path.join(ctx.homeDir, ".augment");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "session.json")],
    envKeyNames: ["AUGMENT_API_TOKEN"],
  };
});

// ── Registry ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const AGENT_CONFIG_DRIVERS: readonly NativeAgentDriver[] = [
  claudeDriver,
  codexDriver,
  geminiDriver,
  antigravityDriver,
  piDriver,
  ompDriver,
  opencodeDriver,
  kiloDriver,
  kimiDriver,
  qwenDriver,
  gooseDriver,
  minimaxDriver,
  copilotDriver,
  dshDriver,
  cursorDriver,
  workbuddyDriver,
  codebuddyDriver,
  qoderDriver,
  ampDriver,
  auggieDriver,
];

const DRIVER_BY_ID = new Map<string, NativeAgentDriver>(
  AGENT_CONFIG_DRIVERS.map((d) => [d.capabilities.agentId, d]),
);

const AGENT_ID_ALIASES: Readonly<Record<string, string>> = {
  agy: "antigravity",
  "claude-code": "claude",
  "gemini-cli": "gemini",
  "kimi-code": "kimi",
  "minimax-code": "minimax",
  "qwen-code": "qwen",
  "kilo-code": "kilo",
  "oh-my-pi": "omp",
  oh_my_pi: "omp",
  ohmypi: "omp",
};

export function normalizeConfigAgentId(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return AGENT_ID_ALIASES[lower] ?? lower;
}

export function getAgentConfigDriver(agentId: string): NativeAgentDriver | undefined {
  return DRIVER_BY_ID.get(normalizeConfigAgentId(agentId));
}

export function listConfigurableAgentIds(): string[] {
  return AGENT_CONFIG_DRIVERS.filter((d) => d.capabilities.supportsModelConfig).map(
    (d) => d.capabilities.agentId,
  );
}

export function listAllInspectableAgentIds(): string[] {
  return AGENT_CONFIG_DRIVERS.map((d) => d.capabilities.agentId);
}

export function defaultHomeDir(options: AgentConfigEnvOptions): string {
  return options.homeDir ?? os.homedir();
}
