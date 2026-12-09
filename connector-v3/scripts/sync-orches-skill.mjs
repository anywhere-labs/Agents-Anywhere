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
const repoRoot = path.resolve(here, "..", "..");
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
    file: path.join(repoRoot, "connector-v3", "src", "cli", "orches-skill-bundle.ts"),
    content: renderTsModule(true),
  },
  {
    file: path.join(repoRoot, "web-v3", "lib", "orches", "skill-bundle.ts"),
    content: renderTsModule(false),
  },
  {
    file: path.join(repoRoot, "orches-cli", "internal", "skill", "assets", "SKILL.md"),
    content: skillMd,
  },
  {
    file: path.join(repoRoot, "orches-cli", "internal", "skill", "assets", "references", "tools.md"),
    content: toolsMd,
  },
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
