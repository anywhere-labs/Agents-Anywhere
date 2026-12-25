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
const isAlphaDir =
  path.basename(root).endsWith("-alpha") || path.basename(path.dirname(root)) === "alpha";
const alphaServerPyproject = path.resolve(root, "..", "server-alpha", "pyproject.toml");
const releaseServerPyproject = path.resolve(root, "..", "server-v3", "pyproject.toml");
const serverPyproject =
  isAlphaDir && existsSync(alphaServerPyproject) ? alphaServerPyproject : releaseServerPyproject;
const pkgJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

function resolveBuildChannel() {
  const envChannel = process.env.AA_CHANNEL?.trim().toLowerCase();
  if (envChannel === "alpha" || envChannel === "release") return envChannel;
  const channelTs = path.join(root, "src", "main", "channel.ts");
  if (existsSync(channelTs)) {
    const match = /DEFAULT_DESKTOP_CHANNEL\s*(?::[^=]+)?=\s*"(release|alpha)"/.exec(
      readFileSync(channelTs, "utf8"),
    );
    if (match?.[1]) return match[1];
  }
  return isAlphaDir ? "alpha" : "release";
}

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
  `${JSON.stringify(
    {
      serverVersion,
      desktopVersion: String(pkgJson.version ?? "3.0.0"),
      channel: resolveBuildChannel(),
    },
    null,
    2,
  )}\n`,
  "utf8",
);
