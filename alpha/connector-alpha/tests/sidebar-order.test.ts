import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  generateE2EKey,
  LocalRouter,
  Mesh,
  MeshCallError,
  type RpcContext,
  type RpcLogger,
  type Tunnel,
} from "meshcall";

import type { CallerIdentity } from "../src/common/caller.js";
import {
  applySlotPreservingOrder,
  mergeSidebarOrderPartition,
  migrateSidebarOrderDeviceId,
  type SidebarOrderState,
} from "../src/common/sidebar-order.js";
import { DeviceGate } from "../src/security/index.js";
import { DeviceService } from "../src/services/device-service.js";
import { MAX_SORT_KEY_LENGTH } from "../src/storage/session-sort-keys.js";
import { StateDb } from "../src/storage/state-db.js";

const INSTANCE_ID = "dev-sidebar-order-1";

function makeTempDir(t: test.TestContext, prefix = "aa-sidebar-order-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const silentLogger: RpcLogger = {
  debug: () => undefined,
  info: () => undefined,
  warning: () => undefined,
  error: () => undefined,
  log: () => undefined,
  bind: () => silentLogger,
};

function makeRpcContext(opts: {
  service: string;
  method: string;
  tunnel?: Tunnel | null;
  e2ePeerKey?: string | null;
  metadata?: Record<string, string>;
}): RpcContext {
  const trailers: Record<string, string> = {};
  const tunnel = opts.tunnel ?? null;
  return {
    service: opts.service,
    method: opts.method,
    callId: "call-sidebar-1",
    metadata: Object.freeze({ ...(opts.metadata ?? {}) }),
    signal: new AbortController().signal,
    deadlineMs: null,
    remainingMs: () => null,
    idempotencyKey: null,
    instanceId: INSTANCE_ID,
    tokenPrincipal: null,
    tunnel,
    e2e:
      opts.e2ePeerKey && tunnel
        ? {
            protocol: "Noise_IK_25519_AESGCM_SHA256",
            peerKey: opts.e2ePeerKey,
            pairingId: null,
            session: "lan-sess-1",
            tunnel,
          }
        : null,
    logger: silentLogger,
    setTrailer: (k, v) => {
      trailers[k] = v;
    },
    get trailers() {
      return Object.freeze({ ...trailers });
    },
  };
}

function makeSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test("applySlotPreservingOrder locks hidden slots and preserves visible projection across randomized trials", () => {
  const existing = ["mac:/a", "win:/b", "mac:/c", "win:/d", "mac:/e"];
  // Only win items visible -> swap win:/d ahead of win:/b; mac slots stay locked at indices 0, 2, 4.
  assert.deepEqual(applySlotPreservingOrder(existing, ["win:/d", "win:/b"]), [
    "mac:/a",
    "win:/d",
    "mac:/c",
    "win:/b",
    "mac:/e",
  ]);

  // Leading, interior, and trailing brand-new visible items.
  assert.deepEqual(
    applySlotPreservingOrder(["h1", "v1", "h2", "v2", "h3"], ["new-top", "v2", "new-mid", "v1", "new-end"]),
    ["new-top", "h1", "v2", "new-mid", "h2", "v1", "h3", "new-end"],
  );

  // Randomized property test: 60 trials.
  const rng = makeSeededRng(20261224);
  for (let trial = 0; trial < 60; trial += 1) {
    const count = 4 + Math.floor(rng() * 16);
    const full = Array.from({ length: count }, (_, i) => `item:${i}`);
    const visibleSet = new Set(full.filter(() => rng() < 0.55));
    const hiddenBefore = full.filter((id) => !visibleSet.has(id));
    const visible = full.filter((id) => visibleSet.has(id));
    // Fisher-Yates shuffle visible subset.
    for (let i = visible.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [visible[i], visible[j]] = [visible[j]!, visible[i]!];
    }
    const merged = applySlotPreservingOrder(full, visible);
    assert.deepEqual(
      merged.filter((id) => visibleSet.has(id)),
      visible,
      `visible projection mismatch on trial ${trial}`,
    );
    assert.deepEqual(
      merged.filter((id) => !visibleSet.has(id)),
      hiddenBefore,
      `hidden sequence mutated on trial ${trial}`,
    );
  }
});

