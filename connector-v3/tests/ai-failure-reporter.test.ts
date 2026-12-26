import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const reporterUrl = pathToFileURL(path.join(root, "scripts", "ai-failure-reporter.mjs")).href;

test("Connector AI failure reporter emits zero output when all tests pass", async () => {
  const mod = (await import(reporterUrl)) as {
    default: (source: AsyncIterable<unknown>) => AsyncGenerator<string>;
    formatNodeAiFailureHints: (failures: unknown[]) => string;
  };
  assert.equal(mod.formatNodeAiFailureHints([]), "");

  async function* passingEvents() {
    yield { type: "test:pass", data: { file: "dist/tests/hub.test.js", name: "ok" } };
  }
  const chunks: string[] = [];
  for await (const chunk of mod.default(passingEvents())) chunks.push(chunk);
  assert.deepEqual(chunks, []);
});

test("Connector AI failure reporter classifies ARCH-GUARD, CONTRACT-DRIFT, and BEHAVIOR-FAILURE with minimal rerun command", async () => {
  const mod = (await import(reporterUrl)) as {
    classifyNodeTestFailure: (record: { file: string; name?: string; message?: string }) => string[];
    formatNodeAiFailureHints: (failures: Array<{ file: string; name?: string; message?: string }>) => string;
  };

  assert.deepEqual(
    mod.classifyNodeTestFailure({
      file: "dist/tests/connector-full-cordis.test.js",
      message: "ratchet ceiling exceeded",
    }),
    ["ARCH-GUARD"],
  );
  assert.deepEqual(
    mod.classifyNodeTestFailure({
      file: "dist/tests/s4-cli-and-contracts.test.js",
      message: "contracts:generate mismatch",
    }),
    ["CONTRACT-DRIFT"],
  );
  assert.deepEqual(
    mod.classifyNodeTestFailure({
      file: "dist/tests/stability-and-leaks.test.js",
      message: "AssertionError: expected 1",
    }),
    ["BEHAVIOR-FAILURE"],
  );

  const rendered = mod.formatNodeAiFailureHints([
    { file: "dist/tests/connector-full-cordis.test.js", message: "ceiling exceeded" },
    { file: "dist/tests/stability-and-leaks.test.js", message: "boom" },
  ]);
  assert.match(rendered, /\[AI-FIX-HINT: ARCH-GUARD\]/);
  assert.match(rendered, /\[AI-FIX-HINT: BEHAVIOR-FAILURE\]/);
  assert.match(
    rendered,
    /Rerun failed only: MESHCALL_STRICT=1 node --no-warnings=ExperimentalWarning --test dist\/tests\/connector-full-cordis\.test\.js dist\/tests\/stability-and-leaks\.test\.js/,
  );
});
