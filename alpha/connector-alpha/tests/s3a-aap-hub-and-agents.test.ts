import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { enableStrictMode, makeTempDir } from "./_helpers/test-helpers.js";

import { AapError, connectStdio, serveStdio, type AapHandler, type CallOptions, type Snapshot, type WatchEvent } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection, JsonRpcRemoteError } from "@anywhere-labs/aap-adapter-acp";
import { LocalRouter, Mesh, MeshCallError, contractWarnings, renderContract } from "meshcall";

import { runWithCaller, type CallerIdentity } from "../src/common/caller.js";
import { connectMeshCall, createAapMeshServices } from "../src/contracts/timeline-types.js";
import { AGENT_CATALOG, resolveAgentLaunchSpec, type ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import {
  createDefaultAgentHandlerFactory,
  resolveClaudeExecutableForSpec,
  type AgentHandlerFactory,
} from "../src/runtime/agents/agent-process.js";
import { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { SideQuestionError, type SideQuestionLaunch } from "../src/runtime/agents/side-question.js";
import type { SubscriptionUsage } from "../src/runtime/agents/subscription-usage.js";
import { AgentsService } from "../src/services/agents-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { LogStore } from "../src/storage/log-store.js";
import { StateDb } from "../src/storage/state-db.js";

const INSTANCE = "dev-s3a-1";

const DESKTOP: CallerIdentity = { surface: "local", kind: "local_client", clientId: "local:desktop", label: "Desktop A" };
const PHONE: CallerIdentity = { surface: "remote", kind: "remote_e2e_client", clientId: "e2e:phone-key", label: "Phone B", e2ePeerKey: "phone-key" };
const CONTROL_PLANE: CallerIdentity = { surface: "remote", kind: "control_plane", clientId: "principal:control" };
const MCP: CallerIdentity = { surface: "remote", kind: "mcp", clientId: "principal:mcp" };

const SECRET_BODY = "SECRET-BODY-123";
const AGENT_REPLY = "AGENT-REPLY-XYZ";
const ENV_SECRET = "sk-env-secret-value";
const PROVIDER_KEY = "sk-provider-key-777";

// ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────

async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 4000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value as NonNullable<T>;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── mock ACP agents (real AcpAgentAdapter over in-memory duplex streams) ──────────────────────────────────────────

interface Seed {
  id: string;
  cwd: string;
  title: string;
}

class AgentStore {
  readonly sessions = new Map<string, Seed>();
  config: Record<string, string> = { model: "m1" };
  /** `session/list` returns nothing unless a cwd is given (agents that list per project). */
  listRequiresCwd = false;
  failStart = false;
  /** `session/new` answers "authentication required" (JSON-RPC -32000) until someone signs in. */
  authRequired = false;
  /** Fail `session/new` with a transient error when set. */
  failCreate: string | null = null;
  /** Fail `session/prompt` with a transient error when set. */
  failPrompt: string | null = null;
  /** Widen the window in which the hub has an enabled agent that is not running yet. */
  startDelayMs = 0;
  supportsDelete = true;
  supportsClose = true;
  /** A `mode` config option with these values (none by default). */
  modes: string[] | null = null;
  mode = "";
  nextId = 1;
  constructor(
    readonly version: 1 | 2,
    readonly prefix: string,
    seeds: Seed[] = [],
  ) {
    for (const s of seeds) this.sessions.set(s.id, s);
  }
}

class MockAcpAgent {
  readonly calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  closed = false;
  hold: Promise<void> | null = null;
  releaseHold: (() => void) | null = null;
  permissionOutcome: unknown = undefined;
  private promptCount = 0;

  constructor(
    readonly store: AgentStore,
    private readonly conn: AcpJsonRpcConnection,
    private readonly killStream: PassThrough,
  ) {
    conn.onClose(() => {
      this.closed = true;
    });
    conn.onRequest((method, rawParams) => this.handle(method, (rawParams ?? {}) as Record<string, unknown>));
  }

  callsOf(method: string): Array<Record<string, unknown>> {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  /** The process dies without being asked to. */
  kill(): void {
    this.closed = true;
    this.killStream.end();
  }

  holdTurns(): void {
    this.hold = new Promise((resolve) => {
      this.releaseHold = resolve;
    });
  }

  release(): void {
    this.releaseHold?.();
    this.hold = null;
  }

  private configOptions() {
    const modes = this.store.modes
      ? [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            currentValue: this.store.mode,
            options: this.store.modes.map((value) => ({ value, name: value })),
          },
        ]
      : [];
    return [
      ...modes,
      {
        id: "model",
        name: "Model",
        category: "model",
        currentValue: this.store.config.model,
        options: [
          { value: "m1", name: "M1" },
          { value: "m2", name: "M2" },
        ],
      },
    ];
  }

  private notify(sessionId: string, update: Record<string, unknown>): void {
    if (this.closed) return;
    this.conn.notify("session/update", { sessionId, update });
  }

  private async runTurn(sessionId: string, text: string): Promise<void> {
    const n = ++this.promptCount;
    if (this.hold) await this.hold;
    if (text.includes("NEEDS_PERMISSION")) {
      this.notify(sessionId, { sessionUpdate: "tool_call", toolCallId: `tc_${n}`, title: "Run tests", kind: "execute", status: "pending" });
      this.permissionOutcome = await this.conn.request("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: `tc_${n}`, title: "Run tests" },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
      this.notify(sessionId, { sessionUpdate: "tool_call_update", toolCallId: `tc_${n}`, status: "completed" });
    }
    this.notify(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: `ag_${n}`,
      content: { type: "text", text: AGENT_REPLY },
    });
  }

  private async handle(method: string, params: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    const store = this.store;
    switch (method) {
      case "initialize":
        if (store.version === 2) {
          return {
            protocolVersion: 2,
            info: { name: `${store.prefix}-agent`, title: `${store.prefix} agent`, version: "2.0.0" },
            capabilities: {
              session: {
                ...(store.supportsDelete ? { delete: {} } : {}),
                ...(store.supportsClose ? { close: {} } : {}),
                setTitle: {},
                fork: {},
              },
            },
            authMethods: [{ id: "mock-login", name: "Mock Login", type: "agent" }],
          };
        }
        return {
          protocolVersion: 1,
          agentInfo: { name: `${store.prefix}-agent`, title: `${store.prefix} agent`, version: "1.0.0" },
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              list: {},
              ...(store.supportsDelete ? { delete: {} } : {}),
              ...(store.supportsClose ? { close: {} } : {}),
            },
          },
          authMethods: [],
        };
      case "authenticate":
        return {};
      case "session/list": {
        if (store.listRequiresCwd && !params.cwd) return { sessions: [] };
        const sessions = [...store.sessions.values()]
          .filter((s) => !params.cwd || s.cwd === params.cwd)
          .map((s) => ({
            sessionId: s.id,
            cwd: s.cwd,
            title: s.title,
            createdAt: "2026-12-01T09:00:00Z",
            updatedAt: "2026-12-01T09:05:00Z",
          }));
        return { sessions };
      }
      case "session/new": {
        if (store.authRequired) throw new JsonRpcRemoteError({ code: -32000, message: "Authentication required" });
        if (store.failCreate) throw new JsonRpcRemoteError({ code: -32001, message: store.failCreate });
        const id = `${store.prefix}_new_${store.nextId++}`;
        store.sessions.set(id, { id, cwd: String(params.cwd), title: "New session" });
        return { sessionId: id, configOptions: this.configOptions() };
      }
      case "session/resume":
      case "session/load": {
        const sid = String(params.sessionId);
        this.notify(sid, { sessionUpdate: "user_message_chunk", messageId: `${sid}_u1`, content: { type: "text", text: "history question" } });
        this.notify(sid, { sessionUpdate: "agent_message_chunk", messageId: `${sid}_a1`, content: { type: "text", text: "history answer" } });
        return { configOptions: this.configOptions() };
      }
      case "session/set_config_option": {
        if (params.configId === "mode") {
          store.mode = String(params.value);
          return { configOptions: this.configOptions() };
        }
        store.config = { ...store.config, [String(params.configId)]: String(params.value) };
        return { configOptions: this.configOptions() };
      }
      case "session/set_title": {
        const s = store.sessions.get(String(params.sessionId));
        if (s) s.title = String(params.title);
        return {};
      }
      case "session/close":
        return {};
      case "session/delete":
        store.sessions.delete(String(params.sessionId));
        return {};
      case "session/fork": {
        const src = store.sessions.get(String(params.sessionId));
        const id = `${String(params.sessionId)}_fork`;
        store.sessions.set(id, { id, cwd: src?.cwd ?? String(params.cwd), title: `${src?.title ?? "Session"} (fork)` });
        return { sessionId: id, configOptions: this.configOptions() };
      }
      case "session/prompt": {
        if (store.failPrompt) throw new JsonRpcRemoteError({ code: -32001, message: store.failPrompt });
        const sid = String(params.sessionId);
        const text = (params.prompt as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
        if (store.version === 2) {
          const n = this.promptCount + 1;
          setImmediate(() => {
            void (async () => {
              await this.runTurn(sid, text);
              this.notify(sid, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
            })();
          });
          return { messageId: `nat_${n}` };
        }
        await this.runTurn(sid, text);
        return { stopReason: "end_turn" };
      }
      case "test/session/btw":
        return { sessionId: params.sessionId, answer: `SIDE:${String(params.question)}` };
      case "absent/session/btw":
        throw new JsonRpcRemoteError({ code: -32601, message: "Method not found" });
      default:
        return {};
    }
  }
}

interface Harness {
  dataDir: string;
  stateDb: StateDb;
  cacheDb: CacheDb;
  logStore: LogStore;
  hub: MultiAgentAapHub;
  stores: Record<string, AgentStore>;
  /** Every started mock process of an agent, oldest first. */
  instances: Record<string, MockAcpAgent[]>;
  probeCalls: { n: number };
  clock: { now: number };
  caller: { current: CallerIdentity };
  ccDir: string;
  ccSwitch: CcSwitchStore;
}

const noProbe =
  (counter: { n: number }, installed: Record<string, string> = {}): ProbeBinary =>
  async (programs) => {
    counter.n++;
    const hit = programs.map((p) => installed[p]).find(Boolean);
    return { path: hit, version: hit ? "1.0.0" : null };
  };

function makeHarness(t: test.TestContext, options: { stores?: Record<string, AgentStore>; hubOptions?: Partial<ConstructorParameters<typeof MultiAgentAapHub>[0]> } = {}): Harness {
  const dataDir = makeTempDir(t, "aa-s3a-data-");
  const ccDir = path.join(makeTempDir(t, "aa-s3a-cc-"), ".cc-switch");
  const stateDb = new StateDb(dataDir);
  const cacheDb = new CacheDb(dataDir);
  const logStore = new LogStore(dataDir);
  const stores =
    options.stores ??
    ({
      claude: new AgentStore(2, "claude", [{ id: "hist_1", cwd: "/work/alpha", title: "Existing v2 session" }]),
      codex: new AgentStore(1, "codex", [{ id: "ext:42", cwd: "/work/beta", title: "Existing v1 session" }]),
    } as Record<string, AgentStore>);
  const instances: Record<string, MockAcpAgent[]> = {};
  const clock = { now: Date.now() };
  const probeCalls = { n: 0 };
  const caller = { current: DESKTOP };
  const liveRoot = path.dirname(ccDir);
  const claudeDir = path.join(liveRoot, "claude-live");
  const codexHome = path.join(liveRoot, "codex-live");
  const agyConfigPath = path.join(liveRoot, "gemini-live", "config", "config.json");
  const ccSwitch = new CcSwitchStore(ccDir, { claudeDir, codexHome, agyConfigPath, tombstoneMs: 0 });

  const handlerFactory: AgentHandlerFactory = async ({ spec, title, defaultCwd, initialCatalog }) => {
    const store = stores[spec.agentId];
    if (!store) throw new Error(`no mock agent for ${spec.agentId}`);
    if (store.failStart) throw new Error("mock agent refuses to start");
    if (store.startDelayMs > 0) await sleep(store.startDelayMs);
    const clientToAgent = new PassThrough();
    const agentToClient = new PassThrough();
    const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
    const mockConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
    const mock = new MockAcpAgent(store, mockConn, agentToClient);
    (instances[spec.agentId] ??= []).push(mock);
    const adapter = await AcpAgentAdapter.connect(adapterConn, {
      agentId: spec.agentId,
      agentTitle: title,
      defaultCwd,
      preferredVersion: "auto",
      strictHardGate: true,
      probeSettleMs: 0,
      ...(initialCatalog ? { initialCatalog } : {}),
    });
    return {
      handler: adapter,
      protocolVersion: adapter.negotiatedProtocolVersion,
      extRequest: (method, params, signal) => adapterConn.request(method, params, signal),
      close: async () => {
        mock.closed = true;
        await adapter.close();
        clientToAgent.end();
      },
      onExit: (cb) => adapterConn.onClose(() => cb("mock agent exited")),
    };
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    logStore,
    ccSwitch,
    handlerFactory,
    probeBinary: noProbe(probeCalls, { claude: "/usr/local/bin/claude", codex: "/usr/local/bin/codex" }),
    now: () => clock.now,
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 3_600_000,
    resolveCaller: () => caller.current,
    ...options.hubOptions,
  });
  t.after(async () => {
    await hub.dispose();
    stateDb.close();
    cacheDb.close();
  });
  return { dataDir, stateDb, cacheDb, logStore, hub, stores, instances, probeCalls, clock, caller, ccDir, ccSwitch };
}

/** The hub as the Connector host mounts it: every call runs with the identity of the caller. */
function withCaller(hub: MultiAgentAapHub, caller: { current: CallerIdentity }): AapHandler {
  const streams = new Set(["watchAgents", "watchSessions", "watchSession", "watchSlots", "watchSlot"]);
  const fnOf = (prop: string) => (hub as unknown as Record<string, unknown>)[prop];
  return new Proxy({} as AapHandler, {
    get(_target, prop: string) {
      const fn = fnOf(prop);
      if (typeof fn !== "function") return undefined;
      if (streams.has(prop)) {
        return async function* (params: unknown, ctx: CallOptions) {
          const who = caller.current;
          const it = runWithCaller(who, () => (fn as (p: unknown, c: CallOptions) => AsyncIterable<unknown>).call(hub, params, ctx))[Symbol.asyncIterator]();
          try {
            while (true) {
              const r = await runWithCaller(who, () => it.next());
              if (r.done) return;
              yield r.value;
            }
          } finally {
            await runWithCaller(who, async () => it.return?.());
          }
        };
      }
      return (params: unknown, ctx: CallOptions) =>
        runWithCaller(caller.current, () => (fn as (p: unknown, c: CallOptions) => Promise<unknown>).call(hub, params, ctx));
    },
  });
}

async function mountMesh(t: test.TestContext, services: object[]) {
  const router = await LocalRouter.start({ port: 0 });
  let mesh = new Mesh(router);
  for (const svc of services) mesh = mesh.mount(svc, { instanceId: INSTANCE, accessLog: false, strict: true });
  const serving = await mesh.startServing({ instanceId: INSTANCE, accessLog: false, strict: true });
  const clientMesh = await Mesh.connect(router);
  t.after(async () => {
    await clientMesh[Symbol.asyncDispose]();
    await serving[Symbol.asyncDispose]();
    await router[Symbol.asyncDispose]();
  });
  return { clientMesh, aap: connectMeshCall(clientMesh, { instance: INSTANCE }) };
}

function unary<T>(mesh: Mesh, method: string, args: Record<string, unknown> = {}): Promise<T> {
  return mesh.unary<Record<string, unknown>, T>("aa.v3.Agents", method, args, { instance: INSTANCE });
}

async function expectCode(promise: Promise<unknown>, code: string, reason?: string): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    const e = err as { code?: string; details?: { reason?: string } | null; reason?: string };
    assert.equal(e.code, code, `expected ${code}, got ${String(err)}`);
    if (reason) assert.equal(e.details?.reason ?? e.reason, reason);
    return err;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function firstEvent<T>(iterable: AsyncIterable<T>): Promise<T> {
  const r = await iterable[Symbol.asyncIterator]().next();
  assert.equal(r.done, false);
  return r.value as T;
}

function rawDbBytes(dbPath: string): string {
  let out = "";
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${dbPath}${suffix}`;
    if (existsSync(file)) out += readFileSync(file).toString("latin1");
  }
  return out;
}

function itemTexts(snapshot: Snapshot): string[] {
  const out: string[] = [];
  for (const turn of snapshot.turns) {
    for (const item of turn.items) {
      if (item.type === "message" || item.type === "user") {
        for (const part of item.parts) if (part.type === "text") out.push(part.text);
      }
    }
  }
  return out;
}

// ── 1. composite ids, AAP round trip, overlays, sidecar, no bodies ───────────────────────────────────────────────

test("Codex auto titles default on, switch live, and respect explicit AA names", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const dir = makeTempDir(t, "aa-codex-titles-");
  const script = path.join(dir, "app-server.mjs");
  const sampled = path.join(dir, "sampled");
  writeFileSync(script, `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const threads = new Map();
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result = {};
      const thread = threads.get(params?.threadId);
      if (method === "model/list" || method === "permissionProfile/list") result = { data: [] };
      if (method === "thread/list") result = { data: [...threads.values()] };
      if (method === "thread/start") {
        const created = { id: "thread" + threads.size, cwd: params.cwd, name: null };
        threads.set(created.id, created);
        result = { thread: created };
      }
      if (method === "turn/start") result = { turn: { id: "first" } };
      if (method === "thread/sample") {
        appendFileSync(${JSON.stringify(sampled)}, thread.id + "\\n");
        result = { sourceTurnId: params.expectedTurnId, text: "Generated title" };
      }
      if (method === "thread/read") result = { thread };
      if (method === "thread/name/set") thread.name = params.name;
      console.log(JSON.stringify({ id, result }));
      if (method === "turn/start") console.log(JSON.stringify({
        method: "turn/completed", params: { threadId: thread.id, turn: { id: "first", status: "completed" } }
      }));
    }
  `);
  const codex = AGENT_CATALOG.find((a) => a.id === "codex")!;
  const catalog = [{ ...codex, args: [script] }, AGENT_CATALOG.find((a) => a.id === "antigravity")!];
  const h = makeHarness(t, { hubOptions: {
    handlerFactory: undefined, catalog, probeBinary: noProbe({ n: 0 }, { codex: process.execPath }),
  } });
  const svc = new AgentsService({
    hub: h.hub, stateDb: h.stateDb, cacheDb: h.cacheDb, catalog, ccSwitch: h.ccSwitch,
    resolveCaller: () => h.caller.current, platform: "macos",
  });
  const { aap, clientMesh } = await mountMesh(t, [...createAapMeshServices(withCaller(h.hub, h.caller)), svc]);
  await h.hub.enableAgent("codex");
  type Settings = { auto_title?: boolean };
  const settings = () => unary<Settings>(clientMesh, "get_settings", { agent_id: "codex" });
  const change = (value: boolean | null) => unary<{ settings: Settings; restart_required: boolean }>(
    clientMesh, "update_settings", { agent_id: "codex", auto_title: value },
  );
  const create = async (title?: string) => {
    const { session } = await aap.createSession({
      agent: "codex", cwd: dir, ...(title ? { title } : {}),
      initial_send: { client_msg_id: "msg", parts: [{ type: "text", text: "The first message" }] },
    });
    await waitFor(() => aap.getSession(session.id).then((s) => s.session.status === "idle"), "first turn");
    return session.id;
  };
  assert.equal((await settings()).auto_title, true);
  const first = await create();
  await waitFor(() => h.stateDb.getSessionMeta(first)?.title === "Generated title", "generated title");
  assert.equal((await aap.getSession(first)).session.title, "Generated title");
  type WatchedAgent = Settings & { agent_id: string };
  const watch = clientMesh.serverStream<
    Record<string, never>, { type: string; agents?: WatchedAgent[]; agent?: WatchedAgent }
  >("aa.v3.Agents", "watch", {}, { instance: INSTANCE });
  const snapshot = await waitForEvent(watch, (event) => event.type === "snapshot");
  assert.equal(snapshot.agents?.find((a) => a.agent_id === "codex")?.auto_title, true);
  const disabled = await change(false);
  await waitForEvent(watch, (event) =>
    event.type === "upsert" && event.agent?.agent_id === "codex" && event.agent.auto_title === false);
  await watch.cancel("done");
  assert.equal(disabled.restart_required, false);
  assert.equal(disabled.settings.auto_title, false);
  assert.equal((await settings()).auto_title, false);
  assert.equal(h.stateDb.getAgentConfig("codex")?.autoTitle, false);
  const second = await create();
  assert.equal((await aap.getSession(second)).session.title, "The first message");
  assert.equal((await change(null)).settings.auto_title, true);
  const named = await create("Custom");
  assert.equal((await aap.getSession(named)).session.title, "Custom");
  assert.equal(readFileSync(sampled, "utf8"), "thread0\n");
  await expectCode(unary(clientMesh, "update_settings", { agent_id: "antigravity", auto_title: false }),
    "invalid_argument", "auto_title_unsupported");
});

test("Codex async questions survive restart, but answers and local skips stay closed", { timeout: 30_000 }, async (t) => {
  const script = path.join(makeTempDir(t, "aa-codex-questions-"), "app-server.mjs");
  // Serve the same historical questions after every restart, including one the user has skipped locally.
  writeFileSync(script, `
    import { createInterface } from "node:readline";
    const thread = { id: "thread", cwd: process.cwd(), preview: "Test" };
    const items = ["answered", "skipped", "open"].map(id => ({
      type: "agentMessage", id, delivery: "async", text: "Name?", questions: [{ title: "Name?", options: null }]
    }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const result = {
        "model/list": { data: [] }, "permissionProfile/list": { data: [] },
        "thread/list": { data: [thread] },
        "thread/read": { thread: { ...thread, turns: [{ id: "t1", status: "completed", items }] } },
        "thread/resume": { thread },
        "turn/start": { turn: { id: "t2" } },
      }[method] ?? {};
      console.log(JSON.stringify({ id, result }));
      if (method === "turn/start") console.log(JSON.stringify({
        method: "turn/completed", params: { threadId: thread.id, turn: { id: "t2", status: "completed" } }
      }));
    }
  `);
  const codex = AGENT_CATALOG.find((entry) => entry.id === "codex")!;
  const { hub, stateDb, caller } = makeHarness(t, { hubOptions: {
    handlerFactory: undefined,
    catalog: [{ ...codex, args: [script] }],
    probeBinary: noProbe({ n: 0 }, { codex: process.execPath }),
  } });
  const { aap } = await mountMesh(t, createAapMeshServices(withCaller(hub, caller)));
  await hub.enableAgent("codex");
  const session_id = "codex:thread";
  const first = await aap.getSnapshot({ session_id });
  assert.equal(first.session.status, "idle");
  assert.deepEqual(first.interactions.map((q) => q.blocking), [false, false, false]);
  const [answer, skip, open] = first.interactions;
  const form = answer!.actions[0]!;
  assert.ok(form.kind === "form");
  await aap.interact({ session_id, interaction_id: skip!.id, action_id: "decline" });
  await aap.interact({ session_id, interaction_id: answer!.id, action_id: form.id, input: { [form.fields[0]!.id]: SECRET_BODY } });
  assert.equal(stateDb.listSidecarItems(session_id).length, 2);
  assert.ok(!rawDbBytes(stateDb.dbPath).includes(SECRET_BODY));
  await hub.restartAgent("codex");
  const restored = await aap.getSnapshot({ session_id });
  assert.deepEqual(restored.interactions.map((q) => q.id), [open!.id]);
  await expectCode(aap.interact({ session_id, interaction_id: answer!.id, action_id: form.id }), "interaction_closed");
});

test("hub: composite ids, full AAP round trip over two ACP agents (v2 + v1), overlays, sidecar attribution and no bodies on disk", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const h = makeHarness(t);
  const { hub } = h;
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(hub, h.caller));
  const { aap } = await mountMesh(t, [aaAgents, aaSessions]);

  await hub.enableAgent("claude");
  await hub.enableAgent("codex");
  await hub.refreshSessions({ force: true });
  assert.equal(h.instances.claude![0]!.callsOf("initialize").length, 1);
  assert.equal(hub.runtimeInfo("claude").protocol_version, 2);
  assert.equal(hub.runtimeInfo("codex").protocol_version, 1);

  // agents
  const { agents } = await aap.getAgents();
  assert.deepEqual(agents.map((a) => a.id).sort(), ["claude", "codex"]);
  assert.equal(agents.find((a) => a.id === "claude")!.ext?.["aa/process_status"], "running");
  assert.equal(agents.find((a) => a.id === "claude")!.title, "Claude Code");

  // composite ids split on the FIRST ':' (the v1 agent's native id contains one)
  const listed = await aap.getSessions();
  const ids = listed.sessions.map((s) => s.id).sort();
  assert.deepEqual(ids, ["claude:hist_1", "codex:ext:42"]);
  const v1 = listed.sessions.find((s) => s.id === "codex:ext:42")!;
  assert.equal(v1.native_session_id, "ext:42");
  assert.equal(v1.agent.id, "codex");
  assert.equal(v1.ext?.["aa/pinned"], false);
  assert.equal(typeof v1.ext?.["aa/sort_key"], "string");
  assert.equal(v1.ext?.["aa/unread"], false);
  // auto-registered projects
  assert.deepEqual(h.stateDb.listProjects().map((p) => p.cwd).sort(), ["/work/alpha", "/work/beta"]);
  // filters
  assert.deepEqual((await aap.getSessions({ agent: "codex" })).sessions.map((s) => s.id), ["codex:ext:42"]);
  assert.deepEqual((await aap.getSessions({ cwd: "/work/alpha" })).sessions.map((s) => s.id), ["claude:hist_1"]);
  await expectCode(aap.getSession("nope:1"), "not_found");
  await expectCode(aap.getSession("noseparator"), "not_found");

  // open v1 session whose id contains ':' — history replay through session/load with the right cwd
  const v1Snapshot = await aap.getSnapshot({ session_id: "codex:ext:42" });
  assert.deepEqual(itemTexts(v1Snapshot), ["history question", "history answer"]);
  assert.equal(h.instances.codex![0]!.callsOf("session/load").at(-1)!.sessionId, "ext:42");

  // create (claude, v2) with explicit selection and an initial send, as the desktop
  h.caller.current = DESKTOP;
  const created = await aap.createSession({
    agent: "claude",
    cwd: "/work/alpha",
    selections: { model: "m2" },
    initial_send: { client_msg_id: "cm1", parts: [{ type: "text", text: `${SECRET_BODY} hello` }] },
  });
  assert.ok(created.session.id.startsWith("claude:claude_new_"));
  assert.equal(created.send_result?.outcome, "started");
  assert.equal(created.session.selections.find((s) => s.id === "model")?.value, "m2");
  const sessionId = created.session.id;
  await waitFor(async () => (await aap.getSession(sessionId)).session.status === "idle" && itemTexts(await aap.getSnapshot({ session_id: sessionId })).includes(AGENT_REPLY), "first turn finished");

  // sidecar: desktop wrote cm1; phone writes cm2
  h.caller.current = PHONE;
  const second = await aap.send({ session_id: sessionId, client_msg_id: "cm2", parts: [{ type: "text", text: "from the phone" }] });
  assert.equal(second.outcome, "started");
  await waitFor(async () => {
    const snap = await aap.getSnapshot({ session_id: sessionId });
    return snap.turns.length === 2 && snap.session.status === "idle";
  }, "second turn finished");
  const snap = await aap.getSnapshot({ session_id: sessionId });
  const users = snap.turns.flatMap((turn) => turn.items).filter((i) => i.type === "user");
  const byMsg = Object.fromEntries(users.map((u) => [u.type === "user" ? u.client_msg_id : "", u]));
  assert.equal(byMsg.cm1?.ext?.["aa/author_device_id"], "local:desktop");
  assert.equal(byMsg.cm1?.ext?.["aa/author_label"], "Desktop A");
  assert.equal(byMsg.cm2?.ext?.["aa/author_device_id"], "e2e:phone-key");
  assert.equal(byMsg.cm2?.ext?.["aa/author_label"], "Phone B");
  // the same overlay in the timeline pages
  const slice = await aap.getTimeline({ session_id: sessionId, max_turns: 10 });
  const sliceUsers = slice.turns.flatMap((turn) => turn.items).filter((i) => i.type === "user");
  assert.ok(sliceUsers.every((u) => typeof u.ext?.["aa/author_device_id"] === "string"));
  // a duplicate client_msg_id does not take over the attribution
  h.caller.current = DESKTOP;
  const sidecar = h.stateDb.listSidecarItems(sessionId);
  assert.deepEqual(sidecar.map((s) => s.clientMsgId).sort(), ["cm1", "cm2"]);
  assert.ok(sidecar.every((s) => !JSON.stringify(s).includes(SECRET_BODY)));

  // overlay: pin from aa.v3.Device reaches watch_sessions and an open watch
  const sessionsWatch = aap.watchSessions()[Symbol.asyncIterator]();
  const snapshotEvent = await sessionsWatch.next();
  assert.equal(snapshotEvent.value.type, "sessions_snapshot");
  const sessionWatch = aap.watchSession({ session_id: sessionId })[Symbol.asyncIterator]();
  const first = await sessionWatch.next();
  assert.equal((first.value as WatchEvent).type, "snapshot");
  h.stateDb.updateSessionMeta(sessionId, { pinned: true });
  hub.notifySessionMetaChanged(sessionId);
  const pinnedUpsert = await waitForEvent(sessionsWatch, (e) => e.type === "session_upsert" && e.session.id === sessionId && e.session.ext?.["aa/pinned"] === true);
  assert.equal(pinnedUpsert.type, "session_upsert");
  const watchUpsert = await waitForEvent(sessionWatch, (e) => e.type === "session_upsert" && e.session.ext?.["aa/pinned"] === true);
  assert.equal(watchUpsert.type, "session_upsert");
  await sessionsWatch.return?.();
  await sessionWatch.return?.();

  // interactions: first responder wins, the tool item shows who decided
  h.caller.current = DESKTOP;
  const watchPerm = aap.watchSession({ session_id: sessionId })[Symbol.asyncIterator]();
  await watchPerm.next();
  await aap.send({ session_id: sessionId, client_msg_id: "cm3", parts: [{ type: "text", text: "NEEDS_PERMISSION please" }] });
  const interactionEvent = await waitForEvent(watchPerm, (e) => e.type === "interactions_upsert" && e.interactions.length === 1);
  const interactionId = interactionEvent.type === "interactions_upsert" ? interactionEvent.interactions[0]!.id : "";
  h.caller.current = PHONE;
  const decided = await aap.interact({ session_id: sessionId, interaction_id: interactionId, action_id: "allow_once" });
  assert.equal(decided.resolved, true);
  h.caller.current = DESKTOP;
  await expectCode(aap.interact({ session_id: sessionId, interaction_id: interactionId, action_id: "deny" }), "interaction_closed");
  await waitFor(async () => (await aap.getSession(sessionId)).session.status === "idle", "permission turn finished");
  const permSnap = await aap.getSnapshot({ session_id: sessionId });
  const tool = permSnap.turns.flatMap((turn) => turn.items).find((i) => i.type === "tool");
  assert.ok(tool && tool.type === "tool");
  assert.equal((tool.ext?.["aa/resolved_by"] as { device_id?: string } | undefined)?.device_id, "e2e:phone-key");
  assert.deepEqual(h.instances.claude![0]!.permissionOutcome, { outcome: { outcome: "selected", optionId: "allow_once" } });
  await watchPerm.return?.();

  // rename (v2 native rename; v1 falls back to sticky local custom_title in state.db)
  const renamed = await aap.renameSession(sessionId, "Renamed in AA");
  assert.equal(renamed.session.title, "Renamed in AA");
  assert.equal(h.stateDb.getSessionMeta(sessionId)!.title, "Renamed in AA");
  const v1Renamed = await aap.renameSession("codex:ext:42", "Renamed v1 in AA");
  assert.equal(v1Renamed.session.title, "Renamed v1 in AA");
  assert.equal(v1Renamed.session.capabilities.rename.available, true);
  assert.equal(v1Renamed.session.capabilities.delete.supported, false);
  assert.equal(h.stateDb.getSessionMeta("codex:ext:42")!.title, "Renamed v1 in AA");

  // fork keeps composite ids and maps forked_from
  const forked = await aap.forkSession({ session_id: sessionId });
  assert.equal(forked.session.id, `${sessionId}_fork`);
  assert.equal(forked.session.forked_from?.session_id, sessionId);
  assert.equal(h.stateDb.getSessionMeta(forked.session.id)!.forked_from, sessionId);

  // selections persist the device's "last config" (user preference), while agent_caps never caches selections
  await aap.setSelections(sessionId, { model: "m1" });
  assert.deepEqual(h.stateDb.getLastSessionConfig("claude"), { model: "m1" });
  const caps = h.cacheDb.getAgentCaps<{ selections: Array<{ id: string }> }>("claude");
  assert.deepEqual(caps?.data.selections ?? [], []);
  const ctxInfo = await aap.inspectContext({ agent: "claude", cwd: "/work/alpha" });
  assert.equal(ctxInfo.agent.id, "claude");
  assert.equal(ctxInfo.selections.find((s) => s.id === "model")?.value, "m1");
  const withDraft = await aap.inspectContext({ agent: "claude", draft_selections: { model: "m2" } });
  assert.equal(withDraft.selections.find((s) => s.id === "model")?.value, "m2");

  // a new session starts from the last config (model/effort), while stale remembered `mode` is never replayed
  // over the agent's own authoritative permission default; options that disappeared are skipped without an error
  h.stateDb.setLastSessionConfig("claude", { model: "m2", mode: "stale_mode", gone: "x" });
  const configCallsBefore = h.instances.claude![0]!.callsOf("session/set_config_option").length;
  const second2 = await aap.createSession({ agent: "claude", cwd: "/work/alpha" });
  const configCalls = h.instances.claude![0]!.callsOf("session/set_config_option");
  assert.equal(configCalls.length, configCallsBefore + 1);
  assert.equal(configCalls.at(-1)!.value, "m2");
  assert.equal(second2.session.selections.find((s) => s.id === "model")?.value, "m2");
  assert.equal("mode" in (h.stateDb.getLastSessionConfig("claude") ?? {}), false);

  // v1 agent: create → send → blocking prompt adapted to a non-blocking send; delete removes every trace
  const v1Created = await aap.createSession({ agent: "codex", cwd: "/work/beta" });
  assert.ok(v1Created.session.id.startsWith("codex:codex_new_"));
  const v1Send = await aap.send({ session_id: v1Created.session.id, client_msg_id: "v1m1", parts: [{ type: "text", text: "hi v1" }] });
  assert.equal(v1Send.outcome, "started");
  await waitFor(async () => itemTexts(await aap.getSnapshot({ session_id: v1Created.session.id })).includes(AGENT_REPLY), "v1 reply");
  // delete is not offered by AA: the call is refused and the conversation stays where it is
  await expectCode(aap.deleteSession(v1Created.session.id), "unsupported_capability");
  assert.ok(h.stateDb.getSessionMeta(v1Created.session.id));
  assert.ok(h.cacheDb.listCachedSessions("codex").some((s) => `codex:${s.nativeSessionId}` === v1Created.session.id));
  assert.equal((await aap.getSession(v1Created.session.id)).session.id, v1Created.session.id);

  // never a message body on disk (state.db, cache.db and their WAL files)
  for (const dbPath of [h.stateDb.dbPath, h.cacheDb.dbPath]) {
    const bytes = rawDbBytes(dbPath);
    for (const needle of [SECRET_BODY, AGENT_REPLY, "from the phone", "history answer", "NEEDS_PERMISSION"]) {
      assert.ok(!bytes.includes(needle), `${needle} leaked into ${path.basename(dbPath)}`);
    }
  }
});

async function waitForEvent<T extends { type: string }>(it: AsyncIterator<T>, match: (event: T) => boolean, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const next = await Promise.race([it.next(), sleep(Math.max(1, deadline - Date.now())).then(() => null)]);
    if (next === null) break;
    if (next.done) break;
    if (match(next.value)) return next.value;
  }
  throw new Error("timed out waiting for a matching stream event");
}

// ── 2. cold open (cwd alignment), idle sleep, wake, periodic refresh ─────────────────────────────────────────────

test("hub: cold-open cwd alignment, idle sleep without disabling, wake on client activity, control plane and timers never wake", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const claude = new AgentStore(2, "claude", [{ id: "hist_1", cwd: "/work/alpha", title: "Existing v2 session" }]);
  claude.listRequiresCwd = true; // the agent only lists a project's sessions when asked for that cwd
  const h = makeHarness(t, { stores: { claude } });
  const { hub } = h;
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(hub, h.caller));
  const { aap } = await mountMesh(t, [aaAgents, aaSessions]);

  // the hub learned the session earlier (cache + sessions_meta), e.g. before a restart of the agent
  h.cacheDb.replaceAgentCachedSessions("claude", [{ nativeSessionId: "hist_1", cwd: "/work/alpha", title: "Existing v2 session" }]);
  h.stateDb.setKv("settings", { ...h.stateDb.getSettings(), idleSleepSeconds: 60 });
  await hub.enableAgent("claude");
  assert.equal(h.instances.claude!.length, 1);

  // listing is stale-while-revalidate: it answers from state/cache, even for a session no live agent lists
  const list = await aap.getSessions();
  assert.deepEqual(list.sessions.map((s) => s.id), ["claude:hist_1"]);

  // cold open: the child adapter has never seen `hist_1`; the hub aligns the stored cwd before resuming
  const snap = await aap.getSnapshot({ session_id: "claude:hist_1" });
  assert.equal(snap.session.cwd, "/work/alpha");
  const mock0 = h.instances.claude![0]!;
  const resume = mock0.callsOf("session/resume").at(-1)!;
  assert.equal(resume.sessionId, "hist_1");
  assert.equal(resume.cwd, "/work/alpha");
  assert.notEqual(resume.cwd, os.homedir());
  assert.ok(mock0.callsOf("session/list").some((p) => p.cwd === "/work/alpha"), "aligned through session/list({cwd})");

  // ── idle sleep ──
  hub.refreshTick(); // nothing due yet
  // a watcher keeps the agents awake, however long it takes
  const watch = aap.watchSessions()[Symbol.asyncIterator]();
  await watch.next();
  h.clock.now += 3_600_000;
  assert.equal(hub.idleTick(), false, "watcher present");
  await watch.return?.();
  await sleep(30);
  // a running turn keeps them awake too
  mock0.holdTurns();
  const sent = await aap.send({ session_id: "claude:hist_1", client_msg_id: "hold1", parts: [{ type: "text", text: "HOLD" }] });
  assert.equal(sent.outcome, "started");
  await waitFor(() => hub.runtimeInfo("claude").status === "running", "still running");
  h.clock.now += 3_600_000;
  assert.equal(hub.idleTick(), false, "turn running");
  mock0.release();
  await waitFor(async () => (await aap.getSession("claude:hist_1")).session.status === "idle", "turn done");

  // idle long enough: stop the process, keep it enabled
  h.clock.now += 61_000;
  assert.equal(hub.idleTick(), true);
  await waitFor(() => mock0.closed && hub.runtimeInfo("claude").status === "disabled", "process stopped");
  assert.equal(hub.runtimeInfo("claude").enabled, true);
  assert.equal(hub.runtimeInfo("claude").sleeping, true);
  assert.equal(h.stateDb.getAgentConfig("claude")!.enabled, true);
  assert.equal(hub.idleTick(), false, "already asleep");

  // the 10-minute refresh and the control plane never wake it
  h.clock.now += 11 * 60_000;
  hub.refreshTick();
  h.caller.current = CONTROL_PLANE;
  const cpSessions = await aap.getSessions();
  assert.deepEqual(cpSessions.sessions.map((s) => s.id), ["claude:hist_1"], "control plane still gets the cached list");
  assert.equal((cpSessions.sessions[0]!.capabilities.send.available), false);
  const cpAgents = await aap.getAgents();
  assert.equal(cpAgents.agents[0]!.ext?.["aa/sleeping"], true);
  await sleep(80);
  assert.equal(h.instances.claude!.length, 1, "nothing was started");
  assert.equal(hub.runtimeInfo("claude").status, "disabled");

  // any other client wakes it, and the list refreshes when the agent is ready again
  h.caller.current = PHONE;
  const woken = await aap.getSessions();
  assert.deepEqual(woken.sessions.map((s) => s.id), ["claude:hist_1"]);
  await waitFor(() => hub.runtimeInfo("claude").status === "running", "woken");
  assert.equal(h.instances.claude!.length, 2);
  assert.equal(hub.runtimeInfo("claude").sleeping, false);

  // opening the cold session again aligns the cwd again on the new process
  const again = await aap.getSnapshot({ session_id: "claude:hist_1" });
  assert.equal(again.session.cwd, "/work/alpha");
  assert.equal(h.instances.claude![1]!.callsOf("session/resume").at(-1)!.cwd, "/work/alpha");

  // the periodic refresh does reach a RUNNING agent: a session created in a terminal shows up
  claude.listRequiresCwd = false;
  claude.sessions.set("terminal_1", { id: "terminal_1", cwd: "/work/alpha", title: "Started in a terminal" });
  const listsBefore = h.instances.claude![1]!.callsOf("session/list").length;
  h.clock.now += 11 * 60_000;
  const watchAgain = aap.watchSessions()[Symbol.asyncIterator]();
  await watchAgain.next();
  hub.refreshTick();
  const upsert = await waitForEvent(watchAgain, (e) => e.type === "session_upsert" && e.session.id === "claude:terminal_1");
  assert.equal(upsert.type, "session_upsert");
  assert.ok(h.instances.claude![1]!.callsOf("session/list").length > listsBefore);
  await watchAgain.return?.();

  // manual refresh: second call within the debounce window is skipped
  h.clock.now += 5_000;
  const r1 = await hub.refreshSessions({ agentId: "claude" });
  assert.deepEqual(r1.refreshed, ["claude"]);
  const r2 = await hub.refreshSessions({ agentId: "claude" });
  assert.deepEqual(r2.skipped, { claude: "debounced" });
  h.clock.now += 2_500;
  assert.deepEqual((await hub.refreshSessions({ agentId: "claude" })).refreshed, ["claude"]);
});

// ── 3. crash → error → self-heal, disable clears the cache ───────────────────────────────────────────────────────

test("hub: unexpected exit reports error and a client call restarts it; disable clears cached sessions and tells watchers", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const h = makeHarness(t);
  const { hub } = h;
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(hub, h.caller));
  const { aap } = await mountMesh(t, [aaAgents, aaSessions]);

  await hub.enableAgent("claude");
  await hub.refreshSessions({ force: true });
  assert.equal(h.cacheDb.listCachedSessions("claude").length, 1);

  // crash
  const watchAgents = aap.watchAgents()[Symbol.asyncIterator]();
  await watchAgents.next();
  h.instances.claude![0]!.kill();
  await waitFor(() => hub.runtimeInfo("claude").status === "error", "error status");
  assert.match(hub.runtimeInfo("claude").last_error ?? "", /exited/);
  const errUpsert = await waitForEvent(watchAgents, (e) => e.type === "agent_upsert" && e.agent.status === "error");
  assert.equal(errUpsert.type, "agent_upsert");
  // a client call brings it back
  const snap = await aap.getSnapshot({ session_id: "claude:hist_1" });
  assert.equal(snap.session.id, "claude:hist_1");
  assert.equal(hub.runtimeInfo("claude").status, "running");
  assert.equal(h.instances.claude!.length, 2);
  await watchAgents.return?.();

  // a start that fails ends in `error` and answers calls with a retryable error
  await h.hub.restartAgent("claude");
  h.stores.claude!.failStart = true;
  await h.hub.restartAgent("claude");
  assert.equal(hub.runtimeInfo("claude").status, "error");
  assert.match(hub.runtimeInfo("claude").last_error ?? "", /refuses to start/);
  const err = (await expectCode(aap.createSession({ agent: "claude", cwd: "/work/alpha" }), "internal")) as { details?: { reason?: string } };
  assert.ok(err);
  h.stores.claude!.failStart = false;
  await h.hub.restartAgent("claude");
  await hub.refreshSessions({ force: true });

  // pin it, then disable: process stopped, cache cleared, watchers told, listing empty
  h.stateDb.updateSessionMeta("claude:hist_1", { pinned: true });
  const watch = aap.watchSessions()[Symbol.asyncIterator]();
  assert.equal((await watch.next()).value.sessions.length, 1);
  const last = h.instances.claude!.at(-1)!;
  await hub.disableAgent("claude");
  assert.equal(last.closed, true);
  assert.equal(h.cacheDb.listCachedSessions("claude").length, 0);
  assert.equal(h.stateDb.getAgentConfig("claude")!.enabled, false);
  const gone = await waitForEvent(watch, (e) => e.type === "session_deleted");
  assert.equal(gone.type === "session_deleted" ? gone.session_id : "", "claude:hist_1");
  assert.deepEqual((await aap.getSessions()).sessions, []);
  assert.deepEqual((await aap.getAgents()).agents, []);
  await expectCode(aap.getSnapshot({ session_id: "claude:hist_1" }), "not_found");
  await watch.return?.();

  // enabling it again brings the sessions (and the pin) back
  await hub.enableAgent("claude");
  await hub.refreshSessions({ force: true });
  const back = await aap.getSessions();
  assert.equal(back.sessions[0]!.id, "claude:hist_1");
  assert.equal(back.sessions[0]!.ext?.["aa/pinned"], true);
});

// ── 4. aa.v3.Agents, CC Switch, access control ───────────────────────────────────────────────────────────────────

function seedCcSwitchDb(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, "cc-switch.db"));
  db.exec(`
    CREATE TABLE providers (
      id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL,
      website_url TEXT, category TEXT, created_at INTEGER, sort_index INTEGER, notes TEXT, icon TEXT, icon_color TEXT,
      meta TEXT NOT NULL DEFAULT '{}', is_current BOOLEAN NOT NULL DEFAULT 0, in_failover_queue BOOLEAN NOT NULL DEFAULT 0,
      cost_multiplier TEXT NOT NULL DEFAULT '1.0', limit_daily_usd TEXT, limit_monthly_usd TEXT, provider_type TEXT,
      PRIMARY KEY (id, app_type)
    );
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO settings VALUES ('theme', 'dark');
  `);
  db.prepare("INSERT INTO providers (id, app_type, name, settings_config, created_at, sort_index, is_current) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "official-claude",
    "claude",
    "Claude Official",
    JSON.stringify({ env: {} }),
    1,
    0,
    1,
  );
  db.prepare("INSERT INTO providers (id, app_type, name, settings_config, created_at, sort_index, is_current) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "gw-1",
    "claude",
    "My Gateway",
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gw.example.com", ANTHROPIC_AUTH_TOKEN: PROVIDER_KEY, ANTHROPIC_MODEL: "gw-model", API_TIMEOUT_MS: "99" } }),
    2,
    1,
    0,
  );
  db.close();
}

function ccSnapshot(dbPath: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      journal: (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
      tables: (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name),
      current: db.prepare("SELECT id, app_type, is_current FROM providers ORDER BY app_type, id").all() as Array<{ id: string; app_type: string; is_current: number }>,
      settings: db.prepare("SELECT key, value FROM settings").all(),
    };
  } finally {
    db.close();
  }
}

type AgentsListResponse = { agents: Array<Record<string, unknown>> };
type AgentsProvidersResponse = {
  supported: boolean;
  available: boolean;
  selected_provider_id: string | null;
  providers: Array<Record<string, unknown>>;
};

async function setupAgentsRpc(t: test.TestContext, opts?: { seedCcSwitch?: boolean }) {
  enableStrictMode(t);
  const h = makeHarness(t);
  if (opts?.seedCcSwitch) seedCcSwitchDb(h.ccDir);
  const callerRef = { current: DESKTOP };
  const usageCalls: string[] = [];
  const installs: string[] = [];
  const svc = new AgentsService({
    hub: h.hub,
    stateDb: h.stateDb,
    cacheDb: h.cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: h.ccSwitch,
    resolveCaller: () => callerRef.current,
    platform: "macos",
    now: () => h.clock.now,
    installRunner: async (command) => {
      installs.push(command);
      return { exitCode: 0, output: "installed ok" };
    },
    usageReader: async (agent): Promise<SubscriptionUsage> => {
      usageCalls.push(agent);
      return {
        agent,
        status: "ok",
        plan: "Max 5x",
        windows: [{ name: "five_hour", usedPercent: 12.5, resetsAt: "2026-12-01T12:00:00Z" }],
        queriedAt: h.clock.now,
      };
    },
  });
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(h.hub, callerRef));
  const { clientMesh, aap } = await mountMesh(t, [svc, aaAgents, aaSessions]);
  return { h, svc, callerRef, usageCalls, installs, clientMesh, aap };
}

test("aa.v3.Agents strict contract, targeted instance validation, list capabilities, and 30s scan cache", { timeout: 30_000 }, async (t) => {
  const { h, svc, clientMesh } = await setupAgentsRpc(t);

  assert.equal(contractWarnings(AgentsService).length, 0);
  const contract = renderContract([svc]);
  for (const method of ["list", "watch", "refresh_scan", "refresh_sessions", "get_settings", "update_settings", "add_custom", "remove_custom", "enable", "disable", "restart", "install", "sign_in", "auth_status", "sign_out", "list_providers", "list_provider_bindings", "switch_provider", "save_provider", "remove_provider", "subscription_usage"]) {
    assert.ok(contract.includes(`"${method}"`), `contract lacks ${method}`);
  }

  // targeted: the instance is mandatory
  await expectCode(clientMesh.unary("aa.v3.Agents", "list", {}), "invalid_argument");

  // list + scan cache (30s) + refresh_scan
  const first = await unary<AgentsListResponse>(clientMesh, "list");
  const claudeInfo = first.agents.find((a) => a.agent_id === "claude")!;
  assert.equal(first.agents.find((a) => a.agent_id === "codex")!.auto_title, true);
  assert.equal(claudeInfo.auto_title, undefined);
  assert.equal(claudeInfo.installed, true);
  assert.equal(claudeInfo.program, "/usr/local/bin/claude");
  assert.equal(claudeInfo.enabled, false);
  assert.equal(claudeInfo.status, "disabled");
  assert.equal(claudeInfo.usage_supported, true);
  assert.equal(claudeInfo.cc_switch_supported, true);
  const agyInfo = first.agents.find((a) => a.agent_id === "antigravity")!;
  assert.equal(agyInfo.usage_supported, true);
  assert.equal(agyInfo.cc_switch_supported, true);
  const piInfo = first.agents.find((a) => a.agent_id === "pi")!;
  assert.equal(piInfo.usage_supported, false);
  assert.equal(piInfo.cc_switch_supported, true);
  const cursorInfo = first.agents.find((a) => a.agent_id === "cursor")!;
  assert.equal(cursorInfo.usage_supported, false);
  assert.equal(cursorInfo.cc_switch_supported, false);
  assert.ok((claudeInfo.install_methods as unknown[]).length > 0);
  assert.equal(piInfo.installed, false);
  const probesAfterFirst = h.probeCalls.n;
  assert.ok(probesAfterFirst > 0);
  await unary<AgentsListResponse>(clientMesh, "list");
  assert.equal(h.probeCalls.n, probesAfterFirst, "served from the 30s cache");
  h.clock.now += 31_000;
  await unary<AgentsListResponse>(clientMesh, "list");
  assert.ok(h.probeCalls.n > probesAfterFirst, "stale after 30s");
  const probesBeforeForce = h.probeCalls.n;
  await unary<AgentsListResponse>(clientMesh, "refresh_scan");
  assert.ok(h.probeCalls.n > probesBeforeForce, "refresh_scan always scans");
});

test("aa.v3.Agents write-only env settings, enable/restart lifecycle, watch stream, and debounced refresh_sessions", { timeout: 30_000 }, async (t) => {
  const { h, clientMesh } = await setupAgentsRpc(t);

  // settings: env values are write-only; claude rejects CLI args (`supports_args: false`), codex appends extra args
  await expectCode(
    unary(clientMesh, "update_settings", { agent_id: "claude", args: ["--flag"] }),
    "invalid_argument",
    "args_unsupported",
  );
  const updated = await unary<{ settings: Record<string, unknown>; restart_required: boolean; restarted: boolean }>(clientMesh, "update_settings", {
    agent_id: "claude",
    command: "/opt/custom/claude",
    env_set: { SECRET_TOKEN: ENV_SECRET, OTHER: "1" },
  });
  assert.deepEqual(updated.settings.env_keys, ["OTHER", "SECRET_TOKEN"]);
  assert.equal(updated.settings.supports_args, false);
  assert.deepEqual(updated.settings.base_args, []);
  assert.equal(updated.restart_required, false, "not running");
  const settings = await unary<Record<string, unknown>>(clientMesh, "get_settings", { agent_id: "claude" });
  assert.equal(settings.command, "/opt/custom/claude");
  assert.equal(settings.args, null);
  assert.equal((await unary<AgentsListResponse>(clientMesh, "list")).agents.find((a) => a.agent_id === "claude")!.customized, true);
  assert.ok(!JSON.stringify([updated, settings, await unary(clientMesh, "list")]).includes(ENV_SECRET));
  const edited = await unary<{ settings: Record<string, unknown> }>(clientMesh, "update_settings", { agent_id: "claude", env_remove: ["OTHER"] });
  assert.deepEqual(edited.settings.env_keys, ["SECRET_TOKEN"]);
  const resolved = await h.hub.resolveSpec("claude");
  assert.ok(resolved.ok);
  if (resolved.ok) {
    assert.equal(resolved.spec.env.SECRET_TOKEN, ENV_SECRET);
    assert.equal(resolved.spec.command, "/opt/custom/claude");
    assert.equal(resolved.spec.env.CLAUDE_CODE_EXECUTABLE, "/opt/custom/claude");
    assert.deepEqual(resolved.spec.args, []);
  }
  await unary(clientMesh, "update_settings", { agent_id: "claude", command: null });
  const resolvedDefault = await h.hub.resolveSpec("claude");
  assert.ok(resolvedDefault.ok);
  if (resolvedDefault.ok) {
    assert.equal(resolvedDefault.spec.env.CLAUDE_CODE_EXECUTABLE, "/usr/local/bin/claude");
  }
  assert.ok(h.logStore.list({ limit: 1000 }).entries.every((e) => !JSON.stringify(e).includes(ENV_SECRET)), "no env value in logs");

  // enable answers at once (`starting`) and starts in the background; list / watch show when it runs
  const enabled = await unary<Record<string, unknown>>(clientMesh, "enable", { agent_id: "claude" });
  assert.equal(enabled.status, "starting");
  assert.equal(enabled.enabled, true);
  await waitFor(async () => {
    const info = (await unary<AgentsListResponse>(clientMesh, "list")).agents.find((a) => a.agent_id === "claude")!;
    return info.status === "running" ? info : null;
  }, "claude running after enable");
  assert.equal(h.instances.claude!.length, 1, "one process, not one per call");
  const needs = await unary<{ restart_required: boolean; restarted: boolean }>(clientMesh, "update_settings", { agent_id: "claude", env_set: { EXTRA: "1" } });
  assert.equal(needs.restart_required, true);
  assert.equal((await unary<AgentsListResponse>(clientMesh, "list")).agents.find((a) => a.agent_id === "claude")!.restart_required, true);
  const startsBefore = h.instances.claude!.length;
  const restarted = await unary<Record<string, unknown>>(clientMesh, "restart", { agent_id: "claude" });
  assert.equal(restarted.status, "running");
  assert.equal(restarted.restart_required, false);
  assert.equal(h.instances.claude!.length, startsBefore + 1);
  const immediate = await unary<{ restart_required: boolean; restarted: boolean }>(clientMesh, "update_settings", { agent_id: "claude", env_set: { EXTRA: "2" }, restart_if_running: true });
  assert.equal(immediate.restarted, true);
  assert.equal(h.instances.claude!.length, startsBefore + 2);
  await expectCode(unary(clientMesh, "restart", { agent_id: "codex" }), "invalid_argument");

  // watch: snapshot first, then upserts
  const stream = clientMesh.serverStream<Record<string, never>, { type: string; agents?: unknown[]; agent?: { agent_id: string; status: string } }>("aa.v3.Agents", "watch", {}, { instance: INSTANCE });
  const snapshotFrame = await stream.next();
  assert.equal(snapshotFrame.value.type, "snapshot");
  await unary(clientMesh, "enable", { agent_id: "codex" });
  let sawCodex = false;
  for (let i = 0; i < 10 && !sawCodex; i++) {
    const ev = await stream.next();
    if (ev.value.type === "upsert" && ev.value.agent?.agent_id === "codex" && ev.value.agent.status === "running") sawCodex = true;
  }
  assert.ok(sawCodex);
  await stream.cancel("done");

  // refresh_sessions (RPC)
  h.clock.now += 5_000;
  const refreshed = await unary<{ refreshed: string[]; skipped: Record<string, string> }>(clientMesh, "refresh_sessions", { agent_id: "claude" });
  assert.deepEqual(refreshed.refreshed, ["claude"]);
  const debounced = await unary<{ refreshed: string[]; skipped: Record<string, string> }>(clientMesh, "refresh_sessions", { agent_id: "claude" });
  assert.deepEqual(debounced.skipped, { claude: "debounced" });
  await expectCode(unary(clientMesh, "refresh_sessions", { agent_id: "nope" }), "not_found");
});

test("aa.v3.Agents custom agents, catalog install, sign-in methods, and cached subscription usage", { timeout: 30_000 }, async (t) => {
  const { h, usageCalls, installs, clientMesh, aap } = await setupAgentsRpc(t);

  // custom agents
  await expectCode(unary(clientMesh, "add_custom", { agent_id: "bad:id", name: "X", protocol: "acp", command: "x" }), "invalid_argument", "invalid_agent_id");
  await expectCode(unary(clientMesh, "add_custom", { agent_id: "claude", name: "X", protocol: "acp", command: "x" }), "failed_precondition", "agent_exists");
  h.stores.mine = new AgentStore(1, "mine", [{ id: "mine_1", cwd: "/work/mine", title: "Custom agent session" }]);
  const added = await unary<Record<string, unknown>>(clientMesh, "add_custom", {
    agent_id: "mine",
    name: "My Agent",
    protocol: "acp",
    command: "/opt/my-agent",
    args: ["--acp"],
    env: { MY_KEY: "super-secret-custom" },
    enabled: true,
  });
  assert.equal(added.kind, "custom");
  assert.equal(added.protocol, "acp");
  assert.equal(added.status, "running");
  assert.equal(h.stateDb.getCustomAgent("mine")!.protocol, "acp");
  const customSettings = await unary<Record<string, unknown>>(clientMesh, "get_settings", { agent_id: "mine" });
  assert.deepEqual(customSettings.env_keys, ["MY_KEY"]);
  assert.ok(!JSON.stringify(customSettings).includes("super-secret-custom"));
  await h.hub.refreshSessions({ agentId: "mine", force: true });
  assert.ok((await aap.getSessions()).sessions.some((s) => s.id === "mine:mine_1"));
  const nativeAap = await unary<Record<string, unknown>>(clientMesh, "add_custom", { agent_id: "native-aap", name: "Native", protocol: "aap", command: "/opt/native" });
  assert.equal(nativeAap.protocol, "aap");
  assert.equal(h.stateDb.getCustomAgent("native-aap")!.protocol, "aap");
  assert.equal(nativeAap.enabled, false);
  const removedCustom = await unary<{ removed: boolean }>(clientMesh, "remove_custom", { agent_id: "mine" });
  assert.equal(removedCustom.removed, true);
  assert.equal(h.stateDb.getCustomAgent("mine"), null);
  assert.ok(!(await aap.getSessions()).sessions.some((s) => s.id.startsWith("mine:")));
  assert.equal(h.stateDb.listSessionsMeta({ agentId: "mine" }).length, 0);
  await expectCode(unary(clientMesh, "remove_custom", { agent_id: "claude" }), "invalid_argument", "builtin_agent");
  assert.equal(h.instances.mine![0]!.closed, true);

  // install: commands come from the catalog
  const installed = await unary<Record<string, unknown>>(clientMesh, "install", { agent_id: "pi", method: "npm" });
  assert.equal(installed.state, "succeeded");
  assert.equal(installed.method, "npm");
  assert.deepEqual(installs, ["npm install -g --ignore-scripts @earendil-works/pi-coding-agent"]);
  assert.equal(installed.output, "installed ok");
  await expectCode(unary(clientMesh, "install", { agent_id: "mine" }), "invalid_argument");
  await expectCode(unary(clientMesh, "install", { agent_id: "pi", method: "winget" }), "invalid_argument", "no_install_method");

  // sign-in
  await unary(clientMesh, "enable", { agent_id: "claude" });
  await waitFor(async () => {
    const info = (await unary<AgentsListResponse>(clientMesh, "list")).agents.find((a) => a.agent_id === "claude")!;
    return info.status === "running" ? info : null;
  }, "claude running before sign_in");
  const terminal = await unary<{ status: string; terminal?: { command: string; args: string[] } }>(clientMesh, "sign_in", { agent_id: "codex" });
  assert.deepEqual(terminal, { status: "terminal", terminal: { command: "/usr/local/bin/codex", args: ["login"] } });
  const claudeTerminal = await unary<{ status: string; terminal?: { command: string; args: string[] } }>(clientMesh, "sign_in", { agent_id: "claude" });
  assert.deepEqual(claudeTerminal, { status: "terminal", terminal: { command: "/usr/local/bin/claude", args: ["auth", "login"] } });
  const viaAgent = await unary<{ status: string }>(clientMesh, "sign_in", { agent_id: "claude", method_id: "mock-login" });
  assert.equal(viaAgent.status, "authenticated");
  assert.equal(h.instances.claude!.at(-1)!.callsOf("authenticate").at(-1)!.methodId, "mock-login");
  // `pi` launches an interactive terminal (`/login`), while desktop-app `dsh` has no CLI sign-in command.
  const piTerminal = await unary<{ status: string; terminal?: { command: string; args: string[] } }>(clientMesh, "sign_in", { agent_id: "pi" });
  assert.equal(piTerminal.status, "terminal");
  assert.deepEqual(piTerminal.terminal?.args, []);
  assert.match(piTerminal.terminal?.command ?? "", /(?:^|[\\/])pi(?:\.cmd|\.exe)?$/i);
  await expectCode(unary(clientMesh, "sign_in", { agent_id: "dsh" }), "invalid_argument", "method_required");

  // subscription usage: 60s TTL in cache.db
  const u1 = await unary<{ supported: boolean; cached: boolean; usage: { plan: string; windows: Array<{ used_percent: number }> } | null }>(clientMesh, "subscription_usage", { agent_id: "claude" });
  assert.equal(u1.cached, false);
  assert.equal(u1.usage?.plan, "Max 5x");
  assert.equal(u1.usage?.windows[0]?.used_percent, 12.5);
  const u2 = await unary<{ cached: boolean }>(clientMesh, "subscription_usage", { agent_id: "claude" });
  assert.equal(u2.cached, true);
  assert.deepEqual(usageCalls, ["claude"]);
  await unary(clientMesh, "subscription_usage", { agent_id: "claude", refresh: true });
  assert.deepEqual(usageCalls, ["claude", "claude"]);
  assert.deepEqual(await unary(clientMesh, "subscription_usage", { agent_id: "pi" }), { agent_id: "pi", supported: false, cached: false, usage: null });
});

test("aa.v3.Agents CC Switch providers and Model Gateway bindings never leak API keys into state.db or logs", { timeout: 30_000 }, async (t) => {
  const { h, clientMesh } = await setupAgentsRpc(t, { seedCcSwitch: true });

  // Enable claude so switch_provider flags restart_required on a running runtime.
  await unary(clientMesh, "enable", { agent_id: "claude" });
  await waitFor(async () => {
    const info = (await unary<AgentsListResponse>(clientMesh, "list")).agents.find((a) => a.agent_id === "claude")!;
    return info.status === "running" ? info : null;
  }, "claude running before provider tests");

  // ── CC Switch providers ──
  const dbPath = path.join(h.ccDir, "cc-switch.db");
  const before = ccSnapshot(dbPath);
  const providers = await unary<AgentsProvidersResponse>(clientMesh, "list_providers", { agent_id: "claude" });
  assert.equal(providers.supported, true);
  assert.equal(providers.available, true);
  assert.equal(providers.selected_provider_id, "official-claude");
  assert.deepEqual(providers.providers.map((p) => p.id), ["official-claude", "gw-1"]);
  const gw = providers.providers.find((p) => p.id === "gw-1")!;
  assert.equal(gw.has_key, true);
  assert.equal(gw.base_url, "https://gw.example.com");
  assert.equal(gw.official, false);
  assert.equal(providers.providers.find((p) => p.id === "official-claude")!.official, true);
  assert.equal(providers.providers.find((p) => p.id === "official-claude")!.current, true);
  assert.ok(!JSON.stringify(providers).includes(PROVIDER_KEY));
  const piProviders = await unary<AgentsProvidersResponse & { capabilities: Record<string, unknown> | null }>(clientMesh, "list_providers", { agent_id: "pi" });
  assert.equal(piProviders.supported, true);
  assert.equal(piProviders.capabilities?.requires_model, true);
  const cursorProviders = await unary<AgentsProvidersResponse & { capabilities: Record<string, unknown> | null }>(clientMesh, "list_providers", { agent_id: "cursor" });
  assert.equal(cursorProviders.supported, false);
  assert.equal(cursorProviders.capabilities, null);

  assert.ok(!rawDbBytes(h.stateDb.dbPath).includes(PROVIDER_KEY), "no key copied into state.db");
  assert.ok(h.logStore.list({ limit: 1000 }).entries.every((e) => !JSON.stringify(e).includes(PROVIDER_KEY) && !JSON.stringify(e).includes(ENV_SECRET)), "no env value in logs");

  // save: add one, edit one; refuse official; remove: refuse the current one
  const newProvider = await unary<Record<string, unknown>>(clientMesh, "save_provider", {
    agent_id: "claude",
    name: "Second Gateway",
    base_url: "https://two.example.com",
    api_key: "sk-two",
    model: "two-model",
  });
  assert.equal(newProvider.has_key, true);
  assert.ok(!JSON.stringify(newProvider).includes("sk-two"));
  assert.equal(newProvider.current, false);
  const edit = await unary<Record<string, unknown>>(clientMesh, "save_provider", { agent_id: "claude", provider_id: "gw-1", name: "My Gateway 2", base_url: "https://gw2.example.com" });
  assert.equal(edit.name, "My Gateway 2");
  assert.equal(edit.base_url, "https://gw2.example.com");
  assert.equal(edit.has_key, true, "key kept when not sent");
  assert.equal(edit.model, "gw-model");
  await expectCode(unary(clientMesh, "save_provider", { agent_id: "claude", provider_id: "official-claude", name: "x", base_url: "https://x" }), "failed_precondition", "provider_official");
  await expectCode(unary(clientMesh, "save_provider", { agent_id: "claude", name: "No key", base_url: "https://x" }), "invalid_argument", "provider_invalid");
  await expectCode(unary(clientMesh, "save_provider", { agent_id: "claude", provider_id: "missing", name: "x", base_url: "https://x" }), "not_found", "provider_not_found");
  await expectCode(unary(clientMesh, "remove_provider", { agent_id: "claude", provider_id: "official-claude" }), "failed_precondition", "provider_current");
  const rm = await unary<{ removed: boolean }>(clientMesh, "remove_provider", { agent_id: "claude", provider_id: String(newProvider.id) });
  assert.equal(rm.removed, true);
  // switch_provider switches CC Switch globally (is_current + live settings), invalidates usage cache, and flags restart
  const switchedToGw = await unary<{ agent_id: string; provider_id: string | null; restart_required: boolean; restarted: boolean }>(
    clientMesh,
    "switch_provider",
    { agent_id: "claude", provider_id: "gw-1" },
  );
  assert.equal(switchedToGw.provider_id, "gw-1");
  assert.equal(switchedToGw.restart_required, true);
  assert.equal(h.cacheDb.getSubscriptionUsage("claude"), null);
  assert.equal(h.stateDb.getAgentConfig("claude")!.providerId, null);
  assert.equal((await unary<AgentsProvidersResponse>(clientMesh, "list_providers", { agent_id: "claude" })).selected_provider_id, "gw-1");
  const switchedBack = await unary<{ provider_id: string | null }>(clientMesh, "switch_provider", {
    agent_id: "claude",
    provider_id: "official-claude",
  });
  assert.equal(switchedBack.provider_id, "official-claude");
  // removing a non-current provider succeeds
  await unary(clientMesh, "remove_provider", { agent_id: "claude", provider_id: "gw-1" });
  assert.equal(h.stateDb.getAgentConfig("claude")!.providerId, null);

  // ── Model Gateway provider bindings + list_provider_bindings (keys never leak into state.db) ──
  const boundKey = "sk-bound-secret-never-in-statedb";
  const boundProvider = await unary<Record<string, unknown>>(clientMesh, "save_provider", {
    agent_id: "claude",
    name: "Cloud Profile A",
    base_url: "https://cloud-a.example.com/anthropic",
    api_key: boundKey,
    api_format: "anthropic-messages",
    model: "claude-opus-4-6",
    model_specs: [{ id: "claude-opus-4-6", name: "Opus 4.6", reasoning: "high" }],
    source_provider_id: "prof-cloud-a",
    source_format: "anthropic-messages",
    applied_hash: "sha256-hash-v1",
    applied_summary: {
      name: "Cloud Profile A",
      base_url: "https://cloud-a.example.com/anthropic",
      key_fingerprint: "deadbeef",
      format: "anthropic-messages",
      models: ["claude-opus-4-6"],
      model_names: { "claude-opus-4-6": "Opus 4.6" },
      model_reasoning: { "claude-opus-4-6": "high" },
    },
  });
  assert.equal(boundProvider.source_provider_id, "prof-cloud-a");
  assert.equal(boundProvider.applied_hash, "sha256-hash-v1");
  assert.ok(!rawDbBytes(h.stateDb.dbPath).includes(boundKey), "bound API key must never enter state.db");

  type BindingsResp = {
    bindings: Array<Record<string, unknown>>;
    agents: Array<Record<string, unknown>>;
  };
  const bindingsResp = await unary<BindingsResp>(clientMesh, "list_provider_bindings");
  assert.equal(bindingsResp.bindings.length, 1);
  assert.equal(bindingsResp.bindings[0]!.agent_id, "claude");
  assert.equal(bindingsResp.bindings[0]!.local_provider_id, boundProvider.id);
  assert.equal(bindingsResp.bindings[0]!.source_provider_id, "prof-cloud-a");
  assert.equal(bindingsResp.bindings[0]!.source_format, "anthropic-messages");
  assert.equal(bindingsResp.bindings[0]!.is_current, false);
  assert.ok(!JSON.stringify(bindingsResp).includes(boundKey));
  const claudeAgentBindingState = bindingsResp.agents.find((a) => a.agent_id === "claude")!;
  assert.equal(claudeAgentBindingState.installed, true);
  assert.equal(claudeAgentBindingState.proxy_active, false);
  assert.equal(claudeAgentBindingState.current_provider_id, "official-claude");

  const listedWithBinding = await unary<AgentsProvidersResponse & { proxy_active?: boolean }>(clientMesh, "list_providers", { agent_id: "claude" });
  assert.equal(listedWithBinding.proxy_active, false);
  const boundListed = listedWithBinding.providers.find((p) => p.id === boundProvider.id)!;
  assert.equal(boundListed.source_provider_id, "prof-cloud-a");
  assert.equal(boundListed.applied_hash, "sha256-hash-v1");

  // Manual edit without binding metadata detaches the binding (becomes device-only)
  const detached = await unary<Record<string, unknown>>(clientMesh, "save_provider", {
    agent_id: "claude",
    provider_id: String(boundProvider.id),
    name: "Manual Override",
    base_url: "https://manual.example.com",
  });
  assert.equal(detached.source_provider_id, null);
  assert.equal((await unary<BindingsResp>(clientMesh, "list_provider_bindings")).bindings.length, 0);

  // Re-attach then remove cleans up state.db binding
  await unary(clientMesh, "save_provider", {
    agent_id: "claude",
    provider_id: String(boundProvider.id),
    name: "Cloud Profile A",
    base_url: "https://cloud-a.example.com/anthropic",
    source_provider_id: "prof-cloud-a",
    source_format: "anthropic-messages",
    applied_hash: "sha256-hash-v2",
    applied_summary: {
      name: "Cloud Profile A",
      base_url: "https://cloud-a.example.com/anthropic",
      key_fingerprint: "deadbeef",
      format: "anthropic-messages",
      models: [],
    },
  });
  assert.equal((await unary<BindingsResp>(clientMesh, "list_provider_bindings")).bindings.length, 1);
  await unary(clientMesh, "remove_provider", { agent_id: "claude", provider_id: String(boundProvider.id) });
  assert.equal((await unary<BindingsResp>(clientMesh, "list_provider_bindings")).bindings.length, 0);
  assert.equal(h.stateDb.listProviderBindings().length, 0);

  // CC Switch's own state is back to official-claude, with schema and other tables preserved
  const after = ccSnapshot(dbPath);
  assert.equal(after.journal, before.journal);
  assert.deepEqual(after.tables, before.tables);
  assert.deepEqual(after.settings, before.settings);
  assert.deepEqual(after.current.map((r) => [r.id, r.is_current]), [["official-claude", 1]]);
});

test("aa.v3.Agents refuses MCP and control-plane callers while permitting remote paired clients", { timeout: 20_000 }, async (t) => {
  const { callerRef, clientMesh } = await setupAgentsRpc(t);

  for (const who of [MCP, CONTROL_PLANE]) {
    callerRef.current = who;
    for (const [method, args] of [
      ["list", {}],
      ["enable", { agent_id: "claude" }],
      ["list_providers", { agent_id: "claude" }],
      ["list_provider_bindings", {}],
      ["update_settings", { agent_id: "codex", args: ["x"] }],
      ["auth_status", { agent_id: "claude" }],
      ["sign_out", { agent_id: "claude" }],
    ] as const) {
      const err = await expectCode(unary(clientMesh, method, { ...args }), "permission_denied", "mcp_forbidden");
      assert.ok(err instanceof MeshCallError);
    }
  }
  callerRef.current = PHONE;
  assert.ok((await unary<AgentsListResponse>(clientMesh, "list")).agents.length > 0);
});

test("hub: enabling answers `starting` at once and a failed background start is visible as `error`", async (t) => {
  const h = makeHarness(t);
  h.stores.claude!.startDelayMs = 50;
  const started = await h.hub.enableAgentSoon("claude");
  assert.equal(started.enabled, true);
  assert.equal(started.status, "starting", "the RPC does not wait for the process");
  await waitFor(() => (h.hub.runtimeInfo("claude").status === "running" ? true : null), "claude running");

  h.stores.codex!.failStart = true;
  const failing = await h.hub.enableAgentSoon("codex");
  assert.equal(failing.status, "starting");
  const failed = await waitFor(() => {
    const info = h.hub.runtimeInfo("codex");
    return info.status === "error" ? info : null;
  }, "codex error");
  assert.match(String(failed.last_error), /refuses to start/);
});

test("hub: refusals say why in `reason`, and an agent that wants signing in lists the ways to do it", async (t) => {
  const h = makeHarness(t);
  const call = (fn: () => Promise<unknown>) => fn().then(() => null, (err: { details?: Record<string, unknown> }) => err);

  const unknown = await call(() => h.hub.inspectContext({ agent: "nope" }, {}));
  assert.equal((unknown as { details?: { reason?: string } }).details?.reason, "unknown_agent");

  await h.hub.disableAgent("codex");
  const disabled = await call(() => h.hub.inspectContext({ agent: "codex" }, {}));
  assert.equal((disabled as { details?: { reason?: string } }).details?.reason, "agent_disabled");

  await h.hub.enableAgent("claude");
  h.stores.claude!.authRequired = true;
  const needed = (await call(() => h.hub.createSession({ agent: "claude", cwd: "/work/alpha" }, {}))) as {
    code: string;
    details: { reason: string; agent_message: string; auth_methods: Array<{ id: string; kind: string }> };
  };
  assert.equal(needed.code, "unauthenticated");
  assert.equal(needed.details.reason, "agent_auth_required");
  assert.match(needed.details.agent_message, /Authentication required/);
  const ids = needed.details.auth_methods.map((m) => `${m.kind}:${m.id}`);
  assert.ok(ids.includes("agent:mock-login"), `the agent's own way is offered: ${ids.join(",")}`);
  assert.deepEqual(ids, ["agent:mock-login", "terminal:aa:program"], "Claude offers both its runtime auth method and `claude auth login`");
});

