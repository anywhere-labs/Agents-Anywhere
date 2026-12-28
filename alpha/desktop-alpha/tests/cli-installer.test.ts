import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_DESKTOP_CHANNEL,
  getDesktopChannelProfile,
} from "../src/main/channel.js";
import {
  desktopOrchesReady,
  getDesktopCliStatus,
  installDesktopCli,
  installDesktopCliSkill,
  POSIX_SHIM_MARKER,
  renderPosixShim,
  renderWindowsShim,
  uninstallDesktopCli,
  WIN_SHIM_MARKER,
} from "../src/main/cli-installer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const CONNECTOR_DIR =
  (path.basename(DESKTOP_ROOT).endsWith("-alpha") || path.basename(path.resolve(DESKTOP_ROOT, "..")) === "alpha") &&
  existsSync(path.resolve(DESKTOP_ROOT, "..", "connector-alpha"))
    ? path.resolve(DESKTOP_ROOT, "..", "connector-alpha")
    : path.resolve(DESKTOP_ROOT, "..", "connector-v3");
const CONNECTOR_CLI_ENTRY = path.join(CONNECTOR_DIR, "dist", "src", "cli.js");
const DEFAULT_CHANNEL_PROFILE = getDesktopChannelProfile(DEFAULT_DESKTOP_CHANNEL);
const ALPHA_FLAG_RE = DEFAULT_DESKTOP_CHANNEL === "alpha" ? " --alpha" : "";

test("Desktop readiness checks the live PATH and preserves an external CLI after uninstall", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "aa-orches-path-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "managed");
  const external = path.join(root, "external");
  mkdirSync(external);
  const opts = {
    execPath: process.execPath, cliEntry: path.join(root, "cli.js"),
    homeDir: root, binDirOverride: bin, platform: "linux" as const,
    channel: DEFAULT_DESKTOP_CHANNEL, env: { PATH: external, HOME: root },
  };
  const installed = await installDesktopCli(opts);
  assert.equal(installed.status.commands.orches.installed, true);
  assert.equal(desktopOrchesReady(installed.status, opts), false);
  opts.env.PATH = bin + ":" + external;
  assert.equal(desktopOrchesReady(await getDesktopCliStatus(opts), opts), true);
  const filename = path.join(external, DEFAULT_CHANNEL_PROFILE.cliCommandNames.orches);
  writeFileSync(filename, "#!/bin/sh\n", { mode: 0o755 });
  const removed = await uninstallDesktopCli(opts);
  assert.equal(removed.status.commands.orches.installed, false);
  assert.equal(desktopOrchesReady(removed.status, opts), true);
  rmSync(filename);
  assert.equal(desktopOrchesReady(removed.status, opts), false);
  writeFileSync(filename, "no execute bit", { mode: 0o600 });
  assert.equal(desktopOrchesReady(removed.status, opts), false);
  const winOpts = { ...opts, platform: "win32" as const, env: { PATH: external, HOME: root } };
  writeFileSync(filename + ".cmd", "");
  assert.equal(desktopOrchesReady(removed.status, winOpts), true);
});

