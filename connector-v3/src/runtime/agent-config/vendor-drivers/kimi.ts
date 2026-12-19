import { existsSync } from "node:fs";
import path from "node:path";
import { kimiTypeForFormat } from "../../agents/provider-formats.js";
import {
  extractTomlKeyValues,
  filterTomlLines,
  isLocalhostProxyUrl,
  keyFingerprint,
  normalizeBaseUrl,
  readTextIfExists,
  renderTomlDocument,
  splitTomlDocument,
  tomlString,
} from "../fs-utils.js";
import { type AgentConfigMode, type AgentModelSpec, ALL_AA_MANAGED_KEYS, type ProviderApiFormat } from "../types.js";
import {
  ALL_FOUR_FORMATS,
  baseInspection,
  computeFileOp,
  type DriverContext,
  type NativeAgentDriver,
  providerKeyForGroup,
} from "./shared.js";

export function kimiConfigPathOf(ctx: DriverContext): string {
  if (ctx.options.kimiConfigPath) return ctx.options.kimiConfigPath;
  const envHome = ctx.env.KIMI_CODE_HOME?.trim();
  if (envHome) return path.join(envHome, "config.toml");
  const kimiCodePath = path.join(ctx.homeDir, ".kimi-code", "config.toml");
  const kimiShortPath = path.join(ctx.homeDir, ".kimi", "config.toml");
  if (existsSync(kimiCodePath)) return kimiCodePath;
  if (existsSync(kimiShortPath)) return kimiShortPath;
  // Modern Kimi Code CLI defaults to `~/.kimi-code/config.toml` (legacy Python CLI used `~/.kimi`).
  return kimiCodePath;
}

export function formatFromKimiType(kimiType: string | undefined): ProviderApiFormat {
  if (kimiType === "anthropic") return "anthropic-messages";
  if (kimiType === "openai_responses") return "openai-responses";
  if (kimiType === "google-genai") return "google-generative-ai";
  return "openai-completions";
}

export const kimiDriver: NativeAgentDriver = {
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
    const isAaManaged = ALL_AA_MANAGED_KEYS.has(activeProviderKey) && Boolean(managed);
    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isAaManaged) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Kimi Code provider "${activeProviderKey}" points to local proxy ${rawUrl}.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
      managedProviderKeys: [
        defaultProviderKey,
        ...managedKeys.filter((k) => k !== defaultProviderKey),
      ],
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
