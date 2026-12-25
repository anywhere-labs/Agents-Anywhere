/**
 * Thin MCP JSON-RPC client & shared Connector credential resolver for Orches CLI.
 *
 * Orches CLI does NOT reimplement any orchestration tool logic: it resolves either
 *   1. Cloud `/mcp` (reusing Connector's shared `full` account session to silently provision & cache
 *      a scoped `aamcp_...` OAuth 2.1 PKCE token in `<dataDir>/orches-mcp-auth.json`), or
 *   2. Local Connector MCP (`<dataDir>/local-mcp.json` -> `http://127.0.0.1:<port>/mcp`),
 * and forwards standard MCP JSON-RPC 2.0 calls (`initialize`, `tools/list`, `tools/call`).
 *
 * Single-writer safety: whenever a live `anywhere-cli serve` process is running, credentials are
 * obtained strictly via `LocalAdmin` MeshCall RPC (never opening `state.db` directly).
 */

import { createHash, randomBytes } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Mesh, Router } from "meshcall";

import { LocalAdminClient } from "../../generated/clients/index.js";
import { EXIT_ERROR } from "../common/caller.js";
import { canonicalizeServerUrl, writeAtomicFileSync } from "../common/paths.js";
import { CONNECTOR_VERSION } from "../common/version.js";
import { CloudClient, CloudHttpError } from "../host/cloud-client.js";
import { probeLocalAdminOverMesh } from "../host/connector-host.js";
import {
  MCP_PROTOCOL_VERSION,
  readLocalMcpDiscovery,
  type LocalMcpDiscovery,
} from "../runtime/mcp/local-mcp-server.js";
import type { LocalAdminAccessLevel } from "../services/local-admin-service.js";

export interface LocalAdminUser {
  id: string;
  email?: string;
  name?: string;
}
import { readLocalAdminDiscovery } from "../storage/lock.js";
import { StateDb } from "../storage/state-db.js";
import { assertNotWedged } from "./offline-ops.js";
import {
  ORCHES_CACHE_LOCK_SUFFIX,
  OrchesCacheLockError,
  withOrchesCacheLockSync,
} from "./orches-cache-lock.js";

export const ORCHES_MCP_AUTH_FILE = "orches-mcp-auth.json";
export const ORCHES_CONFIG_FILE = "orches-config.json";
export const ORCHES_CACHE_FILE = "orches-cache.json";
export const ORCHES_CACHE_LOCK_FILE = `${ORCHES_CACHE_FILE}${ORCHES_CACHE_LOCK_SUFFIX}`;
export const ORCHES_CACHE_VERSION = 2;
export const ORCHES_SESSION_CACHE_TTL_MS = 30 * 60_000;
export const ORCHES_LAST_LIST_TTL_MS = 15 * 60_000;
const MAX_CACHED_SESSIONS = 200;
export const EXIT_ORCHES_AUTH = 3;
export const EXIT_ORCHES_FORBIDDEN = 4;
export const EXIT_ORCHES_TIMEOUT = 124;
export const ALL_ORCHES_MCP_SCOPES = [
  "devices:read",
  "sessions:read",
  "sessions:write",
  "approvals:answer",
] as const;

export type OrchesMcpScope = (typeof ALL_ORCHES_MCP_SCOPES)[number];
export type OrchesTransportPreference = "auto" | "cloud" | "local";
export type OrchesResolvedMode = "cloud" | "local" | "direct";

const CACHE_MIN_VALIDITY_MS = 60_000;
const ACCESS_TOKEN_MIN_VALIDITY_SECONDS = 60;
const DEFAULT_HTTP_TIMEOUT_MS = 95_000;
const ORCHES_OAUTH_REDIRECT_URI = "https://agents-anywhere.local/orches-cli";

export class OrchesClientError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options: { exitCode?: number; hint?: string; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "OrchesClientError";
    this.code = code;
    this.exitCode = options.exitCode ?? EXIT_ERROR;
    if (options.hint !== undefined) this.hint = options.hint;
    if (options.details !== undefined) this.details = options.details;
  }
}

interface CachedOrchesMcpAuth {
  v: 1;
  server_url: string;
  user_id: string;
  scopes: string[];
  mcp_url: string;
  client_id: string;
  access_token: string;
  expires_at_ms: number;
  updated_at: string;
}

export interface OrchesEndpoint {
  mode: OrchesResolvedMode;
  url: string;
  token: string;
  server_url: string | null;
  user: LocalAdminUser | null;
  access_level: LocalAdminAccessLevel | null;
  connector_running: boolean;
  local_mcp_available: boolean;
  local_mcp_url: string | null;
  device_id: string | null;
  scopes: string[];
}

export interface OrchesResolveOptions {
  dataDir: string;
  preference?: OrchesTransportPreference;
  endpointOverride?: string;
  tokenOverride?: string;
  scopes?: readonly string[];
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** Skip cached `orches-mcp-auth.json` and provision a fresh Cloud MCP token. */
  forceRefreshMcpToken?: boolean;
}

