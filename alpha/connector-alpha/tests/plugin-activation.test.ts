import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { AapSessionEngine, cap } from "@anywhere-labs/aap";
import { AgyAgentAdapter } from "@anywhere-labs/aap-adapter-agy";
import { ClaudeAgentAdapter } from "@anywhere-labs/aap-adapter-claude";
import { PiAgentAdapter } from "@anywhere-labs/aap-adapter-pi";
import { Mesh, Router } from "meshcall";
import { AgentsClient } from "../generated/clients/agents.js";
import { ConnectorHost } from "../src/index.js";
import { createInProcessPluginBridge } from "../src/plugin-host/bridge.js";
import { createRestartCheck } from "../src/runtime/agents/drivers/restart-check.js";
import { AgentsProviderController } from "../src/services/agents/agents-provider-controller.js";
import { AgentServiceHubAccessor } from "../src/services/agents/hub-accessor.js";
import { makeTempDir, waitFor } from "./_helpers/test-helpers.js";

test("native plugins share the in-memory restart check and only revisit a known blocker until it clears", async (t) => {
  const engine = new AapSessionEngine();
  const now = new Date().toISOString();
  const no = cap(false, false);
  for (const id of ["one", "two"]) {
    engine.registerSession({
      id, agent: { id: "test" }, title: id, status: "idle", created_at: now, updated_at: now,
      commands: [], selections: [], actions: [], capabilities: {
        send: no, steer: no, queue: no, interrupt: no, rename: no, delete: no, fork: no,
        rewind: no, set_selections: no, run_command: no, input_image: no, input_audio: no, input_file: no,
      },
    });
  }
  const canRestart = createRestartCheck(engine);
  const lists = t.mock.method(engine, "listSessions");
  engine.upsertTimelineSlot("two", {
    id: "job", kind: "timeline", title: "Job", role: "subagent", status: "running", updated_at: now,
  });
  assert.equal(canRestart(), false);
  assert.equal(canRestart(), false);
  assert.equal(lists.mock.callCount(), 1);
  engine.setQueued("one", [{ id: "q", parts: [], created_at: now }]);
  engine.deleteSlot("two", "job");
  assert.equal(canRestart(), false, "a different session is queued");
  engine.setQueued("one", []);
  assert.equal(canRestart(), true);

  const dataDir = makeTempDir(t, "aa-native-restart-");
  const bridge = createInProcessPluginBridge({ dataDir, env: { HOME: dataDir, USERPROFILE: dataDir } });
  t.after(() => bridge.dispose());
  for (const [agentId, adapter] of [["claude", ClaudeAgentAdapter], ["pi", PiAgentAdapter], ["antigravity", AgyAgentAdapter]] as const) {
    t.mock.method(adapter, "connect", async () => ({ engine, async close() {} }));
    const started = await bridge.startAgent({ agentId, title: agentId, command: process.execPath, defaultCwd: dataDir });
    const check = () => bridge.canRestartAgent(agentId, started.runtimeEpoch);
    assert.equal(await check(), true, agentId);
    engine.setQueued("one", [{ id: "pending", parts: [], created_at: now }]);
    assert.equal(await check(), false, agentId);
    engine.setQueued("one", []);
    assert.equal(await check(), true, agentId);
    await bridge.stopAgent(agentId);
  }
});

async function startHost(t: test.TestContext, dataDir: string) {
  const host = new ConnectorHost({
    dataDir, skipLock: true, port: 0, mcpPort: 0, enablePresence: false,
    lanOptions: { disableMdns: true, allowPortFallback: true },
    hubOptions: { tickIntervalMs: 0 },
  });
  const ready = await host.start();
  const mesh = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
  t.after(async () => { await mesh.close(); await host.stop(); });
  return { host, agents: new AgentsClient(mesh, ready.local_tunnel.device_id) };
}

