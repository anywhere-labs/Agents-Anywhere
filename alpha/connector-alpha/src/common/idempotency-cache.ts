/**
 * Bounded, TTL-backed idempotency cache with in-flight promise coalescing.
 *
 * Used by both `MultiAgentAapHub` (covering every AAP/ACP/custom agent across Cloud & Local MCP
 * plus direct client retries) and `LocalMcpServer` so retries with the same `client_msg_id` or
 * `idempotency_key` never duplicate turns or sessions. Errors are never cached.
 */

export const DEFAULT_IDEMPOTENCY_TTL_MS = 15 * 60_000;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

export function normalizeIdempotencyKey(raw: unknown, label = "idempotency_key"): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a non-empty string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${label} cannot be empty`);
  }
  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new Error(`${label} must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
  }
  return trimmed;
}

export function resolveAliasedIdempotencyKey(
  candidates: ReadonlyArray<readonly [label: string, raw: unknown]>,
): string | undefined {
  let chosen: { label: string; value: string } | undefined;
  for (const [label, raw] of candidates) {
    const val = normalizeIdempotencyKey(raw, label);
    if (val === undefined) continue;
    if (chosen && chosen.value !== val) {
      throw new Error(`Conflicting idempotency keys: ${chosen.label} and ${label} must match`);
    }
    chosen = { label, value: val };
  }
  return chosen?.value;
}

export interface TtlIdempotencyCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export class TtlIdempotencyCache<T> {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly completed = new Map<string, { value: T; expiresAt: number }>();
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(options: TtlIdempotencyCacheOptions = {}) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS);
    this.maxEntries = Math.max(16, options.maxEntries ?? 1024);
    this.now = options.now ?? Date.now;
  }

  private pruneExpired(currentMs: number): void {
    for (const [key, entry] of this.completed) {
      if (currentMs >= entry.expiresAt) {
        this.completed.delete(key);
      }
    }
  }

  async run(key: string, execute: () => Promise<T>): Promise<{ value: T; deduplicated: boolean }> {
    const currentMs = this.now();
    const existing = this.completed.get(key);
    if (existing) {
      if (currentMs < existing.expiresAt) {
        return { value: structuredClone(existing.value), deduplicated: true };
      }
      this.completed.delete(key);
    }

    const pendingExisting = this.inFlight.get(key);
    if (pendingExisting) {
      const val = await pendingExisting;
      return { value: structuredClone(val), deduplicated: true };
    }

    const pending = Promise.resolve().then(execute);
    this.inFlight.set(key, pending);
    try {
      const value = await pending;
      const doneMs = this.now();
      this.pruneExpired(doneMs);
      this.completed.set(key, {
        value: structuredClone(value),
        expiresAt: doneMs + this.ttlMs,
      });
      while (this.completed.size > this.maxEntries) {
        const oldest = this.completed.keys().next().value;
        if (oldest === undefined) break;
        this.completed.delete(oldest);
      }
      return { value, deduplicated: false };
    } finally {
      this.inFlight.delete(key);
    }
  }
}