export interface OrchesStatusSnapshot {
  mode: OrchesResolvedMode | "unconfigured";
  ready: boolean;
  endpoint: string | null;
  data_dir: string;
  connector_running: boolean;
  logged_in: boolean;
  server_url: string | null;
  user: LocalAdminUser | null;
  access_level: LocalAdminAccessLevel | null;
  local_mcp_available: boolean;
  local_mcp_url: string | null;
  device_id: string | null;
  scopes: string[];
  tool_count?: number;
  server_info?: { name?: string; version?: string };
  warning?: string;
  hint?: string;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  annotations?: Record<string, unknown>;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallOutput {
  mode: OrchesResolvedMode;
  tool: string;
  data: unknown;
  raw_text?: string;
}

function canonicalScopes(raw?: readonly string[], env?: NodeJS.ProcessEnv): string[] {
  const fromRaw = raw && raw.length > 0 ? [...raw] : [];
  const fromEnv =
    fromRaw.length === 0 && env?.ORCHES_MCP_SCOPES
      ? env.ORCHES_MCP_SCOPES.split(",").map((s) => s.trim()).filter(Boolean)
      : [];
  const chosen = fromRaw.length > 0 ? fromRaw : fromEnv.length > 0 ? fromEnv : [...ALL_ORCHES_MCP_SCOPES];
  const unique = [...new Set(chosen)].sort();
  if (unique.length === 0) return [...ALL_ORCHES_MCP_SCOPES].sort();
  return unique;
}

function cacheFilePath(dataDir: string): string {
  return path.join(dataDir, ORCHES_MCP_AUTH_FILE);
}

export interface OrchesCliConfig {
  v: 1;
  default_device?: string;
  oauth_clients?: Record<string, string>;
  updated_at?: string;
}

export function readOrchesConfig(dataDir: string): OrchesCliConfig {
  try {
    const raw = JSON.parse(readFileSync(path.join(dataDir, ORCHES_CONFIG_FILE), "utf8")) as Partial<OrchesCliConfig>;
    if (raw && raw.v === 1) {
      const oauthClients: Record<string, string> = {};
      if (raw.oauth_clients && typeof raw.oauth_clients === "object") {
        for (const [k, v] of Object.entries(raw.oauth_clients)) {
          if (typeof k === "string" && typeof v === "string" && k.trim() && v.trim()) {
            oauthClients[k.trim()] = v.trim();
          }
        }
      }
      return {
        v: 1,
        ...(typeof raw.default_device === "string" && raw.default_device.trim()
          ? { default_device: raw.default_device.trim() }
          : {}),
        ...(Object.keys(oauthClients).length > 0 ? { oauth_clients: oauthClients } : {}),
        ...(typeof raw.updated_at === "string" ? { updated_at: raw.updated_at } : {}),
      };
    }
  } catch {
    // missing or corrupt config -> defaults
  }
  return { v: 1 };
}

export function writeOrchesConfig(
  dataDir: string,
  patch: { default_device?: string | null; oauth_client?: { serverUrl: string; clientId: string } },
): OrchesCliConfig {
  const current = readOrchesConfig(dataDir);
  const next: OrchesCliConfig = {
    v: 1,
    ...(current.default_device ? { default_device: current.default_device } : {}),
    ...(current.oauth_clients ? { oauth_clients: { ...current.oauth_clients } } : {}),
    updated_at: new Date().toISOString(),
  };
  if (patch.default_device === null || patch.default_device === "") {
    delete next.default_device;
  } else if (typeof patch.default_device === "string") {
    next.default_device = patch.default_device.trim();
  }
  if (patch.oauth_client) {
    const base = canonicalizeServerUrl(patch.oauth_client.serverUrl);
    const cid = patch.oauth_client.clientId.trim();
    if (base && cid) {
      next.oauth_clients = { ...(next.oauth_clients ?? {}), [base]: cid };
    }
  }
  writeAtomicFileSync(path.join(dataDir, ORCHES_CONFIG_FILE), `${JSON.stringify(next, null, 2)}\n`, 0o600);
  return next;
}

function getPersistedOAuthClientId(dataDir: string, serverUrl: string): string | null {
  const base = canonicalizeServerUrl(serverUrl);
  if (!base) return null;
  const cfg = readOrchesConfig(dataDir);
  if (cfg.oauth_clients?.[base]) return cfg.oauth_clients[base]!;
  const cached = readCachedMcpAuth(dataDir);
  if (cached && canonicalizeServerUrl(cached.server_url) === base && cached.client_id) {
    return cached.client_id;
  }
  return null;
}

function buildOrchesClientName(deviceName?: string | null): string {
  const raw = (deviceName?.trim() || os.hostname() || "").replace(/\.local$/i, "").trim();
  if (!raw) return "Orches CLI";
  return `Orches CLI (${raw.slice(0, 48)})`;
}

export function clearOrchesMcpCache(dataDir: string): boolean {
  try {
    unlinkSync(cacheFilePath(dataDir));
    return true;
  } catch {
    return false;
  }
}

// ── Shared lookup cache (`orches-cache.json`, v2 composite-keyed schema shared with Go `orches-cli`) ─────────────

/** Canonical composite cache key for a (deviceId, sessionId) pair (shared with Go `orches-cli`). */
export function sessionCacheKey(deviceId: string, sessionId: string): string {
  return `${deviceId}\0${sessionId}`;
}

export interface CachedDeviceEntry {
  id: string;
  name: string;
  presence?: string;
  platform?: string;
}

export interface CachedSessionDevice {
  session_id?: string;
  device_id: string;
  device_name?: string;
  title?: string;
  agent?: string;
  handle?: string;
  updated_at_ms: number;
}

export interface CachedSessionRef {
  session_id: string;
  device_id: string;
  device_name?: string;
  title?: string;
  agent?: string;
  handle?: string;
  updated_at_ms: number;
}

export interface CachedListEntry {
  index: number;
  session_id: string;
  device_id: string;
  device_name?: string;
  title?: string;
  agent?: string;
  handle?: string;
}

export interface CachedSessionList {
  updated_at_ms: number;
  offset: number;
  items?: CachedListEntry[];
}

export interface OrchesLookupCache {
  v: 1 | 2;
  devices_mode?: string;
  devices_fetched_ms?: number;
  devices?: CachedDeviceEntry[];
  next_handle_seq?: number;
  sessions: Record<string, CachedSessionDevice>;
  last_session?: CachedSessionRef;
  last_list?: CachedSessionList;
}

export interface SessionCacheUpsert {
  sessionId: string;
  deviceId: string;
  deviceName?: string;
  title?: string;
  agent?: string;
}

function lookupCachePath(dataDir: string): string {
  return path.join(dataDir, ORCHES_CACHE_FILE);
}

function normalizeLookupSessions(
  rawSessions: Record<string, CachedSessionDevice>,
): Record<string, CachedSessionDevice> {
  const normalized: Record<string, CachedSessionDevice> = {};
  for (const [rawKey, rawEntry] of Object.entries(rawSessions)) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    let devId = typeof rawEntry.device_id === "string" ? rawEntry.device_id.trim() : "";
    let sid = typeof rawEntry.session_id === "string" ? rawEntry.session_id.trim() : "";
    const nulIdx = rawKey.indexOf("\0");
    if (nulIdx >= 0) {
      if (!devId) devId = rawKey.slice(0, nulIdx).trim();
      if (!sid) sid = rawKey.slice(nulIdx + 1).trim();
    } else if (!sid) {
      // Legacy v1 cache keyed by bare sessionId.
      sid = rawKey.trim();
    }
    if (!devId || !sid) continue;

    const entry: CachedSessionDevice = {
      session_id: sid,
      device_id: devId,
      ...(typeof rawEntry.device_name === "string" && rawEntry.device_name ? { device_name: rawEntry.device_name } : {}),
      ...(typeof rawEntry.title === "string" && rawEntry.title ? { title: rawEntry.title } : {}),
      ...(typeof rawEntry.agent === "string" && rawEntry.agent ? { agent: rawEntry.agent } : {}),
      ...(typeof rawEntry.handle === "string" && rawEntry.handle ? { handle: rawEntry.handle } : {}),
      updated_at_ms: typeof rawEntry.updated_at_ms === "number" ? rawEntry.updated_at_ms : 0,
    };

    const canonKey = sessionCacheKey(devId, sid);
    const prev = normalized[canonKey];
    if (prev) {
      const [newer, older] = entry.updated_at_ms >= prev.updated_at_ms ? [entry, prev] : [prev, entry];
      normalized[canonKey] = {
        ...newer,
        ...(!newer.handle && older.handle ? { handle: older.handle } : {}),
        ...(!newer.device_name && older.device_name ? { device_name: older.device_name } : {}),
        ...(!newer.title && older.title ? { title: older.title } : {}),
        ...(!newer.agent && older.agent ? { agent: older.agent } : {}),
      };
    } else {
      normalized[canonKey] = entry;
    }
  }
  return normalized;
}

export function readOrchesLookupCache(dataDir: string): OrchesLookupCache {
  try {
    const raw = JSON.parse(readFileSync(lookupCachePath(dataDir), "utf8")) as Partial<OrchesLookupCache>;
    if (raw && (raw.v === 1 || raw.v === ORCHES_CACHE_VERSION)) {
      const rawSessions =
        raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)
          ? (raw.sessions as Record<string, CachedSessionDevice>)
          : {};
      return {
        v: ORCHES_CACHE_VERSION,
        ...(typeof raw.devices_mode === "string" ? { devices_mode: raw.devices_mode } : {}),
        ...(typeof raw.devices_fetched_ms === "number" ? { devices_fetched_ms: raw.devices_fetched_ms } : {}),
        ...(Array.isArray(raw.devices) ? { devices: raw.devices } : {}),
        ...(typeof raw.next_handle_seq === "number" ? { next_handle_seq: raw.next_handle_seq } : {}),
        sessions: normalizeLookupSessions(rawSessions),
        ...(raw.last_session && typeof raw.last_session === "object" ? { last_session: raw.last_session } : {}),
        ...(raw.last_list && typeof raw.last_list === "object" ? { last_list: raw.last_list } : {}),
      };
    }
  } catch {
    // missing or corrupt cache -> start clean
  }
  return { v: ORCHES_CACHE_VERSION, sessions: {} };
}