// ── 5. CC Switch store on its own ─────────────────────────────────────────────────────────────────────────────────

test("CcSwitchStore: missing database lists nothing, save creates a compatible 0700/0600 database, official rows are not edited", async (t) => {
  const root = makeTempDir(t, "aa-s3a-ccstore-");
  const dir = path.join(root, "nested", ".cc-switch");
  const store = new CcSwitchStore(dir, {
    claudeDir: path.join(root, "claude"),
    codexHome: path.join(root, "codex"),
    agyConfigPath: path.join(root, "gemini", "config.json"),
    tombstoneMs: 0,
  });
  assert.deepEqual(store.list("claude"), { available: false, providers: [] });
  assert.deepEqual(store.list("codex"), { available: false, providers: [] });
  assert.equal(existsSync(dir), false, "listing never creates anything");
  assert.deepEqual(store.remove("claude", "x"), { removed: false });
  assert.throws(() => store.save("claude", { name: "x", baseUrl: "https://x" }, "id-1"), /no providers/);
  assert.equal(store.resolveLaunchEnv("claude", "nope").error?.includes("gone"), true);

  const saved = store.save("codex", { name: "Relay", baseUrl: "https://relay.example.com/v1/", apiKey: "sk-relay", model: "gpt-x" });
  assert.equal(saved.hasKey, true);
  assert.equal(saved.baseUrl, "https://relay.example.com/v1/");
  assert.equal(saved.model, "gpt-x");
  assert.equal(saved.current, false);
  assert.ok(!JSON.stringify(saved).includes("sk-relay"));
  if (process.platform !== "win32") {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(dir, "cc-switch.db")).mode & 0o777, 0o600);
  }
  const db = new DatabaseSync(path.join(dir, "cc-switch.db"), { readOnly: true });
  const cols = (db.prepare("PRAGMA table_info(providers)").all() as Array<{ name: string }>).map((c) => c.name);
  db.close();
  for (const col of ["id", "app_type", "name", "settings_config", "website_url", "category", "created_at", "sort_index", "notes", "icon", "icon_color", "meta", "is_current", "in_failover_queue", "cost_multiplier", "limit_daily_usd", "limit_monthly_usd", "provider_type"]) {
    assert.ok(cols.includes(col), `column ${col}`);
  }
  assert.deepEqual(store.list("codex").providers.map((p) => p.name), ["Relay"]);
  assert.deepEqual(store.list("claude").providers, []);

  // codex launch env: address, key and model; the key stays out of the listing
  const env = store.resolveLaunchEnv("codex", saved.id).env!;
  assert.equal(env.OPENAI_BASE_URL, "https://relay.example.com/v1");
  assert.equal(env.OPENAI_API_KEY, "sk-relay");
  assert.equal(JSON.parse(env.CODEX_CONFIG!).model, "gpt-x");
  // edit keeps key + other keys; remove works for a non-current row
  const edited = store.save("codex", { name: "Relay 2", baseUrl: "https://relay2.example.com", model: "" }, saved.id);
  assert.equal(edited.model, undefined);
  assert.equal(store.resolveLaunchEnv("codex", saved.id).env!.OPENAI_API_KEY, "sk-relay");
  assert.deepEqual(store.remove("codex", saved.id), { removed: true });
  assert.deepEqual(store.list("codex").providers, []);
});

