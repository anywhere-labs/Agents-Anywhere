import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Context, type Component } from "cordis";
import { AgyAgentAdapter, type AgyAdapterOptions } from "@anywhere-labs/aap-adapter-agy";

import { createBuiltinAntigravityPlugin } from "../src/plugins/builtin/antigravity-plugin.js";
import { AgentPlatformService } from "../src/plugin-host/agent-platform-service.js";
import { ConfigUtilsPluginService } from "../src/plugins/support/config-utils-plugin.js";
import { HostRuntimePluginService } from "../src/plugins/support/host-runtime-plugin.js";
import { UpdateUtilsPluginService } from "../src/plugins/support/update-utils-plugin.js";
import { AGENT_CATALOG, resolveAgentLaunchSpec } from "../src/runtime/agents/agent-catalog.js";
import {
  resolveAgyDesktopIntegration,
  resolveAgyTransport,
} from "../src/runtime/agents/agent-process.js";
import { AgyDriverPlugin } from "../src/runtime/agents/drivers/native-drivers.js";
import { AgentDriverRegistryService } from "../src/runtime/agents/drivers/registry.js";
import {
  AGY_SIDECAR_EXPECTED_VERSION,
  installAgySidecarPlugin,
  isBundledStandardNodePath,
  isElectronExecutablePath,
  isSidecarVersionCurrent,
  probeAgyNativeStatus,
  resolveStandaloneNodeExecutable,
} from "../src/runtime/agents/agy-native-manager.js";
import {
  CODEX_BRIDGE_BACKUP_KV_KEY,
  CODEX_BRIDGE_EXPECTED_VERSION,
  CodexBridgeManager,
  createDetachedServiceDriver,
  isAaLoopbackBridgeUrl,
  patchCodexConfigForBridge,
  restoreCodexConfigFromBackup,
  type CodexBridgeConfigBackup,
} from "../src/runtime/agents/codex-bridge-manager.js";
import { StateDb } from "../src/storage/state-db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALPHA_CODEX_BRIDGE_DIR = path.resolve(__dirname, "..", "..", "..", "codex-bridge-alpha");