function writeOrchesLookupCache(dataDir: string, cache: OrchesLookupCache): void {
  cache.v = ORCHES_CACHE_VERSION;
  writeAtomicFileSync(lookupCachePath(dataDir), JSON.stringify(cache), 0o600);
}

function parseHandleSeq(handle: string | undefined): number {
  if (!handle) return 0;
  const m = /^s([1-9][0-9]*)$/iu.exec(handle.trim());
  return m ? Number(m[1]) : 0;
}

function ensureNextHandleSeq(cache: OrchesLookupCache): void {
  let maxSeq = (cache.next_handle_seq ?? 1) - 1;
  for (const entry of Object.values(cache.sessions)) {
    const seq = parseHandleSeq(entry.handle);
    if (seq > maxSeq) maxSeq = seq;
  }
  if (cache.last_session) {
    const seq = parseHandleSeq(cache.last_session.handle);
    if (seq > maxSeq) maxSeq = seq;
  }
  if (cache.last_list?.items) {
    for (const item of cache.last_list.items) {
      const seq = parseHandleSeq(item.handle);
      if (seq > maxSeq) maxSeq = seq;
    }
  }
  if (maxSeq < 0) maxSeq = 0;
  cache.next_handle_seq = Math.max(1, maxSeq + 1);
}

function deviceNameFromCache(cache: OrchesLookupCache, deviceId: string): string {
  const hit = cache.devices?.find((d) => d.id === deviceId);
  return hit?.name ?? "";
}

function handleUsedByOtherSession(
  cache: OrchesLookupCache,
  selfKey: string,
  handle: string | undefined,
  now: number,
): boolean {
  const want = handle?.trim().toLowerCase();
  if (!want) return false;
  for (const [k, entry] of Object.entries(cache.sessions)) {
    if (k === selfKey) continue;
    if (now - entry.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) continue;
    if (entry.handle?.trim().toLowerCase() === want) return true;
  }
  return false;
}

function confirmedPersistedHandle(
  cache: OrchesLookupCache,
  deviceId: string,
  sessionId: string,
  now: number,
): string {
  const key = sessionCacheKey(deviceId, sessionId);
  const existing = cache.sessions[key];
  if (!existing || !existing.handle || now - existing.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) {
    return "";
  }
  if (handleUsedByOtherSession(cache, key, existing.handle, now)) {
    return "";
  }
  return existing.handle;
}

function upsertSessionIntoCache(
  cache: OrchesLookupCache,
  item: SessionCacheUpsert,
  now: number,
): CachedSessionDevice {
  const key = sessionCacheKey(item.deviceId, item.sessionId);
  const existing = cache.sessions[key];
  const deviceId = item.deviceId;
  const deviceName = item.deviceName || existing?.device_name || (deviceId ? deviceNameFromCache(cache, deviceId) : "");
  const title = item.title || existing?.title || "";
  const agent = item.agent || existing?.agent || "";
  let handle = existing?.handle || "";
  if (!handle || handleUsedByOtherSession(cache, key, handle, now)) {
    ensureNextHandleSeq(cache);
    handle = `s${cache.next_handle_seq}`;
    cache.next_handle_seq = (cache.next_handle_seq ?? 1) + 1;
  }
  const next: CachedSessionDevice = {
    session_id: item.sessionId,
    device_id: deviceId,
    ...(deviceName ? { device_name: deviceName } : {}),
    ...(title ? { title } : {}),
    ...(agent ? { agent } : {}),
    handle,
    updated_at_ms: now,
  };
  cache.sessions[key] = next;
  return next;
}

function pruneSessionsCache(cache: OrchesLookupCache, now: number): void {
  for (const [key, entry] of Object.entries(cache.sessions)) {
    if (now - entry.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) {
      delete cache.sessions[key];
    }
  }
  const entries = Object.entries(cache.sessions);
  if (entries.length > MAX_CACHED_SESSIONS) {
    entries.sort((a, b) => {
      if (b[1].updated_at_ms !== a[1].updated_at_ms) return b[1].updated_at_ms - a[1].updated_at_ms;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    const trimmed: Record<string, CachedSessionDevice> = {};
    for (const [key, entry] of entries.slice(0, MAX_CACHED_SESSIONS)) {
      trimmed[key] = entry;
    }
    if (cache.last_session?.device_id && cache.last_session?.session_id) {
      const lastKey = sessionCacheKey(cache.last_session.device_id, cache.last_session.session_id);
      if (cache.sessions[lastKey]) {
        trimmed[lastKey] = cache.sessions[lastKey]!;
      }
    }
    cache.sessions = trimmed;
  }
}

export function saveOrchesDevicesCache(
  dataDir: string,
  mode: string,
  devices: readonly CachedDeviceEntry[],
): void {
  try {
    withOrchesCacheLockSync(lookupCachePath(dataDir), (lock) => {
      const cache = readOrchesLookupCache(dataDir);
      cache.v = ORCHES_CACHE_VERSION;
      cache.devices_mode = mode;
      cache.devices_fetched_ms = Date.now();
      cache.devices = [...devices];
      if (!lock.stillOwned()) {
        throw new OrchesCacheLockError("lock_lost", "Lost Orches cache lock before commit");
      }
      writeOrchesLookupCache(dataDir, cache);
    });
  } catch {
    // best-effort local cache
  }
}

export function lookupCachedDeviceName(dataDir: string, deviceId: string): string {
  if (!deviceId) return "";
  return deviceNameFromCache(readOrchesLookupCache(dataDir), deviceId);
}

export function upsertOrchesSessionsCache(dataDir: string, items: readonly SessionCacheUpsert[]): string[] {
  if (items.length === 0) return [];
  const handles = items.map(() => "");
  const confirmed = items.map(() => "");
  try {
    withOrchesCacheLockSync(lookupCachePath(dataDir), (lock) => {
      const cache = readOrchesLookupCache(dataDir);
      cache.v = ORCHES_CACHE_VERSION;
      const now = Date.now();
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        if (!item.sessionId || !item.deviceId) {
          continue;
        }
        confirmed[i] = confirmedPersistedHandle(cache, item.deviceId, item.sessionId, now);
        const saved = upsertSessionIntoCache(cache, item, now);
        handles[i] = saved.handle ?? "";
      }
      pruneSessionsCache(cache, now);
      if (!lock.stillOwned()) {
        throw new OrchesCacheLockError("lock_lost", "Lost Orches cache lock before commit");
      }
      writeOrchesLookupCache(dataDir, cache);
    });
    return handles;
  } catch {
    // Persistence failed: never return an unconfirmed newly-allocated handle.
    return confirmed;
  }
}

export function recordOrchesSessionList(
  dataDir: string,
  offset: number,
  items: readonly SessionCacheUpsert[],
): string[] {
  const handles = items.map(() => "");
  const confirmed = items.map(() => "");
  try {
    withOrchesCacheLockSync(lookupCachePath(dataDir), (lock) => {
      const cache = readOrchesLookupCache(dataDir);
      cache.v = ORCHES_CACHE_VERSION;
      const now = Date.now();
      const listItems: CachedListEntry[] = [];
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i]!;
        if (!item.sessionId || !item.deviceId) {
          continue;
        }
        confirmed[i] = confirmedPersistedHandle(cache, item.deviceId, item.sessionId, now);
        const saved = upsertSessionIntoCache(cache, item, now);
        handles[i] = saved.handle ?? "";
        listItems.push({
          index: offset + i + 1,
          session_id: item.sessionId,
          device_id: saved.device_id,
          ...(saved.device_name ? { device_name: saved.device_name } : {}),
          ...(saved.title ? { title: saved.title } : {}),
          ...(saved.agent ? { agent: saved.agent } : {}),
          ...(saved.handle ? { handle: saved.handle } : {}),
        });
      }
      cache.last_list = { updated_at_ms: now, offset, items: listItems };
      pruneSessionsCache(cache, now);
      if (!lock.stillOwned()) {
        throw new OrchesCacheLockError("lock_lost", "Lost Orches cache lock before commit");
      }
      writeOrchesLookupCache(dataDir, cache);
    });
    return handles;
  } catch {
    // Persistence failed: never return an unconfirmed newly-allocated handle.
    return confirmed;
  }
}

