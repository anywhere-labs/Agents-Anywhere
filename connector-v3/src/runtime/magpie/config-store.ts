import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  AA_MAGPIE_PROVIDER_PREFIX,
  buildAaMagpieProviderId,
  MAGPIE_AGENT_PROFILES,
  MAGPIE_DEFAULT_ADDR,
  type MagpieProtocol,
} from "./constants.js";

/**
 * Atomic, lossless reader/writer for Magpie's `~/.config/magpie` state files.
 *
 * Key invariants:
 * - Preserves EVERY unknown top-level field in `providers.json` (`groups`, `searches`,
 *   `order`, `noAutoGroups`, etc.) and EVERY unknown field on existing providers.
 * - Never modifies or deletes non-AA providers (entries whose `id` does not start
 *   with `aa-`).
 * - Never returns raw API keys to callers over RPC (only `has_key` + 8-hex SHA-256
 *   fingerprint).
 * - Writes files atomically (temp file + rename, mode `0600`) so a running `magpie`
 *   gateway reading via `steady.ReadFile` never observes a half-written JSON file.
 */

export interface MagpieProviderKeyAccount {
  name?: string;
  key: string;
  off?: boolean;
  protocol?: MagpieProtocol;
  [extra: string]: unknown;
}

export interface RawMagpieProvider {
  id: string;
  name: string;
  preset?: string;
  key?: string;
  keyName?: string;
  keyProtocol?: MagpieProtocol;
  keys?: MagpieProviderKeyAccount[];
  chat?: string;
  responses?: string;
  anthropic?: string;
  gemini?: string;
  models?: string[];
  modelsURL?: string;
  off?: boolean;
  unlisted?: boolean;
  searches?: boolean;
  headers?: Record<string, string>;
  family?: string;
  catalog?: string;
  balanceURL?: string;
  balancePath?: string;
  balanceToken?: string;
  [extra: string]: unknown;
}

export interface RawMagpieProvidersFile {
  providers: RawMagpieProvider[];
  [extra: string]: unknown;
}

export interface MagpieProviderSummary {
  id: string;
  name: string;
  preset: string | null;
  managed_by_aa: boolean;
  has_key: boolean;
  key_fingerprint: string | null;
  protocols: MagpieProtocol[];
  endpoints: {
    chat: string | null;
    responses: string | null;
    anthropic: string | null;
    gemini: string | null;
  };
  models: string[];
  off: boolean;
  searches: boolean;
}

export interface SyncAaProviderEndpointInput {
  protocol: MagpieProtocol;
  base_url: string;
  api_key?: string | null;
}

export interface SyncAaProviderInput {
  /** AA cloud/local profile ID (e.g. `"tokens-anywhere"` or UUID). */
  source_provider_id: string;
  /** Optional explicit Magpie provider ID (must start with `aa-`). */
  magpie_provider_id?: string | null;
  name: string;
  /** Shared default API key (used when an endpoint doesn't specify its own key). */
  default_api_key?: string | null;
  endpoints: SyncAaProviderEndpointInput[];
  models?: string[];
  headers?: Record<string, string>;
  /** Set `searches: true` so Claude Code / Codex `web_search` stays on passthrough. */
  searches?: boolean;
  /** Optional models.dev catalog hint (e.g. `"anthropic, openai"`). */
  catalog?: string | null;
  off?: boolean;
}

export interface MagpieListeningInfo {
  addr?: string;
  url?: string;
  role?: string;
  pid?: number;
  version?: string;
  started?: string;
}

export interface MagpieAgentConfigProbe {
  agent_id: string;
  wired: boolean;
  active_model: string | null;
  active_provider_id: string | null;
}

/** Resolve Magpie's config directory (`$XDG_CONFIG_HOME/magpie` or `~/.config/magpie`). */
export function resolveMagpieConfigDir(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env ?? process.env;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) {
    return path.join(xdg, "magpie");
  }
  const homeDir = options.homeDir ?? os.homedir();
  return path.join(homeDir, ".config", "magpie");
}

