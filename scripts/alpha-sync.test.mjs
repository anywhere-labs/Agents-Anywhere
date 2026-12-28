import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ALPHA_ANDROID_PROPERTIES,
  ALPHA_IOS_XCCONFIG,
  MANIFEST_REL_PATH,
  MODULE_MAP,
  MODULE_NAMES,
  PROTECTED_IDENTITY_FILES,
  RETIRED_ALPHA_MODULES,
  bootstrapAlpha,
  checkIdentities,
  computeDiff,
  computeStatus,
  isIgnoredPath,
  promoteAlpha,
  pullStable,
  readManifest,
  writeManifest,
} from "./alpha-sync.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(THIS_DIR, "alpha-sync.mjs");

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function writeFile(root, relPath, content, mode = null) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  if (mode !== null) fs.chmodSync(full, mode);
}

function readFile(root, relPath) {
  return fs.readFileSync(path.join(root, relPath), "utf8");
}

function runCliProc(cwd, args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, "--repo-root", cwd, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Create a realistic temporary git repository containing the Stable modules
 * with all identity files, runtime channel lookup tables, and sample source files.
 */
function createFixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-alpha-sync-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "AA Test"]);
  git(dir, ["config", "user.email", "test@agents-anywhere.local"]);

  // 1. connector-v3
  writeFile(
    dir,
    "connector-v3/src/common/channel.ts",
    [
      'export type AppChannel = "stable" | "alpha";',
      'export const DEFAULT_APP_CHANNEL: AppChannel = "stable";',
      "export function getChannelDataDirName(ch: AppChannel): string {",
      '  return ch === "alpha" ? ".agents-anywhere-alpha" : ".agents-anywhere";',
      "}",
      "",
    ].join("\n"),
  );
  writeFile(
    dir,
    "connector-v3/package.json",
    `${JSON.stringify(
      {
        name: "@anywhere-labs/aa-connector-v3",
        version: "3.0.0-beta.11",
        dependencies: {
          "@anywhere-labs/aap": "file:../vendor/aap/packages/aap-ts",
          "@anywhere-labs/aap-adapter-acp": "file:../vendor/aap/adapters/acp",
          meshcall: "^0.5.2",
        },
        resolutions: {
          "@anywhere-labs/aap": "file:../vendor/aap/packages/aap-ts",
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFile(
    dir,
    "connector-v3/src/runtime/worker.ts",
    [
      "// Line 1: header",
      "export const WORKER_NAME = 'default';",
      "// Line 3: middle",
      "export const WORKER_TIMEOUT_MS = 5000;",
      "// Line 5: footer",
      "export const WORKER_RETRY = 3;",
      "",
    ].join("\n"),
  );
  writeFile(dir, "connector-v3/scripts/run.sh", "#!/usr/bin/env bash\necho ok\n", 0o755);
  // Transient/ignored artifacts that MUST NOT be copied into alpha/
  writeFile(dir, "connector-v3/node_modules/foo/index.js", "module.exports = 1;\n");
  writeFile(dir, "connector-v3/dist/index.js", "console.log('built');\n");
  writeFile(dir, "connector-v3/yarn.lock", "# lock\n");
  writeFile(dir, "connector-v3/debug.log", "noisy log\n");

  // 2. server-v3
  writeFile(
    dir,
    "server-v3/aa_control/core/channel.py",
    [
      "from typing import Literal",
      'DEFAULT_SERVER_CHANNEL: Literal["stable", "alpha"] = "stable"',
      "",
    ].join("\n"),
  );
  writeFile(dir, "server-v3/aa_control/api/health.py", 'def health() -> str:\n    return "ok"\n');
  writeFile(dir, "server-v3/.venv/bin/python", "fake\n");
  writeFile(dir, "server-v3/uv.lock", "lock\n");

  // 3. web-v3
  writeFile(
    dir,
    "web-v3/lib/channel.ts",
    [
      'export type WebChannel = "stable" | "alpha";',
      'export const DEFAULT_WEB_CHANNEL: WebChannel = "stable";',
      'export const DEFAULT_CLOUD_SERVER_URL = "https://v3.agents-anywhere.com/api/control";',
      'export const DEFAULT_DESKTOP_DEEP_LINK_SCHEME = "dev.agentsanywhere.desktop.v3";',
      "export const CLOUD_URLS_BY_CHANNEL = {",
      '  stable: "https://v3.agents-anywhere.com/api/control",',
      '  alpha: "https://alpha.agents-anywhere.com/api/control",',
      "} as const;",
      "",
    ].join("\n"),
  );
  writeFile(
    dir,
    "web-v3/package.json",
    `${JSON.stringify(
      {
        name: "@anywhere-labs/web-v3",
        version: "3.0.0-beta.11",
        dependencies: {
          "@anywhere-labs/aap": "file:../vendor/aap/packages/aap-ts",
          react: "19.3.0",
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFile(dir, "web-v3/components/banner.tsx", "export function Banner() { return 'v3'; }\n");
  writeFile(dir, "web-v3/.next/cache.json", "{}\n");
  writeFile(dir, "web-v3/out-mobile/index.html", "<html></html>\n");

  // 4. desktop-v3
  writeFile(
    dir,
    "desktop-v3/src/main/channel.ts",
    'export const DEFAULT_DESKTOP_CHANNEL = "stable";\n',
  );
  writeFile(
    dir,
    "desktop-v3/package.json",
    `${JSON.stringify(
      {
        name: "@anywhere-labs/aa-desktop-v3",
        productName: "Agents Anywhere",
        version: "3.0.0-beta.11",
        build: {
          appId: "dev.agentsanywhere.desktop.v3",
          productName: "Agents Anywhere",
          artifactName: "AgentsAnywhere-${version}-${os}-${arch}.${ext}",
          protocols: [
            {
              name: "Agents Anywhere",
              schemes: ["dev.agentsanywhere.desktop.v3"],
            },
          ],
          linux: {
            executableName: "agents-anywhere",
            category: "Development",
          },
          publish: [
            {
              provider: "generic",
              url: "https://www.agents-anywhere.com/api/download/v3/update",
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFile(
    dir,
    "desktop-v3/config.json",
    `${JSON.stringify(
      {
        defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
        updates: {
          feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
          prereleaseFeedUrl: "https://www.agents-anywhere.com/api/download/v3/update/prerelease",
          downloadUrls: {
            darwin: "https://www.agents-anywhere.com/api/download/v3/mac/latest?from=update",
            win32: "https://www.agents-anywhere.com/api/download/v3/windows/latest?from=update",
            linux: "https://www.agents-anywhere.com/api/download/v3/linux/latest?from=update",
          },
          healthTimeoutMs: 10000,
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFile(dir, "desktop-v3/src/main/window.ts", "export const WIDTH = 1280;\n");
  writeFile(dir, "desktop-v3/release/out.dmg", "binary\n");

  // 5. ios-v3
  writeFile(
    dir,
    "ios-v3/Config/Channel.xcconfig",
    [
      "// iOS channel defaults",
      "AA_APP_CHANNEL = stable",
      "AA_BUNDLE_ID_PREFIX = com.agentsanywhere.app",
      "AA_APP_DISPLAY_NAME = Agents Anywhere",
      "AA_NOTIF_EXT_DISPLAY_NAME = Agents Anywhere Notifications",
      "AA_LA_EXT_DISPLAY_NAME = Agents Anywhere Live Activity",
      "AA_URL_SCHEME = agents-anywhere",
      "AA_APP_GROUP_ID = group.com.agentsanywhere.app",
      "AA_DEFAULT_SERVER_URL = https:/$()/v3.agents-anywhere.com/api/control",
      "",
    ].join("\n"),
  );
  writeFile(dir, "ios-v3/Config/LocalSigning.xcconfig", "DEVELOPMENT_TEAM = SECRET\n");
  writeFile(dir, "ios-v3/Vendor/meshcall-swift/Package.swift", "// vendor\n");
  writeFile(dir, "ios-v3/AgentsAnywhere/App.swift", "struct App {}\n");

  // 6. android-v3
  writeFile(
    dir,
    "android-v3/channel.properties",
    [
      "# Android channel defaults",
      "aa.channel=stable",
      "aa.applicationId=dev.agentsanywhere.v3",
      "aa.appName=Agents Anywhere",
      "aa.urlScheme=agents-anywhere",
      "aa.defaultServerUrl=https://v3.agents-anywhere.com/api/control",
      "aa.jpushChannel=default",
      "aa.lanServiceType=_agents-anywhere._tcp.",
      "",
    ].join("\n"),
  );
  // Real Android source file under app/src/release/ MUST be synced (not ignored!)
  writeFile(
    dir,
    "android-v3/app/src/release/java/dev/agentsanywhere/v3/ReleaseHook.kt",
    "object ReleaseHook\n",
  );
  // Top-level release/ and web-embed/ MUST be ignored
  writeFile(dir, "android-v3/release/app.apk", "apk\n");
  writeFile(dir, "android-v3/app/src/main/assets/web-embed/index.html", "<html>embed</html>\n");
  writeFile(dir, "android-v3/local.properties", "sdk.dir=/tmp/sdk\n");

  // 7. orches-cli
  writeFile(
    dir,
    "orches-cli/internal/config/channel.go",
    [
      "package config",
      "",
      'const DefaultChannel = "stable"',
      "",
    ].join("\n"),
  );
  writeFile(dir, "orches-cli/cmd/orches/main.go", "package main\nfunc main() {}\n");

  // 8. codex-bridge
  writeFile(
    dir,
    "codex-bridge/go.mod",
    "module github.com/anywhere-labs/anywhere-agent-protocol/adapters/codex/bridge\n\ngo 1.24\n",
  );
  writeFile(dir, "codex-bridge/main.go", "package main\nfunc main() {}\n");
  writeFile(dir, "codex-bridge/bin/codex-bridge", "binary\n");

  // 9. contracts
  writeFile(dir, "contracts/aa-v3/sas-vectors.json", '{"version":1}\n');

  // 10. Only the two inputs to the Orches bundle generator are mirrored.
  writeFile(dir, "skills/agents-anywhere/SKILL.md", "---\nname: agents-anywhere\ndescription: Test skill\n---\nSessions\n");
  writeFile(dir, "skills/agents-anywhere/references/tools.md", "First\nMiddle\nLast\n");
  writeFile(dir, "skills/agents-anywhere/references/notes.md", "Stable notes\n");
  writeFile(dir, "skills/other/SKILL.md", "Other skill\n");

  // 11. dual AAP git submodules declaration
  writeFile(
    dir,
    ".gitmodules",
    [
      '[submodule "vendor/aap"]',
      "\tpath = vendor/aap",
      "\turl = https://github.com/anywhere-labs/anywhere-agent-protocol.git",
      '[submodule "alpha/vendor/aap"]',
      "\tpath = alpha/vendor/aap",
      "\turl = https://github.com/anywhere-labs/anywhere-agent-protocol.git",
      "",
    ].join("\n"),
  );

  git(dir, ["add", "."]);
  fs.mkdirSync(path.join(dir, "vendor", "aap"), { recursive: true });
  fs.mkdirSync(path.join(dir, "alpha", "vendor", "aap"), { recursive: true });
  git(dir, ["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,vendor/aap"]);
  git(dir, ["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,alpha/vendor/aap"]);
  git(dir, ["commit", "-m", "initial stable fixture"]);
  return dir;
}

test("MODULE_MAP and PROTECTED_IDENTITY_FILES cover all 9 active Alpha modules, track retired orches, and ignore rules respect Android app/src/release", () => {
  assert.deepEqual(MODULE_NAMES, [
    "connector",
    "server",
    "web",
    "desktop",
    "ios",
    "android",
    "codex-bridge",
    "contracts",
    "orches-skill",
  ]);
  assert.deepEqual(RETIRED_ALPHA_MODULES, ["orches"]);
  assert.equal(MODULE_MAP.connector.stable, "connector-v3");
  assert.equal(MODULE_MAP.connector.alpha, "alpha/connector-alpha");
  assert.equal(MODULE_MAP["codex-bridge"].stable, "codex-bridge");
  assert.equal(MODULE_MAP["codex-bridge"].alpha, "alpha/codex-bridge-alpha");
  assert.equal(MODULE_MAP.contracts.alpha, "alpha/contracts");
  assert.equal(MODULE_MAP["orches-skill"].stable, "skills/agents-anywhere");
  assert.equal(MODULE_MAP["orches-skill"].alpha, "alpha/skills/agents-anywhere");
  assert.deepEqual(PROTECTED_IDENTITY_FILES["orches-skill"], []);
  assert.ok(PROTECTED_IDENTITY_FILES.connector.includes("src/common/channel.ts"));
  assert.ok(PROTECTED_IDENTITY_FILES.ios.includes("Config/Channel.xcconfig"));
  assert.ok(PROTECTED_IDENTITY_FILES.android.includes("channel.properties"));
  assert.deepEqual(PROTECTED_IDENTITY_FILES["codex-bridge"], []);

  // Ignore rules precision check
  assert.equal(isIgnoredPath("android", "release/app.apk"), true);
  assert.equal(isIgnoredPath("android", "app/src/release/java/ReleaseHook.kt"), false);
  assert.equal(isIgnoredPath("android", "app/src/main/assets/web-embed/index.html"), true);
  assert.equal(isIgnoredPath("ios", "Config/LocalSigning.xcconfig"), true);
  assert.equal(isIgnoredPath("ios", "Vendor/meshcall-swift/Package.swift"), true);
  assert.equal(isIgnoredPath("connector", "node_modules/pkg/index.js"), true);
  assert.equal(isIgnoredPath("web", "out-mobile/index.html"), true);
  assert.equal(isIgnoredPath("server", ".venv/bin/python"), true);
  assert.equal(isIgnoredPath("connector", "foo.log"), true);
  assert.equal(isIgnoredPath("codex-bridge", "bin/codex-bridge"), true);
  assert.equal(isIgnoredPath("codex-bridge", "main.go"), false);
});

test("bootstrap creates complete alpha mirror, applies all Alpha identity overlays, skips build artifacts, and writes manifest", (t) => {
  const dir = createFixtureRepo(t);
  const headSha = git(dir, ["rev-parse", "HEAD"]);

  // Before bootstrap, check passes on clean Stable repo (alpha not yet materialized)
  const preCheck = checkIdentities({ repoRoot: dir });
  assert.equal(preCheck.ok, true, preCheck.errors.join("\n"));
  assert.equal(preCheck.alphaMaterialized, false);

  const boot = bootstrapAlpha({ repoRoot: dir });
  assert.equal(boot.manifest.schema_version, 1);
  assert.equal(boot.manifest.base_commit, headSha);
  assert.equal(fs.existsSync(path.join(dir, MANIFEST_REL_PATH)), true);

  // Verify build/transient artifacts were NOT copied
  assert.equal(fs.existsSync(path.join(dir, "alpha/connector-alpha/node_modules")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/connector-alpha/dist")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/connector-alpha/yarn.lock")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/connector-alpha/debug.log")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/server-alpha/.venv")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/web-alpha/.next")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/web-alpha/out-mobile")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/desktop-alpha/release")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/ios-alpha/Vendor")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/ios-alpha/Config/LocalSigning.xcconfig")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/android-alpha/release")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/android-alpha/local.properties")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/android-alpha/app/src/main/assets/web-embed")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/codex-bridge-alpha/bin")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/codex-bridge-alpha/main.go")), true);

  // Verify tracked Android source under app/src/release/ WAS copied and exec bit preserved
  assert.equal(
    fs.existsSync(path.join(dir, "alpha/android-alpha/app/src/release/java/dev/agentsanywhere/v3/ReleaseHook.kt")),
    true,
  );
  const runShMode = fs.statSync(path.join(dir, "alpha/connector-alpha/scripts/run.sh")).mode & 0o111;
  assert.notEqual(runShMode, 0, "executable mode bit should be preserved");

  // Verify EVERY Alpha identity overlay
  assert.match(readFile(dir, "alpha/connector-alpha/src/common/channel.ts"), /DEFAULT_APP_CHANNEL[^=]*=\s*"alpha"/);
  assert.match(readFile(dir, "alpha/connector-alpha/package.json"), /file:\.\.\/vendor\/aap\/packages\/aap-ts/);
  assert.doesNotMatch(readFile(dir, "alpha/connector-alpha/package.json"), /file:\.\.\/\.\.\/vendor\/aap\//);
  assert.match(readFile(dir, "alpha/server-alpha/aa_control/core/channel.py"), /DEFAULT_SERVER_CHANNEL[^=]*=\s*"alpha"/);

  const webCh = readFile(dir, "alpha/web-alpha/lib/channel.ts");
  assert.match(webCh, /DEFAULT_WEB_CHANNEL[^=]*=\s*"alpha"/);
  assert.match(webCh, /DEFAULT_CLOUD_SERVER_URL[^=]*=\s*"https:\/\/alpha\.agents-anywhere\.com\/api\/control"/);
  assert.match(webCh, /DEFAULT_DESKTOP_DEEP_LINK_SCHEME[^=]*=\s*"dev\.agentsanywhere\.desktop\.v3\.alpha"/);
  assert.match(readFile(dir, "alpha/web-alpha/package.json"), /file:\.\.\/vendor\/aap\/packages\/aap-ts/);
  assert.doesNotMatch(readFile(dir, "alpha/web-alpha/package.json"), /file:\.\.\/\.\.\/vendor\/aap\//);

  assert.match(readFile(dir, "alpha/desktop-alpha/src/main/channel.ts"), /DEFAULT_DESKTOP_CHANNEL[^=]*=\s*"alpha"/);
  const dskPkg = JSON.parse(readFile(dir, "alpha/desktop-alpha/package.json"));
  assert.equal(dskPkg.productName, "Agents Anywhere Alpha");
  assert.equal(dskPkg.build.appId, "dev.agentsanywhere.desktop.v3.alpha");
  assert.equal(dskPkg.build.productName, "Agents Anywhere Alpha");
  assert.equal(dskPkg.build.artifactName, "AgentsAnywhereAlpha-${version}-${os}-${arch}.${ext}");
  assert.deepEqual(dskPkg.build.protocols[0], {
    name: "Agents Anywhere Alpha",
    schemes: ["dev.agentsanywhere.desktop.v3.alpha"],
  });
  assert.equal(dskPkg.build.linux.executableName, "agents-anywhere-alpha");
  assert.equal(dskPkg.build.publish[0].channel, "alpha");
  assert.match(dskPkg.build.publish[0].url, /alpha\.agents-anywhere\.com/);

  const dskCfg = JSON.parse(readFile(dir, "alpha/desktop-alpha/config.json"));
  assert.equal(dskCfg.defaultControlUrl, "https://alpha.agents-anywhere.com/api/control");
  assert.match(dskCfg.updates.feedUrl, /alpha\.agents-anywhere\.com/);

  const iosCfg = readFile(dir, "alpha/ios-alpha/Config/Channel.xcconfig");
  for (const [k, v] of Object.entries(ALPHA_IOS_XCCONFIG)) {
    assert.ok(iosCfg.includes(`${k} = ${v}`), `missing ${k} = ${v} in iOS xcconfig`);
  }

  const androidProps = readFile(dir, "alpha/android-alpha/channel.properties");
  for (const [k, v] of Object.entries(ALPHA_ANDROID_PROPERTIES)) {
    assert.ok(androidProps.includes(`${k}=${v}`), `missing ${k}=${v} in Android channel.properties`);
  }

  // Retired Go orches-cli-alpha must NOT be recreated on bootstrap while Stable orches-cli stays checked
  assert.equal(fs.existsSync(path.join(dir, "alpha/orches-cli-alpha")), false);

  // Re-bootstrap without --force must refuse
  assert.throws(() => bootstrapAlpha({ repoRoot: dir }), /Pass --force/);

  // Check must pass completely after bootstrap!
  const postCheck = checkIdentities({ repoRoot: dir });
  assert.equal(postCheck.ok, true, postCheck.errors.join("\n"));
  assert.equal(postCheck.alphaMaterialized, true);
  assert.ok(postCheck.checkedAlpha.length >= 10);
  assert.ok(postCheck.checkedStable.includes("orches-cli/internal/config/channel.go"));
});

test("status classifies unchanged, alpha-only, stable-only, both-modified and ignores protected identity files", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Immediately after bootstrap -> zero diffs (protected identity files ignored!)
  const clean = computeStatus({ repoRoot: dir });
  assert.equal(clean.counts["alpha-only"], 0);
  assert.equal(clean.counts["stable-only"], 0);
  assert.equal(clean.counts["both-modified"], 0);
  assert.ok(clean.counts.unchanged > 0);

  // Edit protected identity files on alpha -> still zero diffs
  writeFile(dir, "alpha/desktop-alpha/src/main/channel.ts", 'export const DEFAULT_DESKTOP_CHANNEL = "alpha"; // note\n');

  // Create one of each classification
  writeFile(dir, "alpha/web-alpha/components/banner.tsx", "export function Banner() { return 'alpha-ui'; }\n");
  writeFile(dir, "alpha/web-alpha/components/new-alpha.tsx", "export const NEW = true;\n");
  writeFile(dir, "server-v3/aa_control/api/health.py", 'def health() -> str:\n    return "ok-stable"\n');
  writeFile(
    dir,
    "connector-v3/src/runtime/worker.ts",
    readFile(dir, "connector-v3/src/runtime/worker.ts").replace("default", "stable-worker"),
  );
  writeFile(
    dir,
    "alpha/connector-alpha/src/runtime/worker.ts",
    readFile(dir, "alpha/connector-alpha/src/runtime/worker.ts").replace("WORKER_RETRY = 3", "WORKER_RETRY = 5"),
  );

  const st = computeStatus({ repoRoot: dir });
  const byKey = new Map(st.entries.map((e) => [`${e.module}/${e.relPath}`, e]));

  assert.equal(byKey.get("web/components/banner.tsx")?.state, "alpha-only");
  assert.equal(byKey.get("web/components/banner.tsx")?.detail, "modified");
  assert.equal(byKey.get("web/components/new-alpha.tsx")?.state, "alpha-only");
  assert.equal(byKey.get("web/components/new-alpha.tsx")?.detail, "added");
  assert.equal(byKey.get("server/aa_control/api/health.py")?.state, "stable-only");
  assert.equal(byKey.get("connector/src/runtime/worker.ts")?.state, "both-modified");
  assert.equal(byKey.has("desktop/src/main/channel.ts"), false);

  // diff excludes protected identity files and displays functional changes
  const diffOut = computeDiff({ repoRoot: dir });
  assert.match(diffOut, /alpha-ui/);
  assert.doesNotMatch(diffOut, /DEFAULT_DESKTOP_CHANNEL/);
});

test("promote fast-forwards alpha-only changes, 3-way merges concurrent non-overlapping edits cleanly, and protects Stable identity files", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // 1. Alpha-only edit + new file
  writeFile(dir, "alpha/web-alpha/components/banner.tsx", "export function Banner() { return 'alpha-banner'; }\n");
  writeFile(dir, "alpha/contracts/aa-v3/new-contract.json", '{"ok":true}\n');

  // 2. Concurrent NON-OVERLAPPING edits in connector/src/runtime/worker.ts
  writeFile(
    dir,
    "connector-v3/src/runtime/worker.ts",
    readFile(dir, "connector-v3/src/runtime/worker.ts").replace("WORKER_NAME = 'default'", "WORKER_NAME = 'stable-fix'"),
  );
  writeFile(
    dir,
    "alpha/connector-alpha/src/runtime/worker.ts",
    readFile(dir, "alpha/connector-alpha/src/runtime/worker.ts").replace("WORKER_RETRY = 3", "WORKER_RETRY = 9"),
  );

  // 3. Dry-run must NOT mutate Stable
  const dryRes = promoteAlpha({ repoRoot: dir, dryRun: true });
  assert.equal(dryRes.fastForwarded.length, 2);
  assert.equal(dryRes.mergedClean.length, 1);
  assert.match(readFile(dir, "web-v3/components/banner.tsx"), /return 'v3'/);

  // 4. Real promote
  const res = promoteAlpha({ repoRoot: dir });
  assert.equal(res.conflicts.length, 0);
  assert.equal(res.fastForwarded.length, 2);
  assert.equal(res.mergedClean.length, 1);

  // Verify fast-forwarded files
  assert.match(readFile(dir, "web-v3/components/banner.tsx"), /alpha-banner/);
  assert.equal(readFile(dir, "contracts/aa-v3/new-contract.json"), '{"ok":true}\n');

  // Verify 3-way merged file preserved BOTH Stable's fix AND Alpha's addition!
  const mergedWorker = readFile(dir, "connector-v3/src/runtime/worker.ts");
  assert.match(mergedWorker, /WORKER_NAME = 'stable-fix'/);
  assert.match(mergedWorker, /WORKER_RETRY = 9/);
  assert.doesNotMatch(mergedWorker, /<<<<<<<|=======|>>>>>>>/);

  // Verify Stable identity files were NEVER touched (even when explicitly targeted!)
  const explicitProt = promoteAlpha({
    repoRoot: dir,
    modules: ["ios"],
    file: "Config/Channel.xcconfig",
  });
  assert.equal(explicitProt.skippedProtected.length, 1);
  assert.match(readFile(dir, "ios-v3/Config/Channel.xcconfig"), /AA_APP_CHANNEL = stable/);

  // Verify LCA manifest math: status now reports worker.ts as `stable-only`, and pulling brings stable-fix into alpha cleanly!
  const afterPromoteStatus = computeStatus({ repoRoot: dir, modules: ["connector"] });
  const workerStatus = afterPromoteStatus.entries.find((e) => e.relPath === "src/runtime/worker.ts");
  assert.equal(workerStatus?.state, "stable-only");

  const pullRes = pullStable({ repoRoot: dir, modules: ["connector"] });
  assert.equal(pullRes.conflicts.length, 0);
  assert.equal(pullRes.fastForwarded.length, 1);
  assert.equal(
    readFile(dir, "alpha/connector-alpha/src/runtime/worker.ts"),
    readFile(dir, "connector-v3/src/runtime/worker.ts"),
  );
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});

test("promote surfaces conflict markers with exit code 2 on overlapping edits and does NOT update manifest for conflicted file", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  const manifestBefore = readManifest(dir);
  const origWorkerEntry = manifestBefore.modules.connector.files["src/runtime/worker.ts"];

  // Overlapping edits on the exact same line (WORKER_TIMEOUT_MS)
  writeFile(
    dir,
    "connector-v3/src/runtime/worker.ts",
    readFile(dir, "connector-v3/src/runtime/worker.ts").replace("WORKER_TIMEOUT_MS = 5000", "WORKER_TIMEOUT_MS = 7000"),
  );
  writeFile(
    dir,
    "alpha/connector-alpha/src/runtime/worker.ts",
    readFile(dir, "alpha/connector-alpha/src/runtime/worker.ts").replace("WORKER_TIMEOUT_MS = 5000", "WORKER_TIMEOUT_MS = 9999"),
  );
  // Plus a clean alpha-only edit in another file to prove clean files still sync while conflicted file does not update manifest
  writeFile(dir, "alpha/web-alpha/components/banner.tsx", "export function Banner() { return 'clean-other'; }\n");

  const proc = runCliProc(dir, ["promote"]);
  assert.equal(proc.status, 2, `expected exit code 2 on conflict, got ${proc.status}\nstderr=${proc.stderr}`);
  assert.match(proc.stdout, /CONFLICT/);
  assert.match(proc.stdout, /connector-v3\/src\/runtime\/worker\.ts/);

  // Stable worker.ts MUST contain conflict markers with labels `stable` and `alpha`
  const conflicted = readFile(dir, "connector-v3/src/runtime/worker.ts");
  assert.match(conflicted, /<<<<<<< stable/);
  assert.match(conflicted, /WORKER_TIMEOUT_MS = 7000/);
  assert.match(conflicted, /=======/);
  assert.match(conflicted, /WORKER_TIMEOUT_MS = 9999/);
  assert.match(conflicted, />>>>>>> alpha/);

  // Manifest entry for conflicted file MUST remain unchanged!
  const manifestAfter = readManifest(dir);
  assert.deepEqual(manifestAfter.modules.connector.files["src/runtime/worker.ts"], origWorkerEntry);
  // While the clean file synced properly
  assert.match(readFile(dir, "web-v3/components/banner.tsx"), /clean-other/);
});

test("3-way merge falls back cleanly to base_commit via git show when base_git_blob is unavailable", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Simulate a fresh clone where the loose blob SHA is absent, leaving only base_commit
  const manifest = readManifest(dir);
  manifest.modules.connector.files["src/runtime/worker.ts"].base_git_blob =
    "0000000000000000000000000000000000000000";
  writeManifest(dir, manifest);

  writeFile(
    dir,
    "connector-v3/src/runtime/worker.ts",
    readFile(dir, "connector-v3/src/runtime/worker.ts").replace("WORKER_NAME = 'default'", "WORKER_NAME = 'from-stable'"),
  );
  writeFile(
    dir,
    "alpha/connector-alpha/src/runtime/worker.ts",
    readFile(dir, "alpha/connector-alpha/src/runtime/worker.ts").replace("WORKER_RETRY = 3", "WORKER_RETRY = 11"),
  );

  const res = promoteAlpha({ repoRoot: dir, modules: ["connector"] });
  assert.equal(res.conflicts.length, 0);
  assert.equal(res.mergedClean.length, 1);
  assert.equal(res.mergedClean[0].baseSource, "base-commit");

  const merged = readFile(dir, "connector-v3/src/runtime/worker.ts");
  assert.match(merged, /WORKER_NAME = 'from-stable'/);
  assert.match(merged, /WORKER_RETRY = 11/);
});

