import { existsSync } from "node:fs";
import path from "node:path";
import { xdgConfigHome } from "../../agents/provider-formats.js";
import { isLocalhostProxyUrl, keyFingerprint, normalizeBaseUrl } from "../fs-utils.js";
import { type AgentConfigMode } from "../types.js";
import { baseInspection, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function copilotDirOf(ctx: DriverContext): string {
  return ctx.options.copilotDir ?? path.join(ctx.homeDir, ".copilot");
}

export const copilotDriver: NativeAgentDriver = {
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
    if (managed) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Copilot BYOK points to local proxy ${rawUrl}.`;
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
      proxy_url: mode === "external_proxy" ? rawUrl : null,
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
