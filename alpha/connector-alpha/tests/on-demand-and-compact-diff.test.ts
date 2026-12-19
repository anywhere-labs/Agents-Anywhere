import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AapSessionEngine,
  cap,
  type AapHandler,
  type Session,
  type SessionCapabilities,
  type SlotSummary,
  type Turn,
} from "@anywhere-labs/aap";

import {
  buildUnifiedDiffPatch,
  clearCompactDiffCache,
  compactToolDiffEntry,
  compactToolDiffs,
} from "../src/runtime/agents/compact-diff.js";
import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

const CAPS: SessionCapabilities = {
  send: cap(true, true),
  steer: cap(true, true),
  queue: cap(true, true),
  interrupt: cap(true, true),
  rename: cap(true, true),
  delete: cap(false, false),
  fork: cap(true, true),
  rewind: cap(false, false),
  set_selections: cap(true, true),
  run_command: cap(true, true),
  input_image: cap(true, true),
  input_audio: cap(false, false),
  input_file: cap(true, true),
};

test("compactToolDiffEntry shrinks 510-line 1-line edit >95% into valid unified diff", () => {
  clearCompactDiffCache();
  const lines = Array.from({ length: 510 }, (_, i) => `- Entry line ${i + 1}: ${"x".repeat(100)}`);
  const oldText = `${lines.join("\n")}\n`;
  const nextLines = [...lines];
  nextLines.splice(10, 0, "- Entry NEW: added a single changelog item");
  const newText = `${nextLines.join("\n")}\n`;

  const rawSize = oldText.length + newText.length;
  assert.ok(rawSize > 100_000, `expected >100KB raw diff, got ${rawSize}`);

  const compacted = compactToolDiffEntry({ path: "CHANGELOG.md", old_text: oldText, new_text: newText });
  assert.equal(compacted.old_text, undefined);
  assert.equal(compacted.path, "CHANGELOG.md");
  assert.ok(compacted.new_text.startsWith("--- a/CHANGELOG.md\n+++ b/CHANGELOG.md\n@@ "));
  assert.ok(compacted.new_text.includes("+- Entry NEW: added a single changelog item"));
  assert.ok(compacted.new_text.length < 2_000, `expected <2KB patch, got ${compacted.new_text.length}`);
});

