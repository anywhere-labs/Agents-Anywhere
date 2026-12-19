import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";

import {
  AGENT_CATALOG,
  ConnectorHost,
  DEFAULT_APP_CHANNEL,
  DEFAULT_CLOUD_SERVER_URL,
  DEFAULT_LAN_PORT,
  DEFAULT_LOCAL_MCP_PORT,
  LAN_MDNS_SERVICE_TYPE,
  StateDb,
  getChannelProfile,
  normalizeCliServerUrl,
  normalizeLanSettings,
  resolveChannel,
  resolveDataDir,
  resolveDefaultCloudServerUrl,
  resolveDefaultLanPort,
  resolveDefaultLocalMcpPort,
  resolveLanMdnsServiceType,
} from "../src/index.js";
import { runCli } from "../src/cli/cli-runner.js";
import { runOrchesCli } from "../src/cli/orches-cli.js";
import {
  getOrchesSetupStatus,
  installOrchesCli,
  isManagedOrchesShim,
  renderPosixOrchesShim,
  renderWindowsOrchesShim,
  resolveOrchesInstallBinDir,
  uninstallOrchesCli,
} from "../src/cli/orches-installer.js";
import { resolveInstallOrigin } from "../src/runtime/agents/agent-updater.js";
import {
  isManagedToolsPath,
  managedRuntimeBinCatalogFolder,
  managedToolsCatalogFolders,
  resolveManagedToolsRoot,
} from "../src/runtime/agents/managed-npm.js";

function captureStream(): { stream: Writable; text: () => string } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
      cb();
    },
  });
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

test("channel profiles define distinct release and alpha identities", () => {
  assert.ok(DEFAULT_APP_CHANNEL === "release" || DEFAULT_APP_CHANNEL === "alpha");

  const rel = getChannelProfile("release");
  const alpha = getChannelProfile("alpha");
  const current = getChannelProfile(DEFAULT_APP_CHANNEL);

  assert.equal(rel.dotDirName, ".agents-anywhere");
  assert.equal(rel.defaultLocalMcpPort, 18940);
  assert.equal(rel.defaultLanPort, 17420);
  assert.equal(rel.lanMdnsServiceType, "_agents-anywhere._tcp.local");
  assert.equal(rel.defaultCloudServerUrl, "https://v3.agents-anywhere.com/api/control");
  assert.deepEqual(rel.cliCommandNames, ["orches", "anywhere-cli"]);
  assert.equal(rel.cliWinBinDirName, "AgentsAnywhere");
  assert.equal(rel.cliManagedMarker, "Agents Anywhere");
  assert.equal(rel.cliPathMarker, "Agents Anywhere CLI");

  assert.equal(alpha.dotDirName, ".agents-anywhere-alpha");
  assert.equal(alpha.defaultLocalMcpPort, 18941);
  assert.equal(alpha.defaultLanPort, 17430);
  assert.equal(alpha.lanMdnsServiceType, "_agents-anywhere-alpha._tcp.local");
  assert.equal(alpha.defaultCloudServerUrl, "https://alpha.agents-anywhere.com/api/control");
  assert.deepEqual(alpha.cliCommandNames, ["orches-alpha", "anywhere-cli-alpha"]);
  assert.equal(alpha.cliWinBinDirName, "AgentsAnywhereAlpha");
  assert.equal(alpha.cliManagedMarker, "Agents Anywhere Alpha");
  assert.equal(alpha.cliPathMarker, "Agents Anywhere Alpha CLI");

  assert.equal(DEFAULT_LOCAL_MCP_PORT, current.defaultLocalMcpPort);
  assert.equal(DEFAULT_LAN_PORT, current.defaultLanPort);
  assert.equal(LAN_MDNS_SERVICE_TYPE, current.lanMdnsServiceType);
  assert.equal(DEFAULT_CLOUD_SERVER_URL, current.defaultCloudServerUrl);
});

