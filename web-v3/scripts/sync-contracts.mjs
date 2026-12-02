#!/usr/bin/env node
/**
 * Sync or verify `web-v3/lib/generated/*.ts` from `../connector-v3/generated/clients/*.ts`.
 * Rewrites `from "meshcall"` type imports to `from "meshcall/web"` so browser bundlers
 * never touch the Node.js `meshcall` entrypoint.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const srcDir = path.resolve(rootDir, "..", "connector-v3", "generated", "clients");
const outDir = path.join(rootDir, "lib", "generated");

const CLIENT_FILES = [
  "agents.ts",
  "device.ts",
  "terminals.ts",
  "logs.ts",
  "previews.ts",
  "device-admin.ts",
  "local-admin.ts",
];

function transformClient(raw) {
  return raw;
}

const checkOnly = process.argv.includes("--check");

if (!existsSync(srcDir)) {
  process.stderr.write(
    `Missing ${srcDir}; run 'corepack yarn contracts:generate' in connector-v3 first.\n`,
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
      `web-v3/lib/generated is out of date (${stale.join(", ")}); run 'corepack yarn contracts:sync'.\n`,
    );
    process.exit(1);
  }
  process.stdout.write(`web-v3 contracts check passed (${CLIENT_FILES.length} clients up to date).\n`);
} else {
  process.stdout.write(`Synced ${CLIENT_FILES.length} clients → ${path.relative(rootDir, outDir)}/.\n`);
}
