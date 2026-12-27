#!/usr/bin/env node
/**
 * Unified builder for the dual Anywhere Agent Protocol (AAP) Git Submodules:
 *   - Stable: `vendor/aap`       (consumed by `connector-v3`, `web-v3`, `desktop-v3`)
 *   - Alpha:  `alpha/vendor/aap` (consumed by `alpha/connector-alpha`, `alpha/web-alpha`, `alpha/desktop-alpha`)
 *
 * Also keeps existing consumer `node_modules/@anywhere-labs/*` directories synchronized with the
 * freshly compiled submodule `dist/src` (fast <10ms local copy when only JS/d.ts changed, or automatic
 * `corepack yarn install` when any AAP `package.json` manifest changed or `--reinstall` was requested).
 *
 * Zero third-party dependencies (Node >= 22 ESM).
 *
 * Usage:
 *   node scripts/build-aap.mjs stable [--web-only] [--force] [--reinstall]
 *   node scripts/build-aap.mjs alpha  [--web-only] [--force] [--reinstall]
 *   node scripts/build-aap.mjs all    [--web-only] [--force] [--reinstall]
 *   node scripts/build-aap.mjs --for-project <rel-dir> [--force] [--reinstall]
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export const WEB_ONLY_PACKAGES = Object.freeze(["packages/aap-ts"]);

export const FULL_PACKAGES = Object.freeze([
  "packages/aap-ts",
  "adapters/acp",
  "adapters/agy",
  "adapters/claude",
  "adapters/codex",
  "adapters/pi",
]);

export const AAP_PACKAGE_INFO = Object.freeze({
  "packages/aap-ts": Object.freeze({ npmName: "@anywhere-labs/aap", folderName: "aap" }),
  "adapters/acp": Object.freeze({ npmName: "@anywhere-labs/aap-adapter-acp", folderName: "aap-adapter-acp" }),
  "adapters/agy": Object.freeze({ npmName: "@anywhere-labs/aap-adapter-agy", folderName: "aap-adapter-agy" }),
  "adapters/claude": Object.freeze({ npmName: "@anywhere-labs/aap-adapter-claude", folderName: "aap-adapter-claude" }),
  "adapters/codex": Object.freeze({ npmName: "@anywhere-labs/aap-adapter-codex", folderName: "aap-adapter-codex" }),
  "adapters/pi": Object.freeze({ npmName: "@anywhere-labs/aap-adapter-pi", folderName: "aap-adapter-pi" }),
});

export const CHANNEL_CONFIG = Object.freeze({
  stable: Object.freeze({
    channel: "stable",
    submoduleRelPath: "vendor/aap",
    consumers: Object.freeze([
      Object.freeze({ relPath: "connector-v3", packages: FULL_PACKAGES }),
      Object.freeze({ relPath: "web-v3", packages: WEB_ONLY_PACKAGES }),
    ]),
  }),
  alpha: Object.freeze({
    channel: "alpha",
    submoduleRelPath: "alpha/vendor/aap",
    consumers: Object.freeze([
      Object.freeze({ relPath: "alpha/connector-alpha", packages: FULL_PACKAGES }),
      Object.freeze({ relPath: "alpha/web-alpha", packages: WEB_ONLY_PACKAGES }),
    ]),
  }),
});

export const STAMP_REL_PATH = path.posix.join("node_modules", ".aa-aap-built.json");
export const INSTALL_STAMP_REL_PATH = path.posix.join("node_modules", ".aa-aap-installed.json");
export const CONSUMER_SYNC_STAMP_REL_PATH = path.posix.join(
  "node_modules",
  "@anywhere-labs",
  ".aa-aap-synced.json",
);

const PROJECT_TARGET_MAP = Object.freeze({
  "connector-v3": Object.freeze({ channel: "stable", webOnly: false }),
  "desktop-v3": Object.freeze({ channel: "stable", webOnly: false }),
  "web-v3": Object.freeze({ channel: "stable", webOnly: true }),
  "alpha/connector-alpha": Object.freeze({ channel: "alpha", webOnly: false }),
  "alpha/desktop-alpha": Object.freeze({ channel: "alpha", webOnly: false }),
  "alpha/web-alpha": Object.freeze({ channel: "alpha", webOnly: true }),
});

export function normalizeProjectRelPath(relDir) {
  return String(relDir ?? "")
    .trim()
    .replace(/\\/gu, "/")
    .replace(/^\.\/+/u, "")
    .replace(/\/+$/u, "");
}

/**
 * Resolve a repository-relative project directory to its required AAP build target,
 * or `null` if the project does not consume AAP.
 */
