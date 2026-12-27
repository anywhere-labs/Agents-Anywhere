import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  LARGE_FILE_THRESHOLD,
  MARKER,
  SIGNIFICANT_CHANGE_THRESHOLD,
  analyzeChanges,
  countLines,
  isAnalyzableSourceFile,
  renderMarkdown,
  suggestDestination,
} from "./pr-structure-advisor.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(THIS_DIR, "pr-structure-advisor.mjs");

function makeLines(count, prefix = "export const v") {
  const out = [];
  for (let i = 1; i <= count; i += 1) {
    out.push(`${prefix}_${i} = ${i};`);
  }
  return `${out.join("\n")}\n`;
}

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeRepoFile(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function runAdvisorCli(cwd, args) {
  return execFileSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("countLines matches newline semantics accurately", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("\n"), 1);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\nb\nc\n"), 3);
});

test("isAnalyzableSourceFile includes target extensions and ignores generated/tests/_deprecated/vendor/build paths", () => {
  // Included source paths
  assert.equal(isAnalyzableSourceFile("connector-v3/src/runtime/agent-config/drivers.ts"), true);
  assert.equal(isAnalyzableSourceFile("web-v3/components/workbench/workbench-sidebar.tsx"), true);
  assert.equal(isAnalyzableSourceFile("server-v3/aa_control/infra/db/repositories.py"), true);
  assert.equal(isAnalyzableSourceFile("ios-v3/AgentsAnywhere/App/AppModel.swift"), true);
  assert.equal(isAnalyzableSourceFile("android-v3/app/src/main/java/dev/agentsanywhere/v3/AppState.kt"), true);

  // Excluded paths
  const excluded = [
    "connector-v3/generated/aa-v3-connector.ts",
    "ios-v3/Packages/AAClientCore/Sources/AAClientCore/Generated/ControlClient.swift",
    "vendor/aap/something.ts",
    "alpha/vendor/aap/something.ts",
    "ios-v3/Vendor/meshcall-swift/Sources/MeshCall/Client.swift",
    "_deprecated/v2/legacy.ts",
    "connector-v3/_deprecated/old.ts",
    "_reference/prototype.py",
    "web-v3/tests/workbench.test.ts",
    "ios-v3/Packages/AAClientCore/Tests/AAClientCoreTests/PairingTests.swift",
    "android-v3/core/src/test/kotlin/dev/agentsanywhere/v3/core/SasTest.kt",
    "android-v3/app/src/androidTest/java/dev/agentsanywhere/v3/SmokeTest.kt",
    "web-v3/out-mobile/chunk.ts",
    "ios-v3/.build/checkouts/foo/Bar.swift",
    "connector-v3/dist/src/index.ts",
    // Non-source extensions
    "README.md",
    "contracts/aa-v3/sas-vectors.json",
    "scripts/pr-structure-advisor.mjs",
  ];
  for (const p of excluded) {
    assert.equal(isAnalyzableSourceFile(p), false, `expected ${p} to be excluded`);
  }
});

test("clean PR with no >1500L files returns shouldComment: false and empty markdown", () => {
  const report = analyzeChanges([
    {
      path: "connector-v3/src/services/logs-service.ts",
      status: "M",
      added: 45,
      deleted: 10,
      beforeLines: 167,
      afterLines: 202,
    },
    {
      path: "web-v3/lib/mesh/pairing.ts",
      status: "M",
      added: 80,
      deleted: 15,
      beforeLines: 211,
      afterLines: 276,
    },
  ]);

  assert.equal(report.shouldComment, false);
  assert.equal(report.positive.hasPositiveMove, false);
  assert.equal(report.positive.totalLinesMovedOut, 0);
  assert.equal(report.advised.length, 0);
  assert.equal(renderMarkdown(report), "");
});

test("small tweak (<=50 lines) in a >1500L file does not spam an advisory comment", () => {
  const report = analyzeChanges([
    {
      path: "desktop-v3/src/main/update-service.ts",
      status: "M",
      added: 20,
      deleted: 15,
      beforeLines: 1747,
      afterLines: 1752,
    },
  ]);

  assert.equal(report.shouldComment, false);
  assert.equal(report.advised.length, 0);
  assert.equal(renderMarkdown(report), "");
});

