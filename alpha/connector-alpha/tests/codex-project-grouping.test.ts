import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import type { CallerIdentity } from "../src/common/caller.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

test("a uniquely assigned Codex session appears in the new sidebar group only for owner summaries", {
  skip: process.platform !== "win32",
}, async () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "aa-codex-group-"));
  const oldRoot = path.join(home, "old");
  const newRoot = path.join(home, "new");
  mkdirSync(newRoot);
  const stateDb = new StateDb(path.join(home, "state.db"));
  const cacheDb = new CacheDb(path.join(home, "cache.db"));
  const catalog = new DatabaseSync(path.join(home, "state_5.sqlite"));
  const caller: CallerIdentity = {
    surface: "local", kind: "local_client", clientPlatform: "desktop", clientId: "local:fixture", role: "owner",
  };
  const hub = new MultiAgentAapHub({
    stateDb, cacheDb, dataDir: home, tickIntervalMs: 0, codexSidebarPreview: true,
    env: { CODEX_HOME: home }, resolveCaller: () => caller,
  });

  try {
    stateDb.upsertAgentConfig("codex", { enabled: true });
    stateDb.ensureProjectForCwd(oldRoot);
    stateDb.ensureProjectForCwd(newRoot);
    const stamp = "2026-12-01T00:00:00.000Z";
    for (const id of ["moved", "sibling"]) {
      stateDb.upsertSessionMeta({
        id: "codex:" + id, nativeSessionId: id, agentId: "codex", cwd: oldRoot, title: id,
        createdAt: stamp, updatedAt: stamp,
      });
    }
    catalog.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY);
      CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, project_id TEXT, archived INTEGER);
      CREATE TABLE project_roots (project_id TEXT, path TEXT);
      INSERT INTO projects VALUES ('renamed');
    `);
    catalog.prepare("INSERT INTO project_roots VALUES ('renamed', ?)").run(newRoot);
    catalog.prepare("INSERT INTO threads VALUES ('moved', ?, 'renamed', 0)").run(oldRoot);

    const list = (params: Parameters<typeof hub.getSessions>[0]) => hub.getSessions(params, {});
    const rows = (await list({ summary_only: true })).sessions;
    assert.equal(rows.find(s => s.id === "codex:moved")?.cwd, newRoot);
    assert.equal(rows.find(s => s.id === "codex:sibling")?.cwd, oldRoot);
    assert.equal(stateDb.getSessionMeta("codex:moved")?.cwd, oldRoot);
    assert.deepEqual((await list({ summary_only: false, cwd: newRoot })).sessions, []);

    const watch = hub.watchSessions({ summary_only: true, cwd: newRoot }, {})[Symbol.asyncIterator]();
    try {
      const first = await watch.next();
      assert.equal(first.value?.type, "sessions_snapshot");
      assert.deepEqual(first.value.sessions.map((s: { id: string }) => s.id), ["codex:moved"]);
    } finally {
      await watch.return?.();
    }

    caller.role = "collaborator";
    assert.deepEqual((await list({ summary_only: true, cwd: newRoot })).sessions, []);
    caller.role = "owner";
    catalog.prepare("INSERT INTO project_roots VALUES ('renamed', ?)").run(oldRoot);
    assert.deepEqual((await list({ summary_only: true, cwd: newRoot })).sessions, []);
  } finally {
    try {
      await hub.dispose();
    } finally {
      catalog.close();
      stateDb.close();
      cacheDb.close();
      rmSync(home, { recursive: true, force: true });
    }
  }
});
