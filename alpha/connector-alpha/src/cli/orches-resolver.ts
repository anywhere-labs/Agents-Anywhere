/**
 * Smart device/session target resolution and multi-slice bounded session waiter for Orches CLI.
 */

import type { Writable } from "node:stream";

import {
  asRecord,
  BARE_ID_PREFIX_RE,
  COMPOSITE_SESSION_ID_RE,
  formatDeviceLabel,
  LIST_INDEX_RE,
  OrchesUsageError,
  SESSION_HANDLE_RE,
  UUID_RE,
} from "./orches-args.js";
import {
  listFreshCachedSessions,
  lookupCachedDeviceName,
  lookupCachedSessionOnDevice,
  lookupCachedSessionsById,
  lookupLastSession,
  lookupSessionByHandle,
  lookupSessionByListIndex,
  OrchesClientError,
  OrchesMcpClient,
  readOrchesConfig,
  saveOrchesDevicesCache,
  upsertOrchesSessionsCache,
  type CachedSessionRef,
  type SessionCacheUpsert,
} from "./orches-client.js";
import { shortSessionId } from "./orches-format.js";

export interface DeviceEntry {
  id: string;
  name: string;
  presence?: string;
  platform?: string;
}

export interface ResolvedSessionTarget {
  deviceId?: string;
  deviceName?: string;
  sessionId: string;
  title?: string;
  agent?: string;
  handle?: string;
  source?: string;
}

export function matchSessionsByPrefixOrTitle(
  ref: string,
  sessions: readonly CachedSessionRef[],
): { matches: CachedSessionRef[]; kind: string } {
  const lower = ref.toLowerCase();

  // 1. Exact full session ID match
  const exact = sessions.filter((s) => s.session_id === ref);
  if (exact.length > 0) return { matches: exact, kind: "exact_id" };

  // 2. Session ID prefix match (`agent:prefix` with >=4 chars after ':', or bare >=6-char prefix)
  const prefixMatches: CachedSessionRef[] = [];
  if (COMPOSITE_SESSION_ID_RE.test(ref)) {
    const colon = ref.indexOf(":");
    if (colon >= 0 && ref.length - (colon + 1) >= 4) {
      for (const s of sessions) {
        if (s.session_id.toLowerCase().startsWith(lower)) prefixMatches.push(s);
      }
    }
  } else if (!/\s/u.test(ref) && ref.length >= 6) {
    for (const s of sessions) {
      if (s.session_id.toLowerCase().startsWith(lower)) {
        prefixMatches.push(s);
        continue;
      }
      const colon = s.session_id.indexOf(":");
      if (colon >= 0 && s.session_id.slice(colon + 1).toLowerCase().startsWith(lower)) {
        prefixMatches.push(s);
      }
    }
  }
  if (prefixMatches.length > 0) return { matches: prefixMatches, kind: "prefix" };

  // 3. Exact case-insensitive title match
  const exactTitles = sessions.filter((s) => s.title && s.title.toLowerCase() === lower);
  if (exactTitles.length > 0) return { matches: exactTitles, kind: "title_exact" };

  // 4. Case-insensitive title substring match
  const subTitles = sessions.filter((s) => s.title && s.title.toLowerCase().includes(lower));
  if (subTitles.length > 0) return { matches: subTitles, kind: "title_substring" };

  return { matches: [], kind: "" };
}

export function ambiguousSessionError(
  ref: string,
  matches: readonly CachedSessionRef[],
  isWrite: boolean,
): OrchesUsageError {
  const lines = matches.slice(0, 8).map((m) => {
    const h = m.handle ? `[${m.handle}] ` : "";
    const title = m.title || "(untitled)";
    const dev = formatDeviceLabel(m.device_id, m.device_name);
    const displaySid = m.handle ? shortSessionId(m.session_id) : m.session_id;
    return `  ${h}"${title.length > 50 ? `${title.slice(0, 49)}…` : title}" (${displaySid}) on ${dev}`;
  });
  const verb = isWrite ? "is ambiguous for a write operation and matches" : "is ambiguous and matches";
  return new OrchesUsageError(
    `Session "${ref}" ${verb} ${matches.length} sessions:\n${lines.join("\n")}`,
    "Specify an exact short handle (e.g. s1), pass -d <device>, or use a more specific ID prefix.",
    "ambiguous_session",
  );
}

export class SmartResolver {
  #client: OrchesMcpClient;
  #dataDir: string;
  #env: NodeJS.ProcessEnv;
  #cachedDevices: DeviceEntry[] | null = null;

