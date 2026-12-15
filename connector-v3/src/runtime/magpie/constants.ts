import os from "node:os";
import path from "node:path";

/**
 * Magpie (`yetone/magpie`, MIT) runtime constants, pinned verified hashes,
 * ModelScope CN mirror defaults, and the 15-agent AA <-> Magpie capability table.
 *
 * Notice: `kilo`, `amp`, and `auggie` are intentionally excluded because Magpie
 * does not manage their native configuration files (`amp` and `auggie` use their
 * own cloud logins; `kilo` is not in Magpie's agent table).
 */

export const MAGPIE_GITHUB_REPO = "yetone/magpie";
export const MAGPIE_PINNED_VERSION = "0.1.6465";
export const MAGPIE_PINNED_TAG = `v${MAGPIE_PINNED_VERSION}`;
export const MAGPIE_DEFAULT_PORT = 3425;
export const MAGPIE_DEFAULT_ADDR = `127.0.0.1:${MAGPIE_DEFAULT_PORT}`;

/**
 * Default China-accessible ModelScope mirror base URL populated by
 * `.github/workflows/sync-magpie-modelscope.yml`. Overridable via
 * `AA_MAGPIE_MIRROR_BASE_URL` (set to `"off"` or `"direct"` to skip mirror).
 */
export const DEFAULT_MAGPIE_MIRROR_BASE_URL =
  "https://modelscope.cn/models/t4wefan/deepseek-harness-desktop/resolve/master/magpie";

/**
 * Trusted upstream SHA-256 digests from
 * `https://github.com/yetone/magpie/releases/download/v0.1.6465/SHA256SUMS`.
 * Pinning these ensures mirror downloads are verified against upstream hashes
 * even when GitHub itself is unreachable.
 */
export const MAGPIE_PINNED_SHA256: Readonly<Record<string, string>> = {
  "magpie-cli-darwin-amd64": "854c823efaff093fd7e094432084ad0ace5f2cacff561d723d530a6ab4700426",
  "magpie-cli-darwin-arm64": "8c55255a52cf97630906fbb812ddd8b49d12b418245f0a7d7d391bb1a3b647f7",
  "magpie-cli-linux-amd64": "2c9dbd94fabc50ea5836a7cac886be38244b69d3e4583edcf1c79265b51f2160",
  "magpie-cli-linux-arm64": "dd9fa87738535e6b4c3b63700d7987cccc917e546f9cae9f765ce03bacf40a96",
  "magpie-cli-windows-amd64.exe": "da3de9477e9aca50a54d21833ac1d627c465b8695711811ff9577c1163dae0a8",
  "magpie-cli-windows-arm64.exe": "28a3216fcbc6783f16e747fbc04362892f04a8b52e305ad4f0f48c6182370f44",
};

/** Prefix reserved for providers created and owned by Agents Anywhere in `providers.json`. */
export const AA_MAGPIE_PROVIDER_PREFIX = "aa-";
export const AA_MAGPIE_TOKENS_PROVIDER_ID = "aa-tokens-anywhere";

export type MagpieProtocol = "chat" | "responses" | "anthropic" | "gemini";

export interface MagpieAgentProfile {
  /** Agents Anywhere canonical agent ID. */
  aaId: string;
  /** Magpie CLI agent ID (e.g. `magpie <magpieId> <model>`). */
  magpieId: string;
  /** Display names `magpie ls` may print on the left column for this agent. */
  lsNames: readonly string[];
  /** Native upstream protocols preferred by this agent (zero-translation passthrough). */
  nativeProtocols: readonly MagpieProtocol[];
  /** Model ID prefixes / regexes considered native to this agent (default-pinned in UI). */
  nativeModelPatterns: readonly RegExp[];
  /**
   * True when `magpie <id> <provider>/<model>` sets a specific default model;
   * false for catalog-injection-only agents (`workbuddy` takes `magpie` / `default`).
   */
  supportsModelSelection: boolean;
  /**
   * True when Connector must inject Magpie gateway env vars into the spawned agent
   * process (currently `antigravity` / `agy`, which reads `GEMINI_API_KEY` +
   * `GOOGLE_GEMINI_BASE_URL`).
   */
  needsGatewayLaunchEnv: boolean;
}