test("growing a >1500L file by >50 lines emits calm Chinese advisory with exact drawer & extract-module hint", () => {
  const report = analyzeChanges([
    {
      path: "connector-v3/src/runtime/agent-config/drivers.ts",
      status: "M",
      added: 85,
      deleted: 5,
      beforeLines: 2781,
      afterLines: 2861,
    },
  ]);

  assert.equal(report.shouldComment, true);
  assert.equal(report.positive.hasPositiveMove, false);
  assert.equal(report.advised.length, 1);
  assert.equal(
    report.advised[0].drawerPath,
    "connector-v3/src/runtime/agent-config/vendor-drivers/<agent>.ts",
  );

  const md = renderMarkdown(report);
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /结构演进参考（非阻断）/);
  assert.match(md, /connector-v3\/src\/runtime\/agent-config\/drivers\.ts/);
  assert.match(md, /2781 -> 2861 \(\+80\)/);
  assert.match(md, /connector-v3\/src\/runtime\/agent-config\/vendor-drivers\/<agent>\.ts/);
  assert.match(md, /node scripts\/extract-module\.mjs/);
  assert.match(md, /不评分、不拦截合并/);
  assert.doesNotMatch(md, /正向拆分进展/);
});

test("domain destination mapping covers all 10 platform/subproject rules accurately", () => {
  const cases = [
    [
      "connector-v3/src/runtime/agent-config/drivers.ts",
      /connector-v3\/src\/runtime\/agent-config\/vendor-drivers\/<agent>\.ts/,
    ],
    [
      "connector-v3/src/services/agents-service.ts",
      /yarn new:service <name>/,
    ],
    [
      "connector-v3/src/host/connector-host.ts",
      /connector-v3\/src\/.*extract-module\.mjs/,
    ],
    [
      "server-v3/aa_control/infra/db/repositories.py",
      /server-v3\/aa_control\/infra\/db\/repos\/<domain>\.py/,
    ],
    [
      "server-v3/aa_control/services/auth_service.py",
      /server-v3\/aa_control\/services\//,
    ],
    [
      "web-v3/lib/mesh/device-tunnel.ts",
      /web-v3\/lib\/mesh\/tunnel\/<unit>\.ts/,
    ],
    [
      "web-v3/components/workbench/workbench-sidebar.tsx",
      /extract-module\.mjs/,
    ],
    [
      "desktop-v3/src/main/update-service.ts",
      /desktop-v3\/src\/main\//,
    ],
    [
      "ios-v3/AgentsAnywhere/App/AppModel.swift",
      /ios-v3\/Packages\/AAClientCore\//,
    ],
    [
      "android-v3/app/src/main/java/dev/agentsanywhere/v3/AppState.kt",
      /android-v3\/core\/.*android-v3\/app\/src\/main\/java\/dev\/agentsanywhere\/v3\/\{platform,bridge,ui\}\//,
    ],
  ];

  for (const [filePath, pattern] of cases) {
    const suggestion = suggestDestination(filePath);
    assert.match(
      suggestion.destination,
      pattern,
      `destination for ${filePath} (${suggestion.destination}) should match ${pattern}`,
    );
  }
});

test("moving lines OUT of a >1500L file into a new sibling module celebrates positive extraction and does NOT nag shrunk file", () => {
  const report = analyzeChanges([
    {
      path: "web-v3/lib/mesh/device-tunnel.ts",
      status: "M",
      added: 12,
      deleted: 232,
      beforeLines: 3437,
      afterLines: 3217,
    },
    {
      path: "web-v3/lib/mesh/tunnel/reconnect-backoff.ts",
      status: "A",
      added: 215,
      deleted: 0,
      beforeLines: 0,
      afterLines: 215,
    },
  ]);

  assert.equal(report.shouldComment, true);
  assert.equal(report.positive.hasPositiveMove, true);
  assert.equal(report.positive.totalLinesMovedOut, 220);
  assert.equal(report.positive.shrunkLargeFiles.length, 1);
  assert.equal(report.positive.newSiblingModules.length, 1);
  assert.equal(
    report.positive.newSiblingModules[0].path,
    "web-v3/lib/mesh/tunnel/reconnect-backoff.ts",
  );
  // Must NOT nag the shrunk file even though added + deleted = 244 > 50!
  assert.equal(report.advised.length, 0);

  const md = renderMarkdown(report);
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /正向拆分进展/);
  assert.match(md, /净迁出 \*\*220 行\*\*/);
  assert.match(md, /web-v3\/lib\/mesh\/device-tunnel\.ts.*3437 -> 3217/);
  assert.match(md, /`web-v3\/lib\/mesh\/tunnel\/reconnect-backoff\.ts`（215 行）/);
  assert.doesNotMatch(md, /顺手拆分建议/);
});

