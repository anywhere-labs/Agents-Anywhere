import { existsSync } from "node:fs";
import path from "node:path";
import { isLocalhostProxyUrl, isOfficialAnthropicUrl, isRecord, keyFingerprint, normalizeBaseUrl, readJsonObjectOrEmpty, readJsonObjectOrNull } from "../fs-utils.js";
import { type AgentConfigMode, type AgentModelSpec } from "../types.js";
import { baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function claudeSettingsPath(ctx: DriverContext): string {
  const dir = ctx.options.claudeDir ?? ctx.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(ctx.homeDir, ".claude");
  const primary = path.join(dir, "settings.json");
  if (existsSync(primary)) return primary;
  const legacy = path.join(dir, "claude.json");
  return existsSync(legacy) ? legacy : primary;
}

export function claudeDirOf(ctx: DriverContext): string {
  return ctx.options.claudeDir ?? ctx.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(ctx.homeDir, ".claude");
}

export const CLAUDE_MANAGED_ENV_KEYS = [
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

export const CLAUDE_HOT_UNSET_KEYS = new Set<string>([
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
]);

export function hasClaudeOfficialLogin(ctx: DriverContext): boolean {
  const dir = claudeDirOf(ctx);
  if (existsSync(path.join(dir, ".credentials.json"))) return true;
  const legacy = readJsonObjectOrNull(path.join(ctx.homeDir, ".claude.json"));
  if (legacy && (isRecord(legacy.oauthAccount) || typeof legacy.primaryApiKey === "string")) return true;
  return false;
}

export const claudeDriver: NativeAgentDriver = {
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
    if (
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl) &&
      (!managed.keyFingerprint || !fp || managed.keyFingerprint === fp)
    ) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Points to local proxy ${rawUrl}. Apply a direct Profile or restore original settings.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