test("mergeSidebarOrderPartition enforces monotonic revisions, scoped E2EE slot locking, and device-id migration", () => {
  const initial = {
    ids: ["mac:/secret-1", "win:/a", "mac:/secret-2", "win:/b"],
    watermark: "2026-12-20T00:00:00.000Z",
    revision: 3,
    updated_at: "2026-12-20T00:00:00.000Z",
  };

  // Lower or equal revision/timestamp is rejected cleanly.
  const stale = mergeSidebarOrderPartition("projects", initial, {
    ids: ["win:/b", "win:/a"],
    watermark: "2026-12-21T00:00:00.000Z",
    revision: 2,
    updated_at: "2026-12-21T00:00:00.000Z",
  });
  assert.equal(stale.changed, false);
  assert.deepEqual(stale.partition, initial);

  // Scoped Normal update (scopedDeviceIds = {"win"}) locks ALL mac:* slots in place.
  const scoped = mergeSidebarOrderPartition(
    "projects",
    initial,
    {
      ids: ["win:/b", "win:/a"],
      watermark: "2026-12-21T00:00:00.000Z",
      revision: 4,
      updated_at: "2026-12-21T00:00:00.000Z",
    },
    { scopedDeviceIds: new Set(["win"]) },
  );
  assert.equal(scoped.changed, true);
  assert.deepEqual(scoped.partition.ids, ["mac:/secret-1", "win:/b", "mac:/secret-2", "win:/a"]);
  assert.equal(scoped.partition.revision, 4);

  // Device ID migration rewrites offline machineId -> bound cloud deviceId across all 4 partitions.
  const preBind: SidebarOrderState = {
    devices: { ids: ["machine-1", "win"], watermark: "", revision: 1, updated_at: "2026-12-20T00:00:00.000Z" },
    pinned_projects: { ids: ["machine-1:/pin"], watermark: "", revision: 1, updated_at: "2026-12-20T00:00:00.000Z" },
    projects: { ids: ["machine-1:/a", "win:/b"], watermark: "", revision: 2, updated_at: "2026-12-20T00:00:00.000Z" },
    pinned_sessions: { ids: ["machine-1:s1"], watermark: "", revision: 1, updated_at: "2026-12-20T00:00:00.000Z" },
  };
  const migrated = migrateSidebarOrderDeviceId(preBind, "machine-1", "dev-cloud-mac");
  assert.equal(migrated.changed, true);
  assert.deepEqual(migrated.state.devices?.ids, ["dev-cloud-mac", "win"]);
  assert.deepEqual(migrated.state.pinned_projects?.ids, ["dev-cloud-mac:/pin"]);
  assert.deepEqual(migrated.state.projects?.ids, ["dev-cloud-mac:/a", "win:/b"]);
  assert.deepEqual(migrated.state.pinned_sessions?.ids, ["dev-cloud-mac:s1"]);
});