test("Worker pushes changed services before usage reads and retires only the affected live handle", async (t) => {
  const dir = makeTempDir(t, "aa-changing-services-");
  const ids = ["first", "second"];
  for (const id of ids) {
    const pkg = path.join(dir, "plugins", id);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, "aa-plugin.json"), JSON.stringify({ id, apiVersion: 1, entry: "index.mjs" }));
    writeFileSync(path.join(pkg, "index.mjs"), `
      import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";
      import { appendFileSync } from "node:fs";
      const id = ${JSON.stringify(id)};
      export default defineAgentPlugin(id, async ctx => {
        const local = ctx.isolate("source").isolate("account");
        let source, account, count = 0;
        await local.use(child => { source = child.provide("source", true); });
        const runtime = local.inject(["source"], child => {
          child.provide("agentRuntime", {
            async probe() { return { installed: true, program: id }; },
            async createRuntime() {
              return {
                handler: {
                  async getAgents() { return { agents: [] }; }, async getSessions() { return { sessions: [] }; },
                  async *watchAgents() {}, async *watchSessions() {},
                },
                onExit() { return () => {}; },
                async close() { appendFileSync(${JSON.stringify(dir)} + "/" + id, "x"); },
              };
            },
          });
        });
        const usage = local.inject(["account"], child => {
          child.provide("usage", { async readUsage() { return { available: true, plan: id + child.get("account") }; } });
        });
        await runtime;
        return {
          manifest: { id, name: id, protocol: "aap", platforms: ["linux", "macos", "windows"],
            actions: ["usage", "runtime"].map(id => ({id, label: id})) },
          actions: { async invoke(name) {
            if (name === "runtime") {
              if (source) { await source(); source = null; }
              else { source = local.provide("source", true); await runtime; }
            } else {
              if (account) { await account(); account = null; }
              else { account = local.provide("account", ++count); await usage; }
            }
            return { ok: true };
          } },
        };
      });
    `);
  }
  const { host, agents } = await startHost(t, dir);
  for (const id of ids) {
    await host.hub.enableAgent(id);
    await host.hub.ensureStarted(id);
  }
  const epoch = (id: string) => host.hub.runtimes.get(id)?.activeRuntimeEpoch;
  const first = epoch("first"), second = epoch("second");
  const catalog = t.mock.method(host.hub.pluginBridge, "listCatalog");
  for (const plan of ["first1", undefined, "first2"]) {
    await agents.invoke_agent_action("first", "usage");
    const result = await agents.subscription_usage("first", false);
    assert.equal(result.supported, !!plan);
    assert.equal(result.usage?.plan, plan);
    assert.equal((await agents.subscription_usage("second", true)).supported, false);
  }
  assert.equal(catalog.mock.callCount(), 0);
  await agents.invoke_agent_action("first", "runtime");
  await waitFor(() => host.hub.runtimeInfo("first").status !== "running", 3000);
  await assert.rejects(host.hub.ensureStarted("first"));
  assert.equal(readFileSync(path.join(dir, "first"), "utf8"), "x");
  assert.equal(existsSync(path.join(dir, "second")), false);
  await agents.invoke_agent_action("first", "runtime");
  await host.hub.ensureStarted("first");
  assert.notEqual(epoch("first"), first);
  assert.equal(epoch("second"), second);
  assert.equal(host.hub.runtimeInfo("second").status, "running");
});