  constructor(client: OrchesMcpClient, dataDir: string, env: NodeJS.ProcessEnv) {
    this.#client = client;
    this.#dataDir = dataDir;
    this.#env = env;
  }

  async #listDevices(): Promise<DeviceEntry[]> {
    if (this.#cachedDevices) return this.#cachedDevices;
    const out = await this.#client.callTool("list_devices", { limit: 200 });
    const rec = asRecord(out.data);
    const list = Array.isArray(rec.devices) ? rec.devices.map(asRecord) : [];
    this.#cachedDevices = list
      .filter((d) => typeof d.id === "string")
      .map((d) => ({
        id: String(d.id),
        name: String(d.name ?? d.id),
        ...(typeof d.presence === "string" ? { presence: d.presence } : {}),
        ...(typeof d.platform === "string" ? { platform: d.platform } : {}),
      }));
    saveOrchesDevicesCache(this.#dataDir, out.mode, this.#cachedDevices);
    return this.#cachedDevices;
  }

  lookupDeviceName(deviceId: string | undefined): string {
    if (!deviceId) return "";
    const mem = this.#cachedDevices?.find((d) => d.id === deviceId);
    if (mem?.name) return mem.name;
    return lookupCachedDeviceName(this.#dataDir, deviceId);
  }

  async tryMatchKnownDevice(candidate: string): Promise<string | undefined> {
    const c = candidate.trim();
    if (!c || SESSION_HANDLE_RE.test(c) || LIST_INDEX_RE.test(c) || COMPOSITE_SESSION_ID_RE.test(c)) {
      return undefined;
    }
    if (UUID_RE.test(c)) return c;
    try {
      const devices = await this.#listDevices();
      const lower = c.toLowerCase();
      const exact = devices.find((d) => d.id === c || d.name.toLowerCase() === lower);
      return exact?.id;
    } catch {
      return undefined;
    }
  }

  isLikelySessionRef(token: string): boolean {
    const tok = token.trim();
    if (!tok) return false;
    if (SESSION_HANDLE_RE.test(tok) || LIST_INDEX_RE.test(tok) || COMPOSITE_SESSION_ID_RE.test(tok)) {
      return true;
    }
    const lower = tok.toLowerCase();
    for (const s of listFreshCachedSessions(this.#dataDir)) {
      if (s.session_id === tok) return true;
      if (s.title && s.title.toLowerCase() === lower) return true;
      if (BARE_ID_PREFIX_RE.test(tok)) {
        if (s.session_id.toLowerCase().startsWith(lower)) return true;
        const colon = s.session_id.indexOf(":");
        if (colon >= 0 && s.session_id.slice(colon + 1).toLowerCase().startsWith(lower)) return true;
      }
    }
    return false;
  }

  getSavedDefaultDevice(): string | undefined {
    const fromEnv = this.#env.ORCHES_DEVICE?.trim();
    if (fromEnv) return fromEnv;
    return readOrchesConfig(this.#dataDir).default_device;
  }

  /**
   * Resolves a human device name, ID prefix, explicit ID, or default device to a canonical `device_id`.
   * Returns `undefined` ONLY in local mode when no device was specified (Local MCP auto-targets local machine).
   */
  async resolveDevice(candidate?: string): Promise<string | undefined> {
    const endpoint = await this.#client.resolveEndpoint();
    const raw = candidate?.trim() || this.getSavedDefaultDevice();

    if (!raw) {
      if (endpoint.mode === "local") return endpoint.device_id ?? undefined;
      // Cloud mode with no device specified: auto-pick if exactly 1 online device exists.
      const devices = await this.#listDevices();
      const online = devices.filter((d) => d.presence === "online");
      if (online.length === 1) return online[0]!.id;
      if (devices.length === 1) return devices[0]!.id;
      const names = (online.length > 0 ? online : devices)
        .slice(0, 5)
        .map((d) => `${d.name} (${d.id})`)
        .join(", ");
      throw new OrchesUsageError(
        "Multiple devices available; specify <device> or -d <device>.",
        names
          ? `Available: ${names}. Set a default with 'orches use <name>'.`
          : "Run 'orches devices' to list authorized normal-mode devices.",
      );
    }

    // Fast path: full UUID avoids an extra `list_devices` roundtrip.
    if (UUID_RE.test(raw)) return raw;

    // Resolve name or ID prefix against `list_devices`.
    const devices = await this.#listDevices();
    if (devices.length === 0) return raw; // Let the target MCP tool emit its canonical error.

    const lower = raw.toLowerCase();
    const exactId = devices.find((d) => d.id === raw);
    if (exactId) return exactId.id;

    const exactName = devices.filter((d) => d.name.toLowerCase() === lower);
    if (exactName.length === 1) return exactName[0]!.id;

    const idPrefix = devices.filter((d) => d.id.toLowerCase().startsWith(lower));
    if (idPrefix.length === 1) return idPrefix[0]!.id;

    const nameSub = devices.filter((d) => d.name.toLowerCase().includes(lower));
    if (nameSub.length === 1) return nameSub[0]!.id;

    const ambiguous =
      exactName.length > 1 ? exactName : idPrefix.length > 1 ? idPrefix : nameSub.length > 1 ? nameSub : null;
    if (ambiguous) {
      const choices = ambiguous.map((d) => `${d.name} (${d.id})`).join(", ");
      throw new OrchesUsageError(`Ambiguous device "${raw}" matches multiple devices: ${choices}`);
    }

    // If in local mode and user passed a custom local id string, pass it through; otherwise give helpful list.
    if (endpoint.mode === "local") return raw;
    const avail = devices.slice(0, 6).map((d) => `${d.name} (${d.id})`).join(", ");
    throw new OrchesClientError("device_not_found", `No authorized normal-mode device matches "${raw}".`, {
      hint: avail ? `Available devices: ${avail}` : "Run 'orches devices' to inspect devices.",
    });
  }

  async #fetchLiveSessions(
    deviceId: string | undefined,
    query?: string,
  ): Promise<{ refs: CachedSessionRef[]; hasMore: boolean }> {
    const toolArgs: Record<string, unknown> = { limit: 50 };
    if (deviceId) toolArgs.device_ids = [deviceId];
    if (query) toolArgs.query = query;
    const out = await this.#client.callTool("list_sessions", toolArgs);
    const rec = asRecord(out.data);
    const rawItems = Array.isArray(rec.sessions) ? rec.sessions.map(asRecord) : [];
    const upserts: SessionCacheUpsert[] = [];
    for (const s of rawItems) {
      const sid = typeof s.id === "string" ? s.id : "";
      const devId = typeof s.device_id === "string" ? s.device_id : deviceId ?? "";
      if (!sid || !devId) continue;
      const devName =
        (typeof s.device_name === "string" && s.device_name) || this.lookupDeviceName(devId);
      const title = typeof s.title === "string" ? s.title : "";
      const agent =
        typeof s.agent === "string"
          ? s.agent
          : typeof asRecord(s.agent).id === "string"
            ? String(asRecord(s.agent).id)
            : "";
      upserts.push({
        sessionId: sid,
        deviceId: devId,
        ...(devName ? { deviceName: devName } : {}),
        ...(title ? { title } : {}),
        ...(agent ? { agent } : {}),
      });
    }
    const handles = upsertOrchesSessionsCache(this.#dataDir, upserts);
    const refs: CachedSessionRef[] = upserts.map((u, idx) => ({
      session_id: u.sessionId,
      device_id: u.deviceId,
      ...(u.deviceName ? { device_name: u.deviceName } : {}),
      ...(u.title ? { title: u.title } : {}),
      ...(u.agent ? { agent: u.agent } : {}),
      ...(handles[idx] ? { handle: handles[idx] } : {}),
      updated_at_ms: Date.now(),
    }));
    return { refs, hasMore: Boolean(rec.has_more) };
  }

  #toResolved(ref: CachedSessionRef, source: string): ResolvedSessionTarget {
    const devName = ref.device_name || this.lookupDeviceName(ref.device_id);
    return {
      deviceId: ref.device_id,
      ...(devName ? { deviceName: devName } : {}),
      sessionId: ref.session_id,
      ...(ref.title ? { title: ref.title } : {}),
      ...(ref.agent ? { agent: ref.agent } : {}),
      ...(ref.handle ? { handle: ref.handle } : {}),
      source,
    };
  }

  /**
   * Resolves `[device] [session]` supporting implicit last session, handles (`s1`),
   * list indices (`1`), exact IDs, ID prefixes, and titles, with strict write ambiguity checks.
   */
  async resolveSessionTarget(
    explicitDeviceFlag: string | undefined,
    arg1: string | undefined,
    arg2: string | undefined,
    isWrite = false,
  ): Promise<ResolvedSessionTarget> {
    let devArg: string | undefined;
    let rawRef: string | undefined;
    if (explicitDeviceFlag) {
      devArg = explicitDeviceFlag;
      rawRef = arg1;
    } else if (arg1 && arg2) {
      devArg = arg1;
      rawRef = arg2;
    } else {
      rawRef = arg1;
    }

    const explicitDevId = devArg ? await this.resolveDevice(devArg) : undefined;
    const explicitDevName = explicitDevId ? this.lookupDeviceName(explicitDevId) : "";
    const ref = rawRef?.trim() ?? "";

    // 1. Implicit last session
    if (!ref) {
      const last = lookupLastSession(this.#dataDir);
      if (!last) {
        throw new OrchesUsageError(
          "No recent session cached.",
          "Run 'orches sessions' or specify a session handle/index/ID (e.g. s1, 1, or <session_id>).",
        );
      }
      if (explicitDevId && last.device_id !== explicitDevId) {
        throw new OrchesUsageError(
          `Your last session (${last.handle || shortSessionId(last.session_id)}) is on ${formatDeviceLabel(last.device_id, last.device_name)}, not ${formatDeviceLabel(explicitDevId, explicitDevName)}.`,
          "Pass a session handle/ID on the target device or omit -d.",
        );
      }
      return this.#toResolved(last, "last_session");
    }

    // 2. Short handle (`s1`, `s2`, ...)
    if (SESSION_HANDLE_RE.test(ref)) {
      const hit = lookupSessionByHandle(this.#dataDir, ref);
      if (!hit) {
        throw new OrchesClientError("session_handle_not_found", `Unknown or expired session handle "${ref}".`, {
          hint: "Run 'orches sessions' to view current handles (s1, s2, ...).",
        });
      }
      if (explicitDevId && hit.device_id !== explicitDevId) {
        throw new OrchesUsageError(
          `Handle ${hit.handle} belongs to ${formatDeviceLabel(hit.device_id, hit.device_name)}, not ${formatDeviceLabel(explicitDevId, explicitDevName)}.`,
        );
      }
      return this.#toResolved(hit, "handle");
    }

    // 3. List index (`1`, `2`, ...)
    if (LIST_INDEX_RE.test(ref)) {
      const idx = Number(ref);
      const hit = lookupSessionByListIndex(this.#dataDir, idx);
      if (!hit) {
        throw new OrchesClientError(
          "session_index_not_found",
          `Session index ${idx} is not in your recent 'orches sessions' list (or expired).`,
          { hint: "Run 'orches sessions' first, or use a stable handle (s1) / session ID." },
        );
      }
      if (explicitDevId && hit.device_id !== explicitDevId) {
        throw new OrchesUsageError(
          `List item #${idx} (${hit.handle || shortSessionId(hit.session_id)}) belongs to ${formatDeviceLabel(hit.device_id, hit.device_name)}, not ${formatDeviceLabel(explicitDevId, explicitDevName)}.`,
        );
      }
      return this.#toResolved(hit, "list_index");
    }

    // 4. Exact cached session ID (zero-RPC fast path when unambiguous)
    let singleCachedExact: CachedSessionRef | null = null;
    if (explicitDevId) {
      const exactCached = lookupCachedSessionOnDevice(this.#dataDir, explicitDevId, ref);
      if (exactCached) return this.#toResolved(exactCached, "exact_id");
    } else {
      const exactMatches = lookupCachedSessionsById(this.#dataDir, ref);
      if (exactMatches.length > 1) {
        throw ambiguousSessionError(ref, exactMatches, isWrite);
      }
      if (exactMatches.length === 1) {
        if (!isWrite) return this.#toResolved(exactMatches[0]!, "exact_id");
        singleCachedExact = exactMatches[0]!;
      }
    }

    // 5. Cached prefix / title check for reads (writes verify live for zero ambiguity)
    if (!isWrite) {
      const cachedAll = listFreshCachedSessions(this.#dataDir).filter(
        (s) => !explicitDevId || s.device_id === explicitDevId,
      );
      const { matches, kind } = matchSessionsByPrefixOrTitle(ref, cachedAll);
      if (matches.length === 1) return this.#toResolved(matches[0]!, kind);
      if (matches.length > 1) throw ambiguousSessionError(ref, matches, false);
    }

    // 6. Live `list_sessions` lookup (prefix/title resolution & write ambiguity check)
    const colon = ref.indexOf(":");
    const looksFullComposite = COMPOSITE_SESSION_ID_RE.test(ref) && colon >= 0 && ref.length - (colon + 1) > 12;
    if (explicitDevId && looksFullComposite) {
      return {
        deviceId: explicitDevId,
        ...(explicitDevName ? { deviceName: explicitDevName } : {}),
        sessionId: ref,
        source: "literal_id",
      };
    }

    try {
      const scopeLive = (refs: CachedSessionRef[]) =>
        explicitDevId ? refs.filter((s) => s.device_id === explicitDevId) : refs;
      const live = await this.#fetchLiveSessions(explicitDevId);
      let { matches, kind } = matchSessionsByPrefixOrTitle(ref, scopeLive(live.refs));
      if (matches.length === 0 && live.hasMore) {
        const queried = await this.#fetchLiveSessions(explicitDevId, ref);
        ({ matches, kind } = matchSessionsByPrefixOrTitle(ref, scopeLive(queried.refs)));
      }
      if (matches.length === 1) return this.#toResolved(matches[0]!, kind);
      if (matches.length > 1) throw ambiguousSessionError(ref, matches, isWrite);
    } catch (err) {
      if (err instanceof OrchesUsageError) throw err;
      // If list_sessions failed transiently, fall through for literal IDs.
    }

    if (singleCachedExact) {
      return this.#toResolved(singleCachedExact, "exact_id");
    }

    // 7. Literal session ID passthrough (explicit device + single token, or composite `<agent>:<id>`)
    if (explicitDevId && !/\s/u.test(ref)) {
      return {
        deviceId: explicitDevId,
        ...(explicitDevName ? { deviceName: explicitDevName } : {}),
        sessionId: ref,
        source: "literal_id",
      };
    }
    if (COMPOSITE_SESSION_ID_RE.test(ref)) {
      const endpoint = await this.#client.resolveEndpoint();
      const devId =
        endpoint.mode === "local" ? endpoint.device_id ?? undefined : await this.resolveDevice(undefined);
      const devName = devId ? this.lookupDeviceName(devId) : "";
      return {
        ...(devId ? { deviceId: devId } : {}),
        ...(devName ? { deviceName: devName } : {}),
        sessionId: ref,
        source: "literal_id",
      };
    }

    throw new OrchesClientError("session_not_found", `No session matching "${ref}".`, {
      hint: "Run 'orches sessions' to see available sessions and short handles (s1, s2, ...).",
    });
  }
}

// ── Multi-slice bounded wait helper ──────────────────────────────────────────────────────────────────────────────

export async function waitForSessionBounded(params: {
  client: OrchesMcpClient;
  deviceId?: string;
  sessionId: string;
  totalTimeoutSeconds: number;
  afterTurnSeq?: number;
  includeThinking?: boolean;
  includeToolDetails?: boolean;
  maxChars?: number;
  stderr: Pick<Writable, "write">;
  showProgress: boolean;
}): Promise<{ mode: "cloud" | "local" | "direct"; data: Record<string, unknown> }> {
  const endpoint = await params.client.resolveEndpoint();
  const maxSlice = endpoint.mode === "local" ? 90 : 55;
  const startedAt = Date.now();
  const deadlineMs = startedAt + params.totalTimeoutSeconds * 1000;
  let sliceCount = 0;

  while (true) {
    const remainingSec = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
    const sliceSec = Math.min(remainingSec, maxSlice);
    if (params.showProgress && sliceCount > 0) {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      params.stderr.write(`Waiting for session ${params.sessionId} (${elapsedSec}s elapsed)...\n`);
    }
    sliceCount += 1;

    const args: Record<string, unknown> = {
      ...(params.deviceId ? { device_id: params.deviceId } : {}),
      session_id: params.sessionId,
      timeout_seconds: sliceSec,
      ...(params.afterTurnSeq !== undefined ? { after_turn_seq: params.afterTurnSeq } : {}),
      ...(params.includeThinking ? { include_thinking: true } : {}),
      ...(params.includeToolDetails ? { include_tool_details: true } : {}),
      ...(params.maxChars !== undefined ? { max_chars: params.maxChars } : {}),
    };

    const res = await params.client.callTool("wait_session", args);
    const data = asRecord(res.data);
    const settled = Boolean(data.settled);
    const timedOut = Boolean(data.timed_out);
    const now = Date.now();
    if (settled || !timedOut || now >= deadlineMs - 500) {
      return {
        mode: res.mode,
        data: {
          ...data,
          elapsed_ms: now - startedAt,
        },
      };
    }
  }
}