test("launch spec: catalog → agent_configs / custom_agents, native executable wiring, extra-args append, and stable fingerprint", () => {
  const base = resolveAgentLaunchSpec({ agentId: "claude", catalog: AGENT_CATALOG, config: null, custom: null, program: "/bin/claude" });
  assert.ok(base.ok);
  if (!base.ok) return;
  assert.equal(base.spec.command, "/bin/claude");
  assert.deepEqual(base.spec.args, []);
  assert.equal(base.spec.env.CLAUDE_CODE_EXECUTABLE, "/bin/claude");
  assert.equal(base.spec.native, "claude");
  assert.equal(base.spec.protocol, "aap");
  // claude command override maps directly into CLAUDE_CODE_EXECUTABLE and ignores CLI args
  const claudeOverride = resolveAgentLaunchSpec({
    agentId: "claude",
    catalog: AGENT_CATALOG,
    config: { agentId: "claude", enabled: true, command: "/custom/claude", args: ["--ignored"], env: { A: "1" }, gateway: null, providerId: null, scratchDirs: null, agyAppDataDir: null, autoTitle: null, updatedAt: "" },
    custom: null,
    program: "/bin/claude",
  });
  assert.ok(claudeOverride.ok);
  assert.equal(claudeOverride.spec.command, "/custom/claude");
  assert.equal(claudeOverride.spec.env.CLAUDE_CODE_EXECUTABLE, "/custom/claude");
  assert.deepEqual(claudeOverride.spec.args, []);

  const pi = resolveAgentLaunchSpec({ agentId: "pi", catalog: AGENT_CATALOG, config: null, custom: null, program: "/bin/pi" });
  assert.ok(pi.ok && pi.spec.native === "pi" && pi.spec.protocol === "aap");
  assert.equal(pi.spec.command, "/bin/pi");
  assert.equal(pi.spec.env.PI_EXECUTABLE, "/bin/pi");
  assert.deepEqual(pi.spec.args, []);
  // extra args on native pi pass straight through to the Pi worker
  const piExtra = resolveAgentLaunchSpec({
    agentId: "pi",
    catalog: AGENT_CATALOG,
    config: { agentId: "pi", enabled: true, command: null, args: ["--no-extensions", "--verbose"], env: null, gateway: null, providerId: null, scratchDirs: null, agyAppDataDir: null, autoTitle: null, updatedAt: "" },
    custom: null,
    program: "/bin/pi",
  });
  assert.ok(piExtra.ok && piExtra.spec.native === "pi" && piExtra.spec.protocol === "aap");
  assert.deepEqual(piExtra.spec.args, ["--no-extensions", "--verbose"]);

  const agy = resolveAgentLaunchSpec({ agentId: "antigravity", catalog: AGENT_CATALOG, config: null, custom: null, program: "/bin/agy" });
  assert.ok(agy.ok && agy.spec.command === "/bin/agy" && agy.spec.args[0] === "acp");
  // antigravity is driven by the native AAP adapter; it speaks ACP (`agy acp`), so `protocol` stays `acp`
  assert.ok(agy.ok && agy.spec.native === "agy" && agy.spec.protocol === "acp");

  const codexSpec = resolveAgentLaunchSpec({ agentId: "codex", catalog: AGENT_CATALOG, config: null, custom: null, program: "/bin/codex" });
  assert.ok(codexSpec.ok && codexSpec.spec.native === "codex" && codexSpec.spec.protocol === "aap");
  assert.equal(codexSpec.spec.command, "/bin/codex");
  assert.deepEqual(codexSpec.spec.args, ["app-server"]);
  assert.equal(codexSpec.spec.env.CODEX_PATH, "/bin/codex");
  const codexOverride = resolveAgentLaunchSpec({
    agentId: "codex",
    catalog: AGENT_CATALOG,
    config: { agentId: "codex", enabled: true, command: "/custom/codex", args: ["-c", "model=\"o3\""], env: null, gateway: null, providerId: null, scratchDirs: null, agyAppDataDir: null, autoTitle: null, updatedAt: "" },
    custom: null,
    program: "/bin/codex",
  });
  assert.ok(codexOverride.ok);
  assert.equal(codexOverride.spec.command, "/custom/codex");
  assert.equal(codexOverride.spec.env.CODEX_PATH, "/custom/codex");
  assert.deepEqual(codexOverride.spec.args, ["app-server", "-c", "model=\"o3\""]);

  const minimax = resolveAgentLaunchSpec({ agentId: "minimax", catalog: AGENT_CATALOG, config: null, custom: null, program: "/bin/mcode" });
  assert.ok(minimax.ok && minimax.spec.protocol === "acp" && minimax.spec.native === null);
  assert.equal(minimax.spec.command, "/bin/mcode");
  assert.deepEqual(minimax.spec.args, ["acp"]);
  // direct-CLI ACP extra args append after `acp` without duplicating a legacy leading `acp`
  const minimaxExtra = resolveAgentLaunchSpec({
    agentId: "minimax",
    catalog: AGENT_CATALOG,
    config: { agentId: "minimax", enabled: true, command: null, args: ["--profile", "work"], env: null, gateway: null, providerId: null, scratchDirs: null, agyAppDataDir: null, autoTitle: null, updatedAt: "" },
    custom: null,
    program: "/bin/mcode",
  });
  assert.ok(minimaxExtra.ok);
  assert.deepEqual(minimaxExtra.spec.args, ["acp", "--profile", "work"]);
  const minimaxLegacy = resolveAgentLaunchSpec({
    agentId: "minimax",
    catalog: AGENT_CATALOG,
    config: { agentId: "minimax", enabled: true, command: null, args: ["acp", "--profile", "work"], env: null, gateway: null, providerId: null, scratchDirs: null, agyAppDataDir: null, autoTitle: null, updatedAt: "" },
    custom: null,
    program: "/bin/mcode",
  });
  assert.ok(minimaxLegacy.ok);
  assert.deepEqual(minimaxLegacy.spec.args, ["acp", "--profile", "work"]);

  const minimaxEntry = AGENT_CATALOG.find((a) => a.id === "minimax");
  assert.ok(minimaxEntry);
  assert.deepEqual(minimaxEntry.programs, ["mcode"]);
  assert.deepEqual(minimaxEntry.login, ["login"]);
  assert.deepEqual(minimaxEntry.logout, ["logout"]);
  assert.deepEqual(minimaxEntry.scratchDirs, ["~/.minimax"]);
  assert.ok(minimaxEntry.folders?.includes("~/.minimax-code/bin"));

  const again = resolveAgentLaunchSpec({ agentId: "claude", catalog: AGENT_CATALOG, config: null, custom: null, program: "/bin/claude" });
  assert.ok(again.ok && again.spec.fingerprint === base.spec.fingerprint);
  const changed = resolveAgentLaunchSpec({
    agentId: "claude",
    catalog: AGENT_CATALOG,
    config: { agentId: "claude", enabled: true, command: null, args: null, env: { A: "1" }, gateway: null, providerId: null, scratchDirs: null, agyAppDataDir: null, autoTitle: null, updatedAt: "" },
    custom: null,
    program: "/bin/claude",
  });
  assert.ok(changed.ok && changed.spec.fingerprint !== base.spec.fingerprint && changed.spec.env.A === "1");
  const custom = resolveAgentLaunchSpec({
    agentId: "mine",
    catalog: AGENT_CATALOG,
    config: null,
    custom: { agentId: "mine", name: "Mine", protocol: "aap", command: "/bin/mine", args: ["serve"], env: {}, gateway: null, providerId: null, scratchDirs: [], enabled: true, createdAt: "", updatedAt: "" },
  });
  assert.ok(custom.ok && custom.spec.protocol === "aap" && custom.spec.command === "/bin/mine");
  assert.ok(custom.ok && custom.spec.native === null);
  assert.equal(resolveAgentLaunchSpec({ agentId: "nope", catalog: AGENT_CATALOG, config: null, custom: null }).ok, false);
});