test("resolveChannel precedence: alpha flag > explicit channel > AA_CHANNEL > default", () => {
  assert.equal(resolveChannel({ env: {} }), DEFAULT_APP_CHANNEL);
  assert.equal(resolveChannel({ env: { AA_CHANNEL: "release" } }), "release");
  assert.equal(resolveChannel({ env: { AA_CHANNEL: "alpha" } }), "alpha");
  assert.equal(resolveChannel({ alpha: false, env: { AA_CHANNEL: "alpha" } }), "alpha");
  assert.equal(resolveChannel({ channel: "release", env: { AA_CHANNEL: "alpha" } }), "release");
  assert.equal(resolveChannel({ alpha: true, channel: "release", env: { AA_CHANNEL: "release" } }), "alpha");
  assert.equal(resolveChannel({ channel: "ALPHA", env: {} }), "alpha");
  assert.equal(resolveChannel({ channel: "beta", env: { AA_CHANNEL: "alpha" } }), "release");

  assert.equal(resolveDefaultLocalMcpPort({ env: { AA_CHANNEL: "alpha" } }), 18941);
  assert.equal(resolveDefaultLanPort({ env: { AA_CHANNEL: "alpha" } }), 17430);
  assert.equal(resolveLanMdnsServiceType({ env: { AA_CHANNEL: "alpha" } }), "_agents-anywhere-alpha._tcp.local");
  assert.equal(
    resolveDefaultCloudServerUrl({ env: { AA_CHANNEL: "alpha" } }),
    "https://alpha.agents-anywhere.com/api/control",
  );
});

test("resolveDataDir and normalizeCliServerUrl isolate alpha from release", () => {
  const home = os.homedir();
  const defaultDotDir = getChannelProfile(DEFAULT_APP_CHANNEL).dotDirName;
  assert.equal(
    resolveDataDir(undefined, {}),
    path.join(home, defaultDotDir, "connector-v3"),
  );
  assert.equal(
    resolveDataDir(undefined, { AA_CHANNEL: "release" }),
    path.join(home, ".agents-anywhere", "connector-v3"),
  );
  assert.equal(
    resolveDataDir(undefined, { AA_CHANNEL: "alpha" }),
    path.join(home, ".agents-anywhere-alpha", "connector-v3"),
  );
  assert.equal(
    resolveDataDir(undefined, {}, { alpha: true }),
    path.join(home, ".agents-anywhere-alpha", "connector-v3"),
  );
  assert.equal(
    resolveDataDir(undefined, {}, { channel: "alpha" }),
    path.join(home, ".agents-anywhere-alpha", "connector-v3"),
  );
  assert.equal(
    resolveDataDir("/tmp/custom-aa-dir", { AA_CHANNEL: "alpha" }, { alpha: true }),
    path.resolve("/tmp/custom-aa-dir"),
  );
  // Inherited opposite-channel default AA_CONNECTOR_DATA_DIR must be ignored so Stable terminals never hijack Alpha.
  assert.equal(
    resolveDataDir(
      undefined,
      { AA_CONNECTOR_DATA_DIR: path.join(home, ".agents-anywhere", "connector-v3") },
      { alpha: true },
    ),
    path.join(home, ".agents-anywhere-alpha", "connector-v3"),
  );
  assert.equal(
    resolveDataDir(
      undefined,
      { AA_CONNECTOR_DATA_DIR: path.join(home, ".agents-anywhere-alpha", "connector-v3") },
      { channel: "release" },
    ),
    path.join(home, ".agents-anywhere", "connector-v3"),
  );

  assert.equal(
    normalizeCliServerUrl("alpha.agents-anywhere.com"),
    "https://alpha.agents-anywhere.com/api/control",
  );
  assert.equal(
    normalizeCliServerUrl("https://alpha.agents-anywhere.com/"),
    "https://alpha.agents-anywhere.com/api/control",
  );
  assert.equal(
    normalizeCliServerUrl("v3.agents-anywhere.com"),
    "https://v3.agents-anywhere.com/api/control",
  );
});