async function localPlugin(t: test.TestContext, withHook = true) {
  const dir = makeTempDir(t, "aa-activation-");
  const pkg = path.join(dir, "plugins", "local");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(pkg, "aa-plugin.json"), JSON.stringify({ id: "local", apiVersion: 1, entry: "index.mjs" }));
  writeFileSync(path.join(pkg, "index.mjs"), `
      import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      const base = ${JSON.stringify(dir)} + "/";
      const record = name => appendFileSync(base + name, "1");
      const session = { id: "s", title: "Local", cwd: base, status: "idle", capabilities: {}, selections: [],
        commands: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString(), agent: { id: "local" } };
      export default defineAgentPlugin("local", () => ({
        manifest: {
          id: "local", name: "Local", protocol: "aap", platforms: ["macos", "linux", "windows"],
          settingsSchema: [
            { key: "mode", type: "text", label: "Mode", defaultValue: "default", activation: "restart" },
            { key: "fast", type: "boolean", label: "Fast", defaultValue: false, activation: "applied" },
            { key: "secret", type: "secret", label: "Token", activation: "next-session" },
            { key: "flag", type: "boolean", label: "Flag", defaultValue: false },
          ],
          actions: [{ id: "change", label: "Change" }],
        },
        agentRuntime: {
          async probe() { return { installed: true, program: "local" }; },
          async createRuntime() {
            record("started");
            return {
              handler: {
                async authenticate({ method_id }) {
                  return method_id === "pending" ? { status: "pending_external" } : { status: "authenticated" };
                },
                async getAgents() { return { agents: [] }; },
                async getSessions() {
                  const status = existsSync(base + "running") ? "running" :
                    existsSync(base + "approval") ? "waiting_interaction" : "idle";
                  return { sessions: [{...session, status}] };
                },
                async getSession({session_id}) { return { session: { ...session, id: session_id } }; },
                async getSlots() { record("hydrated"); throw Error("history must stay cold"); },
                async *watchAgents() {}, async *watchSessions() {},
                async send() {
                  record("sending");
                  while (!existsSync(base + "sent")) await delay(5);
                  return { outcome: "started", turn_id: "t" };
                },
              },
              async close() { record("closed"); }, onExit() { return () => {}; },
              canRestart() { record("checked"); return !existsSync(base + "busy"); },
            };
          },
        },
        auth: {
          async afterSignIn() { record("signed-in"); return "applied"; },
          async signOut() {
            if (existsSync(base + "reject")) return { ok: false, detail: "private-sign-out-error" };
            return existsSync(base + "hot") ? { ok: true, activation: "applied" } : { ok: true };
          },
        },
        ops: {
          installMethods: [{ id: "script", command: "echo installed", platforms: ["macos","linux","windows"] }],
          async checkUpdate() {
            return { supported: true, canUpdate: true, updateMethod: "native", updateCommand: "echo updated" };
          },
          async beforeUpdate() {
            return { stopRunning: existsSync(base + "must-stop") };
          },
          async afterInstall() { record("installed"); return "restart"; },
          async afterUpdate({ ok }) {
            if (ok) record("updated");
            return existsSync(base + "hot") ? "applied" : "restart";
          },
        },
        lifecycle: ${withHook} ? {
          async onSettingsChanged(handle, patch) {
            record("changes");
            if (patch.mode === "batch" || patch.mode === null) return;
            if (patch.secret === "private-failure") throw Error(patch.secret);
            if ("secret" in patch) return;
            if (patch.mode === "retry" && !existsSync(base + "retried")) {
              record("retried");
              throw Error("sensitive-config-value");
            }
            if (patch.mode === "slow") {
              record("entered");
              while (!existsSync(base + "release")) await delay(5);
              record("finished");
              return "restart";
            }
            if (patch.mode === "after" && !existsSync(base + "finished")) throw Error("writes overlapped");
            if (patch.mode === "legacy-failure") return { ok: false };
            if ("flag" in patch) return patch.flag ? "restart" : "unchanged";
            return patch.mode === "later" ? "next-session" : "applied";
          },
        } : undefined,
        actions: { async invoke() { return { ok: true, restartRequired: true }; } },
        configDriver: {
          supportedFormats: ["openai-responses"],
          async inspect() { return { agent_id: "local", mode: "unconfigured" }; },
          async diff(input) {
            if (input.api_key) throw Error(input.api_key);
            return { agent_id: "local", would_change: true };
          },
          async apply({ default_model }) {
            record("config-applied");
            return { agent_id: "local", applied: true, activation: default_model };
          },
          async restore() {
            record("config-restored");
            return { agent_id: "local", restored: true, activation: "applied" };
          },
        },
        mcpDriver: {
          supportedTransports: ["stdio"], supportedScopes: ["user", "project"],
          async list() { return []; },
          async diff(servers) {
            return servers[0]?.id === "drift" ? [] : servers.map(s => ({ serverId: s.id, action: "add" }));
          },
          async apply(servers, { scope, cwd }) {
            writeFileSync((cwd || base) + "/" + scope + ".json", JSON.stringify(servers), { mode: 0o600 });
            return { ok: true, changed: servers.length, activation: "restart" };
          },
          async remove(id, { scope, cwd }) {
            if (id === "error") return { ok: false };
            if (id === "throw") throw new Error("private-mcp-error");
            if (id === "slow") {
              record("removing");
              while (!existsSync(base + "removed")) await delay(5);
              return { ok: true, activation: "restart" };
            }
            writeFileSync((cwd || base) + "/" + scope + ".json", "[]");
            return { ok: true, activation: "applied" };
          },
        },
      }));
  `);
  const { host, agents } = await startHost(t, dir);
  const file = (name: string) => path.join(dir, name);
  const count = (name: string) => existsSync(file(name)) ? readFileSync(file(name)).length : 0;
  return { host, agents, dir, file, count };
}

