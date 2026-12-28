/**
 * Attach discovery for an already-running OpenCode service:
 * read `<XDG_STATE_HOME>/opencode/service.json`, enforce loopback-only endpoints,
 * probe `/api/info` with Basic auth, and gate on the minimum supported version.
 */

import { readFile as fsReadFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { asInt, asStr, isRecord, parseOcInfo, type OcInfo, type OcServiceRegistration } from "./types.js";
import { OpenCodeClient, type FetchLike } from "./http-client.js";

export const OPENCODE_MIN_VERSION = [2, 6, 0] as const;

export function compareSemver(version: string, min: readonly number[]): number {
  const core = version.trim().replace(/^v/iu, "").split(/[-+]/u)[0] ?? "";
  const parts = core.split(".").map((part) => {
    const n = Number.parseInt(part, 10);
    return Number.isFinite(n) ? n : 0;
  });
  const len = Math.max(parts.length, min.length);
  for (let i = 0; i < len; i += 1) {
    const a = parts[i] ?? 0;
    const b = min[i] ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

export function opencodeServiceJsonPath(env: NodeJS.ProcessEnv, homedir: string = os.homedir()): string {
  const stateHome =
    env.XDG_STATE_HOME?.trim() || path.join(env.HOME || env.USERPROFILE || homedir, ".local", "state");
  return path.join(stateHome, "opencode", "service.json");
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

/**
 * Validates a `service.json` registration. Anything non-loopback is rejected outright so the
 * Basic credential is never sent to a non-local endpoint.
 */
export function parseServiceRegistration(raw: unknown): OcServiceRegistration | null {
  if (!isRecord(raw)) return null;
  const urlText = asStr(raw.url).trim();
  if (!urlText) return null;
  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!isLoopbackHost(parsed.hostname)) return null;
  if (parsed.username || parsed.password) return null;
  const pid = asInt(raw.pid);
  if (pid === undefined || pid <= 0) return null;
  let version: string | undefined;
  if (raw.version !== undefined) {
    version = asStr(raw.version).trim();
    if (!version) return null;
  }
  return {
    ...(typeof raw.id === "string" && raw.id ? { id: raw.id } : {}),
    ...(version ? { version } : {}),
    url: urlText.replace(/\/+$/u, ""),
    pid,
    ...(typeof raw.password === "string" ? { password: raw.password } : {}),
  };
}

export interface AttachConnection {
  mode: "attached";
  baseUrl: string;
  password: string;
  version: string;
  pid: number;
  client: OpenCodeClient;
}

export interface AttachResolveOptions {
  env?: NodeJS.ProcessEnv;
  readFile?: (filePath: string) => Promise<string>;
  fetchImpl?: FetchLike;
  homedir?: string;
  now?: () => number;
  timeoutMs?: number;
  serviceJsonPath?: string;
}

const ATTACH_INFO_TIMEOUT_MS = 2_500;

/**
 * Attempts to attach to a live OpenCode service. Read-only: never writes or deletes service.json
 * and never signals the registered process. Returns `null` on any validation/probe failure.
 */
export async function resolveAttachConnection(opts: AttachResolveOptions = {}): Promise<AttachConnection | null> {
  const env = opts.env ?? process.env;
  const homedir = opts.homedir ?? os.homedir();
  const filePath = opts.serviceJsonPath ?? opencodeServiceJsonPath(env, homedir);
  const readFile = opts.readFile ?? ((p: string) => fsReadFile(p, "utf8"));

  let rawText: string;
  try {
    rawText = await readFile(filePath);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  const reg = parseServiceRegistration(parsed);
  if (!reg || !reg.version) return null;

  const password = reg.password ?? env.OPENCODE_PASSWORD ?? env.OPENCODE_SERVER_PASSWORD ?? "";
  const client = new OpenCodeClient({
    baseUrl: reg.url,
    password,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });

  let info: OcInfo;
  try {
    const rawInfo: unknown = await client.get<unknown>("/api/info", {
      timeoutMs: opts.timeoutMs ?? ATTACH_INFO_TIMEOUT_MS,
      retry: false,
    });
    const parsedInfo = parseOcInfo(rawInfo);
    if (!parsedInfo) return null;
    info = parsedInfo;
  } catch {
    // 404 (protocol mismatch), 401, network error, timeout, invalid JSON -> not attachable
    return null;
  }

  if (info.pid !== reg.pid || info.version !== reg.version) return null;
  if (compareSemver(info.version, OPENCODE_MIN_VERSION) < 0) return null;

  return {
    mode: "attached",
    baseUrl: reg.url,
    password,
    version: info.version,
    pid: reg.pid,
    client,
  };
}