test("pull syncs Stable fixes into Alpha (including 3-way merge) without touching Alpha identity files", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Stable fix + new Stable file + Stable identity edit (must NOT touch Alpha identity!)
  writeFile(dir, "server-v3/aa_control/api/health.py", 'def health() -> str:\n    return "ok-v3.1"\n');
  writeFile(dir, "server-v3/aa_control/api/ready.py", 'def ready() -> bool:\n    return True\n');
  writeFile(
    dir,
    "desktop-v3/config.json",
    readFile(dir, "desktop-v3/config.json").replace("10000", "15000"),
  );

  // Concurrent non-overlapping edits on worker.ts
  writeFile(
    dir,
    "connector-v3/src/runtime/worker.ts",
    readFile(dir, "connector-v3/src/runtime/worker.ts").replace("WORKER_NAME = 'default'", "WORKER_NAME = 'stable-v2'"),
  );
  writeFile(
    dir,
    "alpha/connector-alpha/src/runtime/worker.ts",
    readFile(dir, "alpha/connector-alpha/src/runtime/worker.ts").replace("WORKER_RETRY = 3", "WORKER_RETRY = 42"),
  );

  const res = pullStable({ repoRoot: dir });
  assert.equal(res.conflicts.length, 0);
  assert.equal(res.fastForwarded.length, 2);
  assert.equal(res.mergedClean.length, 1);

  assert.match(readFile(dir, "alpha/server-alpha/aa_control/api/health.py"), /ok-v3\.1/);
  assert.match(readFile(dir, "alpha/server-alpha/aa_control/api/ready.py"), /return True/);

  const alphaWorker = readFile(dir, "alpha/connector-alpha/src/runtime/worker.ts");
  assert.match(alphaWorker, /WORKER_NAME = 'stable-v2'/);
  assert.match(alphaWorker, /WORKER_RETRY = 42/);

  // Alpha desktop config.json MUST retain alpha URLs and NOT be overwritten by Stable config.json!
  const alphaCfg = JSON.parse(readFile(dir, "alpha/desktop-alpha/config.json"));
  assert.equal(alphaCfg.defaultControlUrl, "https://alpha.agents-anywhere.com/api/control");
  assert.equal(alphaCfg.updates.healthTimeoutMs, 10000);
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});

