/**
 * Model vendor classification, native-vendor filtering, flagship version ranking,
 * and protocol auto-matching shared between Connector RPCs and `anywhere-cli`.
 */

import type { AgentModelSpec, ModelVendorId, ProviderApiFormat } from "./types.js";

export const MODEL_VENDOR_ORDER: readonly ModelVendorId[] = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "moonshot",
  "minimax",
  "qwen",
  "zhipu",
  "other",
];

const AGENT_NATIVE_VENDORS: Readonly<Record<string, readonly ModelVendorId[]>> = {
  claude: ["anthropic"],
  codex: ["openai"],
  gemini: ["google"],
  antigravity: ["google"],
  dsh: ["deepseek"],
  kimi: ["moonshot"],
  minimax: ["minimax"],
  qwen: ["qwen"],
};

const GENERAL_VENDOR_PRIORITY: Readonly<Record<ModelVendorId, number>> = {
  anthropic: 90,
  openai: 80,
  google: 70,
  deepseek: 60,
  moonshot: 50,
  minimax: 45,
  qwen: 40,
  zhipu: 35,
  other: 10,
};

export function stripModelProviderPrefix(modelId: string): string {
  const withoutWrapper = modelId
    .trim()
    .replace(/^custom_provider:magpie\//iu, "")
    .replace(/^custom_provider:[^/]+\//iu, "")
    .replace(/^magpie\//iu, "")
    .replace(/^auto\//iu, "")
    .replace(/^group\//iu, "");
  const slash = withoutWrapper.indexOf("/");
  if (slash >= 0) return withoutWrapper.slice(slash + 1);
  const tilde = withoutWrapper.indexOf("~");
  if (tilde >= 0) return withoutWrapper.slice(tilde + 1);
  return withoutWrapper;
}

export function detectModelVendor(modelId: string): ModelVendorId {
  const bare = stripModelProviderPrefix(modelId).toLowerCase();
  if (/^claude\b|anthropic\/claude/u.test(bare)) return "anthropic";
  if (/^gpt-|^o[1-9]\b|^codex|openai\/(gpt-|o[1-9]|codex)/u.test(bare)) return "openai";
  if (/^gemini|google\/gemini/u.test(bare)) return "google";
  if (/^deepseek/u.test(bare)) return "deepseek";
  if (/^kimi|^moonshot/u.test(bare)) return "moonshot";
  if (/^minimax|^abab/u.test(bare)) return "minimax";
  if (/^qwen|^qwq/u.test(bare)) return "qwen";
  if (/^glm[-_]|^chatglm|zhipu/u.test(bare)) return "zhipu";
  return "other";
}

export function nativeVendorsForAgent(agentId: string): readonly ModelVendorId[] | null {
  return AGENT_NATIVE_VENDORS[agentId] ?? null;
}

export function isDedicatedVendorAgent(agentId: string): boolean {
  return nativeVendorsForAgent(agentId) !== null;
}

export function preferredFormatForModel(
  modelId: string,
  availableFormats: readonly ProviderApiFormat[],
): ProviderApiFormat | undefined {
  if (availableFormats.length === 0) return undefined;
  const vendor = detectModelVendor(modelId);
  const preference: ProviderApiFormat[] =
    vendor === "anthropic"
      ? ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"]
      : vendor === "openai"
        ? ["openai-responses", "openai-completions", "anthropic-messages", "google-generative-ai"]
        : vendor === "google"
          ? ["google-generative-ai", "openai-completions", "openai-responses", "anthropic-messages"]
          : vendor === "minimax"
            ? ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"]
            : ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"];
  for (const fmt of preference) {
    if (availableFormats.includes(fmt)) return fmt;
  }
  return availableFormats[0];
}

function extractNumericVersion(bareLower: string): number {
  const stripped = bareLower.replace(/\b20\d{6}\b/gu, "").replace(/\b20\d{2}-\d{2}-\d{2}\b/gu, "");
  const patterns = [
    /(?:claude-(?:opus|sonnet|haiku)|gpt|gemini|deepseek-[rv]?|kimi-k|minimax-m|qwen|glm)[-_]?(\d+)(?:[.-](\d+))?/u,
    /\bo(\d+)(?:[.-](\d+))?/u,
    /(?:^|[-_])v?(\d+)(?:[.-](\d+))?(?=$|[-_])/u,
  ];
  for (const re of patterns) {
    const m = re.exec(stripped);
    if (m) {
      const major = Number.parseInt(m[1]!, 10);
      const minor = m[2] ? Number.parseInt(m[2], 10) : 0;
      if (Number.isFinite(major)) return major * 100 + (Number.isFinite(minor) ? minor : 0);
    }
  }
  return 0;
}

function flagshipTierScore(bareLower: string): { tier: number; subtier: number } {
  if (/embed|tts|whisper|dall-e|image|audio|moderation|rerank/u.test(bareLower)) {
    return { tier: 0, subtier: 0 };
  }
  if (/haiku|mini|nano|lite|micro|small|fast/u.test(bareLower)) {
    return { tier: 1, subtier: 0 };
  }
  if (/flash/u.test(bareLower)) {
    return { tier: 1.5, subtier: 0 };
  }
  if (/opus/u.test(bareLower)) return { tier: 3, subtier: 3 };
  if (/sonnet/u.test(bareLower)) return { tier: 3, subtier: 2 };
  if (/astra|carbon|pro|max|ultra|reasoner|thinking/u.test(bareLower)) return { tier: 3, subtier: 2 };
  if (/sol|argon|codex|coder/u.test(bareLower)) return { tier: 3, subtier: 1 };
  return { tier: 2.5, subtier: 0 };
}

export function sortModelsForAgent(
  agentId: string,
  models: readonly AgentModelSpec[],
): AgentModelSpec[] {
  const native = nativeVendorsForAgent(agentId);
  const nativeSet = native ? new Set<ModelVendorId>(native) : null;
  return [...models].sort((a, b) => {
    const aBare = stripModelProviderPrefix(a.id).toLowerCase();
    const bBare = stripModelProviderPrefix(b.id).toLowerCase();
    const aVendor = detectModelVendor(aBare);
    const bVendor = detectModelVendor(bBare);

    if (nativeSet) {
      const aNative = nativeSet.has(aVendor) ? 1 : 0;
      const bNative = nativeSet.has(bVendor) ? 1 : 0;
      if (aNative !== bNative) return bNative - aNative;
    }

    const aTier = flagshipTierScore(aBare);
    const bTier = flagshipTierScore(bBare);
    if (aTier.tier !== bTier.tier) return bTier.tier - aTier.tier;

    if (!nativeSet) {
      const fa = GENERAL_VENDOR_PRIORITY[aVendor] ?? 0;
      const fb = GENERAL_VENDOR_PRIORITY[bVendor] ?? 0;
      if (fa !== fb) return fb - fa;
    }

    const aVer = extractNumericVersion(aBare);
    const bVer = extractNumericVersion(bBare);
    if (aVer !== bVer) return bVer - aVer;

    if (aTier.subtier !== bTier.subtier) return bTier.subtier - aTier.subtier;
    return a.id.localeCompare(b.id);
  });
}

export function filterModelsForAgent(
  agentId: string,
  models: readonly AgentModelSpec[],
  options: {
    vendors?: readonly ModelVendorId[] | null;
    modelIds?: readonly string[] | null;
    bestOnly?: boolean;
  } = {},
): AgentModelSpec[] {
  let list = [...models];

  if (options.modelIds && options.modelIds.length > 0) {
    const allowed = new Set(options.modelIds.map((id) => stripModelProviderPrefix(id).toLowerCase()));
    const byId = new Map<string, AgentModelSpec>();
    for (const m of list) {
      byId.set(stripModelProviderPrefix(m.id).toLowerCase(), m);
    }
    const matched: AgentModelSpec[] = [];
    for (const rawId of options.modelIds) {
      const bare = stripModelProviderPrefix(rawId);
      const found = byId.get(bare.toLowerCase());
      if (found) matched.push(found);
      else if (bare) matched.push({ id: bare });
    }
    if (matched.length > 0 || allowed.size > 0) {
      list = matched;
    }
  } else if (options.vendors && options.vendors.length > 0) {
    const vendorSet = new Set<ModelVendorId>(options.vendors);
    list = list.filter((m) => vendorSet.has(detectModelVendor(m.id)));
  } else if (options.bestOnly) {
    const native = nativeVendorsForAgent(agentId);
    if (native && native.length > 0) {
      const nativeSet = new Set<ModelVendorId>(native);
      const filtered = list.filter((m) => nativeSet.has(detectModelVendor(m.id)));
      if (filtered.length > 0) list = filtered;
    }
  }

  return sortModelsForAgent(agentId, list);
}

/** Strips raw gateway/routing prefixes when formatting a clean model display name. */
export function cleanModelDisplayName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (/\s/u.test(trimmed)) {
    return trimmed.replace(/\s*·\s*routing group\s*$/iu, "").trim();
  }
  return stripModelProviderPrefix(trimmed);
}
