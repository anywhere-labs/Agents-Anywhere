import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AGENT_CATALOG, resolveAgentLaunchSpec } from "../src/runtime/agents/agent-catalog.js";
import { resolveAgyDesktopIntegration, resolveAgyTransport } from "../src/runtime/agents/agent-process.js";
import {
  AGY_SIDECAR_EXPECTED_VERSION,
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
    assert.equal(resolveAgyDesktopIntegration({ AA_AGY_DESKTOP_INTEGRATION: "true" }, false), false);
    assert.equal(resolveAgyDesktopIntegration({ AA_AGY_DESKTOP_INTEGRATION: "0" }, true), true);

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
    assert.equal(db.getAgentConfig("antigravity")?.agyDesktopIntegration, null);

    const agyNativeOnly = resolveAgentLaunchSpec({
      agentId: "antigravity",
      catalog: AGENT_CATALOG,
      config: db.getAgentConfig("antigravity"),
      custom: null,
      installed: true,
      program: "/usr/local/bin/agy",
    });
    assert.equal(agyNativeOnly.ok, true);

    db.upsertAgentConfig("antigravity", { agyDesktopIntegration: true });
    assert.equal(db.getAgentConfig("antigravity")?.agyDesktopIntegration, true);

    const agyNativeDesktop = resolveAgentLaunchSpec({
      agentId: "antigravity",
      catalog: AGENT_CATALOG,
      config: db.getAgentConfig("antigravity"),
      custom: null,
      installed: true,
      program: "/usr/local/bin/agy",
    });
    assert.equal(agyNativeDesktop.ok, true);
    if (agyAcp.ok && agyNativeOnly.ok && agyNativeDesktop.ok) {
      assert.equal(agyNativeOnly.spec.agyTransport, "native");
      assert.equal(agyNativeOnly.spec.agyDesktopIntegration, undefined);
      assert.equal(agyNativeDesktop.spec.agyTransport, "native");
      assert.equal(agyNativeDesktop.spec.agyDesktopIntegration, true);
      assert.notEqual(agyAcp.spec.fingerprint, agyNativeOnly.spec.fingerprint);
      assert.notEqual(agyNativeOnly.spec.fingerprint, agyNativeDesktop.spec.fingerprint);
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