test("connector/package.json dependency changes skip by default with hint and safely reverse-rewrite vendor paths with --allow-deps", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Add a new dependency inside alpha/connector-alpha/package.json
  const alphaPkg = JSON.parse(readFile(dir, "alpha/connector-alpha/package.json"));
  alphaPkg.dependencies.zod = "^4.0.0";
  writeFile(dir, "alpha/connector-alpha/package.json", `${JSON.stringify(alphaPkg, null, 2)}\n`);

  // Without --allow-deps: skipped with clear hint, Stable untouched
  const defaultPromote = promoteAlpha({ repoRoot: dir, modules: ["connector"] });
  assert.equal(defaultPromote.skippedProtected.length, 1);
  assert.match(defaultPromote.skippedProtected[0].message, /--allow-deps/);
  assert.equal(JSON.parse(readFile(dir, "connector-v3/package.json")).dependencies.zod, undefined);

  // With --allow-deps: zod promoted cleanly while Stable keeps channel-local `file:../vendor/aap/packages/aap-ts`!
  const depsPromote = promoteAlpha({ repoRoot: dir, modules: ["connector"], allowDeps: true });
  assert.equal(depsPromote.conflicts.length, 0);
  assert.equal(depsPromote.fastForwarded.length, 1);

  const stablePkgRaw = readFile(dir, "connector-v3/package.json");
  const stablePkg = JSON.parse(stablePkgRaw);
  assert.equal(stablePkg.dependencies.zod, "^4.0.0");
  assert.equal(stablePkg.dependencies["@anywhere-labs/aap"], "file:../vendor/aap/packages/aap-ts");
  assert.doesNotMatch(stablePkgRaw, /file:\.\.\/\.\.\/vendor\/aap\//);
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});

