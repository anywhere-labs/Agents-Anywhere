import { existsSync } from "node:fs";
import path from "node:path";
import { extractTomlKeyValues, filterTomlLines, isLocalhostProxyUrl, isRecord, keyFingerprint, normalizeBaseUrl, readJsonObjectOrNull, readTextIfExists, renderTomlDocument, splitTomlDocument, tomlString } from "../fs-utils.js";
import { AA_CODEX_PROVIDER_KEY, type AgentConfigMode, type ProviderApiFormat } from "../types.js";
import { baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function codexHomeOf(ctx: DriverContext): string {
  return ctx.options.codexHome ?? ctx.env.CODEX_HOME?.trim() ?? path.join(ctx.homeDir, ".codex");
}

export const CODEX_MANAGED_TOP_KEYS = new Set([
  "model_provider",
  "openai_base_url",
  "model",
  "model_reasoning_effort",
]);

export function hasCodexOAuthLogin(authPath: string): boolean {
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

export function hasCodexAuthLogin(authPath: string): boolean {
  if (hasCodexOAuthLogin(authPath)) return true;
  const auth = readJsonObjectOrNull(authPath);
  return typeof auth?.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim().length > 0;
}

export const codexDriver: NativeAgentDriver = {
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
    if (
      (providerKey === AA_CODEX_PROVIDER_KEY || providerKey === "custom") &&
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl)
    ) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Codex points to local proxy ${rawUrl}. Apply a direct Profile or restore original settings.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
