import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AAP_PACKAGE_INFO,
  CONSUMER_SYNC_STAMP_REL_PATH,
  FULL_PACKAGES,
  INSTALL_STAMP_REL_PATH,
  STAMP_REL_PATH,
  WEB_ONLY_PACKAGES,
  buildAapChannel,
  buildConsumerYarnEnv,
  buildSubmoduleYarnEnv,
  parseCliArgs,
  readBuildStamp,
  readConsumerSyncStamp,
  readInstallStamp,
  resolveSubmoduleTscBin,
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
    const info = AAP_PACKAGE_INFO[pkg];
    writeFile(
      subDir,
      `${pkg}/package.json`,
      JSON.stringify({ name: info.npmName, version: "0.1.0", dependencies: {} }, null, 2),
    );
    writeFile(subDir, `${pkg}/src/index.ts`, `export const pkg = ${JSON.stringify(pkg)};\n`);
  }
  git(subDir, ["add", "."]);
  git(subDir, ["commit", "-m", "initial fake aap"]);
  return subDir;
}

function seedInstalledConsumer(repoRoot, consumerRel, packages, oldMarker = "old-v0") {
  writeFile(repoRoot, `${consumerRel}/package.json`, JSON.stringify({ name: consumerRel }, null, 2));
  for (const pkg of packages) {
    const info = AAP_PACKAGE_INFO[pkg];
    const pkgDir = `${consumerRel}/node_modules/@anywhere-labs/${info.folderName}`;
    writeFile(
      repoRoot,
      `${pkgDir}/package.json`,
      JSON.stringify({ name: info.npmName, version: "0.1.0", dependencies: {} }, null, 2),
    );
    writeFile(repoRoot, `${pkgDir}/dist/src/index.js`, `export const marker = ${JSON.stringify(oldMarker)};\n`);
    writeFile(repoRoot, `${pkgDir}/dist/src/index.d.ts`, "export declare const marker: string;\n");
    writeFile(repoRoot, `${pkgDir}/dist/src/stale-removed.js`, "export const obsolete = true;\n");
  }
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
      if (options.cwd === subDir) {
        const tscBin = resolveSubmoduleTscBin(subDir);
        fs.mkdirSync(path.dirname(tscBin), { recursive: true });
        fs.writeFileSync(tscBin, "#!/bin/sh\nexit 0\n", "utf8");
      }
      return "";
    }
    if (args[0] === "yarn" && args[1] === "--cwd" && args[3] === "build") {
      const pkg = args[2];
      const srcContent = fs.readFileSync(path.join(options.cwd, ...pkg.split("/"), "src", "index.ts"), "utf8");
      const distSrc = path.join(options.cwd, ...pkg.split("/"), "dist", "src");
      fs.rmSync(distSrc, { recursive: true, force: true });
      writeFile(options.cwd, `${pkg}/dist/src/index.js`, srcContent);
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

test("buildSubmoduleYarnEnv & buildConsumerYarnEnv map YARN_NPM_REGISTRY_SERVER -> YARN_REGISTRY and disable Corepack prompts", () => {
  const subEnv = buildSubmoduleYarnEnv({
    PATH: "/usr/bin",
    YARN_ENABLE_IMMUTABLE_INSTALLS: "false",
    YARN_ENABLE_SCRIPTS: "false",
    YARN_NODE_LINKER: "node-modules",
    YARN_CACHE_FOLDER: "/tmp/berry-cache",
    YARN_ENABLE_GLOBAL_CACHE: "false",
    ELECTRON_RUN_AS_NODE: "1",
    HTTPS_PROXY: "http://127.0.0.1:7890",
    YARN_NPM_REGISTRY_SERVER: "https://registry.npmmirror.com",
  });
  assert.equal(subEnv.YARN_ENABLE_IMMUTABLE_INSTALLS, undefined);
  assert.equal(subEnv.YARN_ENABLE_SCRIPTS, undefined);
  assert.equal(subEnv.YARN_NODE_LINKER, undefined);
  assert.equal(subEnv.YARN_CACHE_FOLDER, undefined);
  assert.equal(subEnv.YARN_ENABLE_GLOBAL_CACHE, undefined);
  assert.equal(subEnv.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(subEnv.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(subEnv.YARN_NPM_REGISTRY_SERVER, "https://registry.npmmirror.com");
  assert.equal(subEnv.YARN_REGISTRY, "https://registry.npmmirror.com");
  assert.equal(subEnv.COREPACK_ENABLE_DOWNLOAD_PROMPT, "0");

  // Explicit YARN_REGISTRY is preserved over YARN_NPM_REGISTRY_SERVER
  const explicitReg = buildSubmoduleYarnEnv({
    YARN_REGISTRY: "https://custom.registry.example",
    YARN_NPM_REGISTRY_SERVER: "https://registry.npmmirror.com",
  });
  assert.equal(explicitReg.YARN_REGISTRY, "https://custom.registry.example");

  const consumerEnv = buildConsumerYarnEnv({ ELECTRON_RUN_AS_NODE: "1" });
  assert.equal(consumerEnv.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(consumerEnv.YARN_ENABLE_IMMUTABLE_INSTALLS, "false");
  assert.equal(consumerEnv.COREPACK_ENABLE_DOWNLOAD_PROMPT, "0");
});

test("buildAapChannel fails clearly with git submodule hint when submodule is uninitialized", (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aa-build-aap-missing-"));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  assert.throws(
    () => buildAapChannel("alpha", { repoRoot, log: () => {} }),
    /git submodule update --init --recursive/,
  );
});

test("buildAapChannel builds, caches build/install stamps cleanly, skips when clean, and handles dirty/missing-tsc/manifest changes", (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aa-build-aap-cache-"));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const subDir = createFakeAapSubmodule(t, repoRoot, "alpha/vendor/aap");
  const { calls, runCommand } = createMockRunner(subDir);

  // 1. First web-only build installs deps (writes .aa-aap-installed.json) & builds packages/aap-ts
  const webRes = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(webRes.skipped, false);
  assert.equal(webRes.mode, "web-only");
  assert.equal(calls.length, 2); // yarn install + 1 package build
  assert.equal(git(subDir, ["status", "--porcelain"]), "", "stamps under node_modules must never dirty submodule");
  assert.equal(fs.existsSync(path.join(subDir, ...STAMP_REL_PATH.split("/"))), true);
  assert.equal(fs.existsSync(path.join(subDir, ...INSTALL_STAMP_REL_PATH.split("/"))), true);
  assert.equal(readBuildStamp(subDir)?.mode, "web-only");

  // 2. Second web-only build is skipped cleanly
  calls.length = 0;
  const webSkip = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(webSkip.skipped, true);
  assert.equal(calls.length, 0);

  // 3. Upgrading from web-only -> full builds all 6 packages without redoing yarn install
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
  assert.equal(readBuildStamp(subDir)?.mode, "full");

  // 6. Dirty submodule worktree rebuilds and clears build stamp, while PRESERVING install stamp
  calls.length = 0;
  writeFile(subDir, "packages/aap-ts/src/index.ts", "export const ok = 'dirty';\n");
  const dirtyBuild = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(dirtyBuild.skipped, false);
  assert.equal(calls.length, WEB_ONLY_PACKAGES.length); // no redundant yarn install
  assert.equal(readBuildStamp(subDir), null);
  assert.ok(readInstallStamp(subDir)?.manifestHash, "install stamp must survive dirty builds");

  // 7. Modifying package.json while ALREADY dirty MUST still trigger submodule yarn install (P1-2!)
  calls.length = 0;
  writeFile(
    subDir,
    "packages/aap-ts/package.json",
    JSON.stringify({ name: "@anywhere-labs/aap", version: "0.1.0", dependencies: { zod: "^4.0.0" } }, null, 2),
  );
  buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(calls.length, 2, "manifestHash change in dirty worktree must re-run submodule yarn install");
  assert.equal(calls[0].args[1], "install");

  // 8. Missing .bin/tsc (simulating interrupted/partial install) forces submodule yarn install even when install stamp exists
  calls.length = 0;
  fs.rmSync(resolveSubmoduleTscBin(subDir), { force: true });
  buildAapChannel("alpha", { repoRoot, webOnly: true, force: true, runCommand, log: () => {} });
  assert.equal(calls[0].args[1], "install", "missing node_modules/.bin/tsc must force submodule reinstall");

  // 9. Committing a new HEAD rebuilds and writes a clean stamp
  git(subDir, ["add", "."]);
  git(subDir, ["commit", "-m", "update aap"]);
  const newHead = git(subDir, ["rev-parse", "HEAD"]);
  calls.length = 0;
  const newHeadBuild = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.equal(newHeadBuild.skipped, false);
  assert.equal(newHeadBuild.head, newHead);
  assert.equal(readBuildStamp(subDir)?.head, newHead);
});

test("P1-1: fast-syncs existing consumer node_modules on clean/dirty updates without --reinstall, skips missing node_modules, and triggers yarn install on manifest changes", (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "aa-build-aap-consumer-sync-"));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const subDir = createFakeAapSubmodule(t, repoRoot, "alpha/vendor/aap");
  const { calls, runCommand } = createMockRunner(subDir);

  // Consumer package.json exists WITHOUT node_modules (CI path) -> 0ms skip, ZERO consumer installs
  writeFile(repoRoot, "alpha/connector-alpha/package.json", '{"name":"alpha-connector"}\n');
  writeFile(repoRoot, "alpha/web-alpha/package.json", '{"name":"alpha-web"}\n');

  const ciRes = buildAapChannel("alpha", { repoRoot, webOnly: false, runCommand, log: () => {} });
  assert.deepEqual(ciRes.syncedConsumers, []);
  assert.deepEqual(ciRes.reinstalledConsumers, []);
  assert.equal(
    calls.some((c) => c.cwd !== subDir),
    false,
    "CI path with absent consumer node_modules must never invoke consumer yarn install",
  );

  // Now simulate existing consumer node_modules with stale snapshots & obsolete compiled files
  seedInstalledConsumer(repoRoot, "alpha/connector-alpha", FULL_PACKAGES, "stale-v0");
  seedInstalledConsumer(repoRoot, "alpha/web-alpha", WEB_ONLY_PACKAGES, "stale-v0");

  // 1. Submodule build hits clean stamp (skipped: true), YET stale consumer node_modules MUST STILL be synced!
  calls.length = 0;
  const catchupRes = buildAapChannel("alpha", { repoRoot, webOnly: false, runCommand, log: () => {} });
  assert.equal(catchupRes.skipped, true, "submodule build itself should be skipped via clean stamp");
  assert.deepEqual(catchupRes.syncedConsumers, ["alpha/connector-alpha", "alpha/web-alpha"]);
  assert.deepEqual(catchupRes.reinstalledConsumers, []);
  assert.equal(calls.length, 0, "fast dist sync must require zero yarn/network commands");

  // Verify fresh dist/src copied, stale files cleaned, and web-alpha did NOT receive adapter packages!
  assert.match(
    fs.readFileSync(
      path.join(repoRoot, "alpha/connector-alpha/node_modules/@anywhere-labs/aap/dist/src/index.js"),
      "utf8",
    ),
    /packages\/aap-ts/,
  );
  assert.equal(
    fs.existsSync(
      path.join(repoRoot, "alpha/connector-alpha/node_modules/@anywhere-labs/aap/dist/src/stale-removed.js"),
    ),
    false,
    "deleted compiled files must be purged from consumer dist/src",
  );
  assert.equal(
    fs.existsSync(path.join(repoRoot, "alpha/web-alpha/node_modules/@anywhere-labs/aap-adapter-acp")),
    false,
    "web consumer must NEVER receive connector adapter packages",
  );
  assert.equal(
    fs.existsSync(path.join(repoRoot, "alpha/connector-alpha", ...CONSUMER_SYNC_STAMP_REL_PATH.split("/"))),
    true,
  );

  // 2. Subsequent call with clean HEAD + matching sync stamp is a full no-op
  calls.length = 0;
  const noopRes = buildAapChannel("alpha", { repoRoot, webOnly: false, runCommand, log: () => {} });
  assert.equal(noopRes.skipped, true);
  assert.deepEqual(noopRes.syncedConsumers, []);
  assert.deepEqual(noopRes.reinstalledConsumers, []);

  // 3. Clean commit advancing submodule HEAD refreshes existing consumer node_modules without --reinstall
  writeFile(subDir, "packages/aap-ts/src/index.ts", "export const version = 'commit-v2';\n");
  git(subDir, ["add", "."]);
  git(subDir, ["commit", "-m", "advance aap head"]);
  const head2 = git(subDir, ["rev-parse", "HEAD"]);

  calls.length = 0;
  const commitSyncRes = buildAapChannel("alpha", { repoRoot, webOnly: false, runCommand, log: () => {} });
  assert.equal(commitSyncRes.skipped, false);
  assert.deepEqual(commitSyncRes.syncedConsumers, ["alpha/connector-alpha", "alpha/web-alpha"]);
  assert.deepEqual(commitSyncRes.reinstalledConsumers, []);
  assert.match(
    fs.readFileSync(path.join(repoRoot, "alpha/web-alpha/node_modules/@anywhere-labs/aap/dist/src/index.js"), "utf8"),
    /commit-v2/,
  );
  assert.equal(readConsumerSyncStamp(path.join(repoRoot, "alpha/web-alpha"))?.head, head2);

  // 4. Dirty local edit refreshes consumer node_modules AND clears sync stamp so next dirty edit re-syncs
  writeFile(subDir, "packages/aap-ts/src/index.ts", "export const version = 'dirty-v3';\n");
  const dirtySyncRes = buildAapChannel("alpha", { repoRoot, webOnly: true, runCommand, log: () => {} });
  assert.deepEqual(dirtySyncRes.syncedConsumers, ["alpha/web-alpha"]);
  assert.match(
    fs.readFileSync(path.join(repoRoot, "alpha/web-alpha/node_modules/@anywhere-labs/aap/dist/src/index.js"), "utf8"),
    /dirty-v3/,
  );
  assert.equal(readConsumerSyncStamp(path.join(repoRoot, "alpha/web-alpha")), null);

  // Commit dirty edit so consumer gets a clean stamp before testing manifestHash change
  git(subDir, ["add", "."]);
  git(subDir, ["commit", "-m", "commit v3"]);
  buildAapChannel("alpha", { repoRoot, webOnly: false, runCommand, log: () => {} });

  // 5. Changing an AAP package.json dependency changes manifestHash -> triggers full consumer yarn install!
  writeFile(
    subDir,
    "adapters/codex/package.json",
    JSON.stringify({ name: "@anywhere-labs/aap-adapter-codex", version: "0.1.0", dependencies: { ws: "^8.18.0" } }, null, 2),
  );
  writeFile(repoRoot, "alpha/connector-alpha/yarn.lock", "# stale lock\n");
  calls.length = 0;
  const depChangeRes = buildAapChannel("alpha", { repoRoot, webOnly: false, runCommand, log: () => {} });
  assert.deepEqual(depChangeRes.reinstalledConsumers, ["alpha/connector-alpha", "alpha/web-alpha"]);
  assert.equal(fs.existsSync(path.join(repoRoot, "alpha/connector-alpha/yarn.lock")), false);
  assert.ok(
    calls.some((c) => c.cwd === path.join(repoRoot, "alpha/connector-alpha") && c.args.join(" ") === "yarn install"),
  );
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
