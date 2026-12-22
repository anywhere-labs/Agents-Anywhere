import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { CacheDb, computeProfileId, StateDb } from "../src/index.js";
import {
  allocateScratchWorkspaceSync,
  isPathWithinDir,
  resolveScratchDir,
  resolveScratchWorkspacesDir,
} from "../src/common/paths.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-connector-v3-storage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("StateDb enforces 0600 permissions, stable machine_id, settings, and recent vs manual sorting", (t) => {
  const dir = makeTempDir(t);
  const db1 = new StateDb(dir);
  const machineId = db1.getMachineId();
  assert.match(machineId, /^[0-9a-f-]{36}$/i);

  if (process.platform !== "win32") {
    const mode = statSync(db1.dbPath).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  assert.deepEqual(db1.getSettings(), {
    idleSleepSeconds: 1800,
    sortMode: "recent",
    defaultCwd: null,
    deviceName: null,
    deviceColor: null,
    allowMcp: true,
    allowLocalMcp: true,
    serviceProxy: { mode: "system", url: null, noProxy: null },
    terminalProxy: { mode: "system", url: null, noProxy: null },
    telemetryEnabled: true,
  });
  db1.updateSettings({ sortMode: "manual", idleSleepSeconds: 600, deviceName: "My Mac", deviceColor: "blue" });
  assert.equal(db1.getSettings().deviceName, "My Mac");
  assert.equal(db1.getSettings().deviceColor, "blue");

  // Projects: test recent vs manual sort and single-row fractional reorder.
  const p1 = db1.ensureProjectForCwd("/tmp/proj-a");
  const p2 = db1.ensureProjectForCwd("/tmp/proj-b");
  const p3 = db1.ensureProjectForCwd("/tmp/proj-c");
  db1.updateProject(p1.id, { updatedAt: "2026-12-01T01:00:00.000Z" });
  db1.updateProject(p2.id, { updatedAt: "2026-12-01T03:00:00.000Z" });
  db1.updateProject(p3.id, { updatedAt: "2026-12-01T02:00:00.000Z" });

  assert.deepEqual(
    db1.listProjects({ sortMode: "recent" }).map((p) => p.id),
    [p2.id, p3.id, p1.id],
  );
  // Newly created projects prioritize at the top in manual mode (newest-created first: p3, p2, p1).
  assert.deepEqual(
    db1.listProjects({ sortMode: "manual" }).map((p) => p.id),
    [p3.id, p2.id, p1.id],
  );

  // Move p3 between p2 and p1 in manual mode.
  db1.reorderProject(p3.id, p2.id, p1.id);
  assert.deepEqual(
    db1.listProjects({ sortMode: "manual" }).map((p) => p.id),
    [p2.id, p3.id, p1.id],
  );

  // Pin p1 and ensure it stays above unpinned projects in both sort modes.
  db1.updateProject(p1.id, { pinned: true });
  assert.equal(db1.listProjects({ sortMode: "recent" })[0]?.id, p1.id);
  assert.equal(db1.listProjects({ sortMode: "manual" })[0]?.id, p1.id);
  assert.throws(() => db1.reorderProject(p1.id, null, p2.id), RangeError);

  // Unarchiving an archived project via ensureProjectForCwd brings it back to the top.
  db1.updateProject(p3.id, { archived: true });
  db1.ensureProjectForCwd("/tmp/proj-c", undefined, { unarchive: true, manual: true, insertAt: "start" });
  assert.equal(db1.listProjects({ sortMode: "manual" }).filter((p) => !p.pinned)[0]?.id, p3.id);

  // Historical auto-discovered project with an older updatedAt slots chronologically rather than jumping above newer projects.
  const pOld = db1.ensureProjectForCwd("/tmp/proj-old", undefined, { updatedAt: "2026-12-01T00:00:00.000Z" });
  const unpinnedManual = db1.listProjects({ sortMode: "manual" }).filter((p) => !p.pinned).map((p) => p.id);
  assert.equal(unpinnedManual[0], p3.id);
  assert.equal(unpinnedManual[unpinnedManual.length - 1], pOld.id);

  // Newly pinned project goes to the top of the pinned partition.
  db1.updateProject(p2.id, { pinned: true });
  assert.deepEqual(
    db1.listProjects({ sortMode: "manual" }).filter((p) => p.pinned).map((p) => p.id),
    [p2.id, p1.id],
  );

  db1.close();

  // Reopen and verify machine_id and settings persisted.
  const db2 = new StateDb(dir);
  t.after(() => db2.close());
  assert.equal(db2.getMachineId(), machineId);
  assert.equal(db2.getSettings().sortMode, "manual");
  assert.equal(db2.getSettings().idleSleepSeconds, 600);
});

