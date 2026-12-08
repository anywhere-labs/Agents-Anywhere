import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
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
const CONNECTOR_CLI_ENTRY = path.resolve(__dirname, "..", "..", "..", "connector-v3", "dist", "src", "cli.js");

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

  // Install shims
  const installed = await installDesktopCli(opts);
  assert.equal(installed.ok, true, installed.error);
  assert.equal(installed.status.installed, true);
  assert.equal(installed.status.upToDate, true);
  assert.equal(installed.status.commands.orches.managed, true);
  assert.equal(installed.status.commands.aaConnector.managed, true);

  if (process.platform !== "win32") {
    const orchesPath = path.join(binDir, "orches");
    const connPath = path.join(binDir, "aa-connector");
    assert.equal(statSync(orchesPath).mode & 0o111, 0o111, "shim must be executable");

    // Actually execute the installed shims end-to-end!
    const orchesVer = execFileSync(orchesPath, ["--version"], { encoding: "utf8" }).trim();
    const connVer = execFileSync(connPath, ["--version"], { encoding: "utf8" }).trim();
    assert.equal(orchesVer, connVer);
    assert.match(orchesVer, /^\d+\.\d+\.\d+/);

    // Shell profile was updated once and re-installing does NOT duplicate the export block
    const zshrc = path.join(tmpRoot, ".zshrc");
    assert.equal(existsSync(zshrc), true);
    const zshrc1 = readFileSync(zshrc, "utf8");
    assert.match(zshrc1, /Agents Anywhere CLI/);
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
  assert.equal(existsSync(removed.status.commands.aaConnector.path), false);

  // Conflict guard: refuses to overwrite a non-managed `orches` binary
  mkdirSync(binDir, { recursive: true });
  writeFileSync(removed.status.commands.orches.path, "#!/bin/sh\necho custom\n", "utf8");
  const conflictRes = await installDesktopCli(opts);
  assert.equal(conflictRes.ok, false);
  assert.match(conflictRes.error ?? "", /non-managed/i);
  assert.equal(readFileSync(removed.status.commands.orches.path, "utf8"), "#!/bin/sh\necho custom\n");
});

test("macOS native elastic overscroll (scrollBounce) is enabled in main window and side browser", () => {
  const mainTs = readFileSync(path.resolve(__dirname, "..", "..", "src", "main", "main.ts"), "utf8");
  const sideBrowserTs = readFileSync(
    path.resolve(__dirname, "..", "..", "src", "main", "side-browser.ts"),
    "utf8"
  );
  assert.match(mainTs, /\bscrollBounce:\s*true\b/);
  assert.match(sideBrowserTs, /\bscrollBounce:\s*true\b/);
});
