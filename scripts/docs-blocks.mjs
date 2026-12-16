#!/usr/bin/env node
/**
 * Agents Anywhere — Bilingual Block-Aligned Documentation CLI & CI Guard
 *
 * Syntax inside managed Markdown files:
 *   <!-- aa:block id="namespace.topic" -->
 *   ...markdown content...
 *   <!-- /aa:block -->
 *
 * Optional attribute for genuinely single-locale content (e.g. regional QR codes):
 *   <!-- aa:block id="readme.community-cn" lang-only="zh-CN" -->
 *
 * Cross-file & arbitrary-order mapping:
 *   Blocks are indexed globally by `id`, not by filename or heading order.
 *   A block in `docs/zh-CN/architecture.md` may correspond to any section in
 *   `docs/en/architecture.md` or `docs/en/transport.md` at any position.
 *
 * Commands:
 *   node scripts/docs-blocks.mjs check [--json]
 *   node scripts/docs-blocks.mjs lock [block-id ...]
 *   node scripts/docs-blocks.mjs review [--stale] [block-id ...]
 *   node scripts/docs-blocks.mjs map [--json]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(REPO_ROOT, "docs/blocks.config.json");
const LOCK_PATH = path.join(REPO_ROOT, "docs/blocks.lock.json");

const OPEN_TAG_RE = /^<!--\s*aa:block\s+([^>]+?)\s*-->$/;
const CLOSE_TAG_RE = /^<!--\s*\/aa:block\s*-->$/;
const ATTR_RE = /([a-z-]+)="([^"]+)"/g;
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function normalizeBlockContent(raw) {
  return raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .trim();
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Parse a single managed markdown file into blocks, verifying balanced tags
 * and checking whether any non-whitespace/non-comment text leaks outside blocks.
 */
function parseMarkdownBlocks(relPath, locale) {
  const absPath = path.join(REPO_ROOT, relPath);
  if (!fs.existsSync(absPath)) {
    return { blocks: [], errors: [`Missing managed ${locale} file: ${relPath}`] };
  }
  const raw = fs.readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");
  const lines = raw.split("\n");

  const blocks = [];
  const errors = [];
  let current = null;
  let inFence = false;
  let outsideLines = [];

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      if (current) current.lines.push(line);
      else outsideLines.push({ lineNo, text: trimmed });
      continue;
    }

    if (!inFence) {
      const openMatch = trimmed.match(OPEN_TAG_RE);
      if (openMatch) {
        if (current) {
          errors.push(
            `${relPath}:${lineNo}: nested aa:block inside "${current.id}" (started at line ${current.startLine})`
          );
          continue;
        }
        const attrs = {};
        for (const m of openMatch[1].matchAll(ATTR_RE)) {
          attrs[m[1]] = m[2];
        }
        if (!attrs.id || !ID_RE.test(attrs.id)) {
          errors.push(`${relPath}:${lineNo}: invalid or missing block id in "${trimmed}"`);
          continue;
        }
        if (attrs["lang-only"] && attrs["lang-only"] !== locale) {
          errors.push(
            `${relPath}:${lineNo}: block "${attrs.id}" declares lang-only="${attrs["lang-only"]}" inside ${locale} file`
          );
        }
        current = {
          id: attrs.id,
          locale,
          file: relPath,
          startLine: lineNo,
          endLine: lineNo,
          langOnly: attrs["lang-only"] ?? null,
          lines: [],
        };
        continue;
      }

      if (CLOSE_TAG_RE.test(trimmed)) {
        if (!current) {
          errors.push(`${relPath}:${lineNo}: stray <!-- /aa:block --> without opening tag`);
          continue;
        }
        current.endLine = lineNo;
        const normalized = normalizeBlockContent(current.lines.join("\n"));
        if (!normalized) {
          errors.push(`${relPath}:${current.startLine}: empty block "${current.id}"`);
        }
        blocks.push({
          id: current.id,
          locale: current.locale,
          file: current.file,
          startLine: current.startLine,
          endLine: current.endLine,
          langOnly: current.langOnly,
          content: normalized,
          sha256: sha256(normalized),
        });
        current = null;
        continue;
      }
    }

    if (current) {
      current.lines.push(line);
    } else if (trimmed !== "" && !trimmed.startsWith("<!--")) {
      outsideLines.push({ lineNo, text: trimmed });
    }
  }

  if (current) {
    errors.push(`${relPath}:${current.startLine}: unclosed aa:block "${current.id}"`);
  }

  if (outsideLines.length > 0) {
    const sample = outsideLines[0];
    errors.push(
      `${relPath}:${sample.lineNo}: untracked content outside any aa:block ("${sample.text.slice(0, 60)}")`
    );
  }

  return { blocks, errors };
}