export function resolveTargetForProject(relDir) {
  const norm = normalizeProjectRelPath(relDir);
  return PROJECT_TARGET_MAP[norm] ?? null;
}

export function packagesForMode(webOnly) {
  return webOnly ? WEB_ONLY_PACKAGES : FULL_PACKAGES;
}

export function consumersForMode(channel, webOnly) {
  const cfg = CHANNEL_CONFIG[channel];
  if (!cfg) return [];
  if (!webOnly) return [...cfg.consumers];
  const allowed = new Set(WEB_ONLY_PACKAGES);
  return cfg.consumers.filter((consumer) => consumer.packages.every((pkg) => allowed.has(pkg)));
}

export function parseCliArgs(argv) {
  const opts = {
    target: null,
    forProject: null,
    webOnly: false,
    force: false,
    reinstall: false,
    repoRoot: DEFAULT_REPO_ROOT,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help" || arg === "help") {
      opts.help = true;
    } else if (arg === "--web-only") {
      opts.webOnly = true;
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--reinstall") {
      opts.reinstall = true;
    } else if (arg === "--for-project") {
      if (i + 1 >= argv.length) throw new Error("--for-project requires a repository-relative directory");
      opts.forProject = argv[++i];
    } else if (arg.startsWith("--for-project=")) {
      opts.forProject = arg.slice("--for-project=".length);
    } else if (arg === "--repo-root") {
      if (i + 1 >= argv.length) throw new Error("--repo-root requires a directory path");
      opts.repoRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith("--repo-root=")) {
      opts.repoRoot = path.resolve(arg.slice("--repo-root=".length));
    } else if (!arg.startsWith("-") && opts.target === null) {
      if (arg !== "stable" && arg !== "alpha" && arg !== "all") {
        throw new Error(`Unknown target "${arg}". Expected "stable", "alpha", "all", or --for-project <rel-dir>.`);
      }
      opts.target = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.target !== null && opts.forProject !== null) {
    throw new Error("Cannot combine positional target with --for-project.");
  }
  if (!opts.help && opts.target === null && opts.forProject === null) {
    throw new Error("Missing target. Specify 'stable', 'alpha', 'all', or '--for-project <rel-dir>'.");
  }

  return opts;
}

function corepackCommand() {
  return process.platform === "win32" ? "corepack.cmd" : "corepack";
}

function defaultRunCommand(cmd, args, options = {}) {
  const useShell =
    process.platform === "win32" && (cmd === "corepack" || cmd.endsWith(".cmd") || cmd.endsWith(".bat"));
  const res = spawnSync(cmd, args, {
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: options.capture ? "utf8" : undefined,
    shell: useShell,
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = options.capture ? `\n${res.stderr ?? ""}${res.stdout ?? ""}`.trim() : "";
    throw new Error(
      `Command failed (${res.status ?? res.signal}): ${cmd} ${args.join(" ")}${detail ? `\n${detail}` : ""}`,
    );
  }
  return options.capture ? String(res.stdout ?? "") : "";
}

/**
 * Strip Yarn Berry (v4) specific env vars before invoking Yarn v1 inside the AAP submodule,
 * while mapping `YARN_NPM_REGISTRY_SERVER` -> `YARN_REGISTRY` for Yarn Classic and disabling
 * interactive Corepack prompts.
 */
export function buildSubmoduleYarnEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  if (!env.YARN_REGISTRY && env.YARN_NPM_REGISTRY_SERVER) {
    env.YARN_REGISTRY = env.YARN_NPM_REGISTRY_SERVER;
  }
  if (!env.COREPACK_ENABLE_DOWNLOAD_PROMPT) {
    env.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
  }
  delete env.YARN_NODE_LINKER;
  delete env.YARN_ENABLE_GLOBAL_CACHE;
  delete env.YARN_ENABLE_IMMUTABLE_INSTALLS;
  delete env.YARN_ENABLE_SCRIPTS;
  delete env.YARN_CACHE_FOLDER;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export function buildConsumerYarnEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  env.YARN_ENABLE_IMMUTABLE_INSTALLS = "false";
  if (!env.COREPACK_ENABLE_DOWNLOAD_PROMPT) {
    env.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
  }
  return env;
}

