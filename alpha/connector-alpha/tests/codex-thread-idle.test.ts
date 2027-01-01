import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_THREAD_IDLE_MS } from "@anywhere-labs/aap-adapter-codex";

import { resolveCodexThreadIdleMs } from "../src/plugins/builtin/codex-plugin.js";

test("resolveCodexThreadIdleMs returns DEFAULT_THREAD_IDLE_MS (15000) when unset or blank", () => {
  assert.equal(DEFAULT_THREAD_IDLE_MS, 15_000);
  assert.equal(resolveCodexThreadIdleMs({}), DEFAULT_THREAD_IDLE_MS);
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: undefined }), DEFAULT_THREAD_IDLE_MS);
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "" }), DEFAULT_THREAD_IDLE_MS);
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "   \t\n " }), DEFAULT_THREAD_IDLE_MS);
});

test("resolveCodexThreadIdleMs returns 0 when explicitly disabled", () => {
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "0" }), 0);
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: " 0 " }), 0);
  assert.equal(Object.is(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "0" }), 0), true);
});

test("resolveCodexThreadIdleMs parses positive integers and truncates floats", () => {
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "30000" }), 30_000);
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "  30000  " }), 30_000);
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "5000.9" }), 5_000);
  assert.equal(resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: "0.9" }), 0);
});

test("resolveCodexThreadIdleMs falls back to DEFAULT_THREAD_IDLE_MS on invalid values", () => {
  for (const invalid of ["-1", "-0.5", "abc", "Infinity", "-Infinity", "NaN", "15s"]) {
    assert.equal(
      resolveCodexThreadIdleMs({ AA_CODEX_THREAD_IDLE_MS: invalid }),
      DEFAULT_THREAD_IDLE_MS,
      `expected fallback for ${JSON.stringify(invalid)}`,
    );
  }
});