function collectAllBlocks(config) {
  const byLocale = { "zh-CN": new Map(), en: new Map() };
  const errors = [];

  for (const locale of ["zh-CN", "en"]) {
    const files = config.locales?.[locale] ?? [];
    for (const relPath of files) {
      const parsed = parseMarkdownBlocks(relPath, locale);
      errors.push(...parsed.errors);
      for (const block of parsed.blocks) {
        if (byLocale[locale].has(block.id)) {
          const prev = byLocale[locale].get(block.id);
          errors.push(
            `Duplicate ${locale} block id "${block.id}" in ${block.file}:${block.startLine} (already defined in ${prev.file}:${prev.startLine})`
          );
        } else {
          byLocale[locale].set(block.id, block);
        }
      }
    }
  }

  const allIds = [...new Set([...byLocale["zh-CN"].keys(), ...byLocale.en.keys()])].sort();
  return { byLocale, allIds, errors };
}

function stripCodeFences(raw) {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  let inFence = false;
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        inFence = !inFence;
        return "";
      }
      return inFence ? "" : line;
    })
    .join("\n");
}

function checkLinksAndHygiene(config) {
  const errors = [];
  const files = new Set([
    ...(config.locales?.["zh-CN"] ?? []),
    ...(config.locales?.en ?? []),
    ...(config.hygieneFiles ?? []),
  ]);
  const allowDeprecated = new Set(config.allowDeprecatedLinkFiles ?? []);
  const mdLinkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;
  const htmlHrefRe = /\b(?:href|src)="([^"]+)"/g;

  for (const relPath of [...files].sort()) {
    const absPath = path.join(REPO_ROOT, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Missing hygiene-checked doc file: ${relPath}`);
      continue;
    }
    const raw = fs.readFileSync(absPath, "utf8");
    const cleaned = stripCodeFences(raw);
    const dir = path.dirname(absPath);

    // Forbid local machine file:/// links (markdown link targets or absolute OS paths).
    if (/\]\(file:\/\/\//i.test(cleaned) || /file:\/\/\/(?:Users|home|root|var|tmp|[A-Za-z]:)\//i.test(cleaned)) {
      errors.push(`${relPath}: contains forbidden local machine URL (file:///)`);
    }

    const targets = [];
    for (const m of cleaned.matchAll(mdLinkRe)) {
      const rawTarget = m[1].trim().split(/\s+/)[0];
      targets.push(rawTarget);
    }
    for (const m of cleaned.matchAll(htmlHrefRe)) {
      targets.push(m[1].trim());
    }

    for (const rawTarget of targets) {
      if (
        !rawTarget ||
        rawTarget.startsWith("http://") ||
        rawTarget.startsWith("https://") ||
        rawTarget.startsWith("mailto:") ||
        rawTarget.startsWith("blob:") ||
        rawTarget.startsWith("#") ||
        rawTarget.startsWith("drive:/") ||
        rawTarget.startsWith("aa-lan://") ||
        rawTarget.startsWith("app://") ||
        rawTarget.startsWith("aa-app://")
      ) {
        continue;
      }
      const [filePart] = rawTarget.split("#");
      if (!filePart) continue;
      const resolved = path.resolve(dir, filePart);
      if (!fs.existsSync(resolved)) {
        errors.push(`${relPath}: broken relative link "${rawTarget}"`);
        continue;
      }
      const relResolved = path.relative(REPO_ROOT, resolved).replace(/\\/g, "/");
      if (
        (relResolved.startsWith("_deprecated/") || relResolved.includes("/_deprecated/")) &&
        !allowDeprecated.has(relPath)
      ) {
        errors.push(`${relPath}: active doc links into deprecated archive "${rawTarget}"`);
      }
    }
  }

  return errors;
}

function checkMirrors(config) {
  const errors = [];
  for (const pair of config.exactMirrors ?? []) {
    const aPath = path.join(REPO_ROOT, pair.source);
    const bPath = path.join(REPO_ROOT, pair.mirror);
    if (!fs.existsSync(aPath) || !fs.existsSync(bPath)) {
      errors.push(`Missing mirror file pair: ${pair.source} <-> ${pair.mirror}`);
      continue;
    }
    if (fs.readFileSync(aPath, "utf8") !== fs.readFileSync(bPath, "utf8")) {
      errors.push(`Exact mirror drift: ${pair.source} !== ${pair.mirror}`);
    }
  }
  return errors;
}

function checkVersionSync(config) {
  const errors = [];
  const versionPkg = readJson(path.join(REPO_ROOT, "connector-v3/package.json"));
  const expectedVersion = versionPkg.version;
  for (const relPath of config.versionSyncedFiles ?? []) {
    const absPath = path.join(REPO_ROOT, relPath);
    if (!fs.existsSync(absPath)) {
      errors.push(`Missing version-synced doc: ${relPath}`);
      continue;
    }
    const text = fs.readFileSync(absPath, "utf8");
    if (!text.includes(expectedVersion)) {
      errors.push(
        `${relPath}: does not reference current v3 version "${expectedVersion}" (from connector-v3/package.json)`
      );
    }
  }
  return errors;
}

