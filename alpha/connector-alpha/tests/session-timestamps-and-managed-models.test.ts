import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";
import { LocalRouter, Mesh } from "meshcall";

import type { CallerIdentity } from "../src/common/caller.js";
import { AGENT_CATALOG, type ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import { createRestartCheck } from "../src/runtime/agents/drivers/restart-check.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { AgentsService } from "../src/services/agents-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { LogStore } from "../src/storage/log-store.js";
import { StateDb } from "../src/storage/state-db.js";

const PHONE: CallerIdentity = {
  surface: "remote",
  kind: "remote_e2e_client",
  clientId: "e2e:phone-key",
  label: "Phone",
  e2ePeerKey: "phone-key",
};

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const probeOnly =
  (installed: Record<string, string>): ProbeBinary =>
  async (programs) => {
    const hit = programs.map((p) => installed[p]).find(Boolean);
    return { path: hit, version: hit ? "1.0.0" : null };
  };

test("stateDb and MultiAgentAapHub preserve historical ACP updatedAt and self-heal boot-stamped rows", async (t) => {
  const dir = makeTempDir(t, "aa-ts-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const logStore = new LogStore(dir);
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const historical = "2026-12-09T18:37:55.347Z";
  const bootStamp = "2026-12-14T12:17:58.998Z";

  // 1. Direct StateDb insert & update self-healing when createdAt is newer than updatedAt
  const inserted = stateDb.upsertSessionMeta({
    id: "pi:direct-1",
    nativeSessionId: "direct-1",
    agentId: "pi",
    cwd: "/tmp/proj",
    title: "Old chat",
    createdAt: bootStamp,
    updatedAt: historical,
  });
  assert.equal(inserted.updated_at, historical);
  assert.equal(inserted.created_at, historical);

  // Simulate an existing DB row previously corrupted to bootStamp
  stateDb.upsertSessionMeta({
    id: "pi:corrupted-1",
    nativeSessionId: "corrupted-1",
    agentId: "pi",
    cwd: "/tmp/proj",
    title: "Corrupted old chat",
    createdAt: bootStamp,
    updatedAt: bootStamp,
  });
  const healed = stateDb.upsertSessionMeta({
    id: "pi:corrupted-1",
    nativeSessionId: "corrupted-1",
    agentId: "pi",
    cwd: "/tmp/proj",
    title: "Corrupted old chat",
    createdAt: historical,
    updatedAt: historical,
  });
  assert.equal(healed.updated_at, historical);
  assert.equal(healed.created_at, historical);

  // 2. End-to-end through AcpAgentAdapter + MultiAgentAapHub with an ACP agent omitting createdAt
  stateDb.upsertSessionMeta({
    id: "pi:hist-existing",
    nativeSessionId: "hist-existing",
    agentId: "pi",
    cwd: "/tmp/proj",
    title: "Existing old Pi chat",
    createdAt: "2026-12-06T22:13:34.469Z",
    updatedAt: bootStamp,
  });

  const factory: AgentHandlerFactory = async ({ spec }) => {
    const clientToAgent = new PassThrough();
    const agentToClient = new PassThrough();
    const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
    const agentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
    agentConn.onRequest(async (method) => {
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "pi-acp", version: "1.0.0" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
          };
        case "session/list":
          return {
            sessions: [
              { sessionId: "hist-existing", cwd: "/tmp/proj", title: "Existing old Pi chat", updatedAt: historical },
              { sessionId: "hist-fresh", cwd: "/tmp/proj", title: "Freshly discovered Pi chat", updatedAt: historical },
            ],
          };
        default:
          return {};
      }
    });
    const handler = await AcpAgentAdapter.connect(adapterConn, { agentId: spec.agentId, probeSettleMs: 0 });
    return {
      handler,
      close: async () => {
        await handler.close();
        agentConn.close();
        clientToAgent.end();
        agentToClient.end();
      },
      onExit: (cb) => adapterConn.onClose(() => cb("mock agent exited")),
    };
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    logStore,
    dataDir: dir,
    handlerFactory: factory,
    probeBinary: probeOnly({ "pi-acp": "/bin/pi-acp", pi: "/bin/pi" }),
    now: () => Date.parse(bootStamp),
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
  });
  t.after(() => hub.dispose());

  await hub.enableAgent("pi");
  const { sessions } = await hub.getSessions({ agent: "pi" }, {});

  const existingView = sessions.find((s) => s.id === "pi:hist-existing");
  assert.ok(existingView);
  assert.equal(existingView.updated_at, historical);
  assert.equal(stateDb.getSessionMeta("pi:hist-existing")?.updated_at, historical);
  assert.equal(stateDb.getSessionMeta("pi:hist-existing")?.created_at, "2026-12-06T22:13:34.469Z");

  const freshView = sessions.find((s) => s.id === "pi:hist-fresh");
  assert.ok(freshView);
  assert.equal(freshView.updated_at, historical);
  assert.equal(freshView.created_at, historical);
  assert.equal(stateDb.getSessionMeta("pi:hist-fresh")?.updated_at, historical);
});

