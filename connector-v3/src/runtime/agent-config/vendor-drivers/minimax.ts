import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { patchMinimaxConfigYaml, type ActiveProviderPayload, type MinimaxStash } from "../../agents/provider-formats.js";
import { isLocalhostProxyUrl, isRecord, keyFingerprint, normalizeBaseUrl, readTextIfExists } from "../fs-utils.js";
import { AA_MANAGED_KEY, type AgentConfigMode, type ProviderApiFormat } from "../types.js";
import { stripModelProviderPrefix } from "../vendor-models.js";
import { ALL_FOUR_FORMATS, baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function minimaxConfigPathOf(ctx: DriverContext): string {
  return ctx.options.minimaxConfigPath ?? path.join(ctx.homeDir, ".minimax", "config.yaml");
}

function extractMinimaxCustomProviderBlock(yamlText: string, providerKey: string): string {
  const lines = yamlText.split(/\r?\n/u);
  let inCustomProvider = false;
  let inTargetChild = false;
  const collected: string[] = [];
  for (const line of lines) {
    if (/^[^\s#]/u.test(line)) {
      inCustomProvider = /^custom_provider:\s*(?:#.*)?$/u.test(line.trim());
      inTargetChild = false;
      continue;
    }
    if (!inCustomProvider) continue;
    if (/^  [^\s#]/u.test(line)) {
      const m = /^  (?:"([^"]+)"|'([^']+)'|([^:\s]+)):\s*(?:#.*)?$/u.exec(line);
      const key = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
      inTargetChild = key === providerKey;
      continue;
    }
    if (inTargetChild) {
      collected.push(line);
    }
  }
  return collected.join("\n");
}

export const minimaxDriver: NativeAgentDriver = {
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
    const customProvMatch = /^custom_provider:([^/]+)\//u.exec(defaultModelRaw);
    const activeCustomKey = customProvMatch?.[1]?.trim() || "";
    const isAaManaged = activeCustomKey === AA_MANAGED_KEY;
    const bareModel = defaultModelRaw ? stripModelProviderPrefix(defaultModelRaw) : null;

    // Extract baseURL/apiKey/api strictly from the active `custom_provider.<key>` block (when `defaultModel`
    // targets a custom provider) so restoring back to an official/empty model never misclassifies stale blocks.
    const activeBlock = activeCustomKey ? extractMinimaxCustomProviderBlock(yamlText, activeCustomKey) : "";
    const urlMatch = activeBlock ? /^\s+baseURL:\s*(.+)$/mu.exec(activeBlock) : null;
    const keyMatch = activeBlock ? /^\s+apiKey:\s*(.+)$/mu.exec(activeBlock) : null;
    const apiMatch = activeBlock ? /^\s+api:\s*(.+)$/mu.exec(activeBlock) : null;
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
    if (isAaManaged && managed) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `MiniMax Code points to local proxy ${rawUrl || defaultModelRaw}.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl || "http://127.0.0.1:3425" : null,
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