function evaluateParityAndLock(allIds, byLocale, lock) {
  const errors = [];
  const stale = [];
  const lockedBlocks = lock?.blocks ?? {};

  for (const id of allIds) {
    const zh = byLocale["zh-CN"].get(id);
    const en = byLocale.en.get(id);
    const isZhOnly = zh?.langOnly === "zh-CN" && !en;
    const isEnOnly = en?.langOnly === "en" && !zh;

    if (!zh && !isEnOnly) {
      errors.push(`MISSING zh-CN block "${id}" (present in ${en.file}:${en.startLine})`);
      continue;
    }
    if (!en && !isZhOnly) {
      errors.push(`MISSING en block "${id}" (present in ${zh.file}:${zh.startLine})`);
      continue;
    }

    const lockEntry = lockedBlocks[id];
    if (!lockEntry) {
      stale.push({
        id,
        reason: "unlocked",
        zh: zh ? { file: zh.file, line: zh.startLine, sha256: zh.sha256 } : null,
        en: en ? { file: en.file, line: en.startLine, sha256: en.sha256 } : null,
      });
      errors.push(
        `UNLOCKED block "${id}": not yet recorded in docs/blocks.lock.json — review and run "node scripts/docs-blocks.mjs lock ${id}"`
      );
      continue;
    }

    const zhChanged = zh ? lockEntry["zh-CN"]?.sha256 !== zh.sha256 || lockEntry["zh-CN"]?.file !== zh.file : Boolean(lockEntry["zh-CN"]);
    const enChanged = en ? lockEntry.en?.sha256 !== en.sha256 || lockEntry.en?.file !== en.file : Boolean(lockEntry.en);

    if (zhChanged || enChanged) {
      const reason =
        zhChanged && !enChanged
          ? "zh-CN updated; en needs review"
          : !zhChanged && enChanged
            ? "en updated; zh-CN needs review"
            : "both updated; lock needs refresh";
      stale.push({
        id,
        reason,
        zh: zh ? { file: zh.file, line: zh.startLine, sha256: zh.sha256 } : null,
        en: en ? { file: en.file, line: en.startLine, sha256: en.sha256 } : null,
      });
      errors.push(
        `STALE block "${id}" (${reason}): zh=${zh ? `${zh.file}:${zh.startLine}` : "-"} | en=${en ? `${en.file}:${en.startLine}` : "-"}`
      );
    }
  }

  for (const lockedId of Object.keys(lockedBlocks)) {
    if (!byLocale["zh-CN"].has(lockedId) && !byLocale.en.has(lockedId)) {
      errors.push(
        `ORPHAN lock entry "${lockedId}" in docs/blocks.lock.json (block no longer exists in any managed doc)`
      );
    }
  }

  return { errors, stale };
}

