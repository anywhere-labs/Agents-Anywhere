import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { Session, Turn } from "@anywhere-labs/aap";

import {
  buildExportTurnStops,
  buildSessionExportResponse,
  defaultExportStopIndex,
  SessionExportCache,
  type LoadedSessionExportSource,
} from "../src/runtime/agents/session-export.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function makeTurn(seq: number, userText: string, assistantText: string, extraItems: Turn["items"] = []): Turn {
  return {
    id: `turn_${seq}`,
    seq,
    status: "completed",
    started_at: `2026-12-18T10:0${seq}:00Z`,
    ended_at: `2026-12-18T10:0${seq}:10Z`,
    items: [
      { id: `u_${seq}`, seq: 1, type: "user", parts: [{ type: "text", text: userText }] },
      ...extraItems,
      { id: `a_${seq}`, seq: 100, type: "message", parts: [{ type: "text", text: assistantText }] },
    ],
  };
}

function makeSource(turns: Turn[]): LoadedSessionExportSource {
  const session: Session = {
    id: "claude:ses_demo",
    title: "修复导出上下文",
    agent: { id: "claude", title: "Claude Code" },
    cwd: "/repo/app",
    branch: "main",
    status: "idle",
    turn_count: turns.length,
    capabilities: {} as Session["capabilities"],
    selections: [],
    commands: [],
    actions: [],
    created_at: "2026-12-18T10:00:00Z",
    updated_at: "2026-12-18T10:10:00Z",
  };
  return {
    session,
    deviceName: "MacBook Pro",
    agentName: "Claude Code",
    epoch: "ep_1",
    turns,
    slots: [],
    planEntries: [{ id: "p1", text: "Add backend export RPC", status: "completed" }],
  };
}

describe("session-export SSOT stops & Markdown builder", () => {
  it("matches every vector in contracts/aa-v3/export-context-stops.json", () => {
    const raw = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "contracts/aa-v3/export-context-stops.json"), "utf8"),
    ) as { vectors: Array<{ total_turns: number; stops: number[]; default_stop_index: number }> };
    assert.ok(raw.vectors.length >= 10);
    for (const vec of raw.vectors) {
      const stops = buildExportTurnStops(vec.total_turns);
      assert.deepEqual(stops, vec.stops, `stops mismatch for total_turns=${vec.total_turns}`);
      assert.equal(
        defaultExportStopIndex(stops),
        vec.default_stop_index,
        `default_stop_index mismatch for total_turns=${vec.total_turns}`,
      );
      assert.ok(stops.length <= 8, `too many stops for total_turns=${vec.total_turns}`);
    }
  });

  it("picks ~50% midpoint default stop on omitted max_turns and defaults to compact modified-files + tool-counts", () => {
    const turns: Turn[] = [
      makeTurn(1, "第一轮问题", "第一轮回复"),
      makeTurn(2, "第二轮问题", "第二轮回复", [
        {
          id: "th_2",
          seq: 2,
          type: "thinking",
          text: "内部思考内容不应默认导出",
        },
        {
          id: "t_read",
          seq: 3,
          type: "tool",
          title: "Read src/app.ts",
          kind: "read",
          status: "completed",
          output: "export const SECRET_OUTPUT = 1",
        },
      ]),
      makeTurn(3, "第三轮修改", "第三轮完成", [
        {
          id: "t_edit",
          seq: 4,
          type: "tool",
          title: "Edit src/app.ts",
          kind: "edit",
          status: "completed",
          diffs: [{ path: "src/app.ts", old_text: "const a = 1", new_text: "const a = 2" }],
        },
        {
          id: "t_exec",
          seq: 5,
          type: "tool",
          title: "yarn test",
          kind: "execute",
          status: "completed",
          input: { command: "yarn test" },
          output: "all passed",
        },
      ]),
      makeTurn(4, "第四轮收尾", "第四轮答复"),
    ];
    const source = makeSource(turns);

    // Omitted max_turns picks midpoint stop (index 2 of [1,2,3,4] -> 3 turns: turns 2..4)
    const def = buildSessionExportResponse(source, { session_id: source.session.id }, "2026-12-18T10:15:00Z");
    assert.equal(def.total_turns, 4);
    assert.deepEqual(def.turn_stops, [1, 2, 3, 4]);
    assert.equal(def.default_stop_index, 2);
    assert.equal(def.selected_stop_index, 2);
    assert.equal(def.included_turns, 3);
    assert.deepEqual(def.modified_files, ["src/app.ts"]);
    assert.equal(def.available_thinking_count, 1);
    assert.deepEqual(def.available_tool_counts, {
      read_search: 1,
      edit: 1,
      execute: 1,
      web_other: 0,
      subagent: 0,
    });
    assert.ok(!def.markdown.includes("第一轮问题"));
    assert.ok(def.markdown.includes("第二轮问题"));
    assert.ok(def.markdown.includes("- **Modified files**: `src/app.ts`"));
    assert.ok(def.markdown.includes("- **Tools used**: 1 file edit, 1 shell command"));
    // Compact default excludes diff hunks, tool outputs, thinking, and plans
    assert.ok(!def.markdown.includes("const a = 2"));
    assert.ok(!def.markdown.includes("SECRET_OUTPUT"));
    assert.ok(!def.markdown.includes("内部思考内容"));
    assert.ok(!def.markdown.includes("## Plan"));

    // Explicit max_turns: 0 exports all 4 turns + full detail + thinking + plans
    const full = buildSessionExportResponse(
      source,
      {
        session_id: source.session.id,
        max_turns: 0,
        include_thinking: true,
        include_plans: true,
        tool_detail: "full",
      },
      "2026-12-18T10:15:00Z",
    );
    assert.equal(full.included_turns, 4);
    assert.equal(full.selected_stop_index, 3);
    assert.ok(full.markdown.includes("第一轮问题"));
    assert.ok(full.markdown.includes("内部思考内容"));
    assert.ok(full.markdown.includes("const a = 2"));
    assert.ok(full.markdown.includes("## Plan"));
    assert.ok(full.markdown.includes("Add backend export RPC"));
  });

  it("evicts expired and LRU entries in SessionExportCache", () => {
    const cache = new SessionExportCache({ maxEntries: 2, idleTtlMs: 1000, runningTtlMs: 200 });
    const s1 = makeSource([makeTurn(1, "a", "b")]);
    const s2 = makeSource([makeTurn(1, "c", "d")]);
    const s3 = makeSource([makeTurn(1, "e", "f")]);
    cache.set("s1", s1, 100);
    cache.set("s2", s2, 100);
    assert.equal(cache.get("s1", 500), s1);
    cache.set("s3", s3, 600);
    // s2 was LRU and evicted; s1 stays until TTL
    assert.equal(cache.get("s2", 650), null);
    assert.equal(cache.get("s1", 650), s1);
    assert.equal(cache.get("s1", 1200), null);
  });
});
