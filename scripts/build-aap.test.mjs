import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  FULL_PACKAGES,
  STAMP_REL_PATH,
  WEB_ONLY_PACKAGES,
  buildAapChannel,
  buildSubmoduleYarnEnv,
  parseCliArgs,
  readBuildStamp,
  resolveTargetForProject,
  runBuildAap,
} from "./build-aap.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(THIS_DIR, "build-aap.mjs");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeFile(root, relPath, content) {
  const full = path.join(root, ...relPath.split("/"));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function createFakeAapSubmodule(t, repoRoot, relPath) {
  const subDir = path.join(repoRoot, ...relPath.split("/"));
  fs.mkdirSync(subDir, { recursive: true });
  git(subDir, ["init", "-b", "main"]);
  git(subDir, ["config", "user.name", "AA Test"]);
  git(subDir, ["config", "user.email", "test@agents-anywhere.local"]);
  writeFile(subDir, ".gitignore", "node_modules/\ndist/\nyarn.lock\n");
  writeFile(
    subDir,
    "package.json",
    JSON.stringify({ name: "fake-aap", private: true, packageManager: "yarn@1.22.22" }, null, 2),
  );
  for (const pkg of FULL_PACKAGES) {
    writeFile(subDir, `${pkg}/package.json`, JSON.stringify({ name: pkg, version: "0.1.0" }, null, 2));
    writeFile(subDir, `${pkg}/src/index.ts`, "export const ok = true;\n");
  }
  git(subDir, ["add", "."]);
  git(subDir, ["commit", "-m", "initial fake aap"]);
  return subDir;
}

