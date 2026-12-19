/**
 * Canonical provider metadata, format mappings, and structure-preserving native live-config
 * patchers for all 11 AA-managed model-provider agents:
 *   claude, codex, antigravity (agy), pi, opencode, minimax, kilo, kimi, qwen, goose, copilot.
 *
 * Every patcher preserves unrelated user settings, sections, and comments, tags AA-managed
 * entries under a deterministic `aa-active` key, and uses a stashed snapshot so switching
 * back to native/official sign-in restores the user's original default provider/model cleanly.
 */

import path from "node:path";

export const PROVIDER_API_FORMATS = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
  "google-generative-ai",
] as const;

export type ProviderApiFormat = (typeof PROVIDER_API_FORMATS)[number];

export const REASONING_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isValidReasoningEffort(raw: unknown): raw is ReasoningEffort {
  return typeof raw === "string" && (REASONING_EFFORTS as readonly string[]).includes(raw);
}

export interface ProviderModelSpec {
  id: string;
  /** Optional human-friendly display name (used by Pi, OpenCode, Kilo, Qwen). */
  name?: string;
  /** Optional default reasoning/thinking effort (used by Claude, Codex, Pi, OpenCode, Kilo, MiniMax). */
  reasoning?: ReasoningEffort | null;
}

/** All built-in agents whose model providers AA can manage, mapped to SQLite `app_type`. */
export const CC_SWITCH_APPS = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
  pi: "pi",
  opencode: "opencode",
  minimax: "minimax",
  kilo: "kilo",
  kimi: "kimi",
  qwen: "qwen",
  goose: "goose",
  copilot: "copilot",
} as const;

export type ProviderAgentId = keyof typeof CC_SWITCH_APPS;
export type CcSwitchApp = (typeof CC_SWITCH_APPS)[ProviderAgentId];

export interface ProviderAppCapabilities {
  agentId: ProviderAgentId;
  app: CcSwitchApp;
  supportedFormats: readonly ProviderApiFormat[];
  defaultFormat: ProviderApiFormat;
  supportsMultiModel: boolean;
  requiresModel: boolean;
  /** True when CC Switch Desktop natively recognizes the same `app_type` in `~/.cc-switch/cc-switch.db`. */
  ccSwitchCompatible: boolean;
}

