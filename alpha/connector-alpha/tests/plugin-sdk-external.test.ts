import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  installPluginPackage, LocalRouterHost, PluginHostSupervisor, uninstallPluginPackage,
} from "../src/index.js";
import { makeTempDir, waitFor } from "./_helpers/test-helpers.js";

const root = path.resolve(import.meta.dirname, "../..");
const example = path.join(root, "examples/starter-acp-plugin");
const scaffold = path.join(root, "scripts/new-plugin.mjs");

test("new:plugin checks its own types, supports relocation and never overwrites an existing project", (t) => {
  const cwd = makeTempDir(t, "aa-new-plugin-");
  const run = (...args: string[]) => spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
  for (const id of ["../escape", "builtin-private", "codex", "BAD NAME"]) {
    assert.notEqual(run(scaffold, id).status, 0);
  }
  assert.deepEqual(readdirSync(cwd), []);
  const generated = run(scaffold, "external-test");
  assert.equal(generated.status, 0, generated.stderr);
  const pkg = path.join(cwd, "external-test");
  const entry = path.join(pkg, "index.mjs");
  const config = path.join(pkg, "tsconfig.json");
  const checker = path.join(pkg, "typecheck.mjs");
  const src = readFileSync(entry, "utf8");
  assert.ok(existsSync(config));
  assert.equal(existsSync(path.join(pkg, "node_modules")), false);
  assert.equal(run(checker).status, 0);
  const moved = path.join(cwd, "new machine");
  cpSync(pkg, moved, { recursive: true, filter: source => source !== config });
  const linked = run(path.join(moved, "typecheck.mjs"), root);
  assert.equal(linked.status, 0, linked.stderr);
  assert.notEqual(run(checker, root).status, 0);
  const bad = src.replace("create({ programs })", 'create({ programs: "bad" })');
  writeFileSync(entry, bad);
  const check = run(checker);
  assert.notEqual(check.status, 0);
  assert.match(check.stdout, /TS2322/);
  assert.notEqual(run(scaffold, "external-test").status, 0);
  assert.equal(readFileSync(entry, "utf8"), bad);
});

