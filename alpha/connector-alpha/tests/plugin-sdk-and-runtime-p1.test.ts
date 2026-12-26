import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { AapError } from "@anywhere-labs/aap";
import { Mesh, Router } from "meshcall";

import {
  compileSvgToAgentMark,
  IconValidationError,
  LocalRouterHost,
  PLUGIN_HOST_SERVICE,
  PluginHostSupervisor,
  StateDb,
  validateAgentMark,
} from "../src/index.js";
import { makeTempDir } from "./_helpers/test-helpers.js";

test("Wave P1 icon-compiler: compiles monochrome SVG primitives and rejects malicious/oversized payloads", () => {
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
    <!-- monochrome brand icon -->
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#ff00aa">
      <path d="M2 2L22 22Z" fill="#00ff00" fill-rule="evenodd" opacity="0.5" />
      <circle cx="12" cy="12" r="4" fill="none" stroke="#123456" stroke-width="1.5" />
      <rect x="2" y="2" width="10" height="8" rx="2" />
      <line x1="1" y1="1" x2="5" y2="5" fill="none" />
      <polygon points="0,0 10,0 5,10" />
    </svg>`;

  const compiled = compileSvgToAgentMark(svg);
  assert.equal(compiled.mark.viewBox, "0 0 24 24");
  assert.equal(compiled.mark.shapes.length, 5);
  assert.match(compiled.hash, /^[0-9a-f]{12}$/);
  assert.deepEqual(compiled.mark.shapes[0], { d: "M2 2L22 22Z", evenOdd: true, opacity: 0.5 });
  assert.deepEqual(compiled.mark.shapes[1], {
    d: "M8 12A4 4 0 1 0 16 12A4 4 0 1 0 8 12Z",
    stroke: 1.5,
  });
  // Color attributes must never survive into the monochrome AgentMark
  assert.ok(!JSON.stringify(compiled.mark).includes("#ff00aa"));
  assert.ok(!JSON.stringify(compiled.mark).includes("#00ff00"));
  assert.equal(validateAgentMark(compiled.mark).hash, compiled.hash);

  // Reject malicious / disallowed constructs
  const badSvgs = [
    '<svg viewBox="0 0 24 24"><script>alert(1)</script><path d="M0 0L1 1"/></svg>',
    '<svg viewBox="0 0 24 24"><foreignObject><div>x</div></foreignObject></svg>',
    '<svg viewBox="0 0 24 24"><image href="https://evil.test/x.png"/></svg>',
    '<svg viewBox="0 0 24 24"><use href="#foo"/></svg>',
    '<svg viewBox="0 0 24 24"><text x="0" y="12">Hi</text></svg>',
    '<svg viewBox="0 0 24 24"><style>path{fill:red}</style><path d="M0 0L1 1"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0L1 1" onclick="alert(1)"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0L1 1" href="javascript:alert(1)"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0L1 1" href="data:image/png;base64,AAAA"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0;drop table"/></svg>',
    '<svg viewBox="0 0 -10 24"><path d="M0 0L1 1"/></svg>',
  ];
  for (const bad of badSvgs) {
    assert.throws(() => compileSvgToAgentMark(bad), IconValidationError, `should reject: ${bad}`);
  }

  // Reject oversized compiled marks (> 8 KiB)
  const hugePath = `M0 0${"L10 10".repeat(2000)}`;
  assert.throws(
    () => validateAgentMark({ viewBox: "0 0 24 24", shapes: [hugePath] }),
    IconValidationError,
  );

  // Figma-style <defs>/<clipPath>/<mask>/<title>/<desc> must be stripped before compiling shapes
  // so <clipPath><rect width="24" height="24"/></clipPath> never turns into a solid full-canvas block.
  const figmaSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
    <title>Brand Mark</title>
    <desc>Exported from Figma</desc>
    <defs>
      <clipPath id="clip0"><rect width="24" height="24" fill="white"/></clipPath>
      <mask id="m0"><circle cx="12" cy="12" r="12"/></mask>
    </defs>
    <g clip-path="url(#clip0)">
      <path d="M5 5H19V19H5Z" fill="#000"/>
    </g>
  </svg>`;
  const compiledFigma = compileSvgToAgentMark(figmaSvg);
  assert.deepEqual(compiledFigma.mark.shapes, ["M5 5H19V19H5Z"]);

  // Hidden <script> inside <defs> must STILL be rejected by security checks before stripping.
  assert.throws(
    () =>
      compileSvgToAgentMark(
        '<svg viewBox="0 0 24 24"><defs><script>alert(1)</script></defs><path d="M1 1L2 2"/></svg>',
      ),
    IconValidationError,
  );

  // Wave P3-A reef #4: top-level <symbol>/<pattern>/<marker>/<linearGradient>/<radialGradient>/<filter>
  // must also be stripped before shape compilation while still running security checks first.
  const complexNonRenderedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
    <symbol id="sym0"><rect x="0" y="0" width="24" height="24"/></symbol>
    <pattern id="pat0" width="4" height="4"><circle cx="2" cy="2" r="2"/></pattern>
    <marker id="mk0"><path d="M0 0L10 5L0 10Z"/></marker>
    <linearGradient id="lg0"><stop offset="0%"/></linearGradient>
    <radialGradient id="rg0"/>
    <filter id="f0"><feGaussianBlur stdDeviation="1"/></filter>
    <path d="M6 6H18V18H6Z"/>
  </svg>`;
  const compiledComplex = compileSvgToAgentMark(complexNonRenderedSvg);
  assert.deepEqual(compiledComplex.mark.shapes, ["M6 6H18V18H6Z"]);

  assert.throws(
    () =>
      compileSvgToAgentMark(
        '<svg viewBox="0 0 24 24"><symbol><script>alert(1)</script></symbol><path d="M1 1L2 2"/></svg>',
      ),
    IconValidationError,
  );
  assert.throws(
    () =>
      compileSvgToAgentMark(
        '<svg viewBox="0 0 24 24"><filter><foreignObject><div>x</div></foreignObject></filter><path d="M1 1L2 2"/></svg>',
      ),
    IconValidationError,
  );

  // Lucide / Tabler stroke icons inherit <g fill="none" stroke="..." stroke-width="..." stroke-linecap="..." stroke-linejoin="...">
  const lucideSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
    <g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M4 12H20"/>
      <g stroke-width="1.5" opacity="0.8">
        <circle cx="12" cy="12" r="4"/>
      </g>
      <path d="M2 2H6V6H2Z" fill="#111"/>
    </g>
    <path d="M1 1H3V3H1Z"/>
  </svg>`;
  const compiledLucide = compileSvgToAgentMark(lucideSvg);
  assert.deepEqual(compiledLucide.mark.shapes, [
    { d: "M4 12H20", stroke: 2 },
    { d: "M8 12A4 4 0 1 0 16 12A4 4 0 1 0 8 12Z", stroke: 1.5, opacity: 0.8 },
    "M2 2H6V6H2Z",
    "M1 1H3V3H1Z",
  ]);
});

