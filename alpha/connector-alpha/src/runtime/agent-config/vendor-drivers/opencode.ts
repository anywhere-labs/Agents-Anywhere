import { existsSync } from "node:fs";
import path from "node:path";
import { aiSdkNpmForFormat, formatFromAiSdkNpm, xdgConfigHome } from "../../agents/provider-formats.js";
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
  providerKeyForGroup,
} from "./shared.js";

export function opencodeConfigPathOf(ctx: DriverContext): string {
  return ctx.options.opencodeConfigPath ?? path.join(xdgConfigHome(ctx.homeDir, ctx.env), "opencode", "opencode.json");
}

export function kiloConfigPathOf(ctx: DriverContext): string {
  if (ctx.options.kiloConfigPath) return ctx.options.kiloConfigPath;
  const dir = path.join(xdgConfigHome(ctx.homeDir, ctx.env), "kilo");
  const primary = path.join(dir, "kilo.json");
  if (existsSync(primary)) return primary;
  const legacy = path.join(dir, "opencode.json");
  return existsSync(legacy) ? legacy : primary;
}

export function makeOpenCodeFamilyDriver(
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
      if (ALL_AA_MANAGED_KEYS.has(providerKey) && managed) {
        mode = "aa_profile";
      } else if (isProxy) {
        mode = "external_proxy";
        warning = `${agentId} provider "${providerKey}" points to local proxy ${rawUrl}.`;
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
        proxy_url: mode === "external_proxy" ? rawUrl : null,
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
        managedProviderKeys: [
          defaultProviderKey,
          ...managedKeys.filter((k) => k !== defaultProviderKey),
        ],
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

export const opencodeDriver = makeOpenCodeFamilyDriver(
  "opencode",
  "https://opencode.ai/config.json",
  opencodeConfigPathOf,
);

export const kiloDriver = makeOpenCodeFamilyDriver(
  "kilo",
  "https://app.kilo.ai/config.json",
  kiloConfigPathOf,
);