test("delete propagation requires --delete flag", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  fs.unlinkSync(path.join(dir, "alpha/contracts/aa-v3/sas-vectors.json"));

  // Without --delete: Stable file preserved
  const noDel = promoteAlpha({ repoRoot: dir, modules: ["contracts"] });
  assert.equal(noDel.deleted.length, 0);
  assert.equal(noDel.skippedDeletes.length, 1);
  assert.equal(fs.existsSync(path.join(dir, "contracts/aa-v3/sas-vectors.json")), true);

  // With --delete: Stable file deleted and manifest entry pruned
  const withDel = promoteAlpha({ repoRoot: dir, modules: ["contracts"], allowDelete: true });
  assert.equal(withDel.deleted.length, 1);
  assert.equal(fs.existsSync(path.join(dir, "contracts/aa-v3/sas-vectors.json")), false);
  assert.equal(readManifest(dir).modules.contracts.files["aa-v3/sas-vectors.json"], undefined);
});

test("check fails if Alpha identity leaks into Stable, if Alpha identity reverts, or if manifest is corrupted", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Baseline valid check via CLI exits 0
  assert.equal(runCliProc(dir, ["check"]).status, 0);

  // 1. Leak alpha URL into Stable web-v3/lib/channel.ts default constant
  const origWebCh = readFile(dir, "web-v3/lib/channel.ts");
  writeFile(
    dir,
    "web-v3/lib/channel.ts",
    origWebCh.replace(
      'DEFAULT_CLOUD_SERVER_URL = "https://v3.agents-anywhere.com/api/control"',
      'DEFAULT_CLOUD_SERVER_URL = "https://alpha.agents-anywhere.com/api/control"',
    ),
  );
  const leakWeb = checkIdentities({ repoRoot: dir });
  assert.equal(leakWeb.ok, false);
  assert.ok(leakWeb.errors.some((e) => e.includes("web-v3/lib/channel.ts")));
  assert.equal(runCliProc(dir, ["check"]).status, 1);
  writeFile(dir, "web-v3/lib/channel.ts", origWebCh);

  // 2. Leak alpha appId into Stable desktop-v3/package.json
  const origDskPkg = readFile(dir, "desktop-v3/package.json");
  writeFile(
    dir,
    "desktop-v3/package.json",
    origDskPkg.replace("dev.agentsanywhere.desktop.v3", "dev.agentsanywhere.desktop.v3.alpha"),
  );
  const leakDsk = checkIdentities({ repoRoot: dir });
  assert.equal(leakDsk.ok, false);
  assert.ok(leakDsk.errors.some((e) => e.includes("desktop-v3/package.json")));
  writeFile(dir, "desktop-v3/package.json", origDskPkg);

  // 3. Leak alpha bundle id into Stable ios-v3/Config/Channel.xcconfig
  const origIos = readFile(dir, "ios-v3/Config/Channel.xcconfig");
  writeFile(
    dir,
    "ios-v3/Config/Channel.xcconfig",
    origIos.replace("com.agentsanywhere.app", "com.agentsanywhere.app.alpha"),
  );
  const leakIos = checkIdentities({ repoRoot: dir });
  assert.equal(leakIos.ok, false);
  assert.ok(leakIos.errors.some((e) => e.includes("ios-v3/Config/Channel.xcconfig")));
  writeFile(dir, "ios-v3/Config/Channel.xcconfig", origIos);

  // 4. Revert Alpha android channel.properties back to stable
  const origAlphaAndroid = readFile(dir, "alpha/android-alpha/channel.properties");
  writeFile(
    dir,
    "alpha/android-alpha/channel.properties",
    origAlphaAndroid.replace("dev.agentsanywhere.v3.alpha", "dev.agentsanywhere.v3"),
  );
  const badAlpha = checkIdentities({ repoRoot: dir });
  assert.equal(badAlpha.ok, false);
  assert.ok(badAlpha.errors.some((e) => e.includes("alpha/android-alpha/channel.properties")));
  writeFile(dir, "alpha/android-alpha/channel.properties", origAlphaAndroid);

  // 5. Corrupt manifest JSON
  const origManifest = readFile(dir, MANIFEST_REL_PATH);
  writeFile(dir, MANIFEST_REL_PATH, "{broken json");
  const badManifest = checkIdentities({ repoRoot: dir });
  assert.equal(badManifest.ok, false);
  assert.ok(badManifest.errors.some((e) => e.includes(MANIFEST_REL_PATH)));
  writeFile(dir, MANIFEST_REL_PATH, origManifest);

  // Restored -> passes again!
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});