export function resolveMagpieGatewayAddr(options: {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  overrideAddr?: string;
} = {}): string {
  const explicit = options.overrideAddr?.trim() || (options.env ?? process.env).MAGPIE_ADDR?.trim();
  if (explicit) return explicit;

  const configDir = options.configDir ?? resolveMagpieConfigDir({ env: options.env });
  const listening = readMagpieListeningFile(configDir);
  if (listening?.addr && listening.addr.trim()) {
    return normalizeLoopbackAddr(listening.addr.trim());
  }
  const settingsPort = readMagpieSettingsPort(configDir);
  if (settingsPort) {
    return `127.0.0.1:${settingsPort}`;
  }
  return MAGPIE_DEFAULT_ADDR;
}

function normalizeLoopbackAddr(addr: string): string {
  if (addr.startsWith("0.0.0.0:")) {
    return `127.0.0.1:${addr.slice("0.0.0.0:".length)}`;
  }
  if (addr.startsWith("[::]:")) {
    return `127.0.0.1:${addr.slice("[::]:".length)}`;
  }
  if (addr.startsWith(":")) {
    return `127.0.0.1${addr}`;
  }
  return addr;
}

export function addrToHttpBaseUrl(addr: string): string {
  const trimmed = addr.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/\/+$/, "");
  }
  return `http://${normalizeLoopbackAddr(trimmed)}`;
}

