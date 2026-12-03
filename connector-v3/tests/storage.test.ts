import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CacheDb, computeProfileId, StateDb } from "../src/index.js";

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
  });
  db1.updateSettings({ sortMode: "manual", idleSleepSeconds: 600, deviceName: "My Mac" });
  assert.equal(db1.getSettings().deviceName, "My Mac");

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
  assert.deepEqual(
    db1.listProjects({ sortMode: "manual" }).map((p) => p.id),
    [p1.id, p2.id, p3.id],
  );

  // Move p3 between p1 and p2 in manual mode.
  db1.reorderProject(p3.id, p1.id, p2.id);
  assert.deepEqual(
    db1.listProjects({ sortMode: "manual" }).map((p) => p.id),
    [p1.id, p3.id, p2.id],
  );

  // Pin p1 and ensure it stays above unpinned projects in both sort modes.
  db1.updateProject(p1.id, { pinned: true });
  assert.equal(db1.listProjects({ sortMode: "recent" })[0]?.id, p1.id);
  assert.equal(db1.listProjects({ sortMode: "manual" })[0]?.id, p1.id);
  assert.throws(() => db1.reorderProject(p1.id, null, p2.id), RangeError);

  db1.close();

  // Reopen and verify machine_id and settings persisted.
  const db2 = new StateDb(dir);
  t.after(() => db2.close());
  assert.equal(db2.getMachineId(), machineId);
  assert.equal(db2.getSettings().sortMode, "manual");
  assert.equal(db2.getSettings().idleSleepSeconds, 600);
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
