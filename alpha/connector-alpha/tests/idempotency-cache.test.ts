import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  TtlIdempotencyCache,
  normalizeIdempotencyKey,
  resolveAliasedIdempotencyKey,
} from "../src/common/idempotency-cache.js";

test("normalizeIdempotencyKey and resolveAliasedIdempotencyKey validate length, blanks, and alias conflicts", () => {
  assert.equal(normalizeIdempotencyKey(undefined), undefined);
  assert.equal(normalizeIdempotencyKey("  msg_123  "), "msg_123");
  assert.throws(() => normalizeIdempotencyKey("   ", "client_msg_id"), /cannot be empty/u);
  assert.throws(() => normalizeIdempotencyKey(123, "client_msg_id"), /must be a non-empty string/u);
  assert.throws(
    () => normalizeIdempotencyKey("x".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1), "client_msg_id"),
    /at most 128 characters/u,
  );

  assert.equal(
    resolveAliasedIdempotencyKey([
      ["client_msg_id", "msg_same"],
      ["idempotency_key", "msg_same"],
    ]),
    "msg_same",
  );
  assert.throws(
    () =>
      resolveAliasedIdempotencyKey([
        ["client_msg_id", "msg_a"],
        ["idempotency_key", "msg_b"],
      ]),
    /Conflicting idempotency keys/u,
  );
});

test("TtlIdempotencyCache deduplicates within TTL, coalesces in-flight calls, expires after TTL, and never caches errors", async () => {
  let clock = 1_000;
  const cache = new TtlIdempotencyCache<{ count: number }>({ ttlMs: 5_000, now: () => clock });

  // 1. In-flight promise coalescing: two concurrent calls execute factory only once
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const p1 = cache.run("k1", async () => {
    calls += 1;
    await gate;
    return { count: calls };
  });
  const p2 = cache.run("k1", async () => {
    calls += 1;
    return { count: calls };
  });
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.deepEqual(r1, { value: { count: 1 }, deduplicated: false });
  assert.deepEqual(r2, { value: { count: 1 }, deduplicated: true });

  // 2. Subsequent call within TTL returns cloned deduplicated result
  clock += 4_000;
  const r3 = await cache.run("k1", async () => {
    calls += 1;
    return { count: calls };
  });
  assert.equal(calls, 1);
  assert.deepEqual(r3, { value: { count: 1 }, deduplicated: true });

  // 3. After TTL expires, factory runs again
  clock += 2_000;
  const r4 = await cache.run("k1", async () => {
    calls += 1;
    return { count: calls };
  });
  assert.equal(calls, 2);
  assert.deepEqual(r4, { value: { count: 2 }, deduplicated: false });

  // 4. Errors are NEVER cached
  let failOnce = true;
  await assert.rejects(
    cache.run("k_err", async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error("boom");
      }
      return { count: 99 };
    }),
    /boom/u,
  );
  const recovered = await cache.run("k_err", async () => ({ count: 99 }));
  assert.deepEqual(recovered, { value: { count: 99 }, deduplicated: false });
});
