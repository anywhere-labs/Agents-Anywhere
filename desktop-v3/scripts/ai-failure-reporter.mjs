/**
 * AI-friendly failure-driven guidance reporter for Node's built-in test runner (`alpha/desktop-alpha`).
 *
 * Emits ZERO output when all tests pass. On failure, prints compact `[AI-FIX-HINT]` blocks
 * routed by failure taxonomy (`ARCH-GUARD`, `LEGACY-SOURCE-GREP`, `CONTRACT-DRIFT`,
 * `BEHAVIOR-FAILURE`) plus the exact minimal single-file rerun command.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const STATIC_GUARD_FILES = new Set(["dist/tests/desktop-cordis.test.js"]);

const HINTS = {
  "ARCH-GUARD": [
    "[AI-FIX-HINT: ARCH-GUARD]",
    "- DO NOT raise ratchet ceilings, weaken Cordis boundary assertions, or re-add manual teardown calls in main.ts performShutdown.",
    "- DO inspect desktop-v3/AGENTS.md good examples and move cleanup/state into a dedicated Cordis Service disposer (never use ES #private on extends Service).",
  ],
  "LEGACY-SOURCE-GREP": [
    "[AI-FIX-HINT: LEGACY-SOURCE-GREP]",
    "- DO NOT mechanically patch source paths or regex/string literals just to turn a source-grep test green.",
    "- DO verify real behavior is intact, delete pure source-mirror assertions or rewrite against real exported functions/Cordis services.",
  ],
  "CONTRACT-DRIFT": [
    "[AI-FIX-HINT: CONTRACT-DRIFT]",
    "- DO NOT hand-edit files under src/generated/ or hardcode channel identity constants.",
    "- DO update upstream Connector contracts, then run `corepack yarn contracts:generate` and `node scripts/alpha-sync.mjs check`.",
  ],
  "BEHAVIOR-FAILURE": [
    "[AI-FIX-HINT: BEHAVIOR-FAILURE]",
    "- Classify root cause before editing: (1) production regression -> fix root cause (never swallow errors or strip process cleanup); (2) intentional contract change -> sync contracts; (3) refactor broke a test tied to deleted internals -> assert external observable behavior and state why.",
  ],
};

function normalizeFile(file, cwd = process.cwd()) {
  if (!file) return "";
  const rel = path.isAbsolute(file) ? path.relative(cwd, file) : file;
  return rel.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isLegacySourceGrepFile(relDistFile, cwd = process.cwd()) {
  if (!relDistFile || STATIC_GUARD_FILES.has(relDistFile)) return false;
  const tsCandidate = relDistFile.replace(/^dist\//, "").replace(/\.js$/, ".ts");
  const abs = path.resolve(cwd, tsCandidate);
  if (!existsSync(abs)) return false;
  try {
    const src = readFileSync(abs, "utf8");
    return /\breadFileSync\s*\(/.test(src) && /src\/main\//.test(src);
  } catch {
    return false;
  }
}

export function classifyDesktopTestFailure(record, cwd = process.cwd()) {
  const rel = normalizeFile(record.file, cwd);
  const combined = `${rel}\n${record.name ?? ""}\n${record.message ?? ""}`;
  const categories = new Set();

  if (
    rel.endsWith("desktop-cordis.test.js") ||
    /ratchet|ceiling|ES #private|performShutdown/i.test(combined)
  ) {
    categories.add("ARCH-GUARD");
  }
  if (/contracts:check|contracts:generate|src\/generated\/|alpha-sync/i.test(combined)) {
    categories.add("CONTRACT-DRIFT");
  }
  if (/readFileSync|source-grep/i.test(combined) || isLegacySourceGrepFile(rel, cwd)) {
    categories.add("LEGACY-SOURCE-GREP");
  }
  if (categories.size === 0) {
    categories.add("BEHAVIOR-FAILURE");
  }
  return [...categories];
}

export function formatDesktopAiFailureHints(failures, cwd = process.cwd()) {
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
    for (const cat of classifyDesktopTestFailure({ ...failure, file: rel }, cwd)) {
      matched.add(cat);
    }
  }

  const lines = [""];
  for (const cat of ["ARCH-GUARD", "LEGACY-SOURCE-GREP", "CONTRACT-DRIFT", "BEHAVIOR-FAILURE"]) {
    if (matched.has(cat)) lines.push(...HINTS[cat]);
  }
  const rerun = failedFiles.slice(0, 8).join(" ");
  const suffix = failedFiles.length > 8 ? ` # (+${failedFiles.length - 8} more)` : "";
  lines.push(
    `Rerun failed only: MESHCALL_STRICT=1 node --no-warnings=ExperimentalWarning --test ${rerun}${suffix}`,
  );
  return `${lines.join("\n")}\n`;
}

export default async function* desktopAiFailureReporter(source) {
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
  const output = formatDesktopAiFailureHints(failures);
  if (output) yield output;
}
