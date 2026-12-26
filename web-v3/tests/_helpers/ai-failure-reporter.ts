/**
 * AI-friendly failure-driven guidance reporter for Vitest (`alpha/web-alpha`).
 *
 * Design constraints (Issue #13):
 * - Zero extra output when all tests pass.
 * - On failure, routes failed files to compact (4-6 line) `[AI-FIX-HINT]` blocks by failure
 *   taxonomy (`ARCH-GUARD`, `LEGACY-SOURCE-GREP`, `CONTRACT-DRIFT`, `BEHAVIOR-FAILURE`) and
 *   prints the exact minimal single-file rerun command.
 */

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import type { Reporter, TestModule } from "vitest/node"

export type FailureCategory =
  | "ARCH-GUARD"
  | "LEGACY-SOURCE-GREP"
  | "CONTRACT-DRIFT"
  | "BEHAVIOR-FAILURE"

export interface FailedTestRecord {
  readonly file: string
  readonly messages: readonly string[]
}

const STATIC_GUARD_FILES = new Set([
  "tests/architecture-guard.test.ts",
  "tests/design-discipline.test.ts",
  "tests/alpha-channel.test.ts",
  "tests/help-docs.test.ts",
  "tests/nav-links.test.tsx",
  "tests/telemetry.test.tsx",
  "tests/changelog.test.tsx",
])

const ARCH_GUARD_FILES = new Set([
  "tests/architecture-guard.test.ts",
  "tests/design-discipline.test.ts",
  "tests/help-docs.test.ts",
])

const CONTRACT_FILES = new Set([
  "tests/alpha-channel.test.ts",
  "tests/changelog.test.tsx",
])

const HINT_BLOCKS: Readonly<Record<FailureCategory, readonly string[]>> = {
  "ARCH-GUARD": [
    "[AI-FIX-HINT: ARCH-GUARD]",
    "- DO NOT raise ratchet ceilings, add legacy allowlist exemptions, strip comments to compress lines, or write pass-through render* Adapters.",
    "- DO check alpha/web-alpha/AGENTS.md good examples and extract a cohesive module, Context/ObservableStore, or Cordis service/plugin (Slot OwnerProps <= 8 fields).",
  ],
  "LEGACY-SOURCE-GREP": [
    "[AI-FIX-HINT: LEGACY-SOURCE-GREP]",
    "- DO NOT mechanically patch source paths or string/regex literals just to turn a source-grep test green.",
    "- DO verify real behavior is intact, delete pure source-mirror assertions or rewrite real regression cases with `// @vitest-environment happy-dom` + `@testing-library/react`, and drop the file from Guard 7's whitelist.",
  ],
  "CONTRACT-DRIFT": [
    "[AI-FIX-HINT: CONTRACT-DRIFT]",
    "- DO NOT hand-edit `lib/generated/*` or hardcode channel identity constants.",
    "- DO update the source service/contract definition, then run `corepack yarn contracts:sync`, `corepack yarn changelog:generate`, or `node scripts/alpha-sync.mjs check`.",
  ],
  "BEHAVIOR-FAILURE": [
    "[AI-FIX-HINT: BEHAVIOR-FAILURE]",
    "- Classify root cause before editing: (1) production regression -> fix root cause (never swallow errors or add dual-lifecycle compatibility bridges); (2) intentional contract change -> sync contracts & generated files; (3) refactor broke a test tied to deleted internals -> assert external observable behavior and explain in your report.",
  ],
}