const CAPABILITIES_BY_APP: Record<CcSwitchApp, ProviderAppCapabilities> = {
  claude: {
    agentId: "claude",
    app: "claude",
    supportedFormats: ["anthropic-messages"],
    defaultFormat: "anthropic-messages",
    supportsMultiModel: false,
    requiresModel: false,
    ccSwitchCompatible: true,
  },
  codex: {
    agentId: "codex",
    app: "codex",
    supportedFormats: ["openai-responses", "openai-completions"],
    defaultFormat: "openai-responses",
    supportsMultiModel: false,
    requiresModel: false,
    ccSwitchCompatible: true,
  },
  agy: {
    agentId: "antigravity",
    app: "agy",
    supportedFormats: ["google-generative-ai", "openai-completions"],
    defaultFormat: "google-generative-ai",
    supportsMultiModel: true,
    requiresModel: false,
    ccSwitchCompatible: true,
  },
  pi: {
    agentId: "pi",
    app: "pi",
    supportedFormats: ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    ccSwitchCompatible: true,
  },
  opencode: {
    agentId: "opencode",
    app: "opencode",
    supportedFormats: ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    ccSwitchCompatible: true,
  },
  minimax: {
    agentId: "minimax",
    app: "minimax",
    supportedFormats: ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"],
    defaultFormat: "anthropic-messages",
    supportsMultiModel: true,
    requiresModel: true,
    ccSwitchCompatible: false,
  },
  kilo: {
    agentId: "kilo",
    app: "kilo",
    supportedFormats: ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    ccSwitchCompatible: false,
  },
  kimi: {
    agentId: "kimi",
    app: "kimi",
    supportedFormats: ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    ccSwitchCompatible: false,
  },
  qwen: {
    agentId: "qwen",
    app: "qwen",
    supportedFormats: ["openai-completions", "anthropic-messages", "google-generative-ai"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    ccSwitchCompatible: false,
  },
  goose: {
    agentId: "goose",
    app: "goose",
    supportedFormats: ["openai-completions", "anthropic-messages"],
    defaultFormat: "openai-completions",
    supportsMultiModel: true,
    requiresModel: true,
    ccSwitchCompatible: false,
  },
  copilot: {
    agentId: "copilot",
    app: "copilot",
    supportedFormats: ["openai-completions", "anthropic-messages"],
    defaultFormat: "openai-completions",
    supportsMultiModel: false,
    requiresModel: true,
    ccSwitchCompatible: false,
  },
};

export function ccSwitchAppOf(agentId: string): CcSwitchApp | undefined {
  return Object.prototype.hasOwnProperty.call(CC_SWITCH_APPS, agentId)
    ? (CC_SWITCH_APPS as Record<string, CcSwitchApp>)[agentId]
    : undefined;
}

export function providerCapabilitiesForApp(app: CcSwitchApp): ProviderAppCapabilities {
  return CAPABILITIES_BY_APP[app];
}

export function providerCapabilitiesForAgent(agentId: string): ProviderAppCapabilities | undefined {
  const app = ccSwitchAppOf(agentId);
  return app ? CAPABILITIES_BY_APP[app] : undefined;
}

export function isValidApiFormat(raw: unknown): raw is ProviderApiFormat {
  return typeof raw === "string" && (PROVIDER_API_FORMATS as readonly string[]).includes(raw);
}

/** Normalize primary `model` and `models[]` list (trim, deduplicate, keep primary model first). */
export function normalizeProviderModels(
  model: string | undefined,
  models: readonly string[] | undefined,
): { model?: string; models: string[] } {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  push(model);
  if (models) {
    for (const entry of models) push(entry);
  }
  return {
    ...(out[0] !== undefined ? { model: out[0] } : {}),
    models: out,
  };
}

/** Normalize model IDs together with optional display name & reasoning specs (primary model first). */
export function normalizeProviderModelSpecs(
  model: string | undefined,
  models: readonly string[] | undefined,
  modelSpecs: readonly ProviderModelSpec[] | undefined,
): { model?: string; models: string[]; modelSpecs: ProviderModelSpec[] } {
  const specById = new Map<string, ProviderModelSpec>();
  const specIds: string[] = [];
  for (const raw of modelSpecs ?? []) {
    const id = raw.id?.trim();
    if (!id) continue;
    if (!specById.has(id)) specIds.push(id);
    const trimmedName = raw.name?.trim();
    const reasoning = isValidReasoningEffort(raw.reasoning) ? raw.reasoning : undefined;
    specById.set(id, {
      id,
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
    });
  }
  const normalized = normalizeProviderModels(
    model,
    models !== undefined ? models : specIds.length > 0 ? specIds : undefined,
  );
  const outSpecs: ProviderModelSpec[] = normalized.models.map((id) => specById.get(id) ?? { id });
  return {
    ...normalized,
    modelSpecs: outSpecs,
  };
}

export const AA_MANAGED_PROVIDER_KEY = "aa-active";
export const AA_QWEN_API_KEY_ENV = "AA_QWEN_API_KEY";
export const AA_GOOSE_API_KEY_ENV = "AA_GOOSE_API_KEY";

export interface ActiveProviderPayload {
  name: string;
  baseUrl: string;
  apiKey: string;
  apiFormat: ProviderApiFormat;
  model?: string;
  models: string[];
  /** Optional per-model metadata (display name + reasoning effort) for capable native writers. */
  modelSpecs?: ProviderModelSpec[];
  /** Preserved Pi rich model specs (contextWindow, reasoning, thinkingLevelMap, etc.) when present. */
  rawPiModels?: Record<string, unknown>[];
}

// ── Shared config-dir helpers ────────────────────────────────────────────────────────────────────────────────────

export function xdgConfigHome(homeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  return xdg ? xdg : path.join(homeDir, ".config");
}

export function gooseConfigDir(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming");
    return path.win32.join(appData, "Block", "goose", "config");
  }
  return path.join(xdgConfigHome(homeDir, env), "goose");
}

// ── 1. Pi (`~/.pi/agent/models.json` + `~/.pi/agent/settings.json`) ─────────────────────────────────────────────

export interface PiStash {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
}