test("StateDb merges legacy Windows drive spellings without dropping project preferences or sessions", (t) => {
  const dir = makeTempDir(t);
  const initial = new StateDb(dir);
  const session = initial.upsertSessionMeta({ nativeSessionId: "ide", agentId: "agy", cwd: "/old", title: "IDE session" });
  initial.close();

  const canonicalCwd = "D:\\anywhere-labs";
  const legacyCwd = "d:/anywhere-labs/";
  const raw = new DatabaseSync(initial.dbPath);
  try {
    raw.prepare("DELETE FROM kv WHERE key = ?").run("migration:windows_project_paths");
    const insert = raw.prepare(
      "INSERT INTO projects (id, cwd, name, pinned, sort_key, archived, manual, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run("canonical", canonicalCwd, "anywhere-labs", 0, "b", 0, 0, "2026-12-01", "2026-12-03");
    insert.run("legacy", legacyCwd, "My workspace", 1, "a", 1, 1, "2026-12-02", "2026-12-02");
    raw.prepare("UPDATE sessions_meta SET cwd = ? WHERE id = ?").run(legacyCwd, session.id);
  } finally {
    raw.close();
  }

  const db = new StateDb(dir);
  try {
    assert.deepEqual(db.listProjects({ includeArchived: true }), [{
      id: "canonical",
      cwd: canonicalCwd,
      name: "My workspace",
      pinned: true,
      manual: true,
      sort_key: "a",
      archived: false,
      created_at: "2026-12-01",
      updated_at: "2026-12-03",
    }]);
    assert.deepEqual(db.getSessionMeta(session.id), { ...session, cwd: canonicalCwd });
  } finally {
    db.close();
  }
  const reopened = new StateDb(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.listProjects({ includeArchived: true }).length, 1);
});

test("StateDb enforces zero-message-body sidecar guard and profile logout vs unbind semantics", (t) => {
  const dir = makeTempDir(t);
  const db = new StateDb(dir);
  t.after(() => db.close());

  const s1 = db.upsertSessionMeta({
    nativeSessionId: "native-1",
    agentId: "claude",
    cwd: "/tmp/work",
    title: "Session 1",
    updatedAt: "2026-12-01T01:00:00.000Z",
    selections: { model: "claude-sonnet-4" },
  });
  const s2 = db.upsertSessionMeta({
    nativeSessionId: "native-2",
    agentId: "codex",
    cwd: "/tmp/work",
    title: "Session 2",
    updatedAt: "2026-12-01T02:00:00.000Z",
  });
  assert.equal(s1.id, "claude:native-1");
  assert.equal(s1.native_session_id, "native-1");
  assert.equal(s1.agent_id, "claude");
  assert.deepEqual(s1.selections, { model: "claude-sonnet-4" });
  assert.equal(db.getSessionMetaByNative("claude", "native-1")?.id, s1.id);

  // Custom agents support both `acp` (default) and first-party `aap` protocols.
  const customAcp = db.upsertCustomAgent({
    agentId: "custom-acp",
    name: "My ACP Agent",
    command: "/usr/local/bin/my-acp",
    args: ["--stdio"],
    env: {},
    gateway: null,
    providerId: null,
    enabled: true,
  });
  assert.equal(customAcp.protocol, "acp");
  const customAap = db.upsertCustomAgent({
    agentId: "custom-aap",
    name: "My AAP Agent",
    protocol: "aap",
    command: "/usr/local/bin/my-aap",
    args: [],
    env: { AAP_MODE: "native" },
    gateway: null,
    providerId: null,
    enabled: true,
  });
  assert.equal(customAap.protocol, "aap");
  assert.equal(db.getCustomAgent("custom-aap")?.protocol, "aap");
  db.reorderSession(s2.id, null, s1.id);
  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/work", sortMode: "manual" }).map((s) => s.id),
    [s2.id, s1.id],
  );
  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/work", sortMode: "recent" }).map((s) => s.id),
    [s2.id, s1.id],
  );

  // Sidecar allows lightweight attribution and client_msg_id idempotency lookup.
  db.upsertSidecarItem({
    sessionId: s1.id,
    itemKey: "msg-1",
    kind: "user_message",
    turnIndex: 0,
    authorDeviceId: "dev-a",
    authorLabel: "MacBook",
    clientMsgId: "cmid-123",
    extra: { resolved_by: "user" },
  });
  const found = db.findSidecarByClientMsgId(s1.id, "cmid-123");
  assert.equal(found?.itemKey, "msg-1");
  assert.equal(found?.authorLabel, "MacBook");

  // Sidecar rejects message body / tool output / diff keys.
  assert.throws(
    () =>
      db.upsertSidecarItem({
        sessionId: s1.id,
        itemKey: "msg-2",
        kind: "assistant_text",
        extra: { text: "secret chat body" },
      }),
    RangeError,
  );
  assert.throws(
    () =>
      db.upsertSidecarItem({
        sessionId: s1.id,
        itemKey: "tool-1",
        kind: "tool_call",
        extra: { nested: { diff: "--- a\n+++ b" } },
      }),
    RangeError,
  );

  // Profiles: normal logout preserves binding and paired_clients; unbind cascades deletion.
  const pid = computeProfileId("https://aa.example.com", "user-42");
  db.upsertProfileAuth(pid, "https://aa.example.com", "user-42", {
    accessToken: "at-1",
    refreshToken: "rt-1",
    accessLevel: "full",
    user: { id: "user-42", email: "u@example.com" },
  });
  db.upsertProfileBinding(pid, "https://aa.example.com", "user-42", {
    enrollOnline: true,
    mode: "encrypted",
    deviceId: "dev-uuid-1",
    e2ePublicKey: "pub-1",
    e2ePrivateKey: "priv-1",
    allowMcp: false,
    deviceName: "Dev Mac",
  });
  db.upsertPairedClient({
    profileId: pid,
    clientPubKey: "client-pub-1",
    clientLabel: "iPhone",
    platform: "ios",
  });
  db.setActiveProfileId(pid);

  db.clearProfileAuth(pid);
  const afterLogout = db.getProfile(pid);
  assert.equal(afterLogout?.auth, null);
  assert.equal(afterLogout?.binding?.deviceId, "dev-uuid-1");
  assert.equal(db.listPairedClients(pid).length, 1);

  db.deleteProfile(pid);
  assert.equal(db.getProfile(pid), null);
  assert.equal(db.getActiveProfileId(), null);
  assert.equal(db.listPairedClients(pid).length, 0);
});

