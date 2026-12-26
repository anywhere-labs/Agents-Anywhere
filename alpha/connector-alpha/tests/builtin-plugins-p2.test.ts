import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ConnectorHost, LocalRouterHost, PluginHostSupervisor } from "../src/index.js";
import { makeTempDir } from "./_helpers/test-helpers.js";

const EXPECTED_WAVE_P2_AGENTS = [
  "claude",
  "pi",
  "omp",
  "amp",
  "auggie",
  "copilot",
  "cursor",
  "opencode",
  "qwen",
  "kimi",
  "minimax",
  "goose",
  "kilo",
  "qoder",
  "codebuddy",
] as const;

test(
  "Wave P2 Built-in Plugins: all 15 pre-installed plugins (Claude, Pi, 13 ACP) load with monochrome AgentMark icons, probe, configDriver, and Cordis disable/enable",
  { timeout: 45_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p2-builtin-");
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
    assert.ok(health.plugins_loaded >= EXPECTED_WAVE_P2_AGENTS.length);

    const plugins = await client.listPlugins();
    for (const agentId of EXPECTED_WAVE_P2_AGENTS) {
      const rec = plugins.find((p) => p.id === `builtin-${agentId}`);
      assert.ok(rec, `expected pre-installed plugin builtin-${agentId}`);
      assert.equal(rec.source, "builtin");
      assert.equal(rec.status, "loaded", `builtin-${agentId} failed: ${rec.error}`);
    }

    // Every pre-installed agent exposes a validated monochrome AgentMark + 12-hex iconHash
    const catalog = await client.listCatalog();
    for (const agentId of EXPECTED_WAVE_P2_AGENTS) {
      const manifest = catalog.find((m) => m.id === agentId);
      assert.ok(manifest, `expected catalog manifest for ${agentId}`);
      assert.ok(manifest.icon && manifest.icon.shapes.length > 0, `${agentId} must provide monochrome AgentMark`);
      assert.match(manifest.iconHash ?? "", /^[0-9a-f]{12}$/, `${agentId} must have deterministic iconHash`);
    }

    // Verify aliases resolve cleanly (e.g. "cbc" -> codebuddy, "oh-my-pi" -> omp)
    const fakeBinDir = path.join(dataDir, "fake-bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeOmp = path.join(fakeBinDir, process.platform === "win32" ? "omp.cmd" : "omp");
    writeFileSync(
      fakeOmp,
      process.platform === "win32" ? "@echo off\r\necho omp 2.4.0\r\n" : "#!/bin/sh\necho 'omp 2.4.0'\n",
      "utf8",
    );
    if (process.platform !== "win32") chmodSync(fakeOmp, 0o755);

    const probeOmp = await client.probeAgent("oh-my-pi", {
      platform: process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux",
      env: { PATH: fakeBinDir },
    });
    assert.equal(probeOmp.installed, true);
    assert.ok(probeOmp.program?.endsWith(path.basename(fakeOmp)));

    // Verify configDriver executes inside the isolated Plugin Host for configurable built-ins
    const isolatedHome = path.join(dataDir, "isolated-home");
    mkdirSync(isolatedHome, { recursive: true });
    for (const configurableId of ["claude", "pi", "opencode", "qwen", "kimi", "minimax", "goose", "omp", "copilot"]) {
      const inspection = await client.inspectConfig(configurableId, {
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        XDG_CONFIG_HOME: path.join(isolatedHome, ".config"),
      });
      assert.equal(inspection.agent_id, configurableId);
    }

    // Verify built-in plugins obey the exact same disable/enable Cordis Fiber lifecycle as user plugins
    const disabled = await client.disablePlugin("builtin-pi");
    assert.equal(disabled.status, "disabled");
    assert.ok(!(await client.listCatalog()).some((m) => m.id === "pi"));

    const reenabled = await client.enablePlugin("builtin-pi");
    assert.equal(reenabled.status, "loaded");
    assert.ok((await client.listCatalog()).some((m) => m.id === "pi"));
  },
);

test(
  "Wave P2 Symmetry: user plugin with same id cleanly overrides a pre-installed built-in plugin when allowBuiltinOverride is enabled",
  { timeout: 30_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p2-override-");
    const userDir = path.join(dataDir, "user-plugins");
    const overrideDir = path.join(userDir, "builtin-pi-override");
    mkdirSync(overrideDir, { recursive: true });

    writeFileSync(
      path.join(overrideDir, "icon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>',
      "utf8",
    );
    writeFileSync(
      path.join(overrideDir, "aa-plugin.json"),
      JSON.stringify({
        id: "builtin-pi",
        name: "Pi Custom Override",
        version: "9.9.9-dev",
        apiVersion: 1,
        entry: "./index.mjs",
        icon: "./icon.svg",
      }),
      "utf8",
    );
    writeFileSync(
      path.join(overrideDir, "index.mjs"),
      `export default {
        name: "builtin-pi",
        inject: ["agentPlatform"],
        apply(ctx) {
          return ctx.agentPlatform.registerAgent({
            manifest: { id: "pi", name: "Pi Dev Override", protocol: "aap", platforms: ["macos", "linux", "windows"] },
            async probe() { return { installed: true, program: "/dev/pi", version: "9.9.9-dev" }; },
            async createRuntime() { throw new Error("unused"); },
          });
        },
      };`,
      "utf8",
    );

    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-p2-override",
      loadDefaultBuiltins: true,
      userPluginDirs: [userDir],
      allowBuiltinOverride: true,
    });
    await supervisor.start();
    t.after(async () => {
      await supervisor.stop();
      await routerHost.stop();
    });

    const plugins = await supervisor.client.listPlugins();
    const piPlugin = plugins.find((p) => p.id === "builtin-pi")!;
    assert.equal(piPlugin.source, "user");
    assert.equal(piPlugin.version, "9.9.9-dev");
    assert.equal(piPlugin.status, "loaded");

    const piManifest = (await supervisor.client.listCatalog()).find((m) => m.id === "pi")!;
    assert.equal(piManifest.name, "Pi Dev Override");
    assert.equal(piManifest.icon?.viewBox, "0 0 16 16");

    const probe = await supervisor.client.probeAgent("pi", { platform: "macos", env: {} });
    assert.equal(probe.version, "9.9.9-dev");
  },
);