export function normalizeTestFilePath(file: string, cwd = process.cwd()): string {
  const rel = path.isAbsolute(file) ? path.relative(cwd, file) : file
  return rel.replace(/\\/g, "/").replace(/^\.\//, "")
}

export function isLegacySourceGrepTestFile(
  relFile: string,
  readSource?: (relPath: string) => string | null,
): boolean {
  if (STATIC_GUARD_FILES.has(relFile)) return false
  const src = readSource ? readSource(relFile) : safeReadFile(relFile)
  if (!src) return false
  return /\breadFileSync\s*\(/.test(src) && /(?:components|lib|app)\//.test(src)
}

function safeReadFile(relFile: string): string | null {
  try {
    const abs = path.isAbsolute(relFile) ? relFile : path.resolve(process.cwd(), relFile)
    if (!existsSync(abs)) return null
    return readFileSync(abs, "utf8")
  } catch {
    return null
  }
}

export function classifyFailedTest(
  record: FailedTestRecord,
  options?: { readonly readSource?: (relPath: string) => string | null },
): FailureCategory[] {
  const rel = normalizeTestFilePath(record.file)
  const combined = record.messages.join("\n")
  const categories = new Set<FailureCategory>()

  if (
    ARCH_GUARD_FILES.has(rel) ||
    /ratchet|no-restricted-imports|SlotProps|ES #private|Guard \d+:/i.test(combined)
  ) {
    categories.add("ARCH-GUARD")
  }
  if (
    CONTRACT_FILES.has(rel) ||
    /contracts:check|contracts:sync|changelog:check|alpha-sync|generated\/|MESHCALL_STRICT/i.test(combined)
  ) {
    categories.add("CONTRACT-DRIFT")
  }
  if (
    /Guard 7:|readFileSync/i.test(combined) ||
    isLegacySourceGrepTestFile(rel, options?.readSource)
  ) {
    categories.add("LEGACY-SOURCE-GREP")
  }
  if (categories.size === 0) {
    categories.add("BEHAVIOR-FAILURE")
  }
  return [...categories]
}

export function formatAiFailureHints(
  failures: readonly FailedTestRecord[],
  options?: {
    readonly cwd?: string
    readonly readSource?: (relPath: string) => string | null
  },
): string {
  if (failures.length === 0) return ""
  const cwd = options?.cwd ?? process.cwd()
  const orderedCategories: FailureCategory[] = [
    "ARCH-GUARD",
    "LEGACY-SOURCE-GREP",
    "CONTRACT-DRIFT",
    "BEHAVIOR-FAILURE",
  ]
  const matched = new Set<FailureCategory>()
  const failedFiles: string[] = []
  const seenFiles = new Set<string>()

  for (const failure of failures) {
    const rel = normalizeTestFilePath(failure.file, cwd)
    if (!seenFiles.has(rel)) {
      seenFiles.add(rel)
      failedFiles.push(rel)
    }
    for (const cat of classifyFailedTest({ file: rel, messages: failure.messages }, options)) {
      matched.add(cat)
    }
  }

  const lines: string[] = [""]
  for (const cat of orderedCategories) {
    if (!matched.has(cat)) continue
    lines.push(...HINT_BLOCKS[cat])
  }
  const rerunFiles = failedFiles.slice(0, 8).join(" ")
  const suffix = failedFiles.length > 8 ? ` # (+${failedFiles.length - 8} more)` : ""
  lines.push(`Rerun failed only: corepack yarn vitest run ${rerunFiles}${suffix}`)
  return `${lines.join("\n")}\n`
}

export interface AiFailureReporterOptions {
  readonly write?: (chunk: string) => void
}

export default class AiFailureGuidanceReporter implements Reporter {
  private readonly _write: (chunk: string) => void

  constructor(options?: AiFailureReporterOptions | ((chunk: string) => void)) {
    const write = typeof options === "function" ? options : options?.write
    this._write = typeof write === "function" ? write : (chunk) => process.stderr.write(chunk)
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    const failures: FailedTestRecord[] = []
    for (const mod of testModules) {
      if (mod.ok()) continue
      const messages: string[] = []
      for (const err of mod.errors()) {
        if (err.message) messages.push(err.message)
      }
      for (const testCase of mod.children.allTests()) {
        const result = testCase.result()
        if (result.state === "failed") {
          for (const err of result.errors ?? []) {
            if (err.message) messages.push(err.message)
          }
        }
      }
      failures.push({
        file: mod.relativeModuleId || mod.moduleId,
        messages,
      })
    }
    const output = formatAiFailureHints(failures)
    if (output) {
      this._write(output)
    }
  }
}