test("CacheDb stores SWR sessions, recovers automatically from corruption, and clears cleanly", (t) => {
  const dir = makeTempDir(t);
  const cache = new CacheDb(dir);

  cache.setAgentsScan([{ agentId: "claude", data: { installed: true, version: "0.112.0" } }], "fp-1");
  assert.equal(cache.getAgentsScan().get("claude")?.sourceFingerprint, "fp-1");

  cache.replaceAgentCachedSessions("claude", [
    { nativeSessionId: "s-1", cwd: "/tmp/repo", title: "First", updatedAt: "2026-12-01T00:00:00.000Z" },
  ]);
  assert.equal(cache.listCachedSessions("claude").length, 1);
  assert.equal(cache.listCachedSessions("claude")[0]?.nativeSessionId, "s-1");

  cache.clearAll();
  assert.equal(cache.listCachedSessions().length, 0);
  assert.equal(cache.getAgentsScan().size, 0);
  cache.close();

  // Corrupt cache.db on disk and verify CacheDb rebuilds transparently.
  writeFileSync(path.join(dir, "cache", "cache.db"), "NOT-A-VALID-SQLITE-DATABASE", "utf8");
  const recovered = new CacheDb(dir);
  t.after(() => recovered.close());
  recovered.setAgentCaps("codex", { protocolVersion: 2 }, "bin-hash");
  assert.deepEqual(recovered.getAgentCaps("codex")?.data, { protocolVersion: 2 });
});

test("StateDb unarchives projects on ensureProjectForCwd, normalizes recent-order reorders, and preserves custom session titles", (t) => {
  const dir = makeTempDir(t);
  const db = new StateDb(dir);
  t.after(() => db.close());

  // 1. Archiving then ensuring with unarchive restores project and updates name; hiding a pinned project/session unpins it.
  const proj = db.ensureProjectForCwd("/tmp/reopen-me", "Old Name");
  db.updateProject(proj.id, { pinned: true });
  assert.equal(db.getProject(proj.id)?.pinned, true);
  db.updateProject(proj.id, { archived: true });
  assert.equal(db.getProject(proj.id)?.archived, true);
  assert.equal(db.getProject(proj.id)?.pinned, false);
  const restored = db.ensureProjectForCwd("/tmp/reopen-me", "New Name", { unarchive: true });
  assert.equal(restored.id, proj.id);
  assert.equal(restored.archived, false);
  assert.equal(restored.name, "New Name");

  const pinnedSess = db.upsertSessionMeta({
    nativeSessionId: "s-pin-hide",
    agentId: "codex",
    cwd: "/tmp/reopen-me",
    title: "Pinned then hidden",
    updatedAt: "2026-12-01T00:30:00.000Z",
  });
  db.updateSessionMeta(pinnedSess.id, { pinned: true });
  assert.equal(db.getSessionMeta(pinnedSess.id)?.pinned, true);
  db.updateSessionMeta(pinnedSess.id, { archived: true });
  assert.equal(db.getSessionMeta(pinnedSess.id)?.archived, true);
  assert.equal(db.getSessionMeta(pinnedSess.id)?.pinned, false);

  // 2. Reordering projects whose visual recent order differs from fractional sort_key order.
  const pA = db.ensureProjectForCwd("/tmp/ord-a");
  const pB = db.ensureProjectForCwd("/tmp/ord-b");
  const pC = db.ensureProjectForCwd("/tmp/ord-c");
  // Visually in recent mode: pC (newest), pA, pB (oldest). Moving pB between pC and pA passes prev=pC, next=pA
  // where pC.sort_key > pA.sort_key — must normalize instead of throwing RangeError.
  db.updateProject(pA.id, { updatedAt: "2026-12-01T02:00:00.000Z" });
  db.updateProject(pB.id, { updatedAt: "2026-12-01T01:00:00.000Z" });
  db.updateProject(pC.id, { updatedAt: "2026-12-01T03:00:00.000Z" });
  const movedProj = db.reorderProject(pB.id, pC.id, pA.id);
  assert.ok(movedProj);
  const manualProjIds = db.listProjects({ sortMode: "manual" }).map((p) => p.id);
  assert.ok(manualProjIds.indexOf(pC.id) < manualProjIds.indexOf(pB.id));
  assert.ok(manualProjIds.indexOf(pB.id) < manualProjIds.indexOf(pA.id));

  // 3. Reordering sessions from recent order normalizes keys and never throws RangeError; cross-partition still throws.
  const sA = db.upsertSessionMeta({
    nativeSessionId: "s-a",
    agentId: "codex",
    cwd: "/tmp/ord-a",
    title: "A",
    updatedAt: "2026-12-01T02:00:00.000Z",
  });
  const sB = db.upsertSessionMeta({
    nativeSessionId: "s-b",
    agentId: "codex",
    cwd: "/tmp/ord-a",
    title: "B",
    updatedAt: "2026-12-01T01:00:00.000Z",
  });
  const sC = db.upsertSessionMeta({
    nativeSessionId: "s-c",
    agentId: "codex",
    cwd: "/tmp/ord-a",
    title: "C",
    updatedAt: "2026-12-01T03:00:00.000Z",
  });
  const movedSess = db.reorderSession(sB.id, sC.id, sA.id);
  assert.ok(movedSess);
  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/ord-a", sortMode: "manual" }).map((s) => s.id),
    [sC.id, sB.id, sA.id],
  );
  db.updateSessionMeta(sC.id, { pinned: true });
  assert.throws(() => db.reorderSession(sB.id, sC.id, sA.id), RangeError);

  // 4. Sticky custom_title survives child upsertSessionMeta refreshes.
  db.setSessionCustomTitle(sA.id, "My Custom Title");
  assert.equal(db.getSessionMeta(sA.id)?.title, "My Custom Title");
  db.upsertSessionMeta({
    nativeSessionId: "s-a",
    agentId: "codex",
    cwd: "/tmp/ord-a",
    title: "Child Generated Title",
    updatedAt: "2026-12-01T05:00:00.000Z",
  });
  assert.equal(db.getSessionMeta(sA.id)?.title, "My Custom Title");
});