test("compactToolDiffEntry handles 1500-line multi-hunk edit quickly and preserves new/small/patched diffs", () => {
  clearCompactDiffCache();
  const lines = Array.from({ length: 1500 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
  const oldText = `${lines.join("\n")}\n`;
  const nextLines = [...lines];
  nextLines[20] = "const line_21 = 2100;";
  nextLines[1400] = "const line_1401 = 140100;";
  const newText = `${nextLines.join("\n")}\n`;

  const t0 = performance.now();
  const compacted = compactToolDiffEntry({ path: "src/side-panel.tsx", old_text: oldText, new_text: newText });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 200, `expected fast compaction, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(compacted.old_text, undefined);
  const hunkCount = compacted.new_text.match(/^@@ /gm)?.length ?? 0;
  assert.equal(hunkCount, 2, "expected 2 disjoint hunks");
  assert.ok(compacted.new_text.includes("-const line_21 = 21;\n+const line_21 = 2100;"));
  assert.ok(compacted.new_text.includes("-const line_1401 = 1401;\n+const line_1401 = 140100;"));

  // Newly created file (no old_text) is untouched
  const created = { path: "new.ts", new_text: "export const a = 1;\n".repeat(200) };
  assert.equal(compactToolDiffEntry(created), created);

  // Small edit is untouched
  const small = { path: "tiny.ts", old_text: "const a = 1;\n", new_text: "const a = 2;\n" };
  assert.equal(compactToolDiffEntry(small), small);

  // Already unified diff patch is untouched
  const existingPatch = { path: "a.ts", new_text: buildUnifiedDiffPatch("a.ts", oldText, newText) };
  assert.equal(compactToolDiffEntry(existingPatch), existingPatch);

  // compactToolDiffs preserves reference when nothing needs compaction
  const untouched = [small, created];
  assert.equal(compactToolDiffs(untouched), untouched);
});

test("MultiAgentAapHub slims sidebar lists, compacts diffs before tail budget, and serves commands/slots on demand", async (t) => {
  clearCompactDiffCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-hub-ondemand-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const stateDb = new StateDb(path.join(dir, "state.db"));
  const cacheDb = new CacheDb(path.join(dir, "cache.db"));
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  const engine = new AapSessionEngine();
  const now = "2026-12-10T00:00:00Z";
  engine.upsertAgent({
    id: "antigravity",
    title: "Antigravity",
    protocol_version: "0.1",
    status: "ready",
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      create_session: cap(true, true),
      get_sessions: cap(true, true),
      watch_sessions: cap(true, true),
      inspect_context: cap(true, true),
    },
  });

  const commands = [
    { id: "compact", name: "compact", execution: "action" as const, args: { mode: "optional" as const }, description: "Compact" },
    ...Array.from({ length: 50 }, (_, i) => ({
      id: `skill-${i}`,
      name: `skill-${i}`,
      execution: "turn" as const,
      description: `Skill ${i} `.repeat(80),
    })),
  ];

  const baseSession: Session = {
    id: "s1",
    agent: { id: "antigravity", title: "Antigravity" },
    title: "Heavy session",
    cwd: dir,
    status: "idle",
    created_at: now,
    updated_at: now,
    capabilities: CAPS,
    selections: [
      { id: "model", kind: "single", role: "model", label: "Model", value: "m1", options: [{ value: "m1", label: "M1" }] },
    ],
    commands,
    actions: [{ id: "reload", label: "Reload", kind: "button" }],
  };
  engine.registerSession(baseSession);

  // Add 5 turns, each with a ~120 KB whole-file diff (raw total > 600 KB, well over 256 KB SNAPSHOT_TAIL_BUDGET).
  const bigLines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}: ${"z".repeat(100)}`);
  const bigOld = `${bigLines.join("\n")}\n`;
  for (let seq = 1; seq <= 5; seq += 1) {
    const edited = [...bigLines];
    edited[seq * 10] = `line ${seq * 10 + 1}: UPDATED IN TURN ${seq}`;
    const bigNew = `${edited.join("\n")}\n`;
    const turn: Turn = {
      id: `turn_${seq}`,
      seq,
      status: "completed",
      started_at: now,
      ended_at: now,
      items: [
        { id: `u_${seq}`, seq: 0, type: "user", parts: [{ type: "text", text: `Edit #${seq}` }] },
        {
          id: `tool_${seq}`,
          seq: 1,
          type: "tool",
          title: "edit_file",
          kind: "edit",
          status: "completed",
          diffs: [{ path: "CHANGELOG.md", old_text: bigOld, new_text: bigNew }],
        },
      ],
    };
    engine.upsertTurn("s1", turn, { silent: true });
  }

  // Register 1 inline subagent timeline slot + 30 log slots + 2 document slots.
  engine.upsertTimelineSlot("s1", {
    id: "sub_1",
    kind: "timeline",
    role: "subagent",
    title: "Research",
    status: "completed",
    updated_at: now,
  });
  for (let i = 0; i < 30; i += 1) {
    engine.upsertLogSlot(
      "s1",
      { id: `task-${i}`, kind: "log", role: "command", title: `task-${i}`, status: "completed", updated_at: now },
      `log ${i}`,
    );
  }
  engine.upsertDocumentSlot(
    "s1",
    { id: "doc-plan", kind: "document", role: "artifact", title: "plan.md", status: "ready", updated_at: now },
    "text/markdown",
    "# Plan",
  );

  const unsupported = async (): Promise<never> => {
    throw new Error("unsupported");
  };
  const fakeChild: AapHandler = {
    getAgents: async () => ({ agents: engine.getAgents() }),
    watchAgents: (_p, ctx) => engine.watchAgents(ctx.signal),
    authenticate: unsupported,
    inspectContext: unsupported,
    getSessions: async (p) => ({ sessions: engine.listSessions({ ...p, summaryOnly: p.summary_only }) }),
    watchSessions: (p, ctx) => engine.watchSessions({ ...p, summaryOnly: p.summary_only }, ctx.signal),
    getSession: async ({ session_id }) => ({ session: engine.getSession(session_id) }),
    createSession: unsupported,
    renameSession: unsupported,
    deleteSession: unsupported,
    forkSession: unsupported,
    rewindSession: unsupported,
    runSessionAction: unsupported,
    getSnapshot: async ({ session_id, max_turns, include_commands, slot_kinds }) =>
      engine.getSnapshot(session_id, max_turns, {
        ...(include_commands !== undefined ? { includeCommands: include_commands } : {}),
        ...(slot_kinds !== undefined ? { slotKinds: slot_kinds } : {}),
      }),
    getTimeline: async (p) => engine.getTimeline(p),
    watchSession: ({ session_id, max_turns, include_commands, slot_kinds }, ctx) =>
      engine.watchSession(session_id, max_turns, ctx.signal, {
        ...(include_commands !== undefined ? { includeCommands: include_commands } : {}),
        ...(slot_kinds !== undefined ? { slotKinds: slot_kinds } : {}),
      }),
    send: unsupported,
    cancelQueued: unsupported,
    promoteQueued: unsupported,
    interrupt: unsupported,
    setSelections: unsupported,
    runCommand: unsupported,
    interact: unsupported,
    getCommands: async ({ session_id }) => ({ commands: engine.getCommands(session_id) }),
    getSlots: async ({ session_id, kinds }) => ({ slots: engine.getSlots(session_id, kinds) }),
    watchSlots: ({ session_id, kinds }, ctx) => engine.watchSlots(session_id, kinds, ctx.signal),
    getSlot: async ({ session_id, slot_id, max_turns }) => engine.getSlotSnapshot(session_id, slot_id, max_turns),
    watchSlot: ({ session_id, slot_id, max_turns }, ctx) =>
      engine.watchSlot(session_id, slot_id, max_turns, ctx.signal),
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    catalog: AGENT_CATALOG,
    tickIntervalMs: 0,
    probeBinary: async () => ({ path: "/usr/bin/agy", version: "1.0.0" }),
    handlerFactory: async () => ({
      handler: fakeChild,
      protocolVersion: null,
      close: async () => {},
      onExit: () => () => {},
    }),
  });
  t.after(async () => {
    await hub.dispose();
  });

  await hub.enableAgent("antigravity");
  await hub.refreshSessions({ agentId: "antigravity", force: true });

  // 1. Sidebar list (`getSessions`) strips commands/selections/actions.
  const listed = await hub.getSessions({ agent: "antigravity" }, {});
  assert.equal(listed.sessions.length, 1);
  assert.deepEqual(listed.sessions[0]!.commands, []);
  assert.deepEqual(listed.sessions[0]!.selections, []);
  assert.deepEqual(listed.sessions[0]!.actions, []);

  // 2. Single-session `getSession` retains full metadata.
  const full = await hub.getSession({ session_id: "antigravity:s1" }, {});
  assert.equal(full.session.commands.length, 51);
  assert.equal(full.session.selections.length, 1);

  // 3. Slim `getSnapshot` omits commands (preserving compact cap), omits log/doc slots,
  //    AND compacts all 5 >100KB diffs BEFORE tail-budgeting so all 5 turns fit!
  const snap = await hub.getSnapshot(
    { session_id: "antigravity:s1", max_turns: 12, include_commands: false, slot_kinds: ["timeline"] },
    {},
  );
  assert.deepEqual(snap.session.commands, []);
  assert.equal(snap.session.capabilities.compact?.available, true);
  assert.equal(snap.session.capabilities.compact_instructions?.available, true);
  assert.deepEqual(snap.slots.map((s) => s.id), ["sub_1"]);
  assert.equal(snap.turns.length, 5, "all 5 turns should fit once diffs are compacted before tail budgeting");
  assert.equal(snap.has_more, false);
  const serializedBytes = JSON.stringify(snap).length;
  assert.ok(serializedBytes < 20_000, `expected slim snapshot <20KB (was >600KB raw), got ${serializedBytes}`);

  // 4. On-demand `getCommands` and `getSlots` return full backend state.
  const onDemandCommands = await hub.getCommands({ session_id: "antigravity:s1" }, {});
  assert.equal(onDemandCommands.commands.length, 51);

  const onDemandPanelSlots = await hub.getSlots(
    { session_id: "antigravity:s1", kinds: ["log", "document", "checklist"] },
    {},
  );
  assert.equal(onDemandPanelSlots.slots.length, 31);

  // 5. `watchSession` with `include_commands: false` keeps commands stripped even across `metaBus` updates,
  //    while `watchSlots` streams new log slots live.
  const watchAc = new AbortController();
  const watchIter = hub
    .watchSession(
      { session_id: "antigravity:s1", max_turns: 12, include_commands: false, slot_kinds: ["timeline"] },
      { signal: watchAc.signal },
    )
    [Symbol.asyncIterator]();
  const firstWatch = await watchIter.next();
  assert.equal(firstWatch.done, false);
  assert.equal(firstWatch.value.type, "snapshot");

  const slotsAc = new AbortController();
  const slotsIter = hub
    .watchSlots({ session_id: "antigravity:s1", kinds: ["log", "document"] }, { signal: slotsAc.signal })
    [Symbol.asyncIterator]();
  const firstSlots = await slotsIter.next();
  assert.equal(firstSlots.done, false);
  assert.equal(firstSlots.value.type, "slots_snapshot");
  if (firstSlots.value.type === "slots_snapshot") {
    assert.equal(firstSlots.value.slots.length, 31);
  }

  // Trigger a log slot update -> arrives on `watchSlots`, NOT on timeline-only `watchSession`.
  engine.upsertLogSlot(
    "s1",
    { id: "task-live", kind: "log", role: "command", title: "task-live", status: "running", updated_at: now },
    "running",
  );
  const liveSlotEv = await slotsIter.next();
  assert.equal(liveSlotEv.done, false);
  assert.equal(liveSlotEv.value.type, "slot_summary_upsert");
  if (liveSlotEv.value.type === "slot_summary_upsert") {
    assert.equal((liveSlotEv.value.slot as SlotSummary).id, "task-live");
  }

  // Trigger metaBus update -> arrives on `watchSession` with commands STILL stripped!
  hub.notifySessionMetaChanged("antigravity:s1");
  const metaEv = await watchIter.next();
  assert.equal(metaEv.done, false);
  assert.equal(metaEv.value.type, "session_upsert");
  if (metaEv.value.type === "session_upsert") {
    assert.deepEqual(metaEv.value.session.commands, []);
    assert.equal(metaEv.value.session.capabilities.compact?.available, true);
  }

  watchAc.abort();
  slotsAc.abort();
});