test("auth, installation and update completion use real Worker results and safe stops", async (t) => {
  const { host, agents, file, count } = await localPlugin(t);
  const pending = () => host.hub.runtimeInfo("local").restart_required;
  await host.hub.enableAgent("local");
  await host.hub.ensureStarted("local");
  writeFileSync(file("reject"), "");
  await assert.rejects(agents.sign_out("local"), (error: Error) => !error.message.includes("private-sign-out-error"));
  assert.equal(pending(), false);
  unlinkSync(file("reject"));
  writeFileSync(file("busy"), "");
  assert.equal((await agents.sign_out("local")).restarted, false);
  assert.equal(pending(), true);
  await agents.sign_in("local", "pending");
  assert.equal(count("signed-in"), 0);
  assert.equal(pending(), true);
  await agents.sign_in("local", "ok");
  assert.equal(count("signed-in"), 1);
  assert.equal(pending(), false);
  assert.equal((await agents.update("local")).restarted, false);
  assert.equal(pending(), true);
  writeFileSync(file("must-stop"), "");
  await assert.rejects(agents.update("local"));
  assert.equal(count("updated"), 1);
  assert.equal(count("closed"), 0);
  await agents.invoke_agent_action("local", "change");
  assert.equal(pending(), true);
  await assert.rejects(agents.update("local"), "explicit update still requires a safe stop");
  unlinkSync(file("busy"));
  assert.equal((await agents.update("local")).restarted, true, "an explicit swap may proceed with manual changes pending");
  assert.equal(count("closed"), 1);
  unlinkSync(file("must-stop"));
  assert.equal((await agents.install("local", "script")).state, "succeeded");
  assert.equal(count("installed"), 1);
  assert.equal(count("closed"), 1, "install may mark pending but never auto-restarts");
  assert.equal(pending(), true);
  writeFileSync(file("hot"), "");
  assert.equal((await agents.update("local")).restarted, false);
  assert.equal(pending(), false);
  assert.equal((await agents.sign_out("local")).restarted, false);
  assert.equal(count("closed"), 1);
  unlinkSync(file("hot"));
  assert.equal((await agents.sign_out("local")).restarted, true);
  assert.equal(count("closed"), 2);
});

test("schema without a hook cannot confirm hot application or override other fields", async (t) => {
  const { host, agents } = await localPlugin(t, false);
  await host.hub.enableAgent("local");
  await host.hub.ensureStarted("local");
  const result = await agents.update_settings(
    "local", undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { fast: true, secret: "token", mode: "batch" },
  );
  const fields = result.settings.settings_status;
  assert.deepEqual(fields?.fast, { saved: true, status: "unknown" });
  assert.deepEqual(fields?.secret, { saved: true, status: "next-session" });
  assert.deepEqual(fields?.mode, { saved: true, status: "restart", effective_value: "default" });
  assert.equal(result.restart_required, true);
});

