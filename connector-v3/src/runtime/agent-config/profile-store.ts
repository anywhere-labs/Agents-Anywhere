/**
 * Device-local Model Profile store (`<dataDir>/agent-config/profiles.json`, mode `0600`).
 *
 * Used by both `anywhere-cli profile ...` (offline & online) and `aa.v3.Agents` RPCs.
 * Public read methods (`list`, `getSummary`) NEVER return plaintext API keys — only `has_key`,
 * `key_fingerprint`, and a short masked preview.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";

import {
  isRecord,
  keyFingerprint,
  maskApiKey,
  normalizeBaseUrl,
  readJsonObjectOrNull,
  writePrivateAtomic,
} from "./fs-utils.js";
import {
  AgentConfigError,
  isValidApiFormat,
  isValidReasoningEffort,
  type AgentModelSpec,
  type LocalProfileEndpointRecord,
  type LocalProfileRecord,
  type LocalProfileSummary,
  type UpsertLocalProfileInput,
} from "./types.js";

function slugifyId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  return slug || `profile-${randomUUID().slice(0, 8)}`;
}

function normalizeModelSpecs(raw: readonly AgentModelSpec[] | undefined): AgentModelSpec[] {
  const out: AgentModelSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw ?? []) {
    const id = item.id?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = item.name?.trim();
    const reasoning = isValidReasoningEffort(item.reasoning) ? item.reasoning : undefined;
    const format = isValidApiFormat(item.format) ? item.format : undefined;
    out.push({
      id,
      ...(name && name !== id ? { name } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(format !== undefined ? { format } : {}),
    });
  }
  return out;
}

export function toLocalProfileSummary(record: LocalProfileRecord): LocalProfileSummary {
  const defaultKey = record.defaultApiKey.trim();
  const endpoints = record.endpoints.map((ep) => {
    const effective = ep.apiKey?.trim() || defaultKey;
    return {
      format: ep.format,
      base_url: ep.baseUrl,
      has_key: effective.length > 0,
      key_fingerprint: keyFingerprint(effective),
      enabled: ep.enabled,
    };
  });
  const anyKey = defaultKey || record.endpoints.find((ep) => ep.apiKey?.trim())?.apiKey?.trim() || "";
  return {
    id: record.id,
    name: record.name,
    has_key: anyKey.length > 0,
    key_fingerprint: keyFingerprint(anyKey),
    key_preview: maskApiKey(anyKey),
    endpoints,
    models: record.models,
    updated_at: record.updatedAt,
  };
}

export class LocalProfileStore {
  readonly profilesPath: string;

  constructor(dataDir: string) {
    this.profilesPath = path.join(dataDir, "agent-config", "profiles.json");
  }

  #readAllRecords(): LocalProfileRecord[] {
    const raw = readJsonObjectOrNull(this.profilesPath);
    if (!raw || !Array.isArray(raw.profiles)) return [];
    const out: LocalProfileRecord[] = [];
    for (const item of raw.profiles) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string") continue;
      const endpoints: LocalProfileEndpointRecord[] = [];
      if (Array.isArray(item.endpoints)) {
        for (const ep of item.endpoints) {
          if (!isRecord(ep) || !isValidApiFormat(ep.format) || typeof ep.baseUrl !== "string") continue;
          const baseUrl = normalizeBaseUrl(ep.baseUrl);
          if (!baseUrl) continue;
          endpoints.push({
            format: ep.format,
            baseUrl,
            ...(typeof ep.apiKey === "string" && ep.apiKey.trim() ? { apiKey: ep.apiKey.trim() } : {}),
            enabled: ep.enabled !== false,
          });
        }
      }
      const models = Array.isArray(item.models)
        ? normalizeModelSpecs(item.models as AgentModelSpec[])
        : [];
      out.push({
        id: item.id,
        name: item.name,
        defaultApiKey: typeof item.defaultApiKey === "string" ? item.defaultApiKey : "",
        endpoints,
        models,
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date(0).toISOString(),
      });
    }
    return out;
  }

  #writeAllRecords(records: readonly LocalProfileRecord[]): void {
    writePrivateAtomic(
      this.profilesPath,
      `${JSON.stringify({ version: 1, profiles: records }, null, 2)}\n`,
    );
  }

  list(): LocalProfileSummary[] {
    return this.#readAllRecords().map(toLocalProfileSummary);
  }

  /** Resolves a profile by exact `id` or case-insensitive `name` (internal use only: includes secrets). */
  getRecord(idOrName: string): LocalProfileRecord | undefined {
    const needle = idOrName.trim();
    if (!needle) return undefined;
    const all = this.#readAllRecords();
    const byId = all.find((p) => p.id === needle);
    if (byId) return byId;
    const lower = needle.toLowerCase();
    return all.find((p) => p.id.toLowerCase() === lower || p.name.trim().toLowerCase() === lower);
  }

  getSummary(idOrName: string): LocalProfileSummary | undefined {
    const rec = this.getRecord(idOrName);
    return rec ? toLocalProfileSummary(rec) : undefined;
  }

  upsert(input: UpsertLocalProfileInput): LocalProfileSummary {
    const name = input.name.trim();
    if (!name) {
      throw new AgentConfigError("invalid_config", "Profile name is required");
    }
    const all = this.#readAllRecords();
    const existingIdx = input.id?.trim()
      ? all.findIndex((p) => p.id === input.id!.trim())
      : -1;
    const existing = existingIdx >= 0 ? all[existingIdx] : undefined;

    const id = existing
      ? existing.id
      : input.id?.trim() || this.#uniqueIdForName(name, all);

    const existingEpKeyByFormat = new Map<string, string>();
    for (const ep of existing?.endpoints ?? []) {
      if (ep.apiKey) existingEpKeyByFormat.set(ep.format, ep.apiKey);
    }

    const defaultApiKey =
      input.default_api_key !== undefined && input.default_api_key !== null
        ? input.default_api_key.trim()
        : (existing?.defaultApiKey ?? "");

    const endpoints: LocalProfileEndpointRecord[] = [];
    const seenFormats = new Set<string>();
    for (const ep of input.endpoints) {
      if (!isValidApiFormat(ep.format)) {
        throw new AgentConfigError("invalid_config", `Unsupported API format: ${String(ep.format)}`);
      }
      if (seenFormats.has(ep.format)) continue;
      seenFormats.add(ep.format);
      const baseUrl = normalizeBaseUrl(ep.base_url);
      if (!baseUrl || !/^https?:\/\//iu.test(baseUrl)) {
        throw new AgentConfigError("invalid_config", `Endpoint URL for ${ep.format} must start with http:// or https://`);
      }
      const explicitKey =
        ep.api_key !== undefined && ep.api_key !== null
          ? ep.api_key.trim()
          : existingEpKeyByFormat.get(ep.format);
      endpoints.push({
        format: ep.format,
        baseUrl,
        ...(explicitKey && explicitKey !== defaultApiKey ? { apiKey: explicitKey } : {}),
        enabled: ep.enabled !== false,
      });
    }

    if (endpoints.length === 0) {
      throw new AgentConfigError("invalid_config", "Profile requires at least one endpoint");
    }

    const hasAnyKey =
      defaultApiKey.length > 0 || endpoints.some((ep) => ep.enabled && Boolean(ep.apiKey?.trim()));
    if (!hasAnyKey) {
      throw new AgentConfigError("invalid_config", "Profile requires an API key");
    }

    const record: LocalProfileRecord = {
      id,
      name,
      defaultApiKey,
      endpoints,
      models: input.models !== undefined ? normalizeModelSpecs(input.models) : (existing?.models ?? []),
      updatedAt: new Date().toISOString(),
    };

    if (existingIdx >= 0) {
      all[existingIdx] = record;
    } else {
      all.push(record);
    }
    this.#writeAllRecords(all);
    return toLocalProfileSummary(record);
  }

  delete(idOrName: string): { removed: boolean; id: string | null } {
    const all = this.#readAllRecords();
    const target = this.getRecord(idOrName);
    if (!target) return { removed: false, id: null };
    const next = all.filter((p) => p.id !== target.id);
    this.#writeAllRecords(next);
    return { removed: true, id: target.id };
  }

  #uniqueIdForName(name: string, existing: readonly LocalProfileRecord[]): string {
    const base = slugifyId(name);
    const taken = new Set(existing.map((p) => p.id));
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i += 1) {
      const candidate = `${base}-${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 6)}`;
  }
}
