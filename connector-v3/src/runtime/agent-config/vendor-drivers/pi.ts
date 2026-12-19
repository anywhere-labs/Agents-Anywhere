import { existsSync } from "node:fs";
import path from "node:path";
import {
  isLocalhostProxyUrl,
  isRecord,
  keyFingerprint,
  normalizeBaseUrl,
  readJsonObjectOrEmpty,
  readJsonObjectOrNull,
} from "../fs-utils.js";
import { type AgentConfigMode, type AgentModelSpec, ALL_AA_MANAGED_KEYS, type ProviderApiFormat } from "../types.js";
import { cleanModelDisplayName } from "../vendor-models.js";
import {
  ALL_FOUR_FORMATS,
  baseInspection,
  computeFileOp,
  type DriverContext,
  type NativeAgentDriver,
  type PlannedFileOp,
  providerKeyForGroup,
} from "./shared.js";

export function piAgentDirOf(ctx: DriverContext): string {
  return ctx.options.piAgentDir ?? ctx.env.PI_CODING_AGENT_DIR?.trim() ?? path.join(ctx.homeDir, ".pi", "agent");
}

export const piDriver: NativeAgentDriver = {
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
    if (ALL_AA_MANAGED_KEYS.has(defaultProvider) && managed) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Pi provider "${defaultProvider}" points to local proxy ${rawUrl}.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
      managedProviderKeys: [
        defaultProviderKey,
        ...managedKeys.filter((k) => k !== defaultProviderKey),
      ],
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