function writeSamplePlugin(
  rootDir: string,
  folderName: string,
  opts: {
    pluginId: string;
    agentId: string;
    agentName: string;
    useStandaloneManifest?: boolean;
    iconSvg?: string;
    version?: string;
  },
): { dir: string; entryPath: string } {
  const dir = path.join(rootDir, folderName);
  mkdirSync(dir, { recursive: true });

  const iconSvg =
    opts.iconSvg ??
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4H20V20H4Z"/></svg>';
  writeFileSync(path.join(dir, "icon.svg"), iconSvg, "utf8");

  if (opts.useStandaloneManifest) {
    writeFileSync(
      path.join(dir, "aa-plugin.json"),
      JSON.stringify(
        {
          id: opts.pluginId,
          name: opts.agentName,
          version: opts.version ?? "1.0.0",
          apiVersion: 1,
          entry: "./index.mjs",
          icon: "./icon.svg",
        },
        null,
        2,
      ),
      "utf8",
    );
  } else {
    writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify(
        {
          name: `@test/${opts.pluginId}`,
          version: opts.version ?? "1.0.0",
          type: "module",
          agentsAnywhere: {
            id: opts.pluginId,
            name: opts.agentName,
            apiVersion: 1,
            entry: "./index.mjs",
            icon: "./icon.svg",
          },
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  const entryPath = path.join(dir, "index.mjs");
  const source = `
    export default {
      name: ${JSON.stringify(opts.pluginId)},
      inject: ["agentPlatform"],
      apply(ctx) {
        let mcpServers = [];
        let watchAbortedCount = 0;
        const unregister = ctx.agentPlatform.registerAgent({
          manifest: {
            id: ${JSON.stringify(opts.agentId)},
            name: ${JSON.stringify(opts.agentName)},
            protocol: "aap",
            platforms: ["macos", "linux", "windows"],
            aliases: [${JSON.stringify(`${opts.agentId}-alias`)}],
            settingsSchema: [
              { key: "fast_mode", type: "boolean", label: "Fast Mode", defaultValue: false },
            ],
            actions: [
              { id: "check_worker", label: "Check Worker PID" },
            ],
          },
          async probe() {
            return { installed: true, program: "/usr/local/bin/${opts.agentId}", version: "${opts.version ?? "1.0.0"}" };
          },
          async createRuntime() {
            const sessions = [];
            return {
              protocolVersion: null,
              handler: {
                async getAgents() {
                  return {
                    agents: [{
                      id: ${JSON.stringify(opts.agentId)},
                      title: ${JSON.stringify(opts.agentName)},
                      protocol_version: "0.1",
                      status: "ready",
                      auth: { status: "authenticated", methods: [] },
                      capabilities: {},
                    }],
                  };
                },
                async *watchAgents(_p, callCtx) {
                  yield { type: "agents_snapshot", agents: [] };
                  await new Promise((r) => callCtx.signal?.addEventListener("abort", r, { once: true }));
                },
                async authenticate() { return { status: "authenticated" }; },
                async inspectContext() { return { items: [] }; },
                async getSessions() { return { sessions }; },
                async *watchSessions(_p, callCtx) {
                  yield { type: "sessions_snapshot", sessions };
                  yield { type: "session_upsert", session: { id: "s-live-1", title: "Live From Worker" } };
                  await new Promise((resolve) => {
                    if (callCtx.signal?.aborted) {
                      watchAbortedCount += 1;
                      resolve();
                    } else {
                      callCtx.signal?.addEventListener("abort", () => {
                        watchAbortedCount += 1;
                        resolve();
                      }, { once: true });
                    }
                  });
                },
                async getSession({ session_id }) {
                  const found = sessions.find((s) => s.id === session_id);
                  if (!found) {
                    const err = new Error("missing session " + session_id);
                    err.name = "AapError";
                    err.code = "not_found";
                    throw Object.assign(err, { retryable: false });
                  }
                  return { session: found };
                },
                async createSession({ cwd }) {
                  const s = { id: "s-created-" + (sessions.length + 1), cwd, title: "Created in PID " + process.pid };
                  sessions.push(s);
                  return { session: s };
                },
                async renameSession({ session_id, title }) { return { session: { id: session_id, title } }; },
                async deleteSession() { return { ok: true }; },
                async forkSession({ session_id }) { return { session: { id: session_id + "-fork" } }; },
                async rewindSession() { return { epoch: "e1" }; },
                async runSessionAction() { return {}; },
                async getSnapshot() { return { epoch: "e1", turns: [] }; },
                async getTimeline() { return { epoch: "e1", turns: [], has_more: false }; },
                async *watchSession() {},
                async send({ session_id }) { return { turn_id: "t1-" + session_id, status: "accepted" }; },
                async cancelQueued() { return { ok: true }; },
                async promoteQueued() { return { turn_id: "t2", status: "accepted" }; },
                async interrupt() { return { ok: true }; },
                async setSelections() { return { selections: [] }; },
                async runCommand() { return {}; },
                async interact() { return { resolved: true }; },
                async getCommands() { return { commands: [] }; },
                async getSlots() { return { slots: [] }; },
                async *watchSlots() {},
                async getSlot() { return { slot: {} }; },
                async *watchSlot() {},
              },
              async close() {},
              onExit() { return () => undefined; },
            };
          },
          usage: {
            async readUsage() {
              return { available: true, plan: "pro", summary: "42% used" };
            },
          },
          actions: {
            async getStatus() {
              return {
                summary: "Healthy in worker",
                rows: [{ key: "pid", label: "Worker PID", value: String(process.pid), tone: "ok" }],
              };
            },
            async invoke(actionId) {
              return { ok: true, data: { actionId, workerPid: process.pid, watchAbortedCount } };
            },
          },
          configDriver: {
            supportedFormats: ["anthropic-messages"],
            async inspect() { return { agent_id: ${JSON.stringify(opts.agentId)}, mode: "unconfigured", writable: true, files: [] }; },
            async diff() { return { agent_id: ${JSON.stringify(opts.agentId)}, changes: [] }; },
            async apply() { return { agent_id: ${JSON.stringify(opts.agentId)}, applied: true, changes: [] }; },
            async restore() { return { agent_id: ${JSON.stringify(opts.agentId)}, restored: true }; },
          },
          mcpDriver: {
            supportedTransports: ["stdio", "http"],
            supportedScopes: ["user", "project"],
            async list() { return mcpServers; },
            async diff(servers) {
              return servers.map((s) => ({ serverId: s.id, action: "add" }));
            },
            async apply(servers) {
              mcpServers = [...servers];
              return { ok: true, changed: servers.length };
            },
            async remove(serverId) {
              mcpServers = mcpServers.filter((s) => s.id !== serverId);
              return { ok: true };
            },
          },
        });
        return () => unregister();
      },
    };
  `;
  writeFileSync(entryPath, source, "utf8");
  return { dir, entryPath };
}

test(
  "Wave P1 PluginHost E2E: symmetric builtin/user loading, icon.svg compilation, full AAP streaming proxy, hot-reload, fault isolation, Safe Mode, and scoped KV",
  { timeout: 45_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p1-e2e-");
    const builtinDir = path.join(dataDir, "builtin-plugins");
    const userDir = path.join(dataDir, "user-plugins");
    mkdirSync(builtinDir, { recursive: true });
    mkdirSync(userDir, { recursive: true });

    writeSamplePlugin(builtinDir, "builtin-echo", {
      pluginId: "builtin-echo",
      agentId: "echo-agent",
      agentName: "Echo Builtin",
      version: "1.2.3",
    });
    const userPlugin = writeSamplePlugin(userDir, "user-custom", {
      pluginId: "user-custom",
      agentId: "custom-agent",
      agentName: "Custom User Agent v1",
      useStandaloneManifest: true,
      version: "0.1.0",
    });

    // Broken user plugin #1: malicious <script> in icon.svg -> isolated as status "error"
    writeSamplePlugin(userDir, "user-bad-icon", {
      pluginId: "user-bad-icon",
      agentId: "bad-icon-agent",
      agentName: "Bad Icon",
      iconSvg: '<svg viewBox="0 0 24 24"><script>alert(1)</script><path d="M0 0L1 1"/></svg>',
    });

    // Broken user plugin #2: entry path traversal outside package dir -> isolated as status "error"
    const escapeDir = path.join(userDir, "user-escape");
    mkdirSync(escapeDir, { recursive: true });
    writeFileSync(
      path.join(escapeDir, "aa-plugin.json"),
      JSON.stringify({
        id: "user-escape",
        name: "Escape",
        version: "0.1.0",
        apiVersion: 1,
        entry: "../../escape.mjs",
      }),
      "utf8",
    );

    const stateDb = new StateDb(dataDir);
    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();

    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-p1",
      stateDb,
      builtinPluginDirs: [builtinDir],
      userPluginDirs: [userDir],
    });
    await supervisor.start();
    t.after(async () => {
      await supervisor.stop();
      await routerHost.stop();
      stateDb.close();
    });

    const client = supervisor.client;

    // 1. Symmetric plugin loading + fault isolation
    const plugins = await client.listPlugins();
    const byId = new Map(plugins.map((p) => [p.id, p]));
    assert.equal(byId.get("builtin-echo")?.source, "builtin");
    assert.equal(byId.get("builtin-echo")?.status, "loaded");
    assert.equal(byId.get("user-custom")?.source, "user");
    assert.equal(byId.get("user-custom")?.status, "loaded");
    assert.equal(byId.get("user-bad-icon")?.status, "error");
    assert.match(byId.get("user-bad-icon")?.error ?? "", /<script>/);
    assert.equal(byId.get("user-escape")?.status, "error");
    assert.match(byId.get("user-escape")?.error ?? "", /escapes package root/);

    // 2. Dynamic catalog includes auto-compiled monochrome AgentMark + capabilities + settingsSchema + actions
    const catalog = await client.listCatalog();
    const echoManifest = catalog.find((a) => a.id === "echo-agent")!;
    assert.ok(echoManifest);
    assert.equal(echoManifest.icon?.viewBox, "0 0 24 24");
    assert.match(echoManifest.iconHash ?? "", /^[0-9a-f]{12}$/);
    assert.equal(echoManifest.capabilities?.supportsConfig, true);
    assert.equal(echoManifest.capabilities?.supportsMcp, true);
    assert.equal(echoManifest.capabilities?.supportsUsage, true);
    assert.equal(echoManifest.settingsSchema?.[0]?.key, "fast_mode");

    // 3. Probe, Usage, Addon Status, Actions, ConfigDriver, and reserved McpDriver all execute in worker PID
    const probe = await client.probeAgent("echo-agent-alias", { platform: "macos", env: {} });
    assert.equal(probe.installed, true);
    assert.equal(probe.version, "1.2.3");

    const usage = await client.readUsage("echo-agent");
    assert.equal(usage.available, true);
    assert.equal(usage.plan, "pro");

    const addonStatus = await client.getAddonStatus("echo-agent");
    assert.equal(addonStatus?.rows[0]?.value, String(supervisor.pid));

    const actionRes = await client.invokeAction("echo-agent", "check_worker");
    assert.equal(actionRes.ok, true);
    assert.equal(actionRes.data?.workerPid, supervisor.pid);
    assert.notEqual(actionRes.data?.workerPid, process.pid);

    const cfgInspect = await client.inspectConfig("echo-agent");
    assert.equal(cfgInspect.agent_id, "echo-agent");

    const mcpApplied = await client.applyMcp(
      "echo-agent",
      [{ id: "github", transport: "stdio", command: "npx", args: ["-y", "github-mcp"], enabled: true }],
      "user",
    );
    assert.deepEqual(mcpApplied, { ok: true, changed: 1 });
    assert.equal((await client.listMcp("echo-agent", "user")).length, 1);
    await client.removeMcp("echo-agent", "github", "user");
    assert.equal((await client.listMcp("echo-agent", "user")).length, 0);

    // 4. Full transparent AAP proxy (unary + streaming + AbortSignal cancellation across LocalRouterHost)
    await client.startAgent({ agentId: "echo-agent", title: "Echo", defaultCwd: dataDir });
    const remoteHandler = client.createRemoteAapHandler("echo-agent");

    const agentsRes = await remoteHandler.getAgents({}, {});
    assert.equal(agentsRes.agents[0]?.id, "echo-agent");

    const created = await remoteHandler.createSession({ cwd: dataDir }, {});
    assert.match(created.session.title ?? "", new RegExp(`PID ${supervisor.pid}`));

    const abortCtrl = new AbortController();
    const seenEvents: unknown[] = [];
    for await (const ev of remoteHandler.watchSessions({}, { signal: abortCtrl.signal })) {
      seenEvents.push(ev);
      if (seenEvents.length >= 2) {
        abortCtrl.abort();
      }
    }
    assert.equal(seenEvents.length, 2);

    // Stop agent & verify calling stopped agent rehydrates AapError("not_found") cleanly
    await client.stopAgent("echo-agent");
    await assert.rejects(
      () => remoteHandler.getSessions({}, {}),
      (err: unknown) => err instanceof AapError && err.code === "not_found",
    );

    // 5. Cordis Fiber disable + live hot-reload of user plugin without restarting Plugin Host or Router
    const pidBeforeReload = supervisor.pid;
    await client.disablePlugin("user-custom");
    assert.ok(!(await client.listCatalog()).some((a) => a.id === "custom-agent"));

    writeSamplePlugin(userDir, "user-custom", {
      pluginId: "user-custom",
      agentId: "custom-agent",
      agentName: "Custom User Agent v2 HotReloaded",
      useStandaloneManifest: true,
      version: "0.2.0",
    });
    const reloaded = await client.reloadPlugin("user-custom");
    assert.equal(reloaded.status, "loaded");
    assert.equal(supervisor.pid, pidBeforeReload, "hot-reload must not restart Plugin Host process");
    assert.equal(
      (await client.listCatalog()).find((a) => a.id === "custom-agent")?.name,
      "Custom User Agent v2 HotReloaded",
    );
    assert.ok(userPlugin.entryPath.endsWith("index.mjs"));

    // 6. Scoped Plugin KV isolation inside Core StateDb
    {
      await using pluginMesh = await Mesh.connect(new Router(routerHost.url), {
        credentials: routerHost.pluginHostCredentials(),
      });
      await pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
        plugin_id: "user-custom",
        key: "last_sync",
        value: "2026-12-27",
      });
      const readBack = await pluginMesh.unary<Record<string, unknown>, { value: string | null }>(
        PLUGIN_HOST_SERVICE,
        "get_plugin_kv",
        { plugin_id: "user-custom", key: "last_sync" },
      );
      assert.equal(readBack.value, "2026-12-27");
      // Plugin A cannot read Plugin B's namespace, and invalid plugin_id with ":" is rejected
      const otherNs = await pluginMesh.unary<Record<string, unknown>, { value: string | null }>(
        PLUGIN_HOST_SERVICE,
        "get_plugin_kv",
        { plugin_id: "builtin-echo", key: "last_sync" },
      );
      assert.equal(otherNs.value, null);
      await assert.rejects(() =>
        pluginMesh.unary(PLUGIN_HOST_SERVICE, "get_plugin_kv", {
          plugin_id: "bad:id",
          key: "settings",
        }),
      );
    }

    // 7. Safe Mode restart: built-in plugin stays loaded, user plugins skipped & blocked from enabling
    await supervisor.restart({ safeMode: true });
    const safePlugins = await client.listPlugins();
    assert.equal(safePlugins.find((p) => p.id === "builtin-echo")?.status, "loaded");
    assert.equal(safePlugins.find((p) => p.id === "user-custom")?.status, "disabled");
    await assert.rejects(() => client.enablePlugin("user-custom"), /Safe Mode/);
  },
);
