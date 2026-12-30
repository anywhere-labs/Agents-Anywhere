import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AapSessionEngine, type AapHandler, type CallOptions, type Session } from "@anywhere-labs/aap";
import type { AcpAgentAdapter } from "@anywhere-labs/aap-adapter-acp";
import { Context } from "cordis";

import { createSessionTranscriptLookup } from "../src/common/session-transcript.js";
import { withAcpSessionFreshness } from "../src/runtime/agents/acp-session-freshness.js";
import { AGENT_CATALOG, findCatalogAgent } from "../src/runtime/agents/agent-catalog.js";
import { coldCapabilities } from "../src/runtime/agents/hub/hub-types.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { AcpRuntimePluginService } from "../src/plugins/support/acp-runtime-plugin.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

const MOCK_ACP_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: 1,
      agentInfo: { name: "mock-acp", version: "1.0.0" },
      agentCapabilities: { loadSession: true },
    });
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  }
});
rl.on("close", () => process.exit(0));
`;

test("AcpRuntimePluginService allows ACP v1 agents without session/list only when the catalog opts in", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-acp-no-list-"));
  const mockPath = path.join(dir, "mock-acp.mjs");
  writeFileSync(mockPath, MOCK_ACP_SERVER);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctx = new Context();
  const acp = await ctx.use(AcpRuntimePluginService);
  t.after(() => ctx.fiber.dispose());

  const launchCtx = {
    agentId: "codebuddy",
    title: "CodeBuddy",
    defaultCwd: dir,
    args: [],
    env: { ...process.env },
    settings: {},
    onStderr: () => undefined,
  };
  const launchOptions = {
    programs: [process.execPath],
    defaultArgs: [mockPath],
    acpPreferredVersion: 1 as const,
  };

  await assert.rejects(
    () => acp.launch(launchCtx, launchOptions),
    /must advertise both `agentCapabilities\.loadSession === true` and `sessionCapabilities\.list`/,
  );

  const handle = await acp.launch(launchCtx, { ...launchOptions, acpAllowNoSessionList: true });
  assert.equal(handle.protocolVersion, 1);
  await handle.close();
});

test("createSessionTranscriptLookup finds <sessionId>.jsonl under wildcard project directories", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-transcript-lookup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "projects", "project-a"), { recursive: true });
  const transcript = path.join(dir, "projects", "project-a", "sess-1.jsonl");
  writeFileSync(transcript, "{}\n");
  const expectedMs = Date.parse("2026-01-02T03:04:05.000Z");
  utimesSync(transcript, new Date(expectedMs), new Date(expectedMs));

  const lookup = createSessionTranscriptLookup([path.join(dir, "projects", "*")]);
  assert.equal(lookup.mtimeMs("sess-1"), expectedMs);
  assert.equal(lookup.mtimeMs("sess-missing"), undefined);
  assert.equal(lookup.mtimeMs("../escape"), undefined);
});

test("withAcpSessionFreshness refreshes timestamps and reloads only idle externally-updated sessions", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-transcript-refresh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "sessions"));
  const transcript = path.join(dir, "sessions", "sess-1.jsonl");
  writeFileSync(transcript, "{}\n");
  const t0 = Date.parse("2026-01-02T03:00:00.000Z");
  utimesSync(transcript, new Date(t0), new Date(t0));

  type FakeSession = { id: string; status: "idle" | "running"; updated_at: string };
  const sessions = new Map<string, FakeSession>([
    ["sess-1", { id: "sess-1", status: "idle", updated_at: "2026-01-01T00:00:00.000Z" }],
  ]);
  const calls = { reloads: 0, snapshots: 0 };
  const fakeAdapter = {
    engine: {
      getSession(id: string): FakeSession {
        const session = sessions.get(id);
        if (!session) throw new Error("not_found");
        return session;
      },
      updateSession(id: string, fn: (cur: FakeSession) => FakeSession): FakeSession {
        const session = sessions.get(id);
        if (!session) throw new Error("not_found");
        const next = fn({ ...session });
        sessions.set(id, next);
        return next;
      },
    },
    async getSessions() {
      return { sessions: [...sessions.values()] };
    },
    async getSnapshot(params: { session_id: string }) {
      calls.snapshots += 1;
      return { session: sessions.get(params.session_id)!, turns: [], slots: [] };
    },
    async getTimeline(params: { session_id: string }) {
      return { session: sessions.get(params.session_id)!, turns: [], has_more: false };
    },
    async runSessionAction(params: { action_id: string }) {
      if (params.action_id === "reload") calls.reloads += 1;
      return { session: sessions.get("sess-1")! };
    },
    watchSession() {
      return (async function* () {})();
    },
  } as unknown as AcpAgentAdapter;

  const handler: AapHandler = withAcpSessionFreshness(fakeAdapter, {
    transcriptDirs: [path.join(dir, "sessions")],
  });
  const ctx = {} as CallOptions;

  // List picks up the mtime as updated_at even before the session is hydrated.
  const listed = await handler.getSessions({}, ctx);
  assert.equal(listed.sessions[0]?.updated_at, new Date(t0).toISOString());

  // First read hydrates from disk and records the baseline without reloading.
  await handler.getSnapshot({ session_id: "sess-1" }, ctx);
  assert.equal(calls.reloads, 0);

  // External transcript update triggers a reload and keeps the new updated_at.
  const t1 = t0 + 60_000;
  utimesSync(transcript, new Date(t1), new Date(t1));
  await handler.getSnapshot({ session_id: "sess-1" }, ctx);
  assert.equal(calls.reloads, 1);
  assert.equal(sessions.get("sess-1")?.updated_at, new Date(t1).toISOString());

  // Active turns are never reloaded out from under the agent.
  const t2 = t1 + 60_000;
  utimesSync(transcript, new Date(t2), new Date(t2));
  sessions.get("sess-1")!.status = "running";
  await handler.getSnapshot({ session_id: "sess-1" }, ctx);
  assert.equal(calls.reloads, 1);

  // Once idle again, the pending external change is picked up.
  sessions.get("sess-1")!.status = "idle";
  await handler.getSnapshot({ session_id: "sess-1" }, ctx);
  assert.equal(calls.reloads, 2);
  assert.equal(sessions.get("sess-1")?.updated_at, new Date(t2).toISOString());
});

test("Hub refreshes CodeBuddy timestamps from transcript mtime and keeps stored sessions when list is non-authoritative", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-codebuddy-hub-"));
  const transcripts = path.join(dir, "transcripts");
  mkdirSync(path.join(transcripts, "proj-a"), { recursive: true });
  const transcript = path.join(transcripts, "proj-a", "stored.jsonl");
  writeFileSync(transcript, "{}\n");
  const t0 = Date.parse("2026-01-02T03:00:00.000Z");
  const t1 = t0 + 120_000;
  utimesSync(transcript, new Date(t0), new Date(t0));

  const base = findCatalogAgent(AGENT_CATALOG, "codebuddy");
  assert.ok(base);
  const catalog = [{ ...base, sessionTranscriptDirs: [path.join(transcripts, "*")] }];
  const state = new StateDb(path.join(dir, "state.db"));
  const cache = new CacheDb(path.join(dir, "cache.db"));
  const engine = new AapSessionEngine();
  const stamp = "2026-01-01T00:00:00.000Z";
  const rawSession = (id: string): Session => ({
    id,
    title: id,
    agent: { id: "codebuddy" },
    cwd: dir,
    status: "idle",
    created_at: stamp,
    updated_at: stamp,
    capabilities: coldCapabilities("fixture"),
    commands: [],
    selections: [],
    actions: [],
  });
  engine.registerSession(rawSession("stored"));
  let listedSessions = (): Session[] => engine.listSessions();
  const handler: Partial<AapHandler> = {
    getAgents: async () => ({ agents: engine.getAgents() }),
    watchAgents: (_params, ctx) => engine.watchAgents(ctx.signal),
    getSessions: async () => ({ sessions: listedSessions() }),
    watchSessions: (_params, ctx) => engine.watchSessions({}, ctx.signal),
    getSession: async ({ session_id }) => ({ session: engine.getSession(session_id) }),
  };
  const hub = new MultiAgentAapHub({
    stateDb: state,
    cacheDb: cache,
    dataDir: dir,
    catalog,
    tickIntervalMs: 0,
    now: () => t1 + 10_000,
    probeBinary: async () => ({ path: "fixture" }),
    handlerFactory: async () => ({
      handler: handler as AapHandler,
      protocolVersion: null,
      close: async () => {},
      onExit: () => () => {},
    }),
  });
  try {
    assert.equal((await hub.enableAgent("codebuddy")).status, "running");
    await hub.refreshSessions({ agentId: "codebuddy", force: true });
    const initial = (await hub.getSessions({ agent: "codebuddy" }, {})).sessions;
    assert.equal(initial.find((s) => s.id === "codebuddy:stored")?.updated_at, new Date(t0).toISOString());

    // A non-authoritative engine list that only contains a new session must not delete stored sessions.
    listedSessions = () => [rawSession("fresh")];
    await hub.refreshSessions({ agentId: "codebuddy", force: true });
    const afterNew = (await hub.getSessions({ agent: "codebuddy" }, {})).sessions;
    assert.ok(afterNew.some((s) => s.id === "codebuddy:stored"));
    assert.ok(afterNew.some((s) => s.id === "codebuddy:fresh"));

    // Later external transcript edits advance updated_at and re-sort the list.
    utimesSync(transcript, new Date(t1), new Date(t1));
    const afterEdit = (await hub.getSessions({ agent: "codebuddy" }, {})).sessions;
    assert.equal(afterEdit.find((s) => s.id === "codebuddy:stored")?.updated_at, new Date(t1).toISOString());
    assert.equal(afterEdit[0]?.id, "codebuddy:stored");
  } finally {
    await hub.dispose().catch(() => undefined);
    cache.close();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