test("pull --allow-deps syncs Stable web/package.json dependency changes while keeping Alpha vendor/aap path", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  const stablePkg = JSON.parse(readFile(dir, "web-v3/package.json"));
  stablePkg.dependencies.clsx = "^2.1.1";
  writeFile(dir, "web-v3/package.json", `${JSON.stringify(stablePkg, null, 2)}\n`);

  const res = pullStable({ repoRoot: dir, modules: ["web"], allowDeps: true });
  assert.equal(res.conflicts.length, 0);
  assert.equal(res.fastForwarded.length, 1);

  const alphaPkgRaw = readFile(dir, "alpha/web-alpha/package.json");
  const alphaPkg = JSON.parse(alphaPkgRaw);
  assert.equal(alphaPkg.dependencies.clsx, "^2.1.1");
  assert.equal(alphaPkg.dependencies["@anywhere-labs/aap"], "file:../vendor/aap/packages/aap-ts");
  assert.doesNotMatch(alphaPkgRaw, /file:\.\.\/\.\.\/vendor\/aap\//);
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});

test("dual AAP submodules guard: rejects legacy tgz/../../vendor paths, validates .gitmodules, never clobbers alpha/vendor/aap, and warns on gitlink drift", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // 1. Legacy .tgz or ../../vendor/aap/ in either Stable or Alpha fails checkIdentities
  const origAlphaConnPkg = readFile(dir, "alpha/connector-alpha/package.json");
  writeFile(
    dir,
    "alpha/connector-alpha/package.json",
    origAlphaConnPkg.replace("file:../vendor/aap/packages/aap-ts", "file:../../vendor/aap/packages/aap-ts"),
  );
  const crossChannelLeak = checkIdentities({ repoRoot: dir });
  assert.equal(crossChannelLeak.ok, false);
  assert.ok(crossChannelLeak.errors.some((e) => e.includes("file:../../vendor/aap/")));

  writeFile(
    dir,
    "alpha/connector-alpha/package.json",
    origAlphaConnPkg.replace("file:../vendor/aap/packages/aap-ts", "file:../vendor/aap/anywhere-labs-aap-0.1.0.tgz"),
  );
  const tgzLeak = checkIdentities({ repoRoot: dir });
  assert.equal(tgzLeak.ok, false);
  assert.ok(tgzLeak.errors.some((e) => e.includes("legacy tarball")));
  writeFile(dir, "alpha/connector-alpha/package.json", origAlphaConnPkg);

  // 2. Missing alpha/vendor/aap entry in .gitmodules fails checkIdentities
  const origGitmodules = readFile(dir, ".gitmodules");
  writeFile(
    dir,
    ".gitmodules",
    '[submodule "vendor/aap"]\n\tpath = vendor/aap\n\turl = https://github.com/anywhere-labs/anywhere-agent-protocol.git\n',
  );
  const missingAlphaSub = checkIdentities({ repoRoot: dir });
  assert.equal(missingAlphaSub.ok, false);
  assert.ok(missingAlphaSub.errors.some((e) => e.includes("alpha/vendor/aap")));
  writeFile(dir, ".gitmodules", origGitmodules);

  // 3. Register real 160000 gitlinks at different commits and place sentinel files in alpha/vendor/aap
  const shaStable = "1111111111111111111111111111111111111111";
  const shaAlpha = "2222222222222222222222222222222222222222";
  git(dir, ["update-index", "--add", "--cacheinfo", `160000,${shaStable},vendor/aap`]);
  git(dir, ["update-index", "--add", "--cacheinfo", `160000,${shaAlpha},alpha/vendor/aap`]);
  writeFile(dir, "vendor/aap/sentinel.txt", "stable-aap\n");
  writeFile(dir, "alpha/vendor/aap/sentinel.txt", "alpha-aap\n");
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);

  // bootstrap --force, pull, and promote MUST NEVER overwrite alpha/vendor/aap or vendor/aap
  const promoted = promoteAlpha({ repoRoot: dir, modules: ["connector"], allowDeps: true });
  assert.equal(readFile(dir, "vendor/aap/sentinel.txt"), "stable-aap\n");
  assert.equal(readFile(dir, "alpha/vendor/aap/sentinel.txt"), "alpha-aap\n");
  assert.ok(
    promoted.skippedProtected.some(
      (entry) =>
        entry.reason === "submodule-gitlink-drift" &&
        entry.message.includes("22222222") &&
        entry.message.includes("11111111"),
    ),
    "promote should surface a clear gitlink drift reminder without overwriting vendor/aap",
  );

  const pulled = pullStable({ repoRoot: dir, modules: ["connector"] });
  assert.equal(readFile(dir, "alpha/vendor/aap/sentinel.txt"), "alpha-aap\n");
  assert.ok(
    pulled.skippedProtected.some((entry) => entry.reason === "submodule-gitlink-drift"),
    "pull should also surface a gitlink drift reminder",
  );

  // 4. Unindexed plain directory (gitlink removed from git index) MUST fail checkIdentities
  git(dir, ["rm", "-f", "--cached", "alpha/vendor/aap"]);
  const unindexedAlphaSub = checkIdentities({ repoRoot: dir });
  assert.equal(unindexedAlphaSub.ok, false);
  assert.ok(
    unindexedAlphaSub.errors.some((e) => e.includes("alpha/vendor/aap") && e.includes("missing gitlink")),
    `expected missing gitlink error, got: ${unindexedAlphaSub.errors.join("; ")}`,
  );

  // Restore gitlink and verify plain committed file (mode 100644 instead of 160000) is also rejected
  git(dir, ["add", "-f", "alpha/vendor/aap/sentinel.txt"]);
  const plainFileSub = checkIdentities({ repoRoot: dir });
  assert.equal(plainFileSub.ok, false);
  assert.ok(
    plainFileSub.errors.some((e) => e.includes("alpha/vendor/aap") && e.includes("expected gitlink mode 160000")),
    `expected mode 160000 error, got: ${plainFileSub.errors.join("; ")}`,
  );
  git(dir, ["rm", "-f", "--cached", "alpha/vendor/aap/sentinel.txt"]);
  git(dir, ["update-index", "--add", "--cacheinfo", `160000,${shaAlpha},alpha/vendor/aap`]);
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});

