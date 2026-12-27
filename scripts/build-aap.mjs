#!/usr/bin/env node
/**
 * Unified builder for the dual Anywhere Agent Protocol (AAP) Git Submodules:
 *   - Stable: `vendor/aap`       (consumed by `connector-v3`, `web-v3`, `desktop-v3`)
 *   - Alpha:  `alpha/vendor/aap` (consumed by `alpha/connector-alpha`, `alpha/web-alpha`, `alpha/desktop-alpha`)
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

export const CHANNEL_CONFIG = Object.freeze({
  stable: Object.freeze({
    channel: "stable",
    submoduleRelPath: "vendor/aap",
    consumerProjects: Object.freeze({
      full: Object.freeze(["connector-v3", "web-v3"]),
      "web-only": Object.freeze(["web-v3"]),
    }),
  }),
  alpha: Object.freeze({
    channel: "alpha",
    submoduleRelPath: "alpha/vendor/aap",
    consumerProjects: Object.freeze({
      full: Object.freeze(["alpha/connector-alpha", "alpha/web-alpha"]),
      "web-only": Object.freeze(["alpha/web-alpha"]),
    }),
  }),
});

export const WEB_ONLY_PACKAGES = Object.freeze(["packages/aap-ts"]);

export const FULL_PACKAGES = Object.freeze([
  "packages/aap-ts",
  "adapters/acp",
  "adapters/agy",
  "adapters/claude",
  "adapters/codex",
  "adapters/pi",
]);

export const STAMP_REL_PATH = path.posix.join("node_modules", ".aa-aap-built.json");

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
 * while preserving proxy and registry settings.
 */
export function buildSubmoduleYarnEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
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
  return env;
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

export function readBuildStamp(submoduleDir) {
  const stampPath = path.join(submoduleDir, ...STAMP_REL_PATH.split("/"));
  if (!fs.existsSync(stampPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeBuildStamp(submoduleDir, stamp) {
  const stampPath = path.join(submoduleDir, ...STAMP_REL_PATH.split("/"));
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`, "utf8");
}

export function removeBuildStamp(submoduleDir) {
  const stampPath = path.join(submoduleDir, ...STAMP_REL_PATH.split("/"));
  if (fs.existsSync(stampPath)) {
    fs.rmSync(stampPath, { force: true });
  }
}

export function isStampReusable({ stamp, head, dirty, requestedMode, manifestHash, submoduleDir, packages }) {
  if (!stamp || dirty || !head) return false;
  if (stamp.head !== head) return false;
  if (stamp.manifestHash && manifestHash && stamp.manifestHash !== manifestHash) return false;
  const modeCovers = stamp.mode === "full" || (requestedMode === "web-only" && stamp.mode === "web-only");
  if (!modeCovers) return false;
  return arePackagesBuilt(submoduleDir, packages);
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
    return {
      channel,
      submoduleRelPath: cfg.submoduleRelPath,
      mode: requestedMode,
      skipped: true,
      head: gitState.head,
      reinstalledConsumers: [],
    };
  }

  const yarnEnv = buildSubmoduleYarnEnv(process.env);
  const corepack = corepackCommand();
  const nodeModulesDir = path.join(submoduleDir, "node_modules");
  const needsSubmoduleInstall =
    reinstall ||
    !fs.existsSync(nodeModulesDir) ||
    (existingStamp !== null && existingStamp.manifestHash !== manifestHash);

  if (needsSubmoduleInstall) {
    const installArgs = ["yarn", "install", "--non-interactive", "--ignore-scripts"];
    if (gitState.hasTrackedLockfile && fs.existsSync(path.join(submoduleDir, "yarn.lock"))) {
      installArgs.push("--frozen-lockfile");
    } else {
      installArgs.push("--no-lockfile");
    }
    log(`installing dependencies in ${cfg.submoduleRelPath}...`);
    runCommand(corepack, installArgs, { cwd: submoduleDir, env: yarnEnv });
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
    // Never cache a dirty submodule worktree so subsequent local edits always rebuild
    removeBuildStamp(submoduleDir);
  }

  const reinstalledConsumers = [];
  if (reinstall) {
    const consumerEnv = buildConsumerYarnEnv(process.env);
    for (const relProj of cfg.consumerProjects[requestedMode]) {
      const projDir = path.join(repoRoot, ...relProj.split("/"));
      if (!fs.existsSync(path.join(projDir, "package.json"))) continue;
      // Remove stale local yarn.lock (gitignored) so Yarn Berry refreshes packed file:../vendor/aap snapshots cleanly
      const localLock = path.join(projDir, "yarn.lock");
      if (fs.existsSync(localLock)) {
        fs.rmSync(localLock, { force: true });
      }
      log(`reinstalling consumer dependencies in ${relProj}...`);
      runCommand(corepack, ["yarn", "install"], { cwd: projDir, env: consumerEnv });
      reinstalledConsumers.push(relProj);
    }
  }

  log(`built ${cfg.submoduleRelPath} (${requestedMode}${gitState.head ? ` @ ${gitState.head.slice(0, 8)}` : ""})`);
  return {
    channel,
    submoduleRelPath: cfg.submoduleRelPath,
    mode: requestedMode,
    skipped: false,
    head: gitState.head,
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
