#!/usr/bin/env node
/**
 * Generate or verify:
 *   - `desktop-v3/generated/local-admin.ts`
 *   - `desktop-v3/generated/local-admin-cordis.ts`
 * directly from `../connector-v3/generated/aa-v3-connector.meshcall.json` (spec §8).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const generatedDir = path.join(rootDir, "generated");

const GENERATED_FILES = ["local-admin.ts", "local-admin-cordis.ts"];

async function generateInto(targetDir) {
  if (!existsSync(contractPath)) {
    throw new Error(`Missing ${contractPath}; run 'corepack yarn contracts:generate' in connector-v3 first`);
  }
  mkdirSync(targetDir, { recursive: true });

  const { findCliBinary } = await import("meshcall");
  const { renderCordisGlueModule } = await import("meshcall/cordis");
  const bin = findCliBinary();

  const clientOutPath = path.join(targetDir, "local-admin.ts");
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
      clientOutPath,
    ],
    { cwd: rootDir, encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`meshcall generate failed (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }

  const fullContract = JSON.parse(readFileSync(contractPath, "utf8"));
  const localAdminOnlyContract = {
    ...fullContract,
    services: Array.isArray(fullContract.services)
      ? fullContract.services.filter((svc) => svc?.name === "aa.v3.LocalAdmin")
      : [],
  };
  if (localAdminOnlyContract.services.length !== 1) {
    throw new Error(`Expected aa.v3.LocalAdmin in ${contractPath}`);
  }
  const cordisGlue = renderCordisGlueModule(localAdminOnlyContract, {
    clientsImportPath: "./local-admin.js",
    runtimeImportPath: "meshcall/cordis",
    namespace: "rpc",
    clientClassNames: { "aa.v3.LocalAdmin": "LocalAdminClient" },
  });
  writeFileSync(path.join(targetDir, "local-admin-cordis.ts"), cordisGlue, "utf8");
}

const mode = process.argv[2] ?? "check";
if (mode !== "generate" && mode !== "check") {
  process.stderr.write("Usage: node scripts/sync-contracts.mjs <generate|check>\n");
  process.exit(2);
}

if (mode === "generate") {
  await generateInto(generatedDir);
  process.stdout.write(
    `Generated ${GENERATED_FILES.map((f) => `generated/${f}`).join(", ")} from connector contract.\n`,
  );
} else {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aa-desktop-v3-contracts-"));
  try {
    await generateInto(tmpDir);
    const drifted = [];
    for (const file of GENERATED_FILES) {
      const actualPath = path.join(generatedDir, file);
      const expectedPath = path.join(tmpDir, file);
      if (!existsSync(actualPath) || !readFileSync(actualPath).equals(readFileSync(expectedPath))) {
        drifted.push(`generated/${file}`);
      }
    }
    if (drifted.length > 0) {
      process.stderr.write(
        `desktop-v3 contract drift (${drifted.join(", ")}); run 'corepack yarn contracts:generate'.\n`,
      );
      process.exit(1);
    }
    process.stdout.write(
      `desktop-v3 contracts check passed (${GENERATED_FILES.map((f) => `generated/${f}`).join(", ")} up to date).\n`,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
