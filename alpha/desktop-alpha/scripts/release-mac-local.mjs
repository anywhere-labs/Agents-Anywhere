#!/usr/bin/env node
/**
 * Build, Developer ID sign, Apple notarize, merge update feeds, and optionally upload
 * split-arch macOS Desktop v3 packages (`arm64` + `x64`) from a clean temporary git worktree.
 *
 * Isolates all build output inside a temporary worktree so any locally running
 * `desktop-v3/release/mac-arm64/Agents Anywhere.app` is never touched.
 *
 * Usage:
 *   set -a && source .env.release.local && set +a
 *   node desktop-v3/scripts/release-mac-local.mjs [--tag v3.0.0-beta.9] [--upload] [--keep-temp]
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { verifyMacUpdateManifest } from "./mac-release-utils.mjs";
import { mergeMacUpdateFeeds } from "./merge-mac-update-feeds.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ARCHES = ["arm64", "x64"];

function log(message) {
  console.log(`[release-mac-local] ${message}`);
}

function fail(message) {
  console.error(`[release-mac-local] ERROR: ${message}`);
  process.exit(1);
}

function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: opts.capture ? "utf8" : undefined,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = opts.capture ? `\n${result.stderr || result.stdout || ""}` : "";
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? "null"}${detail}`);
  }
  return opts.capture ? (result.stdout ?? "") : "";
}

function parseArgs(argv) {
  let tag = null;
  let upload = false;
  let syncModelscope = false;
  let keepTemp = false;
  let outDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--tag") {
      tag = argv[++i] ?? null;
    } else if (arg === "--out-dir") {
      outDir = argv[++i] ?? null;
    } else if (arg === "--upload") {
      upload = true;
    } else if (arg === "--sync-modelscope") {
      syncModelscope = true;
    } else if (arg === "--keep-temp") {
      keepTemp = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "Usage: node desktop-v3/scripts/release-mac-local.mjs [--tag <git-ref>] [--out-dir <dir>] [--upload] [--sync-modelscope] [--keep-temp]",
          "",
          "Defaults to v<desktop-v3/package.json version>. Sources .env.release.local automatically if signing env vars are unset.",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return { tag, upload, syncModelscope, keepTemp, outDir };
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function mergeSha256Sums(existingText, updates) {
  const entries = new Map();
  for (const rawLine of existingText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    entries.set(match[2], match[1].toLowerCase());
  }
  for (const [name, hash] of Object.entries(updates)) {
    entries.set(name, hash.toLowerCase());
  }
  return `${[...entries.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, hash]) => `${hash}  ${name}`)
    .join("\n")}\n`;
}

export const HOST_ENV_STRIP_KEYS = [
  "AA_BUNDLED_NODE_BIN",
  "AA_ORCHES_ENTRY",
  "AA_ORCHES_BIN",
  "AA_CODEX_BRIDGE_BIN",
  "AA_FRPC_BIN",
  "AA_ORCHES_SRC",
  "AA_CODEX_BRIDGE_SRC",
  "AA_DESKTOP_CONNECTOR_SRC",
  "AA_DESKTOP_WEB_SRC",
  "AA_CONNECTOR_CLI_ENTRY",
  "AA_CONNECTOR_EXEC_PATH",
  "AA_CONNECTOR_USE_ELECTRON_NODE",
  "AA_CONNECTOR_DATA_DIR",
  "AA_CONNECTOR_BIN",
  "AA_DESKTOP_MAC_UNIVERSAL",
  "AA_DESKTOP_TARGET_ARCH",
  "ELECTRON_RUN_AS_NODE",
];

/**
 * Strip inherited host Desktop/Connector runtime override env vars so packaging inside an
 * active Agents Anywhere Desktop session never copies stale or wrong-architecture binaries
 * (e.g. an arm64 `codex-bridge` or `orches` binary into an x64 release build).
 */
export function sanitizeReleaseEnv(baseEnv) {
  const clean = { ...baseEnv };
  const stripped = [];
  for (const key of HOST_ENV_STRIP_KEYS) {
    if (key in clean && clean[key] !== undefined && clean[key] !== "") {
      delete clean[key];
      stripped.push(key);
    } else if (key in clean) {
      delete clean[key];
    }
  }
  return { env: clean, stripped };
}

export function loadEnvFile(env, envFilePath = join(REPO_ROOT, ".env.release.local")) {
  if (!existsSync(envFilePath)) return { env, loadedKeys: [] };
  const loaded = { ...env };
  const loadedKeys = [];
  for (const rawLine of readFileSync(envFilePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawVal] = match;
    let val = rawVal.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in loaded) || !loaded[key]) {
      loaded[key] = val;
      loadedKeys.push(key);
    }
  }
  return { env: loaded, loadedKeys };
}

function loadEnvFileIfNeeded(env) {
  const { env: merged, loadedKeys } = loadEnvFile(env);
  if (loadedKeys.length > 0) {
    log(`Loaded ${loadedKeys.length} signing & notarization env var(s) from .env.release.local`);
  }
  return merged;
}

