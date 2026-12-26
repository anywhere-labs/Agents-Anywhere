/**
 * AI-friendly failure-driven guidance reporter for Node's built-in test runner (`alpha/connector-alpha`).
 *
 * Emits ZERO output when all tests pass. On failure, prints compact `[AI-FIX-HINT]` blocks
 * routed by failure taxonomy (`ARCH-GUARD`, `CONTRACT-DRIFT`, `BEHAVIOR-FAILURE`) plus the
 * exact minimal single-file rerun command.
 */

import path from "node:path";

const HINTS = {
  "ARCH-GUARD": [
    "[AI-FIX-HINT: ARCH-GUARD]",
    "- DO NOT raise ratchet ceilings, weaken Cordis boundary assertions, strip comments to shrink lines, or add dual-lifecycle compatibility bridges.",
    "- DO inspect connector-v3/AGENTS.md good examples and extract a focused Cordis service/plugin or driver module (never use ES #private on extends Service).",
  ],
  "CONTRACT-DRIFT": [
    "[AI-FIX-HINT: CONTRACT-DRIFT]",
    "- DO NOT hand-edit files under generated/ or hardcode channel identity constants.",
    "- DO update source Zod/service definitions, then run `corepack yarn contracts:generate` and sync downstream clients.",
  ],
  "BEHAVIOR-FAILURE": [
    "[AI-FIX-HINT: BEHAVIOR-FAILURE]",
    "- Classify root cause before editing: (1) production regression -> fix root cause (never swallow errors or add dual timers/AbortControllers); (2) intentional contract change -> regenerate contracts; (3) refactor broke a test tied to deleted internals -> update assertions to external observable behavior and state why.",
  ],
};

function normalizeFile(file, cwd = process.cwd()) {
  if (!file) return "";
  const rel = path.isAbsolute(file) ? path.relative(cwd, file) : file;
  return rel.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function classifyNodeTestFailure(record) {
  const rel = normalizeFile(record.file);
  const combined = `${rel}\n${record.name ?? ""}\n${record.message ?? ""}`;
  const categories = new Set();

  if (
    rel.endsWith("connector-full-cordis.test.js") ||
    /ratchet|ceiling|ES #private|connector-host\.ts.*exceeds/i.test(combined)
  ) {
    categories.add("ARCH-GUARD");
  }
  if (
    rel.endsWith("s4-cli-and-contracts.test.js") ||
    /contracts:generate|contracts:check|generated\/|MESHCALL_STRICT|alpha-sync/i.test(combined)
  ) {
    categories.add("CONTRACT-DRIFT");
  }
  if (categories.size === 0) {
    categories.add("BEHAVIOR-FAILURE");
  }
  return [...categories];
}

export function formatNodeAiFailureHints(failures, cwd = process.cwd()) {
  if (!failures || failures.length === 0) return "";
  const matched = new Set();
  const failedFiles = [];
  const seenFiles = new Set();

  for (const failure of failures) {
    const rel = normalizeFile(failure.file, cwd);
    if (rel && !seenFiles.has(rel)) {
      seenFiles.add(rel);
      failedFiles.push(rel);
    }
    for (const cat of classifyNodeTestFailure({ ...failure, file: rel })) {
      matched.add(cat);
    }
  }

  const lines = [""];
  for (const cat of ["ARCH-GUARD", "CONTRACT-DRIFT", "BEHAVIOR-FAILURE"]) {
    if (matched.has(cat)) lines.push(...HINTS[cat]);
  }
  const rerun = failedFiles.slice(0, 8).join(" ");
  const suffix = failedFiles.length > 8 ? ` # (+${failedFiles.length - 8} more)` : "";
  lines.push(
    `Rerun failed only: MESHCALL_STRICT=1 node --no-warnings=ExperimentalWarning --test ${rerun}${suffix}`,
  );
  return `${lines.join("\n")}\n`;
}

export default async function* connectorAiFailureReporter(source) {
  const failures = [];
  for await (const event of source) {
    if (event.type === "test:fail" && event.data) {
      const err = event.data.details?.error;
      const message =
        typeof err?.message === "string"
          ? err.message
          : typeof err?.cause?.message === "string"
            ? err.cause.message
            : String(err ?? "");
      failures.push({
        file: event.data.file ?? "",
        name: event.data.name ?? "",
        message,
      });
    }
  }
  const output = formatNodeAiFailureHints(failures);
  if (output) yield output;
}