test("StateDb lossless rebalance never wipes manual order on key collision, compacts 37-zero keys, and keeps head-inserts bounded", (t) => {
  const dir = makeTempDir(t, "aa-sort-keys-");
  const db = new StateDb(dir);

  db.updateSettings({ sortMode: "manual" });
  const pA = db.ensureProjectForCwd("/repo/a");
  const pB = db.ensureProjectForCwd("/repo/b");
  const pC = db.ensureProjectForCwd("/repo/c");
  const pArchived = db.ensureProjectForCwd("/repo/archived");
  // Set updated_at opposite of manual order so any accidental ORDER BY updated_at DESC wipe would be detected!
  db.updateProject(pA.id, { updatedAt: "2026-12-01T01:00:00.000Z" });
  db.updateProject(pB.id, { updatedAt: "2026-12-01T02:00:00.000Z" });
  db.updateProject(pC.id, { updatedAt: "2026-12-01T03:00:00.000Z" });
  db.updateProject(pArchived.id, { archived: true, updatedAt: "2026-12-01T04:00:00.000Z" });

  // Establish manual order [pA, pB, pC] (opposite of updated_at DESC!) using orderedIds.
  db.reorderProject(pA.id, null, pB.id, [pA.id, pB.id, pC.id]);
  assert.deepEqual(
    db.listProjects({ sortMode: "manual" }).map((p) => p.id),
    [pA.id, pB.id, pC.id],
  );
  // Archived project must remain present and intact.
  const allWithArchived = db.listProjects({ sortMode: "manual", includeArchived: true });
  assert.equal(allWithArchived.length, 4);

  db.close();

  // Corrupt sort_keys in SQLite directly: force colliding keys + 37-leading-zero degenerate pinned sessions.
  const raw = new DatabaseSync(db.dbPath);
  try {
    raw.prepare("UPDATE projects SET sort_key = ? WHERE id = ?").run("a0", pA.id);
    raw.prepare("UPDATE projects SET sort_key = ? WHERE id = ?").run("a0", pB.id);
    raw.prepare("UPDATE projects SET sort_key = ? WHERE id = ?").run("a0", pC.id);
    // Insert 3 pinned sessions with 37-leading-zero keys (exact bug observed on real production DB).
    const z37 = "0".repeat(37);
    const ins = raw.prepare(
      "INSERT INTO sessions_meta (id, native_session_id, agent_id, cwd, title, pinned, archived, sort_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    ins.run("sp1", "n1", "codex", "/repo/a", "P1", 1, 0, `${z37}1`, "2026-12-01T01:00:00Z", "2026-12-01T01:00:00Z");
    ins.run("sp2", "n2", "codex", "/repo/a", "P2", 1, 0, `${z37}5`, "2026-12-01T02:00:00Z", "2026-12-01T02:00:00Z");
    ins.run("sp3", "n3", "codex", "/repo/a", "P3", 1, 0, `${z37}9`, "2026-12-01T03:00:00Z", "2026-12-01T03:00:00Z");
    // Force migration to re-run on next open.
    raw.prepare("DELETE FROM kv WHERE key = ?").run("migration:compact_degenerate_sort_keys_v1");
  } finally {
    raw.close();
  }

  // Reopen: startup migration compacts all 37-zero keys while preserving exact relative order!
  const db2 = new StateDb(dir);
  t.after(() => db2.close());
  const pinnedAfter = db2
    .listSessionsMeta()
    .filter((s) => s.pinned)
    .sort((a, b) => (a.sort_key < b.sort_key ? -1 : a.sort_key > b.sort_key ? 1 : 0));
  assert.deepEqual(
    pinnedAfter.map((s) => s.id),
    ["sp1", "sp2", "sp3"],
  );
  for (const s of pinnedAfter) {
    assert.ok(
      s.sort_key.length > 0 && s.sort_key.length <= MAX_SORT_KEY_LENGTH,
      `expected compacted sort_key <= ${MAX_SORT_KEY_LENGTH} chars, got "${s.sort_key}"`,
    );
  }

  // Reorder with colliding keys [pA("a0"), pB("a0"), pC("a0")] must rebalance losslessly without wiping to updated_at DESC!
  db2.reorderProject(pC.id, pA.id, pB.id, [pA.id, pC.id, pB.id]);
  assert.deepEqual(
    db2.listProjects({ sortMode: "manual" }).map((p) => p.id),
    [pA.id, pC.id, pB.id],
  );

  // Repeated 50x head inserts must never produce degenerate leading-zero keys.
  for (let i = 0; i < 50; i += 1) {
    db2.ensureProjectForCwd(`/repo/head-${i}`, undefined, { insertAt: "start" });
  }
  const headProjects = db2.listProjects({ sortMode: "manual" });
  assert.equal(headProjects[0]?.cwd, "/repo/head-49");
  assert.equal(headProjects[1]?.cwd, "/repo/head-48");
  for (const p of headProjects) {
    assert.ok(
      p.sort_key.length > 0 && p.sort_key.length <= MAX_SORT_KEY_LENGTH,
      `head-inserted project sort_key bloated: "${p.sort_key}"`,
    );
  }
});

test("StateDb groups worktree sessions with their main repository on reorderSession and freezes recent order on first drag", (t) => {
  const dir = makeTempDir(t, "aa-worktree-reorder-");
  const db = new StateDb(dir);
  t.after(() => db.close());

  // Start in recent mode with sessions in main repo and a Claude worktree.
  assert.equal(db.getSettings().sortMode, "recent");
  const sMain1 = db.upsertSessionMeta({
    nativeSessionId: "m1",
    agentId: "claude",
    cwd: "/work/repo",
    title: "Main 1",
    updatedAt: "2026-12-20T03:00:00.000Z",
  });
  const sWt = db.upsertSessionMeta({
    nativeSessionId: "w1",
    agentId: "claude",
    cwd: "/work/repo/.claude/worktrees/feature-x",
    title: "Worktree 1",
    updatedAt: "2026-12-20T02:00:00.000Z",
  });
  const sMain2 = db.upsertSessionMeta({
    nativeSessionId: "m2",
    agentId: "claude",
    cwd: "/work/repo",
    title: "Main 2",
    updatedAt: "2026-12-20T01:00:00.000Z",
  });

  // Move sMain2 ahead of sWt (between sMain1 and sWt) across the worktree boundary!
  db.reorderSession(sMain2.id, sMain1.id, sWt.id, [
    sMain1.id,
    sMain2.id,
    sWt.id,
  ]);
  // StateDb freezes exact screen order into sort_key while preserving recent->manual transition for DeviceService.
  const sorted = db.listSessionsMeta({ sortMode: "manual" });
  assert.deepEqual(
    sorted.map((s) => s.id),
    [sMain1.id, sMain2.id, sWt.id],
  );
  // Every sort key is strictly ascending and bounded.
  assert.ok(sorted[0]!.sort_key < sorted[1]!.sort_key);
  assert.ok(sorted[1]!.sort_key < sorted[2]!.sort_key);
  for (const s of sorted) {
    assert.ok(s.sort_key.length > 0 && s.sort_key.length <= MAX_SORT_KEY_LENGTH);
  }
});

test("StateDb auto-migrates sidebar_order from machineId to bound deviceId and syncs self-device reorders without ping-pong", (t) => {
  const dir = makeTempDir(t, "aa-sidebar-migrate-");
  const db = new StateDb(dir);
  t.after(() => db.close());

  const machineId = db.getMachineId();
  db.mergeSidebarOrder({
    projects: {
      ids: [`${machineId}:/repo/a`, "win:/repo/w", `${machineId}:/repo/b`],
      watermark: "2026-12-20T00:00:00.000Z",
      revision: 2,
      updated_at: "2026-12-20T00:00:00.000Z",
    },
  });

  // Bind to a cloud device ID -> getSidebarOrder() migrates machineId -> cloudDeviceId automatically.
  db.upsertProfileAuth("prof-1", "https://api.example.test", "usr_1", {
    accessToken: "t",
    refreshToken: "r",
    accessLevel: "full",
    user: { id: "usr_1", email: "a@example.test", name: "Alice" },
  });
  db.upsertProfileBinding("prof-1", "https://api.example.test", "usr_1", {
    enrollOnline: true,
    mode: "normal",
    deviceId: "dev-mac-bound",
    e2ePublicKey: "pub-test",
    e2ePrivateKey: "priv-test",
    allowMcp: false,
    deviceName: "Mac",
  });
  db.setActiveProfileId("prof-1");

  const migrated = db.getSidebarOrder();
  assert.deepEqual(migrated.projects?.ids, [
    "dev-mac-bound:/repo/a",
    "win:/repo/w",
    "dev-mac-bound:/repo/b",
  ]);

  // No-op when self-device relative order already matches (prevents revision ping-pong after set_sidebar_order).
  const noOp = db.syncSelfDeviceInSidebarOrder("projects", [
    "dev-mac-bound:/repo/a",
    "dev-mac-bound:/repo/b",
  ]);
  assert.equal(noOp, false);
  assert.equal(db.getSidebarOrder().projects?.revision, 2);

  // Remote single-device reorder swaps /repo/b above /repo/a -> updates self slots while locking win:/repo/w!
  const changed = db.syncSelfDeviceInSidebarOrder("projects", [
    "dev-mac-bound:/repo/b",
    "dev-mac-bound:/repo/a",
  ]);
  assert.equal(changed, true);
  assert.equal(db.getSidebarOrder().projects?.revision, 3);
  assert.deepEqual(db.getSidebarOrder().projects?.ids, [
    "dev-mac-bound:/repo/b",
    "win:/repo/w",
    "dev-mac-bound:/repo/a",
  ]);

  // Switching back to recent clears ONLY self-device keys, preserving win:/repo/w.
  assert.equal(db.clearSelfDeviceProjectsFromSidebarOrder(), true);
  assert.deepEqual(db.getSidebarOrder().projects?.ids, ["win:/repo/w"]);
  assert.equal(db.getSidebarOrder().projects?.revision, 4);
});

test("DeviceService set_sidebar_order broadcasts via Device/watch, enforces collaborator read/write isolation, and allows LAN owner", { timeout: 25_000 }, async (t) => {
  const prevStrict = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prevStrict === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prevStrict;
  });

  const dataDir = makeTempDir(t, "aa-device-sidebar-rpc-");
  const stateDb = new StateDb(dataDir);
  t.after(() => stateDb.close());

  const deviceKey = await generateE2EKey();
  stateDb.upsertProfileAuth("prof-rpc", "https://api.example.test", "usr_owner", {
    accessToken: "t",
    refreshToken: "r",
    accessLevel: "full",
    user: { id: "usr_owner", email: "alice@example.test", name: "Alice" },
  });
  stateDb.upsertProfileBinding("prof-rpc", "https://api.example.test", "usr_owner", {
    enrollOnline: true,
    mode: "normal",
    deviceId: INSTANCE_ID,
    e2ePublicKey: deviceKey.publicKey,
    e2ePrivateKey: deviceKey.privateKey,
    allowMcp: false,
    deviceName: "Alice Mac",
  });
  stateDb.setActiveProfileId("prof-rpc");

  const resolveCaller = (ctx: RpcContext): CallerIdentity => {
    if (ctx.metadata["x-caller-kind"] === "collaborator") {
      return {
        surface: "remote",
        kind: "remote_plain_client",
        role: "collaborator",
        clientId: "share:dsh_1/user:usr_bob/client:web_bob",
        shareId: "dsh_1",
        userId: "usr_bob",
      };
    }
    return { surface: "local", kind: "local_client", clientId: "local:owner" };
  };

  const deviceSvc = new DeviceService({
    stateDb,
    dataDir,
    connectorVersion: "3.0.0-test",
    deviceName: "Alice Mac",
    resolveCaller,
  });

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(deviceSvc, {
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  await using _serving = await serverMesh.startServing({
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  await using clientMesh = await Mesh.connect(router);

  const call = <Req, Res>(method: string, req: Req, metadata?: Record<string, string>) =>
    clientMesh.unary<Req, Res>("aa.v3.Device", method, req, {
      instance: INSTANCE_ID,
      ...(metadata ? { metadata } : {}),
    });

  // Start Device/watch stream to verify initial snapshot + real-time settings_updated broadcast.
  const watchStream = clientMesh.serverStream<
    Record<string, never>,
    { type: string; info?: { sidebar_order?: SidebarOrderState } }
  >("aa.v3.Device", "watch", {}, { instance: INSTANCE_ID });
  try {
    const snapEvt = await watchStream.next();
    assert.equal(snapEvt.done, false);
    assert.equal(snapEvt.value.type, "snapshot");

    const watchNextPromise = watchStream.next();

    // Owner writes initial sidebar_order containing both self (mac) and peer (win) keys.
    const setRes = await call<
      { order: SidebarOrderState; scoped_device_ids?: string[] },
      SidebarOrderState
    >("set_sidebar_order", {
      order: {
        devices: {
          ids: [INSTANCE_ID, "win"],
          watermark: "",
          revision: 1,
          updated_at: "2026-12-23T01:00:00.000Z",
        },
        projects: {
          ids: [`${INSTANCE_ID}:/secret`, "win:/a", "win:/b"],
          watermark: "2026-12-23T01:00:00.000Z",
          revision: 1,
          updated_at: "2026-12-23T01:00:00.000Z",
        },
      },
    });
    assert.deepEqual(setRes.projects?.ids, [`${INSTANCE_ID}:/secret`, "win:/a", "win:/b"]);

    const watchEvt = await watchNextPromise;
    assert.equal(watchEvt.done, false);
    assert.equal(watchEvt.value.type, "settings_updated");
    assert.deepEqual(watchEvt.value.info?.sidebar_order?.projects?.ids, [
      `${INSTANCE_ID}:/secret`,
      "win:/a",
      "win:/b",
    ]);
  } finally {
    await watchStream.cancel("done");
  }

  // Scoped peer update (scoped_device_ids = ["win"]) updates win order while preserving self secret slot.
  const scopedRes = await call<
    { order: SidebarOrderState; scoped_device_ids?: string[] },
    SidebarOrderState
  >("set_sidebar_order", {
    order: {
      projects: {
        ids: ["win:/b", "win:/a"],
        watermark: "2026-12-23T02:00:00.000Z",
        revision: 2,
        updated_at: "2026-12-23T02:00:00.000Z",
      },
    },
    scoped_device_ids: ["win"],
  });
  assert.deepEqual(scopedRes.projects?.ids, [`${INSTANCE_ID}:/secret`, "win:/b", "win:/a"]);

  // Owner info() includes sidebar_order; Collaborator info() MUST omit sidebar_order!
  const ownerInfo = await call<Record<string, never>, { sidebar_order?: SidebarOrderState }>("info", {});
  assert.deepEqual(ownerInfo.sidebar_order?.projects?.ids, [`${INSTANCE_ID}:/secret`, "win:/b", "win:/a"]);

  const collabInfo = await call<Record<string, never>, { sidebar_order?: SidebarOrderState }>(
    "info",
    {},
    { "x-caller-kind": "collaborator" },
  );
  assert.equal(collabInfo.sidebar_order, undefined);

  // Collaborator CANNOT call set_sidebar_order (both DeviceService and DeviceGate reject it).
  await assert.rejects(
    () =>
      call(
        "set_sidebar_order",
        {
          order: {
            projects: {
              ids: ["win:/hack"],
              watermark: "2026-12-23T03:00:00.000Z",
              revision: 99,
              updated_at: "2026-12-23T03:00:00.000Z",
            },
          },
        },
        { "x-caller-kind": "collaborator" },
      ),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );

  // Verify DeviceGate itself rejects collaborator on set_sidebar_order and allows LAN owner.
  const gate = new DeviceGate({ stateDb });
  t.after(() => gate.dispose());
  const remoteInterceptor = gate.createRemoteInterceptor();
  const collabTunnel: Tunnel = {
    id: "tun-collab",
    principal: "share:dsh_1/user:usr_bob/client:web_bob",
    scopes: [],
    sealed: false,
  };
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeRpcContext({ service: "aa.v3.Device", method: "set_sidebar_order", tunnel: collabTunnel }),
        {},
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );

  const lanPeerKey = (await generateE2EKey()).publicKey;
  stateDb.upsertLanPairedClient({
    clientPubKey: lanPeerKey,
    clientLabel: "Owner iPad LAN",
    platform: "ios",
  });
  const lanInterceptor = gate.createLanInterceptor();
  const lanOwnerTunnel: Tunnel = {
    id: "tun-lan-owner",
    principal: "lan:client_1",
    scopes: [],
    sealed: true,
  };
  const lanResult = await lanInterceptor(
    makeRpcContext({
      service: "aa.v3.Device",
      method: "set_sidebar_order",
      tunnel: lanOwnerTunnel,
      e2ePeerKey: lanPeerKey,
    }),
    {},
    async () => ({ ok: true }),
  );
  assert.deepEqual(lanResult, { ok: true });

  // Switching sort_mode back to "recent" clears self-device keys from sidebar_order.projects.
  await call("update_settings", { sort_mode: "recent" });
  const afterRecent = await call<Record<string, never>, { sidebar_order?: SidebarOrderState }>("info", {});
  assert.deepEqual(afterRecent.sidebar_order?.projects?.ids, ["win:/b", "win:/a"]);
});