export function patchPiLive(
  modelsDoc: Record<string, unknown>,
  settingsDoc: Record<string, unknown>,
  target: ActiveProviderPayload | undefined,
  prevStash: PiStash | undefined,
): {
  modelsDoc: Record<string, unknown>;
  settingsDoc: Record<string, unknown>;
  nextStash: PiStash | undefined;
} {
  const nextModels: Record<string, unknown> = { ...modelsDoc };
  const providers: Record<string, unknown> =
    isRecord(nextModels.providers) ? { ...nextModels.providers } : {};
  delete providers[AA_MANAGED_PROVIDER_KEY];

  const nextSettings: Record<string, unknown> = { ...settingsDoc };
  let nextStash = prevStash;

  if (target) {
    const wasManaged = nextSettings.defaultProvider === AA_MANAGED_PROVIDER_KEY;
    if (!wasManaged) {
      nextStash = {
        ...(typeof nextSettings.defaultProvider === "string" ? { defaultProvider: nextSettings.defaultProvider } : {}),
        ...(typeof nextSettings.defaultModel === "string" ? { defaultModel: nextSettings.defaultModel } : {}),
        ...(typeof nextSettings.defaultThinkingLevel === "string"
          ? { defaultThinkingLevel: nextSettings.defaultThinkingLevel }
          : {}),
      };
    }

    const richById = new Map<string, Record<string, unknown>>();
    for (const m of target.rawPiModels ?? []) {
      if (typeof m.id === "string" && m.id.trim()) {
        richById.set(m.id.trim(), m);
      }
    }
    const specById = new Map<string, ProviderModelSpec>();
    for (const spec of target.modelSpecs ?? []) {
      if (spec.id.trim()) specById.set(spec.id.trim(), spec);
    }
    const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
    const piModels = modelIds.map((id) => {
      const existing = richById.get(id);
      const spec = specById.get(id);
      const displayName = spec?.name?.trim() || (typeof existing?.name === "string" ? existing.name : id);
      const reasoningPatch =
        spec?.reasoning !== undefined && spec.reasoning !== null
          ? { reasoning: spec.reasoning !== "off" }
          : {};
      return existing
        ? { ...existing, id, name: displayName, ...reasoningPatch }
        : { id, name: displayName, ...reasoningPatch };
    });

    providers[AA_MANAGED_PROVIDER_KEY] = {
      name: target.name,
      baseUrl: target.baseUrl,
      api: target.apiFormat,
      apiKey: target.apiKey,
      models: piModels,
    };
    nextModels.providers = providers;

    nextSettings.defaultProvider = AA_MANAGED_PROVIDER_KEY;
    if (modelIds[0]) {
      nextSettings.defaultModel = modelIds[0];
    } else {
      delete nextSettings.defaultModel;
    }
    const primarySpec = modelIds[0] ? specById.get(modelIds[0]) : undefined;
    if (primarySpec?.reasoning) {
      nextSettings.defaultThinkingLevel = primarySpec.reasoning;
    } else if (wasManaged) {
      if (prevStash?.defaultThinkingLevel) nextSettings.defaultThinkingLevel = prevStash.defaultThinkingLevel;
      else delete nextSettings.defaultThinkingLevel;
    }
  } else {
    nextModels.providers = providers;
    if (nextSettings.defaultProvider === AA_MANAGED_PROVIDER_KEY) {
      if (prevStash?.defaultProvider) nextSettings.defaultProvider = prevStash.defaultProvider;
      else delete nextSettings.defaultProvider;
      if (prevStash?.defaultModel) nextSettings.defaultModel = prevStash.defaultModel;
      else delete nextSettings.defaultModel;
      if (prevStash?.defaultThinkingLevel) nextSettings.defaultThinkingLevel = prevStash.defaultThinkingLevel;
      else delete nextSettings.defaultThinkingLevel;
    }
    nextStash = undefined;
  }

  return { modelsDoc: nextModels, settingsDoc: nextSettings, nextStash };
}

// ── 2. OpenCode & Kilo (`opencode.json` / `kilo.json`) ───────────────────────────────────────────────────────────

export function aiSdkNpmForFormat(format: ProviderApiFormat): string {
  switch (format) {
    case "anthropic-messages":
      return "@ai-sdk/anthropic";
    case "openai-responses":
      return "@ai-sdk/openai";
    case "google-generative-ai":
      return "@ai-sdk/google";
    case "openai-completions":
    default:
      return "@ai-sdk/openai-compatible";
  }
}

export function formatFromAiSdkNpm(npm: unknown): ProviderApiFormat {
  if (npm === "@ai-sdk/anthropic") return "anthropic-messages";
  if (npm === "@ai-sdk/openai") return "openai-responses";
  if (npm === "@ai-sdk/google") return "google-generative-ai";
  return "openai-completions";
}

export interface OpenCodeStash {
  model?: string;
}

