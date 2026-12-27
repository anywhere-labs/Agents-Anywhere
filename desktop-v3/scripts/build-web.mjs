#!/usr/bin/env node
/**
 * Build the `web-v3` Next.js static export (`AA_DESKTOP_EXPORT=1`) into `desktop-v3/build/web/`.
 * If `../web-v3` does not exist yet, stages the built-in diagnostic fallback page so `yarn build`
 * and `yarn dev` work cleanly before `web-v3` is created.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const isAlphaDir =
  path.basename(root).endsWith("-alpha") || path.basename(path.dirname(root)) === "alpha";
const alphaWebDir = path.join(root, "..", "web-alpha");
const defaultWebDir =
  isAlphaDir && existsSync(alphaWebDir) ? alphaWebDir : path.join(root, "..", "web-v3");
const webSrc = path.resolve(process.env.AA_DESKTOP_WEB_SRC ?? defaultWebDir);
const target = path.join(root, "build", "web");

function run(cmd, args, options = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}  (in ${options.cwd ?? process.cwd()})`);
  const result = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    ...options,
  });
  if (result.status !== 0) {
    console.error(`${cmd} ${args.join(" ")} failed (${result.status ?? result.signal})`);
    process.exit(result.status ?? 1);
  }
}

if (!existsSync(path.join(webSrc, "package.json"))) {
  const { fallbackPageHtml } = await import(path.join(root, "dist", "src", "main", "fallback-page.js"));
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, "index.html"), fallbackPageHtml(), "utf8");
  console.log(`web-v3 not present at ${webSrc}; staged built-in host diagnostic page → ${path.relative(root, target)}`);
  process.exit(0);
}

const repoRoot = isAlphaDir ? path.resolve(root, "..", "..") : path.resolve(root, "..");
const buildAapScript = path.join(repoRoot, "scripts", "build-aap.mjs");
if (existsSync(buildAapScript)) {
  run(process.execPath, [buildAapScript, isAlphaDir ? "alpha" : "stable", "--web-only"], { cwd: repoRoot });
}

if (!existsSync(path.join(webSrc, "node_modules"))) {
  run("corepack", ["yarn", "install"], { cwd: webSrc });
}

const out = path.join(webSrc, ".next-desktop");
rmSync(out, { recursive: true, force: true });
run("corepack", ["yarn", "build"], {
  cwd: webSrc,
  env: { ...process.env, AA_DESKTOP_EXPORT: "1", NEXT_TELEMETRY_DISABLED: "1" },
});
if (!existsSync(path.join(out, "index.html"))) {
  console.error(`static export missing: ${out}/index.html`);
  process.exit(1);
}

rmSync(target, { recursive: true, force: true });
cpSync(out, target, { recursive: true, filter: (file) => !file.endsWith(".map") });
console.log(`web bundle → ${path.relative(root, target)}`);