test("MiniMax managed provider clears stale last_session_config, ignores official model overrides, and prioritizes managed models", async (t) => {
  const dir = makeTempDir(t, "aa-mm-");
  const ccDir = path.join(dir, ".cc-switch");
  const minimaxConfigPath = path.join(dir, ".minimax", "config.yaml");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const logStore = new LogStore(dir);
  const ccSwitch = new CcSwitchStore(ccDir, { homeDir: dir, minimaxConfigPath, tombstoneMs: 0 });
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  // Save and activate a Tokens Anywhere custom provider for MiniMax Code
  const saved = ccSwitch.save("minimax", {
    name: "Tokens Anywhere",
    baseUrl: "https://tokens-anywhere.com",
    apiKey: "sk-test-token",
    apiFormat: "anthropic-messages",
    model: "MiniMax-M3",
    models: ["MiniMax-M3", "MiniMax-M2.7"],
  });
  ccSwitch.switch("minimax", saved.id);
  assert.equal(ccSwitch.activeManagedModelPrefix("minimax"), "custom_provider:aa-active/");

  // Simulate a stale remembered model left over from before switching to Tokens Anywhere
  stateDb.setLastSessionConfig("minimax", {
    model: "minimax/MiniMax-M4",
    thinkingEffort: "high",
  });

  const setConfigCalls: Array<{ configId: string; value: string }> = [];
  let spawnCount = 0;

  const factory: AgentHandlerFactory = async ({ spec }) => {
    spawnCount++;
    const clientToAgent = new PassThrough();
    const agentToClient = new PassThrough();
    const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
    const agentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
    let currentModel = "custom_provider:aa-active/MiniMax-M3";
    let currentEffort = "default";
    let nextId = 1;
    const configOptions = () => [
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: currentModel,
        options: [
          { value: "minimax/MiniMax-M4", name: "MiniMax-M4" },
          { value: "minimax/MiniMax-M2.7", name: "MiniMax-M2.7" },
          { value: "custom_provider:aa-active/MiniMax-M3", name: "Tokens Anywhere / MiniMax-M3" },
          { value: "custom_provider:aa-active/MiniMax-M2.7", name: "Tokens Anywhere / MiniMax-M2.7" },
        ],
      },
      {
        id: "thinkingEffort",
        name: "Thinking",
        category: "thought_level",
        currentValue: currentEffort,
        options: [
          { value: "default", name: "Default" },
          { value: "high", name: "High" },
        ],
      },
    ];
    agentConn.onRequest(async (method, rawParams) => {
      const params = (rawParams ?? {}) as Record<string, unknown>;
      switch (method) {
        case "initialize":
          return {
            protocolVersion: 1,
            agentInfo: { name: "minimax-code", version: "0.8.8" },
            agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, delete: {} } },
          };
        case "session/list":
          return { sessions: [] };
        case "session/new":
          currentModel = "custom_provider:aa-active/MiniMax-M3";
          currentEffort = "default";
          return { sessionId: `mvs_${nextId++}`, configOptions: configOptions() };
        case "session/set_config_option":
          setConfigCalls.push({ configId: String(params.configId), value: String(params.value) });
          if (params.configId === "model") currentModel = String(params.value);
          if (params.configId === "thinkingEffort") currentEffort = String(params.value);
          return { configOptions: configOptions() };
        case "session/delete":
          return {};
        default:
          return {};
      }
    });
    const handler = await AcpAgentAdapter.connect(adapterConn, { agentId: spec.agentId, probeSettleMs: 0 });
    return {
      handler,
      canRestart: createRestartCheck(handler.engine),
      close: async () => {
        await handler.close();
        agentConn.close();
        clientToAgent.end();
        agentToClient.end();
      },
      onExit: (cb) => adapterConn.onClose(() => cb("mock agent exited")),
    };
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    logStore,
    ccSwitch,
    dataDir: dir,
    handlerFactory: factory,
    probeBinary: probeOnly({ mcode: "/bin/mcode" }),
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
  });
  t.after(() => hub.dispose());

  await hub.enableAgent("minimax");

  // 1. inspectContext ignores stale `minimax/MiniMax-M4`, keeps active `custom_provider:aa-active/MiniMax-M3`,
  //    still applies compatible non-model prefs (`thinkingEffort: "high"`), and prioritizes managed options first.
  const inspected = await hub.inspectContext({ agent: "minimax", cwd: dir }, {});
  const modelSel = inspected.selections.find((s) => s.id === "model");
  assert.ok(modelSel && modelSel.kind === "single" && modelSel.options);
  assert.equal(modelSel.value, "custom_provider:aa-active/MiniMax-M3");
  assert.deepEqual(
    modelSel.options.map((o) => o.value),
    [
      "custom_provider:aa-active/MiniMax-M3",
      "custom_provider:aa-active/MiniMax-M2.7",
      "minimax/MiniMax-M4",
      "minimax/MiniMax-M2.7",
    ],
  );
  const effortSel = inspected.selections.find((s) => s.id === "thinkingEffort");
  assert.equal(effortSel?.value, "high");

  // 2. createSession does NOT call set_config_option(model = "minimax/MiniMax-M4")
  setConfigCalls.length = 0;
  const created = await hub.createSession({ agent: "minimax", cwd: dir }, {});
  assert.equal(
    setConfigCalls.some((c) => c.configId === "model" && c.value === "minimax/MiniMax-M4"),
    false,
    "stale official model must never override active managed custom provider",
  );
  const createdModel = created.session.selections.find((s) => s.id === "model");
  assert.ok(createdModel && createdModel.kind === "single" && createdModel.options);
  assert.equal(createdModel.value, "custom_provider:aa-active/MiniMax-M3");
  assert.equal(createdModel.options[0]?.value, "custom_provider:aa-active/MiniMax-M3");

  // 3. AgentsService.save_provider (editing active provider) & switch_provider clear last_session_config
  //    and restart running MiniMax process so updated YAML takes effect immediately.
  const instanceId = "dev-mm-1";
  const service = new AgentsService({
    hub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch,
    resolveCaller: () => PHONE,
  });
  const router = await LocalRouter.start({ port: 0 });
  const serving = await new Mesh(router)
    .mount(service, { instanceId, accessLog: false, strict: true })
    .startServing({ instanceId, accessLog: false, strict: true });
  const clientMesh = await Mesh.connect(router);
  t.after(async () => {
    await clientMesh[Symbol.asyncDispose]();
    await serving[Symbol.asyncDispose]();
    await router[Symbol.asyncDispose]();
  });

  stateDb.setLastSessionConfig("minimax", { model: "custom_provider:aa-active/MiniMax-M2.7" });
  const spawnsBeforeEdit = spawnCount;
  await clientMesh.unary("aa.v3.Agents", "save_provider", {
    agent_id: "minimax",
    provider_id: saved.id,
    name: "Tokens Anywhere Updated",
    base_url: "https://tokens-anywhere.com",
    api_format: "anthropic-messages",
    model: "MiniMax-M3",
    models: ["MiniMax-M3"],
  }, { instance: instanceId });
  assert.equal(stateDb.getLastSessionConfig("minimax"), null);
  assert.ok(spawnCount > spawnsBeforeEdit, "editing the active provider restarts the running process");

  stateDb.setLastSessionConfig("minimax", { model: "custom_provider:aa-active/MiniMax-M3" });
  await clientMesh.unary("aa.v3.Agents", "switch_provider", {
    agent_id: "minimax",
    provider_id: null,
    restart_if_running: true,
  }, { instance: instanceId });
  assert.equal(stateDb.getLastSessionConfig("minimax"), null);
  assert.equal(ccSwitch.activeManagedModelPrefix("minimax"), undefined);
});