test("Pi native AAP launch resolves Unix/Windows executables directly without npx or pi-acp", () => {
  // 1. Unix managed launcher wires directly into native Pi adapter + PI_EXECUTABLE
  const unixLaunch = resolveAgentLaunchSpec({
    agentId: "pi",
    catalog: AGENT_CATALOG,
    custom: null,
    config: null,
    platform: "macos",
    program: "/Users/me/.pi/agent/bin/pi",
    env: {},
  });
  assert.ok(unixLaunch.ok);
  assert.equal(unixLaunch.spec.native, "pi");
  assert.equal(unixLaunch.spec.protocol, "aap");
  assert.equal(unixLaunch.spec.command, "/Users/me/.pi/agent/bin/pi");
  assert.deepEqual(unixLaunch.spec.args, []);
  assert.equal(unixLaunch.spec.env.PI_EXECUTABLE, "/Users/me/.pi/agent/bin/pi");
  assert.equal(unixLaunch.spec.env.PI_ACP_PI_PACKAGE_DIR, undefined);

  // 2. Windows .cmd shim wires directly into native Pi adapter (PiAgentAdapter handles Windows shim resolution)
  const winLaunch = resolveAgentLaunchSpec({
    agentId: "pi",
    catalog: AGENT_CATALOG,
    custom: null,
    config: null,
    platform: "windows",
    program: "C:\\Users\\me\\.pi\\agent\\bin\\pi.cmd",
    env: {},
  });
  assert.ok(winLaunch.ok);
  assert.equal(winLaunch.spec.native, "pi");
  assert.equal(winLaunch.spec.protocol, "aap");
  assert.equal(winLaunch.spec.command, "C:\\Users\\me\\.pi\\agent\\bin\\pi.cmd");
  assert.equal(winLaunch.spec.env.PI_EXECUTABLE, "C:\\Users\\me\\.pi\\agent\\bin\\pi.cmd");
  assert.deepEqual(winLaunch.spec.args, []);

  // 3. Custom command override replaces both command and PI_EXECUTABLE while passing extra args and custom env
  const override = resolveAgentLaunchSpec({
    agentId: "pi",
    catalog: AGENT_CATALOG,
    custom: null,
    config: {
      agentId: "pi",
      enabled: true,
      command: "/opt/custom-pi/bin/pi",
      args: ["--provider", "anthropic"],
      env: { PI_CODING_AGENT_DIR: "/tmp/custom-pi-dir" },
      gateway: null,
      providerId: null,
      scratchDirs: null,
      agyAppDataDir: null,
      autoTitle: null,
      updatedAt: "",
    },
    platform: "linux",
    program: "/usr/local/bin/pi",
    env: {},
  });
  assert.ok(override.ok);
  assert.equal(override.spec.native, "pi");
  assert.equal(override.spec.protocol, "aap");
  assert.equal(override.spec.command, "/opt/custom-pi/bin/pi");
  assert.equal(override.spec.env.PI_EXECUTABLE, "/opt/custom-pi/bin/pi");
  assert.equal(override.spec.env.PI_CODING_AGENT_DIR, "/tmp/custom-pi-dir");
  assert.deepEqual(override.spec.args, ["--provider", "anthropic"]);
  assert.notEqual(override.spec.fingerprint, unixLaunch.spec.fingerprint);

  // 4. Fallback when scanned program is null falls back to bare `pi` without requiring npx
  const fallback = resolveAgentLaunchSpec({
    agentId: "pi",
    catalog: AGENT_CATALOG,
    custom: null,
    config: null,
    platform: "linux",
    program: null,
    env: {},
  });
  assert.ok(fallback.ok);
  assert.equal(fallback.spec.native, "pi");
  assert.equal(fallback.spec.command, "pi");
  assert.equal(fallback.spec.env.PI_EXECUTABLE, undefined);
});