function createMockRunner(subDir) {
  const calls = [];
  const runCommand = (cmd, args, options = {}) => {
    if (cmd === "git") {
      return execFileSync("git", args, {
        cwd: options.cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    calls.push({ cmd, args, cwd: options.cwd, env: options.env });
    if (args[0] === "yarn" && args[1] === "install") {
      fs.mkdirSync(path.join(options.cwd, "node_modules"), { recursive: true });
      return "";
    }
    if (args[0] === "yarn" && args[1] === "--cwd" && args[3] === "build") {
      const pkg = args[2];
      writeFile(options.cwd, `${pkg}/dist/src/index.js`, "export const ok = true;\n");
      writeFile(options.cwd, `${pkg}/dist/src/index.d.ts`, "export declare const ok: boolean;\n");
      return "";
    }
    throw new Error(`Unexpected mock command: ${cmd} ${args.join(" ")} (cwd=${options.cwd})`);
  };
  return { calls, runCommand, subDir };
}

test("resolveTargetForProject maps Stable, Alpha, and non-AAP projects accurately", () => {
  assert.deepEqual(resolveTargetForProject("connector-v3"), { channel: "stable", webOnly: false });
  assert.deepEqual(resolveTargetForProject("./desktop-v3/"), { channel: "stable", webOnly: false });
  assert.deepEqual(resolveTargetForProject("web-v3"), { channel: "stable", webOnly: true });
  assert.deepEqual(resolveTargetForProject("alpha/connector-alpha"), { channel: "alpha", webOnly: false });
  assert.deepEqual(resolveTargetForProject("alpha\\desktop-alpha"), { channel: "alpha", webOnly: false });
  assert.deepEqual(resolveTargetForProject("alpha/web-alpha"), { channel: "alpha", webOnly: true });
  assert.equal(resolveTargetForProject("server-v3"), null);
  assert.equal(resolveTargetForProject("alpha/server-alpha"), null);
  assert.equal(resolveTargetForProject("orches-cli"), null);
});

test("parseCliArgs validates positional targets, --for-project, and flag conflicts", () => {
  assert.equal(parseCliArgs(["stable", "--web-only"]).target, "stable");
  assert.equal(parseCliArgs(["alpha", "--force", "--reinstall"]).reinstall, true);
  assert.equal(parseCliArgs(["--for-project", "alpha/web-alpha"]).forProject, "alpha/web-alpha");
  assert.throws(() => parseCliArgs([]), /Missing target/);
  assert.throws(() => parseCliArgs(["unknown"]), /Unknown target/);
  assert.throws(() => parseCliArgs(["stable", "--for-project", "web-v3"]), /Cannot combine/);
});

test("buildSubmoduleYarnEnv strips Yarn Berry variables while preserving proxy/registry settings", () => {
  const cleaned = buildSubmoduleYarnEnv({
    PATH: "/usr/bin",
    YARN_ENABLE_IMMUTABLE_INSTALLS: "false",
    YARN_ENABLE_SCRIPTS: "false",
    YARN_NODE_LINKER: "node-modules",
    YARN_CACHE_FOLDER: "/tmp/berry-cache",
    YARN_ENABLE_GLOBAL_CACHE: "false",
    ELECTRON_RUN_AS_NODE: "1",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    YARN_NPM_REGISTRY_SERVER: "https://registry.npmjs.org",
  });
  assert.equal(cleaned.YARN_ENABLE_IMMUTABLE_INSTALLS, undefined);
  assert.equal(cleaned.YARN_ENABLE_SCRIPTS, undefined);
  assert.equal(cleaned.YARN_NODE_LINKER, undefined);
  assert.equal(cleaned.YARN_CACHE_FOLDER, undefined);
  assert.equal(cleaned.YARN_ENABLE_GLOBAL_CACHE, undefined);
  assert.equal(cleaned.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(cleaned.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(cleaned.YARN_NPM_REGISTRY_SERVER, "https://registry.npmjs.org");
});

test("buildAapChannel fails clearly with git submodule hint when submodule is uninitialized", (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aa-build-aap-missing-"));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  assert.throws(
    () => buildAapChannel("alpha", { repoRoot, log: () => {} }),
    /git submodule update --init --recursive/,
  );
});

test("buildAapChannel builds, caches stamp in node_modules without dirtying submodule, skips when clean, and rebuilds on dirty/force/HEAD change", (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aa-build-aap-cache-"));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const subDir = createFakeAapSubmodule(t, repoRoot, "alpha/vendor/aap");
  const { calls, runCommand } = createMockRunner(subDir);

  // 1. First web-only build installs deps & builds only packages/aap-ts
  const webRes = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(webRes.skipped, false);
  assert.equal(webRes.mode, "web-only");
  assert.equal(calls.length, 2); // yarn install + 1 package build
  assert.equal(git(subDir, ["status", "--porcelain"]), "", "stamp under node_modules must never dirty submodule");
  assert.equal(fs.existsSync(path.join(subDir, ...STAMP_REL_PATH.split("/"))), true);
  assert.equal(readBuildStamp(subDir)?.mode, "web-only");

  // 2. Second web-only build is skipped cleanly
  calls.length = 0;
  const webSkip = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(webSkip.skipped, true);
  assert.equal(calls.length, 0);

  // 3. Upgrading from web-only -> full builds all 6 packages (without redoing yarn install!)
  const fullRes = buildAapChannel("alpha", { repoRoot, webOnly: false, runCommand, log: () => {} });
  assert.equal(fullRes.skipped, false);
  assert.equal(fullRes.mode, "full");
  assert.equal(calls.length, FULL_PACKAGES.length);
  assert.equal(readBuildStamp(subDir)?.mode, "full");

  // 4. Subsequent web-only request is covered by the existing "full" stamp -> skipped!
  calls.length = 0;
  const coveredWeb = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(coveredWeb.skipped, true);
  assert.equal(calls.length, 0);

  // 5. --force always rebuilds even when stamp matches
  const forced = buildAapChannel("alpha", { repoRoot, webOnly: true, force: true, runCommand, log: () => {} });
  assert.equal(forced.skipped, false);
  assert.equal(calls.length, WEB_ONLY_PACKAGES.length);
  // Preserves "full" stamp because all 6 packages remain cleanly built for the same HEAD
  assert.equal(readBuildStamp(subDir)?.mode, "full");

  // 6. Dirty submodule worktree always rebuilds and removes cached clean stamp
  calls.length = 0;
  writeFile(subDir, "packages/aap-ts/src/index.ts", "export const ok = 'dirty';\n");
  const dirtyBuild = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(dirtyBuild.skipped, false);
  assert.equal(calls.length, WEB_ONLY_PACKAGES.length);
  assert.equal(readBuildStamp(subDir), null);

  // 7. Committing a new HEAD rebuilds and writes a new clean stamp
  git(subDir, ["add", "."]);
  git(subDir, ["commit", "-m", "update aap"]);
  const newHead = git(subDir, ["rev-parse", "HEAD"]);
  calls.length = 0;
  const newHeadBuild = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(newHeadBuild.skipped, false);
  assert.equal(newHeadBuild.head, newHead);
  assert.equal(readBuildStamp(subDir)?.head, newHead);
});

test("runBuildAap --reinstall reinstalls submodule + consumer projects and silently no-ops for non-AAP projects", (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aa-build-aap-reinstall-"));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const subDir = createFakeAapSubmodule(t, repoRoot, "vendor/aap");
  writeFile(repoRoot, "connector-v3/package.json", '{"name":"connector-v3"}\n');
  writeFile(repoRoot, "connector-v3/yarn.lock", "# stale local lock\n");
  writeFile(repoRoot, "web-v3/package.json", '{"name":"web-v3"}\n');

  const { calls, runCommand } = createMockRunner(subDir);

  // Silent no-op for non-AAP project
  const noopRes = runBuildAap(
    parseCliArgs(["--for-project", "server-v3", "--repo-root", repoRoot]),
    { runCommand, log: () => {} },
  );
  assert.equal(noopRes.noop, true);
  assert.equal(calls.length, 0);

  // --reinstall refreshes submodule deps, builds all 6 packages, removes stale consumer yarn.lock, and reinstalls consumers
  const res = runBuildAap(
    parseCliArgs(["stable", "--reinstall", "--repo-root", repoRoot]),
    { runCommand, log: () => {} },
  );
  assert.equal(res.noop, false);
  assert.deepEqual(res.results[0].reinstalledConsumers, ["connector-v3", "web-v3"]);
  assert.equal(fs.existsSync(path.join(repoRoot, "connector-v3/yarn.lock")), false);
  assert.ok(calls.some((c) => c.cwd === path.join(repoRoot, "connector-v3") && c.args.join(" ") === "yarn install"));
  assert.ok(calls.some((c) => c.cwd === path.join(repoRoot, "web-v3") && c.args.join(" ") === "yarn install"));
});

test("CLI --for-project server-v3 exits 0 silently and --help prints usage", () => {
  const help = spawnSync(process.execPath, [SCRIPT_PATH, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--for-project/);

  const noop = spawnSync(process.execPath, [SCRIPT_PATH, "--for-project", "server-v3"], { encoding: "utf8" });
  assert.equal(noop.status, 0);
  assert.equal(noop.stdout, "");
});