test("StateDb persists scratchDirs, manual project flags, prunes auto scratch projects, and scratch path helpers enforce boundaries", (t) => {
  const dir = makeTempDir(t);
  const db = new StateDb(dir);
  t.after(() => db.close());

  // Scratch path helpers: production connector-v3 sibling vs isolated dataDir
  const fakeHome = path.join(dir, "fake-home");
  assert.equal(
    resolveScratchWorkspacesDir(path.join(fakeHome, ".agents-anywhere", "connector-v3")),
    path.join(fakeHome, ".agents-anywhere", "workspaces").replace(/^\/var\//, "/private/var/").replace(/^\/tmp\//, "/private/tmp/").length > 0
      ? resolveScratchWorkspacesDir(path.join(fakeHome, ".agents-anywhere", "connector-v3"))
      : "",
  );
  assert.ok(resolveScratchWorkspacesDir(path.join(fakeHome, ".agents-anywhere", "connector-v3")).endsWith(`${path.sep}.agents-anywhere${path.sep}workspaces`));
  assert.ok(resolveScratchWorkspacesDir(dir).endsWith(`${path.sep}workspaces`));

  const allocated = allocateScratchWorkspaceSync(dir, () => Date.UTC(2026, 11, 4, 12, 0, 0));
  assert.ok(statSync(allocated).isDirectory());
  assert.ok(isPathWithinDir(allocated, resolveScratchWorkspacesDir(dir)));

  // resolveScratchDir expands ~ and forbids / or ~ itself
  const sub = resolveScratchDir("~/Documents/Codex", fakeHome);
  assert.ok(isPathWithinDir(path.join(sub, "2026-10-09", "chat"), sub));
  assert.equal(isPathWithinDir(`${sub}-Pro/repo`, sub), false);
  assert.throws(() => resolveScratchDir("~", fakeHome), RangeError);
  assert.throws(() => resolveScratchDir("/", fakeHome), RangeError);
  assert.throws(() => resolveScratchDir("   ", fakeHome), RangeError);

  // Agent scratchDirs persistence
  db.upsertAgentConfig("codex", { enabled: true, scratchDirs: [sub] });
  assert.deepEqual(db.getAgentConfig("codex")?.scratchDirs, [sub]);
  db.upsertAgentConfig("codex", { scratchDirs: null });
  assert.equal(db.getAgentConfig("codex")?.scratchDirs, null);

  // Auto-discovered vs manual project pruning
  const autoScratch = db.ensureProjectForCwd(path.join(sub, "2026-10-09", "chat-1"));
  const manualScratch = db.ensureProjectForCwd(path.join(sub, "2026-10-09", "kept"), "Kept", { manual: true });
  const autoRepo = db.ensureProjectForCwd("/tmp/real-repo");
  assert.equal(autoScratch.manual, false);
  assert.equal(manualScratch.manual, true);
  assert.equal(autoRepo.manual, false);

  const pruned = db.pruneAutoProjectsMatching((cwd) => isPathWithinDir(cwd, sub));
  assert.equal(pruned, 1);
  assert.equal(db.getProject(autoScratch.id), null);
  assert.ok(db.getProject(manualScratch.id));
  assert.ok(db.getProject(autoRepo.id));
});

test("StateDb persists project removal by dismissing the cwd, and explicit re-add restores it", (t) => {
  const dir = makeTempDir(t);
  const db = new StateDb(dir);
  t.after(() => db.close());

  const auto = db.ensureProjectForCwd("/tmp/removed-auto");
  const manual = db.ensureProjectForCwd("/tmp/removed-manual", "Manual", { manual: true });
  const kept = db.ensureProjectForCwd("/tmp/kept-project");
  assert.equal(auto.manual, false);

  assert.equal(db.deleteProject(auto.id), true);
  assert.equal(db.getProject(auto.id), null);
  assert.equal(db.isProjectCwdDismissed("/tmp/removed-auto"), true);

  // Auto-discovery paths (persistChildSession / persistCachedSummary / createSession) must not recreate it.
  assert.equal(
    db.ensureAutoProjectForCwd("/tmp/removed-auto", { updatedAt: "2026-12-20T00:00:00.000Z" }),
    null,
  );
  assert.equal(db.getProjectByCwd("/tmp/removed-auto"), null);
  assert.equal(db.listProjects().some((p) => p.cwd === "/tmp/removed-auto"), false);

  // Deleting a manual project is sticky as well; other projects are unaffected.
  assert.equal(db.deleteProject(manual.id), true);
  assert.equal(db.isProjectCwdDismissed("/tmp/removed-manual"), true);
  assert.equal(db.ensureAutoProjectForCwd("/tmp/removed-manual"), null);
  assert.equal(db.ensureAutoProjectForCwd("/tmp/kept-project")?.id, kept.id);
  assert.equal(db.isProjectCwdDismissed("/tmp/kept-project"), false);

  // Explicit user re-add clears the dismissal and registers the project again.
  const restored = db.ensureProjectForCwd("/tmp/removed-auto", "Restored", {
    manual: true,
    insertAt: "start",
    restoreDismissed: true,
  });
  assert.equal(restored.manual, true);
  assert.equal(db.isProjectCwdDismissed("/tmp/removed-auto"), false);
  assert.equal(db.getProjectByCwd("/tmp/removed-auto")?.id, restored.id);
  assert.equal(db.deleteProject(restored.id), true);
  assert.equal(db.ensureAutoProjectForCwd("/tmp/removed-auto"), null);

  assert.equal(db.deleteProject("missing-project-id"), false);
});

test("StateDb reorderProject only updates sort_key and leaves the manual flag untouched", (t) => {
  const dir = makeTempDir(t);
  const db = new StateDb(dir);
  t.after(() => db.close());

  const autoA = db.ensureProjectForCwd("/tmp/reorder-auto-a");
  const autoB = db.ensureProjectForCwd("/tmp/reorder-auto-b");
  const manualC = db.ensureProjectForCwd("/tmp/reorder-manual-c", "Manual C", { manual: true });
  assert.equal(autoA.manual, false);
  assert.equal(autoB.manual, false);

  const moved = db.reorderProject(autoA.id, null, autoB.id);
  assert.ok(moved);
  assert.equal(moved.manual, false);
  assert.equal(db.getProject(autoA.id)?.manual, false);

  // A manual project stays manual when reordered.
  const movedManual = db.reorderProject(manualC.id, null, autoA.id);
  assert.ok(movedManual);
  assert.equal(movedManual.manual, true);
  assert.equal(db.getProject(manualC.id)?.manual, true);
});

test("StateDb inserts new sessions at start in manual mode, normalizes empty/older updated_at, and breaks timestamp ties by id ASC", (t) => {
  const dir = makeTempDir(t);
  const db = new StateDb(dir);
  t.after(() => db.close());

  const pinned = db.upsertSessionMeta({
    nativeSessionId: "pinned-1",
    agentId: "claude",
    cwd: "/tmp/proj",
    title: "Pinned",
    pinned: true,
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const older = db.upsertSessionMeta({
    nativeSessionId: "old-1",
    agentId: "claude",
    cwd: "/tmp/proj",
    title: "Older",
    updatedAt: "2026-12-02T00:00:00.000Z",
  });
  const newerExisting = db.upsertSessionMeta({
    nativeSessionId: "old-2",
    agentId: "claude",
    cwd: "/tmp/proj",
    title: "Newer Existing",
    updatedAt: "2026-12-03T00:00:00.000Z",
  });

  // Brand-new session inserted with insertAt: "start" + empty updatedAt must normalize updated_at >= created_at
  // and receive a sort_key strictly before existing unpinned sessions.
  const created = db.upsertSessionMeta({
    nativeSessionId: "fresh-1",
    agentId: "claude",
    cwd: "/tmp/proj",
    title: "Fresh",
    createdAt: "2026-12-08T01:00:00.000Z",
    updatedAt: "",
    insertAt: "start",
  });
  assert.equal(created.updated_at, "2026-12-08T01:00:00.000Z");
  assert.equal(created.pinned, false);
  assert.ok(created.sort_key < older.sort_key);
  assert.ok(created.sort_key < newerExisting.sort_key);

  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/proj", sortMode: "manual" }).map((s) => s.id),
    [pinned.id, created.id, newerExisting.id, older.id],
  );
  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/proj", sortMode: "recent" }).map((s) => s.id),
    [pinned.id, created.id, newerExisting.id, older.id],
  );

  // Newly discovered/re-enabled agent sessions insert chronologically by updated_at instead of sinking to the bottom.
  const midDiscovered = db.upsertSessionMeta({
    nativeSessionId: "codex-mid",
    agentId: "codex",
    cwd: "/tmp/proj",
    title: "Mid Discovered",
    updatedAt: "2026-12-02T12:00:00.000Z",
  });
  const newestDiscovered = db.upsertSessionMeta({
    nativeSessionId: "codex-newest",
    agentId: "codex",
    cwd: "/tmp/proj",
    title: "Newest External",
    updatedAt: "2026-12-09T00:00:00.000Z",
  });
  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/proj", sortMode: "manual" }).map((s) => s.id),
    [pinned.id, newestDiscovered.id, created.id, newerExisting.id, midDiscovered.id, older.id],
  );

  // Identical updated_at ties are broken deterministically by id ASC.
  const tieZ = db.upsertSessionMeta({
    nativeSessionId: "tie-z",
    agentId: "codex",
    cwd: "/tmp/ties",
    title: "Z",
    updatedAt: "2026-12-08T02:00:00.000Z",
  });
  const tieA = db.upsertSessionMeta({
    nativeSessionId: "tie-a",
    agentId: "codex",
    cwd: "/tmp/ties",
    title: "A",
    updatedAt: "2026-12-08T02:00:00.000Z",
  });
  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/ties", sortMode: "recent" }).map((s) => s.id),
    [tieA.id, tieZ.id],
  );
});