export function recordOrchesLastSession(dataDir: string, item: SessionCacheUpsert): CachedSessionRef | null {
  if (!item.sessionId || !item.deviceId) return null;
  let fallbackRef: CachedSessionRef = {
    session_id: item.sessionId,
    device_id: item.deviceId,
    ...(item.deviceName ? { device_name: item.deviceName } : {}),
    ...(item.title ? { title: item.title } : {}),
    ...(item.agent ? { agent: item.agent } : {}),
    updated_at_ms: Date.now(),
  };
  try {
    return withOrchesCacheLockSync(lookupCachePath(dataDir), (lock) => {
      const cache = readOrchesLookupCache(dataDir);
      cache.v = ORCHES_CACHE_VERSION;
      const now = Date.now();
      const prevConfirmed = confirmedPersistedHandle(cache, item.deviceId, item.sessionId, now);
      const saved = upsertSessionIntoCache(cache, item, now);
      const ref: CachedSessionRef = {
        session_id: item.sessionId,
        device_id: saved.device_id,
        ...(saved.device_name ? { device_name: saved.device_name } : {}),
        ...(saved.title ? { title: saved.title } : {}),
        ...(saved.agent ? { agent: saved.agent } : {}),
        ...(saved.handle ? { handle: saved.handle } : {}),
        updated_at_ms: now,
      };
      fallbackRef = {
        session_id: item.sessionId,
        device_id: saved.device_id,
        ...(saved.device_name ? { device_name: saved.device_name } : {}),
        ...(saved.title ? { title: saved.title } : {}),
        ...(saved.agent ? { agent: saved.agent } : {}),
        ...(prevConfirmed ? { handle: prevConfirmed } : {}),
        updated_at_ms: now,
      };
      cache.last_session = ref;
      pruneSessionsCache(cache, now);
      if (!lock.stillOwned()) {
        throw new OrchesCacheLockError("lock_lost", "Lost Orches cache lock before commit");
      }
      writeOrchesLookupCache(dataDir, cache);
      return ref;
    });
  } catch {
    return fallbackRef;
  }
}

function cachedEntryToRef(cache: OrchesLookupCache, entry: CachedSessionDevice): CachedSessionRef {
  const devName = entry.device_name || deviceNameFromCache(cache, entry.device_id);
  return {
    session_id: entry.session_id ?? "",
    device_id: entry.device_id,
    ...(devName ? { device_name: devName } : {}),
    ...(entry.title ? { title: entry.title } : {}),
    ...(entry.agent ? { agent: entry.agent } : {}),
    ...(entry.handle ? { handle: entry.handle } : {}),
    updated_at_ms: entry.updated_at_ms,
  };
}

export function lookupCachedSessionOnDevice(
  dataDir: string,
  deviceId: string,
  sessionId: string,
): CachedSessionRef | null {
  if (!deviceId || !sessionId) return null;
  const cache = readOrchesLookupCache(dataDir);
  const entry = cache.sessions[sessionCacheKey(deviceId, sessionId)];
  if (!entry || !entry.device_id || !entry.session_id) return null;
  if (Date.now() - entry.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) return null;
  return cachedEntryToRef(cache, entry);
}

export function lookupCachedSessionsById(dataDir: string, sessionId: string): CachedSessionRef[] {
  if (!sessionId) return [];
  const cache = readOrchesLookupCache(dataDir);
  const now = Date.now();
  const matches: CachedSessionRef[] = [];
  for (const entry of Object.values(cache.sessions)) {
    if (!entry.device_id || entry.session_id !== sessionId) continue;
    if (now - entry.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) continue;
    matches.push(cachedEntryToRef(cache, entry));
  }
  matches.sort((a, b) => {
    if (b.updated_at_ms !== a.updated_at_ms) return b.updated_at_ms - a.updated_at_ms;
    return a.device_id < b.device_id ? -1 : a.device_id > b.device_id ? 1 : 0;
  });
  return matches;
}

export function lookupCachedSession(dataDir: string, sessionId: string): CachedSessionRef | null {
  const matches = lookupCachedSessionsById(dataDir, sessionId);
  return matches.length === 1 ? matches[0]! : null;
}

export function lookupSessionByHandle(dataDir: string, handle: string): CachedSessionRef | null {
  const want = handle.trim().toLowerCase();
  if (!want) return null;
  const cache = readOrchesLookupCache(dataDir);
  const now = Date.now();
  let bestKey = "";
  let best: CachedSessionDevice | null = null;
  for (const [key, entry] of Object.entries(cache.sessions)) {
    if (now - entry.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) continue;
    if (entry.handle?.trim().toLowerCase() === want && entry.device_id && entry.session_id) {
      if (
        !best ||
        entry.updated_at_ms > best.updated_at_ms ||
        (entry.updated_at_ms === best.updated_at_ms && key < bestKey)
      ) {
        bestKey = key;
        best = entry;
      }
    }
  }
  return best ? cachedEntryToRef(cache, best) : null;
}

export function lookupSessionByListIndex(dataDir: string, index: number): CachedSessionRef | null {
  if (!Number.isInteger(index) || index <= 0) return null;
  const cache = readOrchesLookupCache(dataDir);
  if (!cache.last_list || Date.now() - cache.last_list.updated_at_ms > ORCHES_LAST_LIST_TTL_MS) return null;
  const item = cache.last_list.items?.find((it) => it.index === index);
  if (!item || !item.session_id || !item.device_id) return null;
  const cached = cache.sessions[sessionCacheKey(item.device_id, item.session_id)];
  const devName = item.device_name || cached?.device_name || deviceNameFromCache(cache, item.device_id);
  const title = item.title || cached?.title;
  const agent = item.agent || cached?.agent;
  const handle = item.handle || cached?.handle;
  return {
    session_id: item.session_id,
    device_id: item.device_id,
    ...(devName ? { device_name: devName } : {}),
    ...(title ? { title } : {}),
    ...(agent ? { agent } : {}),
    ...(handle ? { handle } : {}),
    updated_at_ms: cache.last_list.updated_at_ms,
  };
}

export function lookupLastSession(dataDir: string): CachedSessionRef | null {
  const cache = readOrchesLookupCache(dataDir);
  const last = cache.last_session;
  if (!last || !last.session_id || !last.device_id) return null;
  if (Date.now() - last.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) return null;
  const cached = cache.sessions[sessionCacheKey(last.device_id, last.session_id)];
  const devName = last.device_name || cached?.device_name || deviceNameFromCache(cache, last.device_id);
  const title = last.title || cached?.title;
  const agent = last.agent || cached?.agent;
  const handle = last.handle || cached?.handle;
  return {
    session_id: last.session_id,
    device_id: last.device_id,
    ...(devName ? { device_name: devName } : {}),
    ...(title ? { title } : {}),
    ...(agent ? { agent } : {}),
    ...(handle ? { handle } : {}),
    updated_at_ms: last.updated_at_ms,
  };
}