export function readMagpieListeningFile(configDir: string): MagpieListeningInfo | null {
  try {
    const raw = fs.readFileSync(path.join(configDir, "gateway.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as MagpieListeningInfo;
  } catch {
    return null;
  }
}

export function readMagpieSettingsPort(configDir: string): number | null {
  try {
    const raw = fs.readFileSync(path.join(configDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const port = parsed.port;
    if (typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535) {
      return port;
    }
    return null;
  } catch {
    return null;
  }
}

export function hasExistingMagpieSettings(configDir: string): boolean {
  return fs.existsSync(path.join(configDir, "settings.json"));
}

/** First 8 hex characters of SHA-256 of an API key (never the raw secret). */
export function fingerprintApiKey(key: string | null | undefined): string | null {
  const trimmed = key?.trim();
  if (!trimmed) return null;
  return crypto.createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 8);
}

/** Normalize base URL according to Magpie's `provider.go` conventions. */
export function normalizeMagpieEndpointUrl(protocol: MagpieProtocol, rawUrl: string): string {
  let u = rawUrl.trim().replace(/\/+$/, "");
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) {
    u = `https://${u}`;
  }
  if (protocol === "anthropic") {
    u = u.replace(/\/v1\/messages$/i, "").replace(/\/v1$/i, "");
  } else if (protocol === "chat") {
    u = u.replace(/\/chat\/completions$/i, "");
  } else if (protocol === "responses") {
    u = u.replace(/\/responses$/i, "");
  }
  return u.replace(/\/+$/, "");
}

export function summarizeRawMagpieProvider(raw: RawMagpieProvider): MagpieProviderSummary {
  const protocols: MagpieProtocol[] = [];
  if (typeof raw.chat === "string" && raw.chat.trim()) protocols.push("chat");
  if (typeof raw.responses === "string" && raw.responses.trim()) protocols.push("responses");
  if (typeof raw.anthropic === "string" && raw.anthropic.trim()) protocols.push("anthropic");
  if (typeof raw.gemini === "string" && raw.gemini.trim()) protocols.push("gemini");

  const primaryKey = typeof raw.key === "string" ? raw.key.trim() : "";
  const activeExtraKeys = Array.isArray(raw.keys)
    ? raw.keys.filter((k) => k && typeof k.key === "string" && k.key.trim() && !k.off)
    : [];
  const hasKey = Boolean(primaryKey || activeExtraKeys.length > 0);
  const fingerprintSource = primaryKey || activeExtraKeys[0]?.key || null;

  return {
    id: raw.id,
    name: raw.name || raw.id,
    preset: typeof raw.preset === "string" && raw.preset.trim() ? raw.preset.trim() : null,
    managed_by_aa: raw.id.startsWith(AA_MAGPIE_PROVIDER_PREFIX),
    has_key: hasKey,
    key_fingerprint: fingerprintApiKey(fingerprintSource),
    protocols,
    endpoints: {
      chat: typeof raw.chat === "string" && raw.chat.trim() ? raw.chat.trim() : null,
      responses: typeof raw.responses === "string" && raw.responses.trim() ? raw.responses.trim() : null,
      anthropic: typeof raw.anthropic === "string" && raw.anthropic.trim() ? raw.anthropic.trim() : null,
      gemini: typeof raw.gemini === "string" && raw.gemini.trim() ? raw.gemini.trim() : null,
    },
    models: Array.isArray(raw.models) ? raw.models.filter((m): m is string => typeof m === "string" && m.length > 0) : [],
    off: Boolean(raw.off),
    searches: Boolean(raw.searches),
  };
}

export function readRawProvidersFile(configDir: string): RawMagpieProvidersFile {
  const filePath = path.join(configDir, "providers.json");
  if (!fs.existsSync(filePath)) {
    return { providers: [] };
  }
  const text = fs.readFileSync(filePath, "utf8").trim();
  if (!text) return { providers: [] };
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid Magpie providers.json at ${filePath}`);
  }
  const obj = parsed as Record<string, unknown>;
  const providers = Array.isArray(obj.providers) ? (obj.providers as RawMagpieProvider[]) : [];
  return { ...obj, providers };
}

export async function writeRawProvidersFileAtomic(configDir: string, data: RawMagpieProvidersFile): Promise<void> {
  await fsp.mkdir(configDir, { recursive: true });
  const filePath = path.join(configDir, "providers.json");
  const tempPath = path.join(configDir, `.providers-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  await fsp.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    if (process.platform !== "win32") {
      await fsp.chmod(tempPath, 0o600);
    }
    await fsp.rename(tempPath, filePath);
  } catch (err) {
    await fsp.rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Serializes per-configDir atomic mutations to `providers.json` inside this process.
 */
const writeLocks = new Map<string, Promise<unknown>>();
async function withProvidersWriteLock<T>(configDir: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(configDir);
  const prev = writeLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  writeLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (writeLocks.get(key) === next) {
      writeLocks.delete(key);
    }
  }
}

export function listMagpieProviders(configDir: string): MagpieProviderSummary[] {
  try {
    const file = readRawProvidersFile(configDir);
    return file.providers
      .filter((p): p is RawMagpieProvider => Boolean(p && typeof p.id === "string" && p.id.trim()))
      .map(summarizeRawMagpieProvider);
  } catch {
    return [];
  }
}

/**
 * Upserts an AA-owned provider entry (`aa-*`) into `~/.config/magpie/providers.json`.
 *
 * Key rules:
 * - Orders `responses` ahead of `chat` when separate per-protocol keys are configured so
 *   Magpie's `keyFit()` keeps Codex on native Responses passthrough.
 * - Preserves existing secret key when caller omits `default_api_key` and per-endpoint keys
 *   during metadata-only updates.
 * - Never touches non-AA providers or other top-level sections (`groups`, `order`, etc.).
 */
export async function upsertAaMagpieProvider(
  configDir: string,
  input: SyncAaProviderInput,
): Promise<MagpieProviderSummary> {
  const id = input.magpie_provider_id?.trim()
    ? buildAaMagpieProviderId(input.magpie_provider_id)
    : buildAaMagpieProviderId(input.source_provider_id);

  if (!id.startsWith(AA_MAGPIE_PROVIDER_PREFIX)) {
    throw new Error(`Refusing to write non-AA Magpie provider ID: ${id}`);
  }

  return withProvidersWriteLock(configDir, async () => {
    const file = readRawProvidersFile(configDir);
    const existingIndex = file.providers.findIndex((p) => p.id === id);
    const existing: RawMagpieProvider | undefined = existingIndex >= 0 ? file.providers[existingIndex] : undefined;

    const next: RawMagpieProvider = {
      ...(existing ?? {}),
      id,
      name: input.name.trim() || existing?.name || id,
    };

    // Update protocol base URLs from input endpoints (clearing any protocol no longer present).
    delete next.chat;
    delete next.responses;
    delete next.anthropic;
    delete next.gemini;

    const endpointKeyByProto = new Map<MagpieProtocol, string>();
    const defaultKey = input.default_api_key?.trim() || "";

    for (const ep of input.endpoints) {
      const normalized = normalizeMagpieEndpointUrl(ep.protocol, ep.base_url);
      if (!normalized) continue;
      next[ep.protocol] = normalized;
      const epKey = ep.api_key?.trim() || defaultKey;
      if (epKey) {
        endpointKeyByProto.set(ep.protocol, epKey);
      }
    }

    // Reconcile key / keys[] carefully without clobbering existing keys if omitted.
    const distinctKeys = new Set(endpointKeyByProto.values());
    if (distinctKeys.size === 1 && endpointKeyByProto.size > 0) {
      const onlyKey = Array.from(distinctKeys)[0]!;
      next.key = onlyKey;
      delete next.keyProtocol;
      delete next.keys;
    } else if (distinctKeys.size > 1) {
      // Order responses BEFORE chat so Codex keeps native Responses passthrough in Magpie `keyFit()`.
      const protoOrder: MagpieProtocol[] = ["responses", "anthropic", "chat", "gemini"];
      const orderedEntries: Array<[MagpieProtocol, string]> = [];
      for (const proto of protoOrder) {
        const k = endpointKeyByProto.get(proto);
        if (k) orderedEntries.push([proto, k]);
      }
      const first = orderedEntries[0];
      if (first) {
        next.key = first[1];
        next.keyProtocol = first[0];
        const rest: MagpieProviderKeyAccount[] = orderedEntries.slice(1).map(([proto, key]) => ({
          name: proto,
          key,
          protocol: proto,
        }));
        if (rest.length > 0) {
          next.keys = rest;
        } else {
          delete next.keys;
        }
      }
    } else if (defaultKey) {
      next.key = defaultKey;
      delete next.keyProtocol;
      delete next.keys;
    } else if (!existing?.key && (!existing?.keys || existing.keys.length === 0)) {
      // Explicit empty key only for keyless/local endpoints (e.g. Ollama).
      next.key = "";
    }

    if (input.models !== undefined) {
      const deduped = Array.from(new Set(input.models.map((m) => m.trim()).filter(Boolean)));
      if (deduped.length > 0) {
        next.models = deduped;
      } else {
        delete next.models;
      }
    }

    if (input.headers !== undefined) {
      const cleanHeaders = Object.fromEntries(
        Object.entries(input.headers)
          .map(([k, v]) => [k.trim(), v.trim()] as const)
          .filter(([k, v]) => k.length > 0 && v.length > 0),
      );
      if (Object.keys(cleanHeaders).length > 0) {
        next.headers = cleanHeaders;
      } else {
        delete next.headers;
      }
    }

    if (input.searches !== undefined) {
      if (input.searches) {
        next.searches = true;
      } else {
        delete next.searches;
      }
    } else if (id === "aa-tokens-anywhere" && next.searches === undefined) {
      next.searches = true;
    }

    if (input.catalog !== undefined) {
      if (input.catalog && input.catalog.trim()) {
        next.catalog = input.catalog.trim();
      } else {
        delete next.catalog;
      }
    }

    if (input.off !== undefined) {
      if (input.off) {
        next.off = true;
      } else {
        delete next.off;
      }
    }

    const updatedProviders = [...file.providers];
    if (existingIndex >= 0) {
      updatedProviders[existingIndex] = next;
    } else {
      updatedProviders.push(next);
    }

    await writeRawProvidersFileAtomic(configDir, { ...file, providers: updatedProviders });
    return summarizeRawMagpieProvider(next);
  });
}

/** Removes an AA-managed (`aa-*`) provider from `providers.json`. Refuses to touch user providers. */
export async function removeAaMagpieProvider(configDir: string, magpieProviderId: string): Promise<boolean> {
  const id = magpieProviderId.trim();
  if (!id.startsWith(AA_MAGPIE_PROVIDER_PREFIX)) {
    throw new Error(`Refusing to remove non-AA Magpie provider '${id}'`);
  }
  return withProvidersWriteLock(configDir, async () => {
    const file = readRawProvidersFile(configDir);
    const filtered = file.providers.filter((p) => p.id !== id);
    if (filtered.length === file.providers.length) {
      return false;
    }
    await writeRawProvidersFileAtomic(configDir, { ...file, providers: filtered });
    return true;
  });
}

// ── Read-only agent wiring detection ────────────────────────────────────────────────────────────

function safeReadText(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function safeReadJson(filePath: string): Record<string, unknown> | null {
  const text = safeReadText(filePath);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractProviderFromModelRef(modelRef: string | null): string | null {
  if (!modelRef) return null;
  const cleaned = modelRef
    .replace(/^custom_provider:magpie\//i, "")
    .replace(/^magpie\//i, "")
    .replace(/\[[^\]]+\]$/, "")
    .trim();
  const slash = cleaned.indexOf("/");
  if (slash <= 0) return null;
  return cleaned.slice(0, slash);
}

function cleanActiveModelRef(modelRef: string | null): string | null {
  if (!modelRef) return null;
  const cleaned = modelRef
    .replace(/^custom_provider:magpie\//i, "")
    .replace(/^magpie\//i, "")
    .replace(/\[[^\]]+\]$/, "")
    .trim();
  return cleaned || null;
}

/**
 * Fast, zero-subprocess read-only probe of native agent config files to detect
 * whether an agent is wired to Magpie (used on startup for auto-start decision
 * and in `agent-auth.ts` without spawning a CLI).
 */
export function probeAgentMagpieWiring(
  agentId: string,
  options: { homeDir?: string; env?: NodeJS.ProcessEnv; gatewayUrl?: string } = {},
): MagpieAgentConfigProbe {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, ".config");
  const gatewayBase = (options.gatewayUrl ?? addrToHttpBaseUrl(resolveMagpieGatewayAddr({ env }))).replace(/\/+$/, "");

  const empty: MagpieAgentConfigProbe = {
    agent_id: agentId,
    wired: false,
    active_model: null,
    active_provider_id: null,
  };

  if (agentId === "claude") {
    const settings = safeReadJson(path.join(homeDir, ".claude", "settings.json"));
    const cenv = settings?.env && typeof settings.env === "object" ? (settings.env as Record<string, unknown>) : null;
    if (!cenv) return empty;
    const baseUrl = typeof cenv.ANTHROPIC_BASE_URL === "string" ? cenv.ANTHROPIC_BASE_URL.trim().replace(/\/+$/, "") : "";
    const token = typeof cenv.ANTHROPIC_AUTH_TOKEN === "string" ? cenv.ANTHROPIC_AUTH_TOKEN.trim() : "";
    const wired = token === "magpie" || (baseUrl.length > 0 && baseUrl === gatewayBase);
    if (!wired) return empty;
    const rawModel =
      (typeof cenv.ANTHROPIC_MODEL === "string" && cenv.ANTHROPIC_MODEL) ||
      (typeof cenv.ANTHROPIC_DEFAULT_SONNET_MODEL === "string" && cenv.ANTHROPIC_DEFAULT_SONNET_MODEL) ||
      (typeof cenv.ANTHROPIC_DEFAULT_OPUS_MODEL === "string" && cenv.ANTHROPIC_DEFAULT_OPUS_MODEL) ||
      null;
    const model = cleanActiveModelRef(rawModel);
    return {
      agent_id: agentId,
      wired: true,
      active_model: model,
      active_provider_id: extractProviderFromModelRef(model),
    };
  }

  if (agentId === "codex") {
    const text = safeReadText(path.join(homeDir, ".codex", "config.toml"));
    if (!text) return empty;
    // Only inspect top-level keys before the first `[table]` header.
    const topSection = text.split(/^\s*\[/m)[0] ?? "";
    const providerMatch = /^\s*model_provider\s*=\s*"([^"]+)"/m.exec(topSection);
    const baseMatch = /^\s*openai_base_url\s*=\s*"([^"]+)"/m.exec(topSection);
    const modelMatch = /^\s*model\s*=\s*"([^"]+)"/m.exec(topSection);
    const wired =
      providerMatch?.[1] === "magpie" ||
      Boolean(baseMatch?.[1] && baseMatch[1].startsWith(`${gatewayBase}/`));
    if (!wired) return empty;
    const model = cleanActiveModelRef(modelMatch?.[1] ?? null);
    return {
      agent_id: agentId,
      wired: true,
      active_model: model,
      active_provider_id: extractProviderFromModelRef(model),
    };
  }

  if (agentId === "antigravity") {
    const settings = safeReadJson(path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"));
    const rawModel = typeof settings?.model === "string" ? settings.model : null;
    if (!rawModel || !rawModel.startsWith("magpie/")) return empty;
    const model = cleanActiveModelRef(rawModel);
    return {
      agent_id: agentId,
      wired: true,
      active_model: model,
      active_provider_id: extractProviderFromModelRef(model),
    };
  }

  if (agentId === "opencode") {
    const ocDir = env.OPENCODE_CONFIG_DIR?.trim() || path.join(xdgConfig, "opencode");
    for (const file of ["opencode.json", "opencode.jsonc", "config.json"]) {
      const text = safeReadText(path.join(ocDir, file));
      if (!text) continue;
      const match = /"model"\s*:\s*"(magpie\/[^"]+)"/.exec(text);
      if (match?.[1]) {
        const model = cleanActiveModelRef(match[1]);
        return {
          agent_id: agentId,
          wired: true,
          active_model: model,
          active_provider_id: extractProviderFromModelRef(model),
        };
      }
    }
    return empty;
  }

  if (agentId === "pi") {
    const piDir = env.PI_CODING_AGENT_DIR?.trim() || path.join(homeDir, ".pi", "agent");
    const settings = safeReadJson(path.join(piDir, "settings.json"));
    if (settings?.defaultProvider !== "magpie") return empty;
    const model = cleanActiveModelRef(typeof settings.defaultModel === "string" ? settings.defaultModel : null);
    return {
      agent_id: agentId,
      wired: true,
      active_model: model,
      active_provider_id: extractProviderFromModelRef(model),
    };
  }

  if (agentId === "minimax") {
    const mmDir = env.MINIMAX_DATA_DIR?.trim() || path.join(homeDir, ".minimax");
    const text = safeReadText(path.join(mmDir, "config.yaml"));
    if (!text) return empty;
    const match = /^\s*defaultModel\s*:\s*['"]?(custom_provider:magpie\/[^'"\s]+)['"]?/m.exec(text);
    if (!match?.[1]) return empty;
    const model = cleanActiveModelRef(match[1]);
    return {
      agent_id: agentId,
      wired: true,
      active_model: model,
      active_provider_id: extractProviderFromModelRef(model),
    };
  }

  if (agentId === "kimi") {
    const dirs = [
      env.KIMI_CODE_HOME?.trim(),
      path.join(homeDir, ".kimi-code"),
      env.KIMI_SHARE_DIR?.trim(),
      path.join(homeDir, ".kimi"),
    ].filter((d): d is string => Boolean(d));
    for (const dir of dirs) {
      const text = safeReadText(path.join(dir, "config.toml"));
      if (!text) continue;
      const match = /^\s*default_model\s*=\s*"(magpie\/[^"]+)"/m.exec(text);
      if (match?.[1]) {
        const model = cleanActiveModelRef(match[1]);
        return {
          agent_id: agentId,
          wired: true,
          active_model: model,
          active_provider_id: extractProviderFromModelRef(model),
        };
      }
    }
    return empty;
  }

  if (agentId === "qoder") {
    const qDir = env.QODER_CONFIG_DIR?.trim() || path.join(homeDir, ".qoder");
    const settings = safeReadJson(path.join(qDir, "settings.json"));
    const modelObj =
      settings?.model && typeof settings.model === "object" ? (settings.model as Record<string, unknown>) : null;
    const rawName = typeof modelObj?.name === "string" ? modelObj.name : null;
    if (!rawName || !rawName.startsWith("magpie/")) return empty;
    const model = cleanActiveModelRef(rawName);
    return {
      agent_id: agentId,
      wired: true,
      active_model: model,
      active_provider_id: extractProviderFromModelRef(model),
    };
  }

  if (agentId === "workbuddy") {
    const wbDir = env.WORKBUDDY_CONFIG_DIR?.trim() || path.join(homeDir, ".workbuddy");
    const text = safeReadText(path.join(wbDir, "models.json"));
    if (text && /"vendor"\s*:\s*"magpie"/.test(text)) {
      return { agent_id: agentId, wired: true, active_model: "magpie", active_provider_id: null };
    }
    return empty;
  }

  if (agentId === "dsh") {
    const dshHome = env.DSH_HOME?.trim() || path.join(homeDir, ".dsh");
    const profilesDir = path.join(dshHome, "profiles");
    try {
      for (const entry of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const patch = safeReadText(path.join(profilesDir, entry.name, "cordis.patch.yml"));
        if (patch && /provider:\s*magpie\b/.test(patch)) {
          const modelMatch = /model:\s*['"]?([^\s'"#]+)['"]?/.exec(patch);
          const model = cleanActiveModelRef(modelMatch?.[1] ?? null);
          return {
            agent_id: agentId,
            wired: true,
            active_model: model,
            active_provider_id: extractProviderFromModelRef(model),
          };
        }
      }
    } catch {
      // ignore missing profiles dir
    }
    return empty;
  }

  if (agentId === "codebuddy") {
    const cbDir = env.CODEBUDDY_CONFIG_DIR?.trim() || path.join(homeDir, ".codebuddy");
    for (const file of ["models.json", "settings.json"]) {
      const text = safeReadText(path.join(cbDir, file));
      if (text && (/"vendor"\s*:\s*"magpie"/.test(text) || text.includes(gatewayBase))) {
        return { agent_id: agentId, wired: true, active_model: null, active_provider_id: null };
      }
    }
    return empty;
  }

  if (agentId === "qwen") {
    const settings = safeReadJson(path.join(homeDir, ".qwen", "settings.json"));
    const text = settings ? JSON.stringify(settings) : "";
    if (text.includes(gatewayBase) || text.includes("magpie")) {
      const rawModel =
        typeof (settings?.model as Record<string, unknown> | undefined)?.name === "string"
          ? String((settings?.model as Record<string, unknown>).name)
          : null;
      const model = cleanActiveModelRef(rawModel);
      return {
        agent_id: agentId,
        wired: true,
        active_model: model,
        active_provider_id: extractProviderFromModelRef(model),
      };
    }
    return empty;
  }

  return empty;
}