// ── 6. native AAP child over NDJSON stdio + unread overlay ───────────────────────────────────────────────────────

test("hub: a native AAP child (stdio NDJSON) is driven through the same composite ids; turn end marks unread until someone watches", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const native = new AgentStore(2, "native", [{ id: "n_1", cwd: "/work/native", title: "Native session" }]);
  const nativeCreates: Parameters<AapHandler["createSession"]>[0][] = [];
  const nativeFactory: AgentHandlerFactory = async ({ spec, title, defaultCwd }) => {
    // the "child": an AAP handler served over NDJSON, the hub talks to it through connectStdio
    const clientToAgent = new PassThrough();
    const agentToClient = new PassThrough();
    const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
    const mockConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
    new MockAcpAgent(native, mockConn, agentToClient);
    const adapter = await AcpAgentAdapter.connect(adapterConn, { agentId: spec.agentId, agentTitle: title, defaultCwd, preferredVersion: "auto", strictHardGate: true });
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    serveStdio(adapter, { input: toChild, output: fromChild });
    const client = connectStdio({ input: fromChild, output: toChild });
    const { aapClientToHandler } = await import("../src/runtime/agents/agent-process.js");
    const handler = aapClientToHandler(client);
    const create = handler.createSession;
    handler.createSession = (params, ctx) => {
      nativeCreates.push(params);
      return create(params, ctx);
    };
    return {
      handler,
      protocolVersion: null,
      close: async () => {
        await client.close().catch(() => undefined);
        await adapter.close();
        clientToAgent.end();
      },
      onExit: () => () => undefined,
    };
  };
  const h = makeHarness(t, { stores: {}, hubOptions: { handlerFactory: nativeFactory } });
  h.stateDb.upsertCustomAgent({ agentId: "native", name: "Native AAP", protocol: "aap", command: "/opt/native", args: [], env: {}, gateway: null, providerId: null, enabled: true });
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(h.hub, h.caller));
  const { aap } = await mountMesh(t, [aaAgents, aaSessions]);
  h.hub.start();
  await waitFor(() => h.hub.runtimeInfo("native").status === "running", "native running");
  assert.equal(h.hub.runtimeInfo("native").protocol, "aap");
  await h.hub.refreshSessions({ force: true });
  assert.deepEqual((await aap.getSessions()).sessions.map((s) => s.id), ["native:n_1"]);

  const created = await aap.createSession({ agent: "native", cwd: "/work/native", title: "From AA" });
  assert.equal(nativeCreates.length, 1);
  assert.equal("title" in nativeCreates[0]!, false);
  assert.equal(created.session.title, "From AA");
  const id = created.session.id;
  assert.ok(id.startsWith("native:native_new_"));
  assert.equal((await aap.renameSession(id, "Renamed")).session.title, "Renamed");
  assert.deepEqual(await aap.setSelections(id, { model: "m2" }).then((r) => r.selections.find((s) => s.id === "model")?.value), "m2");
  const sent = await aap.send({ session_id: id, client_msg_id: "n-cm1", parts: [{ type: "text", text: "hello native" }] });
  assert.equal(sent.outcome, "started");
  // nobody watches this session: the finished turn is unread
  await waitFor(() => h.stateDb.getSessionMeta(id)?.unread === true, "unread after the turn");
  assert.equal((await aap.getSession(id)).session.ext?.["aa/unread"], true);
  const snap = await aap.getSnapshot({ session_id: id });
  assert.ok(itemTexts(snap).includes(AGENT_REPLY));
  const user = snap.turns.flatMap((turn) => turn.items).find((i) => i.type === "user");
  assert.equal(user?.ext?.["aa/author_device_id"], "local:desktop");
  // opening it reads it
  const watch = aap.watchSession({ session_id: id })[Symbol.asyncIterator]();
  await watch.next();
  assert.equal(h.stateDb.getSessionMeta(id)!.unread, false);
  await watch.return?.();
  await expectCode(aap.deleteSession(id), "unsupported_capability");
  assert.ok(h.stateDb.getSessionMeta(id));
});