async function main() {
  if (process.platform !== "darwin") {
    fail("release-mac-local.mjs must run on macOS.");
  }
  const { tag: rawTag, upload, syncModelscope, keepTemp, outDir } = parseArgs(process.argv.slice(2));
  const pkgVersion = JSON.parse(readFileSync(join(REPO_ROOT, "desktop-v3", "package.json"), "utf8")).version;
  const ref = rawTag || `v${pkgVersion}`;
  const safeSlug = ref.replace(/[^A-Za-z0-9._-]/g, "-");

  const { env: cleanHostEnv, stripped } = sanitizeReleaseEnv(process.env);
  if (stripped.length > 0) {
    log(`Stripped inherited host env override(s): ${stripped.join(", ")}`);
  }
  const env = loadEnvFileIfNeeded({
    ...cleanHostEnv,
    ...(existsSync("/Applications/Xcode.app/Contents/Developer") && !cleanHostEnv.DEVELOPER_DIR
      ? { DEVELOPER_DIR: "/Applications/Xcode.app/Contents/Developer" }
      : {}),
  });

  const worktreeDir = join(tmpdir(), `aa-mac-release-${safeSlug}-${Date.now()}`);
  const stageDir = outDir ? resolve(outDir) : join(tmpdir(), `aa-mac-release-out-${safeSlug}`);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  try {
    log(`Creating isolated worktree at ${worktreeDir} (${ref})`);
    run("git", ["-C", REPO_ROOT, "worktree", "add", "--detach", worktreeDir, ref]);

    for (const sub of ["connector-v3", "web-v3", "desktop-v3"]) {
      log(`Installing dependencies in ${sub}...`);
      run("corepack", ["yarn", "install", "--silent"], { cwd: join(worktreeDir, sub), env });
    }

    const feedsByChannel = new Map();

    for (const arch of ARCHES) {
      log(`Building, signing & notarizing macOS ${arch}...`);
      run("node", ["scripts/dist-desktop.mjs", "mac", `--${arch}`], {
        cwd: join(worktreeDir, "desktop-v3"),
        env,
      });

      const relDir = join(worktreeDir, "desktop-v3", "release");
      for (const name of readdirSync(relDir)) {
        const src = join(relDir, name);
        if (name.endsWith(".dmg") || name.endsWith(".zip") || name.endsWith(".zip.blockmap")) {
          copyFileSync(src, join(stageDir, name));
        } else if (/^.+-mac\.yml$/.test(name)) {
          const channel = name.slice(0, -"-mac.yml".length);
          if (!feedsByChannel.has(channel)) feedsByChannel.set(channel, {});
          feedsByChannel.get(channel)[arch] = readFileSync(src, "utf8");
        }
      }
    }

    if (feedsByChannel.size === 0) {
      fail("No *-mac.yml update feeds were generated.");
    }
    for (const [channel, byArch] of feedsByChannel) {
      const merged = mergeMacUpdateFeeds(byArch);
      const outPath = join(stageDir, `${channel}-mac.yml`);
      writeFileSync(outPath, merged, "utf8");
      const verified = await verifyMacUpdateManifest(outPath, stageDir);
      log(`Merged & verified ${basename(outPath)} (${verified.map((v) => v.file).join(", ")})`);
    }

    const stagedFiles = readdirSync(stageDir).sort();
    log(`Staged ${stagedFiles.length} macOS release asset(s) in ${stageDir}:`);
    for (const name of stagedFiles) log(`  - ${name}`);

    if (upload) {
      log(`Uploading macOS assets to GitHub Release ${ref}...`);
      let existingSums = "";
      try {
        const dlDir = join(stageDir, "_sums");
        mkdirSync(dlDir, { recursive: true });
        run("gh", ["release", "download", ref, "-p", "SHA256SUMS.txt", "-D", dlDir], { env });
        existingSums = readFileSync(join(dlDir, "SHA256SUMS.txt"), "utf8");
        rmSync(dlDir, { recursive: true, force: true });
      } catch {
        log("No existing SHA256SUMS.txt on Release; creating a fresh one.");
      }

      const macUpdates = {};
      for (const name of stagedFiles) {
        if (name.endsWith(".dmg") || name.endsWith(".zip")) {
          macUpdates[name] = sha256File(join(stageDir, name));
        }
      }
      const sumsPath = join(stageDir, "SHA256SUMS.txt");
      writeFileSync(sumsPath, mergeSha256Sums(existingSums, macUpdates), "utf8");

      const toUpload = [...stagedFiles.map((n) => join(stageDir, n)), sumsPath];
      run("gh", ["release", "upload", ref, ...toUpload, "--clobber"], { env });
      log(`Uploaded ${toUpload.length} file(s) to GitHub Release ${ref} successfully.`);
      if (syncModelscope) {
        log(`Incrementally syncing ${ref} to ModelScope CDN mirror...`);
        run("uv", ["run", "scripts/sync-release-to-modelscope.py", "--tag", ref], { env });
      } else {
        log(
          `Next: sync macOS assets to ModelScope CDN mirror via:\n` +
            `  uv run scripts/sync-release-to-modelscope.py --tag ${ref}\n` +
            `  (or: gh workflow run release-v3.yml -f components=mirror -f release_tag=${ref})`,
        );
      }
    }
  } finally {
    if (!keepTemp) {
      log(`Removing temporary worktree ${worktreeDir}`);
      spawnSync("git", ["-C", REPO_ROOT, "worktree", "remove", "--force", worktreeDir], { stdio: "inherit" });
      rmSync(worktreeDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    fail(error instanceof Error ? error.message : String(error));
  });
}