test("tiny bugfix deletion in a >1500L file without new sibling modules stays quiet", () => {
  const report = analyzeChanges([
    {
      path: "ios-v3/AgentsAnywhere/Conversation/ConversationChrome.swift",
      status: "M",
      added: 2,
      deleted: 8,
      beforeLines: 1561,
      afterLines: 1555,
    },
  ]);

  assert.equal(report.positive.totalLinesMovedOut, 6);
  assert.equal(report.positive.hasPositiveMove, false);
  assert.equal(report.shouldComment, false);
  assert.equal(renderMarkdown(report), "");
});

test("ignores generated, tests, _deprecated, and vendor files even when >1500L with >50 changes", () => {
  const report = analyzeChanges([
    {
      path: "connector-v3/generated/aa-v3-connector.ts",
      status: "M",
      added: 300,
      deleted: 10,
      beforeLines: 4000,
      afterLines: 4290,
    },
    {
      path: "web-v3/tests/workbench.test.ts",
      status: "M",
      added: 180,
      deleted: 20,
      beforeLines: 1900,
      afterLines: 2060,
    },
    {
      path: "_deprecated/v2/huge-legacy.ts",
      status: "M",
      added: 120,
      deleted: 0,
      beforeLines: 2500,
      afterLines: 2620,
    },
    {
      path: "vendor/aap/bundled.ts",
      status: "M",
      added: 200,
      deleted: 0,
      beforeLines: 3000,
      afterLines: 3200,
    },
  ]);

  assert.equal(report.shouldComment, false);
  assert.equal(report.analyzedCount, 0);
  assert.equal(report.ignoredCount, 4);
  assert.equal(report.advised.length, 0);
  assert.equal(renderMarkdown(report), "");
});

test("in-place churn (>50 total changed with afterLines >= beforeLines) and large additions (>50 added) trigger gentle advice", () => {
  const report = analyzeChanges([
    {
      // In-place rewrite: net 0, added+deleted = 60 > 50, after >= before
      path: "server-v3/aa_control/infra/db/repositories.py",
      status: "M",
      added: 30,
      deleted: 30,
      beforeLines: 4140,
      afterLines: 4140,
    },
    {
      // Net -10 shrink, yet added = 65 > 50 (stuffing new code into monolith while removing old)
      path: "android-v3/app/src/main/java/dev/agentsanywhere/v3/AppState.kt",
      status: "M",
      added: 65,
      deleted: 75,
      beforeLines: 6773,
      afterLines: 6763,
    },
  ]);

  assert.equal(report.shouldComment, true);
  assert.equal(report.advised.length, 2);
  assert.equal(report.positive.totalLinesMovedOut, 10);
});

test("large extraction turning a >1500L monolith into a facade (+117 / -4133) is celebrated and NOT nagged", () => {
  const report = analyzeChanges([
    {
      path: "server-v3/aa_control/infra/db/repositories.py",
      status: "M",
      added: 117,
      deleted: 4133,
      beforeLines: 4140,
      afterLines: 124,
    },
    {
      path: "web-v3/lib/mesh/device-tunnel.ts",
      status: "M",
      added: 426,
      deleted: 2588,
      beforeLines: 3437,
      afterLines: 1275,
    },
    {
      path: "web-v3/lib/mesh/tunnel/device-api.ts",
      status: "A",
      added: 941,
      deleted: 0,
      beforeLines: 0,
      afterLines: 941,
    },
  ]);

  assert.equal(report.shouldComment, true);
  assert.equal(report.advised.length, 0);
  assert.equal(report.positive.hasPositiveMove, true);
  assert.equal(report.positive.totalLinesMovedOut, 6178);
  assert.doesNotMatch(renderMarkdown(report), /顺手拆分建议/);
});

