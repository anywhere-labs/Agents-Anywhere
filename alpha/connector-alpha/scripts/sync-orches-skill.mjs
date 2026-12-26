#!/usr/bin/env node
/**
 * Syncs `skills/agents-anywhere/{SKILL.md,references/tools.md}` into embedded TypeScript string
 * constants so `orches skill print/install` (including Desktop's single-file esbuild bundle) and
 * `web-v3`'s Orches CLI Landing copy button always serve the exact canonical skill text.
 *
 * Usage:
 *   node scripts/sync-orches-skill.mjs generate
 *   node scripts/sync-orches-skill.mjs check
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const connectorDir = path.resolve(here, "..");
const parentDir = path.dirname(connectorDir);
const isAlphaLayout =
  path.basename(connectorDir).endsWith("-alpha") || path.basename(parentDir) === "alpha";
const repoRoot = existsSync(path.join(parentDir, "skills", "agents-anywhere", "SKILL.md"))
  ? parentDir
  : existsSync(path.join(path.dirname(parentDir), "skills", "agents-anywhere", "SKILL.md"))
    ? path.dirname(parentDir)
    : path.resolve(here, "..", "..");
const orchesCliDir = isAlphaLayout
  ? existsSync(path.join(parentDir, "orches-cli-alpha"))
    ? path.join(parentDir, "orches-cli-alpha")
    : null
  : path.join(repoRoot, "orches-cli");
const webDir =
  isAlphaLayout && existsSync(path.join(parentDir, "web-alpha"))
    ? path.join(parentDir, "web-alpha")
    : path.join(repoRoot, "web-v3");
const skillDir = path.join(repoRoot, "skills", "agents-anywhere");
const skillMdPath = path.join(skillDir, "SKILL.md");
const toolsMdPath = path.join(skillDir, "references", "tools.md");

const mode = process.argv[2] ?? "generate";
if (mode !== "generate" && mode !== "check") {
  console.error(`Usage: node scripts/sync-orches-skill.mjs [generate|check]`);
  process.exit(2);
}

const skillMd = readFileSync(skillMdPath, "utf8");
const toolsMd = readFileSync(toolsMdPath, "utf8");

// Guard against SKILL.md frontmatter exceeding Codex/Agent Skills specification limits (max 1024 chars).
const MAX_SKILL_DESCRIPTION_CHARS = 1024;
function validateSkillFrontmatter(markdown) {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(markdown);
  if (!fmMatch) {
    throw new Error("skills/agents-anywhere/SKILL.md is missing YAML frontmatter");
  }
  const fm = fmMatch[1];
  const nameMatch = /^name:\s*(.+?)\s*$/m.exec(fm);
  if (!nameMatch || nameMatch[1].trim() !== "agents-anywhere") {
    throw new Error(`SKILL.md frontmatter name must be 'agents-anywhere', got ${JSON.stringify(nameMatch?.[1])}`);
  }
  const lines = fm.split(/\r?\n/);
  const descIdx = lines.findIndex((l) => /^description:\s*/.test(l));
  if (descIdx === -1) {
    throw new Error("SKILL.md frontmatter is missing 'description'");
  }
  const firstRest = lines[descIdx].replace(/^description:\s*/, "").trim();
  let description = "";
  if (firstRest === "|" || firstRest === ">" || firstRest === "|-" || firstRest === ">-") {
    const blockLines = [];
    for (let i = descIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^\S/.test(line)) break;
      blockLines.push(line.replace(/^[ \t]{2}/, ""));
    }
    const raw = blockLines.join(firstRest.startsWith(">") ? " " : "\n");
    description = firstRest.endsWith("-") ? raw.trimEnd() : `${raw.trimEnd()}\n`;
  } else {
    description = firstRest.replace(/^["']|["']$/g, "");
  }
  const trimmedLen = description.trim().length;
  if (trimmedLen === 0) {
    throw new Error("SKILL.md frontmatter description must not be empty");
  }
  if (trimmedLen > MAX_SKILL_DESCRIPTION_CHARS) {
    throw new Error(
      `SKILL.md frontmatter description is too long (${trimmedLen} chars; max ${MAX_SKILL_DESCRIPTION_CHARS})`,
    );
  }
}
validateSkillFrontmatter(skillMd);

function renderTsModule(includeTools) {
  const lines = [
    "// AUTO-GENERATED from skills/agents-anywhere/ — do not edit by hand.",
    "// Regenerate with: cd connector-v3 && node scripts/sync-orches-skill.mjs generate",
    "",
    `export const ORCHES_SKILL_NAME = "agents-anywhere" as const;`,
    `export const ORCHES_SKILL_MD = ${JSON.stringify(skillMd)};`,
  ];
  if (includeTools) {
    lines.push(`export const ORCHES_SKILL_TOOLS_MD = ${JSON.stringify(toolsMd)};`);
  }
  lines.push("");
  return lines.join("\n");
}

const targets = [
  {
    file: path.join(connectorDir, "src", "cli", "orches-skill-bundle.ts"),
    content: renderTsModule(true),
  },
  {
    file: path.join(webDir, "lib", "orches", "skill-bundle.ts"),
    content: renderTsModule(false),
  },
  ...(orchesCliDir
    ? [
        {
          file: path.join(orchesCliDir, "internal", "skill", "assets", "SKILL.md"),
          content: skillMd,
        },
        {
          file: path.join(orchesCliDir, "internal", "skill", "assets", "references", "tools.md"),
          content: toolsMd,
        },
      ]
    : []),
];

let drifted = false;
for (const target of targets) {
  if (mode === "check") {
    const actual = existsSync(target.file) ? readFileSync(target.file, "utf8") : null;
    if (actual !== target.content) {
      console.error(`DRIFT: ${path.relative(repoRoot, target.file)} is out of sync with skills/agents-anywhere/`);
      drifted = true;
    }
  } else {
    mkdirSync(path.dirname(target.file), { recursive: true });
    writeFileSync(target.file, target.content, "utf8");
    console.log(`wrote ${path.relative(repoRoot, target.file)}`);
  }
}

if (drifted) {
  console.error("Run: cd connector-v3 && node scripts/sync-orches-skill.mjs generate");
  process.exit(1);
}