test("promote reports binary-conflict with exit code 2 without corrupting Stable or updating manifest", (t) => {
  const dir = createFixtureRepo(t);
  fs.writeFileSync(path.join(dir, "web-v3/icon.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "add binary"]);
  bootstrapAlpha({ repoRoot: dir });

  const beforeManifest = readManifest(dir).modules.web.files["icon.bin"];
  const stableBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);
  const alphaBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x03]);
  fs.writeFileSync(path.join(dir, "web-v3/icon.bin"), stableBin);
  fs.writeFileSync(path.join(dir, "alpha/web-alpha/icon.bin"), alphaBin);

  const proc = runCliProc(dir, ["promote", "--module", "web"]);
  assert.equal(proc.status, 2);
  assert.match(proc.stdout, /binary-conflict/);
  assert.deepEqual(fs.readFileSync(path.join(dir, "web-v3/icon.bin")), stableBin);
  assert.deepEqual(readManifest(dir).modules.web.files["icon.bin"], beforeManifest);
});

test("CLI apply-identity restores reverted Alpha identities and status --json emits valid JSON", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Revert an Alpha identity file -> check fails
  writeFile(
    dir,
    "alpha/connector-alpha/src/common/channel.ts",
    'export const DEFAULT_APP_CHANNEL = "stable";\n',
  );
  assert.equal(runCliProc(dir, ["check"]).status, 1);

  // apply-identity restores it -> check passes
  const applyRes = runCliProc(dir, ["apply-identity", "--module", "connector"]);
  assert.equal(applyRes.status, 0);
  assert.match(readFile(dir, "alpha/connector-alpha/src/common/channel.ts"), /DEFAULT_APP_CHANNEL = "alpha"/);
  assert.equal(runCliProc(dir, ["check"]).status, 0);

  // status --json returns structured counts
  writeFile(dir, "alpha/web-alpha/components/banner.tsx", "export function Banner() { return 'json-test'; }\n");
  const statusProc = runCliProc(dir, ["status", "--module", "web", "--json"]);
  assert.equal(statusProc.status, 0);
  const parsed = JSON.parse(statusProc.stdout);
  assert.equal(parsed.counts["alpha-only"], 1);
  assert.equal(parsed.entries.find((e) => e.relPath === "components/banner.tsx")?.state, "alpha-only");
});

test("CLI --help exits 0 and prints subcommands", (t) => {
  const dir = createFixtureRepo(t);
  const res = runCliProc(dir, ["--help"]);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /bootstrap/);
  assert.match(res.stdout, /promote/);
  assert.match(res.stdout, /pull/);
  assert.match(res.stdout, /check/);
});

test("status ignores local .artifacts screenshots under web-v3", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });
  writeFile(dir, "web-v3/embed/.artifacts/sample-dark.png", "fake-png");
  const statusProc = runCliProc(dir, ["status", "--module", "web", "--json"]);
  assert.equal(statusProc.status, 0);
  const parsed = JSON.parse(statusProc.stdout);
  assert.equal(parsed.counts["stable-only"], 0);
  assert.equal(parsed.counts["alpha-only"], 0);
});

test("codex-bridge supports bidirectional status, promote, and pull without leaking binaries", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Alpha-only edit in codex-bridge-alpha promotes cleanly into codex-bridge
  writeFile(dir, "alpha/codex-bridge-alpha/main.go", "package main\n// alpha fix\nfunc main() {}\n");
  const alphaStatus = computeStatus({ repoRoot: dir, modules: ["codex-bridge"] });
  assert.equal(alphaStatus.counts["alpha-only"], 1);
  assert.equal(alphaStatus.counts.unchanged, 1);

  const promoted = promoteAlpha({ repoRoot: dir, modules: ["codex-bridge"] });
  assert.equal(promoted.conflicts.length, 0);
  assert.equal(promoted.fastForwarded.length, 1);
  assert.match(readFile(dir, "codex-bridge/main.go"), /alpha fix/);

  // Stable-only edit in codex-bridge pulls cleanly into alpha/codex-bridge-alpha
  writeFile(dir, "codex-bridge/main.go", "package main\n// alpha fix\n// stable follow-up\nfunc main() {}\n");
  const pulled = pullStable({ repoRoot: dir, modules: ["codex-bridge"] });
  assert.equal(pulled.conflicts.length, 0);
  assert.equal(pulled.fastForwarded.length, 1);
  assert.match(readFile(dir, "alpha/codex-bridge-alpha/main.go"), /stable follow-up/);
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});

test("official Orches sources and their two bundles round-trip without syncing neighboring files", (t) => {
  const dir = createFixtureRepo(t);
  const stable = "skills/agents-anywhere";
  const alpha = `alpha/${stable}`;
  const files = ["SKILL.md", "references/tools.md"];
  const stableScript = "connector-v3/scripts/sync-orches-skill.mjs";
  const alphaScript = "alpha/connector-alpha/scripts/sync-orches-skill.mjs";
  const runGenerator = (script, mode) =>
    spawnSync(process.execPath, [script, mode], { cwd: dir, encoding: "utf8" });
  const generate = (script) => {
    const res = runGenerator(script, "generate");
    assert.equal(res.status, 0, res.stderr);
  };
  writeFile(dir, stableScript, readFile(path.resolve(THIS_DIR, ".."), stableScript));
  generate(stableScript);
  const boot = bootstrapAlpha({ repoRoot: dir });
  const bases = boot.manifest.modules["orches-skill"].files;
  assert.deepEqual(Object.keys(bases), files);
  for (const file of files) {
    assert.equal(bases[file].base_git_blob, git(dir, ["rev-parse", `HEAD:${stable}/${file}`]));
  }
  assert.equal(fs.existsSync(path.join(dir, alpha, "references/notes.md")), false);
  assert.equal(fs.existsSync(path.join(dir, "alpha/skills/other")), false);
  writeFile(dir, alphaScript, readFile(path.resolve(THIS_DIR, ".."), alphaScript));
  writeFile(dir, `${alpha}/references/notes.md`, "Alpha notes\n");
  writeFile(dir, "alpha/skills/other/SKILL.md", "Another skill\n");

  const opts = { repoRoot: dir, modules: ["orches-skill"] };
  for (const file of files) {
    const source = `${alpha}/${file}`;
    writeFile(dir, source, readFile(dir, source) + "Group commands\n");
    // Changing just one source must break the same check that CI runs.
    const drift = runGenerator(alphaScript, "check");
    assert.equal(drift.status, 1, drift.stderr);
    assert.match(drift.stderr, /DRIFT: .*orches-skill-bundle\.ts/);
    if (file === "SKILL.md") assert.match(drift.stderr, /DRIFT: .*web-alpha.*skill-bundle\.ts/);
    generate(alphaScript);
  }
  assert.equal(runGenerator(alphaScript, "check").status, 0);
  assert.deepEqual(computeStatus(opts).entries.map((e) => e.state), ["alpha-only", "alpha-only"]);
  assert.match(computeDiff({ repoRoot: dir, file: `${stable}/references/tools.md` }), /\+Group commands/);

  const snapshot = () => [MANIFEST_REL_PATH, ...files.flatMap((f) => [`${alpha}/${f}`, `${stable}/${f}`])]
    .map((file) => readFile(dir, file));
  const before = snapshot();
  assert.equal(pullStable({ ...opts, dryRun: true }).skippedOtherSideOnly.length, 2);
  const preview = promoteAlpha({ ...opts, dryRun: true });
  assert.deepEqual(preview.fastForwarded.map((e) => e.relPath), files);
  assert.deepEqual(snapshot(), before);

  // Exercise the default, all-module release path in this disposable Git repository.
  const promoted = promoteAlpha({ repoRoot: dir });
  assert.deepEqual(promoted.conflicts, []);
  for (const file of files) {
    assert.equal(readFile(dir, `${stable}/${file}`), readFile(dir, `${alpha}/${file}`));
  }
  const bundles = () => ["connector-v3/src/cli/orches-skill-bundle.ts", "web-v3/lib/orches/skill-bundle.ts"]
    .map((file) => readFile(dir, file));
  const promotedBundles = bundles();
  generate(stableScript);
  assert.deepEqual(bundles(), promotedBundles, "regeneration must retain Alpha's group commands");
  assert.equal(runGenerator(stableScript, "check").status, 0);

  for (const file of files) {
    const source = `${stable}/${file}`;
    writeFile(dir, source, readFile(dir, source) + "Stable follow-up\n");
  }
  const stableDrift = runGenerator(stableScript, "check");
  assert.equal(stableDrift.status, 1, stableDrift.stderr);
  assert.match(stableDrift.stderr, /DRIFT: .*web-v3.*skill-bundle\.ts/);
  generate(stableScript);
  const pulled = pullStable({ repoRoot: dir });
  assert.deepEqual(pulled.conflicts, []);
  assert.deepEqual(pulled.fastForwarded.filter((e) => e.module === "orches-skill").map((e) => e.relPath), files);
  for (const file of files) assert.equal(readFile(dir, `${alpha}/${file}`), readFile(dir, `${stable}/${file}`));
  assert.equal(runGenerator(alphaScript, "check").status, 0);
  assert.equal(computeStatus(opts).counts.unchanged, 2);
  assert.equal(readFile(dir, `${stable}/references/notes.md`), "Stable notes\n");
  assert.equal(readFile(dir, `${alpha}/references/notes.md`), "Alpha notes\n");
  assert.equal(readFile(dir, "skills/other/SKILL.md"), "Other skill\n");
  assert.equal(readFile(dir, "alpha/skills/other/SKILL.md"), "Another skill\n");
});