test("legacy void results only mark keys declaring a restart", async (t) => {
  const { host, agents } = await localPlugin(t);
  await host.hub.enableAgent("local");
  await host.hub.ensureStarted("local");
  const save = (patch: Record<string, unknown>) => agents.update_settings(
    "local", undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, patch);
  const { settings } = await save({ flag: true, mode: "batch", fast: true });
  assert.equal(settings.settings_status?.mode?.status, "restart");
  assert.deepEqual(settings.settings_status?.flag, { saved: true, status: "unknown" });
  assert.deepEqual(settings.settings_status?.fast, { saved: true, status: "applied", effective_value: true });
  assert.equal((await save({ mode: null })).restart_required, false);
});

test("real settings status honors schema, hook overrides, generations and secret failures", async (t) => {
  const { host, agents } = await localPlugin(t);
  const save = (patch: Record<string, unknown>) => agents.update_settings(
    "local", undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, patch);
  assert.deepEqual((await save({ mode: "initial" })).settings.settings_status?.mode, {
    saved: true, status: "not-running",
  });
  await host.hub.enableAgent("local");
  await host.hub.ensureStarted("local");
  const hot = await save({ mode: "overridden" });
  assert.deepEqual(hot.settings.settings_status?.mode, {
    saved: true, status: "applied", effective_value: "overridden",
  });
  await assert.rejects(save({ secret: "private-failure" }), (error: Error) =>
    !JSON.stringify(error).includes("private-failure") && !error.message.includes("private-failure"));
  const failed = await agents.get_settings("local");
  assert.deepEqual(failed.settings_status?.secret, { saved: true, status: "failed", retryable: true });
  assert.equal(JSON.stringify(failed).includes("private-failure"), false);
  const saved = await save({ secret: "second-private-value" });
  assert.deepEqual(saved.settings.settings_status?.secret, { saved: true, status: "next-session" });
  assert.deepEqual(saved.settings.settings_status?.mode, hot.settings.settings_status?.mode);
  await save({ flag: true });
  await host.hub.restartAgent("local");
  const next = await agents.get_settings("local");
  assert.deepEqual(next.settings_status?.secret, { saved: true, status: "applied" });
  assert.deepEqual(next.settings_status?.flag, { saved: true, status: "applied", effective_value: true });
  assert.equal(JSON.stringify(next).includes("second-private-value"), false);
});

test("a later launch edit can permit a safe restart without overriding other manual changes", async (t) => {
  const { host, agents, count } = await localPlugin(t);
  await host.hub.enableAgent("local");
  await host.hub.ensureStarted("local");
  const save = (value: string, auto: boolean) =>
    agents.update_settings("local", undefined, undefined, undefined, { TEST_ENV: value }, undefined, auto);
  assert.equal((await save("one", false)).restart_required, true);
  assert.equal(count("closed"), 0);
  assert.equal((await save("two", true)).restarted, true);
  assert.equal(count("closed"), 1);
  await agents.invoke_agent_action("local", "change");
  await save("three", false);
  const manual = await save("four", true);
  assert.equal(manual.restarted, false);
  assert.equal(manual.restart_required, true);
  assert.equal(count("closed"), 1);
});

