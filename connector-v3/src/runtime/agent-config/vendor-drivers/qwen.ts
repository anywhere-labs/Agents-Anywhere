import { existsSync } from "node:fs";
import path from "node:path";
import { qwenProtoForFormat } from "../../agents/provider-formats.js";
import {
  isLocalhostProxyUrl,
  isRecord,
  keyFingerprint,
  normalizeBaseUrl,
  parseDotEnv,
  patchDotEnvKeys,
  readJsonObjectOrEmpty,
  readJsonObjectOrNull,
  readTextIfExists,
} from "../fs-utils.js";
import { AA_QWEN_API_KEY_ENV, type AgentConfigMode, type AgentModelSpec, type ProviderApiFormat } from "../types.js";
import { cleanModelDisplayName } from "../vendor-models.js";
import { baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver, type PlannedFileOp } from "./shared.js";

export function qwenDirOf(ctx: DriverContext): string {
  return ctx.options.qwenDir ?? path.join(ctx.homeDir, ".qwen");
}

export const qwenDriver: NativeAgentDriver = {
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
    if (hasAaEntry && managed) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Qwen Code model provider points to local proxy ${rawUrl}.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
