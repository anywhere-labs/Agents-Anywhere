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
import { type AgentConfigMode, type AgentModelSpec, type ProviderApiFormat } from "../types.js";
import { cleanModelDisplayName } from "../vendor-models.js";
import { geminiDirOf } from "./gemini.js";
import { baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function agyConfigPathOf(ctx: DriverContext): string {
  return ctx.options.agyConfigPath ?? path.join(geminiDirOf(ctx), "config", "config.json");
}

export const antigravityDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "antigravity",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["google-generative-ai", "openai-completions"],
    defaultFormat: "google-generative-ai",
    supportsMultiModel: true,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    return [agyConfigPathOf(ctx)];
  },
  inspect(ctx) {
    const filePath = agyConfigPathOf(ctx);
    const live = readJsonObjectOrNull(filePath);
    const gw = isRecord(live?.gateway) ? live.gateway : undefined;
    const enabled = gw?.enabled !== false;
    const rawUrl = enabled && typeof gw?.url === "string" ? gw.url.trim() : "";
    const rawKey = enabled && typeof gw?.apiKey === "string" ? gw.apiKey.trim() : "";
    const rawProto = typeof gw?.protocol === "string" ? gw.protocol.trim() : "";
    const activeFormat: ProviderApiFormat | null = rawUrl
      ? rawProto === "openai"
        ? "openai-completions"
        : "google-generative-ai"
      : null;

    const models: AgentModelSpec[] = [];
    if (Array.isArray(live?.models)) {
      for (const item of live.models) {
        if (typeof item === "string" && item.trim()) models.push({ id: item.trim() });
        else if (isRecord(item) && typeof item.id === "string" && item.id.trim()) {
          const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined;
          models.push({ id: item.id.trim(), ...(name ? { name } : {}) });
        }
      }
    }

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    const hasGoogleAuth = existsSync(path.join(geminiDirOf(ctx), "google_accounts.json"));

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl)
    ) {
      mode = "aa_profile";
    } else if (isProxy) {
      mode = "external_proxy";
      warning = `Antigravity gateway points to local proxy ${rawUrl}.`;
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (hasGoogleAuth) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [filePath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: activeFormat,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: models[0]?.id ?? null,
      models,
      proxy_url: mode === "external_proxy" ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const filePath = agyConfigPathOf(ctx);
    const existed = existsSync(filePath);
    const live = readJsonObjectOrEmpty(filePath);
    const backupData: Record<string, unknown> = {
      ...(live.gateway !== undefined ? { gateway: live.gateway } : {}),
      ...(live.models !== undefined ? { models: live.models } : {}),
    };

    const nextLive: Record<string, unknown> = { ...live };
    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    const protocol = plan.primaryFormat === "openai-completions" ? "openai" : "gemini";
    nextLive.gateway = {
      enabled: true,
      url: baseUrl,
      apiKey: plan.primaryApiKey,
      protocol,
    };
    const changes = [`gateway.url = ${baseUrl}`, `gateway.protocol = ${protocol}`];
    if (plan.models.length > 0) {
      nextLive.models = plan.models.map((m) => ({
        id: m.id,
        name: cleanModelDisplayName(m.name?.trim() || m.id),
      }));
      changes.push(`models = [${plan.models.map((m) => m.id).join(", ")}]`);
    } else {
      delete nextLive.models;
    }

    return {
      fileOps: [computeFileOp(filePath, `${JSON.stringify(nextLive, null, 2)}\n`, changes)],
      backupData,
      fileExisted: { [filePath]: existed },
    };
  },
  planRestore(ctx, backup) {
    const filePath = agyConfigPathOf(ctx);
    if (!existsSync(filePath)) return { fileOps: [], backupData: {}, fileExisted: {} };
    const next = readJsonObjectOrEmpty(filePath);
    delete next.gateway;
    delete next.models;
    if (backup?.driverData?.gateway !== undefined) next.gateway = backup.driverData.gateway;
    if (backup?.driverData?.models !== undefined) next.models = backup.driverData.models;

    const content =
      backup?.fileExisted?.[filePath] === false && Object.keys(next).length === 0
        ? null
        : `${JSON.stringify(next, null, 2)}\n`;
    return {
      fileOps: [computeFileOp(filePath, content, ["restore Antigravity gateway config"])],
      backupData: {},
      fileExisted: {},
    };
  },
};