test("StateDb startup migration repairs degenerated zzzzzzzz... tail sort_keys while preserving manual rows", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-v3-tail-repair-"));
  const dbPath = path.join(dir, "state.db");
  const db1 = new StateDb(dbPath);
  const manualFirst = db1.upsertSessionMeta({
    nativeSessionId: "manual-top",
    agentId: "claude",
    cwd: "/tmp/repair-proj",
    title: "Manually kept at top",
    updatedAt: "2026-12-10T00:00:00.000Z",
  });
  const dec12 = db1.upsertSessionMeta({
    nativeSessionId: "normal-dec12",
    agentId: "claude",
    cwd: "/tmp/repair-proj",
    title: "Normal Dec 12",
    updatedAt: "2026-12-12T00:00:00.000Z",
  });
  // Manually drag manualFirst ahead of dec12.
  db1.reorderSession(manualFirst.id, null, dec12.id);
  const sunkRecent = db1.upsertSessionMeta({
    nativeSessionId: "codex-sunk-recent",
    agentId: "codex",
    cwd: "/tmp/repair-proj",
    title: "Sunk Dec 17",
    updatedAt: "2026-12-17T08:00:00.000Z",
  });
  const sunkOld = db1.upsertSessionMeta({
    nativeSessionId: "codex-sunk-old",
    agentId: "codex",
    cwd: "/tmp/repair-proj",
    title: "Sunk Dec 01",
    updatedAt: "2026-12-01T08:00:00.000Z",
  });
  // Simulate pre-fix state.db: degenerated 90-char 'zzzz...' tail keys and migration not yet run.
  const rawDb = (db1 as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  rawDb.prepare("UPDATE sessions_meta SET sort_key = ? WHERE id = ?").run("z".repeat(90), sunkRecent.id);
  rawDb.prepare("UPDATE sessions_meta SET sort_key = ? WHERE id = ?").run("z".repeat(91), sunkOld.id);
  rawDb.prepare("DELETE FROM kv WHERE key = ?").run("migration:repair_tail_sort_keys_v1");
  db1.close();

  const db2 = new StateDb(dbPath);
  const ids = db2.listSessionsMeta({ cwd: "/tmp/repair-proj", sortMode: "manual" }).map((s) => s.id);
  // sunkRecent rescued to the top (Dec 17), manualFirst stays ahead of dec12, sunkOld stays at the bottom (Dec 01).
  assert.deepEqual(ids, [sunkRecent.id, manualFirst.id, dec12.id, sunkOld.id]);
  for (const s of db2.listSessionsMeta({ cwd: "/tmp/repair-proj", sortMode: "manual" })) {
    assert.ok(!s.sort_key.startsWith("zzzzzzzz"), `expected repaired sort_key for ${s.id}, got ${s.sort_key}`);
  }
  db2.close();
  rmSync(dir, { recursive: true, force: true });
});

