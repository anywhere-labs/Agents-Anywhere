import { existsSync } from "node:fs";
import path from "node:path";
import { xdgConfigHome } from "../../agents/provider-formats.js";
import { isLocalhostProxyUrl, keyFingerprint, readJsonObjectOrNull, readTextIfExists } from "../fs-utils.js";
import { type AgentConfigMode } from "../types.js";
import { baseInspection, type DriverContext, type NativeAgentDriver } from "./shared.js";

export function dshDirOf(ctx: DriverContext): string {
  return ctx.options.dshDir ?? path.join(ctx.homeDir, ".dsh");
}

export const dshDriver: NativeAgentDriver = {
  capabilities: {
    agentId: "dsh",
    supportsModelConfig: false,
    canInspect: true,
    supportedFormats: [],
    defaultFormat: null,
    supportsMultiModel: false,
    requiresModel: false,
    supportsMultiProtocol: false,
  },
  configPaths(ctx) {
    const dir = dshDirOf(ctx);
    return [
      path.join(dir, "profiles", "desktop", "cordis.patch.yml"),
      path.join(dir, ".credentials.yaml"),
    ];
  },
  inspect(ctx) {
    const dir = dshDirOf(ctx);
    const patchPath = path.join(dir, "profiles", "desktop", "cordis.patch.yml");
    const credsPath = path.join(dir, ".credentials.yaml");
    const patchText = readTextIfExists(patchPath) ?? "";
    const credsText = readTextIfExists(credsPath) ?? "";

    const modelMatch = /id:\s*agent-default-model[\s\S]*?model:\s*([^\r\n#]+)/u.exec(patchText);
    const defaultModel = modelMatch?.[1]?.trim().replace(/^["']|["']$/gu, "") || null;
    const urlMatches = [...patchText.matchAll(/baseURL:\s*([^\r\n#]+)/gu)].map((m) =>
      m[1]!.trim().replace(/^["']|["']$/gu, ""),
    );
    const proxyUrl = urlMatches.find((u) => isLocalhostProxyUrl(u)) ?? null;
    const firstUrl = proxyUrl ?? urlMatches[0] ?? null;

    const hasOfficial =
      credsText.includes("deepseek-account-platform/") || credsText.includes("tokens-anywhere/account");

    let mode: AgentConfigMode = "unconfigured";
    let warning: string | null = null;
    if (proxyUrl) {
      mode = "external_proxy";
      warning = `DSH profile points to local proxy ${proxyUrl}. Manage providers inside DSH Desktop.`;
    } else if (firstUrl) {
      mode = "custom_external";
    } else if (hasOfficial) {
      mode = "official_auth";
    }

    return baseInspection(this.capabilities, ctx, [patchPath, credsPath], {
      mode,
      base_url: firstUrl,
      has_key: hasOfficial || Boolean(firstUrl),
      default_model: defaultModel,
      models: defaultModel ? [{ id: defaultModel }] : [],
      proxy_url: proxyUrl,
      warning,
    });
  },
};

export function makeReadOnlyAccountDriver(
  agentId: string,
  resolvePaths: (ctx: DriverContext) => { configPath: string; authIndicatorPaths?: string[]; envKeyNames: string[]; envUrlNames?: string[] },
): NativeAgentDriver {
  return {
    capabilities: {
      agentId,
      supportsModelConfig: false,
      canInspect: true,
      supportedFormats: [],
      defaultFormat: null,
      supportsMultiModel: false,
      requiresModel: false,
      supportsMultiProtocol: false,
    },
    configPaths(ctx) {
      return [resolvePaths(ctx).configPath];
    },
    inspect(ctx) {
      const { configPath, authIndicatorPaths = [], envKeyNames, envUrlNames = [] } = resolvePaths(ctx);
      const doc = readJsonObjectOrNull(configPath);
      const envUrl = envUrlNames.map((k) => ctx.env[k]?.trim()).find(Boolean) || "";
      const envKey = envKeyNames.map((k) => ctx.env[k]?.trim()).find(Boolean) || "";
      const jsonUrl =
        (typeof doc?.baseUrl === "string" && doc.baseUrl.trim()) ||
        (typeof doc?.baseURL === "string" && doc.baseURL.trim()) ||
        (typeof doc?.apiBaseUrl === "string" && doc.apiBaseUrl.trim()) ||
        "";
      const rawUrl = jsonUrl || envUrl;
      const isProxy = isLocalhostProxyUrl(rawUrl);
      const hasAuthFile = authIndicatorPaths.some((p) => existsSync(p));

      let mode: AgentConfigMode = "unconfigured";
      let warning: string | null = null;
      if (isProxy) {
        mode = "external_proxy";
        warning = `${agentId} points to local proxy ${rawUrl}.`;
      } else if (rawUrl || envKey) {
        mode = "custom_external";
      } else if (hasAuthFile) {
        mode = "official_auth";
      }

      return baseInspection(this.capabilities, ctx, [configPath], {
        mode,
        base_url: rawUrl || null,
        has_key: Boolean(envKey || hasAuthFile),
        key_fingerprint: keyFingerprint(envKey),
        proxy_url: isProxy ? rawUrl : null,
        warning,
      });
    },
  };
}

export const cursorDriver = makeReadOnlyAccountDriver("cursor", (ctx) => {
  const dir = ctx.options.cursorDir ?? path.join(ctx.homeDir, ".cursor");
  return {
    configPath: path.join(dir, "cli-config.json"),
    authIndicatorPaths: [path.join(dir, "agent-cli-state.json")],
    envKeyNames: ["CURSOR_API_KEY"],
    envUrlNames: ["CURSOR_BASE_URL"],
  };
});

export const workbuddyDriver = makeReadOnlyAccountDriver("workbuddy", (ctx) => {
  const dir = ctx.options.workbuddyDir ?? path.join(ctx.homeDir, ".workbuddy");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "auth")],
    envKeyNames: ["WORKBUDDY_API_KEY"],
  };
});

export const codebuddyDriver = makeReadOnlyAccountDriver("codebuddy", (ctx) => {
  const dir = ctx.options.codebuddyDir ?? path.join(ctx.homeDir, ".codebuddy");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "user-state.json")],
    envKeyNames: ["CODEBUDDY_API_KEY", "CODEBUDDY_AUTH_TOKEN"],
    envUrlNames: ["CODEBUDDY_BASE_URL"],
  };
});

export const qoderDriver = makeReadOnlyAccountDriver("qoder", (ctx) => {
  const dir = ctx.options.qoderDir ?? path.join(ctx.homeDir, ".qoder");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "auth.json"), path.join(dir, "config.json")],
    envKeyNames: ["QODER_API_KEY"],
    envUrlNames: ["QODER_BASE_URL"],
  };
});

export const ampDriver = makeReadOnlyAccountDriver("amp", (ctx) => {
  const dir = ctx.options.ampDir ?? path.join(xdgConfigHome(ctx.homeDir, ctx.env), "amp");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "secrets.json")],
    envKeyNames: ["AMP_API_KEY"],
  };
});

export const auggieDriver = makeReadOnlyAccountDriver("auggie", (ctx) => {
  const dir = ctx.options.auggieDir ?? path.join(ctx.homeDir, ".augment");
  return {
    configPath: path.join(dir, "settings.json"),
    authIndicatorPaths: [path.join(dir, "session.json")],
    envKeyNames: ["AUGMENT_API_TOKEN"],
  };
});