export function patchOpenCodeFamilyLive(
  configDoc: Record<string, unknown>,
  target: ActiveProviderPayload | undefined,
  prevStash: OpenCodeStash | undefined,
  schemaUrl: string,
): {
  configDoc: Record<string, unknown>;
  nextStash: OpenCodeStash | undefined;
} {
  const next: Record<string, unknown> = { ...configDoc };
  if (typeof next.$schema !== "string" && target) {
    next.$schema = schemaUrl;
  }

  const providers: Record<string, unknown> = isRecord(next.provider) ? { ...next.provider } : {};
  delete providers[AA_MANAGED_PROVIDER_KEY];

  let nextStash = prevStash;
  const managedPrefix = `${AA_MANAGED_PROVIDER_KEY}/`;

  if (target) {
    if (typeof next.model === "string" && !next.model.startsWith(managedPrefix)) {
      nextStash = { model: next.model };
    } else if (next.model === undefined && prevStash === undefined) {
      nextStash = {};
    }

    const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
    const specById = new Map<string, ProviderModelSpec>();
    for (const spec of target.modelSpecs ?? []) {
      if (spec.id.trim()) specById.set(spec.id.trim(), spec);
    }
    const modelsMap: Record<string, Record<string, unknown>> = {};
    for (const id of modelIds) {
      const spec = specById.get(id);
      const entry: Record<string, unknown> = { name: spec?.name?.trim() || id };
      if (spec?.reasoning !== undefined && spec.reasoning !== null) {
        entry.reasoning = spec.reasoning !== "off";
        if (spec.reasoning !== "off") {
          entry.options = { reasoningEffort: spec.reasoning };
        }
      }
      modelsMap[id] = entry;
    }
    providers[AA_MANAGED_PROVIDER_KEY] = {
      npm: aiSdkNpmForFormat(target.apiFormat),
      name: target.name,
      options: {
        baseURL: target.baseUrl,
        apiKey: target.apiKey,
      },
      models: modelsMap,
    };
    next.provider = providers;
    if (modelIds[0]) {
      next.model = `${AA_MANAGED_PROVIDER_KEY}/${modelIds[0]}`;
    }
  } else {
    if (Object.keys(providers).length > 0) next.provider = providers;
    else delete next.provider;

    if (typeof next.model === "string" && next.model.startsWith(managedPrefix)) {
      if (prevStash?.model) next.model = prevStash.model;
      else delete next.model;
    }
    nextStash = undefined;
  }

  return { configDoc: next, nextStash };
}

// ── 3. MiniMax Code (`~/.minimax/config.yaml`) ───────────────────────────────────────────────────────────────────

export interface MinimaxStash {
  defaultModel?: string;
}

const MINIMAX_MANAGED_PREFIX = `custom_provider:${AA_MANAGED_PROVIDER_KEY}/`;

