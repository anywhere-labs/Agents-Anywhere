import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RpcContext } from "meshcall";
import { AgentsService } from "../src/services/agents-service.js";

import { AapSessionEngine, type AapHandler, type Selection } from "@anywhere-labs/aap";
import type { CallerIdentity } from "../src/common/caller.js";
import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import { coldCapabilities } from "../src/runtime/agents/hub/hub-types.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";
import { createDeferred, waitFor } from "./_helpers/test-helpers.js";

const desktop: CallerIdentity = { kind: "local_client", surface: "local", clientPlatform: "desktop", clientId: "local:test" };
const phone: CallerIdentity = {
  kind: "remote_e2e_client", surface: "remote", role: "owner", clientPlatform: "ios",
  e2ePeerKey: "test", clientId: "e2e:test", tunnelId: "test", tunnelSealed: true,
};
const agents = ["codex", "antigravity", "dsh"];
const demand = Object.fromEntries(agents.map(id => [id, "demand"]));
function choice(id: string, ...values: string[]): Selection {
  return { id, role: id, label: id, kind: "single", value: values[0]!, options: values.map(value => ({ value, label: value })) };
}

function setup(t: test.TestContext, caller: CallerIdentity, policy = demand) {
  const dir = mkdtempSync(join(tmpdir(), "aa-models-"));
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const started: string[] = [];
  const attached: boolean[] = [];
  const drafts: unknown[] = [];
  const creates: unknown[] = [];
  const ready = createDeferred();
  const clock = { now: Date.now() };
  const catalog = AGENT_CATALOG.filter(a => agents.includes(a.id));
  for (const id of agents) stateDb.upsertAgentConfig(id, { enabled: true });
  const scenario = { fail: false, empty: false, offline: false };
  const hub = new MultiAgentAapHub({
    stateDb, cacheDb, dataDir: dir, catalog, tickIntervalMs: 0, resolveCaller: () => caller, now: () => clock.now,
    env: { AA_CONNECTOR_HOST_KIND: "desktop", AA_AGENT_STARTUP: JSON.stringify(policy) },
    probeBinary: async () => ({ path: "fixture" }), probeTool: async () => false,
    handlerFactory: async ({ spec, dshAutoStart }) => {
      started.push(spec.agentId);
      if (scenario.offline) throw new Error("offline fixture");
      attached.push(dshAutoStart === false);
      ready.resolve();
      const engine = new AapSessionEngine();
      const agent = { id: spec.agentId };
      const capabilities = coldCapabilities("fixture");
      const handler: Partial<AapHandler> = {
        getAgents: async () => ({ agents: [] }),
        watchAgents: (_, ctx) => engine.watchAgents(ctx.signal),
        getSessions: async () => ({ sessions: [] }),
        watchSessions: (_, ctx) => engine.watchSessions({}, ctx.signal),
        inspectContext: async p => {
          drafts.push(p.draft_selections);
          if (scenario.fail) throw new Error("fixture");
          return { agent, capabilities, commands: [], selections: scenario.empty ? [] : [
            choice("model", "first", "second"), choice("effort", "low", "high"), choice("permission", "ask", "full"),
          ] };
        },
        createSession: async p => {
          creates.push(p.selections);
          const stamp = new Date().toISOString();
          return { session: {
            id: "created", agent, cwd: dir, title: "created", status: "idle", created_at: stamp, updated_at: stamp,
            capabilities, commands: [], selections: [], actions: [],
          } };
        },
      };
      return { handler: handler as AapHandler, protocolVersion: null, close: async () => {}, onExit: () => () => {} };
    },
  });
  t.after(async () => {
    await hub.dispose();
    cacheDb.close();
    stateDb.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const service = new AgentsService({ hub, catalog, stateDb, cacheDb, resolveCaller: () => caller });
  return { hub, service, stateDb, started, attached, drafts, creates, ready, scenario, clock };
}

for (const caller of [desktop, phone]) {
  for (const agent of agents) {
    test(`${caller.clientPlatform}: load only ${agent} before sending`, async t => {
      const { hub, started, drafts, creates } = setup(t, caller);
      hub.start();
      await hub.enableAgentSoon(agent);
      await hub.refreshSessions({ force: true });
      const inspect = (draft_selections?: Record<string, string>) => hub.inspectContext({ agent, draft_selections }, {});
      const preview = await inspect();
      const button = preview.selections[0]!;
      assert.equal(button.role, "model");
      assert.equal(preview.selections.length, 1);
      assert.equal(hub.runtimeInfo(agent).sleeping, true);
      const descriptor = (await hub.getAgents({}, {})).agents.find(item => item.id === agent)!;
      assert.equal(descriptor.status, "ready");
      assert.equal(descriptor.capabilities.create_session.available, true);
      await inspect({ model: "stale" });
      assert.deepEqual(started, []);
      const load = { [button.id]: button.options![1]!.value };
      await assert.rejects(hub.createSession({ agent, selections: load }, {}), { code: "invalid_argument" });
      await assert.rejects(hub.setSelections({ session_id: agent + ":test", values: load }, {}), { code: "invalid_argument" });
      const [live] = await Promise.all([inspect(load), inspect(load)]);
      assert.deepEqual(live.selections.map(s => s.id), ["model", "effort"]);
      assert.deepEqual(drafts, [undefined, undefined]);
      // Desktop retains the transient choice. iOS prunes it before selecting the real model.
      const changed = await inspect({ ...(caller === phone ? {} : load), model: "second", effort: "high" });
      assert.deepEqual(changed.selections.map(s => s.value), ["second", "high"]);
      const values = Object.fromEntries(changed.selections.map(s => [s.id, s.value!]));
      await hub.createSession({ agent, selections: values }, {});
      assert.deepEqual(creates, [{ model: "second", effort: "high" }]);
      assert.deepEqual(started, [agent]);
      assert.equal((await inspect()).selections.at(-1)?.id, "permission");
      assert.equal((await inspect({ permission: "full" })).selections.at(-1)?.value, "full");
    });
  }
}

test("startup and refresh preserve the automatic agent and leave cached sessions dormant", async t => {
  const { hub, service, stateDb, started, ready } = setup(t, desktop, { ...demand, codex: "auto" });
  stateDb.upsertSessionMeta({ agentId: "dsh", id: "dsh:old", nativeSessionId: "old", title: "cached", cwd: tmpdir() });
  hub.start();
  await ready.promise;
  await service.refresh_sessions(undefined, {} as RpcContext);
  await service.refresh_sessions("dsh", {} as RpcContext);
  assert.equal((await hub.getSession({ session_id: "dsh:old" }, {})).session.title, "cached");
  assert.equal(hub.runtimeInfo("dsh").sleeping, true);
  assert.deepEqual(started, ["codex"]);
});

test("connect only survives retries and does not start the provider application", async t => {
  const { hub, attached, scenario } = setup(t, phone, { ...demand, dsh: "attach" });
  const inspect = (draft_selections?: Record<string, string>) => hub.inspectContext({ agent: "dsh", draft_selections }, {});
  let button = (await inspect()).selections[0]!;
  for (let i = 0; i < 2; i++) {
    scenario.fail = i === 0;
    scenario.empty = i === 1;
    const value = button.options![1]!.value;
    button = (await inspect({ [button.id]: value })).selections[0]!;
    assert.notEqual(button.options![1]!.value, value);
  }
  scenario.empty = false;
  const live = await inspect({ [button.id]: button.options![1]!.value });
  assert.equal(live.selections[0]?.id, "model");
  assert.deepEqual(attached, [true]);
});

test("a draft action cannot be replayed for another agent or by a shared client", async t => {
  const caller = { ...phone };
  const { hub, started } = setup(t, caller);
  const first = (await hub.inspectContext({ agent: "dsh" }, {})).selections[0]!;
  const draft_selections = { [first.id]: first.options![1]!.value };
  await assert.rejects(hub.inspectContext({ agent: "codex", draft_selections }, {}), { code: "invalid_argument" });
  const params = { agent: "dsh", draft_selections };
  await assert.rejects(hub.inspectContext(params, { signal: AbortSignal.abort() }), { code: "cancelled" });
  caller.role = "collaborator";
  assert.deepEqual((await hub.inspectContext({ agent: "dsh" }, {})).selections, []);
  await assert.rejects(hub.inspectContext(params, {}), { code: "invalid_argument" });
  assert.deepEqual(started, []);
});

test("creating directly with the idle pick starts only the selected agent", async t => {
  const { hub, started, creates } = setup(t, desktop);
  const agent = "codex";
  const [row] = (await hub.inspectContext({ agent }, {})).selections;
  await hub.createSession({ agent, selections: { [row!.id]: row!.value! } }, {});
  assert.deepEqual(started, [agent]);
  assert.deepEqual(creates, [{}]);
});

test("waking for a list does not restart an idle on-demand agent", async t => {
  const { hub, service, stateDb, started, clock } = setup(t, desktop);
  stateDb.updateSettings({ idleSleepSeconds: 60 });
  await hub.ensureStarted("codex");
  clock.now += 65_000;
  assert.equal(hub.idleTick(), true);
  await waitFor(() => hub.runtimeInfo("codex").status === "disabled");
  await service.refresh_sessions(undefined, {} as RpcContext);
  assert.equal(hub.runtimeInfo("codex").sleeping, true);
  await hub.ensureStarted("dsh");
  assert.deepEqual(started, ["codex", "dsh"]);
});

test("a passive collaborator draft does not retry an offline agent", async t => {
  const caller = { ...phone };
  const { hub, scenario, started } = setup(t, caller);
  scenario.offline = true;
  await assert.rejects(hub.ensureStarted("dsh"));
  assert.equal(hub.runtimeInfo("dsh").status, "error");
  caller.role = "collaborator";
  const result = await hub.inspectContext({ agent: "dsh", draft_selections: { model: "old" } }, {});
  assert.deepEqual(result.selections, []);
  assert.deepEqual(started, ["dsh"]);
});
