import { describe, expect, it } from "vitest"

import AiFailureGuidanceReporter, {
  classifyFailedTest,
  formatAiFailureHints,
} from "./_helpers/ai-failure-reporter"

describe("AI-friendly failure-driven guidance reporter (Issue #13)", () => {
  it("emits zero output when all tests pass", () => {
    expect(formatAiFailureHints([])).toBe("")

    const chunks: string[] = []
    const reporter = new AiFailureGuidanceReporter({ write: (chunk) => chunks.push(chunk) })
    // Also verify Vitest's string-path instantiation `new Reporter({})` never throws.
    const defaultObjReporter = new AiFailureGuidanceReporter({})
    defaultObjReporter.onTestRunEnd([])
    reporter.onTestRunEnd([
      {
        ok: () => true,
        moduleId: "/repo/alpha/web-alpha/tests/session-merge.test.ts",
        relativeModuleId: "tests/session-merge.test.ts",
        errors: () => [],
        children: { allTests: () => [] },
      } as never,
    ])
    expect(chunks).toEqual([])
  })

  it("routes ARCH-GUARD, LEGACY-SOURCE-GREP, CONTRACT-DRIFT, and BEHAVIOR-FAILURE accurately with minimal rerun command", () => {
    expect(
      classifyFailedTest({
        file: "tests/architecture-guard.test.ts",
        messages: ["workbench-provider.tsx: 2050 lines exceeds ratchet cap of 2000"],
      }),
    ).toEqual(["ARCH-GUARD"])

    expect(
      classifyFailedTest(
        {
          file: "tests/some-legacy-polish.test.tsx",
          messages: ["expected source to contain 'foo'"],
        },
        {
          readSource: () => 'const src = readFileSync(path.join(root, "components/foo.tsx"), "utf8")',
        },
      ),
    ).toEqual(["LEGACY-SOURCE-GREP"])

    expect(
      classifyFailedTest({
        file: "tests/alpha-channel.test.ts",
        messages: ["alpha-sync identity mismatch"],
      }),
    ).toEqual(["CONTRACT-DRIFT"])

    expect(
      classifyFailedTest(
        {
          file: "tests/session-merge.test.ts",
          messages: ["expected 2 to equal 3"],
        },
        { readSource: () => "expect(mergeSessions()).toEqual([])" },
      ),
    ).toEqual(["BEHAVIOR-FAILURE"])

    const rendered = formatAiFailureHints(
      [
        {
          file: "tests/architecture-guard.test.ts",
          messages: ["ratchet cap violated"],
        },
        {
          file: "tests/session-merge.test.ts",
          messages: ["expected 1 to be 2"],
        },
      ],
      { readSource: () => "pure behavior test" },
    )
    expect(rendered).toContain("[AI-FIX-HINT: ARCH-GUARD]")
    expect(rendered).toContain("DO NOT raise ratchet ceilings")
    expect(rendered).toContain("[AI-FIX-HINT: BEHAVIOR-FAILURE]")
    expect(rendered).toContain(
      "Rerun failed only: corepack yarn vitest run tests/architecture-guard.test.ts tests/session-merge.test.ts",
    )
  })
})
