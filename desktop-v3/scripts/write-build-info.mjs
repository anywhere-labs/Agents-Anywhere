#!/usr/bin/env node
/**
 * Records the sibling `server-v3` version at Desktop build time so Desktop can compare it against
 * a live server's `/healthz` version (v2-compatible update check fallback).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const serverPyproject = path.resolve(root, "..", "server-v3", "pyproject.toml");
const pkgJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

let serverVersion = String(pkgJson.version ?? "3.0.0");
if (existsSync(serverPyproject)) {
  const text = readFileSync(serverPyproject, "utf8");
  const match = /^version\s*=\s*"([^"]+)"\s*$/m.exec(text);
  if (match?.[1]) {
    serverVersion = match[1].trim();
  }
}

const outDir = path.join(root, "build");
mkdirSync(outDir, { recursive: true });
writeFileSync(
  path.join(outDir, "build-info.json"),
  `${JSON.stringify({ serverVersion, desktopVersion: String(pkgJson.version ?? "3.0.0") }, null, 2)}\n`,
  "utf8",
);
