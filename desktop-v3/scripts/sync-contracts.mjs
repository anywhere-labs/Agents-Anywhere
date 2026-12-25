#!/usr/bin/env node
/**
 * Generate or verify `desktop-v3/generated/local-admin.ts` directly from
 * `../connector-v3/generated/aa-v3-connector.meshcall.json` (spec §8).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const isAlphaDir =
  path.basename(rootDir).endsWith("-alpha") || path.basename(path.dirname(rootDir)) === "alpha";
const alphaConnectorDir = path.resolve(rootDir, "..", "connector-alpha");
const connectorDir =
  isAlphaDir && existsSync(alphaConnectorDir)
    ? alphaConnectorDir
    : path.resolve(rootDir, "..", "connector-v3");
const contractPath = path.join(connectorDir, "generated", "aa-v3-connector.meshcall.json");
const outPath = path.join(rootDir, "generated", "local-admin.ts");

function resolveMeshcallBin() {
  const binName = process.platform === "win32" ? "meshcall.cmd" : "meshcall";
  const local = path.join(rootDir, "node_modules", ".bin", binName);
  if (existsSync(local)) return local;
  const sibling = path.join(connectorDir, "node_modules", ".bin", binName);
  if (existsSync(sibling)) return sibling;
  throw new Error("meshcall binary not found; run 'corepack yarn install' first");
}

function generateInto(targetFile) {
  if (!existsSync(contractPath)) {
    throw new Error(`Missing ${contractPath}; run 'corepack yarn contracts:generate' in connector-v3 first`);
  }
  mkdirSync(path.dirname(targetFile), { recursive: true });
  const bin = resolveMeshcallBin();
  const res = spawnSync(
    bin,
    [
      "generate",
      contractPath,
      "--service",
      "aa.v3.LocalAdmin",
      "--class-name",
      "LocalAdminClient",
      "--language",
      "typescript",
      "--single-file",
      "--output",
      targetFile,
    ],
    { cwd: rootDir, encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`meshcall generate failed (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }
}

const mode = process.argv[2] ?? "check";
if (mode !== "generate" && mode !== "check") {
  process.stderr.write("Usage: node scripts/sync-contracts.mjs <generate|check>\n");
  process.exit(2);
}

if (mode === "generate") {
  generateInto(outPath);
  process.stdout.write(`Generated ${path.relative(rootDir, outPath)} from connector-v3 contract.\n`);
} else {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aa-desktop-v3-contracts-"));
  try {
    const tmpFile = path.join(tmpDir, "local-admin.ts");
    generateInto(tmpFile);
    if (!existsSync(outPath) || !readFileSync(outPath).equals(readFileSync(tmpFile))) {
      process.stderr.write(
        "desktop-v3/generated/local-admin.ts is out of date; run 'corepack yarn contracts:generate'.\n",
      );
      process.exit(1);
    }
    process.stdout.write("desktop-v3 contracts check passed (generated/local-admin.ts up to date).\n");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