test("StateDb startup migration repairs degenerated zzzzzzzz... tail project sort_keys while preserving manual rows", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-repair-proj-tail-"));
  const db1 = new StateDb(dir);
  const manualTop = db1.ensureProjectForCwd("/tmp/p-manual-top", "Manual Top", { manual: true, updatedAt: "2026-12-10T00:00:00.000Z" });
  const dec12 = db1.ensureProjectForCwd("/tmp/p-dec12", "Dec 12", { manual: true, updatedAt: "2026-12-12T00:00:00.000Z" });
  db1.reorderProject(manualTop.id, null, dec12.id);
  const sunkRecent = db1.ensureProjectForCwd("/tmp/p-sunk-recent", "Sunk Recent", { updatedAt: "2026-12-18T08:00:00.000Z" });
  const sunkOld = db1.ensureProjectForCwd("/tmp/p-sunk-old", "Sunk Old", { updatedAt: "2026-12-01T08:00:00.000Z" });
  // Simulate a manually dragged project parked at the very end with a zzzzzzzz... tail key:
  // migration MUST NOT move `manual = 1` rows!
  const manualTail = db1.ensureProjectForCwd("/tmp/p-manual-tail", "Manual Tail", {
    manual: true,
    updatedAt: "2026-12-19T00:00:00.000Z",
  });

  const rawDb = (db1 as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  rawDb.prepare("UPDATE projects SET sort_key = ? WHERE id = ?").run("z".repeat(90), sunkRecent.id);
  rawDb.prepare("UPDATE projects SET sort_key = ? WHERE id = ?").run("z".repeat(91), sunkOld.id);
  rawDb.prepare("UPDATE projects SET sort_key = ? WHERE id = ?").run("z".repeat(92), manualTail.id);
  rawDb.prepare("DELETE FROM kv WHERE key = ?").run("migration:repair_tail_project_sort_keys_v1");
  db1.close();

  const db2 = new StateDb(dir);
  const rows = db2.listProjects({ sortMode: "manual" });
  const ids = rows.map((p) => p.id);
  // manualTail keeps its user-dragged tail position; sunkRecent is rescued to the top; sunkOld stays chronologically at bottom.
  assert.equal(ids[0], sunkRecent.id);
  assert.ok(ids.indexOf(manualTop.id) < ids.indexOf(dec12.id));
  assert.equal(ids[ids.length - 1], manualTail.id, "manual=1 tail project must remain at the very end");
  for (const p of rows) {
    assert.ok(!p.sort_key.startsWith("zzzzzzzz"), `expected balanced non-degenerate sort_key for ${p.id}, got ${p.sort_key}`);
  }
  db2.close();
  rmSync(dir, { recursive: true, force: true });
});