function yamlScalar(value: string): string {
  // Always double-quote strings that contain YAML syntax chars, leading/trailing spaces, or look like booleans/numbers.
  if (
    value === "" ||
    /^[\s]|[\s]$/u.test(value) ||
    /^(?:true|false|null|~|yes|no|on|off|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)$/iu.test(value) ||
    /[:#{}[\],&*?|<>=!%@`"'\\\n\r]/u.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'");
  }
  return trimmed;
}

interface YamlTopBlock {
  key: string | null;
  lines: string[];
}

function splitYamlTopBlocks(text: string): YamlTopBlock[] {
  if (!text) return [];
  const rawLines = text.split(/\r?\n/u);
  // Drop a single trailing empty line produced by trailing "\n".
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const blocks: YamlTopBlock[] = [];
  let current: YamlTopBlock | null = null;
  for (const line of rawLines) {
    const topMatch = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/u.exec(line);
    if (topMatch) {
      current = { key: topMatch[1]!, lines: [line] };
      blocks.push(current);
      continue;
    }
    if (current && (line === "" || /^\s+/u.test(line))) {
      current.lines.push(line);
    } else {
      current = { key: null, lines: [line] };
      blocks.push(current);
    }
  }
  return blocks;
}

function renderYamlBlocks(blocks: readonly YamlTopBlock[]): string {
  const lines: string[] = [];
  for (const block of blocks) {
    lines.push(...block.lines);
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length > 0 ? `${lines.join("\n")}\n` : "";
}

function yamlKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/u.test(key) ? key : JSON.stringify(key);
}

function buildMinimaxCustomProviderSubBlock(target: ActiveProviderPayload): string[] {
  const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
  const specById = new Map<string, ProviderModelSpec>();
  for (const spec of target.modelSpecs ?? []) {
    if (spec.id.trim()) specById.set(spec.id.trim(), spec);
  }
  const lines = [
    `  ${AA_MANAGED_PROVIDER_KEY}:`,
    `    name: ${yamlScalar(target.name)}`,
    "    kind: custom",
    "    enabled: true",
    `    api: ${yamlScalar(target.apiFormat)}`,
    "    options:",
    `      apiKey: ${yamlScalar(target.apiKey)}`,
    `      baseURL: ${yamlScalar(target.baseUrl)}`,
    "      authMode: api-key",
    "    models:",
  ];
  for (const modelId of modelIds) {
    const spec = specById.get(modelId);
    const reasoningOn = spec?.reasoning !== "off";
    lines.push(
      `      ${yamlKey(modelId)}:`,
      `        reasoning: ${reasoningOn ? "true" : "false"}`,
      "        thinking_config:",
      "          mode: switchable",
      `          default_value: "${reasoningOn ? "true" : "false"}"`,
    );
  }
  return lines;
}

function patchYamlChildMapBlock(
  existingLines: readonly string[],
  childKey: string,
  replacementChildLines: readonly string[] | undefined,
): string[] | undefined {
  // existingLines[0] is "<parent>:"
  const header = existingLines[0] ?? "custom_provider:";
  const body = existingLines.slice(1);
  const kept: string[] = [];
  let skipping = false;
  const childRegex = new RegExp(`^  (?:${escapeRegExp(childKey)}|"${escapeRegExp(childKey)}"):(?:\\s.*)?$`, "u");

  for (const line of body) {
    if (/^  [^\s#]/u.test(line)) {
      skipping = childRegex.test(line);
      if (skipping) continue;
    } else if (skipping) {
      continue;
    }
    kept.push(line);
  }

  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") kept.pop();
  if (replacementChildLines && replacementChildLines.length > 0) {
    kept.push(...replacementChildLines);
  }
  const hasRealChild = kept.some((l) => /^  [^\s#]/u.test(l));
  if (!hasRealChild) return undefined;
  return [header, ...kept];
}

export function patchMinimaxConfigYaml(
  existingText: string,
  target: ActiveProviderPayload | undefined,
  prevStash: MinimaxStash | undefined,
): { yaml: string; nextStash: MinimaxStash | undefined } {
  const blocks = splitYamlTopBlocks(existingText);
  let nextStash = prevStash;

  const dmIdx = blocks.findIndex((b) => b.key === "defaultModel");
  const currentDmRaw =
    dmIdx >= 0 ? /^defaultModel:\s*(.*)$/u.exec(blocks[dmIdx]!.lines[0] ?? "")?.[1]?.trim() : undefined;
  const currentDm = currentDmRaw ? unquoteYamlScalar(currentDmRaw) : undefined;

  if (target) {
    if (currentDm && !currentDm.startsWith(MINIMAX_MANAGED_PREFIX)) {
      nextStash = { defaultModel: currentDm };
    } else if (!currentDm && prevStash === undefined) {
      nextStash = {};
    }

    const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
    const nextDmValue = modelIds[0] ? `${MINIMAX_MANAGED_PREFIX}${modelIds[0]}` : undefined;
    if (nextDmValue) {
      const dmLine = `defaultModel: ${yamlScalar(nextDmValue)}`;
      if (dmIdx >= 0) {
        blocks[dmIdx] = { key: "defaultModel", lines: [dmLine] };
      } else {
        blocks.unshift({ key: "defaultModel", lines: [dmLine] });
      }
    }

    const childLines = buildMinimaxCustomProviderSubBlock(target);
    const cpIdx = blocks.findIndex((b) => b.key === "custom_provider");
    if (cpIdx >= 0) {
      const patched = patchYamlChildMapBlock(blocks[cpIdx]!.lines, AA_MANAGED_PROVIDER_KEY, childLines);
      if (patched) blocks[cpIdx] = { key: "custom_provider", lines: patched };
    } else {
      blocks.push({ key: "custom_provider", lines: ["custom_provider:", ...childLines] });
    }
  } else {
    const cpIdx = blocks.findIndex((b) => b.key === "custom_provider");
    if (cpIdx >= 0) {
      const patched = patchYamlChildMapBlock(blocks[cpIdx]!.lines, AA_MANAGED_PROVIDER_KEY, undefined);
      if (patched) blocks[cpIdx] = { key: "custom_provider", lines: patched };
      else blocks.splice(cpIdx, 1);
    }

    const curDmIdx = blocks.findIndex((b) => b.key === "defaultModel");
    if (curDmIdx >= 0 && currentDm?.startsWith(MINIMAX_MANAGED_PREFIX)) {
      if (prevStash?.defaultModel) {
        blocks[curDmIdx] = { key: "defaultModel", lines: [`defaultModel: ${yamlScalar(prevStash.defaultModel)}`] };
      } else {
        blocks.splice(curDmIdx, 1);
      }
    }
    nextStash = undefined;
  }

  return { yaml: renderYamlBlocks(blocks), nextStash };
}

// ── 4. Kimi Code (`~/.kimi-code/config.toml`) ────────────────────────────────────────────────────────────────────

export interface KimiStash {
  defaultModel?: string;
}

export function kimiTypeForFormat(format: ProviderApiFormat): string {
  switch (format) {
    case "anthropic-messages":
      return "anthropic";
    case "openai-responses":
      return "openai_responses";
    case "google-generative-ai":
      return "google-genai";
    case "openai-completions":
    default:
      return "openai";
  }
}

const KIMI_HEADER = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/u;
const KIMI_ASSIGN = /^\s*([A-Za-z0-9_\-."]+?)\s*=\s*(.*?)\s*$/u;
const KIMI_MANAGED_PREFIX = `${AA_MANAGED_PROVIDER_KEY}/`;

function unquoteTomlKeyPart(part: string): string {
  return part.trim().replace(/^"(.*)"$/u, "$1").replace(/^'(.*)'$/u, "$1");
}

function parseKimiTableName(raw: string): string {
  // Respect quoted segments containing dots/slashes: `[models."aa-active/gpt-4o"]`.
  const parts: string[] = [];
  let buf = "";
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      buf += ch;
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      buf += ch;
    } else if (ch === "." && !inDouble && !inSingle) {
      parts.push(unquoteTomlKeyPart(buf));
      buf = "";
    } else {
      buf += ch;
    }
  }
  if (buf.length > 0) parts.push(unquoteTomlKeyPart(buf));
  return parts.join(".");
}

function unquoteTomlScalar(raw: string): string | undefined {
  const dbl = /^"((?:[^"\\]|\\.)*)"/u.exec(raw.trim());
  if (dbl) {
    try {
      return JSON.parse(`"${dbl[1]}"`) as string;
    } catch {
      return undefined;
    }
  }
  const sgl = /^'([^']*)'/u.exec(raw.trim());
  return sgl ? sgl[1] : undefined;
}

