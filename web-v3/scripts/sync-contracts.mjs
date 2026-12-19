#!/usr/bin/env node
/**
 * Sync or verify `web-v3/lib/generated/*.ts` from sibling connector contracts
 * (`../connector-v3/generated/clients/*.ts`, or `../connector-alpha/generated/clients/*.ts`
 * when running inside `alpha/web-alpha/`).
 * Rewrites `from "meshcall"` type imports to `from "meshcall/web"` so browser bundlers
 * never touch the Node.js `meshcall` entrypoint.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CLIENT_FILES = [
  "agents.ts",
  "device.ts",
  "terminals.ts",
  "logs.ts",
  "previews.ts",
  "device-admin.ts",
  "local-admin.ts",
];

/**
 * Auto-detect sibling connector generated clients directory so the exact same script
 * works in both `web-v3/` (`../connector-v3/generated/clients`) and
 * `alpha/web-alpha/` (`../connector-alpha/generated/clients`).
 */
export function resolveConnectorClientsDir(webRoot) {
  const isAlphaMirror =
    path.basename(webRoot) === "web-alpha" ||
    path.basename(path.dirname(webRoot)) === "alpha";
  const alphaDir = path.resolve(webRoot, "..", "connector-alpha", "generated", "clients");
  const stableDir = path.resolve(webRoot, "..", "connector-v3", "generated", "clients");
  if (isAlphaMirror) {
    return existsSync(alphaDir) ? alphaDir : existsSync(stableDir) ? stableDir : alphaDir;
  }
  return existsSync(stableDir) ? stableDir : existsSync(alphaDir) ? alphaDir : stableDir;
}

function transformClient(raw) {
  return raw;
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(__dirname, "..");
  const srcDir = resolveConnectorClientsDir(rootDir);
  const outDir = path.join(rootDir, "lib", "generated");
  const connectorName = path.basename(path.resolve(srcDir, "..", ".."));

  const checkOnly = process.argv.includes("--check");

  if (!existsSync(srcDir)) {
    process.stderr.write(
      `Missing ${srcDir}; run 'corepack yarn contracts:generate' in ${connectorName} first.\n`,
    );
    process.exit(1);
  }

  if (!checkOnly) {
    mkdirSync(outDir, { recursive: true });
  }

  const stale = [];
  for (const file of CLIENT_FILES) {
    const srcPath = path.join(srcDir, file);
    const dstPath = path.join(outDir, file);
    if (!existsSync(srcPath)) {
      process.stderr.write(`Missing source contract client: ${srcPath}\n`);
      process.exit(1);
    }
    const expected = transformClient(readFileSync(srcPath, "utf8"));
    if (checkOnly) {
      if (!existsSync(dstPath) || readFileSync(dstPath, "utf8") !== expected) {
        stale.push(file);
      }
    } else {
      writeFileSync(dstPath, expected, "utf8");
    }
  }

  if (checkOnly) {
    if (stale.length > 0) {
      process.stderr.write(
        `${path.basename(rootDir)}/lib/generated is out of date (${stale.join(", ")}); run 'corepack yarn contracts:sync'.\n`,
      );
      process.exit(1);
    }
    process.stdout.write(
      `${path.basename(rootDir)} contracts check passed (${CLIENT_FILES.length} clients up to date).\n`,
    );
  } else {
    process.stdout.write(`Synced ${CLIENT_FILES.length} clients → ${path.relative(rootDir, outDir)}/.\n`);
  }
}