test("renderPosixShim and renderWindowsShim safely quote paths with spaces and carry managed markers", () => {
  const posix = renderPosixShim(
    "orches",
    "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
    "/Applications/Agents Anywhere.app/Contents/Resources/connector/cli-entry.mjs",
  );
  assert.match(posix, new RegExp(POSIX_SHIM_MARKER));
  assert.match(posix, /export ELECTRON_RUN_AS_NODE=1/);
  assert.match(posix, /orches "\$@"/);

  const win = renderWindowsShim(
    "orches",
    "C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe",
    "C:\\Program Files\\Agents Anywhere\\resources\\connector\\cli-entry.mjs",
  );
  assert.match(win, new RegExp(WIN_SHIM_MARKER));
  assert.match(win, /set "ELECTRON_RUN_AS_NODE=1"/);
  assert.match(win, /orches %\*/);

  // Native Go `orchesBin` skips Electron completely for `orches` while keeping `anywhere-cli` on Electron.
  const nativePosix = renderPosixShim(
    "orches",
    "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
    "/Applications/Agents Anywhere.app/Contents/Resources/connector/cli-entry.mjs",
    "/Applications/Agents Anywhere.app/Contents/Resources/connector/bin/orches-darwin-arm64",
  );
  assert.match(nativePosix, new RegExp(POSIX_SHIM_MARKER));
  assert.doesNotMatch(nativePosix, /ELECTRON_RUN_AS_NODE/);
  assert.match(
    nativePosix,
    new RegExp(
      `exec '/Applications/Agents Anywhere\\.app/Contents/Resources/connector/bin/orches-darwin-arm64'${ALPHA_FLAG_RE} "\\$@"`,
    ),
  );

  const nativeConnPosix = renderPosixShim(
    "anywhere-cli",
    "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
    "/Applications/Agents Anywhere.app/Contents/Resources/connector/cli-entry.mjs",
    "/Applications/Agents Anywhere.app/Contents/Resources/connector/bin/orches-darwin-arm64",
  );
  assert.match(nativeConnPosix, /export ELECTRON_RUN_AS_NODE=1/);

  const nativeWin = renderWindowsShim(
    "orches",
    "C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe",
    "C:\\Program Files\\Agents Anywhere\\resources\\connector\\cli-entry.mjs",
    "C:\\Program Files\\Agents Anywhere\\resources\\connector\\bin\\orches-win32-x64.exe",
  );
  assert.match(nativeWin, new RegExp(WIN_SHIM_MARKER));
  assert.doesNotMatch(nativeWin, /ELECTRON_RUN_AS_NODE/);
  assert.match(nativeWin, new RegExp(`orches-win32-x64\\.exe"${ALPHA_FLAG_RE} %\\*`));
});

test("Desktop CLI installer upgrades legacy Electron orches shim to native Go binary and invokes it for skills", async (t) => {
  if (process.platform === "win32") return;
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-cli-native-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const binDir = path.join(tmpRoot, ".local", "bin");
  mkdirSync(path.join(tmpRoot, ".codex"), { recursive: true });

  // Create a lightweight fake native `orches` executable that asserts ELECTRON_RUN_AS_NODE is unset.
  const fakeOrches = path.join(tmpRoot, "orches-native");
  writeFileSync(
    fakeOrches,
    `#!/bin/sh
if [ -n "\${ELECTRON_RUN_AS_NODE:-}" ]; then
  echo "ELECTRON_RUN_AS_NODE leaked" >&2
  exit 9
fi
if [ "\${1:-}" = "--alpha" ]; then
  shift
fi
if [ "\${1:-}" = "--version" ]; then
  echo "3.0.0-native-test"
  exit 0
fi
if [ "\${1:-}" = "skill" ] && [ "\${2:-}" = "status" ]; then
  echo '{"ok":true,"data":{"targets":[{"id":"agents","label":"Shared Agents","dir":"~/.agents/skills/agents-anywhere","installed":false,"upToDate":false,"detected":true}]}}'
  exit 0
fi
echo '{"ok":true,"data":{"entries":[{"id":"agents","label":"Shared Agents","dir":"~/.agents/skills/agents-anywhere","status":"installed"}]}}'
`,
    { encoding: "utf8", mode: 0o755 },
  );

  const legacyOpts = {
    execPath: process.execPath,
    cliEntry: CONNECTOR_CLI_ENTRY,
    platform: process.platform,
    homeDir: tmpRoot,
    binDirOverride: binDir,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", HOME: tmpRoot },
    skipWindowsRegistry: true,
  };

  // 1. Install legacy Electron shim first
  const legacyRes = await installDesktopCli(legacyOpts);
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.status.upToDate, true);

  // 2. When native `orchesBin` becomes available, legacy shim is detected as managed + stale (upToDate=false)
  const nativeOpts = { ...legacyOpts, orchesBin: fakeOrches };
  const staleStatus = await getDesktopCliStatus(nativeOpts);
  assert.equal(staleStatus.commands.orches.managed, true);
  assert.equal(staleStatus.commands.orches.upToDate, false);
  assert.equal(staleStatus.commands.anywhereCli.upToDate, true);
  assert.equal(staleStatus.skillTargets.length, 1);
  assert.equal(staleStatus.skillTargets[0]?.id, "agents");

  // 3. Re-installing upgrades `orches` to the native binary cleanly
  const upgraded = await installDesktopCli(nativeOpts);
  assert.equal(upgraded.ok, true);
  assert.equal(upgraded.status.upToDate, true);
  const out = execFileSync(path.join(binDir, DEFAULT_CHANNEL_PROFILE.cliCommandNames.orches), ["--version"], {
    encoding: "utf8",
  }).trim();
  assert.equal(out, "3.0.0-native-test");

  // 4. Skill install runs through the native binary without leaking ELECTRON_RUN_AS_NODE
  const skillRes = await installDesktopCliSkill(nativeOpts);
  assert.equal(skillRes.ok, true, skillRes.error);
  assert.equal(skillRes.entries[0]?.status, "installed");
});