export function patchKimiConfigToml(
  existingText: string,
  target: ActiveProviderPayload | undefined,
  prevStash: KimiStash | undefined,
): { toml: string; nextStash: KimiStash | undefined } {
  const lines = existingText ? existingText.split(/\r?\n/u) : [];
  const topLines: string[] = [];
  const sections: Array<{ name: string; headerLine: string; bodyLines: string[] }> = [];
  let current: { name: string; headerLine: string; bodyLines: string[] } | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const header = KIMI_HEADER.exec(line);
    if (header && !trimmed.startsWith("[[")) {
      current = { name: parseKimiTableName(header[1]!), headerLine: line, bodyLines: [] };
      sections.push(current);
      continue;
    }
    if (current) current.bodyLines.push(line);
    else topLines.push(line);
  }

  let currentDefault: string | undefined;
  const filteredTop: string[] = [];
  for (const line of topLines) {
    const assign = !line.trim().startsWith("#") ? KIMI_ASSIGN.exec(line) : null;
    if (assign && unquoteTomlKeyPart(assign[1]!) === "default_model") {
      currentDefault = unquoteTomlScalar(assign[2]!);
      continue;
    }
    filteredTop.push(line);
  }

  const keptSections = sections.filter(
    (sec) => sec.name !== `providers.${AA_MANAGED_PROVIDER_KEY}` && !sec.name.startsWith(`models.${KIMI_MANAGED_PREFIX}`),
  );

  let nextStash = prevStash;

  if (target) {
    if (currentDefault && !currentDefault.startsWith(KIMI_MANAGED_PREFIX)) {
      nextStash = { defaultModel: currentDefault };
    } else if (!currentDefault && prevStash === undefined) {
      nextStash = {};
    }

    const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
    if (modelIds[0]) {
      let insertAt = filteredTop.length;
      while (insertAt > 0 && filteredTop[insertAt - 1]!.trim() === "") insertAt--;
      filteredTop.splice(insertAt, 0, `default_model = ${JSON.stringify(`${KIMI_MANAGED_PREFIX}${modelIds[0]}`)}`);
    }

    keptSections.push({
      name: `providers.${AA_MANAGED_PROVIDER_KEY}`,
      headerLine: `[providers.${AA_MANAGED_PROVIDER_KEY}]`,
      bodyLines: [
        `type = ${JSON.stringify(kimiTypeForFormat(target.apiFormat))}`,
        `base_url = ${JSON.stringify(target.baseUrl)}`,
        `api_key = ${JSON.stringify(target.apiKey)}`,
      ],
    });

    for (const modelId of modelIds) {
      const alias = `${KIMI_MANAGED_PREFIX}${modelId}`;
      keptSections.push({
        name: `models.${alias}`,
        headerLine: `[models.${JSON.stringify(alias)}]`,
        bodyLines: [
          `provider = ${JSON.stringify(AA_MANAGED_PROVIDER_KEY)}`,
          `model = ${JSON.stringify(modelId)}`,
          "max_context_size = 128000",
        ],
      });
    }
  } else {
    const restored =
      currentDefault && !currentDefault.startsWith(KIMI_MANAGED_PREFIX)
        ? currentDefault
        : prevStash?.defaultModel;
    if (restored) {
      let insertAt = filteredTop.length;
      while (insertAt > 0 && filteredTop[insertAt - 1]!.trim() === "") insertAt--;
      filteredTop.splice(insertAt, 0, `default_model = ${JSON.stringify(restored)}`);
    }
    nextStash = undefined;
  }

  const trimTrailing = (arr: readonly string[]) => {
    const out = [...arr];
    while (out.length > 0 && out[out.length - 1]!.trim() === "") out.pop();
    return out;
  };
  const blocks: string[] = [];
  const cleanTop = trimTrailing(filteredTop);
  if (cleanTop.length > 0) blocks.push(cleanTop.join("\n"));
  for (const sec of keptSections) {
    const body = trimTrailing(sec.bodyLines);
    blocks.push(body.length > 0 ? `${sec.headerLine}\n${body.join("\n")}` : sec.headerLine);
  }
  return {
    toml: blocks.length > 0 ? `${blocks.join("\n\n")}\n` : "",
    nextStash,
  };
}