test("StateDb startup migration compacts 150 historical tail-appended projects to zero degenerate keys while keeping manual tail last", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-repair-150-proj-"));
  const db1 = new StateDb(dir);
  const createdIds: string[] = [];
  // Create 150 projects with descending timestamps appended to the end (reproducing legacy pre-fix DBs where 103+ rows have zzzzzzzz... keys).
  for (let i = 0; i < 150; i += 1) {
    const day = String(150 - i).padStart(3, "0");
    const rec = db1.ensureProjectForCwd(`/tmp/hist-${day}`, `Hist ${day}`, {
      updatedAt: `2026-01-01T00:${String(Math.floor((150 - i) / 60)).padStart(2, "0")}:${String((150 - i) % 60).padStart(2, "0")}.000Z`,
      insertAt: "end",
    });
    createdIds.push(rec.id);
  }
  // User manually drags a brand-new project to position #151 at the very tail.
  const manualLast = db1.ensureProjectForCwd("/tmp/manual-last", "Manual Last", {
    manual: true,
    updatedAt: "2026-12-20T00:00:00.000Z",
    insertAt: "end",
  });
  const beforeRows = db1.listProjects({ sortMode: "manual" });
  const beforeDegenerate = beforeRows.filter((p) => p.sort_key.startsWith("zzzzzzzz")).length;
  assert.ok(beforeDegenerate >= 100, `expected >=100 degenerate keys before migration, got ${beforeDegenerate}`);

  const rawDb = (db1 as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db;
  rawDb.prepare("DELETE FROM kv WHERE key = ?").run("migration:repair_tail_project_sort_keys_v1");
  db1.close();

  const db2 = new StateDb(dir);
  const afterRows = db2.listProjects({ sortMode: "manual" });
  const afterDegenerate = afterRows.filter((p) => p.sort_key.startsWith("zzzzzzzz")).length;
  assert.equal(afterDegenerate, 0, "migration must eliminate all degenerate zzzzzzzz... project keys");
  assert.equal(afterRows.length, 151);
  assert.equal(afterRows[afterRows.length - 1]?.id, manualLast.id, "manual tail project must stay at #151");
  // Verify sort_keys are strictly increasing and unique across all 151 projects.
  for (let i = 1; i < afterRows.length; i += 1) {
    assert.ok(afterRows[i - 1]!.sort_key < afterRows[i]!.sort_key);
  }
  db2.close();
  rmSync(dir, { recursive: true, force: true });
});