export function listFreshCachedSessions(dataDir: string): CachedSessionRef[] {
  const cache = readOrchesLookupCache(dataDir);
  const now = Date.now();
  const out: CachedSessionRef[] = [];
  for (const entry of Object.values(cache.sessions)) {
    if (!entry.device_id || !entry.session_id || now - entry.updated_at_ms > ORCHES_SESSION_CACHE_TTL_MS) continue;
    out.push(cachedEntryToRef(cache, entry));
  }
  out.sort((a, b) => {
    if (b.updated_at_ms !== a.updated_at_ms) return b.updated_at_ms - a.updated_at_ms;
    if (a.device_id !== b.device_id) return a.device_id < b.device_id ? -1 : 1;
    return a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0;
  });
  return out;
}

function readCachedMcpAuth(dataDir: string): CachedOrchesMcpAuth | null {
  try {
    const raw = JSON.parse(readFileSync(cacheFilePath(dataDir), "utf8")) as Partial<CachedOrchesMcpAuth>;
    if (
      raw.v !== 1 ||
      typeof raw.server_url !== "string" ||
      typeof raw.user_id !== "string" ||
      !Array.isArray(raw.scopes) ||
      typeof raw.mcp_url !== "string" ||
      typeof raw.access_token !== "string" ||
      typeof raw.expires_at_ms !== "number"
    ) {
      return null;
    }
    return raw as CachedOrchesMcpAuth;
  } catch {
    return null;
  }
}

function writeCachedMcpAuth(dataDir: string, entry: CachedOrchesMcpAuth): void {
  writeAtomicFileSync(cacheFilePath(dataDir), `${JSON.stringify(entry, null, 2)}\n`, 0o600);
}

function scopesEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function base64Url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sha256Base64Url(input: string): string {
  return base64Url(createHash("sha256").update(input, "utf8").digest());
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function registerOrchesOAuthClient(params: {
  base: string;
  clientName: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const regRes = await fetchWithTimeout(params.fetchImpl, `${params.base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: params.clientName,
      redirect_uris: [ORCHES_OAUTH_REDIRECT_URI],
    }),
  });
  const regBody = (await regRes.json().catch(() => null)) as { client_id?: string; detail?: unknown } | null;
  if (!regRes.ok || !regBody?.client_id) {
    throw new OrchesClientError(
      "mcp_oauth_register_failed",
      `Failed to register Orches CLI OAuth client (HTTP ${regRes.status})`,
      { details: { status: regRes.status, body: regBody } },
    );
  }
  return regBody.client_id;
}

async function provisionCloudMcpToken(params: {
  serverUrl: string;
  userAccessToken: string;
  scopes: string[];
  fetchImpl: typeof fetch;
  existingClientId?: string | null;
  deviceName?: string | null;
}): Promise<{ accessToken: string; mcpUrl: string; clientId: string; expiresAtMs: number }> {
  const base = canonicalizeServerUrl(params.serverUrl);
  if (!base) {
    throw new OrchesClientError("invalid_server_url", "Connector profile is missing a valid server_url");
  }

  const clientName = buildOrchesClientName(params.deviceName);
  let clientId = params.existingClientId?.trim() || "";
  const reusedClient = Boolean(clientId);

  // 1. Dynamic client registration (only when no persisted client_id exists yet)
  if (!clientId) {
    clientId = await registerOrchesOAuthClient({ base, clientName, fetchImpl: params.fetchImpl });
  }

  // 2. PKCE authorization approval using Connector's shared `full` access token
  const verifier = base64Url(randomBytes(32));
  const challenge = sha256Base64Url(verifier);
  const authorize = async (cid: string) => {
    const res = await fetchWithTimeout(params.fetchImpl, `${base}/oauth/authorize`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${params.userAccessToken}`,
      },
      body: JSON.stringify({
        client_id: cid,
        redirect_uri: ORCHES_OAUTH_REDIRECT_URI,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scopes: params.scopes,
        device_ids: [],
      }),
    });
    const body = (await res.json().catch(() => null)) as {
      code?: string;
      detail?: unknown;
      error?: string;
    } | null;
    return { res, body };
  };

  let { res: authRes, body: authBody } = await authorize(clientId);
  if (reusedClient && (authRes.status === 400 || authRes.status === 404)) {
    clientId = await registerOrchesOAuthClient({ base, clientName, fetchImpl: params.fetchImpl });
    ({ res: authRes, body: authBody } = await authorize(clientId));
  }
  if (!authRes.ok || !authBody?.code) {
    const code = authRes.status === 401 ? "session_expired" : authRes.status === 403 ? "full_access_required" : "mcp_oauth_authorize_failed";
    const hint =
      authRes.status === 401 || authRes.status === 403
        ? "Run 'orches login' (or sign in via Agents Anywhere Desktop) to refresh full-access credentials."
        : undefined;
    throw new OrchesClientError(
      code,
      `Failed to authorize Orches CLI MCP session (HTTP ${authRes.status})`,
      {
        exitCode: authRes.status === 401 ? EXIT_ORCHES_AUTH : authRes.status === 403 ? EXIT_ORCHES_FORBIDDEN : EXIT_ERROR,
        ...(hint ? { hint } : {}),
        details: { status: authRes.status, body: authBody },
      },
    );
  }

  // 3. Exchange authorization code for scoped `aamcp_...` Bearer token
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code: authBody.code,
    redirect_uri: ORCHES_OAUTH_REDIRECT_URI,
    code_verifier: verifier,
  });
  const tokRes = await fetchWithTimeout(params.fetchImpl, `${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  });
  const tokBody = (await tokRes.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number;
    error?: string;
  } | null;
  if (!tokRes.ok || !tokBody?.access_token) {
    throw new OrchesClientError(
      "mcp_oauth_token_failed",
      `Failed to exchange Orches CLI MCP token (HTTP ${tokRes.status})`,
      { details: { status: tokRes.status, body: tokBody } },
    );
  }
  const expiresIn =
    typeof tokBody.expires_in === "number" && Number.isFinite(tokBody.expires_in) && tokBody.expires_in > 0
      ? tokBody.expires_in
      : 3600;

  return {
    accessToken: tokBody.access_token,
    mcpUrl: `${base}/mcp`,
    clientId,
    expiresAtMs: Date.now() + expiresIn * 1000,
  };
}

interface ConnectorAuthSnapshot {
  connectorRunning: boolean;
  loggedIn: boolean;
  serverUrl: string | null;
  user: LocalAdminUser | null;
  accessLevel: LocalAdminAccessLevel | null;
  deviceId: string | null;
  mode: "normal" | "encrypted" | null;
  allowMcp: boolean;
  mcpUrl: string | null;
  getFreshAccessToken: () => Promise<{ accessToken: string; serverUrl: string; userId: string; accessLevel: LocalAdminAccessLevel }>;
}

async function readConnectorAuthSnapshot(
  dataDir: string,
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv,
): Promise<ConnectorAuthSnapshot> {
  // 1. Live `serve` via LocalAdmin RPC (single-writer safe — never opens SQLite).
  const discovery = readLocalAdminDiscovery(dataDir);
  if (discovery) {
    const probe = await probeLocalAdminOverMesh(discovery, 1500);
    if (probe) {
      const mesh = await Mesh.connect(new Router(discovery.router_url), {
        token: discovery.admin_token,
        retry: false,
      });
      try {
        const localAdmin = new LocalAdminClient(mesh);
        const [st, auth] = await Promise.all([localAdmin.status(), localAdmin.auth_status()]);
        let cachedToken: { accessToken: string; serverUrl: string; userId: string; accessLevel: LocalAdminAccessLevel } | null = null;
        if (auth.logged_in && auth.access_level === "full") {
          try {
            const tok = await localAdmin.get_access_token(ACCESS_TOKEN_MIN_VALIDITY_SECONDS);
            cachedToken = {
              accessToken: tok.access_token,
              serverUrl: tok.server_url,
              userId: tok.user_id,
              accessLevel: tok.access_level,
            };
          } catch {
            // Defer error until cloud resolution actually needs the token (may fall back to local MCP).
          }
        }
        return {
          connectorRunning: true,
          loggedIn: auth.logged_in,
          serverUrl: auth.server_url ?? st.server_url,
          user: auth.user ?? st.user,
          accessLevel: auth.access_level,
          deviceId: st.device_id,
          mode: st.mode,
          allowMcp: st.allow_local_mcp ?? st.allow_mcp,
          mcpUrl: st.mcp_url,
          getFreshAccessToken: async () => {
            if (cachedToken) return cachedToken;
            // Reconnect briefly if we need to surface the exact LocalAdmin error.
            const mesh2 = await Mesh.connect(new Router(discovery.router_url), {
              token: discovery.admin_token,
              retry: false,
            });
            try {
              const tok = await new LocalAdminClient(mesh2).get_access_token(ACCESS_TOKEN_MIN_VALIDITY_SECONDS);
              return {
                accessToken: tok.access_token,
                serverUrl: tok.server_url,
                userId: tok.user_id,
                accessLevel: tok.access_level,
              };
            } finally {
              await mesh2.close().catch(() => undefined);
            }
          },
        };
      } finally {
        await mesh.close().catch(() => undefined);
      }
    }
  }

  // 2. Offline path: read Connector's shared `state.db`.
  const db = new StateDb(dataDir);
  try {
    const activeId = db.getActiveProfileId();
    const profile = activeId ? db.getProfile(activeId) : null;
    const binding = profile?.binding ?? null;
    const auth = profile?.auth ?? null;
    const allowMcp = db.getEffectiveAllowLocalMcp(binding);
    const user: LocalAdminUser | null = auth
      ? {
          id: profile!.userId,
          ...(auth.user.email ? { email: auth.user.email } : {}),
          ...(auth.user.name ? { name: auth.user.name } : {}),
        }
      : null;

    return {
      connectorRunning: false,
      loggedIn: Boolean(auth),
      serverUrl: profile?.serverUrl ?? null,
      user,
      accessLevel: auth?.accessLevel ?? null,
      deviceId: binding?.deviceId ?? null,
      mode: binding?.mode ?? null,
      allowMcp,
      mcpUrl: null,
      getFreshAccessToken: async () => {
        if (!profile || !auth) {
          throw new OrchesClientError(
            "not_authenticated",
            "No signed-in Connector account found.",
            { hint: "Run 'orches login --server <url>' or sign in via Agents Anywhere Desktop." },
          );
        }
        const expiresAtMs = auth.expiresAt ? Date.parse(auth.expiresAt) : NaN;
        const stillValid =
          !Number.isFinite(expiresAtMs) ||
          expiresAtMs - Date.now() > ACCESS_TOKEN_MIN_VALIDITY_SECONDS * 1000;
        if (stillValid) {
          return {
            accessToken: auth.accessToken,
            serverUrl: profile.serverUrl,
            userId: profile.userId,
            accessLevel: auth.accessLevel,
          };
        }
        if (!auth.refreshToken) {
          throw new OrchesClientError(
            "session_expired",
            "Saved Connector access token has expired and no refresh token is available.",
            { hint: "Run 'orches login' to sign in again." },
          );
        }
        await assertNotWedged({ dataDir, env, fetchImpl });
        const cloud = new CloudClient({ fetchImpl });
        let refreshed;
        try {
          refreshed = await cloud.refreshAccessToken(profile.serverUrl, auth.refreshToken, auth.accessLevel);
        } catch (err) {
          if (err instanceof CloudHttpError && err.isUnauthorized) {
            throw new OrchesClientError(
              "session_expired",
              "Saved Connector session expired and could not be refreshed.",
              { hint: "Run 'orches login' to sign in again." },
            );
          }
          throw err;
        }
        const writeDb = new StateDb(dataDir);
        try {
          writeDb.upsertProfileAuth(profile.profileId, profile.serverUrl, profile.userId, {
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken ?? auth.refreshToken,
            accessLevel: refreshed.accessLevel ?? auth.accessLevel,
            ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
            user: refreshed.user ?? auth.user,
          });
        } finally {
          writeDb.close();
        }
        return {
          accessToken: refreshed.accessToken,
          serverUrl: profile.serverUrl,
          userId: profile.userId,
          accessLevel: refreshed.accessLevel ?? auth.accessLevel,
        };
      },
    };
  } finally {
    db.close();
  }
}

function buildLocalEndpoint(
  localMcp: LocalMcpDiscovery,
  snap: ConnectorAuthSnapshot,
  scopes: string[],
): OrchesEndpoint {
  return {
    mode: "local",
    url: localMcp.url,
    token: localMcp.token,
    server_url: snap.serverUrl,
    user: snap.user,
    access_level: snap.accessLevel,
    connector_running: snap.connectorRunning,
    local_mcp_available: true,
    local_mcp_url: localMcp.url,
    device_id: localMcp.device_id || snap.deviceId,
    scopes,
  };
}

function localUnavailableError(snap: ConnectorAuthSnapshot): OrchesClientError {
  if (!snap.connectorRunning) {
    return new OrchesClientError(
      "local_mcp_unavailable",
      "Local Connector MCP is not running.",
      {
        exitCode: EXIT_ORCHES_AUTH,
        hint: "Start Agents Anywhere Desktop or run 'anywhere-cli serve', or sign in for Cloud mode via 'orches login'.",
      },
    );
  }
  if (!snap.allowMcp) {
    return new OrchesClientError(
      "local_mcp_disabled",
      "Local MCP is disabled in Connector settings.",
      {
        exitCode: EXIT_ORCHES_FORBIDDEN,
        hint: "Enable local MCP via 'anywhere-cli mcp on' or Device Settings -> External Tool Control.",
      },
    );
  }
  return new OrchesClientError(
    "local_mcp_unavailable",
    "Local Connector MCP discovery file (local-mcp.json) was not found.",
    {
      exitCode: EXIT_ORCHES_AUTH,
      hint: "Verify MCP is enabled ('anywhere-cli mcp on') and Connector is running.",
    },
  );
}

export async function resolveOrchesEndpoint(options: OrchesResolveOptions): Promise<OrchesEndpoint> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const scopes = canonicalScopes(options.scopes, env);

  const explicitEndpoint = options.endpointOverride?.trim() || env.ORCHES_MCP_URL?.trim();
  const explicitToken = options.tokenOverride?.trim() || env.ORCHES_MCP_TOKEN?.trim();
  if (explicitEndpoint) {
    if (!explicitToken) {
      throw new OrchesClientError(
        "missing_token",
        "Direct --endpoint / ORCHES_MCP_URL requires --token or ORCHES_MCP_TOKEN.",
      );
    }
    return {
      mode: "direct",
      url: explicitEndpoint,
      token: explicitToken,
      server_url: null,
      user: null,
      access_level: null,
      connector_running: false,
      local_mcp_available: false,
      local_mcp_url: null,
      device_id: null,
      scopes,
    };
  }

  const envPref = env.ORCHES_MODE?.trim().toLowerCase();
  const preference: OrchesTransportPreference =
    options.preference ??
    (envPref === "local" || envPref === "cloud" ? envPref : "auto");

  const snap = await readConnectorAuthSnapshot(options.dataDir, fetchImpl, env);
  const localMcp = readLocalMcpDiscovery(options.dataDir);

  if (preference === "local") {
    if (!localMcp) throw localUnavailableError(snap);
    return buildLocalEndpoint(localMcp, snap, scopes);
  }

  // Try Cloud `/mcp` when Connector holds a `full` user session.
  const canTryCloud = snap.loggedIn && snap.serverUrl && snap.accessLevel === "full";
  if (canTryCloud) {
    const serverBase = canonicalizeServerUrl(snap.serverUrl!);
    const userId = snap.user?.id ?? "";
    const cached = options.forceRefreshMcpToken ? null : readCachedMcpAuth(options.dataDir);
    if (
      cached &&
      canonicalizeServerUrl(cached.server_url) === serverBase &&
      cached.user_id === userId &&
      scopesEqual(cached.scopes, scopes) &&
      cached.expires_at_ms > Date.now() + CACHE_MIN_VALIDITY_MS
    ) {
      return {
        mode: "cloud",
        url: cached.mcp_url,
        token: cached.access_token,
        server_url: serverBase,
        user: snap.user,
        access_level: snap.accessLevel,
        connector_running: snap.connectorRunning,
        local_mcp_available: Boolean(localMcp),
        local_mcp_url: localMcp?.url ?? snap.mcpUrl,
        device_id: snap.deviceId,
        scopes,
      };
    }

    try {
      const fresh = await snap.getFreshAccessToken();
      if (fresh.accessLevel !== "full") {
        throw new OrchesClientError(
          "full_access_required",
          "Cloud orchestration requires full account access (current Connector session is device-only).",
          { hint: "Run 'orches login' (or sign in via Agents Anywhere Desktop) to upgrade credentials." },
        );
      }
      const existingClientId = getPersistedOAuthClientId(options.dataDir, fresh.serverUrl);
      const provisioned = await provisionCloudMcpToken({
        serverUrl: fresh.serverUrl,
        userAccessToken: fresh.accessToken,
        scopes,
        fetchImpl,
        existingClientId,
        deviceName: localMcp?.device_name ?? null,
      });
      writeOrchesConfig(options.dataDir, {
        oauth_client: { serverUrl: fresh.serverUrl, clientId: provisioned.clientId },
      });
      writeCachedMcpAuth(options.dataDir, {
        v: 1,
        server_url: canonicalizeServerUrl(fresh.serverUrl),
        user_id: fresh.userId,
        scopes,
        mcp_url: provisioned.mcpUrl,
        client_id: provisioned.clientId,
        access_token: provisioned.accessToken,
        expires_at_ms: provisioned.expiresAtMs,
        updated_at: new Date().toISOString(),
      });
      return {
        mode: "cloud",
        url: provisioned.mcpUrl,
        token: provisioned.accessToken,
        server_url: canonicalizeServerUrl(fresh.serverUrl),
        user: snap.user,
        access_level: fresh.accessLevel,
        connector_running: snap.connectorRunning,
        local_mcp_available: Boolean(localMcp),
        local_mcp_url: localMcp?.url ?? snap.mcpUrl,
        device_id: snap.deviceId,
        scopes,
      };
    } catch (err) {
      if (preference === "cloud") throw err;
      // In auto mode, gracefully fall back to Local MCP if cloud is unreachable (e.g. offline laptop).
      if (localMcp) {
        return buildLocalEndpoint(localMcp, snap, scopes);
      }
      throw err;
    }
  }

  // Cloud unavailable due to missing login or device-only tier.
  if (preference === "cloud") {
    if (snap.loggedIn && snap.accessLevel !== "full") {
      throw new OrchesClientError(
        "full_access_required",
        "Connector is signed in with device-only credentials; Cloud orchestration requires full access.",
        {
          exitCode: EXIT_ORCHES_AUTH,
          hint: "Run 'orches login' (which requests full access) or sign in via Agents Anywhere Desktop.",
        },
      );
    }
    throw new OrchesClientError(
      "not_authenticated",
      "Not signed in to Agents Anywhere.",
      {
        exitCode: EXIT_ORCHES_AUTH,
        hint: "Run 'orches login --server <url>' or sign in via Agents Anywhere Desktop.",
      },
    );
  }

  // Auto mode fallback to Local MCP.
  if (localMcp) {
    return buildLocalEndpoint(localMcp, snap, scopes);
  }

  if (snap.loggedIn && snap.accessLevel !== "full") {
    throw new OrchesClientError(
      "full_access_required",
      "Connector is signed in with device-only credentials and Local MCP is not running.",
      {
        exitCode: EXIT_ORCHES_AUTH,
        hint: "Run 'orches login' to unlock cross-device Cloud orchestration, or start 'anywhere-cli serve' with MCP enabled for local mode.",
      },
    );
  }

  throw new OrchesClientError(
    "not_authenticated",
    "Not signed in and no local Connector MCP server is running.",
    {
      exitCode: EXIT_ORCHES_AUTH,
      hint: "Run 'orches login --server <url>' or sign in via Agents Anywhere Desktop.",
    },
  );
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function parseMcpHttpBody(contentType: string, text: string): JsonRpcResponse {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new OrchesClientError("mcp_empty_response", "MCP server returned an empty response body");
  }
  if (contentType.includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
    // Parse Streamable HTTP SSE frames; pick the last JSON-RPC message carrying result or error.
    let lastMsg: JsonRpcResponse | null = null;
    for (const line of trimmed.split(/\r?\n/u)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponse;
        if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
          lastMsg = parsed;
        }
      } catch {
        // Ignore non-JSON keepalive frames
      }
    }
    if (lastMsg) return lastMsg;
    throw new OrchesClientError("mcp_invalid_sse", `Could not parse MCP SSE response: ${trimmed.slice(0, 200)}`);
  }
  try {
    return JSON.parse(trimmed) as JsonRpcResponse;
  } catch {
    throw new OrchesClientError("mcp_invalid_json", `MCP server returned invalid JSON: ${trimmed.slice(0, 200)}`);
  }
}

export class OrchesMcpClient {
  #options: OrchesResolveOptions;
  #fetchImpl: typeof fetch;
  #endpoint: OrchesEndpoint | null = null;
  #nextId = 1;

  constructor(options: OrchesResolveOptions) {
    this.#options = options;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async resolveEndpoint(forceRefresh = false): Promise<OrchesEndpoint> {
    if (!forceRefresh && this.#endpoint) return this.#endpoint;
    this.#endpoint = await resolveOrchesEndpoint({
      ...this.#options,
      forceRefreshMcpToken: forceRefresh,
    });
    return this.#endpoint;
  }

  async rpc(method: string, params: Record<string, unknown> = {}): Promise<{ endpoint: OrchesEndpoint; result: unknown }> {
    let endpoint = await this.resolveEndpoint(false);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const id = this.#nextId++;
      const res = await fetchWithTimeout(this.#fetchImpl, endpoint.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${endpoint.token}`,
          "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
      });

      if (res.status === 401 && attempt === 0 && endpoint.mode !== "direct") {
        // Cloud `aamcp_...` expired/revoked OR local MCP token rotated: re-resolve once and retry.
        if (endpoint.mode === "cloud") {
          clearOrchesMcpCache(this.#options.dataDir);
        }
        this.#endpoint = null;
        endpoint = await this.resolveEndpoint(true);
        continue;
      }

      const bodyText = await res.text();
      if (!res.ok) {
        let message = `MCP endpoint returned HTTP ${res.status}`;
        try {
          const errJson = JSON.parse(bodyText) as { error?: { message?: string } | string; detail?: string };
          if (typeof errJson.detail === "string") message = errJson.detail;
          else if (typeof errJson.error === "string") message = errJson.error;
          else if (errJson.error && typeof errJson.error.message === "string") message = errJson.error.message;
        } catch {
          if (bodyText.trim()) message = `${message}: ${bodyText.trim().slice(0, 200)}`;
        }
        throw new OrchesClientError(
          res.status === 401 ? "mcp_unauthorized" : res.status === 403 ? "mcp_forbidden" : `mcp_http_${res.status}`,
          message,
          { details: { status: res.status, mode: endpoint.mode } },
        );
      }

      const contentType = res.headers.get("content-type") ?? "";
      const parsed = parseMcpHttpBody(contentType, bodyText);
      if (parsed.error) {
        const rpcCode = parsed.error.code;
        const exitCode = rpcCode === -32003 ? EXIT_ORCHES_FORBIDDEN : EXIT_ERROR;
        throw new OrchesClientError(
          "mcp_rpc_error",
          parsed.error.message || `MCP RPC error ${rpcCode}`,
          {
            exitCode,
            details: {
              rpc_code: rpcCode,
              mode: endpoint.mode,
              ...(parsed.error.data !== undefined ? { data: parsed.error.data } : {}),
            },
          },
        );
      }
      return { endpoint, result: parsed.result };
    }

    throw new OrchesClientError("mcp_unauthorized", "MCP authentication failed after retry");
  }

  async initialize(): Promise<{
    endpoint: OrchesEndpoint;
    protocolVersion?: string;
    serverInfo?: { name?: string; version?: string };
    instructions?: string;
  }> {
    const { endpoint, result } = await this.rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "orches-cli", version: CONNECTOR_VERSION },
    });
    const rec = (result ?? {}) as Record<string, unknown>;
    return {
      endpoint,
      ...(typeof rec.protocolVersion === "string" ? { protocolVersion: rec.protocolVersion } : {}),
      ...(rec.serverInfo && typeof rec.serverInfo === "object"
        ? { serverInfo: rec.serverInfo as { name?: string; version?: string } }
        : {}),
      ...(typeof rec.instructions === "string" ? { instructions: rec.instructions } : {}),
    };
  }

  async listTools(): Promise<{ endpoint: OrchesEndpoint; tools: McpToolInfo[] }> {
    const { endpoint, result } = await this.rpc("tools/list", {});
    const rec = (result ?? {}) as { tools?: McpToolInfo[] };
    return { endpoint, tools: Array.isArray(rec.tools) ? rec.tools : [] };
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<McpToolCallOutput> {
    const { endpoint, result } = await this.rpc("tools/call", {
      name,
      arguments: args,
    });
    const rec = (result ?? {}) as {
      content?: Array<{ type?: string; text?: string }>;
      structuredContent?: unknown;
      isError?: boolean;
    };
    const textParts = Array.isArray(rec.content)
      ? rec.content
          .filter((item) => item && typeof item.text === "string")
          .map((item) => item.text as string)
      : [];
    const combinedText = textParts.join("\n");

    let parsedData: unknown = rec.structuredContent;
    if (parsedData === undefined) {
      if (combinedText) {
        try {
          parsedData = JSON.parse(combinedText);
        } catch {
          parsedData = combinedText;
        }
      } else {
        parsedData = rec;
      }
    }

    if (rec.isError) {
      const errMsg =
        typeof parsedData === "string"
          ? parsedData
          : typeof (parsedData as Record<string, unknown>)?.message === "string"
            ? String((parsedData as Record<string, unknown>).message)
            : combinedText || `Tool '${name}' failed`;
      const isForbidden = /read[- ]only|locked_by_other_writer|allow_mcp|encrypted|forbidden|scope/iu.test(errMsg);
      throw new OrchesClientError("mcp_tool_error", errMsg, {
        exitCode: isForbidden ? EXIT_ORCHES_FORBIDDEN : EXIT_ERROR,
        details: { tool: name, mode: endpoint.mode, payload: parsedData },
      });
    }

    return {
      mode: endpoint.mode,
      tool: name,
      data: parsedData,
      ...(combinedText ? { raw_text: combinedText } : {}),
    };
  }
}