// ── 5. Qwen Code (`~/.qwen/settings.json` + `~/.qwen/.env`) ─────────────────────────────────────────────────────

export interface QwenStash {
  selectedType?: string;
  modelName?: string;
  managedModels?: string[];
}

export function qwenProtoForFormat(format: ProviderApiFormat): "openai" | "anthropic" | "gemini" {
  if (format === "anthropic-messages") return "anthropic";
  if (format === "google-generative-ai") return "gemini";
  return "openai";
}

export function patchDotEnv(existingText: string, key: string, value: string | undefined): string {
  const lines = existingText ? existingText.split(/\r?\n/u) : [];
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const keyPrefix = new RegExp(`^\\s*(?:export\\s+)?${escapeRegExp(key)}\\s*=`, "u");
  const filtered = lines.filter((line) => !keyPrefix.test(line));
  if (value !== undefined) {
    filtered.push(`${key}=${JSON.stringify(value)}`);
  }
  while (filtered.length > 0 && filtered[filtered.length - 1]!.trim() === "") filtered.pop();
  return filtered.length > 0 ? `${filtered.join("\n")}\n` : "";
}

export function patchQwenLive(
  settingsDoc: Record<string, unknown>,
  envText: string,
  target: ActiveProviderPayload | undefined,
  prevStash: QwenStash | undefined,
): {
  settingsDoc: Record<string, unknown>;
  envText: string;
  nextStash: QwenStash | undefined;
} {
  const next: Record<string, unknown> = { ...settingsDoc };
  const providers: Record<string, unknown> = isRecord(next.modelProviders) ? { ...next.modelProviders } : {};
  const removedIds = new Set<string>(prevStash?.managedModels ?? []);

  for (const [protoKey, rawList] of Object.entries(providers)) {
    if (!Array.isArray(rawList)) continue;
    const kept = rawList.filter((item) => {
      if (isRecord(item) && item.envKey === AA_QWEN_API_KEY_ENV) {
        if (typeof item.id === "string") removedIds.add(item.id);
        return false;
      }
      return true;
    });
    if (kept.length > 0) providers[protoKey] = kept;
    else delete providers[protoKey];
  }

  const security: Record<string, unknown> = isRecord(next.security) ? { ...next.security } : {};
  const auth: Record<string, unknown> = isRecord(security.auth) ? { ...security.auth } : {};
  const modelBlock: Record<string, unknown> = isRecord(next.model) ? { ...next.model } : {};

  let nextStash = prevStash;
  let nextEnvText: string;

  if (target) {
    const prevModelName = typeof modelBlock.name === "string" ? modelBlock.name : undefined;
    const wasManaged = prevModelName !== undefined && removedIds.has(prevModelName);
    if (!wasManaged) {
      nextStash = {
        ...(typeof auth.selectedType === "string" ? { selectedType: auth.selectedType } : {}),
        ...(prevModelName ? { modelName: prevModelName } : {}),
      };
    }

    const proto = qwenProtoForFormat(target.apiFormat);
    const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
    const specById = new Map<string, ProviderModelSpec>();
    for (const spec of target.modelSpecs ?? []) {
      if (spec.id.trim()) specById.set(spec.id.trim(), spec);
    }
    const existingList = Array.isArray(providers[proto]) ? [...(providers[proto] as unknown[])] : [];
    for (const id of modelIds) {
      const spec = specById.get(id);
      existingList.push({
        id,
        name: spec?.name?.trim() || `${target.name} · ${id}`,
        baseUrl: target.baseUrl,
        envKey: AA_QWEN_API_KEY_ENV,
      });
    }
    providers[proto] = existingList;
    next.modelProviders = providers;

    auth.selectedType = proto;
    security.auth = auth;
    next.security = security;

    if (modelIds[0]) {
      modelBlock.name = modelIds[0];
      next.model = modelBlock;
    }
    nextStash = { ...(nextStash ?? {}), managedModels: modelIds };
    nextEnvText = patchDotEnv(envText, AA_QWEN_API_KEY_ENV, target.apiKey);
  } else {
    if (Object.keys(providers).length > 0) next.modelProviders = providers;
    else delete next.modelProviders;

    if (typeof modelBlock.name === "string" && removedIds.has(modelBlock.name)) {
      if (prevStash?.modelName) modelBlock.name = prevStash.modelName;
      else delete modelBlock.name;
      if (Object.keys(modelBlock).length > 0) next.model = modelBlock;
      else delete next.model;

      if (prevStash?.selectedType) auth.selectedType = prevStash.selectedType;
      else delete auth.selectedType;
      if (Object.keys(auth).length > 0) security.auth = auth;
      else delete security.auth;
      if (Object.keys(security).length > 0) next.security = security;
      else delete next.security;
    }
    nextStash = undefined;
    nextEnvText = patchDotEnv(envText, AA_QWEN_API_KEY_ENV, undefined);
  }

  return { settingsDoc: next, envText: nextEnvText, nextStash };
}

