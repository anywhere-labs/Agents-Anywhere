import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { Context } from "cordis";

import { ConnectorHost, LocalRouterHost, PluginHostSupervisor } from "../src/index.js";
import { AcpRuntimePluginService } from "../src/plugins/support/acp-runtime-plugin.js";
import { resolveClaudeExecutableForSpec } from "../src/runtime/agents/drivers/registry.js";
import { managedToolsBinDirs } from "../src/runtime/agents/managed-npm.js";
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
    const claude = catalog.find(m => m.id === "claude")!;
    assert.ok(claude.capabilities?.supportsConfig && claude.capabilities?.supportsUsage);
    assert.ok(claude.installMethods?.length && claude.loginArgs?.length);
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

function writeFakeExecutable(dir: string, baseName: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, process.platform === "win32" ? `${baseName}.cmd` : baseName);
  writeFileSync(filePath, body, "utf8");
  if (process.platform !== "win32") chmodSync(filePath, 0o755);
  return filePath;
}

test(
  "Wave P2 Hardening (P0-2): managedToolsCatalogFolders discovery for ACP/Claude/Pi, bare 'claude' resolution, and sibling resolveCompanionExecutable",
  { timeout: 35_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p2-discovery-");
    const fakeHome = path.join(dataDir, "fake-home");
    mkdirSync(fakeHome, { recursive: true });
    const platform: "macos" | "linux" | "windows" =
      process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";

    // 1. Place binaries ONLY inside managed tools bin dir (`~/.agents-anywhere-alpha/tools/bin`) with empty PATH
    const managedBinDir = managedToolsBinDirs(fakeHome, { AA_CHANNEL: "alpha" })[0]!;
    const managedPi = writeFakeExecutable(
      managedBinDir,
      "pi",
      process.platform === "win32" ? "@echo off\r\necho pi 1.9.0\r\n" : "#!/bin/sh\necho 'pi 1.9.0'\n",
    );
    const managedOpenCode = writeFakeExecutable(
      managedBinDir,
      "opencode",
      process.platform === "win32"
        ? "@echo off\r\necho opencode 0.9.5\r\n"
        : "#!/bin/sh\necho 'opencode 0.9.5'\n",
    );

    // 2. Place `claude` ONLY in `~/.local/bin` to verify bare `"claude"` never short-circuits findExecutable
    const localBinDir = path.join(fakeHome, ".local", "bin");
    const localClaude = writeFakeExecutable(
      localBinDir,
      "claude",
      process.platform === "win32"
        ? "@echo off\r\necho 1.2.3 (Claude Code)\r\n"
        : "#!/bin/sh\necho '1.2.3 (Claude Code)'\n",
    );

    const isolatedEnv: Record<string, string> = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      PATH: "",
      AA_CHANNEL: "alpha",
    };

    // Direct check of resolveClaudeExecutableForSpec with bare "claude", CLAUDE_CODE_EXECUTABLE, and managed tools
    assert.equal(
      resolveClaudeExecutableForSpec({ command: "claude", env: isolatedEnv }, isolatedEnv),
      localClaude,
      "bare 'claude' command must resolve to ~/.local/bin/claude instead of short-circuiting",
    );
    assert.equal(
      resolveClaudeExecutableForSpec(
        {
          command: "claude",
          env: { ...isolatedEnv, CLAUDE_CODE_EXECUTABLE: "/custom/override/claude" },
        },
        isolatedEnv,
      ),
      "/custom/override/claude",
      "CLAUDE_CODE_EXECUTABLE must take precedence over bare command",
    );

    // Verify inside real Plugin Host that ACP (opencode), Pi, and Claude probes all find managed/local binaries
    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-p2-discovery",
      loadDefaultBuiltins: true,
    });
    await supervisor.start();
    t.after(async () => {
      await supervisor.stop();
      await routerHost.stop();
    });

    const probePi = await supervisor.client.probeAgent("pi", { platform, env: isolatedEnv });
    assert.equal(probePi.installed, true);
    assert.equal(probePi.program, managedPi);

    const probeOpenCode = await supervisor.client.probeAgent("opencode", { platform, env: isolatedEnv });
    assert.equal(probeOpenCode.installed, true);
    assert.equal(probeOpenCode.program, managedOpenCode);

    const probeClaude = await supervisor.client.probeAgent("claude", { platform, env: isolatedEnv });
    assert.equal(probeClaude.installed, true);
    assert.equal(probeClaude.program, localClaude);

    // 3. Companion sibling lookup in AcpRuntimePluginService.launch ({ program: detectedPrimary })
    // Place `codebuddy` AND sibling `codebuddy-acp-server` in a custom directory NOT on PATH.
    // The fake `codebuddy-acp-server` records a marker file and exits so launch fails quickly after spawning it.
    const siblingDir = path.join(dataDir, "codebuddy-install-dir");
    const markerFile = path.join(dataDir, "companion-spawned.txt");
    writeFakeExecutable(
      siblingDir,
      "codebuddy",
      process.platform === "win32" ? "@echo off\r\necho primary\r\n" : "#!/bin/sh\necho primary\n",
    );
    const fakeCompanion = writeFakeExecutable(
      siblingDir,
      "codebuddy-acp-server",
      process.platform === "win32"
        ? `@echo off\r\necho companion_hit> "${markerFile}"\r\nexit /b 1\r\n`
        : `#!/bin/sh\necho companion_hit > "${markerFile}"\nexit 1\n`,
    );

    const cordisCtx = new Context();
    const acp = await cordisCtx.use(AcpRuntimePluginService);
    t.after(() => cordisCtx.fiber.dispose());

    await assert.rejects(() =>
      acp.launch(
        {
          agentId: "codebuddy",
          title: "CodeBuddy",
          defaultCwd: dataDir,
          args: [],
          env: { ...isolatedEnv, PATH: "" },
          settings: {},
          onStderr: () => undefined,
        },
        {
          programs: ["codebuddy"],
          serverPrograms: ["codebuddy-acp-server"],
          folders: [siblingDir],
        },
      ),
    );
    assert.equal(
      readFileSync(markerFile, "utf8").trim(),
      "companion_hit",
      `AcpRuntimePluginService.launch must resolve sibling companion ${fakeCompanion} via { program: detectedPrimary }`,
    );
  },
);