function cmdCheck(asJson) {
  const config = readJson(CONFIG_PATH);
  const lock = fs.existsSync(LOCK_PATH) ? readJson(LOCK_PATH) : { version: 1, blocks: {} };
  const { byLocale, allIds, errors: parseErrors } = collectAllBlocks(config);
  const { errors: parityErrors, stale } = evaluateParityAndLock(allIds, byLocale, lock);
  const mirrorErrors = checkMirrors(config);
  const linkErrors = checkLinksAndHygiene(config);
  const versionErrors = checkVersionSync(config);

  const allErrors = [
    ...parseErrors,
    ...parityErrors,
    ...mirrorErrors,
    ...linkErrors,
    ...versionErrors,
  ];

  const summary = {
    ok: allErrors.length === 0,
    totalBlocks: allIds.length,
    zhFiles: config.locales?.["zh-CN"]?.length ?? 0,
    enFiles: config.locales?.en?.length ?? 0,
    staleBlocks: stale.length,
    errors: allErrors,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else if (allErrors.length === 0) {
    console.log(
      `docs-blocks check passed: ${allIds.length} blocks aligned across ${summary.zhFiles} zh-CN + ${summary.enFiles} en files, mirrors/links/versions clean.`
    );
  } else {
    console.error(`docs-blocks check failed (${allErrors.length} issue(s)):\n`);
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    if (stale.length > 0) {
      console.error(`\nTip: run "node scripts/docs-blocks.mjs review --stale" to proofread changed blocks.`);
    }
  }

  process.exit(allErrors.length === 0 ? 0 : 1);
}

function cmdLock(targetIds) {
  const config = readJson(CONFIG_PATH);
  const existing = fs.existsSync(LOCK_PATH) ? readJson(LOCK_PATH) : { version: 1, blocks: {} };
  const { byLocale, allIds, errors: parseErrors } = collectAllBlocks(config);

  if (parseErrors.length > 0) {
    console.error("Cannot lock while block syntax errors exist:");
    for (const err of parseErrors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const filterSet = targetIds.length > 0 ? new Set(targetIds) : null;
  const nextBlocks = {};

  for (const id of allIds) {
    const zh = byLocale["zh-CN"].get(id);
    const en = byLocale.en.get(id);
    const isZhOnly = zh?.langOnly === "zh-CN" && !en;
    const isEnOnly = en?.langOnly === "en" && !zh;
    if ((!zh && !isEnOnly) || (!en && !isZhOnly)) {
      console.error(`Cannot lock unpaired block "${id}" (missing one locale).`);
      process.exit(1);
    }
    if (filterSet && !filterSet.has(id)) {
      if (existing.blocks?.[id]) nextBlocks[id] = existing.blocks[id];
      continue;
    }
    const entry = {};
    if (zh) entry["zh-CN"] = { file: zh.file, line: zh.startLine, sha256: zh.sha256 };
    if (en) entry.en = { file: en.file, line: en.startLine, sha256: en.sha256 };
    if (zh?.langOnly || en?.langOnly) entry.langOnly = zh?.langOnly ?? en?.langOnly;
    nextBlocks[id] = entry;
  }

  const sortedBlocks = Object.fromEntries(
    Object.keys(nextBlocks)
      .sort()
      .map((k) => [k, nextBlocks[k]])
  );

  const payload = { version: 1, blocks: sortedBlocks };
  fs.writeFileSync(LOCK_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(
    `Updated docs/blocks.lock.json (${Object.keys(sortedBlocks).length} block(s) locked).`
  );
}

function cmdReview(args) {
  const onlyStale = args.includes("--stale");
  const ids = args.filter((a) => !a.startsWith("--"));
  const config = readJson(CONFIG_PATH);
  const lock = fs.existsSync(LOCK_PATH) ? readJson(LOCK_PATH) : { version: 1, blocks: {} };
  const { byLocale, allIds } = collectAllBlocks(config);
  const { stale } = evaluateParityAndLock(allIds, byLocale, lock);
  const staleMap = new Map(stale.map((s) => [s.id, s.reason]));

  let selected = allIds;
  if (ids.length > 0) {
    selected = ids.filter((id) => byLocale["zh-CN"].has(id) || byLocale.en.has(id));
  } else if (onlyStale) {
    selected = stale.map((s) => s.id);
  }

  if (selected.length === 0) {
    console.log(onlyStale ? "No stale blocks — all bilingual blocks match docs/blocks.lock.json." : "No matching blocks found.");
    return;
  }

  for (const id of selected) {
    const zh = byLocale["zh-CN"].get(id);
    const en = byLocale.en.get(id);
    const status = staleMap.get(id) ?? "aligned";
    console.log("=".repeat(78));
    console.log(`BLOCK: ${id}   [${status}]`);
    console.log("-".repeat(78));
    if (zh) {
      console.log(`[zh-CN] ${zh.file}:${zh.startLine}-${zh.endLine} (${zh.sha256})`);
      console.log(zh.content);
    } else {
      console.log("[zh-CN] <none>");
    }
    console.log("-".repeat(78));
    if (en) {
      console.log(`[en]    ${en.file}:${en.startLine}-${en.endLine} (${en.sha256})`);
      console.log(en.content);
    } else {
      console.log("[en]    <none>");
    }
    console.log("");
  }
}

function cmdMap(asJson) {
  const config = readJson(CONFIG_PATH);
  const { byLocale, allIds } = collectAllBlocks(config);
  const rows = allIds.map((id) => {
    const zh = byLocale["zh-CN"].get(id);
    const en = byLocale.en.get(id);
    return {
      id,
      "zh-CN": zh ? `${zh.file}:${zh.startLine}-${zh.endLine}` : null,
      en: en ? `${en.file}:${en.startLine}-${en.endLine}` : null,
    };
  });

  if (asJson) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  console.log("| Block ID | zh-CN | en |");
  console.log("| --- | --- | --- |");
  for (const r of rows) {
    console.log(`| \`${r.id}\` | ${r["zh-CN"] ?? "—"} | ${r.en ?? "—"} |`);
  }
}

const [, , cmd = "check", ...rest] = process.argv;
switch (cmd) {
  case "check":
    cmdCheck(rest.includes("--json"));
    break;
  case "lock":
    cmdLock(rest.filter((a) => !a.startsWith("--")));
    break;
  case "review":
    cmdReview(rest);
    break;
  case "map":
    cmdMap(rest.includes("--json"));
    break;
  default:
    console.error("Usage: node scripts/docs-blocks.mjs <check|lock|review|map> [options]");
    process.exit(2);
}