test("hub & AgentsService: re-enable re-emits stored sessions, local rename/delete fallbacks persist across refresh, and cancel_sign_in aborts in-flight sign_in", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const h = makeHarness(t);
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(h.hub, h.caller));
  const agentsSvc = new AgentsService({
    hub: h.hub,
    stateDb: h.stateDb,
    cacheDb: h.cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: h.ccSwitch,
    resolveCaller: () => h.caller.current,
    platform: "macos",
    now: () => h.clock.now,
  });
  const { aap, clientMesh } = await mountMesh(t, [aaAgents, aaSessions, agentsSvc]);

  // 1. Seed a stored session for codex, keep codex disabled, start watching sessions, then enable codex.
  await h.hub.enableAgent("codex");
  await h.hub.refreshSessions({ agentId: "codex", force: true });
  const codexSessions = (await aap.getSessions({ agent: "codex" })).sessions;
  assert.ok(codexSessions.length > 0);
  const targetId = codexSessions[0]!.id;
  await h.hub.disableAgent("codex");

  const ac = new AbortController();
  t.after(() => ac.abort());
  const receivedUpserts: string[] = [];
  const watchTask = (async () => {
    for await (const ev of h.hub.watchSessions({}, { signal: ac.signal })) {
      if (ev.type === "session_upsert") receivedUpserts.push(ev.session.id);
    }
  })();
  await waitFor(() => true, "yield");
  await h.hub.enableAgent("codex");
  await waitFor(() => receivedUpserts.includes(targetId), "re-enabling emits stored sessions to watchers");
  ac.abort();
  await watchTask.catch(() => undefined);

  // 2. Local rename fallback when underlying handler throws unsupported_capability, surviving refreshSessions.
  const rtHandler = (h.hub as unknown as { runtimes: Map<string, { process: { handler: AapHandler | null } }> })
    .runtimes.get("codex")!.process.handler!;
  const origRename = rtHandler.renameSession.bind(rtHandler);
  const origDelete = rtHandler.deleteSession.bind(rtHandler);
  const origAuth = rtHandler.authenticate.bind(rtHandler);

  rtHandler.renameSession = async () => {
    throw new AapError("unsupported_capability", "no native rename");
  };
  const renamed = await aap.renameSession(targetId, "Sticky User Title");
  assert.equal(renamed.session.title, "Sticky User Title");
  await h.hub.refreshSessions({ agentId: "codex", force: true });
  assert.equal((await aap.getSession(targetId)).session.title, "Sticky User Title");
  rtHandler.renameSession = origRename;

  // 3. Deleting a conversation is not supported: the call is refused and nothing is removed. Hiding is only a
  //    metadata flag (`aa/hidden`) that survives a refresh; the conversation stays in the list for clients to drop.
  await assert.rejects(() => aap.deleteSession(targetId));
  assert.ok(h.stateDb.getSessionMeta(targetId), "a refused delete keeps the metadata row");
  h.stateDb.updateSessionMeta(targetId, { hidden: true });
  h.hub.notifySessionMetaChanged(targetId);
  await h.hub.refreshSessions({ agentId: "codex", force: true });
  assert.equal((await aap.getSession(targetId)).session.ext?.["aa/hidden"], true);
  h.stateDb.updateSessionMeta(targetId, { hidden: false });
  h.hub.notifySessionMetaChanged(targetId);
  assert.equal((await aap.getSession(targetId)).session.ext?.["aa/hidden"], false);
  rtHandler.deleteSession = origDelete;

  // 3b. Archiving is an overlay: the conversation stays listed with `aa/archived` set, and survives a refresh.
  const archived = await h.hub.archiveSession({ session_id: targetId, archived: true });
  assert.equal(archived.session.ext?.["aa/archived"], true);
  await h.hub.refreshSessions({ agentId: "codex", force: true });
  assert.equal((await aap.getSession(targetId)).session.ext?.["aa/archived"], true);
  assert.equal(
    (await aap.getSessions({ agent: "codex" })).sessions.find((s) => s.id === targetId)?.ext?.["aa/archived"],
    true,
  );
  assert.equal((await h.hub.archiveSession({ session_id: targetId, archived: false })).session.ext?.["aa/archived"], false);

  // 4. cancel_sign_in aborts an in-flight sign_in even if child authenticate hangs.
  let releaseAuth: (() => void) | null = null;
  rtHandler.authenticate = () =>
    new Promise((resolve) => {
      releaseAuth = () => resolve({ status: "authenticated" });
    });
  t.after(() => releaseAuth?.());

  const signInPromise = clientMesh.unary<Record<string, unknown>, Record<string, unknown>>(
    "aa.v3.Agents",
    "sign_in",
    { agent_id: "codex", method_id: "mock-login" },
    { instance: INSTANCE },
  );
  await waitFor(() => releaseAuth !== null, "sign_in entered authenticate");
  const cancelRes = await clientMesh.unary<{ agent_id: string }, { agent_id: string; cancelled: boolean }>(
    "aa.v3.Agents",
    "cancel_sign_in",
    { agent_id: "codex" },
    { instance: INSTANCE },
  );
  assert.deepEqual(cancelRes, { agent_id: "codex", cancelled: true });
  const signInErr = await expectCode(signInPromise, "cancelled", "sign_in_cancelled");
  assert.ok(signInErr instanceof MeshCallError);
  rtHandler.authenticate = origAuth;
});

test("hub & AgentsService: scratch_dirs defaults/override/validation, no-project AA scratch cwd, and non-restarting updates", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const h = makeHarness(t);
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(h.hub, h.caller));
  const agentsSvc = new AgentsService({
    hub: h.hub,
    stateDb: h.stateDb,
    cacheDb: h.cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: h.ccSwitch,
    resolveCaller: () => h.caller.current,
    platform: "macos",
    now: () => h.clock.now,
  });
  const { aap, clientMesh } = await mountMesh(t, [aaAgents, aaSessions, agentsSvc]);
  await h.hub.enableAgent("codex");

  // 1. AgentsService exposes built-in default_scratch_dirs & effective scratch_dirs
  const listRes = await clientMesh.unary<Record<string, never>, { agents: Array<{ agent_id: string; scratch_dirs: string[]; default_scratch_dirs: string[] }> }>(
    "aa.v3.Agents",
    "list",
    {},
    { instance: INSTANCE },
  );
  const codexInfo = listRes.agents.find((a) => a.agent_id === "codex")!;
  assert.ok(codexInfo.default_scratch_dirs.some((d) => d.endsWith(path.join("Documents", "Codex"))));
  assert.deepEqual(codexInfo.scratch_dirs, codexInfo.default_scratch_dirs);

  // 2. Session inside ~/Documents/Codex is recognized as scratch and does not auto-create a persistent project
  const codexScratchCwd = path.join(os.homedir(), "Documents", "Codex", "2026-10-09", "new-chat");
  await aap.createSession({ agent: "codex", cwd: codexScratchCwd, title: "Codex Scratch" });
  assert.equal(
    h.stateDb.listProjects().some((p) => p.cwd === codexScratchCwd),
    false,
    "scratch session cwd must not auto-register as a persistent project",
  );

  // 2b. OS temp directories resolve to null (temporary conversations); agent worktrees resolve to their parent repo
  //     and never auto-register the worktree leaf as its own project.
  const repoCwd = path.join(os.homedir(), "code", "repo");
  const worktreeCwd = path.join(repoCwd, ".claude", "worktrees", "angry-ardinghelli-17cfbc");
  const tmpCwd = path.join(os.tmpdir(), "codex-e2e-abc");
  assert.equal(h.hub.resolveProjectCwd("claude", tmpCwd), null);
  assert.equal(h.hub.resolveProjectCwd("claude", worktreeCwd), repoCwd);
  assert.equal(h.hub.resolveProjectCwd("claude", repoCwd), repoCwd);
  const throwaway = [tmpCwd, worktreeCwd];
  for (const cwd of throwaway) {
    assert.equal(h.hub.isScratchCwd("claude", cwd), true, `${cwd} must count as a non-project cwd`);
    await aap.createSession({ agent: "codex", cwd, title: "Throwaway" });
    assert.equal(h.stateDb.listProjects().some((p) => p.cwd === cwd), false, "throwaway cwd must not auto-register a project");
    const row = h.stateDb.ensureProjectForCwd(cwd);
    h.hub.pruneAutoScratchProjects();
    assert.equal(h.stateDb.getProject(row.id), null, "throwaway auto projects are pruned");
  }
  assert.equal(
    h.stateDb.listProjects().some((p) => p.cwd === repoCwd),
    true,
    "worktree session resolves and registers its parent repository project",
  );
  assert.equal(h.hub.isScratchCwd("claude", repoCwd), false);

  // 3. Updating scratch_dirs persists, prunes auto-discovered scratch projects, and never marks restart_required
  const customDir = path.join(path.dirname(h.stateDb.dbPath), "custom-scratch");
  const autoProject = h.stateDb.ensureProjectForCwd(path.join(customDir, "temp-1"));
  assert.equal(autoProject.manual, false);
  const upd = await clientMesh.unary<Record<string, unknown>, { settings: { scratch_dirs: string[] }; restart_required: boolean }>(
    "aa.v3.Agents",
    "update_settings",
    { agent_id: "codex", scratch_dirs: [customDir] },
    { instance: INSTANCE },
  );
  assert.equal(upd.restart_required, false);
  assert.equal(upd.settings.scratch_dirs.length, 1);
  assert.equal(h.stateDb.getProject(autoProject.id), null, "updating scratch_dirs prunes matching auto projects");

  // 4. Rejecting overly broad root or home directory
  await expectCode(
    clientMesh.unary("aa.v3.Agents", "update_settings", { agent_id: "codex", scratch_dirs: ["~"] }, { instance: INSTANCE }),
    "invalid_argument",
    "scratch_dir_too_broad",
  );

  // 5. Resetting scratch_dirs with null restores catalog defaults
  const resetRes = await clientMesh.unary<Record<string, unknown>, { settings: { scratch_dirs: string[]; default_scratch_dirs: string[] } }>(
    "aa.v3.Agents",
    "update_settings",
    { agent_id: "codex", scratch_dirs: null },
    { instance: INSTANCE },
  );
  assert.deepEqual(resetRes.settings.scratch_dirs, resetRes.settings.default_scratch_dirs);

  // 6. inspectContext without cwd does not allocate per-call folders; createSession without cwd allocates under AA workspaces
  const scratchRoot = h.hub.scratchRootDir();
  const inspected = await aap.inspectContext({ agent: "codex" });
  assert.equal(inspected.cwd, scratchRoot);
  const created = await aap.createSession({ agent: "codex", title: "Scratch Chat" });
  assert.ok((created.session.cwd ?? "").startsWith(scratchRoot + path.sep), `expected ${created.session.cwd} inside ${scratchRoot}`);
  assert.equal(
    h.stateDb.listProjects().some((p) => p.cwd === created.session.cwd),
    false,
    "AA scratch session cwd must not auto-create a persistent project",
  );

  // 7. Explicit cwd "~" expands to os.homedir()
  const homeChat = await aap.createSession({ agent: "codex", cwd: "~", title: "Home Chat" });
  assert.equal(homeChat.session.cwd, os.homedir());
});