export async function inspectOrchesStatus(
  options: OrchesResolveOptions & { probe?: boolean },
): Promise<OrchesStatusSnapshot> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const scopes = canonicalScopes(options.scopes, env);
  const shouldProbe = options.probe !== false;

  // Inspect local state without throwing so `orches status` always yields a complete diagnostic report.
  let snap: ConnectorAuthSnapshot | null = null;
  try {
    snap = await readConnectorAuthSnapshot(options.dataDir, fetchImpl, env);
  } catch {
    snap = null;
  }
  const localMcp = readLocalMcpDiscovery(options.dataDir);

  let endpoint: OrchesEndpoint | null = null;
  let resolveErr: OrchesClientError | null = null;
  try {
    endpoint = await resolveOrchesEndpoint(options);
  } catch (err) {
    resolveErr =
      err instanceof OrchesClientError
        ? err
        : new OrchesClientError("resolve_failed", err instanceof Error ? err.message : String(err));
  }

  if (!endpoint) {
    return {
      mode: "unconfigured",
      ready: false,
      endpoint: null,
      data_dir: options.dataDir,
      connector_running: snap?.connectorRunning ?? false,
      logged_in: snap?.loggedIn ?? false,
      server_url: snap?.serverUrl ?? null,
      user: snap?.user ?? null,
      access_level: snap?.accessLevel ?? null,
      local_mcp_available: Boolean(localMcp),
      local_mcp_url: localMcp?.url ?? snap?.mcpUrl ?? null,
      device_id: snap?.deviceId ?? null,
      scopes,
      warning: resolveErr?.message,
      ...(resolveErr?.hint ? { hint: resolveErr.hint } : {}),
    };
  }

  const base: OrchesStatusSnapshot = {
    mode: endpoint.mode,
    ready: true,
    endpoint: endpoint.url,
    data_dir: options.dataDir,
    connector_running: endpoint.connector_running,
    logged_in: snap?.loggedIn ?? endpoint.mode === "cloud",
    server_url: endpoint.server_url,
    user: endpoint.user,
    access_level: endpoint.access_level,
    local_mcp_available: endpoint.local_mcp_available,
    local_mcp_url: endpoint.local_mcp_url,
    device_id: endpoint.device_id,
    scopes: endpoint.scopes,
  };

  if (endpoint.mode === "local" && snap?.loggedIn && snap.accessLevel !== "full") {
    base.hint = "Using Local MCP (single machine). Run 'orches login' for cross-device Cloud orchestration.";
  }

  if (!shouldProbe) {
    return base;
  }

  try {
    const client = new OrchesMcpClient(options);
    const [init, tools] = await Promise.all([client.initialize(), client.listTools()]);
    base.tool_count = tools.tools.length;
    if (init.serverInfo) base.server_info = init.serverInfo;
    return base;
  } catch (err) {
    base.ready = false;
    base.warning = err instanceof Error ? err.message : String(err);
    if (err instanceof OrchesClientError && err.hint) {
      base.hint = err.hint;
    }
    return base;
  }
}
