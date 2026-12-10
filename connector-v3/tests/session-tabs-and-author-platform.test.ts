import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh } from "meshcall";

import { DeviceClient } from "../generated/clients/device.js";
import {
  applyCloseSessionTabs,
  applyOpenSessionTab,
  applyReorderSessionTabs,
  applyUpdateSessionTab,
  sanitizeBrowserSyncUrl,
} from "../src/contracts/timeline-types.js";
import { DeviceGate } from "../src/security/device-gate.js";
import { DeviceService } from "../src/services/device-service.js";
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
