import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Mesh, Router } from "meshcall";

import {
  AGENT_CATALOG,
  ConnectorHost,
  LocalRouterHost,
  PLUGIN_HOST_SERVICE,
  PluginHostSupervisor,
  StateDb,
} from "../src/index.js";
import { formatAgyAddonStatus } from "../src/plugins/builtin/antigravity-plugin.js";
import { supportsAgentUpdateCheck } from "../src/runtime/agents/agent-updater.js";
import { CODEX_BRIDGE_BACKUP_KV_KEY } from "../src/runtime/agents/codex-bridge-manager.js";
import { DSH_RECONNECT_BACKOFF_MS } from "../src/runtime/agents/dsh-bridge.js";
import { ccSwitchAppOf } from "../src/runtime/agents/provider-formats.js";
import { makeTempDir, waitFor } from "./_helpers/test-helpers.js";

const CURRENT_PLATFORM: "macos" | "linux" | "windows" =
  process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";

function writeExecutableScript(dir: string, baseName: string, nodeBody: string): string {
  mkdirSync(dir, { recursive: true });
  const jsPath = path.join(dir, `${baseName}.mjs`);
  writeFileSync(jsPath, nodeBody, "utf8");
  if (process.platform === "win32") {
    const cmdPath = path.join(dir, `${baseName}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(dir, baseName);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

test(
  "Wave P3-A Parity: all 19/19 built-in Agent plugins load in isolated Plugin Host with 100% AGENT_CATALOG ID match, monochrome AgentMark icons, skillDirs, settingsSchema, actions, and config metadata",
  { timeout: 45_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p3a-all19-");
    const host = new ConnectorHost({
      dataDir,
      skipLock: true,
      port: 0,
      mcpPort: 0,
      enablePresence: false,
      lanOptions: { disableMdns: true, allowPortFallback: true },
    });
    t.after(() => host.stop());

    await host.start();
    const client = host.pluginHost!.client;

    const health = await client.health();
    assert.equal(health.ok, true);
    assert.equal(health.plugins_loaded, AGENT_CATALOG.length);

    const plugins = await client.listPlugins();
    const catalog = await client.listCatalog();

    const expectedIds = AGENT_CATALOG.map((a) => a.id).sort();
    const actualIds = catalog.map((m) => m.id).sort();
    assert.deepEqual(
      actualIds,
      expectedIds,
      "Plugin Host catalog IDs must match all 19 AGENT_CATALOG IDs with 0 missing and 0 extra",
    );
    assert.equal(actualIds.length, 19);

    for (const entry of AGENT_CATALOG) {
      const pluginRec = plugins.find((p) => p.id === `builtin-${entry.id}`);
      assert.ok(pluginRec, `expected pre-installed plugin builtin-${entry.id}`);
      assert.equal(pluginRec.source, "builtin");
      assert.equal(pluginRec.status, "loaded", `builtin-${entry.id} error: ${pluginRec.error}`);

      const manifest = catalog.find((m) => m.id === entry.id)!;
      assert.ok(manifest.icon && manifest.icon.shapes.length > 0, `${entry.id} must expose monochrome AgentMark`);
      assert.match(manifest.iconHash ?? "", /^[0-9a-f]{12}$/, `${entry.id} must have 12-hex iconHash`);
      assert.equal(
        manifest.capabilities?.supportsUpdate ?? false,
        supportsAgentUpdateCheck(entry.id),
        `${entry.id} supportsUpdate capability mismatch`,
      );

      const expectedCcApp = ccSwitchAppOf(entry.id);
      if (expectedCcApp) {
        assert.equal(
          manifest.capabilities?.ccSwitchAppType,
          expectedCcApp,
          `${entry.id} must expose ccSwitchAppType=${expectedCcApp}`,
        );
      }
    }

    // Verify rich declarative schemas & skillDirs on the 4 new heavy plugins
    const byId = new Map(catalog.map((m) => [m.id, m]));

    const codex = byId.get("codex")!;
    assert.deepEqual(codex.skillDirs, ["~/.codex/skills"]);
    assert.deepEqual(
      codex.settingsSchema?.map((f) => f.key),
      ["codex_desktop_bridge", "auto_title"],
    );
    assert.deepEqual(
      codex.actions?.map((a) => a.id),
      ["install_codex_bridge", "uninstall_codex_bridge", "restore_codex_desktop_config"],
    );
    assert.equal(codex.capabilities?.supportsUsage, true);

    const agy = byId.get("antigravity")!;
    assert.deepEqual(agy.skillDirs, ["~/.gemini/skills"]);
    assert.deepEqual(
      agy.settingsSchema?.map((f) => f.key),
      ["agy_transport", "agy_desktop_integration", "agy_app_data_dir"],
    );
    assert.deepEqual(
      agy.actions?.map((a) => a.id),
      ["install_agy_sidecar"],
    );
    assert.equal(agy.capabilities?.supportsLogout, true);
    assert.equal(agy.capabilities?.supportsUsage, true);

    const dsh = byId.get("dsh")!;
    assert.deepEqual(dsh.skillDirs, ["~/.dsh/skills"]);
    assert.deepEqual(dsh.lifecycleHints, {
      probeDependsOn: ["args", "env"],
      reprobeOnLaunchMiss: true,
      autoReconnect: { backoffMs: [...DSH_RECONNECT_BACKOFF_MS] },
    });

    const workbuddy = byId.get("workbuddy")!;
    assert.deepEqual(workbuddy.skillDirs, ["~/.workbuddy/skills"]);
    assert.equal(workbuddy.capabilities?.supportsArgs, false);
  },
);

test(
  "Wave P3-A builtin-antigravity: hot-updates agy_app_data_dir (restart_required: false), flags agy_transport change (restart_required: true), runs AAP logout via signOutAgent, inspects Sidecar status, and returns stagedBinary beforeUpdate",
  { timeout: 45_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p3a-agy-");
    const fakeBinDir = path.join(dataDir, "fake-bin");
    const fakeHome = path.join(dataDir, "fake-home");
    const logPath = path.join(dataDir, "agy-events.jsonl");
    mkdirSync(fakeHome, { recursive: true });

    // Minimal real ACP JSON-RPC responder simulating `agy acp` + `agy plugin list --json` + `--version`
    const fakeAgy = writeExecutableScript(
      fakeBinDir,
      "agy",
      `
      import { appendFileSync } from "node:fs";
      import readline from "node:readline";

      const args = process.argv.slice(2);
      const logFile = ${JSON.stringify(logPath)};
      const record = (entry) => appendFileSync(logFile, JSON.stringify(entry) + "\\n");

      if (args.includes("--version")) {
        process.stdout.write("antigravity 1.2.0\\n");
        process.exit(0);
      }
      if (args[0] === "plugin" && args[1] === "list") {
        process.stdout.write(JSON.stringify([{ name: "agents-anywhere", enabled: true, version: "0.1.8" }]));
        process.exit(0);
      }

      record({ event: "spawn", args });
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: "Fake Antigravity", version: "1.2.0" },
              agentCapabilities: {
                auth: { logout: {} },
                _meta: { antigravity: { tier: { name: "Antigravity Pro" } } },
              },
              authMethods: [],
            },
          }) + "\\n");
          return;
        }
        if (msg.method === "session/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } }) + "\\n");
          return;
        }
        if (msg.method === "auth/logout") {
          record({ event: "auth_logout" });
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
          return;
        }
        if (msg.id !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
        }
      });
      `,
    );

    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-p3a-agy",
      loadDefaultBuiltins: true,
    });
    await supervisor.start();
    t.after(async () => {
      await supervisor.stop();
      await routerHost.stop();
    });

    const client = supervisor.client;

    // 1. Probe via alias "agy"
    const probed = await client.probeAgent("agy", {
      platform: CURRENT_PLATFORM,
      customCommand: fakeAgy,
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    assert.equal(probed.installed, true);
    assert.equal(probed.version, "antigravity 1.2.0");

    // 2. Start Antigravity in ACP mode with agy_app_data_dir = "antigravity-cli"
    const started = await client.startAgent({
      agentId: "antigravity",
      title: "Antigravity",
      defaultCwd: dataDir,
      command: fakeAgy,
      env: {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        AGY_GEMINI_DIR: path.join(fakeHome, ".gemini"),
      },
      settings: {
        agy_transport: "acp",
        agy_app_data_dir: "antigravity-cli",
      },
    });
    assert.equal(started.agent_id, "antigravity");
    assert.equal(await client.canRestartAgent("antigravity", started.runtime_epoch), true);

    // 3. Hot-updating agy_app_data_dir MUST return restart_required: false and warm the new app_data_dir worker
    const hotUpdate = await client.updateAgentRuntime({
      agentId: "antigravity",
      settings: { agy_app_data_dir: "antigravity" },
    });
    assert.equal(hotUpdate.restart_required, false);

    await waitFor(() => {
      if (!existsSync(logPath)) return false;
      const lines = readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
      return lines.some((l) => {
        const parsed = JSON.parse(l) as { event?: string; args?: string[] };
        return parsed.event === "spawn" && parsed.args?.includes("antigravity");
      });
    }, 5_000);

    // 4. Changing agy_transport or agy_desktop_integration MUST return restart_required: true
    const transportChange = await client.updateAgentRuntime({
      agentId: "antigravity",
      settings: { agy_transport: "native" },
    });
    assert.equal(transportChange.restart_required, true);

    const desktopToggleChange = await client.updateAgentRuntime({
      agentId: "antigravity",
      settings: { agy_desktop_integration: true },
    });
    assert.equal(desktopToggleChange.restart_required, true);

    // 5. signOutAgent invokes live AAP authenticate({ method_id: "logout" }) -> JSON-RPC auth/logout
    const signedOut = await client.signOutAgent("antigravity", {
      program: fakeAgy,
      env: { HOME: fakeHome, USERPROFILE: fakeHome },
    });
    assert.equal(signedOut.ok, true);
    const events = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event?: string });
    assert.ok(events.some((e) => e.event === "auth_logout"), "expected live ACP auth/logout call");

    // 6. getAddonStatus reports Antigravity Sidecar 0.1.8 & desktop_integration_enabled status cleanly
    const addonStatus = await client.getAddonStatus("antigravity", {
      env: { HOME: fakeHome, USERPROFILE: fakeHome, AGY_GEMINI_DIR: path.join(fakeHome, ".gemini") },
      settings: { agy_transport: "native", agy_desktop_integration: true, command: fakeAgy },
    });
    assert.ok(addonStatus, "expected non-null addon status for antigravity");
    const rowByKey = new Map(addonStatus.rows.map((r) => [r.key, r.value]));
    assert.deepEqual(rowByKey.get("transport"), {
      default: "Native Connect RPC",
      i18n: { "zh-CN": "原生 Connect RPC" },
    });
    assert.deepEqual(rowByKey.get("desktop_integration_enabled"), {
      default: "Enabled",
      i18n: { "zh-CN": "已启用" },
    });
    assert.deepEqual(rowByKey.get("plugin_state"), {
      default: "Installed",
      i18n: { "zh-CN": "已安装" },
    });
    assert.equal(addonStatus.raw?.transport, "native");
    assert.equal(addonStatus.raw?.desktop_integration_enabled, true);
    assert.equal(addonStatus.raw?.plugin_state, "installed");
    assert.equal(addonStatus.raw?.expected_plugin_version, "0.1.8");

    const addonStatusDefaultOff = await client.getAddonStatus("antigravity", {
      env: { HOME: fakeHome, USERPROFILE: fakeHome, AGY_GEMINI_DIR: path.join(fakeHome, ".gemini") },
      settings: { agy_transport: "native", command: fakeAgy },
    });
    assert.equal(addonStatusDefaultOff?.raw?.desktop_integration_enabled, false);

    // 7. prepareAgentUpdate marks stopRunning: true (for stagedBinary swap)
    const beforeUpd = await client.prepareAgentUpdate("antigravity", { platform: "macos" });
    assert.equal(beforeUpd.stopRunning, true);

    await client.stopAgent("antigravity");
  },
);

test("formatAgyAddonStatus only lights up green connected state when native + desktop_integration_enabled + sidecar_connected", () => {
  const baseStatus = {
    plugin_state: "installed" as const,
    plugin_version: "0.1.8",
    expected_plugin_version: "0.1.8",
    desktop_running: true,
    node_available: true,
    language_server_available: true,
    detail: null,
  };

  // 1. Native + integration enabled + sidecar connected -> green Connected + connected summary
  const linked = formatAgyAddonStatus({
    ...baseStatus,
    transport: "native",
    desktop_integration_enabled: true,
    sidecar_connected: true,
  });
  const linkedSidecar = linked.rows.find((r) => r.key === "sidecar_connected");
  assert.equal(linkedSidecar?.tone, "ok");
  assert.deepEqual(linkedSidecar?.value, { default: "Connected", i18n: { "zh-CN": "已连接" } });
  assert.deepEqual(linked.summary, {
    default: "Antigravity Desktop Sidecar connected",
    i18n: { "zh-CN": "Antigravity 桌面端侧车已连接" },
  });

  // 2. Native + integration OFF + sidecar alive on disk -> neutral "Ready (integration off)", NOT green / NOT connected summary
  const integrationOff = formatAgyAddonStatus({
    ...baseStatus,
    transport: "native",
    desktop_integration_enabled: false,
    sidecar_connected: true,
  });
  const offSidecar = integrationOff.rows.find((r) => r.key === "sidecar_connected");
  assert.equal(offSidecar?.tone, "neutral");
  assert.deepEqual(offSidecar?.value, {
    default: "Ready (integration off)",
    i18n: { "zh-CN": "已就绪（未启用联动）" },
  });
  assert.deepEqual(integrationOff.summary, {
    default: "Antigravity (Native Connect RPC)",
    i18n: { "zh-CN": "Antigravity（原生 Connect RPC）" },
  });

  // 3. ACP + sidecar alive on disk -> neutral "Ready (requires Native mode)", NOT green / NOT connected summary
  const acpReady = formatAgyAddonStatus({
    ...baseStatus,
    transport: "acp",
    desktop_integration_enabled: true,
    sidecar_connected: true,
  });
  const acpSidecar = acpReady.rows.find((r) => r.key === "sidecar_connected");
  assert.equal(acpSidecar?.tone, "neutral");
  assert.deepEqual(acpSidecar?.value, {
    default: "Ready (requires Native mode)",
    i18n: { "zh-CN": "已就绪（需切至原生模式）" },
  });
  assert.deepEqual(acpReady.summary, {
    default: "Antigravity (ACP (Stable))",
    i18n: { "zh-CN": "Antigravity（ACP（稳定））" },
  });

  // 4. Sidecar not running -> neutral "Disconnected"
  const disconnected = formatAgyAddonStatus({
    ...baseStatus,
    transport: "native",
    desktop_integration_enabled: true,
    sidecar_connected: false,
  });
  const discSidecar = disconnected.rows.find((r) => r.key === "sidecar_connected");
  assert.equal(discSidecar?.tone, "neutral");
  assert.deepEqual(discSidecar?.value, { default: "Disconnected", i18n: { "zh-CN": "未连接" } });
});

test(
  "Wave P3-A builtin-codex: plugin_kv backup read/restore (zero StateDb coupling), getAddonStatus, configDriver, and Windows/POSIX beforeUpdate hook",
  { timeout: 45_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p3a-codex-");
    const codexHome = path.join(dataDir, "codex-home");
    const serviceDir = path.join(dataDir, "codex-bridge-service");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(serviceDir, { recursive: true });

    const configPath = path.join(codexHome, "config.toml");
    const fakeBridgeUrl = "http://127.0.0.1:49123/abcdefghijklmnopqrstuvwxyz234567/backend-api/";
    writeFileSync(
      configPath,
      `model = "o3"\nchatgpt_base_url = "${fakeBridgeUrl}"\n`,
      "utf8",
    );

    const stateDb = new StateDb(dataDir);
    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-p3a-codex",
      stateDb,
      loadDefaultBuiltins: true,
    });
    await supervisor.start();
    t.after(async () => {
      await supervisor.stop();
      await routerHost.stop();
      stateDb.close();
    });

    const client = supervisor.client;
    const codexEnv = {
      HOME: dataDir,
      USERPROFILE: dataDir,
      CODEX_HOME: codexHome,
      AA_CODEX_BRIDGE_SERVICE_DIR: serviceDir,
    };

    // 1. Seed backup strictly in aa.plugin.v1.Host plugin_kv (NO serviceDir/backup.json on disk)
    const backupPayload = {
      configPath,
      hadFile: true,
      hadKey: true,
      originalLine: 'chatgpt_base_url = "https://chatgpt.com/backend-api/"',
      activeBridgeUrl: fakeBridgeUrl,
      pid: 999_999,
      updatedAt: new Date().toISOString(),
    };
    {
      await using pluginMesh = await Mesh.connect(new Router(routerHost.url), {
        credentials: routerHost.pluginHostCredentials(),
      });
      await pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
        plugin_id: "builtin-codex",
        key: CODEX_BRIDGE_BACKUP_KV_KEY,
        value: JSON.stringify(backupPayload),
      });
    }
    assert.equal(stateDb.listKvByPrefix("plugin_kv:builtin-codex:").length, 1);

    // 2. getAddonStatus inside isolated Worker reads backup via aa.plugin.v1.Host/get_plugin_kv
    const statusBefore = await client.getAddonStatus("codex", {
      env: codexEnv,
      settings: { codex_desktop_bridge: false },
    });
    assert.ok(statusBefore);
    const beforeRows = new Map(statusBefore.rows.map((r) => [r.key, r]));
    assert.equal(beforeRows.get("has_backup")?.tone, "ok");
    assert.equal(beforeRows.get("config_patched")?.tone, "warn"); // stale backup: patched while stopped

    // 3. invokeAction("restore_codex_desktop_config") restores original config.toml and deletes KV row
    const restored = await client.invokeAction("codex", "restore_codex_desktop_config", {
      env: codexEnv,
      settings: { codex_desktop_bridge: false },
    });
    assert.equal(restored.ok, true);
    const restoredToml = readFileSync(configPath, "utf8");
    assert.match(restoredToml, /chatgpt_base_url = "https:\/\/chatgpt\.com\/backend-api\/"/);
    assert.match(restoredToml, /model = "o3"/);
    assert.equal(
      stateDb.listKvByPrefix("plugin_kv:builtin-codex:").length,
      0,
      "restoring codex bridge config must clear the plugin_kv backup entry",
    );

    // 4. configDriver inspects Codex native config.toml cleanly inside the Worker
    const inspection = await client.inspectConfig("codex", codexEnv);
    assert.equal(inspection.agent_id, "codex");
    assert.equal(inspection.supports_model_config, true);

    // 5. prepareAgentUpdate returns Windows daemon-stop command + fallback managers
    const winPrep = await client.prepareAgentUpdate("codex", {
      platform: "windows",
      program: "C:\\Tools\\codex.exe",
    });
    assert.equal(winPrep.stopRunning, true);
    assert.ok(
      winPrep.preCommands?.some((cmd) => cmd.includes("app-server daemon stop")),
      `expected codex daemon stop preCommand, got: ${JSON.stringify(winPrep.preCommands)}`,
    );
    assert.deepEqual(winPrep.fallbackManagers, ["pnpm", "bun", "npm"]);

    const macPrep = await client.prepareAgentUpdate("codex", { platform: "macos" });
    assert.equal(macPrep.stopRunning, false);
    assert.deepEqual(macPrep.fallbackManagers, ["pnpm", "bun", "npm"]);

    // 6. probe + checkAuthStatus via fake `codex` CLI (`codex --version` & `codex login status`)
    const fakeCodexBin = writeExecutableScript(
      path.join(dataDir, "fake-codex-bin"),
      "codex",
      `
      const args = process.argv.slice(2);
      if (args.includes("--version")) {
        process.stdout.write("codex-cli 0.42.0\\n");
        process.exit(0);
      }
      if (args[0] === "login" && args[1] === "status") {
        process.stdout.write("Logged in using ChatGPT\\n");
        process.exit(0);
      }
      process.exit(0);
      `,
    );
    const codexProbe = await client.probeAgent("codex", {
      platform: CURRENT_PLATFORM,
      customCommand: fakeCodexBin,
      env: codexEnv,
    });
    assert.equal(codexProbe.installed, true);
    assert.equal(codexProbe.version, "codex-cli 0.42.0");

    const codexAuth = await client.checkAuthStatus("codex", {
      installed: true,
      program: fakeCodexBin,
      env: codexEnv,
    });
    assert.equal(codexAuth.authenticated, true);
    assert.equal(codexAuth.status, "authenticated");
    assert.equal(codexAuth.canSignOut, true);
  },
);

test(
  "Wave P3-A builtin-dsh & builtin-workbuddy: DSH probe/startup-timeout/background_reconnect(autoStart:false) and WorkBuddy probe + checkAuthStatus",
  { timeout: 45_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p3a-dsh-wb-");
    const dshHome = path.join(dataDir, "dsh-home");
    const dshBinDir = path.join(dshHome, "bin");
    mkdirSync(dshBinDir, { recursive: true });

    const autoStartMarker = path.join(dataDir, "dsh-autostart-triggered.txt");
    const fakeDshScript = path.join(dshBinDir, "fake-dsh-plugin.mjs");
    writeFileSync(
      fakeDshScript,
      `
      import { writeFileSync } from "node:fs";
      if (process.argv.includes("--version")) {
        process.stdout.write("dsh-agent-bridge 0.9.0\\n");
        process.exit(0);
      }
      writeFileSync(${JSON.stringify(autoStartMarker)}, "started", "utf8");
      process.exit(1);
      `,
      "utf8",
    );
    writeFileSync(
      path.join(dshBinDir, "dsh-agent-bridge.json"),
      JSON.stringify({
        version: 1,
        command: process.execPath,
        args: [fakeDshScript],
        env: {},
      }),
      "utf8",
    );
    writeFileSync(
      path.join(dshHome, "startup.json"),
      JSON.stringify({ enabled: true, timeoutSeconds: 120 }),
      "utf8",
    );

    const wbConfigDir = path.join(dataDir, "wb-config");
    mkdirSync(wbConfigDir, { recursive: true });
    const fakeWbApp = path.join(dataDir, "FakeWorkBuddy.app");
    mkdirSync(fakeWbApp, { recursive: true });

    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-p3a-dsh-wb",
      loadDefaultBuiltins: true,
    });
    await supervisor.start();
    t.after(async () => {
      await supervisor.stop();
      await routerHost.stop();
    });

    const client = supervisor.client;

    // 1. DSH probe honors `--home <dshHome>` args and returns version + valid_launch_info
    const dshProbe = await client.probeAgent("dsh", {
      platform: CURRENT_PLATFORM,
      args: ["--home", dshHome],
      env: { HOME: dataDir, USERPROFILE: dataDir },
    });
    assert.equal(dshProbe.installed, true);
    assert.equal(dshProbe.detail, "valid_launch_info");
    assert.equal(dshProbe.version, "dsh-agent-bridge 0.9.0");

    // 2. DSH resolveStartupTimeout honors startup.json (120s + 15s = 135_000ms)
    const dshTimeout = await client.resolveStartupTimeout("dsh", 30_000, {
      args: ["--home", dshHome],
      env: { HOME: dataDir, USERPROFILE: dataDir },
    });
    assert.equal(dshTimeout, 135_000);

    // 3. DSH startAgent with launchMode: "background_reconnect" MUST pass autoStart: false
    await assert.rejects(
      () =>
        client.startAgent({
          agentId: "dsh",
          title: "DeepSeek Harness",
          defaultCwd: dataDir,
          args: ["--home", dshHome],
          env: { HOME: dataDir, USERPROFILE: dataDir },
          launchMode: "background_reconnect",
        }),
      /No running DSH instance found/i,
    );
    assert.equal(
      existsSync(autoStartMarker),
      false,
      "launchMode='background_reconnect' must set autoStart: false and never spawn the DSH auto-start launcher",
    );

    // 4. WorkBuddy probe detects configured app path and reports uninstalled when absent
    const wbInstalled = await client.probeAgent("workbuddy", {
      platform: CURRENT_PLATFORM,
      customCommand: fakeWbApp,
      env: { HOME: dataDir, USERPROFILE: dataDir, WORKBUDDY_CONFIG_DIR: wbConfigDir },
    });
    assert.equal(wbInstalled.installed, true);
    assert.equal(wbInstalled.program, fakeWbApp);

    const wbMissing = await client.probeAgent("workbuddy", {
      platform: "linux",
      env: { HOME: dataDir, USERPROFILE: dataDir, WORKBUDDY_CONFIG_DIR: wbConfigDir },
    });
    assert.equal(wbMissing.installed, false);

    // 5. WorkBuddy checkAuthStatus handles empty wbipc cleanly and honors runtimeDescriptor auth
    const wbAuthEmpty = await client.checkAuthStatus("workbuddy", {
      installed: true,
      env: { HOME: dataDir, USERPROFILE: dataDir, WORKBUDDY_CONFIG_DIR: wbConfigDir },
    });
    assert.equal(wbAuthEmpty.authenticated, false);

    const wbAuthRuntime = await client.checkAuthStatus("workbuddy", {
      installed: true,
      env: { HOME: dataDir, USERPROFILE: dataDir, WORKBUDDY_CONFIG_DIR: wbConfigDir },
      runtimeDescriptor: {
        id: "workbuddy",
        title: "WorkBuddy",
        protocol_version: "0.1",
        status: "ready",
        auth: { status: "authenticated", account_label: "workbuddy-user@example.com", methods: [] },
        capabilities: {},
      },
    });
    assert.equal(wbAuthRuntime.authenticated, true);
    assert.equal(wbAuthRuntime.account, "workbuddy-user@example.com");
    assert.equal(wbAuthRuntime.authMethod, "workbuddy_desktop");
  },
);