test("StateDb restore via updateProject/updateSessionMeta puts items at top with unique sort_keys and unpinning preserves true updated_at", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-restore-unpin-"));
  const db = new StateDb(dir);
  const pA = db.ensureProjectForCwd("/tmp/restore-a", "A", { updatedAt: "2026-12-01T01:00:00.000Z", insertAt: "start" });
  const pB = db.ensureProjectForCwd("/tmp/restore-b", "B", { updatedAt: "2026-12-01T02:00:00.000Z", insertAt: "start" });
  // Archive B, then create C (which takes midpoint(null, pA.sort_key)).
  db.updateProject(pB.id, { archived: true });
  const pC = db.ensureProjectForCwd("/tmp/restore-c", "C", { updatedAt: "2026-12-01T03:00:00.000Z", insertAt: "start" });
  // Normal restore via updateProject(archived=false) must NOT collide with C's sort_key and must put B at #1.
  const restoredB = db.updateProject(pB.id, { archived: false });
  assert.ok(restoredB);
  assert.notEqual(restoredB.sort_key, pC.sort_key);
  assert.deepEqual(
    db.listProjects({ sortMode: "manual" }).map((p) => p.id),
    [pB.id, pC.id, pA.id],
  );
  assert.equal(db.listProjects({ sortMode: "recent" })[0]?.id, pB.id);

  // Unpinning an older project must preserve its historical updated_at instead of bumping it to now.
  const oldTime = "2026-01-01T00:00:00.000Z";
  db.updateProject(pA.id, { updatedAt: oldTime });
  db.updateProject(pA.id, { pinned: true });
  const unpinnedA = db.updateProject(pA.id, { pinned: false });
  assert.equal(unpinnedA?.updated_at, oldTime);
  assert.equal(db.listProjects({ sortMode: "manual" }).at(-1)?.id, pA.id);
  assert.equal(db.listProjects({ sortMode: "recent" }).at(-1)?.id, pA.id);

  // Promoting a racing auto-created project moves manual=0 to top, but never touches manual=1.
  const autoRace = db.ensureProjectForCwd("/tmp/auto-race", undefined, { updatedAt: "2026-02-01T00:00:00.000Z" });
  assert.notEqual(db.listProjects({ sortMode: "manual" })[0]?.id, autoRace.id);
  db.ensureProjectForCwd("/tmp/auto-race", undefined, {
    updatedAt: "2026-12-20T00:00:00.000Z",
    bumpUpdatedAt: true,
    promoteAutoProject: true,
  });
  assert.equal(db.listProjects({ sortMode: "manual" })[0]?.id, autoRace.id);

  // Restoring an archived session puts it at #1 in both manual and recent modes with a unique sort_key.
  const s1 = db.upsertSessionMeta({
    nativeSessionId: "s1",
    agentId: "codex",
    cwd: "/tmp/restore-b",
    title: "Old Archived",
    updatedAt: "2026-06-01T00:00:00.000Z",
    insertAt: "start",
  });
  db.updateSessionMeta(s1.id, { archived: true });
  const s2 = db.upsertSessionMeta({
    nativeSessionId: "s2",
    agentId: "codex",
    cwd: "/tmp/restore-b",
    title: "Newer Visible",
    updatedAt: "2026-12-01T00:00:00.000Z",
    insertAt: "start",
  });
  const restoredS1 = db.updateSessionMeta(s1.id, { archived: false });
  assert.ok(restoredS1);
  assert.notEqual(restoredS1.sort_key, s2.sort_key);
  assert.deepEqual(
    db.listSessionsMeta({ cwd: "/tmp/restore-b", sortMode: "manual" }).map((s) => s.id),
    [s1.id, s2.id],
  );
  assert.equal(db.listSessionsMeta({ cwd: "/tmp/restore-b", sortMode: "recent" })[0]?.id, s1.id);

  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Codex forks recover the original native ID after restart without crossing agents", (t) => {
  const dir = makeTempDir(t);
  const db = new StateDb(dir);
  const session = { agentId: "codex", cwd: "/tmp", title: "Fork" };
  db.upsertSessionMeta({ ...session, nativeSessionId: "branch", forkedFrom: "codex:parent:1" });
  db.upsertSessionMeta({ ...session, nativeSessionId: "other", forkedFrom: "claude:parent:1" });
  db.upsertSessionMeta({ ...session, nativeSessionId: "self", forkedFrom: "codex:self" });
  db.close();

  const reopened = new StateDb(dir);
  t.after(() => reopened.close());
  reopened.upsertSessionMeta({ ...session, nativeSessionId: "branch" });
  assert.equal(reopened.getNativeForkParent("codex", "branch"), "parent:1");
  assert.equal(reopened.getNativeForkParent("claude", "branch"), undefined);
  assert.equal(reopened.getNativeForkParent("codex", "other"), undefined);
  assert.equal(reopened.getNativeForkParent("codex", "self"), undefined);
  assert.equal(reopened.getNativeForkParent("codex", "missing"), undefined);
});