test("standalone ACP package type-checks against the public SDK with no Connector imports", (t) => {
  const dir = makeTempDir(t, "aa-sdk-types-");
  cpSync(example, dir, { recursive: true });
  writeFileSync(path.join(dir, "check.mts"), `
    import { defineAgentPlugin, type AgentRuntimeService, type AgentUsageFacet } from "@anywhere-labs/plugin-sdk";
    import { Context, Service } from "cordis";
    import type { AapHandler } from "@anywhere-labs/aap";
    class Usage extends Service implements AgentUsageFacet {
      static inject = ["pluginKv", "agentRuntime", "hostRuntime"];
      constructor(ctx: Context) { super(ctx, "usage"); }
      async readUsage() {
        const plan = await this.ctx.pluginKv.scope("typed").get("plan");
        this.ctx.hostRuntime.resolveStandaloneNode({});
        // @ts-expect-error a key must be a string
        await this.ctx.pluginKv.scope("typed").get(123);
        // @ts-expect-error the injected runtime's probe needs its context
        await this.ctx.agentRuntime.probe();
        return { available: true, plan };
      }
    }
    defineAgentPlugin("typed", (ctx) => {
      ctx.use(Usage);
      const agentRuntime: AgentRuntimeService = ctx.acpRuntime.create({ programs: ["example"] });
      // @ts-expect-error programs must be an array, even outside the Connector tsconfig
      ctx.acpRuntime.create({ programs: "example" });
      return { manifest: { id: "typed", name: "Typed", protocol: "acp", platforms: ["linux"] }, agentRuntime };
    }, ["acpRuntime"]);
    // @ts-expect-error a runtime without createRuntime cannot be registered
    const invalid: AgentRuntimeService = { async probe() { return { installed: true }; } };
  `);
  const check = spawnSync(process.execPath, ["typecheck.mjs", root], { cwd: dir, encoding: "utf8" });
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test("isolated Worker runs external and built-in ACP plus native Codex over local stdio", { timeout: 30000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-sdk-worker-");
  const router = new LocalRouterHost({ dataDir });
  const worker = new PluginHostSupervisor({ router, dataDir, instanceId: "sdk-test", loadDefaultBuiltins: true });
  await router.start();
  t.after(async () => { await worker.stop(); await router.stop(); });
  await worker.start();
  const { client } = worker;
  const project = path.join(dataDir, "local project");
  execFileSync(process.execPath, [scaffold, "local-acp", project]);
  const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--json", "--offline"], {
    cwd: project, encoding: "utf8", shell: process.platform === "win32",
    env: { ...process.env, npm_config_cache: path.join(dataDir, "npm-cache") },
  });
  assert.equal(packed.status, 0, packed.stderr);
  const archive = path.join(project, JSON.parse(packed.stdout)[0].filename);
  const { pluginId, installDir } = installPluginPackage({ dataDir, archiveBase64: readFileSync(archive).toString("base64") });
  assert.equal(pluginId, "local-acp");
  assert.deepEqual(readdirSync(installDir).sort(), ["README.md", "index.mjs", "package.json"]);
  const manifest = JSON.parse(readFileSync(path.join(installDir, "package.json"), "utf8"));
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.devDependencies, undefined);
  for (const name of readdirSync(installDir)) {
    const content = readFileSync(path.join(installDir, name), "utf8");
    assert.ok(!content.includes(root) && !content.includes(project));
  }
  const installed = (await client.rescanPlugins({ reloadPluginId: pluginId })).find((p) => p.id === pluginId);
  assert.equal(installed?.status, "loaded", installed?.error ?? undefined);
  const script = path.join(dataDir, "local.mjs");
  writeFileSync(script, `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const history = Array.from({ length: 300 }, (_, i) => ({
      id: "cold-" + i, sessionId: "cold-" + i, cwd: process.cwd(), title: "History " + i,
    }));
    const thread = { id: "test-thread", cwd: process.cwd(), name: null };
    const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      if (JSON.stringify(params)?.includes("cold-")) appendFileSync(${JSON.stringify(path.join(dataDir, "cold-reads"))}, method);
      let result = {};
      if (method === "initialize") result = {
        protocolVersion: 2, info: { name: "local", version: "1" },
        capabilities: { session: { prompt: {} } }, authMethods: [],
      };
      if (method === "session/list") result = { sessions: history };
      if (method === "session/new") result = { sessionId: "local-session", configOptions: [] };
      if (method === "session/prompt") result = { messageId: "msg" };
      if (method.endsWith("/list")) result.data = method === "thread/list" ? history : [];
      if (method === "thread/start" || method === "thread/read") result = { thread };
      if (method === "turn/start") result = { turn: { id: "first" } };
      send({ id, result });
      if (method === "session/prompt") {
        const update = update => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
        update({ sessionUpdate: "agent_message_chunk", messageId: "reply", content: { type: "text", text: "local reply" } });
        update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      }
      if (method === "turn/start") send({ method: "turn/completed",
        params: { threadId: thread.id, turn: { id: "first", status: "completed" } } });
    }
  `);
  const env = { HOME: dataDir, USERPROFILE: dataDir, CODEX_HOME: dataDir, CODEX_PATH: process.execPath };
  for (const agentId of ["local-acp", "amp", "codex"]) {
    const probe = await client.probeAgent(agentId, { customCommand: process.execPath, platform: "linux", env });
    assert.equal(probe.installed, true);
    const started = await client.startAgent({
      agentId, title: agentId, defaultCwd: dataDir, command: process.execPath, args: [script], env,
    }, 5000);
    const handler = client.createRemoteAapHandler(agentId);
    const { sessions } = await handler.getSessions({ summary_only: true }, {});
    assert.equal(sessions.filter(s => s.id.startsWith("cold-")).length, 300, agentId);
    assert.equal(started.supports_restart_check, true);
    assert.equal(await client.canRestartAgent(agentId, started.runtime_epoch + 1), false);
    assert.equal(await client.canRestartAgent(agentId, started.runtime_epoch), true);
    const reads = path.join(dataDir, "cold-reads");
    assert.equal(existsSync(reads) ? readFileSync(reads, "utf8") : "", "");
    const { session } = await handler.createSession({ cwd: dataDir }, {});
    const session_id = session.id;
    const sent = await handler.send({ session_id, client_msg_id: "local", parts: [{ type: "text", text: "hello" }] }, {});
    assert.equal(sent.outcome, "started");
    if (agentId === "codex") {
      for (const enabled of [true, false]) {
        const result = await client.updateAgentRuntime({ agentId, settings: { codex_desktop_bridge: enabled } });
        assert.equal(result.restart_required, enabled);
      }
    } else {
      await waitFor(async () => JSON.stringify(await handler.getSnapshot({ session_id }, {})).includes("local reply"), 3000);
    }
  }
  const prior = await client.startAgent({ agentId: "local-acp", title: "External", defaultCwd: dataDir });
  await worker.restart();
  const replacement = await client.startAgent({
    agentId: "local-acp", title: "External", defaultCwd: dataDir, command: process.execPath, args: [script], env,
  }, 5000);
  assert.ok(replacement.runtime_epoch > prior.runtime_epoch);
  assert.equal(await client.canRestartAgent("local-acp", prior.runtime_epoch), false);
  await assert.rejects(client.updateAgentRuntime({
    agentId: "local-acp", expectedEpoch: prior.runtime_epoch, settings: { mode: "stale" },
  }), /changed/);
  await client.stopAgent("local-acp", { expectedEpoch: prior.runtime_epoch });
  assert.equal(await client.canRestartAgent("local-acp", replacement.runtime_epoch), true);
  await client.startAgent({ agentId: "amp", title: "Amp", defaultCwd: dataDir, command: process.execPath, args: [script], env });
  uninstallPluginPackage({ dataDir, pluginId });
  await client.rescanPlugins({ removePluginId: pluginId });
  await assert.rejects(client.probeAgent("local-acp", { platform: "linux", env }));
  assert.ok((await client.createRemoteAapHandler("amp").getAgents({}, {})).agents.length);
});