test("Desktop CLI installer installs executable shims, updates shell profile idempotently, installs skills, and refuses non-managed conflicts", async (t) => {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-cli-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const binDir = path.join(tmpRoot, ".local", "bin");
  mkdirSync(path.join(tmpRoot, ".codex"), { recursive: true });

  const opts = {
    execPath: process.execPath,
    cliEntry: CONNECTOR_CLI_ENTRY,
    platform: process.platform,
    homeDir: tmpRoot,
    binDirOverride: binDir,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", HOME: tmpRoot },
    skipWindowsRegistry: true,
  };

  // Initial status: not installed
  const before = await getDesktopCliStatus(opts);
  assert.equal(before.installed, false);
  assert.equal(before.inPath, false);
  assert.ok(before.skillTargets.length >= 2);

  // Seed a legacy Desktop-managed `aa-connector` shim to verify install automatically cleans it up
  mkdirSync(binDir, { recursive: true });
  const legacyShimPath = path.join(binDir, process.platform === "win32" ? "aa-connector.cmd" : "aa-connector");
  writeFileSync(
    legacyShimPath,
    process.platform === "win32"
      ? `@echo off\r\n${WIN_SHIM_MARKER}\r\necho legacy\r\n`
      : `#!/bin/sh\n${POSIX_SHIM_MARKER}\necho legacy\n`,
    "utf8",
  );

  // Install shims
  const installed = await installDesktopCli(opts);
  assert.equal(installed.ok, true, installed.error);
  assert.equal(installed.status.installed, true);
  assert.equal(installed.status.upToDate, true);
  assert.equal(installed.status.commands.orches.managed, true);
  assert.equal(installed.status.commands.anywhereCli.managed, true);
  assert.equal(
    existsSync(legacyShimPath),
    DEFAULT_DESKTOP_CHANNEL === "alpha",
    DEFAULT_DESKTOP_CHANNEL === "alpha"
      ? "alpha install must never touch release legacy aa-connector shim"
      : "legacy managed aa-connector shim must be cleaned up on release install",
  );

  if (process.platform !== "win32") {
    const orchesPath = path.join(binDir, DEFAULT_CHANNEL_PROFILE.cliCommandNames.orches);
    const cliPath = path.join(binDir, DEFAULT_CHANNEL_PROFILE.cliCommandNames.connector);
    assert.equal(statSync(orchesPath).mode & 0o111, 0o111, "shim must be executable");

    // Actually execute the installed shims end-to-end!
    const orchesVer = execFileSync(orchesPath, ["--version"], { encoding: "utf8" }).trim();
    const cliVer = execFileSync(cliPath, ["--version"], { encoding: "utf8" }).trim();
    assert.equal(orchesVer, cliVer);
    assert.match(orchesVer, /^\d+\.\d+\.\d+/);

    // Shell profile was updated once and re-installing does NOT duplicate the export block
    const zshrc = path.join(tmpRoot, ".zshrc");
    assert.equal(existsSync(zshrc), true);
    const zshrc1 = readFileSync(zshrc, "utf8");
    assert.ok(zshrc1.includes(DEFAULT_CHANNEL_PROFILE.cliPathMarker));
    const reinstall = await installDesktopCli(opts);
    assert.equal(reinstall.ok, true);
    assert.equal(readFileSync(zshrc, "utf8"), zshrc1, "reinstall must not duplicate PATH block");
  }

  // Install Agent Skill via Desktop IPC helper
  const skillRes = await installDesktopCliSkill(opts);
  assert.equal(skillRes.ok, true, skillRes.error);
  assert.equal(existsSync(path.join(tmpRoot, ".agents", "skills", "agents-anywhere", "SKILL.md")), true);
  assert.equal(existsSync(path.join(tmpRoot, ".codex", "skills", "agents-anywhere", "SKILL.md")), true);

  // Uninstall removes managed shims cleanly
  const removed = await uninstallDesktopCli(opts);
  assert.equal(removed.ok, true);
  assert.equal(removed.status.installed, false);
  assert.equal(existsSync(removed.status.commands.orches.path), false);
  assert.equal(existsSync(removed.status.commands.anywhereCli.path), false);

  // Conflict guard: refuses to overwrite a non-managed `orches` binary
  mkdirSync(binDir, { recursive: true });
  writeFileSync(removed.status.commands.orches.path, "#!/bin/sh\necho custom\n", "utf8");
  const conflictRes = await installDesktopCli(opts);
  assert.equal(conflictRes.ok, false);
  assert.match(conflictRes.error ?? "", /non-managed/i);
  assert.equal(readFileSync(removed.status.commands.orches.path, "utf8"), "#!/bin/sh\necho custom\n");

  // Windows PATH write failure keeps upToDate=false across both install result and subsequent status queries.
  if (process.platform !== "win32") {
    const winBin = path.join(tmpRoot, "win-fail-bin");
    const winOpts = {
      execPath: "C:\\Program Files\\AA\\Agents Anywhere.exe",
      cliEntry: CONNECTOR_CLI_ENTRY,
      platform: "win32" as const,
      homeDir: tmpRoot,
      binDirOverride: winBin,
      env: { PATH: "C:\\Windows\\System32" },
      skipWindowsRegistry: false,
    };
    const winFail = await installDesktopCli(winOpts);
    assert.equal(winFail.ok, false);
    assert.equal(winFail.status.installed, true);
    assert.equal(winFail.status.upToDate, false);
    const winAfter = await getDesktopCliStatus(winOpts, { includeSkills: false });
    assert.equal(winAfter.installed, true);
    assert.equal(winAfter.upToDate, false);
    const winConfirmed = await getDesktopCliStatus(
      { ...winOpts, windowsUserPathChecker: async () => true },
      { includeSkills: false },
    );
    assert.equal(winConfirmed.upToDate, true);
    assert.equal(winConfirmed.needsShellRestart, true);

    // Exact 1 MiB profile is refused BEFORE mutating file, and installDesktopCli reports ok=false.
    const capHome = path.join(tmpRoot, "cap-1mib");
    mkdirSync(capHome, { recursive: true });
    const exact1MiB = `${"#".repeat(1024 * 1024 - 1)}\n`;
    writeFileSync(path.join(capHome, ".zshrc"), exact1MiB, "utf8");
    const capRes = await installDesktopCli({
      ...opts,
      homeDir: capHome,
      binDirOverride: path.join(capHome, ".local", "bin"),
      env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", HOME: capHome },
    });
    assert.equal(capRes.ok, false);
    assert.equal(capRes.status.upToDate, false);
    assert.equal(readFileSync(path.join(capHome, ".zshrc"), "utf8").length, 1024 * 1024);
  }
});

