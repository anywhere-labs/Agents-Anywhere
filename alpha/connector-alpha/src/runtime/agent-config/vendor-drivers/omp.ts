import { existsSync } from "node:fs";
import path from "node:path";
import { isLocalhostProxyUrl, isRecord, keyFingerprint, normalizeBaseUrl, type OmpProviderEntry, parseOmpConfigYaml, parseOmpModelsYaml, patchOmpConfigYaml, patchOmpModelsYaml, readJsonObjectOrNull, readOmpSqliteAuthProviders, readTextIfExists, resolveOmpAgentDir } from "../fs-utils.js";
import { type AgentConfigMode, type AgentModelSpec, ALL_AA_MANAGED_KEYS, type ProviderApiFormat } from "../types.js";
import { cleanModelDisplayName } from "../vendor-models.js";
import { ALL_FOUR_FORMATS, baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver, type PlannedFileOp, providerKeyForGroup } from "./shared.js";

export function ompAgentDirOf(ctx: DriverContext): string {
  return resolveOmpAgentDir(ctx.homeDir, ctx.env, ctx.options.ompAgentDir);
}

export function splitOmpModelSelector(selector: string | undefined): { provider: string; model: string | null } {
  const clean = selector?.trim() ?? "";
  if (!clean) return { provider: "", model: null };
  const slash = clean.indexOf("/");
  if (slash <= 0) return { provider: "", model: clean };
  return {
    provider: clean.slice(0, slash).trim(),
    model: clean.slice(slash + 1).trim() || null,
  };
}

export function readOmpModelsMap(dir: string): Record<string, OmpProviderEntry> {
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

export const ompDriver: NativeAgentDriver = {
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
    if (ALL_AA_MANAGED_KEYS.has(defaultProvider) && managed) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Oh My Pi provider "${defaultProvider}" points to local proxy ${rawUrl}.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
