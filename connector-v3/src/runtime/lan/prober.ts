import http from "node:http";

import { dedupeEndpoints, formatEndpointHostPort } from "./crypto.js";
import { LanHelloPayloadSchema, type LanEndpointSpec, type LanHelloPayload } from "./types.js";

export const DEFAULT_LAN_PROBE_TIMEOUT_MS = 2_500;
export const HAPPY_EYEBALLS_STAGGER_MS = 250;
export const MAX_PARALLEL_LAN_PROBES = 8;

/**
 * Dedicated direct native `http.Agent` (never `http.globalAgent` and never `agent: false`,
 * which in Node constructs `new http.globalAgent.constructor()` and breaks when a global
 * proxy routing agent is installed). Guarantees LAN/VPN HTTP probes always dial directly.
 */
const DIRECT_LAN_HTTP_AGENT = new http.Agent({ keepAlive: false });

export interface LanHttpJsonResult<T> {
  status: number;
  body: T;
  latencyMs: number;
}

/**
 * Direct HTTP JSON helper using `node:http` with `agent: false` so LAN/VPN probes and pairing calls
 * NEVER accidentally traverse any global HTTP/HTTPS proxy installed for cloud traffic.
 */
export function lanHttpJsonRequest<T = unknown>(options: {
  host: string;
  port: number;
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<LanHttpJsonResult<T>> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS;
  const startedAt = Date.now();
  const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), "utf8") : null;

  return new Promise<LanHttpJsonResult<T>>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const req = http.request(
      {
        host: options.host.replace(/^\[|\]$/g, ""),
        port: options.port,
        method: options.method,
        path: options.path,
        agent: DIRECT_LAN_HTTP_AGENT,
        headers: {
          Accept: "application/json",
          ...(payload
            ? {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": String(payload.byteLength),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > 256 * 1024) {
            req.destroy(new Error("LAN response too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          if (text.trim().length > 0) {
            try {
              parsed = JSON.parse(text);
            } catch {
              finish(() => reject(new Error(`Invalid JSON from LAN endpoint (HTTP ${res.statusCode ?? 0})`)));
              return;
            }
          }
          finish(() =>
            resolve({
              status: res.statusCode ?? 0,
              body: parsed as T,
              latencyMs: Math.max(0, Date.now() - startedAt),
            }),
          );
        });
        res.on("error", (err) => finish(() => reject(err)));
      },
    );

    const onAbort = () => {
      req.destroy(new Error("aborted"));
      finish(() => reject(new Error("aborted")));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`LAN request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => finish(() => reject(err)));
    if (payload) req.write(payload);
    req.end();
  });
}

export interface ProbeLanEndpointsOptions {
  lastGoodEndpoint?: string | null;
  pinnedEndpoint?: string | null;
  expectedDeviceId?: string | null;
  expectedE2EPublicKey?: string | null;
  timeoutMs?: number;
  staggerMs?: number;
  signal?: AbortSignal;
}

export interface ProbeLanEndpointSuccess {
  ok: true;
  endpoint: LanEndpointSpec;
  endpointKey: string;
  hello: LanHelloPayload;
  latencyMs: number;
}

export interface ProbeLanEndpointFailure {
  ok: false;
  error: string;
  mismatchDetected?: boolean;
}

export type ProbeLanEndpointResult = ProbeLanEndpointSuccess | ProbeLanEndpointFailure;

async function probeSingleEndpoint(
  endpoint: LanEndpointSpec,
  options: {
    expectedDeviceId?: string | null;
    expectedE2EPublicKey?: string | null;
    timeoutMs: number;
    signal: AbortSignal;
  },
): Promise<{ ok: true; hello: LanHelloPayload; latencyMs: number } | { ok: false; error: string; mismatch?: boolean }> {
  try {
    const res = await lanHttpJsonRequest<unknown>({
      host: endpoint.host,
      port: endpoint.port,
      method: "GET",
      path: "/lan/hello",
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    if (res.status !== 200) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const parsed = LanHelloPayloadSchema.safeParse(res.body);
    if (!parsed.success) {
      return { ok: false, error: "invalid_hello_payload" };
    }
    const hello = parsed.data;
    if (options.expectedDeviceId && hello.device_id !== options.expectedDeviceId) {
      return { ok: false, error: "device_id_mismatch", mismatch: true };
    }
    if (options.expectedE2EPublicKey && hello.e2e_public_key !== options.expectedE2EPublicKey) {
      return { ok: false, error: "e2e_public_key_mismatch", mismatch: true };
    }
    return { ok: true, hello, latencyMs: res.latencyMs };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Multi-endpoint Happy Eyeballs prober (Spec §4):
 * - If `pinnedEndpoint` is set, probes ONLY that endpoint.
 * - Otherwise tries `lastGoodEndpoint` first; if it doesn't succeed within `staggerMs` (250ms),
 *   launches all remaining candidates in parallel and resolves with the first verified match.
 */
export async function probeLanEndpoints(
  endpoints: readonly LanEndpointSpec[],
  options: ProbeLanEndpointsOptions = {},
): Promise<ProbeLanEndpointResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS;
  const staggerMs = options.staggerMs ?? HAPPY_EYEBALLS_STAGGER_MS;

  let candidates: LanEndpointSpec[];
  if (options.pinnedEndpoint) {
    const found = endpoints.find(
      (ep) => formatEndpointHostPort(ep.host, ep.port).toLowerCase() === options.pinnedEndpoint!.toLowerCase(),
    );
    if (found) {
      candidates = [found];
    } else {
      // Allow pinned endpoint even if not currently in endpoints array
      const match = /^\[([^\]]+)\]:(\d+)$/.exec(options.pinnedEndpoint) ?? /^([^:]+):(\d+)$/.exec(options.pinnedEndpoint);
      if (!match) return { ok: false, error: "invalid_pinned_endpoint" };
      candidates = [{ host: match[1]!, port: Number.parseInt(match[2]!, 10), kind: "custom" }];
    }
  } else {
    const ordered: LanEndpointSpec[] = [];
    if (options.lastGoodEndpoint) {
      const hit = endpoints.find(
        (ep) => formatEndpointHostPort(ep.host, ep.port).toLowerCase() === options.lastGoodEndpoint!.toLowerCase(),
      );
      if (hit) ordered.push(hit);
    }
    ordered.push(...endpoints);
    candidates = dedupeEndpoints(ordered).slice(0, MAX_PARALLEL_LAN_PROBES);
  }

  if (candidates.length === 0) {
    return { ok: false, error: "no_endpoints" };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  if (options.signal?.aborted) controller.abort();

  return await new Promise<ProbeLanEndpointResult>((resolve) => {
    let settled = false;
    let remaining = candidates.length;
    let lastError = "unreachable";
    let mismatchDetected = false;
    let staggerTimer: NodeJS.Timeout | null = null;
    let restStarted = false;

    const done = (result: ProbeLanEndpointResult) => {
      if (settled) return;
      settled = true;
      if (staggerTimer) clearTimeout(staggerTimer);
      options.signal?.removeEventListener("abort", onParentAbort);
      controller.abort();
      resolve(result);
    };

    const launch = (ep: LanEndpointSpec) => {
      void probeSingleEndpoint(ep, {
        expectedDeviceId: options.expectedDeviceId,
        expectedE2EPublicKey: options.expectedE2EPublicKey,
        timeoutMs,
        signal: controller.signal,
      }).then((res) => {
        if (settled) return;
        if (res.ok) {
          done({
            ok: true,
            endpoint: ep,
            endpointKey: formatEndpointHostPort(ep.host, ep.port),
            hello: res.hello,
            latencyMs: res.latencyMs,
          });
          return;
        }
        if (res.mismatch) mismatchDetected = true;
        lastError = res.error;
        remaining -= 1;
        // If primary failed quickly before stagger timer fired, start the rest immediately
        if (!restStarted && candidates.length > 1) {
          startRest();
        }
        if (remaining <= 0) {
          done({ ok: false, error: lastError, ...(mismatchDetected ? { mismatchDetected: true } : {}) });
        }
      });
    };

    const startRest = () => {
      if (restStarted || settled) return;
      restStarted = true;
      if (staggerTimer) {
        clearTimeout(staggerTimer);
        staggerTimer = null;
      }
      for (let i = 1; i < candidates.length; i++) {
        launch(candidates[i]!);
      }
    };

    launch(candidates[0]!);
    if (candidates.length > 1) {
      staggerTimer = setTimeout(startRest, staggerMs);
      staggerTimer.unref?.();
    } else {
      restStarted = true;
    }
  });
}