test("Worker to Hub: retry, dedup, MCP scope, pending actions and no restart during send or background work",
  { timeout: 30000 }, async (t) => {
    const { host, agents, file, count, dir } = await localPlugin(t);
    const update = (patch: Record<string, unknown>, auto = false) =>
      agents.update_settings("local", undefined, undefined, undefined, undefined, undefined, auto,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, patch);
    const pending = () => host.hub.runtimeInfo("local").restart_required;
    await update({ mode: "initial" }, true);
    assert.equal(count("started"), 0);
    await host.hub.enableAgent("local");
    await host.hub.ensureStarted("local");
    await assert.rejects(update({ mode: "retry" }), (e: Error) => {
      assert.match(e.message, /saved/);
      assert.doesNotMatch(e.message, /sensitive-config-value/);
      return true;
    });
    assert.equal((await agents.get_settings("local")).settings_values?.mode, "retry");
    await update({ mode: "retry" });
    await update({ mode: "retry" });
    assert.equal(count("changes"), 2);
    await assert.rejects(update({ mode: "legacy-failure" }), /saved/);
    assert.equal((await update({ mode: "later" }, true)).restart_required, false);
    assert.equal((await update({ flag: true })).restart_required, true);
    assert.equal((await update({ flag: null })).restart_required, false);

    const server = { id: "shared", transport: "stdio", enabled: true, command: "unused" } as const;
    await assert.rejects(host.hub.updateAgentMcp("local", { scope: "user" }, { remove: "throw" }),
      (err: Error) => !err.message.includes("private-mcp-error"));
    for (const scope of ["project", "user"] as const) {
      await host.hub.updateAgentMcp("local", { scope, cwd: dir }, { servers: [server] });
      assert.deepEqual(JSON.parse(readFileSync(file(scope + ".json"), "utf8")), [server]);
    }
    await assert.rejects(host.hub.updateAgentMcp("local", { scope: "user" }, { remove: "error" }));
    await host.hub.updateAgentMcp("local", { scope: "project", cwd: dir }, { remove: "shared" });
    assert.equal(pending(), true);
    await host.hub.updateAgentMcp("local", { scope: "user" }, { remove: "shared" });
    assert.equal(pending(), false);

    await waitFor(() => host.hub.runtimes.get("local")?.childSessions.has("s"), 3000);
    for (const status of ["running", "approval"]) {
      writeFileSync(file(status), "1");
      await host.hub.refreshSessions({ agentId: "local", force: true });
      assert.equal((await update({ flag: true }, true)).restart_required, true);
      assert.equal(count("checked"), 0);
      assert.equal(count("closed"), 0);
      assert.equal((await update({ flag: null })).restart_required, false);
      unlinkSync(file(status));
    }
    await host.hub.refreshSessions({ agentId: "local", force: true });
    const send = host.hub.send({ session_id: "local:unlisted", client_msg_id: "one", parts: [{ type: "text", text: "test" }] }, {});
    await waitFor(() => count("sending"), 3000);
    try {
      assert.equal(host.hub.runtimes.get("local")?.childSessions.has("unlisted"), false);
      assert.equal((await update({ flag: true }, true)).restart_required, true);
      assert.equal(count("checked"), 0);
      assert.equal(count("closed"), 0);
    } finally {
      writeFileSync(file("busy"), "yes");
      writeFileSync(file("sent"), "yes");
      await send;
    }
    host.hub.refreshTick();
    await waitFor(() => count("checked"), 3000);
    assert.equal(count("closed"), 0);
    unlinkSync(file("busy"));
    await waitFor(() => { host.hub.refreshTick(); return count("started") === 2 && !pending(); }, 3000);
    assert.equal(count("closed"), 1);
    assert.equal(count("hydrated"), 0);
    const first = update({ mode: "slow" });
    await waitFor(() => count("entered"), 3000);
    const second = update({ mode: "after" });
    writeFileSync(file("release"), "1");
    assert.equal((await first).restart_required, true);
    assert.equal((await second).restart_required, false);
    assert.equal((await agents.get_settings("local")).settings_values?.mode, "after");

    const action = await agents.invoke_agent_action("local", "change");
    assert.equal(action.restart_required, true);
    assert.equal(pending(), true);
    await update({ mode: "live" }, true);
    assert.equal(count("closed"), 1);

    const removing = host.hub.updateAgentMcp("local", { scope: "user" }, { remove: "slow" });
    await waitFor(() => count("removing"), 3000);
    await host.hub.restartAgent("local");
    writeFileSync(file("removed"), "1");
    await assert.rejects(removing, /changed/);
    assert.equal(pending(), false, "late result cannot tag the replacement");
  });

