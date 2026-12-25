#!/usr/bin/env node
/**
 * Advisory PR structure evolution checker for Agents Anywhere v3.
 *
 * Philosophy:
 * - Positive reinforcement first: celebrates lines moved OUT of `>1500`-line source files
 *   alongside new/smaller sibling modules added in the same subproject.
 * - Calm, non-blocking "touch-and-move" advice when a `>1500`-line file has `>50` lines
 *   changed without shrinking cleanly.
 * - Never scores, never grades, never blocks merge (always exits 0 in advisory mode).
 *
 * Usage:
 *   node scripts/pr-structure-advisor.mjs --base <ref> [--head <ref>] [--markdown-out <path>] [--json]
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);

export const MARKER = "<!-- aa-structure-advisor -->";
export const LARGE_FILE_THRESHOLD = 1500;
export const SIGNIFICANT_CHANGE_THRESHOLD = 50;
export const MIN_SOLO_SHRINK_LINES = 20;

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".py", ".swift", ".kt"]);

const EXCLUDED_PATH_SEGMENTS = [
  "generated/",
  "Generated/",
  "vendor/",
  "Vendor/",
  "_deprecated/",
  "_reference/",
  "tests/",
  "Tests/",
  "src/test/",
  "src/androidTest/",
  "out-mobile/",
  ".build/",
  "dist/",
  "node_modules/",
];

export function normalizeRepoPath(filePath) {
  return String(filePath ?? "")
    .replace(/\\/gu, "/")
    .replace(/^\.\//u, "");
}

export function isAnalyzableSourceFile(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (!norm) return false;
  const ext = path.posix.extname(norm);
  if (!SOURCE_EXTENSIONS.has(ext)) return false;
  for (const segment of EXCLUDED_PATH_SEGMENTS) {
    if (norm.startsWith(segment) || norm.includes(`/${segment}`)) {
      return false;
    }
  }
  return true;
}

export function getSubproject(filePath) {
  const norm = normalizeRepoPath(filePath);
  const slash = norm.indexOf("/");
  return slash === -1 ? "." : norm.slice(0, slash);
}

export function countLines(text) {
  if (!text || text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  if (text.charCodeAt(text.length - 1) === 10) lines -= 1;
  return lines;
}

export function suggestDestination(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (norm.startsWith("connector-v3/src/runtime/agent-config/")) {
    const drawerPath = "connector-v3/src/runtime/agent-config/vendor-drivers/<agent>.ts";
    return {
      drawerPath,
      destination: `\`${drawerPath}\``,
      commandHint: `node scripts/extract-module.mjs --from ${norm} --symbols <a,b> --to ${drawerPath}`,
      supportsExtractModule: true,
    };
  }
  if (norm.startsWith("connector-v3/src/services/")) {
    const drawerPath = "connector-v3/src/services/<domain>-service.ts";
    return {
      drawerPath,
      destination: "新建单一领域服务（`yarn new:service <name>`）",
      commandHint: "cd connector-v3 && corepack yarn new:service <name>",
      supportsExtractModule: true,
    };
  }
  if (norm.startsWith("connector-v3/src/")) {
    const drawerPath = "connector-v3/src/<module>.ts";
    return {
      drawerPath,
      destination: "同级精简模块（`connector-v3/src/`，可用 `node scripts/extract-module.mjs` 搬运）",
      commandHint: `node scripts/extract-module.mjs --from ${norm} --symbols <a,b> --to <target.ts>`,
      supportsExtractModule: true,
    };
  }
  if (norm.startsWith("server-v3/aa_control/infra/db/")) {
    const drawerPath = "server-v3/aa_control/infra/db/repos/<domain>.py";
    return {
      drawerPath,
      destination: `\`${drawerPath}\``,
      commandHint: null,
      supportsExtractModule: false,
    };
  }
  if (norm.startsWith("server-v3/aa_control/")) {
    const drawerPath = "server-v3/aa_control/services/<domain>_service.py";
    return {
      drawerPath,
      destination: `领域服务（\`server-v3/aa_control/services/\`）`,
      commandHint: null,
      supportsExtractModule: false,
    };
  }
  if (norm.startsWith("web-v3/lib/mesh/")) {
    const drawerPath = "web-v3/lib/mesh/tunnel/<unit>.ts";
    return {
      drawerPath,
      destination: `\`${drawerPath}\``,
      commandHint: `node scripts/extract-module.mjs --from ${norm} --symbols <a,b> --to ${drawerPath}`,
      supportsExtractModule: true,
    };
  }
  if (norm.startsWith("web-v3/")) {
    const drawerPath = "web-v3/<sibling-module>.ts";
    return {
      drawerPath,
      destination: "同级精简模块或自定义 Hook（可用 `node scripts/extract-module.mjs` 搬运）",
      commandHint: `node scripts/extract-module.mjs --from ${norm} --symbols <a,b> --to <target.ts>`,
      supportsExtractModule: true,
    };
  }
  if (norm.startsWith("desktop-v3/src/")) {
    const drawerPath = "desktop-v3/src/main/<module>.ts";
    return {
      drawerPath,
      destination: "独立主进程子模块（`desktop-v3/src/main/`）",
      commandHint: `node scripts/extract-module.mjs --from ${norm} --symbols <a,b> --to ${drawerPath}`,
      supportsExtractModule: true,
    };
  }
  if (norm.startsWith("ios-v3/")) {
    const drawerPath = "ios-v3/Packages/AAClientCore/";
    return {
      drawerPath,
      destination: "纯逻辑下沉至 `ios-v3/Packages/AAClientCore/`，或拆分为同级 Swift 视图/Coordinator",
      commandHint: null,
      supportsExtractModule: false,
    };
  }
  if (norm.startsWith("android-v3/")) {
    const drawerPath = "android-v3/core/";
    return {
      drawerPath,
      destination:
        "纯逻辑下沉至 `android-v3/core/`，或拆分为 `android-v3/app/src/main/java/dev/agentsanywhere/v3/{platform,bridge,ui}/` 下的独立模块",
      commandHint: null,
      supportsExtractModule: false,
    };
  }
  const ext = path.posix.extname(norm);
  const isTs = ext === ".ts" || ext === ".tsx";
  return {
    drawerPath: null,
    destination: isTs
      ? "同级精简模块（可用 `node scripts/extract-module.mjs` 搬运）"
      : "同级精简模块",
    commandHint: isTs
      ? `node scripts/extract-module.mjs --from ${norm} --symbols <a,b> --to <target${ext}>`
      : null,
    supportsExtractModule: isTs,
  };
}

export function formatLineDelta(delta) {
  if (delta > 0) return `+${delta}`;
  if (delta < 0) return `${delta}`;
  return "±0";
}

export function analyzeChanges(entries, options = {}) {
  const largeThreshold = options.largeFileThreshold ?? LARGE_FILE_THRESHOLD;
  const changeThreshold = options.significantChangeThreshold ?? SIGNIFICANT_CHANGE_THRESHOLD;
  const minSoloShrink = options.minSoloShrinkLines ?? MIN_SOLO_SHRINK_LINES;

  const analyzed = [];
  let ignoredCount = 0;

  for (const raw of entries ?? []) {
    const normPath = normalizeRepoPath(raw.path);
    if (!isAnalyzableSourceFile(normPath)) {
      ignoredCount += 1;
      continue;
    }
    const added = Number(raw.added ?? 0);
    const deleted = Number(raw.deleted ?? 0);
    const beforeLines = Number(raw.beforeLines ?? 0);
    const afterLines = Number(raw.afterLines ?? 0);
    const status =
      raw.status ?? (beforeLines === 0 && afterLines > 0 ? "A" : afterLines === 0 && beforeLines > 0 ? "D" : "M");

    analyzed.push({
      path: normPath,
      subproject: getSubproject(normPath),
      status,
      added,
      deleted,
      beforeLines,
      afterLines,
      netDelta: afterLines - beforeLines,
    });
  }

  const shrunkLargeFiles = [];
  const shrunkSubprojects = new Set();
  const advised = [];

  for (const item of analyzed) {
    const isLarge = item.beforeLines > largeThreshold || item.afterLines > largeThreshold;
    const isShrunkLarge = item.beforeLines > largeThreshold && item.afterLines < item.beforeLines;

    if (isShrunkLarge) {
      const reducedLines = item.beforeLines - item.afterLines;
      shrunkLargeFiles.push({
        path: item.path,
        subproject: item.subproject,
        beforeLines: item.beforeLines,
        afterLines: item.afterLines,
        reducedLines,
        added: item.added,
        deleted: item.deleted,
      });
      shrunkSubprojects.add(item.subproject);
    }

    const totalChanged = item.added + item.deleted;
    const netReduced = item.beforeLines - item.afterLines;
    const isExtractionFacade =
      isShrunkLarge && (item.afterLines <= largeThreshold || netReduced >= item.added);
    const shouldAdvise =
      isLarge &&
      !isExtractionFacade &&
      ((totalChanged > changeThreshold && item.afterLines >= item.beforeLines) ||
        item.added > changeThreshold);

    if (shouldAdvise) {
      const suggestion = suggestDestination(item.path);
      advised.push({
        path: item.path,
        subproject: item.subproject,
        beforeLines: item.beforeLines,
        afterLines: item.afterLines,
        netDelta: item.netDelta,
        added: item.added,
        deleted: item.deleted,
        totalChanged,
        ...suggestion,
      });
    }
  }

  shrunkLargeFiles.sort((a, b) => b.reducedLines - a.reducedLines || a.path.localeCompare(b.path));
  advised.sort((a, b) => b.netDelta - a.netDelta || b.totalChanged - a.totalChanged || a.path.localeCompare(b.path));

  const newSiblingModules = [];

  if (shrunkSubprojects.size > 0) {
    for (const item of analyzed) {
      if (!shrunkSubprojects.has(item.subproject)) continue;
      if (item.afterLines <= 0 || item.afterLines > largeThreshold) continue;
      if (item.status === "A" || item.beforeLines === 0) {
        newSiblingModules.push({
          path: item.path,
          subproject: item.subproject,
          afterLines: item.afterLines,
          added: item.added,
        });
      }
    }
  }

  newSiblingModules.sort((a, b) => b.afterLines - a.afterLines || a.path.localeCompare(b.path));

  const totalLinesMovedOut = shrunkLargeFiles.reduce((sum, f) => sum + f.reducedLines, 0);
  const hasPositiveMove =
    totalLinesMovedOut > 0 &&
    (newSiblingModules.length > 0 || totalLinesMovedOut >= minSoloShrink);

  const shouldComment = hasPositiveMove || advised.length > 0;

  return {
    shouldComment,
    thresholds: {
      largeFileLines: largeThreshold,
      significantChangeLines: changeThreshold,
    },
    analyzedCount: analyzed.length,
    ignoredCount,
    positive: {
      hasPositiveMove,
      totalLinesMovedOut,
      shrunkLargeFiles,
      newSiblingModules,
    },
    advised,
  };
}

export function renderMarkdown(report) {
  if (!report || !report.shouldComment) {
    return "";
  }

  const lines = [MARKER, "### 结构演进参考（非阻断）", ""];

  if (report.positive?.hasPositiveMove) {
    lines.push("#### 正向拆分进展");
    lines.push("");
    lines.push(
      `本次 PR 从 \`>${report.thresholds.largeFileLines}\` 行大文件中净迁出 **${report.positive.totalLinesMovedOut} 行** 代码，持续让核心大文件更轻盈：`,
    );
    lines.push("");
    for (const file of report.positive.shrunkLargeFiles) {
      lines.push(
        `- \`${file.path}\`：${file.beforeLines} -> ${file.afterLines} 行（\`-${file.reducedLines}\`）`,
      );
    }

    if (report.positive.newSiblingModules.length > 0) {
      lines.push("");
      lines.push("同子项目新增的精简模块：");
      for (const mod of report.positive.newSiblingModules) {
        lines.push(`- \`${mod.path}\`（${mod.afterLines} 行）`);
      }
    }
    lines.push("");
  }

  if (report.advised?.length > 0) {
    lines.push("#### 顺手拆分建议（「碰了就搬一块」）");
    lines.push("");
    lines.push(
      `以下文件超过 ${report.thresholds.largeFileLines} 行且本次改动超过 ${report.thresholds.significantChangeLines} 行。如果本次改动包含可独立抽离的职责，欢迎顺手迁入对应抽屉或同级小模块：`,
    );
    lines.push("");
    lines.push("| 文件 | 行数变化 | 建议去向 |");
    lines.push("| --- | --- | --- |");
    for (const item of report.advised) {
      const deltaStr = formatLineDelta(item.netDelta);
      const changeCol = `${item.beforeLines} -> ${item.afterLines} (${deltaStr})，\`+${item.added} / -${item.deleted}\``;
      lines.push(`| \`${item.path}\` | ${changeCol} | ${item.destination} |`);
    }

    const hasTsExtract = report.advised.some((item) => item.supportsExtractModule);
    if (hasTsExtract) {
      lines.push("");
      lines.push(
        "TypeScript 文件可使用 `node scripts/extract-module.mjs --from <src> --symbols <a,b> --to <dst>` 自动搬运顶层声明并同步引用。",
      );
    }
    lines.push("");
  }

  lines.push(
    "> 本提示仅作结构演进参考，不评分、不拦截合并；按本次改动实际边界自行取舍即可。",
  );

  return `${lines.join("\n")}\n`;
}

function execGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function parseNumstatZ(output) {
  const records = [];
  if (!output) return records;
  const parts = output.split("\0");
  for (const part of parts) {
    if (!part) continue;
    const firstTab = part.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = part.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const addedRaw = part.slice(0, firstTab);
    const deletedRaw = part.slice(firstTab + 1, secondTab);
    const filePath = part.slice(secondTab + 1);
    if (addedRaw === "-" || deletedRaw === "-") continue;
    records.push({
      path: normalizeRepoPath(filePath),
      added: Number.parseInt(addedRaw, 10) || 0,
      deleted: Number.parseInt(deletedRaw, 10) || 0,
    });
  }
  return records;
}

function parseNameStatusZ(output) {
  const map = new Map();
  if (!output) return map;
  const parts = output.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const filePath = parts[i + 1];
    if (!status || !filePath) continue;
    map.set(normalizeRepoPath(filePath), status.slice(0, 1));
  }
  return map;
}

function readGitFileLineCount(ref, filePath, cwd) {
  try {
    const content = execGit(["show", `${ref}:${filePath}`], cwd);
    return countLines(content);
  } catch {
    return 0;
  }
}

export function collectGitChanges({ base, head = "HEAD", cwd = process.cwd() }) {
  const numstatOut = execGit(["diff", "--numstat", "--no-renames", "-z", base, head], cwd);
  const nameStatusOut = execGit(["diff", "--name-status", "--no-renames", "-z", base, head], cwd);

  const numstats = parseNumstatZ(numstatOut);
  const statuses = parseNameStatusZ(nameStatusOut);

  const entries = [];
  for (const rec of numstats) {
    const status = statuses.get(rec.path) ?? "M";
    if (!isAnalyzableSourceFile(rec.path)) {
      entries.push({
        path: rec.path,
        status,
        added: rec.added,
        deleted: rec.deleted,
        beforeLines: 0,
        afterLines: 0,
      });
      continue;
    }

    const beforeLines = status === "A" ? 0 : readGitFileLineCount(base, rec.path, cwd);
    const afterLines = status === "D" ? 0 : readGitFileLineCount(head, rec.path, cwd);

    entries.push({
      path: rec.path,
      status,
      added: rec.added,
      deleted: rec.deleted,
      beforeLines,
      afterLines,
    });
  }

  return entries;
}

export function runAdvisor({ base, head = "HEAD", cwd = process.cwd() }) {
  const entries = collectGitChanges({ base, head, cwd });
  const analysis = analyzeChanges(entries);
  const markdown = renderMarkdown(analysis);
  return {
    base,
    head,
    ...analysis,
    markdown,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    base: null,
    head: "HEAD",
    cwd: process.cwd(),
    markdownOut: null,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--base") {
      opts.base = argv[++i] ?? null;
    } else if (arg.startsWith("--base=")) {
      opts.base = arg.slice("--base=".length);
    } else if (arg === "--head") {
      opts.head = argv[++i] ?? "HEAD";
    } else if (arg.startsWith("--head=")) {
      opts.head = arg.slice("--head=".length);
    } else if (arg === "--cwd") {
      opts.cwd = argv[++i] ?? process.cwd();
    } else if (arg.startsWith("--cwd=")) {
      opts.cwd = arg.slice("--cwd=".length);
    } else if (arg === "--markdown-out") {
      opts.markdownOut = argv[++i] ?? null;
    } else if (arg.startsWith("--markdown-out=")) {
      opts.markdownOut = arg.slice("--markdown-out=".length);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

export function printUsage() {
  console.log(`Usage:
  node scripts/pr-structure-advisor.mjs --base <ref> [--head <ref>] [options]

Options:
  --base <ref>           Base git ref/SHA to diff against (defaults to HEAD~1)
  --head <ref>           Head git ref/SHA to inspect (defaults to HEAD)
  --markdown-out <path>  Write rendered PR advisory Markdown to <path> (empty file when clean)
  --json                 Print full JSON report to stdout
  --cwd <dir>            Git repository working directory (defaults to process.cwd())
  -h, --help             Show this help message

Philosophy:
  Advisory only (always exits 0 in advisory mode). Celebrates lines moved out of >1500-line
  source files and offers calm, non-blocking destination hints when a >1500-line file has >50
  changed lines.`);
}

function writeMarkdownFile(outPath, content) {
  if (!outPath) return;
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, "utf8");
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[pr-structure-advisor] ${err instanceof Error ? err.message : String(err)}`);
    printUsage();
    process.exit(0);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  const base = opts.base || "HEAD~1";
  const head = opts.head || "HEAD";

  try {
    const report = runAdvisor({ base, head, cwd: opts.cwd });
    writeMarkdownFile(opts.markdownOut, report.markdown);

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.shouldComment) {
      process.stdout.write(report.markdown);
    } else {
      console.log("[pr-structure-advisor] No advisory comment needed (shouldComment: false).");
    }
  } catch (err) {
    const warning = err instanceof Error ? err.message : String(err);
    writeMarkdownFile(opts.markdownOut, "");
    const fallback = {
      base,
      head,
      shouldComment: false,
      warning,
      thresholds: {
        largeFileLines: LARGE_FILE_THRESHOLD,
        significantChangeLines: SIGNIFICANT_CHANGE_THRESHOLD,
      },
      analyzedCount: 0,
      ignoredCount: 0,
      positive: {
        hasPositiveMove: false,
        totalLinesMovedOut: 0,
        shrunkLargeFiles: [],
        newSiblingModules: [],
      },
      advised: [],
      markdown: "",
    };
    if (opts.json) {
      console.log(JSON.stringify(fallback, null, 2));
    } else {
      console.warn(`[pr-structure-advisor] Advisory skipped cleanly: ${warning}`);
    }
  }

  // Advisory mode NEVER blocks merge or fails CI.
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main();
}
