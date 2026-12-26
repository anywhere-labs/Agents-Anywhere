import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const reporterUrl = pathToFileURL(path.join(root, "scripts", "ai-failure-reporter.mjs")).href;

test("Desktop AI failure reporter emits zero output when all tests pass", async () => {
  const mod = (await import(reporterUrl)) as {
    default: (source: AsyncIterable<unknown>) => AsyncGenerator<string>;
    formatDesktopAiFailureHints: (failures: unknown[]) => string;
  };
  assert.equal(mod.formatDesktopAiFailureHints([]), "");

  async function* passingEvents() {
    yield { type: "test:pass", data: { file: "dist/tests/quit-flow.test.js", name: "ok" } };
  }
  const chunks: string[] = [];
  for await (const chunk of mod.default(passingEvents())) chunks.push(chunk);
  assert.deepEqual(chunks, []);
});

test("Desktop AI failure reporter routes ARCH-GUARD, LEGACY-SOURCE-GREP, CONTRACT-DRIFT, and BEHAVIOR-FAILURE", async () => {
  const mod = (await import(reporterUrl)) as {
    classifyDesktopTestFailure: (record: { file: string; name?: string; message?: string }) => string[];
    formatDesktopAiFailureHints: (failures: Array<{ file: string; name?: string; message?: string }>) => string;
  };

  assert.deepEqual(
    mod.classifyDesktopTestFailure({
      file: "dist/tests/desktop-cordis.test.js",
      message: "main.ts exceeds ratchet ceiling",
    }),
    ["ARCH-GUARD"],
  );
  assert.deepEqual(
    mod.classifyDesktopTestFailure({
      file: "dist/tests/foo.test.js",
      message: "source-grep check failed",
    }),
    ["LEGACY-SOURCE-GREP"],
  );
  assert.deepEqual(
    mod.classifyDesktopTestFailure({
      file: "dist/tests/contracts.test.js",
      message: "src/generated/ mismatch",
    }),
    ["CONTRACT-DRIFT"],
  );
  assert.deepEqual(
    mod.classifyDesktopTestFailure({
      file: "dist/tests/quit-flow.test.js",
      message: "expected quit to wait",
    }),
    ["BEHAVIOR-FAILURE"],
  );

  const rendered = mod.formatDesktopAiFailureHints([
    { file: "dist/tests/desktop-cordis.test.js", message: "ceiling exceeded" },
    { file: "dist/tests/quit-flow.test.js", message: "failed" },
  ]);
  assert.match(rendered, /\[AI-FIX-HINT: ARCH-GUARD\]/);
  assert.match(rendered, /\[AI-FIX-HINT: BEHAVIOR-FAILURE\]/);
  assert.match(
    rendered,
    /Rerun failed only: MESHCALL_STRICT=1 node --no-warnings=ExperimentalWarning --test dist\/tests\/desktop-cordis\.test\.js dist\/tests\/quit-flow\.test\.js/,
  );
});