test("Desktop CLI installer prefers bundled standard Node + orches-bundle.mjs without ELECTRON_RUN_AS_NODE=1", async (t) => {
  const bundledNodePosix = renderPosixShim(
    "orches",
    "/Applications/Agents Anywhere Alpha.app/Contents/MacOS/Agents Anywhere Alpha",
    "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/cli-entry.mjs",
    null,
    "alpha",
    {
      bundledNodeBin: "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/bin/node-darwin-arm64",
      orchesEntry: "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/dist/src/orches-bundle.mjs",
    },
  );
  assert.doesNotMatch(bundledNodePosix, /ELECTRON_RUN_AS_NODE/);
  assert.match(bundledNodePosix, /export AA_CHANNEL=alpha/);
  assert.match(
    bundledNodePosix,
    /exec '\/Applications\/Agents Anywhere Alpha\.app\/Contents\/Resources\/connector\/bin\/node-darwin-arm64' '\/Applications\/Agents Anywhere Alpha\.app\/Contents\/Resources\/connector\/dist\/src\/orches-bundle\.mjs' --alpha "\$@"/,
  );

  const bundledConnPosix = renderPosixShim(
    "anywhere-cli",
    "/Applications/Agents Anywhere Alpha.app/Contents/MacOS/Agents Anywhere Alpha",
    "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/cli-entry.mjs",
    null,
    "alpha",
    {
      bundledNodeBin: "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/bin/node-darwin-arm64",
      orchesEntry: "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/dist/src/orches-bundle.mjs",
    },
  );
  assert.doesNotMatch(bundledConnPosix, /ELECTRON_RUN_AS_NODE/);
  assert.match(
    bundledConnPosix,
    /exec '\/Applications\/Agents Anywhere Alpha\.app\/Contents\/Resources\/connector\/bin\/node-darwin-arm64' '\/Applications\/Agents Anywhere Alpha\.app\/Contents\/Resources\/connector\/cli-entry\.mjs' --alpha "\$@"/,
  );

  const bundledNodeWin = renderWindowsShim(
    "orches",
    "C:\\Program Files\\Agents Anywhere Alpha\\Agents Anywhere Alpha.exe",
    "C:\\Program Files\\Agents Anywhere Alpha\\resources\\connector\\cli-entry.mjs",
    null,
    "alpha",
    {
      bundledNodeBin: "C:\\Program Files\\Agents Anywhere Alpha\\resources\\connector\\bin\\node-win32-x64.exe",
      orchesEntry: "C:\\Program Files\\Agents Anywhere Alpha\\resources\\connector\\dist\\src\\orches-bundle.mjs",
    },
  );
  assert.doesNotMatch(bundledNodeWin, /ELECTRON_RUN_AS_NODE/);
  assert.match(bundledNodeWin, /set "AA_CHANNEL=alpha"/);
  assert.match(bundledNodeWin, /node-win32-x64\.exe" ".*orches-bundle\.mjs" --alpha %\*/);

  if (process.platform === "win32") return;

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-cli-bundled-node-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const binDir = path.join(tmpRoot, ".local", "bin");
  const fakeOrchesBundle = path.join(tmpRoot, "orches-bundle.mjs");
  writeFileSync(
    fakeOrchesBundle,
    `if (process.env.ELECTRON_RUN_AS_NODE) {
  process.stderr.write("ELECTRON_RUN_AS_NODE leaked\\n");
  process.exit(9);
}
const args = process.argv.slice(2).filter((a) => a !== "--alpha");
if (args[0] === "--version") {
  process.stdout.write("3.0.2-bundled-node\\n");
  process.exit(0);
}
if (args[0] === "skill" && args[1] === "status") {
  process.stdout.write(JSON.stringify({ ok: true, data: { targets: [{ id: "agents", label: "Shared Agents", dir: "~/.agents/skills/agents-anywhere", installed: false, upToDate: false, detected: true }] } }));
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ok: true, data: { entries: [{ id: "agents", label: "Shared Agents", dir: "~/.agents/skills/agents-anywhere", status: "installed" }] } }));
`,
    "utf8",
  );

  const opts = {
    execPath: "/Applications/FakeElectron.app/Contents/MacOS/Electron",
    cliEntry: CONNECTOR_CLI_ENTRY,
    bundledNodeBin: process.execPath,
    orchesEntry: fakeOrchesBundle,
    platform: process.platform,
    homeDir: tmpRoot,
    binDirOverride: binDir,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", HOME: tmpRoot },
    skipWindowsRegistry: true,
  };

  const installed = await installDesktopCli(opts);
  assert.equal(installed.ok, true, installed.error);
  assert.equal(installed.status.upToDate, true);
  assert.equal(installed.status.skillTargets.length, 1);

  const orchesPath = path.join(binDir, DEFAULT_CHANNEL_PROFILE.cliCommandNames.orches);
  const orchesShim = readFileSync(orchesPath, "utf8");
  assert.doesNotMatch(orchesShim, /ELECTRON_RUN_AS_NODE/);
  assert.equal(execFileSync(orchesPath, ["--version"], { encoding: "utf8" }).trim(), "3.0.2-bundled-node");

  const skillRes = await installDesktopCliSkill(opts);
  assert.equal(skillRes.ok, true, skillRes.error);
  assert.equal(skillRes.entries[0]?.status, "installed");
});