test("Orches skill three-way merge preserves independent edits and reports overlapping edits", (t) => {
  const dir = createFixtureRepo(t);
  const opts = { repoRoot: dir, modules: ["orches-skill"] };
  const stable = "skills/agents-anywhere/references/tools.md";
  const alpha = `alpha/${stable}`;
  bootstrapAlpha(opts);
  writeFile(dir, stable, "Stable first\nMiddle\nLast\n");
  writeFile(dir, alpha, "First\nMiddle\nAlpha last\n");
  assert.equal(promoteAlpha(opts).mergedClean.length, 1);
  assert.equal(readFile(dir, stable), "Stable first\nMiddle\nAlpha last\n");
  assert.equal(pullStable(opts).fastForwarded.length, 1);
  assert.equal(readFile(dir, alpha), readFile(dir, stable));

  writeFile(dir, stable, "Stable first\nStable change\nAlpha last\n");
  writeFile(dir, alpha, "Stable first\nAlpha change\nAlpha last\n");
  const original = [stable, alpha, MANIFEST_REL_PATH].map((file) => readFile(dir, file));
  for (const command of ["pull", "promote"]) {
    const preview = runCliProc(dir, [command, "--file", alpha, "--dry-run"]);
    assert.equal(preview.status, 2, preview.stderr);
    assert.match(preview.stdout, /CONFLICT.*references\/tools.md/);
    assert.deepEqual([stable, alpha, MANIFEST_REL_PATH].map((file) => readFile(dir, file)), original);
  }
  assert.equal(runCliProc(dir, ["pull", "--module", "orches-skill"]).status, 2);
  assert.match(readFile(dir, alpha), /<<<<<<< alpha\nAlpha change\n=======\nStable change\n>>>>>>> stable/);
  assert.equal(readFile(dir, stable), original[0]);
  assert.equal(readFile(dir, MANIFEST_REL_PATH), original[2]);
});

test("a missing Orches base cannot silently turn the latest Stable commit into a common ancestor", (t) => {
  const dir = createFixtureRepo(t);
  const opts = { repoRoot: dir, modules: ["orches-skill"] };
  const stable = "skills/agents-anywhere/SKILL.md";
  const alpha = `alpha/${stable}`;
  const { manifest } = bootstrapAlpha(opts);
  writeFile(dir, stable, "Stable edit\n");
  writeFile(dir, alpha, "Alpha edit\n");
  git(dir, ["add", stable]);
  git(dir, ["commit", "-m", "Independent Stable change"]);
  manifest.base_commit = git(dir, ["rev-parse", "HEAD"]);
  manifest.modules["orches-skill"].files["SKILL.md"].base_git_blob = "0".repeat(40);
  writeManifest(dir, manifest);
  assert.equal(promoteAlpha(opts).conflicts[0]?.reason, "missing-or-mismatched-base");
  delete manifest.modules["orches-skill"];
  writeManifest(dir, manifest);
  assert.equal(pullStable(opts).conflicts[0]?.reason, "missing-or-mismatched-base");
  assert.equal(readFile(dir, stable), "Stable edit\n");
  assert.equal(readFile(dir, alpha), "Alpha edit\n");
});

test("CI checks Orches bundle drift even when only a skill source changes", (t) => {
  const stableWorkflow = ".github/workflows/ci.yml";
  const alphaWorkflow = ".github/workflows/alpha-ci.yml";
  for (const file of ["SKILL.md", "references/tools.md"]) {
    const selected = runWorkflowPathSelector(t, stableWorkflow, [`skills/agents-anywhere/${file}`]);
    assert.equal(selected.connector_v3, "true");
  }
  const stable = extractWorkflowPathsScript(stableWorkflow).yml.split("\n  connector-v3:\n")[1].split("\n  web-v3:\n")[0];
  assert.match(stable, /node scripts\/sync-orches-skill\.mjs check/);
  // Alpha's sync job runs before any path-selected builds, including on skill-only PRs.
  const alpha = extractWorkflowPathsScript(alphaWorkflow).yml.split("\n  changes:\n")[0];
  assert.match(alpha, /pull_request:\s+paths:\s+- "alpha\/\*\*"/);
  assert.match(alpha, /\n  alpha-sync:\n[\s\S]*node alpha\/connector-alpha\/scripts\/sync-orches-skill\.mjs check/);
});

function extractWorkflowPathsScript(workflowRelPath) {
  const repoRoot = path.resolve(THIS_DIR, "..");
  const yml = fs.readFileSync(path.join(repoRoot, workflowRelPath), "utf8");
  const match = /id:\s*paths[\s\S]*?run:\s*\|\r?\n([\s\S]*?)\r?\n\s{2}[a-zA-Z0-9_-]+:/m.exec(yml);
  assert.ok(match, `failed to extract paths step bash script from ${workflowRelPath}`);
  const lines = match[1].split(/\r?\n/);
  const minIndent = Math.min(
    ...lines.filter((l) => l.trim().length > 0).map((l) => /^ */.exec(l)[0].length),
  );
  return {
    yml,
    script: lines.map((l) => l.slice(minIndent)).join("\n"),
  };
}