/**
 * Parses `magpie ls` plain output (`NO_COLOR=1`) into a map of AA agent ID -> active model ref.
 * Complements `probeAgentMagpieWiring` for agents whose native file formats vary across versions.
 */
export function parseMagpieLsOutput(stdout: string): Map<string, { activeModel: string | null }> {
  const result = new Map<string, { activeModel: string | null }>();
  const lines = stdout.split(/\r?\n/);

  // Sort profiles by longest display name first so "Antigravity CLI" matches before "Antigravity".
  const matchers: Array<{ aaId: string; name: string }> = [];
  for (const profile of MAGPIE_AGENT_PROFILES) {
    for (const name of profile.lsNames) {
      matchers.push({ aaId: profile.aaId, name });
    }
  }
  matchers.sort((a, b) => b.name.length - a.name.length);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    for (const { aaId, name } of matchers) {
      if (!line.startsWith(`${name} `) && !line.startsWith(`${name}\t`)) continue;
      if (result.has(aaId)) break;
      const rest = line.slice(name.length).trim();
      const firstToken = rest.split(/\s+/)[0] ?? "";
      if (!firstToken || firstToken === "—" || firstToken === "-" || firstToken === "default") {
        result.set(aaId, { activeModel: null });
      } else {
        result.set(aaId, { activeModel: cleanActiveModelRef(firstToken) });
      }
      break;
    }
  }
  return result;
}