test("Codex config.toml patch & restore preserves existing comments, providers, and custom chatgpt_base_url", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-codex-toml-"));
  try {
    const cfgPath = path.join(tmp, "config.toml");
    const original = [
      "# User Codex config",
      'model = "gpt-5.4"',
      'model_provider = "openai"',
      "",
      "[model_providers.custom]",
      'name = "Custom"',
      'base_url = "https://example.invalid/v1"',
      "",
    ].join("\n");
    writeFileSync(cfgPath, original, "utf8");

    const bridgeUrl = "http://127.0.0.1:43210/abcdefghijklmnopqrstuvwxyz234567/backend-api/";
    assert.equal(isAaLoopbackBridgeUrl(bridgeUrl), true);
    assert.equal(isAaLoopbackBridgeUrl("https://chatgpt.com/backend-api/"), false);

    const backup = patchCodexConfigForBridge(cfgPath, bridgeUrl, null);
    assert.equal(backup.hadFile, true);
    assert.equal(backup.hadKey, false);
    assert.equal(backup.originalLine, null);
    assert.equal(backup.activeBridgeUrl, bridgeUrl);

    const patched = readFileSync(cfgPath, "utf8");
    assert.match(patched, /chatgpt_base_url = "http:\/\/127\.0\.0\.1:43210\/abcdefghijklmnopqrstuvwxyz234567\/backend-api\/"/);
    assert.match(patched, /# User Codex config/);
    assert.match(patched, /\[model_providers\.custom\]/);

    const res = restoreCodexConfigFromBackup(backup);
    assert.equal(res.restored, true);
    assert.equal(res.reason, "restored");
    const restored = readFileSync(cfgPath, "utf8");
    assert.doesNotMatch(restored, /chatgpt_base_url/);
    assert.match(restored, /model = "gpt-5\.4"/);
    assert.match(restored, /\[model_providers\.custom\]/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex config.toml preserves pre-existing chatgpt_base_url and never clobbers manual user edits", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-codex-custom-url-"));
  try {
    const cfgPath = path.join(tmp, "config.toml");
    writeFileSync(cfgPath, 'chatgpt_base_url = "https://corp.example/backend-api/"\nmodel = "gpt-5"\n', "utf8");

    const bridgeUrl = "http://127.0.0.1:51234/234567abcdefghijklmnopqrstuvwxyz/backend-api/";
    const backup = patchCodexConfigForBridge(cfgPath, bridgeUrl, null);
    assert.equal(backup.hadKey, true);
    assert.equal(backup.originalLine, 'chatgpt_base_url = "https://corp.example/backend-api/"');

    // Re-patching while already patched preserves original user backup instead of recording the first bridge URL.
    const bridgeUrl2 = "http://127.0.0.1:51235/zyxwvutsrqponmlkjihgfedcba765432/backend-api/";
    const backup2 = patchCodexConfigForBridge(cfgPath, bridgeUrl2, backup);
    assert.equal(backup2.originalLine, 'chatgpt_base_url = "https://corp.example/backend-api/"');

    // Normal restore brings back the user's original custom URL.
    const restored = restoreCodexConfigFromBackup(backup2);
    assert.equal(restored.restored, true);
    assert.match(readFileSync(cfgPath, "utf8"), /https:\/\/corp\.example\/backend-api\//);

    // If the user manually changes chatgpt_base_url to another non-AA URL, restore refuses to clobber it.
    const backup3 = patchCodexConfigForBridge(cfgPath, bridgeUrl, null);
    writeFileSync(cfgPath, 'chatgpt_base_url = "https://manual-override.example/backend-api/"\n', "utf8");
    const manualRes = restoreCodexConfigFromBackup(backup3);
    assert.equal(manualRes.restored, false);
    assert.equal(manualRes.reason, "user_modified");
    assert.match(readFileSync(cfgPath, "utf8"), /manual-override\.example/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Codex config.toml created solely for bridge is removed on restore, and stale crash backups auto-recover", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-codex-crash-"));
  const dbDir = path.join(tmp, "state");
  const codexHome = path.join(tmp, "codex-home");
  const cfgPath = path.join(codexHome, "config.toml");
  const db = new StateDb(dbDir);
  try {
    const staleUrl = "http://127.0.0.1:49999/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/backend-api/";
    const backup = patchCodexConfigForBridge(cfgPath, staleUrl, null, 999_999_999);
    assert.equal(backup.hadFile, false);
    assert.equal(existsSync(cfgPath), true);
    db.setKv(CODEX_BRIDGE_BACKUP_KV_KEY, backup);

    const mgr = new CodexBridgeManager({
      stateDb: db,
      resolveBinary: () => null,
      serviceDriver: createDetachedServiceDriver(),
    });
    const recovered = mgr.recoverStaleBackup({
      env: { ...process.env, AA_CODEX_BRIDGE_SERVICE_DIR: path.join(tmp, "svc") },
    });
    assert.equal(recovered, true);
    assert.equal(existsSync(cfgPath), false);
    assert.equal(db.getKv<CodexBridgeConfigBackup>(CODEX_BRIDGE_BACKUP_KV_KEY), null);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CodexBridgeManager installs, preserves identity across restart, exposes live endpoint, and uninstalls cleanly", async () => {
  if (!existsSync(path.join(ALPHA_CODEX_BRIDGE_DIR, "go.mod"))) return;
  const goVer = spawnSync("go", ["version"], { encoding: "utf8" });
  if (goVer.status !== 0) return;

  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-codex-live-bridge-"));
  const binPath = path.join(tmp, process.platform === "win32" ? "codex-bridge.exe" : "codex-bridge");
  const build = spawnSync("go", ["build", "-o", binPath, "."], {
    cwd: ALPHA_CODEX_BRIDGE_DIR,
    encoding: "utf8",
  });
  assert.equal(build.status, 0, build.stderr);

  const db = new StateDb(path.join(tmp, "state"));
  const codexHome = path.join(tmp, "codex-home");
  const serviceDir = path.join(tmp, "service-dir");
  mkdirSync(codexHome, { recursive: true });
  const cfgPath = path.join(codexHome, "config.toml");
  writeFileSync(cfgPath, 'model = "gpt-5.4"\n', "utf8");
  const testEnv = {
    ...process.env,
    CODEX_HOME: codexHome,
    AA_CODEX_BRIDGE_SERVICE_DIR: serviceDir,
  };

  const mgr = new CodexBridgeManager({
    stateDb: db,
    resolveBinary: () => binPath,
    serviceDriver: createDetachedServiceDriver(),
  });
  try {
    // Before install: not installed, pure readLiveEndpoint returns undefined without side effects.
    const before = await mgr.getStatus({ enabled: false, env: testEnv });
    assert.equal(before.service_state, "not_installed");
    assert.equal(before.bridge_running, false);
    assert.equal(mgr.readLiveEndpoint({ env: testEnv }), undefined);

    // Install persistent background service.
    const installed = await mgr.installService({ enabled: true, env: testEnv });
    assert.equal(installed.outcome, "installed");
    assert.equal(installed.status.service_state, "installed");
    assert.equal(installed.status.service_version, CODEX_BRIDGE_EXPECTED_VERSION);
    assert.equal(installed.status.bridge_running, true);
    assert.equal(installed.status.config_patched, true);
    assert.equal(installed.status.has_backup, true);
    assert.equal(installed.status.host_connected, false);

    const ep1 = mgr.readLiveEndpoint({ env: testEnv });
    assert.ok(ep1 && ep1.port > 0 && ep1.key.length >= 32, "expected live loopback endpoint");
    const patchedToml1 = readFileSync(cfgPath, "utf8");
    assert.match(patchedToml1, new RegExp(`chatgpt_base_url = "http://127\\.0\\.0\\.1:${ep1.port}/`));

    // Verify /aa/app-server and /aa/health on the live daemon.
    const probeRes = await fetch(`http://127.0.0.1:${ep1.port}/aa/app-server`);
    assert.equal(probeRes.status, 503);
    const healthRes = await fetch(`http://127.0.0.1:${ep1.port}/aa/health`, {
      headers: { Authorization: `Bearer ${ep1.key}` },
    });
    assert.equal(healthRes.status, 200);
    const healthPayload = (await healthRes.json()) as {
      ok: boolean;
      version: string;
      host_connected: boolean;
      adapter_attached: boolean;
      adapter_count?: number;
    };
    assert.equal(healthPayload.ok, true);
    assert.equal(healthPayload.version, CODEX_BRIDGE_EXPECTED_VERSION);
    assert.equal(healthPayload.adapter_count, 0);

    // Second install is idempotent (`outcome: "current"`) and preserves the exact same port & URL.
    const again = await mgr.installService({ enabled: true, env: testEnv });
    assert.equal(again.outcome, "current");
    const ep2 = mgr.readLiveEndpoint({ env: testEnv });
    assert.deepEqual(ep2, ep1);

    // Uninstall restores config.toml FIRST, stops daemon, and cleans service files.
    const uninstalled = await mgr.uninstallService({ enabled: false, env: testEnv });
    assert.equal(uninstalled.uninstalled, true);
    assert.equal(uninstalled.config_restored, true);
    assert.equal(uninstalled.status.service_state, "not_installed");
    assert.equal(uninstalled.status.bridge_running, false);
    assert.equal(uninstalled.status.config_patched, false);
    assert.equal(mgr.readLiveEndpoint({ env: testEnv }), undefined);
    assert.doesNotMatch(readFileSync(cfgPath, "utf8"), /chatgpt_base_url/);
    assert.match(readFileSync(cfgPath, "utf8"), /model = "gpt-5\.4"/);
  } finally {
    await mgr.uninstallService({ enabled: false, env: testEnv }).catch(() => undefined);
    try {
      db.close();
    } catch {
      // ignore
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("StateDb, resolveAgyTransport, and resolveAgentLaunchSpec persist and fingerprint desktop integration toggles", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-agent-toggles-"));
  const db = new StateDb(tmp);
  try {
    // Defaults stay strictly off / ACP for backward compatibility.
    assert.equal(resolveAgyTransport({}), "acp");
    assert.equal(resolveAgyTransport({ AA_AGY_TRANSPORT: "native" }), "native");
    assert.equal(resolveAgyTransport({ AA_AGY_TRANSPORT: "native" }, "acp"), "acp");
    assert.equal(resolveAgyTransport({}, "native"), "native");

    assert.equal(resolveAgyDesktopIntegration({}), false);
    assert.equal(resolveAgyDesktopIntegration({ AA_AGY_DESKTOP_INTEGRATION: "1" }), true);
    assert.equal(resolveAgyDesktopIntegration({ AA_AGY_DESKTOP_INTEGRATION: "true" }), true);
    assert.equal(resolveAgyDesktopIntegration({ AA_AGY_DESKTOP_INTEGRATION: "true" }, false), false);
    assert.equal(resolveAgyDesktopIntegration({ AA_AGY_DESKTOP_INTEGRATION: "false" }, true), true);
    assert.equal(resolveAgyDesktopIntegration({ AA_AGY_DESKTOP_INTEGRATION: "0" }), false);

    const agyAcp = resolveAgentLaunchSpec({
      agentId: "antigravity",
      catalog: AGENT_CATALOG,
      config: db.getAgentConfig("antigravity"),
      custom: null,
      installed: true,
      program: "/usr/local/bin/agy",
    });
    assert.equal(agyAcp.ok, true);

    db.upsertAgentConfig("antigravity", { agyTransport: "native" });
    assert.equal(db.getAgentConfig("antigravity")?.agyTransport, "native");

    const agyNative = resolveAgentLaunchSpec({
      agentId: "antigravity",
      catalog: AGENT_CATALOG,
      config: db.getAgentConfig("antigravity"),
      custom: null,
      installed: true,
      program: "/usr/local/bin/agy",
    });
    assert.equal(agyNative.ok, true);
    if (agyAcp.ok && agyNative.ok) {
      assert.equal(agyNative.spec.agyTransport, "native");
      assert.notEqual(agyAcp.spec.fingerprint, agyNative.spec.fingerprint);
    }

    const codexOff = resolveAgentLaunchSpec({
      agentId: "codex",
      catalog: AGENT_CATALOG,
      config: db.getAgentConfig("codex"),
      custom: null,
      installed: true,
      program: "/usr/local/bin/codex",
    });
    db.upsertAgentConfig("codex", { codexDesktopBridge: true });
    assert.equal(db.getAgentConfig("codex")?.codexDesktopBridge, true);
    const codexOn = resolveAgentLaunchSpec({
      agentId: "codex",
      catalog: AGENT_CATALOG,
      config: db.getAgentConfig("codex"),
      custom: null,
      installed: true,
      program: "/usr/local/bin/codex",
    });
    assert.equal(codexOff.ok && codexOn.ok, true);
    if (codexOff.ok && codexOn.ok) {
      assert.equal(codexOn.spec.codexDesktopBridge, true);
      assert.notEqual(codexOff.spec.fingerprint, codexOn.spec.fingerprint);
    }

    // Standalone Node resolver must reject Electron paths, and expected Sidecar version tracks 0.1.8.
    assert.equal(AGY_SIDECAR_EXPECTED_VERSION, "0.1.8");
    const nodePath = resolveStandaloneNodeExecutable({
      AA_NODE_BIN: "/Applications/Agents Anywhere Alpha.app/Contents/MacOS/Agents Anywhere Alpha",
      PATH: "",
    });
    assert.ok(nodePath === null || !nodePath.includes("Agents Anywhere"));
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("agy-native-manager accepts Desktop bundled standard Node inside .app/resources while rejecting Electron executables", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-agy-bundled-node-"));
  try {
    // Path classification matrix
    const allowedBundledPaths = [
      "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/bin/node-darwin-arm64",
      "/Applications/Agents Anywhere.app/Contents/Resources/connector/bin/node-darwin-x64",
      "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/bin/node",
      "C:\\Users\\dev\\AppData\\Local\\Programs\\Agents Anywhere Alpha\\resources\\connector\\bin\\node-win32-x64.exe",
      "C:\\Program Files\\Agents Anywhere\\resources\\connector\\bin\\node.exe",
      "/opt/Agents Anywhere Alpha/resources/connector/bin/node-linux-x64",
    ];
    for (const candidate of allowedBundledPaths) {
      assert.equal(isBundledStandardNodePath(candidate), true, `expected bundled node: ${candidate}`);
      assert.equal(isElectronExecutablePath(candidate), false, `must not reject bundled node: ${candidate}`);
    }

    const rejectedElectronPaths = [
      "/Applications/Agents Anywhere Alpha.app/Contents/MacOS/Agents Anywhere Alpha",
      "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
      "/Applications/Agents Anywhere Alpha.app/Contents/Frameworks/Agents Anywhere Alpha Helper.app/Contents/MacOS/Agents Anywhere Alpha Helper",
      "/Applications/Electron.app/Contents/MacOS/Electron",
      "C:\\Program Files\\Agents Anywhere Alpha\\Agents Anywhere Alpha.exe",
      "C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe",
      "/opt/electron/electron",
      "C:\\electron\\electron.exe",
    ];
    for (const candidate of rejectedElectronPaths) {
      assert.equal(isBundledStandardNodePath(candidate), false, `must not match bundled node: ${candidate}`);
      assert.equal(isElectronExecutablePath(candidate), true, `must reject Electron executable: ${candidate}`);
    }

    // End-to-end resolution on disk with empty PATH (user has no system Node installed)
    const macBundledNode = path.join(
      tmp,
      "Agents Anywhere Alpha.app",
      "Contents",
      "Resources",
      "connector",
      "bin",
      "node-darwin-arm64",
    );
    const macElectronApp = path.join(
      tmp,
      "Agents Anywhere Alpha.app",
      "Contents",
      "MacOS",
      "Agents Anywhere Alpha",
    );
    const winBundledNode = path.join(
      tmp,
      "Agents Anywhere Alpha",
      "resources",
      "connector",
      "bin",
      "node-win32-x64.exe",
    );
    mkdirSync(path.dirname(macBundledNode), { recursive: true });
    mkdirSync(path.dirname(macElectronApp), { recursive: true });
    mkdirSync(path.dirname(winBundledNode), { recursive: true });
    writeFileSync(macBundledNode, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(macElectronApp, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(winBundledNode, "MZ", { mode: 0o755 });

    const isolatedEnv = { PATH: "", AA_DATA_DIR: path.join(tmp, "empty-data") };

    // 1. Running managed Connector on Desktop bundled standard Node (`!isElectron`, `execPath = macBundledNode`)
    assert.equal(
      resolveStandaloneNodeExecutable(isolatedEnv, "darwin", {
        execPath: macBundledNode,
        isElectron: false,
      }),
      macBundledNode,
    );

    // 2. AA_BUNDLED_NODE_BIN resolves even when running under Electron (`isElectron: true`)
    assert.equal(
      resolveStandaloneNodeExecutable(
        { ...isolatedEnv, AA_BUNDLED_NODE_BIN: macBundledNode },
        "darwin",
        { execPath: macElectronApp, isElectron: true },
      ),
      path.resolve(macBundledNode),
    );

    // 3. Windows bundled node path via AA_NODE_BIN
    assert.equal(
      resolveStandaloneNodeExecutable(
        { ...isolatedEnv, AA_NODE_BIN: winBundledNode },
        "win32",
        { execPath: macElectronApp, isElectron: true },
      ),
      path.resolve(winBundledNode),
    );

    // 4. Actual Electron app binary is still rejected via both AA_NODE_BIN and execPath
    assert.equal(
      resolveStandaloneNodeExecutable(
        { ...isolatedEnv, AA_NODE_BIN: macElectronApp, AA_BUNDLED_NODE_BIN: macElectronApp },
        "darwin",
        { execPath: macElectronApp, isElectron: false },
      ),
      null,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("installAgySidecarPlugin writes Sidecar 0.1.8 manifest from vendored @anywhere-labs/aap-adapter-agy", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-agy-sidecar-018-"));
  const installedDir = path.join(tmp, "installed-plugin");
  const fakeAgyScript = path.join(tmp, process.platform === "win32" ? "fake-agy.cmd" : "fake-agy");
  const fakeAgyJs = path.join(tmp, "fake-agy.mjs");
  try {
    writeFileSync(
      fakeAgyJs,
      `
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const installedDir = ${JSON.stringify(installedDir)};

if (args[0] === "plugin" && args[1] === "list") {
  const manifestPath = path.join(installedDir, "plugin.json");
  if (!existsSync(manifestPath)) {
    process.stdout.write("[]");
  } else {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    process.stdout.write(JSON.stringify([{
      name: manifest.name,
      version: manifest.version,
      enabled: true,
      path: installedDir,
    }]));
  }
  process.exit(0);
}
if (args[0] === "plugin" && args[1] === "install" && args[2]) {
  rmSync(installedDir, { recursive: true, force: true });
  cpSync(args[2], installedDir, { recursive: true });
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );
    if (process.platform === "win32") {
      writeFileSync(fakeAgyScript, `@echo off\r\n"${process.execPath}" "${fakeAgyJs}" %*\r\n`, "utf8");
    } else {
      writeFileSync(fakeAgyScript, `#!/bin/sh\nexec "${process.execPath}" "${fakeAgyJs}" "$@"\n`, { mode: 0o755 });
    }

    const res = await installAgySidecarPlugin({
      transport: "native",
      desktopIntegrationEnabled: true,
      agyCommand: fakeAgyScript,
      env: { ...process.env, AGY_GEMINI_DIR: path.join(tmp, ".gemini"), AA_NODE_BIN: process.execPath },
      homeDir: tmp,
    });
    assert.equal(res.outcome, "installed");
    assert.equal(res.status.plugin_state, "installed");
    assert.equal(res.status.plugin_version, "0.1.8");
    assert.equal(res.status.expected_plugin_version, "0.1.8");
    assert.equal(res.status.desktop_integration_enabled, true);

    const writtenManifest = JSON.parse(readFileSync(path.join(installedDir, "plugin.json"), "utf8")) as {
      name: string;
      version: string;
    };
    assert.equal(writtenManifest.name, "agents-anywhere");
    assert.equal(writtenManifest.version, "0.1.8");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("isSidecarVersionCurrent and probeAgyNativeStatus treat semver >= expected as installed and < expected as outdated", async () => {
  assert.equal(isSidecarVersionCurrent("0.1.8", "0.1.8"), true);
  assert.equal(isSidecarVersionCurrent("0.1.9", "0.1.8"), true);
  assert.equal(isSidecarVersionCurrent("0.1.10", "0.1.8"), true);
  assert.equal(isSidecarVersionCurrent("0.2.0", "0.1.8"), true);
  assert.equal(isSidecarVersionCurrent("1.0.0", "0.1.8"), true);
  assert.equal(isSidecarVersionCurrent("0.1.7", "0.1.8"), false);
  assert.equal(isSidecarVersionCurrent("0.1.8-beta.1", "0.1.8"), false);
  assert.equal(isSidecarVersionCurrent(null, "0.1.8"), false);
  assert.equal(isSidecarVersionCurrent("not-a-version", "0.1.8"), false);

  const tmp = mkdtempSync(path.join(os.tmpdir(), "aa-agy-semver-probe-"));
  const fakeAgyScript = path.join(tmp, process.platform === "win32" ? "fake-agy.cmd" : "fake-agy");
  const fakeAgyJs = path.join(tmp, "fake-agy.mjs");
  try {
    writeFileSync(
      fakeAgyJs,
      `
const ver = process.env.FAKE_SIDECAR_VERSION;
process.stdout.write(JSON.stringify([{ name: "agents-anywhere", enabled: true, version: ver }]));
`,
      "utf8",
    );
    if (process.platform === "win32") {
      writeFileSync(fakeAgyScript, `@echo off\r\n"${process.execPath}" "${fakeAgyJs}" %*\r\n`, "utf8");
    } else {
      writeFileSync(fakeAgyScript, `#!/bin/sh\nexec "${process.execPath}" "${fakeAgyJs}" "$@"\n`, { mode: 0o755 });
    }

    const baseEnv = { ...process.env, AGY_GEMINI_DIR: path.join(tmp, ".gemini"), AA_NODE_BIN: process.execPath };
    for (const higher of ["0.1.9", "0.2.0"]) {
      const status = await probeAgyNativeStatus({
        transport: "native",
        desktopIntegrationEnabled: false,
        agyCommand: fakeAgyScript,
        env: { ...baseEnv, FAKE_SIDECAR_VERSION: higher },
        homeDir: tmp,
      });
      assert.equal(status.plugin_state, "installed", `expected ${higher} >= ${AGY_SIDECAR_EXPECTED_VERSION} to be installed`);
      assert.equal(status.plugin_version, higher);
    }

    for (const badOrOld of ["0.1.7", "invalid"]) {
      const status = await probeAgyNativeStatus({
        transport: "native",
        desktopIntegrationEnabled: false,
        agyCommand: fakeAgyScript,
        env: { ...baseEnv, FAKE_SIDECAR_VERSION: badOrOld },
        homeDir: tmp,
      });
      assert.equal(status.plugin_state, "outdated", `expected ${badOrOld} to be outdated`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgyDriverPlugin and builtin-antigravity forward NativeOptions.desktopIntegration directly instead of overriding desktop", async (t) => {
  const captured: AgyAdapterOptions[] = [];
  const fakeAdapter = {
    setCreateAppDataDir() {},
    async authenticate() {
      return { authenticated: false };
    },
    async close() {},
  } as unknown as AgyAgentAdapter;

  t.mock.method(AgyAgentAdapter, "connect", async (opts: AgyAdapterOptions) => {
    captured.push(opts);
    return fakeAdapter;
  });

  // 1. AgyDriverPlugin (native-drivers.ts): default off -> desktopIntegration: false, explicit on -> true
  const driverCtx = new Context();
  const driverRegistry = await driverCtx.use(AgentDriverRegistryService);
  await driverCtx.use(AgyDriverPlugin);
  t.after(() => driverCtx.fiber.dispose());

  const agyDriver = driverRegistry.list().find((d) => d.id === "agy");
  assert.ok(agyDriver, "expected AgyDriverPlugin to register agy driver");

  const baseSpec = {
    agentId: "antigravity",
    name: "Antigravity",
    protocol: "acp" as const,
    native: "agy" as const,
    command: "agy",
    args: ["acp"],
    env: {},
    fingerprint: "test-agy-native",
    agyTransport: "native" as const,
  };

  await agyDriver.launch({
    spec: baseSpec,
    title: "Antigravity",
    defaultCwd: process.cwd(),
    env: { AGY_GEMINI_DIR: "/tmp/aa-test-gemini" },
    onStderr: () => undefined,
  });
  await agyDriver.launch({
    spec: baseSpec,
    title: "Antigravity",
    defaultCwd: process.cwd(),
    env: { AGY_GEMINI_DIR: "/tmp/aa-test-gemini", AA_AGY_DESKTOP_INTEGRATION: "1" },
    onStderr: () => undefined,
  });

  assert.equal(captured.length, 2);
  assert.equal(captured[0]?.transport, "native");
  assert.equal(captured[0]?.native?.desktopIntegration, false);
  assert.equal("desktop" in (captured[0]?.native ?? {}), false);
  assert.equal(captured[1]?.transport, "native");
  assert.equal(captured[1]?.native?.desktopIntegration, true);
  assert.equal("desktop" in (captured[1]?.native ?? {}), false);

  // 2. builtin-antigravity plugin (createRuntime + cold signOut)
  captured.length = 0;
  const pluginDataDir = mkdtempSync(path.join(os.tmpdir(), "aa-agy-plugin-test-"));
  t.after(() => rmSync(pluginDataDir, { recursive: true, force: true }));

  const pluginCtx = new Context();
  const agentPlatform = await pluginCtx.use(AgentPlatformService);
  await pluginCtx.use(HostRuntimePluginService, { bundledNodeBin: null });
  await pluginCtx.use(ConfigUtilsPluginService, { dataDir: pluginDataDir });
  await pluginCtx.use(UpdateUtilsPluginService);
  const builtinAgy = createBuiltinAntigravityPlugin();
  await pluginCtx.use(builtinAgy.plugin as Component<void>);
  t.after(() => pluginCtx.fiber.dispose());

  await agentPlatform.startAgent("antigravity", {
    title: "Antigravity",
    defaultCwd: process.cwd(),
    args: [],
    env: { AGY_GEMINI_DIR: "/tmp/aa-test-gemini" },
    settings: { agy_transport: "native", agy_desktop_integration: false },
  });
  await agentPlatform.stopAgent("antigravity");

  await agentPlatform.startAgent("antigravity", {
    title: "Antigravity",
    defaultCwd: process.cwd(),
    args: [],
    env: { AGY_GEMINI_DIR: "/tmp/aa-test-gemini" },
    settings: { agy_transport: "native", agy_desktop_integration: true },
  });
  await agentPlatform.stopAgent("antigravity");

  await agentPlatform.signOutAgent("antigravity", {
    program: "agy",
    env: { AGY_GEMINI_DIR: "/tmp/aa-test-gemini" },
    settings: { agy_transport: "native", agy_desktop_integration: false },
  });

  assert.equal(captured.length, 3);
  assert.equal(captured[0]?.native?.desktopIntegration, false);
  assert.equal("desktop" in (captured[0]?.native ?? {}), false);
  assert.equal(captured[1]?.native?.desktopIntegration, true);
  assert.equal("desktop" in (captured[1]?.native ?? {}), false);
  assert.equal(captured[2]?.native?.desktopIntegration, false);
  assert.equal("desktop" in (captured[2]?.native ?? {}), false);
});
