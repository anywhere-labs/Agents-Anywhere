import { existsSync } from "node:fs";
import path from "node:path";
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
import { type AgentConfigMode } from "../types.js";
import { baseInspection, computeFileOp, type DriverContext, type NativeAgentDriver, type PlannedFileOp } from "./shared.js";

export function geminiDirOf(ctx: DriverContext): string {
  return ctx.options.geminiDir ?? path.join(ctx.homeDir, ".gemini");
}

export const geminiDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "gemini",
    supportsModelConfig: true,
    canInspect: true,
    supportedFormats: ["google-generative-ai"],
    defaultFormat: "google-generative-ai",
    supportsMultiModel: false,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    const dir = geminiDirOf(ctx);
    return [path.join(dir, "settings.json"), path.join(dir, ".env")];
  },
  inspect(ctx) {
    const dir = geminiDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const settings = readJsonObjectOrNull(settingsPath);
    const envVars = parseDotEnv(readTextIfExists(envPath) ?? "");

    const rawUrl = envVars.GOOGLE_GEMINI_BASE_URL?.trim() || "";
    const rawKey = envVars.GEMINI_API_KEY?.trim() || "";
    const modelBlock = isRecord(settings?.model) ? settings.model : undefined;
    const defaultModel =
      (typeof modelBlock?.name === "string" && modelBlock.name.trim()) ||
      envVars.GEMINI_MODEL?.trim() ||
      null;

    const isProxy = isLocalhostProxyUrl(rawUrl);
    const managed = ctx.managedState;
    const hasOAuth =
      existsSync(path.join(dir, "oauth_creds.json")) || existsSync(path.join(dir, "google_accounts.json"));

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (isProxy) {
      mode = "external_proxy";
      warning = `Gemini CLI points to local proxy ${rawUrl}.`;
    } else if (
      managed &&
      rawUrl &&
      normalizeBaseUrl(rawUrl) === normalizeBaseUrl(managed.baseUrl)
    ) {
      mode = "aa_profile";
    } else if (rawUrl || rawKey) {
      mode = "custom_external";
    } else if (hasOAuth) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [settingsPath, envPath], {
      mode,
      active_profile_id: mode === "aa_profile" ? (managed?.profileId ?? null) : null,
      active_profile_name: mode === "aa_profile" ? (managed?.profileName ?? null) : null,
      active_format: rawUrl || rawKey ? "google-generative-ai" : null,
      base_url: rawUrl || null,
      has_key: rawKey.length > 0,
      key_fingerprint: keyFingerprint(rawKey),
      default_model: defaultModel,
      models:
        mode === "aa_profile" && managed?.models.length
          ? managed.models
          : defaultModel
            ? [{ id: defaultModel }]
            : [],
      proxy_url: isProxy ? rawUrl : null,
      warning,
    });
  },
  planApply(ctx, plan) {
    const dir = geminiDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const settingsExisted = existsSync(settingsPath);
    const envExisted = existsSync(envPath);

    const prevSettings = readJsonObjectOrEmpty(settingsPath);
    const prevEnvText = readTextIfExists(envPath) ?? "";
    const prevEnv = parseDotEnv(prevEnvText);
    const prevSec = isRecord(prevSettings.security) ? prevSettings.security : {};
    const prevAuth = isRecord(prevSec.auth) ? prevSec.auth : {};
    const prevModel = isRecord(prevSettings.model) ? prevSettings.model : {};

    const backupData: Record<string, unknown> = {
      selectedType: typeof prevAuth.selectedType === "string" ? prevAuth.selectedType : undefined,
      modelName: typeof prevModel.name === "string" ? prevModel.name : undefined,
      env: {
        GOOGLE_GEMINI_BASE_URL: prevEnv.GOOGLE_GEMINI_BASE_URL,
        GEMINI_API_KEY: prevEnv.GEMINI_API_KEY,
        GEMINI_MODEL: prevEnv.GEMINI_MODEL,
      },
    };

    const baseUrl = normalizeBaseUrl(plan.primaryBaseUrl);
    const defaultModel = plan.defaultModel ?? plan.models[0]?.id;

    const nextSettings: Record<string, unknown> = { ...prevSettings };
    nextSettings.security = {
      ...prevSec,
      auth: { ...prevAuth, selectedType: "gemini-api-key" },
    };
    if (defaultModel) {
      nextSettings.model = { ...prevModel, name: defaultModel };
    }

    const nextEnvText = patchDotEnvKeys(prevEnvText, {
      GOOGLE_GEMINI_BASE_URL: baseUrl,
      GEMINI_API_KEY: plan.primaryApiKey,
      GEMINI_MODEL: defaultModel,
    });

    const settingsChanges = ["security.auth.selectedType = gemini-api-key"];
    if (defaultModel) settingsChanges.push(`model.name = ${defaultModel}`);
    const envChanges = [
      `GOOGLE_GEMINI_BASE_URL = ${baseUrl}`,
      "GEMINI_API_KEY = [redacted]",
      ...(defaultModel ? [`GEMINI_MODEL = ${defaultModel}`] : []),
    ];

    return {
      fileOps: [
        computeFileOp(settingsPath, `${JSON.stringify(nextSettings, null, 2)}\n`, settingsChanges),
        computeFileOp(envPath, nextEnvText, envChanges),
      ],
      backupData,
      fileExisted: { [settingsPath]: settingsExisted, [envPath]: envExisted },
    };
  },
  planRestore(ctx, backup) {
    const dir = geminiDirOf(ctx);
    const settingsPath = path.join(dir, "settings.json");
    const envPath = path.join(dir, ".env");
    const ops: PlannedFileOp[] = [];

    if (existsSync(settingsPath)) {
      const next = readJsonObjectOrEmpty(settingsPath);
      const sec = isRecord(next.security) ? { ...next.security } : {};
      const auth = isRecord(sec.auth) ? { ...sec.auth } : {};
      if (typeof backup?.driverData?.selectedType === "string") {
        auth.selectedType = backup.driverData.selectedType;
      } else {
        delete auth.selectedType;
      }
      if (Object.keys(auth).length > 0) sec.auth = auth;
      else delete sec.auth;
      if (Object.keys(sec).length > 0) next.security = sec;
      else delete next.security;

      const modelBlock = isRecord(next.model) ? { ...next.model } : {};
      if (typeof backup?.driverData?.modelName === "string") {
        modelBlock.name = backup.driverData.modelName;
      } else {
        delete modelBlock.name;
      }
      if (Object.keys(modelBlock).length > 0) next.model = modelBlock;
      else delete next.model;

      const content =
        backup?.fileExisted?.[settingsPath] === false && Object.keys(next).length === 0
          ? null
          : `${JSON.stringify(next, null, 2)}\n`;
      ops.push(computeFileOp(settingsPath, content, ["restore Gemini CLI settings.json"]));
    }

    if (existsSync(envPath)) {
      const savedEnv = isRecord(backup?.driverData?.env)
        ? (backup!.driverData.env as Record<string, string | undefined>)
        : {};
      const nextEnvText = patchDotEnvKeys(readTextIfExists(envPath) ?? "", {
        GOOGLE_GEMINI_BASE_URL: savedEnv.GOOGLE_GEMINI_BASE_URL,
        GEMINI_API_KEY: savedEnv.GEMINI_API_KEY,
        GEMINI_MODEL: savedEnv.GEMINI_MODEL,
      });
      const content =
        backup?.fileExisted?.[envPath] === false && !nextEnvText.trim() ? null : nextEnvText;
      ops.push(computeFileOp(envPath, content, ["restore Gemini CLI .env"]));
    }

    return { fileOps: ops, backupData: {}, fileExisted: {} };
  },
};