function runWorkflowPathSelector(t, workflowRelPath, changedRelPaths, materializedDirs = []) {
  const { script } = extractWorkflowPathsScript(workflowRelPath);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-wf-paths-"));
  const runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-wf-tmp-"));
  const githubOutput = path.join(runnerTemp, "github_output");
  t.after(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(runnerTemp, { recursive: true, force: true });
  });

  git(workDir, ["init", "-b", "main"]);
  git(workDir, ["config", "user.name", "AA Test"]);
  git(workDir, ["config", "user.email", "test@agents-anywhere.local"]);
  writeFile(workDir, "README.md", "base\n");
  for (const d of materializedDirs) {
    fs.mkdirSync(path.join(workDir, d), { recursive: true });
  }
  git(workDir, ["add", "."]);
  git(workDir, ["commit", "-m", "base"]);
  const baseSha = git(workDir, ["rev-parse", "HEAD"]);

  for (const rel of changedRelPaths) {
    writeFile(workDir, rel, `changed ${rel}\n`);
  }
  git(workDir, ["add", "."]);
  git(workDir, ["commit", "-m", "change"]);
  const headSha = git(workDir, ["rev-parse", "HEAD"]);

  // Replace `git fetch --no-tags --depth=1 origin "$BASE_SHA"` with a no-op because commits are local.
  const runnableScript = script.replace(/git fetch --no-tags --depth=1 origin "\$BASE_SHA"/g, ":");
  fs.writeFileSync(githubOutput, "", "utf8");
  const res = spawnSync("bash", ["-euo", "pipefail", "-c", runnableScript], {
    cwd: workDir,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      CHECK_SCOPE: "all",
      BASE_SHA: baseSha,
      GITHUB_SHA: headSha,
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: githubOutput,
    },
  });
  assert.equal(res.status, 0, `path selector failed for ${workflowRelPath}:\n${res.stderr}\n${res.stdout}`);

  const outputs = {};
  for (const line of fs.readFileSync(githubOutput, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) outputs[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return outputs;
}

test("CI and Alpha CI path filters select codex-bridge, android-core, and Alpha jobs accurately", (t) => {
  const ciOnlyBridge = runWorkflowPathSelector(t, ".github/workflows/ci.yml", ["codex-bridge/main.go"]);
  assert.equal(ciOnlyBridge.codex_bridge, "true");
  assert.equal(ciOnlyBridge.orches_cli, "false");
  assert.equal(ciOnlyBridge.connector_v3, "false");
  assert.equal(ciOnlyBridge.web_v3, "false");
  assert.equal(ciOnlyBridge.desktop_v3, "false");
  assert.equal(ciOnlyBridge.server_v3, "false");
  assert.equal(ciOnlyBridge.android_v3, "false");
  assert.equal(ciOnlyBridge.docs, "false");

  const ciOnlyAndroid = runWorkflowPathSelector(t, ".github/workflows/ci.yml", [
    "android-v3/core/src/main/kotlin/dev/agentsanywhere/v3/core/Foo.kt",
  ]);
  assert.equal(ciOnlyAndroid.android_v3, "true");
  assert.equal(ciOnlyAndroid.web_v3, "false");

  const ciAlphaBridge = runWorkflowPathSelector(t, ".github/workflows/ci.yml", [
    "alpha/codex-bridge-alpha/main.go",
  ]);
  assert.equal(ciAlphaBridge.codex_bridge, "false");

  const alphaMaterialized = [
    "alpha/connector-alpha",
    "alpha/web-alpha",
    "alpha/desktop-alpha",
    "alpha/server-alpha",
    "alpha/android-alpha",
    "alpha/codex-bridge-alpha",
    "alpha/ios-alpha",
  ];
  const alphaOnlyBridge = runWorkflowPathSelector(
    t,
    ".github/workflows/alpha-ci.yml",
    ["alpha/codex-bridge-alpha/main.go"],
    alphaMaterialized,
  );
  assert.equal(alphaOnlyBridge.codex_bridge_alpha, "true");
  assert.equal(alphaOnlyBridge.orches_cli_alpha, undefined);
  assert.equal(alphaOnlyBridge.connector_alpha, "false");
  assert.equal(alphaOnlyBridge.web_alpha, "false");
  assert.equal(alphaOnlyBridge.desktop_alpha, "false");
  assert.equal(alphaOnlyBridge.server_alpha, "false");
  assert.equal(alphaOnlyBridge.android_alpha, "false");
  assert.equal(alphaOnlyBridge.ios_alpha, "false");

  const alphaOnlyAndroid = runWorkflowPathSelector(
    t,
    ".github/workflows/alpha-ci.yml",
    ["alpha/android-alpha/core/src/test/kotlin/dev/agentsanywhere/v3/core/FooTest.kt"],
    alphaMaterialized,
  );
  assert.equal(alphaOnlyAndroid.android_alpha, "true");
  assert.equal(alphaOnlyAndroid.web_alpha, "false");

  const alphaStableBridge = runWorkflowPathSelector(
    t,
    ".github/workflows/alpha-ci.yml",
    ["codex-bridge/main.go"],
    alphaMaterialized,
  );
  assert.equal(alphaStableBridge.codex_bridge_alpha, "false");

  // Dual AAP submodules trigger strictly per channel (git diff emits path without trailing slash!)
  const ciStableSubmodule = runWorkflowPathSelector(t, ".github/workflows/ci.yml", ["vendor/aap"]);
  assert.equal(ciStableSubmodule.connector_v3, "true");
  assert.equal(ciStableSubmodule.web_v3, "true");
  assert.equal(ciStableSubmodule.desktop_v3, "true");
  assert.equal(ciStableSubmodule.server_v3, "false");

  const ciAlphaSubmodule = runWorkflowPathSelector(t, ".github/workflows/ci.yml", ["alpha/vendor/aap"]);
  assert.equal(ciAlphaSubmodule.connector_v3, "false");
  assert.equal(ciAlphaSubmodule.web_v3, "false");
  assert.equal(ciAlphaSubmodule.desktop_v3, "false");

  const alphaAlphaSubmodule = runWorkflowPathSelector(
    t,
    ".github/workflows/alpha-ci.yml",
    ["alpha/vendor/aap"],
    alphaMaterialized,
  );
  assert.equal(alphaAlphaSubmodule.connector_alpha, "true");
  assert.equal(alphaAlphaSubmodule.web_alpha, "true");
  assert.equal(alphaAlphaSubmodule.desktop_alpha, "true");
  assert.equal(alphaAlphaSubmodule.server_alpha, "false");

  const alphaStableSubmodule = runWorkflowPathSelector(
    t,
    ".github/workflows/alpha-ci.yml",
    ["vendor/aap"],
    alphaMaterialized,
  );
  assert.equal(alphaStableSubmodule.connector_alpha, "false");
  assert.equal(alphaStableSubmodule.web_alpha, "false");
  assert.equal(alphaStableSubmodule.desktop_alpha, "false");

  const ciBuildAap = runWorkflowPathSelector(t, ".github/workflows/ci.yml", ["scripts/build-aap.mjs"]);
  assert.equal(ciBuildAap.connector_v3, "true");
  assert.equal(ciBuildAap.web_v3, "true");
  assert.equal(ciBuildAap.desktop_v3, "true");

  const alphaBuildAap = runWorkflowPathSelector(
    t,
    ".github/workflows/alpha-ci.yml",
    ["scripts/build-aap.mjs"],
    alphaMaterialized,
  );
  assert.equal(alphaBuildAap.connector_alpha, "true");
  assert.equal(alphaBuildAap.web_alpha, "true");
  assert.equal(alphaBuildAap.desktop_alpha, "true");

  // Confirm both workflows define Go vet + race test jobs bound to their bridge directory
  const ciYml = extractWorkflowPathsScript(".github/workflows/ci.yml").yml;
  assert.match(ciYml, /\n  codex-bridge:\n[\s\S]*if:\s*needs\.changes\.outputs\.codex_bridge == 'true'/);
  assert.match(ciYml, /\n  codex-bridge:\n[\s\S]*working-directory:\s*codex-bridge/);
  assert.match(ciYml, /\n  codex-bridge:\n[\s\S]*go vet \.\.\.|\n  codex-bridge:\n[\s\S]*go vet \.\/\.\.\./);
  assert.match(ciYml, /\n  codex-bridge:\n[\s\S]*go test -race/);

  const alphaCiYml = extractWorkflowPathsScript(".github/workflows/alpha-ci.yml").yml;
  assert.match(
    alphaCiYml,
    /\n  codex-bridge-alpha:\n[\s\S]*if:\s*needs\.changes\.outputs\.codex_bridge_alpha == 'true'/,
  );
  assert.match(alphaCiYml, /\n  codex-bridge-alpha:\n[\s\S]*working-directory:\s*alpha\/codex-bridge-alpha/);
  assert.match(alphaCiYml, /\n  codex-bridge-alpha:\n[\s\S]*go vet \.\/\.\.\./);
  assert.match(alphaCiYml, /\n  codex-bridge-alpha:\n[\s\S]*go test -race/);
});

test("RETIRED_ALPHA_MODULES guard rejects resurrected retired dirs/manifest entries and desktop x64ArchFiles drift on promote", (t) => {
  const dir = createFixtureRepo(t);
  bootstrapAlpha({ repoRoot: dir });

  // Selecting a retired module explicitly errors with clear retirement guidance
  assert.throws(() => computeStatus({ repoRoot: dir, modules: ["orches"] }), /retired from alpha/i);

  // Resurrecting a retired Alpha directory fails checkIdentities
  writeFile(dir, "alpha/orches-cli-alpha/go.mod", "module retired\n");
  const resurrected = checkIdentities({ repoRoot: dir });
  assert.equal(resurrected.ok, false);
  assert.ok(resurrected.errors.some((e) => e.includes("alpha/orches-cli-alpha") && e.includes("retired")));
  fs.rmSync(path.join(dir, "alpha/orches-cli-alpha"), { recursive: true, force: true });

  // Stale retired module entry in manifest fails checkIdentities
  const rawManifest = readManifest(dir);
  rawManifest.modules.orches = { stable: "orches-cli", alpha: "alpha/orches-cli-alpha", files: {} };
  fs.writeFileSync(path.join(dir, MANIFEST_REL_PATH), `${JSON.stringify(rawManifest, null, 2)}\n`, "utf8");
  const staleManifest = checkIdentities({ repoRoot: dir });
  assert.equal(staleManifest.ok, false);
  assert.ok(staleManifest.errors.some((e) => e.includes('retired Alpha module entry "orches"')));
  delete rawManifest.modules.orches;
  writeManifest(dir, rawManifest);

  // Alpha desktop uses bundled standard Node and has node-darwin-* in alpha/desktop-alpha/package.json,
  // while Stable desktop-v3/package.json still lacks node-darwin-* in x64ArchFiles.
  const alphaDesktopPkg = JSON.parse(readFile(dir, "alpha/desktop-alpha/package.json"));
  alphaDesktopPkg.build.mac = { x64ArchFiles: "Contents/Resources/connector/bin/node-darwin-*" };
  writeFile(dir, "alpha/desktop-alpha/package.json", `${JSON.stringify(alphaDesktopPkg, null, 2)}\n`);
  writeFile(
    dir,
    "alpha/desktop-alpha/scripts/bundle-connector.mjs",
    "export const plan = resolveBundledNodePlan({ targets: [] }); // stages node-darwin-arm64\n",
  );

  // Before promote, Stable desktop-v3 has no bundled-node bundle-connector.mjs -> check passes
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);

  // Promoting desktop emits an explicit protected-packaging-drift reminder for desktop-v3/package.json
  const promoted = promoteAlpha({ repoRoot: dir, modules: ["desktop"] });
  assert.ok(
    promoted.skippedProtected.some(
      (entry) => entry.reason === "protected-packaging-drift" && entry.message.includes("node-darwin-*"),
    ),
  );

  // After promote copies bundle-connector.mjs into desktop-v3/ without updating protected desktop-v3/package.json,
  // checkIdentities fails fast until desktop-v3/package.json build.mac.x64ArchFiles is updated.
  const postPromoteCheck = checkIdentities({ repoRoot: dir });
  assert.equal(postPromoteCheck.ok, false);
  assert.ok(
    postPromoteCheck.errors.some(
      (e) => e.includes("desktop-v3/package.json") && e.includes("node-darwin-*"),
    ),
  );

  // Updating desktop-v3/package.json x64ArchFiles clears the error cleanly
  const stableDesktopPkg = JSON.parse(readFile(dir, "desktop-v3/package.json"));
  stableDesktopPkg.build.mac = { x64ArchFiles: "Contents/Resources/connector/bin/node-darwin-*" };
  writeFile(dir, "desktop-v3/package.json", `${JSON.stringify(stableDesktopPkg, null, 2)}\n`);
  assert.equal(checkIdentities({ repoRoot: dir }).ok, true);
});