export const MAGPIE_AGENT_PROFILES: readonly MagpieAgentProfile[] = [
  {
    aaId: "claude",
    magpieId: "claude",
    lsNames: ["Claude Code"],
    nativeProtocols: ["anthropic"],
    nativeModelPatterns: [/^claude\b/i, /^anthropic\/claude/i],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "codex",
    magpieId: "codex",
    lsNames: ["Codex"],
    nativeProtocols: ["responses"],
    nativeModelPatterns: [/^gpt-/i, /^o[1-9]\b/i, /^codex/i, /^openai\/(gpt-|o[1-9]|codex)/i],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "antigravity",
    magpieId: "agy",
    lsNames: ["Antigravity CLI", "Antigravity"],
    nativeProtocols: ["gemini"],
    nativeModelPatterns: [/^gemini/i, /^claude/i, /^google\/gemini/i],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: true,
  },
  {
    aaId: "dsh",
    magpieId: "dsh",
    lsNames: ["DeepSeek Harness"],
    nativeProtocols: ["chat", "responses", "anthropic"],
    nativeModelPatterns: [/^deepseek/i],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "opencode",
    magpieId: "opencode",
    lsNames: ["OpenCode"],
    nativeProtocols: ["chat", "responses", "anthropic"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "pi",
    magpieId: "pi",
    lsNames: ["Pi"],
    nativeProtocols: ["responses", "anthropic", "chat"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "cursor",
    magpieId: "cursor",
    lsNames: ["Cursor CLI", "Cursor"],
    nativeProtocols: ["chat", "responses", "anthropic"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "kimi",
    magpieId: "kimi",
    lsNames: ["Kimi Code", "Kimi"],
    nativeProtocols: ["chat", "anthropic"],
    nativeModelPatterns: [/^kimi/i, /^moonshot/i],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "minimax",
    magpieId: "minimax-code",
    lsNames: ["MiniMax Code", "MiniMax"],
    nativeProtocols: ["anthropic", "chat"],
    nativeModelPatterns: [/^minimax/i, /^abab/i],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "copilot",
    magpieId: "copilot",
    lsNames: ["Copilot CLI", "Copilot"],
    nativeProtocols: ["chat", "responses", "anthropic"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "qwen",
    magpieId: "qwen",
    lsNames: ["Qwen Code", "Qwen"],
    nativeProtocols: ["chat", "anthropic", "gemini"],
    nativeModelPatterns: [/^qwen/i, /^qwq/i],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "goose",
    magpieId: "goose",
    lsNames: ["Goose"],
    nativeProtocols: ["chat", "anthropic"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "workbuddy",
    magpieId: "workbuddy",
    lsNames: ["WorkBuddy"],
    nativeProtocols: ["chat"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: false,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "qoder",
    magpieId: "qoder",
    lsNames: ["Qoder", "Qoder CLI"],
    nativeProtocols: ["chat"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
  {
    aaId: "codebuddy",
    magpieId: "codebuddy",
    lsNames: ["CodeBuddy", "CodeBuddy CLI"],
    nativeProtocols: ["chat", "anthropic"],
    nativeModelPatterns: [/.+/],
    supportsModelSelection: true,
    needsGatewayLaunchEnv: false,
  },
];

const PROFILE_BY_AA_ID = new Map<string, MagpieAgentProfile>(
  MAGPIE_AGENT_PROFILES.map((p) => [p.aaId, p]),
);

export const MAGPIE_SUPPORTED_AA_AGENT_IDS: readonly string[] = MAGPIE_AGENT_PROFILES.map((p) => p.aaId);

export function magpieProfileForAgent(agentId: string): MagpieAgentProfile | null {
  return PROFILE_BY_AA_ID.get(agentId) ?? null;
}

/**
 * Returns true when `modelId` (with or without `<provider>/` prefix) is a native-affinity
 * match for `agentId` (used to default-pin native models while keeping all models expandable).
 */
export function isNativeModelForAgent(
  agentId: string,
  modelId: string,
  nativeEndpoints?: readonly string[],
): boolean {
  const profile = magpieProfileForAgent(agentId);
  if (!profile) return true;
  const slash = modelId.indexOf("/");
  const bare = slash >= 0 ? modelId.slice(slash + 1) : modelId;
  const nameMatches = profile.nativeModelPatterns.some((re) => re.test(bare) || re.test(modelId));
  if (!nameMatches) return false;
  if (!nativeEndpoints || nativeEndpoints.length === 0) return true;
  return profile.nativeProtocols.some((proto) => {
    switch (proto) {
      case "anthropic":
        return nativeEndpoints.some((ep) => ep.includes("/messages"));
      case "responses":
        return nativeEndpoints.some((ep) => ep.includes("/responses"));
      case "chat":
        return nativeEndpoints.some((ep) => ep.includes("/chat/completions"));
      case "gemini":
        return nativeEndpoints.some((ep) => ep.includes("/v1beta") || ep.includes("generateContent"));
    }
  });
}

/** Default managed binary path under `~/.agents-anywhere/bin/magpie[.exe]`. */
export function defaultManagedMagpieBinPath(
  homeDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const exe = platform === "win32" ? "magpie.exe" : "magpie";
  return path.join(homeDir, ".agents-anywhere", "bin", exe);
}

/**
 * Builds a clean subprocess environment for invoking `magpie`:
 * - Strips Electron host pollution (`ELECTRON_RUN_AS_NODE`).
 * - Disables ANSI colors (`NO_COLOR=1`) for deterministic CLI parsing.
 * - For AA-managed `serve` / non-account calls, sets `MAGPIE_NO_ACCOUNTS=1` and
 *   `MAGPIE_NO_STATS=1` to avoid unsolicited macOS Keychain prompts and respect
 *   compliance boundaries (never scraping third-party personal subscriptions).
 */
export function buildMagpieEnv(options: {
  baseEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
  configHome?: string;
  cacheHome?: string;
  gatewayAddr?: string;
  disableAccountDiscovery?: boolean;
  disableStats?: boolean;
  extraEnv?: Record<string, string>;
} = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
  delete env.ELECTRON_RUN_AS_NODE;
  env.NO_COLOR = "1";
  if (options.homeDir) {
    env.HOME = options.homeDir;
    if (process.platform === "win32") {
      env.USERPROFILE = options.homeDir;
    }
  }
  if (options.configHome) env.XDG_CONFIG_HOME = options.configHome;
  if (options.cacheHome) env.XDG_CACHE_HOME = options.cacheHome;
  if (options.gatewayAddr) env.MAGPIE_ADDR = options.gatewayAddr;
  if (options.disableAccountDiscovery !== false) {
    env.MAGPIE_NO_ACCOUNTS = "1";
  }
  if (options.disableStats !== false) {
    env.MAGPIE_NO_STATS = "1";
  }
  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      env[k] = v;
    }
  }
  return env;
}

/**
 * Convert an AA profile ID + optional label into a safe, deterministic Magpie
 * provider slug always prefixed with `aa-`.
 */
export function buildAaMagpieProviderId(sourceProfileId: string): string {
  if (sourceProfileId === "tokens-anywhere" || sourceProfileId === AA_MAGPIE_TOKENS_PROVIDER_ID) {
    return AA_MAGPIE_TOKENS_PROVIDER_ID;
  }
  const trimmed = sourceProfileId.trim().toLowerCase();
  if (trimmed.startsWith(AA_MAGPIE_PROVIDER_PREFIX) && /^[a-z0-9-]+$/.test(trimmed)) {
    return trimmed.slice(0, 64);
  }
  const slug = trimmed
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  return `${AA_MAGPIE_PROVIDER_PREFIX}${slug || "custom"}`;
}
