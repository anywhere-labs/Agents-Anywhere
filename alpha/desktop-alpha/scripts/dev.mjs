#!/usr/bin/env node
/**
 * `yarn dev`: compile Electron main + preload, stage `build/web` and `build/connector` when missing
 * (or when `--rebuild` is passed), then launch Electron.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const args = process.argv.slice(2);
const rebuild = args.includes("--rebuild");
const electronArgs = args.filter((a) => a !== "--rebuild");

function resolveDevAlphaChannel() {
  if (args.includes("--alpha")) return true;
  const envChannel = process.env.AA_CHANNEL?.trim().toLowerCase();
  if (envChannel === "alpha") return true;
  if (envChannel === "release") return false;
  const channelTs = path.join(root, "src", "main", "channel.ts");
  if (existsSync(channelTs)) {
    const match = /DEFAULT_DESKTOP_CHANNEL\s*(?::[^=]+)?=\s*"(release|alpha)"/.exec(
      readFileSync(channelTs, "utf8"),
    );
    if (match?.[1] === "alpha") return true;
  }
  return path.basename(root).endsWith("-alpha") || path.basename(path.dirname(root)) === "alpha";
}

const devEnv = resolveDevAlphaChannel() ? { ...process.env, AA_CHANNEL: "alpha" } : process.env;

function step(script) {
  const result = spawnSync(process.execPath, [path.join(here, script)], {
    stdio: "inherit",
    cwd: root,
    env: devEnv,
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const tsc = spawnSync("corepack", ["yarn", "build:main"], {
  stdio: "inherit",
  cwd: root,
  env: devEnv,
  shell: process.platform === "win32",
});
if (tsc.status !== 0) process.exit(tsc.status ?? 1);
if (rebuild || !existsSync(path.join(root, "build", "web", "index.html"))) step("build-web.mjs");
if (rebuild || !existsSync(path.join(root, "build", "connector", "desktop-entry.mjs"))) {
  step("bundle-connector.mjs");
}

const electron = createRequire(import.meta.url)("electron");
const child = spawn(electron, [".", ...electronArgs], { stdio: "inherit", cwd: root, env: devEnv });
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