export function resolveSubmoduleTscBin(submoduleDir, platform = process.platform) {
  return path.join(submoduleDir, "node_modules", ".bin", platform === "win32" ? "tsc.cmd" : "tsc");
}

export function readSubmoduleGitState(submoduleDir, runCommand = defaultRunCommand) {
  try {
    const head = runCommand("git", ["rev-parse", "HEAD"], {
      cwd: submoduleDir,
      capture: true,
    }).trim();
    const porcelain = runCommand("git", ["status", "--porcelain"], {
      cwd: submoduleDir,
      capture: true,
    }).trim();
    const hasTrackedLockfile = (() => {
      try {
        const out = runCommand("git", ["ls-files", "yarn.lock"], {
          cwd: submoduleDir,
          capture: true,
        }).trim();
        return out === "yarn.lock";
      } catch {
        return false;
      }
    })();
    return {
      head: /^[0-9a-f]{40,64}$/iu.test(head) ? head : null,
      dirty: porcelain.length > 0,
      hasTrackedLockfile,
    };
  } catch {
    return { head: null, dirty: true, hasTrackedLockfile: false };
  }
}

export function computeManifestHash(submoduleDir) {
  const hash = crypto.createHash("sha256");
  const manifests = ["package.json", ...FULL_PACKAGES.map((pkg) => path.posix.join(pkg, "package.json"))];
  for (const rel of manifests) {
    const full = path.join(submoduleDir, ...rel.split("/"));
    hash.update(rel);
    hash.update("\0");
    if (fs.existsSync(full)) {
      hash.update(fs.readFileSync(full));
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function arePackagesBuilt(submoduleDir, packages) {
  for (const pkg of packages) {
    const distDir = path.join(submoduleDir, ...pkg.split("/"), "dist", "src");
    if (!fs.existsSync(path.join(distDir, "index.js")) || !fs.existsSync(path.join(distDir, "index.d.ts"))) {
      return false;
    }
  }
  return true;
}

function readJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function removeFileIfExists(filePath) {
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

export function readBuildStamp(submoduleDir) {
  return readJsonFileSafe(path.join(submoduleDir, ...STAMP_REL_PATH.split("/")));
}

export function writeBuildStamp(submoduleDir, stamp) {
  writeJsonFile(path.join(submoduleDir, ...STAMP_REL_PATH.split("/")), stamp);
}

export function removeBuildStamp(submoduleDir) {
  removeFileIfExists(path.join(submoduleDir, ...STAMP_REL_PATH.split("/")));
}

export function readInstallStamp(submoduleDir) {
  return readJsonFileSafe(path.join(submoduleDir, ...INSTALL_STAMP_REL_PATH.split("/")));
}

export function writeInstallStamp(submoduleDir, stamp) {
  writeJsonFile(path.join(submoduleDir, ...INSTALL_STAMP_REL_PATH.split("/")), stamp);
}

export function readConsumerSyncStamp(projectDir) {
  return readJsonFileSafe(path.join(projectDir, ...CONSUMER_SYNC_STAMP_REL_PATH.split("/")));
}

export function writeConsumerSyncStamp(projectDir, stamp) {
  writeJsonFile(path.join(projectDir, ...CONSUMER_SYNC_STAMP_REL_PATH.split("/")), stamp);
}

export function removeConsumerSyncStamp(projectDir) {
  removeFileIfExists(path.join(projectDir, ...CONSUMER_SYNC_STAMP_REL_PATH.split("/")));
}

export function isStampReusable({ stamp, head, dirty, requestedMode, manifestHash, submoduleDir, packages }) {
  if (!stamp || dirty || !head) return false;
  if (stamp.head !== head) return false;
  if (stamp.manifestHash && manifestHash && stamp.manifestHash !== manifestHash) return false;
  const modeCovers = stamp.mode === "full" || (requestedMode === "web-only" && stamp.mode === "web-only");
  if (!modeCovers) return false;
  return arePackagesBuilt(submoduleDir, packages);
}

function consumerHasChangedPackageDeps(submoduleDir, projectDir, packages) {
  for (const pkg of packages) {
    const info = AAP_PACKAGE_INFO[pkg];
    if (!info) continue;
    const srcPkg = readJsonFileSafe(path.join(submoduleDir, ...pkg.split("/"), "package.json"));
    const dstPkg = readJsonFileSafe(
      path.join(projectDir, "node_modules", "@anywhere-labs", info.folderName, "package.json"),
    );
    if (!srcPkg || !dstPkg) continue;
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      if (JSON.stringify(srcPkg[field] ?? {}) !== JSON.stringify(dstPkg[field] ?? {})) {
        return true;
      }
    }
  }
  return false;
}

function syncConsumersForChannel({
  channel,
  repoRoot,
  submoduleDir,
  webOnly,
  reinstall,
  gitState,
  manifestHash,
  runCommand,
  log,
}) {
  const consumers = consumersForMode(channel, webOnly);
  const corepack = corepackCommand();
  const consumerEnv = buildConsumerYarnEnv(process.env);
  const syncedConsumers = [];
  const reinstalledConsumers = [];

  for (const consumer of consumers) {
    const projDir = path.join(repoRoot, ...consumer.relPath.split("/"));
    if (!fs.existsSync(path.join(projDir, "package.json"))) continue;

    const nodeModulesDir = path.join(projDir, "node_modules");
    const hasNodeModules = fs.existsSync(nodeModulesDir);
    if (!hasNodeModules && !reinstall) {
      // Fresh CI checkout: consumer yarn install has not run yet; 0ms skip.
      continue;
    }

    const existingSync = hasNodeModules ? readConsumerSyncStamp(projDir) : null;
    const anyTargetDirMissing = consumer.packages.some((pkg) => {
      const info = AAP_PACKAGE_INFO[pkg];
      return !fs.existsSync(path.join(projDir, "node_modules", "@anywhere-labs", info.folderName));
    });

    const needsFullInstall =
      reinstall ||
      !hasNodeModules ||
      anyTargetDirMissing ||
      (existingSync !== null && existingSync.manifestHash !== manifestHash) ||
      (!existingSync && consumerHasChangedPackageDeps(submoduleDir, projDir, consumer.packages));

    if (needsFullInstall) {
      // Remove stale local yarn.lock (gitignored) so Yarn Berry repacks fresh file:../vendor/aap snapshots
      // and installs any new transitive dependencies declared by AAP packages.
      removeFileIfExists(path.join(projDir, "yarn.lock"));
      log(`reinstalling consumer dependencies in ${consumer.relPath}...`);
      runCommand(corepack, ["yarn", "install"], { cwd: projDir, env: consumerEnv });
      if (!gitState.dirty && gitState.head) {
        writeConsumerSyncStamp(projDir, {
          head: gitState.head,
          manifestHash,
          packages: [...consumer.packages],
          syncedAt: new Date().toISOString(),
        });
      } else {
        removeConsumerSyncStamp(projDir);
      }
      reinstalledConsumers.push(consumer.relPath);
      continue;
    }

    const allPackagesRecorded =
      Array.isArray(existingSync?.packages) &&
      consumer.packages.every((pkg) => existingSync.packages.includes(pkg));
    const allDistPresent = consumer.packages.every((pkg) => {
      const info = AAP_PACKAGE_INFO[pkg];
      const dstDistSrc = path.join(projDir, "node_modules", "@anywhere-labs", info.folderName, "dist", "src");
      return (
        fs.existsSync(path.join(dstDistSrc, "index.js")) &&
        fs.existsSync(path.join(dstDistSrc, "index.d.ts"))
      );
    });

    const syncUpToDate =
      !gitState.dirty &&
      Boolean(gitState.head) &&
      existingSync !== null &&
      existingSync.head === gitState.head &&
      existingSync.manifestHash === manifestHash &&
      allPackagesRecorded &&
      allDistPresent;

    if (syncUpToDate) {
      continue;
    }

    // Fast (<10ms) local dist/src + package.json sync into existing consumer node_modules.
    for (const pkg of consumer.packages) {
      const info = AAP_PACKAGE_INFO[pkg];
      const srcPkgDir = path.join(submoduleDir, ...pkg.split("/"));
      const dstPkgDir = path.join(projDir, "node_modules", "@anywhere-labs", info.folderName);
      fs.mkdirSync(dstPkgDir, { recursive: true });
      fs.copyFileSync(path.join(srcPkgDir, "package.json"), path.join(dstPkgDir, "package.json"));
      const dstDistSrc = path.join(dstPkgDir, "dist", "src");
      fs.rmSync(dstDistSrc, { recursive: true, force: true });
      fs.cpSync(path.join(srcPkgDir, "dist", "src"), dstDistSrc, { recursive: true });
    }

    if (!gitState.dirty && gitState.head) {
      writeConsumerSyncStamp(projDir, {
        head: gitState.head,
        manifestHash,
        packages: [...consumer.packages],
        syncedAt: new Date().toISOString(),
      });
    } else {
      removeConsumerSyncStamp(projDir);
    }
    log(
      `synced ${consumer.packages.length} AAP package(s) into ${consumer.relPath}/node_modules${gitState.dirty ? " (dirty)" : gitState.head ? ` @ ${gitState.head.slice(0, 8)}` : ""}`,
    );
    syncedConsumers.push(consumer.relPath);
  }

  return { syncedConsumers, reinstalledConsumers };
}

export function buildAapChannel(
  channel,
  {
    repoRoot = DEFAULT_REPO_ROOT,
    webOnly = false,
    force = false,
    reinstall = false,
    runCommand = defaultRunCommand,
    log = (msg) => process.stdout.write(`[build-aap] ${msg}\n`),
  } = {},
) {
  const cfg = CHANNEL_CONFIG[channel];
  if (!cfg) {
    throw new Error(`Unknown AAP channel "${channel}". Expected "stable" or "alpha".`);
  }

  const submoduleDir = path.join(repoRoot, ...cfg.submoduleRelPath.split("/"));
  const rootPkgPath = path.join(submoduleDir, "package.json");
  if (!fs.existsSync(rootPkgPath)) {
    throw new Error(
      `AAP submodule "${cfg.submoduleRelPath}" is not initialized (missing ${cfg.submoduleRelPath}/package.json).\n` +
        `Run:\n  git submodule update --init --recursive\n` +
        `(or specifically: git submodule update --init ${cfg.submoduleRelPath})`,
    );
  }

  const requestedMode = webOnly ? "web-only" : "full";
  const packages = packagesForMode(webOnly);
  const gitState = readSubmoduleGitState(submoduleDir, runCommand);
  const manifestHash = computeManifestHash(submoduleDir);
  const existingStamp = readBuildStamp(submoduleDir);

  let skipped = false;
  if (
    !force &&
    !reinstall &&
    isStampReusable({
      stamp: existingStamp,
      head: gitState.head,
      dirty: gitState.dirty,
      requestedMode,
      manifestHash,
      submoduleDir,
      packages,
    })
  ) {
    log(
      `skip ${cfg.submoduleRelPath} (${requestedMode}, up to date at ${gitState.head.slice(0, 8)} via ${existingStamp.mode} stamp)`,
    );
    skipped = true;
  } else {
    const yarnEnv = buildSubmoduleYarnEnv(process.env);
    const corepack = corepackCommand();
    const installedStamp = readInstallStamp(submoduleDir);
    const tscBin = resolveSubmoduleTscBin(submoduleDir);
    const needsSubmoduleInstall =
      reinstall ||
      !installedStamp ||
      installedStamp.manifestHash !== manifestHash ||
      !fs.existsSync(tscBin);

    if (needsSubmoduleInstall) {
      const installArgs = ["yarn", "install", "--non-interactive", "--ignore-scripts"];
      if (gitState.hasTrackedLockfile && fs.existsSync(path.join(submoduleDir, "yarn.lock"))) {
        installArgs.push("--frozen-lockfile");
      } else {
        installArgs.push("--no-lockfile");
      }
      log(`installing dependencies in ${cfg.submoduleRelPath}...`);
      runCommand(corepack, installArgs, { cwd: submoduleDir, env: yarnEnv });
      writeInstallStamp(submoduleDir, {
        manifestHash,
        installedAt: new Date().toISOString(),
      });
    }

    log(
      `building ${cfg.submoduleRelPath} (${requestedMode}: ${packages.join(", ")}${gitState.dirty ? "; dirty worktree" : ""})...`,
    );
    for (const pkg of packages) {
      runCommand(corepack, ["yarn", "--cwd", pkg, "build"], { cwd: submoduleDir, env: yarnEnv });
    }

    if (!arePackagesBuilt(submoduleDir, packages)) {
      throw new Error(
        `AAP build in ${cfg.submoduleRelPath} completed but expected dist/src/index.{js,d.ts} outputs are missing.`,
      );
    }

    if (!gitState.dirty && gitState.head) {
      // Keep "full" stamp if a prior clean full build already existed for the same HEAD & manifestHash
      const nextMode =
        existingStamp &&
        existingStamp.head === gitState.head &&
        existingStamp.manifestHash === manifestHash &&
        existingStamp.mode === "full" &&
        arePackagesBuilt(submoduleDir, FULL_PACKAGES)
          ? "full"
          : requestedMode;
      writeBuildStamp(submoduleDir, {
        head: gitState.head,
        mode: nextMode,
        manifestHash,
        packages: nextMode === "full" ? [...FULL_PACKAGES] : [...WEB_ONLY_PACKAGES],
        builtAt: new Date().toISOString(),
      });
    } else {
      // Never cache a dirty submodule build stamp so subsequent local edits always rebuild.
      // Intentionally preserve `.aa-aap-installed.json` so dirty builds only reinstall when manifests change.
      removeBuildStamp(submoduleDir);
    }

    log(`built ${cfg.submoduleRelPath} (${requestedMode}${gitState.head ? ` @ ${gitState.head.slice(0, 8)}` : ""})`);
  }

  // Always check & synchronize existing consumer node_modules (even when submodule build was skipped).
  const { syncedConsumers, reinstalledConsumers } = syncConsumersForChannel({
    channel,
    repoRoot,
    submoduleDir,
    webOnly,
    reinstall,
    gitState,
    manifestHash,
    runCommand,
    log,
  });

  return {
    channel,
    submoduleRelPath: cfg.submoduleRelPath,
    mode: requestedMode,
    skipped,
    head: gitState.head,
    syncedConsumers,
    reinstalledConsumers,
  };
}

export function runBuildAap(opts, deps = {}) {
  const results = [];
  if (opts.forProject !== null) {
    const resolved = resolveTargetForProject(opts.forProject);
    if (!resolved) {
      return { noop: true, results };
    }
    results.push(
      buildAapChannel(resolved.channel, {
        repoRoot: opts.repoRoot,
        webOnly: opts.webOnly || resolved.webOnly,
        force: opts.force,
        reinstall: opts.reinstall,
        ...deps,
      }),
    );
    return { noop: false, results };
  }

  const channels = opts.target === "all" ? ["stable", "alpha"] : [opts.target];
  for (const ch of channels) {
    results.push(
      buildAapChannel(ch, {
        repoRoot: opts.repoRoot,
        webOnly: opts.webOnly,
        force: opts.force,
        reinstall: opts.reinstall,
        ...deps,
      }),
    );
  }
  return { noop: false, results };
}

function printHelp() {
  process.stdout.write(`Agents Anywhere — Dual AAP Submodule Builder

Usage:
  node scripts/build-aap.mjs stable [--web-only] [--force] [--reinstall]
  node scripts/build-aap.mjs alpha  [--web-only] [--force] [--reinstall]
  node scripts/build-aap.mjs all    [--web-only] [--force] [--reinstall]
  node scripts/build-aap.mjs --for-project <rel-dir> [--force] [--reinstall]

Options:
  --web-only          Build only packages/aap-ts (used by web-v3 / alpha/web-alpha)
  --force             Rebuild even when the clean-HEAD build stamp is up to date
  --reinstall         Force reinstall submodule deps and refresh consumer projects' Yarn installs
  --for-project <dir> Auto-select channel & mode for a repository-relative project directory
                      (connector-v3 / desktop-v3 -> stable; web-v3 -> stable --web-only;
                       alpha/connector-alpha / alpha/desktop-alpha -> alpha;
                       alpha/web-alpha -> alpha --web-only; others -> silent no-op)
  --repo-root <dir>   Override repository root (default: repo root)
  -h, --help          Show this help message
`);
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  runBuildAap(opts);
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`[build-aap] ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