test("hub: concurrent cold-open calls await the same alignSession instead of racing with Session not found", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const claude = new AgentStore(2, "claude", [{ id: "race_1", cwd: "/work/race", title: "Race Session" }]);
  claude.listRequiresCwd = true;
  const h = makeHarness(t, { stores: { claude } });
  const { hub } = h;
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(hub, h.caller));
  const { aap } = await mountMesh(t, [aaAgents, aaSessions]);

  h.cacheDb.replaceAgentCachedSessions("claude", [{ nativeSessionId: "race_1", cwd: "/work/race", title: "Race Session" }]);
  await hub.enableAgent("claude");

  // Fire getSnapshot and getSession concurrently before the child knows `race_1`.
  const [snap, meta] = await Promise.all([
    aap.getSnapshot({ session_id: "claude:race_1" }),
    aap.getSession("claude:race_1"),
  ]);
  assert.equal(snap.session.id, "claude:race_1");
  assert.equal(meta.session.id, "claude:race_1");
  assert.equal(snap.session.cwd, "/work/race");
});

test("hub: ACP pre-session probing (deletable probe + cache-first after wake, promotable draft adoption, passive hydration)", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const deletable = new AgentStore(1, "kimi", []);
  deletable.supportsDelete = true;
  const nonDeletable = new AgentStore(1, "opencode", []);
  nonDeletable.supportsDelete = false;
  nonDeletable.supportsClose = true;
  const passive = new AgentStore(1, "cursor", [{ id: "cur_hist_1", cwd: "/work/cur", title: "Existing Cursor" }]);
  passive.supportsDelete = false;
  passive.supportsClose = false;

  const h = makeHarness(t, {
    stores: { claude: deletable, codex: nonDeletable },
  });
  const { hub } = h;
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(hub, h.caller));
  const { aap } = await mountMesh(t, [aaAgents, aaSessions]);

  // 1. Deletable ACP agent: cold inspectContext probes once and deletes probe without caching selections in agent_caps.
  //    After idle sleep + wake, the adapter owns its own catalog probing instead of receiving Connector-cached selections.
  await hub.enableAgent("claude");
  const coldDel = await aap.inspectContext({ agent: "claude", cwd: "/work/del" });
  assert.equal(coldDel.selections.find((s) => s.id === "model")?.value, "m1");
  assert.equal(h.instances.claude![0]!.callsOf("session/new").length, 1);
  assert.equal(h.instances.claude![0]!.callsOf("session/delete").length, 1);
  assert.equal(deletable.sessions.size, 0);
  assert.deepEqual(h.cacheDb.getAgentCaps<{ selections: Array<{ id: string }> }>("claude")?.data.selections ?? [], []);

  // Trigger idle sleep then wake on inspectContext -> fresh adapter recomputes live without Connector seeding initialCatalog.
  h.stateDb.updateSettings({ idleSleepSeconds: 60 });
  h.clock.now += 120_000;
  assert.equal(hub.idleTick(), true);
  const warmAfterWake = await aap.inspectContext({ agent: "claude", cwd: "/work/del" });
  assert.equal(warmAfterWake.selections.find((s) => s.id === "model")?.value, "m1");
  assert.equal(h.instances.claude!.length, 2);
  assert.equal(h.instances.claude![1]!.callsOf("session/new").length, 1);
  assert.equal(h.instances.claude![1]!.callsOf("session/delete").length, 1);

  // 2. Non-deletable ACP agent: cold inspectContext keeps a hidden promotable draft; createSession adopts it!
  await hub.enableAgent("codex");
  const coldDraft = await aap.inspectContext({ agent: "codex", cwd: "/work/proj" });
  assert.equal(coldDraft.selections.find((s) => s.id === "model")?.value, "m1");
  assert.equal(h.instances.codex![0]!.callsOf("session/new").length, 1);
  assert.equal((await aap.getSessions({ agent: "codex" })).sessions.length, 0);

  const promoted = await aap.createSession({ agent: "codex", cwd: "/work/proj", selections: { model: "m2" } });
  assert.equal(h.instances.codex![0]!.callsOf("session/new").length, 1, "createSession must adopt draft instead of creating a second session");
  assert.equal(promoted.session.id, "codex:opencode_new_1");
  assert.equal(promoted.session.selections.find((s) => s.id === "model")?.value, "m2");

  // 3. Hydrating an existing session must NOT pollute new-session defaults (AAP #27):
  //    the first inspectContext probes once (keeping a promotable draft) instead of reusing historical session values,
  //    and createSession adopts that draft without opening a second session.
  h.stores.passive = passive;
  h.stateDb.upsertCustomAgent({
    agentId: "passive",
    name: "Passive ACP",
    protocol: "acp",
    command: "/usr/local/bin/passive",
    args: ["acp"],
    gateway: null,
    env: {},
    providerId: null,
    enabled: true,
  });
  await hub.enableAgent("passive");
  assert.equal(h.cacheDb.getAgentCaps<{ selections: unknown[] }>("passive")?.data.selections.length ?? 0, 0);
  const snap = await aap.getSnapshot({ session_id: "passive:cur_hist_1" });
  assert.equal(snap.session.selections.find((s) => s.id === "model")?.value, "m1");
  assert.equal(h.cacheDb.getAgentCaps<{ selections: unknown[] }>("passive")?.data.selections.length ?? 0, 0);
  const afterPassive = await aap.inspectContext({ agent: "passive", cwd: "/work/cur" });
  assert.equal(afterPassive.selections.find((s) => s.id === "model")?.value, "m1");
  assert.equal(h.instances.passive![0]!.callsOf("session/new").length, 1);
  const adoptedPassive = await aap.createSession({ agent: "passive", cwd: "/work/cur" });
  assert.equal(adoptedPassive.session.selections.find((s) => s.id === "model")?.value, "m1");
  assert.equal(h.instances.passive![0]!.callsOf("session/new").length, 1);
});

test("S3a: locked_by_other_writer read-only session never pollutes cached agent session_capabilities or commands", async (t) => {
  const h = makeHarness(t);
  const { hub } = h;
  await hub.enableAgent("codex");
  const rt = (hub as unknown as { runtimes: Map<string, unknown> }).runtimes.get("codex");
  assert.ok(rt);

  const lockedCap = { supported: true, available: false, reason: "locked_by_other_writer" };
  const readyCap = { supported: true, available: true };
  // First learn normal unlocked capabilities.
  (hub as unknown as { rememberObservedCaps: (r: unknown, obs: unknown) => void }).rememberObservedCaps(rt, {
    capabilities: {
      send: readyCap,
      steer: readyCap,
      queue: readyCap,
      interrupt: readyCap,
      rename: readyCap,
      delete: readyCap,
      fork: readyCap,
      rewind: { supported: false, available: false },
      set_selections: readyCap,
      run_command: readyCap,
      input_image: readyCap,
      input_audio: { supported: false, available: false },
      input_file: readyCap,
    },
    selections: [{ id: "model", kind: "single", role: "model", label: "Model", value: "m1", options: [{ value: "m1", label: "M1" }] }],
    commands: [{ id: "compact", name: "compact", execution: "action" }],
  });

  // Now observe a locked read-only session with a new model option and disabled commands.
  (hub as unknown as { rememberObservedCaps: (r: unknown, obs: unknown) => void }).rememberObservedCaps(rt, {
    capabilities: {
      send: lockedCap,
      steer: lockedCap,
      queue: lockedCap,
      interrupt: { supported: true, available: false, reason: "no_active_turn" },
      rename: lockedCap,
      delete: lockedCap,
      fork: lockedCap,
      rewind: { supported: false, available: false },
      set_selections: lockedCap,
      run_command: lockedCap,
      input_image: lockedCap,
      input_audio: { supported: false, available: false },
      input_file: lockedCap,
    },
    selections: [
      {
        id: "model",
        kind: "single",
        role: "model",
        label: "Model",
        value: "m2",
        options: [{ value: "m1", label: "M1" }, { value: "m2", label: "M2" }],
      },
    ],
    commands: [{ id: "compact", name: "compact", execution: "action", disabled: true, disabled_reason: "locked_by_other_writer" }],
  });

  const cached = h.cacheDb.getAgentCaps<{
    session_capabilities?: { send?: { available?: boolean; reason?: string } };
    commands: Array<{ id: string; disabled?: boolean }>;
    selections: Array<{ id: string; options?: unknown[] }>;
  }>("codex")?.data;
  assert.ok(cached);
  assert.equal(cached.session_capabilities?.send?.available, true);
  assert.equal(cached.session_capabilities?.send?.reason, undefined);
  assert.equal(cached.commands.find((c) => c.id === "compact")?.disabled, undefined);
  assert.deepEqual(cached.selections, []);
});

test("S3a: createSession places new conversation first in both recent and manual modes and persists post-initial_send updated_at", async (t) => {
  const h = makeHarness(t);
  const { hub, stateDb } = h;
  await hub.enableAgent("claude");

  const projectCwd = path.join(h.dataDir, "work");
  mkdirSync(projectCwd, { recursive: true });

  // Seed existing older sessions + switch device sortMode to manual (as happens after any drag reorder).
  const oldA = stateDb.upsertSessionMeta({
    nativeSessionId: "old-a",
    agentId: "claude",
    cwd: projectCwd,
    title: "Old A",
    updatedAt: "2026-12-01T01:00:00.000Z",
  });
  const oldB = stateDb.upsertSessionMeta({
    nativeSessionId: "old-b",
    agentId: "claude",
    cwd: projectCwd,
    title: "Old B",
    updatedAt: "2026-12-02T01:00:00.000Z",
  });
  stateDb.updateSettings({ sortMode: "manual" });

  // Advance hub clock past seeded sessions and create a new session with initial_send.
  h.clock.now += 5_000;
  const res = await hub.createSession(
    {
      agent: "claude",
      cwd: projectCwd,
      title: "Brand New",
      initial_send: {
        client_msg_id: "msg-initial-1",
        parts: [{ type: "text", text: "Hello from test" }],
      },
    },
    {},
  );
  assert.equal(res.session.ext?.["aa/pinned"], false);
  assert.ok(res.session.updated_at >= res.session.created_at);

  // StateDb itself must persist the post-send updated_at and place the new session first in BOTH manual and recent modes.
  const meta = stateDb.getSessionMeta(res.session.id);
  assert.ok(meta);
  assert.equal(meta.updated_at, res.session.updated_at);
  assert.ok(meta.sort_key < oldA.sort_key);
  assert.ok(meta.sort_key < oldB.sort_key);

  const manualList = await hub.getSessions({ cwd: projectCwd }, {});
  assert.equal(manualList.sessions[0]?.id, res.session.id);

  stateDb.updateSettings({ sortMode: "recent" });
  const recentList = await hub.getSessions({ cwd: projectCwd }, {});
  assert.equal(recentList.sessions[0]?.id, res.session.id);
});

test("hub & AgentsService: agy_app_data_dir persists, live-updates without restart, and rejects non-antigravity agents", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const liveDirCalls: string[] = [];
  const startDirs: Array<string | null | undefined> = [];
  const stores: Record<string, AgentStore> = {
    antigravity: new AgentStore(2, "agy"),
    codex: new AgentStore(1, "codex"),
  };
  const h = makeHarness(t, {
    stores,
    hubOptions: {
      probeBinary: noProbe({ n: 0 }, { agy: "/usr/local/bin/agy", codex: "/usr/local/bin/codex" }),
      handlerFactory: async ({ spec, title, defaultCwd }) => {
        startDirs.push(spec.agyAppDataDir);
        const store = stores[spec.agentId]!;
        const clientToAgent = new PassThrough();
        const agentToClient = new PassThrough();
        const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
        const mockConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
        new MockAcpAgent(store, mockConn, agentToClient);
        const adapter = await AcpAgentAdapter.connect(adapterConn, {
          agentId: spec.agentId,
          agentTitle: title,
          defaultCwd,
          preferredVersion: "auto",
          strictHardGate: true,
          probeSettleMs: 0,
        });
        return {
          handler: adapter,
          protocolVersion: null,
          ...(spec.agentId === "antigravity"
            ? {
                setCreateAppDataDir: (dir: string) => {
                  liveDirCalls.push(dir);
                },
              }
            : {}),
          close: async () => {
            await adapter.close();
            clientToAgent.end();
          },
          onExit: (cb) => adapterConn.onClose(() => cb("mock agent exited")),
        };
      },
    },
  });
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(h.hub, h.caller));
  const agentsSvc = new AgentsService({
    hub: h.hub,
    stateDb: h.stateDb,
    cacheDb: h.cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: h.ccSwitch,
    resolveCaller: () => h.caller.current,
    platform: "macos",
    now: () => h.clock.now,
  });
  const { clientMesh } = await mountMesh(t, [aaAgents, aaSessions, agentsSvc]);
  await h.hub.enableAgent("antigravity");

  // 1. Default is "antigravity-cli" for antigravity and null for other agents.
  const listRes = await clientMesh.unary<
    Record<string, never>,
    { agents: Array<{ agent_id: string; agy_app_data_dir: string | null }> }
  >("aa.v3.Agents", "list", {}, { instance: INSTANCE });
  assert.equal(listRes.agents.find((a) => a.agent_id === "antigravity")?.agy_app_data_dir, "antigravity-cli");
  assert.equal(listRes.agents.find((a) => a.agent_id === "codex")?.agy_app_data_dir, null);

  // 2. Switching to "antigravity" persists, applies live without restart_required, and broadcasts via watch.
  const watchAbort = new AbortController();
  t.after(() => watchAbort.abort());
  const watchEvents: Array<{ type: string; agent?: { agent_id: string; agy_app_data_dir: string | null } }> = [];
  const watchDone = (async () => {
    try {
      for await (const ev of clientMesh.serverStream<
        Record<string, never>,
        { type: string; agent?: { agent_id: string; agy_app_data_dir: string | null } }
      >("aa.v3.Agents", "watch", {}, { instance: INSTANCE, signal: watchAbort.signal })) {
        watchEvents.push(ev);
      }
    } catch {
      // cancelled on abort
    }
  })();
  await waitFor(() => watchEvents.some((e) => e.type === "snapshot"), "agents watch snapshot");

  const upd = await clientMesh.unary<
    Record<string, unknown>,
    { settings: { agy_app_data_dir: string | null }; restart_required: boolean; restarted: boolean }
  >(
    "aa.v3.Agents",
    "update_settings",
    { agent_id: "antigravity", agy_app_data_dir: "antigravity" },
    { instance: INSTANCE },
  );
  assert.equal(upd.restart_required, false);
  assert.equal(upd.restarted, false);
  assert.equal(upd.settings.agy_app_data_dir, "antigravity");
  assert.equal(h.stateDb.getAgentConfig("antigravity")?.agyAppDataDir, "antigravity");
  assert.ok(liveDirCalls.includes("antigravity"));
  await waitFor(
    () => watchEvents.some((e) => e.type === "upsert" && e.agent?.agent_id === "antigravity" && e.agent?.agy_app_data_dir === "antigravity"),
    "agents watch upsert for agy_app_data_dir",
  );

  // 3. Passing null clears override back to default "antigravity-cli" and applies live.
  const resetRes = await clientMesh.unary<
    Record<string, unknown>,
    { settings: { agy_app_data_dir: string | null }; restart_required: boolean }
  >(
    "aa.v3.Agents",
    "update_settings",
    { agent_id: "antigravity", agy_app_data_dir: null },
    { instance: INSTANCE },
  );
  assert.equal(resetRes.restart_required, false);
  assert.equal(resetRes.settings.agy_app_data_dir, "antigravity-cli");
  assert.equal(liveDirCalls.at(-1), "antigravity-cli");

  // 4. Rejects non-antigravity agents with structured reason code.
  await expectCode(
    clientMesh.unary(
      "aa.v3.Agents",
      "update_settings",
      { agent_id: "codex", agy_app_data_dir: "antigravity" },
      { instance: INSTANCE },
    ),
    "invalid_argument",
    "agy_app_data_dir_unsupported",
  );

  // 5. Spec passed on subsequent restart carries the persisted agyAppDataDir.
  await clientMesh.unary(
    "aa.v3.Agents",
    "update_settings",
    { agent_id: "antigravity", agy_app_data_dir: "antigravity" },
    { instance: INSTANCE },
  );
  await h.hub.restartAgent("antigravity");
  assert.equal(startDirs.at(-1), "antigravity");

  watchAbort.abort();
  await watchDone;
});