test("plugin-only configuration and MCP writes are bound to the runtime that started the operation",
  { timeout: 30000 }, async (t) => {
    const { host, file, count } = await localPlugin(t);
    const pending = () => host.hub.runtimeInfo("local").restart_required;
    const server = { id: "shared", transport: "stdio", enabled: true, command: "unused" } as const;
    await host.hub.enableAgent("local");
    await host.hub.ensureStarted("local");
    const drift = await host.hub.updateAgentMcp("local", { scope: "user" }, { servers: [{ ...server, id: "drift" }] });
    assert.equal(drift.restart_required, true, "actual restart wins over empty diff");
    await host.hub.updateAgentMcp("local", { scope: "user" }, { remove: "drift" });
    assert.equal(pending(), true, "a single remove cannot resolve an unattributed scope change");
    await host.hub.restartAgent("local");
    assert.equal(pending(), false);

    const { hub, stateDb, cacheDb } = host;
    const bridge = hub.pluginBridge;
    const providers = new AgentsProviderController({
      hub, stateDb, cacheDb, getBridge: () => bridge,
      hubAccess: new AgentServiceHubAccessor({ hub, stateDb, platform: "linux" }),
      invalidateUsage() {}, requireKnown() {},
    });
    // The plugin is the only config implementation. No host-side AgentConfigEngine.
    assert.equal((await providers.listAgentConfigs(["local"])).configs[0]?.agent_id, "local");
    assert.equal((await providers.inspectAgentConfig("local")).mode, "unconfigured");
    assert.equal((await providers.diffAgentConfig("local", {})).would_change, true);
    await assert.rejects(providers.diffAgentConfig("local", { api_key: "sensitive-preview" }), (error: Error) => {
      assert.doesNotMatch(error.message + JSON.stringify(error), /sensitive-preview/);
      return true;
    });
    const apply = (default_model: string) => providers.applyAgentConfig("local", { default_model }, false);
    assert.equal((await apply("restart")).restart_required, true);
    assert.equal((await apply("unchanged")).restart_required, true);
    assert.equal((await apply("next-session")).restart_required, false);
    assert.equal((await apply("restart")).restart_required, true);
    assert.equal((await providers.restoreAgentConfig("local", false)).restart_required, false);

    // Replace the runtime after preview but before the write arrives in the Worker.
    const expectedEpoch = hub.runtimes.get("local")!.activeRuntimeEpoch!;
    const preview = bridge.diffMcp.bind(bridge);
    t.mock.method(bridge, "diffMcp", async (...args: Parameters<typeof preview>) => {
      const result = await preview(...args);
      await hub.restartAgent("local");
      return result;
    });
    await assert.rejects(hub.updateAgentMcp("local", { scope: "user" }, { servers: [server] }), /changed before write/);
    await assert.rejects(bridge.removeMcp("local", "shared", "user", { expectedEpoch }), /changed before write/);
    await assert.rejects(bridge.applyConfig("local", {}, {}, expectedEpoch), /changed before write/);
    await assert.rejects(bridge.restoreConfig("local", {}, null), /changed before write/);
    await assert.rejects(bridge.invokeAction("local", "change", { expectedEpoch }), /changed before write/);
    assert.equal(count("config-applied"), 4);
    assert.equal(count("config-restored"), 1);
    assert.equal(readFileSync(file("user.json"), "utf8"), "[]", "an obsolete request cannot write through a new handle");
  });