test("CLI smoke test against a real temporary git repository", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pr-advisor-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "AA Test"]);
  git(dir, ["config", "user.email", "test@agents-anywhere.local"]);

  const initialLarge = makeLines(LARGE_FILE_THRESHOLD + 100, "export const driverLine"); // 1600L
  const initialSmall = makeLines(80, "export const helperLine");
  const initialGenerated = makeLines(2000, "export const genLine");

  writeRepoFile(dir, "connector-v3/src/runtime/agent-config/drivers.ts", initialLarge);
  writeRepoFile(dir, "connector-v3/src/runtime/agent-config/backup-store.ts", initialSmall);
  writeRepoFile(dir, "connector-v3/generated/aa-v3-connector.ts", initialGenerated);
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "base"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);

  // 1. Clean commit: only small file + generated file changed
  writeRepoFile(
    dir,
    "connector-v3/src/runtime/agent-config/backup-store.ts",
    `${initialSmall}${makeLines(20, "export const extraHelper")}`,
  );
  writeRepoFile(
    dir,
    "connector-v3/generated/aa-v3-connector.ts",
    `${initialGenerated}${makeLines(120, "export const moreGen")}`,
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "clean change"]);
  const cleanSha = git(dir, ["rev-parse", "HEAD"]);

  const cleanMdPath = path.join(dir, "tmp-clean.md");
  const cleanJson = JSON.parse(
    runAdvisorCli(dir, [
      "--base",
      baseSha,
      "--head",
      cleanSha,
      "--markdown-out",
      cleanMdPath,
      "--json",
    ]),
  );
  assert.equal(cleanJson.shouldComment, false);
  assert.equal(cleanJson.ignoredCount, 1);
  assert.equal(fs.readFileSync(cleanMdPath, "utf8"), "");

  // 2. Growing >1500L file by >50 lines
  writeRepoFile(
    dir,
    "connector-v3/src/runtime/agent-config/drivers.ts",
    `${initialLarge}${makeLines(SIGNIFICANT_CHANGE_THRESHOLD + 25, "export const addedDriver")}`,
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "grow drivers"]);
  const growSha = git(dir, ["rev-parse", "HEAD"]);

  const growMdPath = path.join(dir, "tmp-grow.md");
  const growJson = JSON.parse(
    runAdvisorCli(dir, [
      "--base",
      baseSha,
      "--head",
      growSha,
      "--markdown-out",
      growMdPath,
      "--json",
    ]),
  );
  assert.equal(growJson.shouldComment, true);
  assert.equal(growJson.advised.length, 1);
  assert.equal(growJson.advised[0].beforeLines, 1600);
  assert.equal(growJson.advised[0].afterLines, 1675);
  const growMd = fs.readFileSync(growMdPath, "utf8");
  assert.ok(growMd.startsWith(MARKER));
  assert.match(growMd, /1600 -> 1675 \(\+75\)/);
  assert.match(growMd, /vendor-drivers\/<agent>\.ts/);
  assert.match(growMd, /extract-module\.mjs/);

  // 3. Extracting lines OUT of >1500L file into a new sibling module
  const shrunkLarge =
    `import { codexDriver } from "./vendor-drivers/codex.js";\n` +
    `export const registeredDrivers = [codexDriver];\n` +
    makeLines(1400, "export const driverLine");
  writeRepoFile(dir, "connector-v3/src/runtime/agent-config/drivers.ts", shrunkLarge);
  writeRepoFile(
    dir,
    "connector-v3/src/runtime/agent-config/vendor-drivers/codex.ts",
    `export const codexDriver = "codex";\n${makeLines(190, "export const codexLine")}`,
  );
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "extract codex driver"]);
  const extractSha = git(dir, ["rev-parse", "HEAD"]);

  const extractMdPath = path.join(dir, "tmp-extract.md");
  const extractJson = JSON.parse(
    runAdvisorCli(dir, [
      "--base",
      baseSha,
      "--head",
      extractSha,
      "--markdown-out",
      extractMdPath,
      "--json",
    ]),
  );
  assert.equal(extractJson.shouldComment, true);
  assert.equal(extractJson.positive.hasPositiveMove, true);
  assert.equal(extractJson.positive.totalLinesMovedOut, 198);
  assert.equal(extractJson.advised.length, 0);
  assert.ok(
    extractJson.positive.newSiblingModules.some(
      (m) => m.path === "connector-v3/src/runtime/agent-config/vendor-drivers/codex.ts",
    ),
  );
  const extractMd = fs.readFileSync(extractMdPath, "utf8");
  assert.match(extractMd, /正向拆分进展/);
  assert.match(extractMd, /198 行/);
  assert.match(extractMd, /vendor-drivers\/codex\.ts/);
  assert.doesNotMatch(extractMd, /顺手拆分建议/);

  // 4. --help exits 0 and prints usage
  const helpOut = runAdvisorCli(dir, ["--help"]);
  assert.match(helpOut, /--base <ref>/);
  assert.match(helpOut, /--markdown-out <path>/);
});