test("resolveClaudeExecutableForSpec always prefers user-installed Claude CLI and rejects missing binary cleanly", async () => {
  // 1. Explicit CLAUDE_CODE_EXECUTABLE path wins.
  assert.equal(
    resolveClaudeExecutableForSpec(
      { command: "/usr/local/bin/claude", env: { CLAUDE_CODE_EXECUTABLE: "/opt/custom/claude" } },
      {},
      { findExecutable: () => "/fallback/claude" },
    ),
    "/opt/custom/claude",
  );

  // 2. Explicit command path wins when CLAUDE_CODE_EXECUTABLE is unset.
  assert.equal(
    resolveClaudeExecutableForSpec(
      { command: "/Users/alice/.local/bin/claude", env: {} },
      {},
      { findExecutable: () => "/fallback/claude" },
    ),
    "/Users/alice/.local/bin/claude",
  );

  // 3. Bare command name ("claude") resolves via PATH / ~/.local/bin instead of falling through to a bundled SDK binary.
  const lookups: string[][] = [];
  assert.equal(
    resolveClaudeExecutableForSpec(
      { command: "claude", env: {} },
      { PATH: "/usr/bin" },
      {
        findExecutable: (names, opts) => {
          lookups.push([...names]);
          assert.deepEqual(opts?.folders, ["~/.local/bin"]);
          return "/Users/alice/.local/bin/claude";
        },
      },
    ),
    "/Users/alice/.local/bin/claude",
  );
  assert.deepEqual(lookups, [["claude"]]);

  // 4. Bare CLAUDE_CODE_EXECUTABLE ("claude") resolves via PATH lookup.
  assert.equal(
    resolveClaudeExecutableForSpec(
      { command: "claude", env: { CLAUDE_CODE_EXECUTABLE: "claude" } },
      {},
      { findExecutable: () => "/opt/homebrew/bin/claude" },
    ),
    "/opt/homebrew/bin/claude",
  );

  // 5. When no Claude CLI exists anywhere, return undefined and default factory throws structured not_found error.
  assert.equal(
    resolveClaudeExecutableForSpec(
      { command: "claude", env: {} },
      { PATH: "" },
      { findExecutable: () => undefined },
    ),
    undefined,
  );

  const factory = createDefaultAgentHandlerFactory({ findExecutable: () => undefined });
  await assert.rejects(
    () =>
      factory({
        spec: {
          agentId: "claude",
          name: "Claude Code",
          protocol: "aap",
          native: "claude",
          command: "claude",
          args: [],
          env: { PATH: "" },
          fingerprint: "missing-claude",
        },
        title: "Claude Code",
        defaultCwd: process.cwd(),
        onStderr: () => undefined,
      }),
    (err: unknown) =>
      err instanceof AapError &&
      err.code === "not_found" &&
      /Claude Code CLI was not found/i.test(err.message),
  );
});

test("createSessionWithDedup reuses already-created session when initial_send fails and caller retries with same client_request_id (P2-1)", async (t) => {
  const h = makeHarness(t);
  await h.hub.start();
  await h.hub.enableAgent("claude");

  const initialCount = h.stores.claude!.sessions.size;

  // 1. Creation succeeds (creates S1) while initial_send fails transiently.
  h.stores.claude!.failPrompt = "transient prompt error";
  await assert.rejects(
    () =>
      h.hub.createSessionWithDedup(
        {
          agent: "claude",
          cwd: "/work/alpha",
          client_request_id: "req_partial_1",
          initial_send: {
            client_msg_id: "msg_partial_1",
            parts: [{ type: "text", text: "first turn hello" }],
          },
        },
        {},
      ),
    /transient prompt error/i,
  );

  // Exactly 1 new session was created; failure was NOT cached as a full success.
  assert.equal(h.stores.claude!.sessions.size, initialCount + 1);
  const mock = h.instances.claude![0]!;
  assert.equal(mock.callsOf("session/new").length, 1);
  assert.equal(mock.callsOf("session/prompt").length, 1);

  // 2. Prompt delivery recovers; retry with the exact same client_request_id & client_msg_id.
  h.stores.claude!.failPrompt = null;
  const recovered = await h.hub.createSessionWithDedup(
    {
      agent: "claude",
      cwd: "/work/alpha",
      client_request_id: "req_partial_1",
      initial_send: {
        client_msg_id: "msg_partial_1",
        parts: [{ type: "text", text: "first turn hello" }],
      },
    },
    {},
  );

  // Still ONLY 1 session created (no duplicate S2!), and initial message delivered cleanly to S1.
  assert.equal(recovered.deduplicated, false);
  assert.equal(h.stores.claude!.sessions.size, initialCount + 1);
  assert.equal(mock.callsOf("session/new").length, 1);
  assert.equal(mock.callsOf("session/prompt").length, 2);
  assert.ok(recovered.response.send_result);
  const createdNativeId = recovered.response.session.native_session_id;
  assert.equal(mock.callsOf("session/prompt")[1]?.sessionId, createdNativeId);

  // 3. A subsequent retry with the same client_request_id returns cached full success without re-creating or re-sending.
  const deduped = await h.hub.createSessionWithDedup(
    {
      agent: "claude",
      cwd: "/work/alpha",
      client_request_id: "req_partial_1",
      initial_send: {
        client_msg_id: "msg_partial_1",
        parts: [{ type: "text", text: "first turn hello" }],
      },
    },
    {},
  );
  assert.equal(deduped.deduplicated, true);
  assert.equal(deduped.response.session.id, recovered.response.session.id);
  assert.equal(mock.callsOf("session/new").length, 1);
  assert.equal(mock.callsOf("session/prompt").length, 2);

  // 4. If session creation itself fails before any session exists, retrying with the same client_request_id creates cleanly.
  h.stores.claude!.failCreate = "transient create failure";
  await assert.rejects(
    () =>
      h.hub.createSessionWithDedup(
        {
          agent: "claude",
          cwd: "/work/alpha",
          client_request_id: "req_create_fail_1",
        },
        {},
      ),
    /transient create failure/i,
  );
  assert.equal(h.stores.claude!.sessions.size, initialCount + 1);

  h.stores.claude!.failCreate = null;
  const createdAfterFail = await h.hub.createSessionWithDedup(
    {
      agent: "claude",
      cwd: "/work/alpha",
      client_request_id: "req_create_fail_1",
    },
    {},
  );
  assert.equal(createdAfterFail.deduplicated, false);
  assert.equal(h.stores.claude!.sessions.size, initialCount + 2);
});

test("aa.v3.Agents/side_question: runs the agent's own program on the session's cwd and native id, never touching the session", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const h = makeHarness(t);
  const callerRef = { current: DESKTOP as CallerIdentity };
  const launches: Array<{ launch: SideQuestionLaunch; question: string; timeoutMs: number }> = [];
  let next: (() => Promise<{ answer: string | null }>) | null = null;
  const svc = new AgentsService({
    hub: h.hub,
    stateDb: h.stateDb,
    cacheDb: h.cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: h.ccSwitch,
    resolveCaller: () => callerRef.current,
    platform: "macos",
    now: () => h.clock.now,
    sideQuestionTimeoutMs: 5_000,
    sideQuestionRunner: async (launch, question, { timeoutMs }) => {
      launches.push({ launch, question, timeoutMs });
      return next ? next() : { answer: "PINEAPPLE-42" };
    },
  });
  assert.equal(contractWarnings(AgentsService).length, 0);
  assert.ok(renderContract([svc]).includes('"side_question"'));
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(h.hub, callerRef));
  const { clientMesh } = await mountMesh(t, [svc, aaAgents, aaSessions]);

  // capability: the catalog's Claude Code and Codex take side questions; agents with no way at all, or not installed, do not
  const listed = await unary<{ agents: Array<{ agent_id: string; side_question: boolean }> }>(clientMesh, "list");
  assert.equal(listed.agents.find((a) => a.agent_id === "claude")!.side_question, true);
  assert.equal(listed.agents.find((a) => a.agent_id === "codex")!.side_question, true);
  assert.equal(listed.agents.find((a) => a.agent_id === "amp")!.side_question, false);

  await h.hub.enableAgent("claude");
  await h.hub.enableAgent("codex");
  await h.hub.refreshSessions({ force: true });
  const promptsBefore = h.instances.claude!.flatMap((m) => m.callsOf("session/prompt")).length;

  const res = await unary<{ session_id: string; answer: string | null }>(clientMesh, "side_question", {
    session_id: "claude:hist_1",
    question: "  what was the code word?  ",
  });
  assert.deepEqual(res, { session_id: "claude:hist_1", answer: "PINEAPPLE-42" });
  const first = launches.at(-1)!;
  assert.equal(first.question, "what was the code word?");
  assert.equal(first.timeoutMs, 5_000);
  assert.equal(first.launch.kind, "claude-code");
  assert.equal(first.launch.program, "/usr/local/bin/claude", "the program the adapter runs, not npx");
  assert.equal(first.launch.cwd, "/work/alpha");
  assert.equal(first.launch.nativeSessionId, "hist_1");
  assert.equal(first.launch.model, undefined);
  assert.equal(first.launch.env.CLAUDE_CODE_EXECUTABLE, "/usr/local/bin/claude", "the agent's launch env");
  assert.equal(h.instances.claude!.flatMap((m) => m.callsOf("session/prompt")).length, promptsBefore, "nothing sent to the agent process");

  // the session's model goes along, the agent's default does not
  h.stateDb.updateSessionMeta("claude:hist_1", { selections: { model: "opus" } });
  await unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" });
  assert.equal(launches.at(-1)!.launch.model, "opus");
  h.stateDb.updateSessionMeta("claude:hist_1", { selections: { model: "default" } });
  await unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" });
  assert.equal(launches.at(-1)!.launch.model, undefined);

  // Codex: its own program, its thread id; the fork keeps the thread's model, so the session's is not passed on
  h.stateDb.updateSessionMeta("codex:ext:42", { selections: { model: "gpt-5.5" } });
  await unary(clientMesh, "side_question", { session_id: "codex:ext:42", question: "q" });
  const codex = launches.at(-1)!.launch;
  assert.equal(codex.kind, "codex");
  assert.equal(codex.nativeSessionId, "ext:42");
  assert.equal(codex.model, undefined);

  // nothing to say is not an error
  next = async () => ({ answer: null });
  assert.equal((await unary<{ answer: string | null }>(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" })).answer, null);

  // refusals say why, before anything runs
  const launchesBefore = launches.length;
  await expectCode(unary(clientMesh, "side_question", { session_id: "amp:anything", question: "q" }), "failed_precondition", "side_question_unsupported");
  await expectCode(unary(clientMesh, "side_question", { session_id: "claude:missing", question: "q" }), "not_found", "session_not_found");
  await expectCode(unary(clientMesh, "side_question", { session_id: "nobody:x", question: "q" }), "not_found");
  await expectCode(unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "   " }), "invalid_argument", "question_empty");
  await expectCode(unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "" }), "invalid_argument");
  assert.equal(launches.length, launchesBefore);

  // the runner's failures map to codes callers can act on
  for (const [reason, code] of [
    ["timeout", "deadline_exceeded"],
    ["exited", "unavailable"],
    ["spawn_failed", "unavailable"],
    ["agent_error", "internal"],
  ] as const) {
    next = async () => {
      throw new SideQuestionError(reason, `failed: ${reason}`);
    };
    await expectCode(unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" }), code, `side_question_${reason}`);
  }
  next = null;

  // a disabled agent's sessions are gone
  await h.hub.disableAgent("claude");
  await expectCode(unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" }), "not_found", "session_not_found");

  // MCP and the control plane never reach it
  for (const who of [MCP, CONTROL_PLANE]) {
    callerRef.current = who;
    await expectCode(unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" }), "permission_denied", "mcp_forbidden");
  }
});

test("aa.v3.Agents/side_question (aap-fork): asks a hidden fork made by the adapter, which nobody sees and which is deleted", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const h = makeHarness(t);
  const store = h.stores.claude!;
  store.modes = ["bypassPermissions", "default", "plan"];
  store.mode = "bypassPermissions";
  const callerRef = { current: DESKTOP as CallerIdentity };
  const catalog = AGENT_CATALOG.map((a) => (a.id === "claude" ? { ...a, sideQuestion: "aap-fork" as const } : a));
  const svc = new AgentsService({
    hub: h.hub,
    stateDb: h.stateDb,
    cacheDb: h.cacheDb,
    catalog,
    ccSwitch: h.ccSwitch,
    resolveCaller: () => callerRef.current,
    platform: "macos",
    now: () => h.clock.now,
    sideQuestionTimeoutMs: 2_000,
    sideQuestionRunner: async () => {
      throw new Error("the agent's own program must not run for aap-fork");
    },
  });
  const aap = withCaller(h.hub, callerRef);
  const [aaAgents, aaSessions] = createAapMeshServices(aap);
  const { clientMesh } = await mountMesh(t, [svc, aaAgents, aaSessions]);
  await h.hub.enableAgent("claude");
  await h.hub.refreshSessions({ force: true });
  const listed = await unary<{ agents: Array<{ agent_id: string; side_question: boolean }> }>(clientMesh, "list");
  assert.equal(listed.agents.find((a) => a.agent_id === "claude")!.side_question, true);

  const seen: string[] = [];
  const watchAbort = new AbortController();
  t.after(() => watchAbort.abort());
  void (async () => {
    for await (const e of aap.watchSessions({}, { signal: watchAbort.signal })) {
      if (e.type === "sessions_snapshot") seen.push(...e.sessions.map((s) => s.id));
      else if (e.type === "session_upsert") seen.push(e.session.id);
    }
  })();

  const res = await unary<{ session_id: string; answer: string | null }>(clientMesh, "side_question", {
    session_id: "claude:hist_1",
    question: "what was the code word?",
  });
  assert.deepEqual(res, { session_id: "claude:hist_1", answer: AGENT_REPLY });
  const mock = h.instances.claude!.at(-1)!;
  assert.deepEqual(mock.callsOf("session/fork").map((p) => p.sessionId), ["hist_1"]);
  const prompts = mock.callsOf("session/prompt");
  assert.deepEqual(prompts.map((p) => p.sessionId), ["hist_1_fork"], "only the fork is asked");
  const promptText = (prompts[0]!.prompt as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
  assert.match(promptText, /\[Side question\][\s\S]*do not modify anything[\s\S]*what was the code word\?/);
  assert.ok(
    mock.callsOf("session/set_config_option").some((p) => p.sessionId === "hist_1_fork" && p.configId === "mode" && p.value === "plan"),
    "the fork is put in its most restrictive mode",
  );
  assert.deepEqual(mock.callsOf("session/delete").map((p) => p.sessionId), ["hist_1_fork"]);
  assert.equal(store.sessions.has("hist_1_fork"), false, "deleted from the agent");
  assert.equal(h.stateDb.getSessionMeta("claude:hist_1_fork"), null);
  await h.hub.refreshSessions({ force: true });
  await sleep(50);
  assert.ok(!seen.some((id) => id.includes("_fork")), `the fork was never listed: ${seen.join(", ")}`);

  // approvals are turned down, never given
  await unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "NEEDS_PERMISSION check it" });
  assert.deepEqual(h.instances.claude!.at(-1)!.permissionOutcome, { outcome: { outcome: "selected", optionId: "deny" } });
  assert.equal(store.sessions.has("hist_1_fork"), false);

  // an agent with no mode that asks first is refused, before anything is asked
  store.modes = ["auto", "bypassPermissions"];
  store.mode = "auto";
  const promptsBefore = mock.callsOf("session/prompt").length;
  await expectCode(unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" }), "failed_precondition", "side_question_unsafe");
  assert.equal(mock.callsOf("session/prompt").length, promptsBefore);
  assert.equal(store.sessions.has("hist_1_fork"), false, "the fork is deleted all the same");
  store.modes = null;

  // an answer that does not come in time: the fork's turn is interrupted and the fork deleted all the same
  mock.holdTurns();
  await expectCode(unary(clientMesh, "side_question", { session_id: "claude:hist_1", question: "q" }), "deadline_exceeded", "side_question_timeout");
  await waitFor(() => !store.sessions.has("hist_1_fork"), "fork deleted after a timeout");
  mock.release();

  watchAbort.abort();
});

test("aa.v3.Agents/side_question (ACP method): the agent's own side question, else a hidden fork on an agent without it", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const h = makeHarness(t);
  const callerRef = { current: DESKTOP as CallerIdentity };
  let method = "test/session/btw";
  const catalog = AGENT_CATALOG.map((a) => (a.id === "claude" ? { ...a, sideQuestion: { acpMethod: "PLACEHOLDER" } } : a));
  const claudeEntry = catalog.find((a) => a.id === "claude")!;
  Object.defineProperty(claudeEntry, "sideQuestion", { get: () => ({ acpMethod: method }) });
  const svc = new AgentsService({
    hub: h.hub,
    stateDb: h.stateDb,
    cacheDb: h.cacheDb,
    catalog,
    ccSwitch: h.ccSwitch,
    resolveCaller: () => callerRef.current,
    platform: "macos",
    now: () => h.clock.now,
    sideQuestionTimeoutMs: 5_000,
    sideQuestionRunner: async () => {
      throw new Error("the agent's own program must not run");
    },
  });
  const [aaAgents, aaSessions] = createAapMeshServices(withCaller(h.hub, callerRef));
  const { clientMesh } = await mountMesh(t, [svc, aaAgents, aaSessions]);
  await h.hub.enableAgent("claude");
  await h.hub.refreshSessions({ force: true });

  const res = await unary<{ session_id: string; answer: string | null }>(clientMesh, "side_question", { session_id: "claude:hist_1", question: "why?" });
  assert.deepEqual(res, { session_id: "claude:hist_1", answer: "SIDE:why?" });
  const mock = h.instances.claude!.at(-1)!;
  assert.deepEqual(mock.callsOf("test/session/btw"), [{ sessionId: "hist_1", question: "why?" }], "the agent's own session id");
  assert.equal(mock.callsOf("session/prompt").length, 0, "nothing sent to the session");
  assert.equal(mock.callsOf("session/fork").length, 0);

  // an agent too old to have the method: a hidden fork answers, and is deleted
  method = "absent/session/btw";
  const fallback = await unary<{ answer: string | null }>(clientMesh, "side_question", { session_id: "claude:hist_1", question: "why?" });
  assert.equal(fallback.answer, AGENT_REPLY);
  assert.deepEqual(mock.callsOf("session/prompt").map((p) => p.sessionId), ["hist_1_fork"]);
  assert.equal(h.stores.claude!.sessions.has("hist_1_fork"), false);
});
