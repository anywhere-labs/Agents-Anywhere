import { existsSync } from "node:fs";
import path from "node:path";
import {
  buildGooseCustomProviderJson,
  gooseConfigDir as resolveGooseConfigDir,
  patchGooseConfigYaml,
  type ActiveProviderPayload,
  type GooseStash,
} from "../../agents/provider-formats.js";
import {
  isLocalhostProxyUrl,
  isRecord,
  keyFingerprint,
  normalizeBaseUrl,
  readJsonObjectOrNull,
  readTextIfExists,
} from "../fs-utils.js";
import { AA_GOOSE_API_KEY_ENV, AA_MANAGED_KEY, type AgentConfigMode, type AgentModelSpec, type ProviderApiFormat } from "../types.js";
import { baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver, type PlannedFileOp } from "./shared.js";

export function gooseDirOf(ctx: DriverContext): string {
  return ctx.options.gooseConfigDir ?? resolveGooseConfigDir(ctx.homeDir, ctx.platform, ctx.env);
}

export function patchSimpleYamlKey(existingText: string, key: string, value: string | undefined): string {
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

export const gooseDriver: NativeAgentDriver = {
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
    if (activeProvider === AA_MANAGED_KEY && managed) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Goose custom provider points to local proxy ${rawUrl}.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