test("LAN settings default port respects channel override in normalizeLanSettings and StateDb", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-chan-lan-"));
  try {
    assert.equal(normalizeLanSettings(null, 17430).port, 17430);
    assert.equal(normalizeLanSettings({ enabled: true }, 17430).port, 17430);
    assert.equal(normalizeLanSettings({ enabled: true, port: 19000 }, 17430).port, 19000);

    const db = new StateDb(tmp);
    try {
      assert.equal(db.getLanSettings(17430).port, 17430);
      const updated = db.updateLanSettings({ enabled: true }, 17430);
      assert.equal(updated.port, 17430);
    } finally {
      db.close();
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("managed tools root, catalog folders, WorkBuddy scratchDirs, and isManagedToolsPath cover alpha", () => {
  const fakeHome = "/tmp/fake-home-aa";
  const defaultDotDir = getChannelProfile(DEFAULT_APP_CHANNEL).dotDirName;
  assert.equal(
    resolveManagedToolsRoot(fakeHome, {}),
    path.join(fakeHome, defaultDotDir, "tools"),
  );
  assert.equal(
    resolveManagedToolsRoot(fakeHome, { AA_CHANNEL: "release" }),
    path.join(fakeHome, ".agents-anywhere", "tools"),
  );
  assert.equal(
    resolveManagedToolsRoot(fakeHome, { AA_CHANNEL: "alpha" }),
    path.join(fakeHome, ".agents-anywhere-alpha", "tools"),
  );
  assert.deepEqual(managedToolsCatalogFolders({ AA_CHANNEL: "alpha" }), [
    "~/.agents-anywhere-alpha/tools/bin",
    "~/.agents-anywhere-alpha/tools/node_modules/.bin",
  ]);
  assert.equal(
    managedRuntimeBinCatalogFolder({ AA_CHANNEL: "alpha" }),
    "~/.agents-anywhere-alpha/tools/.runtime-bin",
  );

  assert.equal(isManagedToolsPath("/Users/alice/.agents-anywhere/tools/bin/codex"), true);
  assert.equal(isManagedToolsPath("/Users/alice/.agents-anywhere-alpha/tools/bin/codex"), true);
  assert.equal(isManagedToolsPath("C:\\Users\\alice\\.agents-anywhere-alpha\\tools\\node_modules\\.bin\\claude.cmd"), true);
  assert.equal(isManagedToolsPath("/opt/homebrew/bin/codex"), false);

  const origin = resolveInstallOrigin(
    "codex",
    "/Users/alice/.agents-anywhere-alpha/tools/bin/codex",
    "macos",
    (p) => p,
  );
  assert.equal(origin.origin, "managed_npm");

  const wb = AGENT_CATALOG.find((a) => a.id === "workbuddy");
  assert.ok(wb?.scratchDirs?.includes("~/.agents-anywhere/workbuddy-placeholder"));
  assert.ok(wb?.scratchDirs?.includes("~/.agents-anywhere-alpha/workbuddy-placeholder"));
});

test("--alpha flag routes CLI & Orches commands to alpha channel and forwards to login/logout", async () => {
  const out = captureStream();
  const err = captureStream();
  const code = await runCli(["--alpha", "--help"], {
    stdout: out.stream,
    stderr: err.stream,
    env: {},
    isTTY: false,
  });
  assert.equal(code, 0);
  assert.match(out.text(), /anywhere-cli-alpha/);
  assert.match(out.text(), /\.agents-anywhere-alpha\/connector-v3/);
  assert.match(out.text(), /--alpha/);

  const orchesOut = captureStream();
  const orchesErr = captureStream();
  const orchesCode = await runCli(["--alpha", "orches", "--help"], {
    stdout: orchesOut.stream,
    stderr: orchesErr.stream,
    env: {},
    isTTY: false,
  });
  assert.equal(orchesCode, 0);
  assert.match(orchesOut.text(), /orches-alpha/);
  assert.match(orchesOut.text(), /\.agents-anywhere-alpha\/connector-v3/);

  const delegated: string[][] = [];
  const loginOut = captureStream();
  const loginErr = captureStream();
  const loginCode = await runOrchesCli(["--alpha", "login", "--no-browser"], {
    stdout: loginOut.stream,
    stderr: loginErr.stream,
    env: {},
    isTTY: false,
    delegateConnectorCli: async (argv) => {
      delegated.push([...argv]);
      return 0;
    },
  });
  assert.equal(loginCode, 0);
  assert.equal(delegated.length, 1);
  assert.ok(delegated[0]?.includes("--alpha"));
  assert.ok(delegated[0]?.includes("login"));

  const logoutCode = await runOrchesCli(["--alpha", "logout"], {
    stdout: loginOut.stream,
    stderr: loginErr.stream,
    env: {},
    isTTY: false,
    delegateConnectorCli: async (argv) => {
      delegated.push([...argv]);
      return 0;
    },
  });
  assert.equal(logoutCode, 0);
  assert.equal(delegated.length, 2);
  assert.ok(delegated[1]?.includes("--alpha"));
  assert.ok(delegated[1]?.includes("logout"));
});

test("orches-installer isolates alpha shims (orches-alpha / anywhere-cli-alpha) from release shims", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-orches-chan-"));
  try {
    const binDir = path.join(tmp, "bin");
    const homeDir = path.join(tmp, "home");
    const fakeCli = path.join(tmp, "cli.js");
    const fakeOrches = path.join(tmp, "orches-bin");
    writeFileSync(fakeCli, "#!/usr/bin/env node\n", "utf8");
    writeFileSync(fakeOrches, "#!/bin/sh\necho ok\n", "utf8");
    chmodSync(fakeOrches, 0o755);

    // Windows bin dir isolation
    const winRelDir = resolveOrchesInstallBinDir({
      channel: "release",
      platform: "win32",
      homeDir,
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    const winAlphaDir = resolveOrchesInstallBinDir({
      channel: "alpha",
      platform: "win32",
      homeDir,
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    });
    assert.ok(winRelDir.endsWith(path.join("AgentsAnywhere", "bin")));
    assert.ok(winAlphaDir.endsWith(path.join("AgentsAnywhereAlpha", "bin")));

    // Marker isolation between channels
    const relShim = renderPosixOrchesShim("orches", {
      channel: "release",
      execPath: "/usr/bin/node",
      cliEntry: fakeCli,
      orchesBin: fakeOrches,
      useElectronNode: false,
    });
    const alphaShim = renderPosixOrchesShim("orches", {
      channel: "alpha",
      execPath: "/usr/bin/node",
      cliEntry: fakeCli,
      orchesBin: fakeOrches,
      useElectronNode: false,
    });
    assert.equal(isManagedOrchesShim(relShim, "darwin", "release"), true);
    assert.equal(isManagedOrchesShim(relShim, "darwin", "alpha"), false);
    assert.equal(isManagedOrchesShim(alphaShim, "darwin", "alpha"), true);
    assert.equal(isManagedOrchesShim(alphaShim, "darwin", "release"), false);
    assert.match(alphaShim, /export AA_CHANNEL=alpha/);
    assert.match(alphaShim, /--alpha "\$@"/);
    assert.doesNotMatch(relShim, /AA_CHANNEL/);
    assert.doesNotMatch(relShim, /--alpha/);

    const winAlphaShim = renderWindowsOrchesShim("anywhere-cli", {
      channel: "alpha",
      execPath: "C:\\Node\\node.exe",
      cliEntry: "C:\\App\\cli.js",
      orchesBin: null,
      useElectronNode: true,
    });
    assert.equal(isManagedOrchesShim(winAlphaShim, "win32", "alpha"), true);
    assert.equal(isManagedOrchesShim(winAlphaShim, "win32", "release"), false);
    assert.match(winAlphaShim, /REM Managed by Agents Anywhere Alpha Desktop/);
    assert.match(winAlphaShim, /set "AA_CHANNEL=alpha"/);
    assert.match(winAlphaShim, /--alpha %\*/);

    const commonOpts = {
      execPath: process.execPath,
      cliEntry: fakeCli,
      orchesBin: fakeOrches,
      useElectronNode: false,
      platform: "darwin" as const,
      homeDir,
      binDirOverride: binDir,
      env: { PATH: binDir, SHELL: "/bin/zsh" },
    };

    // Install release shims first
    const relInstall = await installOrchesCli({ ...commonOpts, channel: "release" });
    assert.equal(relInstall.ok, true, relInstall.error ?? undefined);
    assert.equal(existsSync(path.join(binDir, "orches")), true);
    assert.equal(existsSync(path.join(binDir, "anywhere-cli")), true);
    const relOrchesBefore = readFileSync(path.join(binDir, "orches"), "utf8");
    const relCliBefore = readFileSync(path.join(binDir, "anywhere-cli"), "utf8");

    // Install alpha shims into the SAME binDir
    const alphaInstall = await installOrchesCli({ ...commonOpts, channel: "alpha" });
    assert.equal(alphaInstall.ok, true, alphaInstall.error ?? undefined);
    assert.equal(existsSync(path.join(binDir, "orches-alpha")), true);
    assert.equal(existsSync(path.join(binDir, "anywhere-cli-alpha")), true);

    // Release shims MUST be completely untouched
    assert.equal(readFileSync(path.join(binDir, "orches"), "utf8"), relOrchesBefore);
    assert.equal(readFileSync(path.join(binDir, "anywhere-cli"), "utf8"), relCliBefore);

    // Alpha status reports paths ending with -alpha
    const alphaStatus = await getOrchesSetupStatus({ ...commonOpts, channel: "alpha" });
    assert.equal(alphaStatus.cli_installed, true);
    assert.equal(alphaStatus.cli_managed, true);
    assert.equal(path.basename(alphaStatus.orches_command.path), "orches-alpha");
    assert.equal(path.basename(alphaStatus.anywhere_cli_command.path), "anywhere-cli-alpha");

    // Uninstall alpha removes ONLY alpha shims and leaves release intact
    const alphaUninstall = await uninstallOrchesCli({ ...commonOpts, channel: "alpha" });
    assert.equal(alphaUninstall.ok, true, alphaUninstall.error ?? undefined);
    assert.equal(existsSync(path.join(binDir, "orches-alpha")), false);
    assert.equal(existsSync(path.join(binDir, "anywhere-cli-alpha")), false);
    assert.equal(existsSync(path.join(binDir, "orches")), true);
    assert.equal(existsSync(path.join(binDir, "anywhere-cli")), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("ConnectorHost in alpha channel uses port 17430 for LAN and passes --data-dir in MCP stdio config", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-host-alpha-"));
  const host = new ConnectorHost({
    dataDir: tmp,
    channel: "alpha",
    skipLock: true,
    port: 0,
    mcpPort: 0,
  });
  try {
    await host.start();
    const mcpCfg = await host.getLocalMcpConfig();
    const flagIdx = mcpCfg.stdio_args.indexOf("--data-dir");
    assert.ok(flagIdx >= 0, `expected --data-dir in stdio_args: ${JSON.stringify(mcpCfg.stdio_args)}`);
    assert.equal(mcpCfg.stdio_args[flagIdx + 1], path.resolve(tmp));
    assert.equal(host.getLanStatus().port, 17430);
  } finally {
    await host.stop();
    rmSync(tmp, { recursive: true, force: true });
  }
});