// ── 6. Goose (`~/.config/goose/custom_providers/aa-active.json` + `~/.config/goose/config.yaml`) ─────────────────

export interface GooseStash {
  provider?: string;
  model?: string;
}

export function buildGooseCustomProviderJson(target: ActiveProviderPayload): Record<string, unknown> {
  const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
  const engine = target.apiFormat === "anthropic-messages" ? "anthropic" : "openai";
  return {
    name: AA_MANAGED_PROVIDER_KEY,
    engine,
    display_name: target.name,
    description: `Managed by Agents Anywhere (${target.name})`,
    api_key_env: AA_GOOSE_API_KEY_ENV,
    base_url: target.baseUrl,
    models: modelIds.map((name) => ({ name, context_limit: 128000 })),
    supports_streaming: true,
  };
}

export function patchGooseConfigYaml(
  existingText: string,
  target: ActiveProviderPayload | undefined,
  prevStash: GooseStash | undefined,
): { yaml: string; nextStash: GooseStash | undefined } {
  const blocks = splitYamlTopBlocks(existingText);
  const readTop = (key: string): string | undefined => {
    const blk = blocks.find((b) => b.key === key);
    if (!blk) return undefined;
    const raw = new RegExp(`^${escapeRegExp(key)}:\\s*(.*)$`, "u").exec(blk.lines[0] ?? "")?.[1]?.trim();
    return raw ? unquoteYamlScalar(raw) : undefined;
  };
  const setTop = (key: string, value: string | undefined) => {
    const idx = blocks.findIndex((b) => b.key === key);
    if (value === undefined) {
      if (idx >= 0) blocks.splice(idx, 1);
      return;
    }
    const line = `${key}: ${yamlScalar(value)}`;
    if (idx >= 0) blocks[idx] = { key, lines: [line] };
    else blocks.push({ key, lines: [line] });
  };

  const curProvider = readTop("GOOSE_PROVIDER");
  const curModel = readTop("GOOSE_MODEL");
  let nextStash = prevStash;

  if (target) {
    if (curProvider !== AA_MANAGED_PROVIDER_KEY) {
      nextStash = {
        ...(curProvider ? { provider: curProvider } : {}),
        ...(curModel ? { model: curModel } : {}),
      };
    }
    const modelIds = target.models.length > 0 ? target.models : target.model ? [target.model] : [];
    setTop("GOOSE_PROVIDER", AA_MANAGED_PROVIDER_KEY);
    setTop("GOOSE_MODEL", modelIds[0]);
  } else {
    if (curProvider === AA_MANAGED_PROVIDER_KEY) {
      setTop("GOOSE_PROVIDER", prevStash?.provider);
      setTop("GOOSE_MODEL", prevStash?.model);
    }
    nextStash = undefined;
  }

  return { yaml: renderYamlBlocks(blocks), nextStash };
}

// ── 7. Active process launch env (Copilot BYOK + Qwen/Goose env keys) ────────────────────────────────────────────

export function activeLaunchEnvForApp(
  app: CcSwitchApp,
  target: ActiveProviderPayload | undefined,
): Record<string, string> | undefined {
  if (!target) return undefined;
  if (app === "copilot") {
    return {
      COPILOT_PROVIDER_TYPE: target.apiFormat === "anthropic-messages" ? "anthropic" : "openai",
      COPILOT_PROVIDER_BASE_URL: target.baseUrl.replace(/\/+$/u, ""),
      COPILOT_PROVIDER_API_KEY: target.apiKey,
      ...(target.model ? { COPILOT_MODEL: target.model } : {}),
    };
  }
  if (app === "qwen") {
    return {
      [AA_QWEN_API_KEY_ENV]: target.apiKey,
    };
  }
  if (app === "goose") {
    return {
      [AA_GOOSE_API_KEY_ENV]: target.apiKey,
      GOOSE_PROVIDER: AA_MANAGED_PROVIDER_KEY,
      ...(target.model ? { GOOSE_MODEL: target.model } : {}),
    };
  }
  return undefined;
}

// ── Utilities ────────────────────────────────────────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
