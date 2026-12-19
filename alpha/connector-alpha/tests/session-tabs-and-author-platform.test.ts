import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh } from "meshcall";
import {
  AapSessionEngine,
  cap,
  type AapHandler,
  type Session,
  type SessionCapabilities,
  type SessionsWatchEvent,
  type WatchEvent,
} from "@anywhere-labs/aap";

import { DeviceClient } from "../generated/clients/device.js";
import {
  applyCloseSessionTabs,
  applyOpenSessionTab,
  applyReorderSessionTabs,
  applyUpdateSessionTab,
  sanitizeBrowserSyncUrl,
} from "../src/contracts/timeline-types.js";
import { AA_EXT, MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { DeviceGate } from "../src/security/device-gate.js";
import { DeviceService } from "../src/services/device-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

test("SessionLayout atomic tab helpers support browser URL sync, auth stripping, concurrent opens, and client-local focus", () => {
  // Ephemeral auth params are always stripped from synced browser URLs.
  assert.equal(
    sanitizeBrowserSyncUrl("https://p-1.previews.example.com/app?aa_preview_code=secret123&tab=2#top"),
    "https://p-1.previews.example.com/app?tab=2#top",
  );
  assert.equal(sanitizeBrowserSyncUrl("about:blank"), undefined);
  assert.equal(sanitizeBrowserSyncUrl("javascript:alert(1)"), undefined);

  // Starting from null layout preserves implicit blank:home default, then opens a file tab alongside it.
  const l1 = applyOpenSessionTab(null, {
    tab: { id: "tab-file", kind: "file", path: "/repo/src/index.ts" },
  });
  assert.equal(l1.revision, 1);
  assert.equal("active" in l1, false);
  assert.deepEqual(
    l1.tabs.map((t) => t.id),
    ["blank:home", "tab-file"],
  );

  // Replace blank:home in place with a browser tab.
  const l2 = applyOpenSessionTab(l1, {
    tab: {
      id: "ignored-new-id",
      kind: "browser",
      url: "http://127.0.0.1:3000/dashboard?aa_preview_code=dropme",
      title: "Dashboard",
    },
    replaceTabId: "blank:home",
  });
  assert.equal(l2.revision, 2);
  assert.deepEqual(l2.tabs[0], {
    id: "blank:home",
    kind: "browser",
    url: "http://127.0.0.1:3000/dashboard",
    title: "Dashboard",
  });

  // Update browser tab URL without affecting other tabs.
  const l3 = applyUpdateSessionTab(l2, "blank:home", {
    url: "http://127.0.0.1:3000/settings",
    title: "Settings",
  });
  assert.equal(l3.revision, 3);
  assert.equal(l3.tabs[0]?.url, "http://127.0.0.1:3000/settings");
  assert.equal(l3.tabs[1]?.id, "tab-file");

  // Reorder preserves concurrently added tabs not included in orderedTabIds.
  const l4 = applyOpenSessionTab(l3, { tab: { id: "tab-diff", kind: "diff" } });
  const l5 = applyReorderSessionTabs(l4, ["tab-file", "blank:home"]);
  assert.deepEqual(
    l5.tabs.map((t) => t.id),
    ["tab-file", "blank:home", "tab-diff"],
  );

  // Close removes only the requested tabs; closing all tabs keeps an explicit empty array.
  const l6 = applyCloseSessionTabs(l5, ["tab-file", "tab-diff"]);
  assert.deepEqual(
    l6.tabs.map((t) => t.id),
    ["blank:home"],
  );
  const l7 = applyCloseSessionTabs(l6, ["blank:home"]);
  assert.deepEqual(l7.tabs, []);
});

test("DeviceService atomic tab RPCs persist, bump revision, broadcast onSessionMetaChanged, and DeviceGate reads aa-client-platform", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-tabs-rpc-"));
  const stateDb = new StateDb(path.join(tmpDir, "state.db"));
  const changed: string[] = [];
  const gate = new DeviceGate({ stateDb });

  stateDb.upsertSessionMeta({
    id: "codex:s1",
    nativeSessionId: "s1",
    agentId: "codex",
    cwd: tmpDir,
    title: "Tab Sync Test",
  });

  const router = await LocalRouter.start({ port: 0 });
  const observedPlatforms: Array<string | undefined> = [];
  const service = new DeviceService({
    dataDir: tmpDir,
    stateDb,
    resolveCaller: (ctx) => {
      const caller = gate.getCaller(ctx) ?? gate.resolveCaller("local", ctx);
      observedPlatforms.push(caller.clientPlatform);
      return caller;
    },
    onSessionMetaChanged: (sid) => {
      changed.push(sid);
    },
  });
  const serverMesh = new Mesh(router).mount(service, {
    instanceId: "dev-tab-sync",
    accessLog: false,
    strict: true,
    interceptors: [gate.createLocalInterceptor()],
  });
  const serving = await serverMesh.startServing({
    instanceId: "dev-tab-sync",
    accessLog: false,
    strict: true,
    interceptors: [gate.createLocalInterceptor()],
  });

  const baseClientMesh = await Mesh.connect(router);
  const clientMesh = baseClientMesh.withOptions({
    metadata: { "aa-client-platform": "web_mobile" },
  });
  const client = new DeviceClient(clientMesh, "dev-tab-sync");

  try {
    // Verify DeviceGate resolves declared aa-client-platform metadata on remote tunnels too.
    const resolved = gate.resolveCaller("remote", {
      service: "aap.v1.Sessions",
      method: "send",
      callId: "c1",
      metadata: { "aa-client-platform": "web_mobile" },
      signal: new AbortController().signal,
      tunnel: { id: "t1", principal: "user:u1/client:c_abc", sealed: false },
      e2e: null,
      tokenPrincipal: null,
      instanceId: "dev-tab-sync",
      remaining: () => 5000,
      setTrailer: () => undefined,
    } as never);
    assert.equal(resolved.clientPlatform, "web_mobile");

    // 1. open_session_tab
    const m1 = await client.open_session_tab("codex:s1", {
      id: "tab-browser-1",
      kind: "browser",
      url: "http://127.0.0.1:4096/preview?aa_preview_code=ephemeral",
      title: "Preview",
    });
    assert.equal(m1.layout?.revision, 1);
    assert.deepEqual(
      m1.layout?.tabs.map((t) => ({ id: t.id, kind: t.kind, url: t.url })),
      [
        { id: "blank:home", kind: "blank", url: undefined },
        { id: "tab-browser-1", kind: "browser", url: "http://127.0.0.1:4096/preview" },
      ],
    );

    // 2. update_session_tab
    const m2 = await client.update_session_tab("codex:s1", "tab-browser-1", {
      url: "http://127.0.0.1:4096/about",
      title: "About",
    });
    assert.equal(m2.layout?.revision, 2);
    assert.equal(m2.layout?.tabs[1]?.url, "http://127.0.0.1:4096/about");
    assert.equal(m2.layout?.tabs[1]?.title, "About");

    // 3. reorder_session_tabs
    const m3 = await client.reorder_session_tabs("codex:s1", ["tab-browser-1", "blank:home"]);
    assert.equal(m3.layout?.revision, 3);
    assert.deepEqual(
      m3.layout?.tabs.map((t) => t.id),
      ["tab-browser-1", "blank:home"],
    );

    // 4. close_session_tabs
    const m4 = await client.close_session_tabs("codex:s1", ["blank:home"]);
    assert.equal(m4.layout?.revision, 4);
    assert.deepEqual(
      m4.layout?.tabs.map((t) => t.id),
      ["tab-browser-1"],
    );

    assert.equal(changed.length, 4);
    // Live wire-level verification that `aa-client-platform` metadata reached DeviceGate over LocalRouter!
    assert.ok(observedPlatforms.every((p) => p === "web_mobile"));
  } finally {
    await baseClientMesh.close().catch(() => undefined);
    await serving.close().catch(() => undefined);
    await serverMesh.close().catch(() => undefined);
    await router.stop().catch(() => undefined);
    stateDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MultiAgentAapHub suppresses watchSessions broadcasts on layout-only tab updates while still notifying per-session watchSession", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-hub-layout-quiet-"));
  const stateDb = new StateDb(path.join(tmpDir, "state.db"));
  const cacheDb = new CacheDb(path.join(tmpDir, "cache.db"));

  stateDb.upsertAgentConfig("codex", { enabled: true });
  stateDb.upsertSessionMeta({
    id: "codex:s1",
    nativeSessionId: "s1",
    agentId: "codex",
    cwd: tmpDir,
    title: "Layout Quiet Test",
  });

  const caps: SessionCapabilities = {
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

  const childSession: Session = {
    id: "s1",
    agent: { id: "codex", title: "Codex" },
    cwd: tmpDir,
    title: "Layout Quiet Test",
    status: "idle",
    created_at: "2026-12-15T10:00:00.000Z",
    updated_at: "2026-12-15T10:00:00.000Z",
    selections: [],
    commands: [],
    actions: [],
    capabilities: caps,
  };

  const engine = new AapSessionEngine();
  engine.upsertAgent({
    id: "codex",
    title: "Codex",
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
  engine.registerSession(childSession);

  const unsupported = async () => {
    throw new Error("unsupported in test");
  };
  const handler: AapHandler = {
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
    getSnapshot: async ({ session_id, max_turns }) => engine.getSnapshot(session_id, max_turns),
    getTimeline: async (p) => engine.getTimeline(p),
    watchSession: ({ session_id, max_turns }, ctx) => engine.watchSession(session_id, max_turns, ctx.signal),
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
    dataDir: tmpDir,
    tickIntervalMs: 0,
    probeBinary: async () => ({ path: "/usr/bin/codex", version: "1.0.0" }),
    handlerFactory: async () => ({
      handler,
      close: async () => undefined,
      onExit: () => () => undefined,
    }),
  });

  const sessionsAc = new AbortController();
  const sessionAc = new AbortController();
  const listEvents: SessionsWatchEvent[] = [];
  const detailEvents: WatchEvent[] = [];

  const listLoop = (async () => {
    for await (const ev of hub.watchSessions({}, { signal: sessionsAc.signal })) {
      listEvents.push(ev);
    }
  })();

  const detailLoop = (async () => {
    for await (const ev of hub.watchSession({ session_id: "codex:s1" }, { signal: sessionAc.signal })) {
      detailEvents.push(ev);
    }
  })();

  const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  try {
    // Wait for both initial snapshots to settle (including initial child start).
    await waitFor(() => listEvents.some((e) => e.type === "sessions_snapshot"), "watchSessions snapshot");
    await waitFor(() => detailEvents.some((e) => e.type === "snapshot"), "watchSession snapshot");
    await new Promise((r) => setTimeout(r, 80));

    const listCountBeforeLayout = listEvents.length;
    const detailCountBeforeLayout = detailEvents.length;

    // 1. Layout-only tab update MUST reach watchSession (metaBus), MUST NOT emit on watchSessions (sessionsBus).
    const nextLayout = applyOpenSessionTab(null, {
      tab: { id: "tab-file-1", kind: "file", path: "/repo/README.md" },
    });
    stateDb.updateSessionMeta("codex:s1", { layout: nextLayout });
    hub.notifySessionMetaChanged("codex:s1");

    await waitFor(
      () =>
        detailEvents.slice(detailCountBeforeLayout).some(
          (e) =>
            e.type === "session_upsert" &&
            (e.session.ext?.[AA_EXT.layout] as { revision?: number } | undefined)?.revision === 1,
        ),
      "watchSession layout upsert",
    );
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      listEvents.length,
      listCountBeforeLayout,
      "layout-only tab change must not emit a session_upsert on watchSessions",
    );

    // 2. Pinning a session MUST still emit on watchSessions so sidebars stay in sync.
    stateDb.updateSessionMeta("codex:s1", { pinned: true });
    hub.notifySessionMetaChanged("codex:s1");

    await waitFor(
      () =>
        listEvents.slice(listCountBeforeLayout).some(
          (e) => e.type === "session_upsert" && e.session.ext?.[AA_EXT.pinned] === true,
        ),
      "watchSessions pinned upsert",
    );
  } finally {
    sessionsAc.abort();
    sessionAc.abort();
    await Promise.allSettled([listLoop, detailLoop]);
    await hub.dispose();
    cacheDb.close();
    stateDb.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