test("live Codex settings and provider apply, edit, no-op and restore through real controllers", { timeout: 30000 }, async (t) => {
  const dir = makeTempDir(t, "aa-activation-codex-");
  const { host, agents } = await startHost(t, dir);
  const script = path.join(dir, "server.mjs");
  const config = path.join(dir, "config.toml");
  writeFileSync(config, 'model = "original"\n');
  writeFileSync(script, `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({input: process.stdin})) {
      const { id, method } = JSON.parse(line);
      if (id !== undefined) console.log(JSON.stringify({ id, result: method.endsWith("/list") ? { data: [] } : {} }));
    }
  `);
  host.stateDb.upsertAgentConfig("codex", {
    command: process.execPath, args: [script], env: { CODEX_PATH: process.execPath, CODEX_HOME: dir, HOME: dir },
  });
  await host.hub.enableAgent("codex");
  await host.hub.ensureStarted("codex");
  const toggle = (flag: boolean | null) => agents.update_settings("codex", undefined, undefined, undefined, undefined,
    undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, flag);
  const updates = t.mock.method(host.hub.pluginBridge, "updateAgentRuntime");
  const title = await agents.update_settings("codex", undefined, undefined, undefined, undefined, undefined,
    false, undefined, undefined, false, undefined, undefined, undefined, true);
  assert.equal(title.restart_required, true);
  assert.equal(title.settings.auto_title, false);
  const mixed = updates.mock.calls.map(call => call.arguments[0]).find(update => update.settings?.codex_desktop_bridge);
  assert.deepEqual(mixed?.settings, { codex_desktop_bridge: true });
  assert.equal(mixed?.hintsPatch?.autoTitleEnabled, false);
  updates.mock.restore();
  assert.equal((await toggle(false)).restart_required, false);
  const url = "https://example.invalid/v1";
  const apply = () => agents.apply_agent_config("codex", undefined, "Test", url, "test-only", "openai-responses",
    undefined, [{ id: "gpt-5" }], "gpt-5", undefined, undefined, undefined, false);
  assert.equal((await apply()).restart_required, true);
  assert.match(readFileSync(config, "utf8"), /example.invalid/);
  await toggle(true);
  assert.equal((await toggle(null)).restart_required, true, "model is still pending");
  await host.hub.restartAgent("codex");
  assert.equal((await apply()).restart_required, false);
  assert.equal((await agents.restore_agent_config("codex", false)).restart_required, true);
  assert.match(readFileSync(config, "utf8"), /original/);
  const provider = await agents.save_provider("codex", undefined, "Test", url, "test-only", "gpt-5", "openai-responses");
  await agents.switch_provider("codex", provider.id, false);
  assert.match(readFileSync(config, "utf8"), /example.invalid/);
  await host.hub.restartAgent("codex");
  const epoch = () => host.hub.runtimes.get("codex")?.activeRuntimeEpoch;
  const before = epoch();
  await agents.save_provider("codex", provider.id, "Test", url, undefined, "gpt-5", "openai-responses");
  assert.equal(epoch(), before);
  const check = t.mock.method(host.hub.pluginBridge, "canRestartAgent", async () => false);
  await agents.save_provider("codex", provider.id, "Test", url, undefined, "gpt-5.1", "openai-responses");
  assert.equal(check.mock.callCount(), 1);
  assert.equal(host.hub.runtimeInfo("codex").restart_required, true);
  assert.equal(epoch(), before);
  check.mock.restore();
  await waitFor(() => {
    host.hub.refreshTick();
    return host.hub.runtimeInfo("codex").status === "running" && epoch() !== before;
  }, 3000);
  assert.match(readFileSync(config, "utf8"), /gpt-5.1/);
  assert.notEqual(epoch(), before);
  assert.equal(host.hub.runtimeInfo("codex").status, "running");

  // Exercise the legacy RPC and controller without touching a desktop service.
  const current = epoch();
  const action = t.mock.method(host.hub.pluginBridge, "invokeAction", async () => ({
    ok: true, restartRequired: true,
    data: { restored: true, status: {
      enabled: true, bridge_available: false, bridge_running: false, config_patched: false,
      config_path: config, has_backup: false, stale_backup: false, last_error: null,
    } },
  }));
  assert.equal((await agents.restore_codex_desktop_config()).restored, true);
  assert.deepEqual(action.mock.calls[0]?.arguments.slice(0, 2), ["codex", "restore_codex_desktop_config"]);
  assert.equal(host.hub.runtimeInfo("codex").restart_required, true);
  assert.equal(epoch(), current);
});
