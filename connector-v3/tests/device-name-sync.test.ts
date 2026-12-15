import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh, Router } from "meshcall";

import {
  isPlaceholderDeviceName,
  resolveOnlineDeviceName,
  resolveSystemDeviceName,
} from "../src/common/device-name.js";
import { computeProfileId } from "../src/common/paths.js";
import { ConnectorHost } from "../src/host/connector-host.js";

const SERVER = "https://aa.example.test";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeCloudFetch(
  cloudRouterUrl: string,
  recorded: { registerNames: string[]; patchNames: string[] },
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : {};

    if (method === "POST" && url.endsWith("/devices/register")) {
      recorded.registerNames.push(String(body.name ?? ""));
      return new Response(
        JSON.stringify({
          device: {
            id: body.device_id,
            name: body.name,
            platform: body.platform,
            connector_version: body.connector_version,
            mode_hint: body.mode_hint,
          },
          device_secret: "devsec_test_123",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (method === "POST" && url.endsWith("/devices/router-token")) {
      return new Response(
        JSON.stringify({
          device_id: body.device_id,
          principal: "device",
          tokens: [
            {
              router_id: "r1",
              router_url: cloudRouterUrl,
              token: "mt_unused",
              token_id: "tok-1",
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (method === "PATCH" && url.includes("/devices/")) {
      recorded.patchNames.push(String(body.name ?? ""));
      return new Response(JSON.stringify({ device: { id: url.split("/").pop(), name: body.name } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

function seedLoggedInProfile(host: ConnectorHost): void {
  const profileId = computeProfileId(SERVER, "usr_1");
  host.stateDb.upsertProfileAuth(profileId, SERVER, "usr_1", {
    accessToken: "tok_test",
    refreshToken: "ref_test",
    accessLevel: "full",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    user: { id: "usr_1", email: "alice@example.test", name: "Alice" },
  });
  host.stateDb.setActiveProfileId(profileId);
}

test("device-name helpers classify placeholders and resolve OS device name cleanly", () => {
  assert.equal(isPlaceholderDeviceName(null), true);
  assert.equal(isPlaceholderDeviceName("   "), true);
  assert.equal(isPlaceholderDeviceName("This Computer"), true);
  assert.equal(isPlaceholderDeviceName("this computer"), true);
  assert.equal(isPlaceholderDeviceName("这台电脑"), true);
  assert.equal(isPlaceholderDeviceName("此电脑"), true);
  assert.equal(isPlaceholderDeviceName("mac"), false);

  assert.equal(
    resolveSystemDeviceName({
      platform: "darwin",
      hostname: "Alice-MBP.local",
      readMacComputerName: () => "Alice's MacBook Pro",
    }),
    "Alice's MacBook Pro",
  );
  assert.equal(
    resolveSystemDeviceName({
      platform: "darwin",
      hostname: "Alice-MBP.local",
      readMacComputerName: () => null,
    }),
    "Alice-MBP",
  );
  assert.equal(
    resolveSystemDeviceName({
      platform: "linux",
      hostname: "dev-box.local",
    }),
    "dev-box",
  );

  assert.equal(
    resolveOnlineDeviceName({
      localDeviceName: "  mac  ",
      optionDeviceName: "OptName",
      systemDeviceName: "System Name",
    }),
    "mac",
  );
  assert.equal(
    resolveOnlineDeviceName({
      localDeviceName: "This Computer",
      systemDeviceName: "HUAWEI MateBook Pro",
    }),
    "HUAWEI MateBook Pro",
  );
  assert.equal(
    resolveOnlineDeviceName({
      localDeviceName: "这台电脑",
      systemDeviceName: "HUAWEI MateBook Pro",
    }),
    "HUAWEI MateBook Pro",
  );
});

test("ConnectorHost.goOnline syncs locally configured deviceName on first enrollment and re-online", { timeout: 30_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-devname-custom-");
  const cloudRouter = new LocalRouter();
  await cloudRouter.start();
  t.after(() => cloudRouter.stop());
  const recorded = { registerNames: [] as string[], patchNames: [] as string[] };
  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    skipLock: true,
    enablePresence: false,
    fetchImpl: makeFakeCloudFetch(cloudRouter.url, recorded),
    buildRemoteMesh: () => new Mesh(cloudRouter),
    hubOptions: { tickIntervalMs: 0 },
  });
  await host.start();
  t.after(async () => {
    await host.stop();
  });

  seedLoggedInProfile(host);
  host.stateDb.updateSettings({ deviceName: "mac" });

  await host.goOnline({ mode: "encrypted" });
  assert.deepEqual(recorded.registerNames, ["mac"]);
  assert.equal(host.getStatus().device_name, "mac");

  // Go offline, rename locally, then go back online -> remote PATCH syncs the new name.
  await host.goOffline();
  host.stateDb.updateSettings({ deviceName: "Studio Mac" });
  await host.goOnline({});
  assert.deepEqual(recorded.patchNames, ["Studio Mac"]);
  assert.equal(host.getStatus().device_name, "Studio Mac");
});

test("ConnectorHost.goOnline replaces default 'This Computer' placeholder with OS device name", { timeout: 30_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-devname-default-");
  const cloudRouter = new LocalRouter();
  await cloudRouter.start();
  t.after(() => cloudRouter.stop());
  const recorded = { registerNames: [] as string[], patchNames: [] as string[] };
  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    skipLock: true,
    enablePresence: false,
    fetchImpl: makeFakeCloudFetch(cloudRouter.url, recorded),
    buildRemoteMesh: () => new Mesh(cloudRouter),
    hubOptions: { tickIntervalMs: 0 },
  });
  await host.start();
  t.after(async () => {
    await host.stop();
  });

  seedLoggedInProfile(host);
  const expectedSystemName = resolveSystemDeviceName();
  // Before any name is saved, status.device_name already resolves to the OS device name (never null or "This Computer"),
  // while stateDb.settings.deviceName remains null until explicitly persisted.
  assert.equal(host.stateDb.getSettings().deviceName, null);
  assert.equal(host.getStatus().device_name, expectedSystemName);

  host.stateDb.updateSettings({ deviceName: "This Computer" });
  assert.equal(host.getStatus().device_name, expectedSystemName);

  await host.goOnline({ mode: "normal" });
  assert.deepEqual(recorded.registerNames, [expectedSystemName]);
  assert.equal(host.stateDb.getSettings().deviceName, null);
  assert.equal(host.getStatus().device_name, expectedSystemName);
});

test("ConnectorHost reconciles server-side offline rename and syncs Device/update_settings appearance to cloud", { timeout: 30_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-devname-bidir-");
  const cloudRouter = new LocalRouter();
  await cloudRouter.start();
  t.after(() => cloudRouter.stop());

  let serverName = "Initial Mac";
  let serverColor: string | null = "blue";
  const patchPayloads: Array<Record<string, unknown>> = [];

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : {};

    if (method === "POST" && url.endsWith("/devices/register")) {
      serverName = String(body.name ?? serverName);
      serverColor = typeof body.color === "string" ? body.color : null;
      return new Response(
        JSON.stringify({
          device: {
            id: body.device_id,
            name: serverName,
            color: serverColor,
            platform: body.platform,
            connector_version: body.connector_version,
            mode_hint: body.mode_hint,
          },
          device_secret: "devsec_bidir_123",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (method === "POST" && url.endsWith("/devices/router-token")) {
      return new Response(
        JSON.stringify({
          device_id: body.device_id,
          principal: "device",
          device_name: serverName,
          device_color: serverColor,
          tokens: [
            {
              router_id: "r1",
              router_url: cloudRouter.url,
              token: "mt_unused",
              token_id: "tok-1",
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (method === "PATCH" && url.includes("/devices/")) {
      patchPayloads.push(body);
      if (typeof body.name === "string") serverName = body.name;
      if (body.clear_color === true) serverColor = null;
      else if (typeof body.color === "string") serverColor = body.color;
      return new Response(
        JSON.stringify({
          device: { id: url.split("/").pop(), name: serverName, color: serverColor },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ error: `unexpected ${method} ${url}` }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    skipLock: true,
    enablePresence: false,
    fetchImpl,
    buildRemoteMesh: () => new Mesh(cloudRouter),
    hubOptions: { tickIntervalMs: 0 },
  });
  await host.start();
  t.after(async () => {
    await host.stop();
  });

  seedLoggedInProfile(host);
  host.stateDb.updateSettings({ deviceName: "Initial Mac", deviceColor: "blue" });
  await host.goOnline({ mode: "encrypted" });
  assert.equal(host.getStatus().device_name, "Initial Mac");
  assert.equal(host.getStatus().device_color, "blue");

  // 1. Offline remote rename + color clear on control plane must NOT be clobbered on goOnline().
  await host.goOffline();
  serverName = "Remote Renamed Mac";
  serverColor = null;
  patchPayloads.length = 0;

  await host.goOnline({});
  assert.equal(patchPayloads.length, 1);
  assert.equal("name" in patchPayloads[0]!, false, "must not push stale local name over remote rename");
  assert.equal("color" in patchPayloads[0]!, false, "must not push stale local color over remote clear");
  assert.equal(host.getStatus().device_name, "Remote Renamed Mac");
  assert.equal(host.getStatus().device_color, null);
  assert.equal(host.getActiveProfile()?.deviceName, "Remote Renamed Mac");

  // 2. DeviceAdmin/rename must update locally without bouncing a redundant PATCH back to server.
  patchPayloads.length = 0;
  await host.renameDevice("Control Plane Renamed");
  await host.setDeviceColor("emerald");
  assert.equal(patchPayloads.length, 0, "DeviceAdmin/rename & setDeviceColor must not bounce PATCH");
  assert.equal(host.getStatus().device_name, "Control Plane Renamed");
  assert.equal(host.getStatus().device_color, "emerald");
  assert.equal(host.getActiveProfile()?.deviceName, "Control Plane Renamed");

  // 3. Device/update_settings via local Mesh must immediately sync name and cleared color to control plane.
  const localClient = await Mesh.connect(new Router(host.localRouter.url), {
    token: host.ready.admin_token,
    retry: false,
  });
  t.after(() => localClient.close().catch(() => undefined));
  const localDeviceId = host.getStatus().device_id!;
  assert.ok(localDeviceId);

  await localClient.unary(
    "aa.v3.Device",
    "update_settings",
    { device_name: "Mobile Renamed Mac", device_color: null },
    { instance: localDeviceId },
  );

  // Wait briefly for background #syncAppearanceToCloud flush.
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && (serverName !== "Mobile Renamed Mac" || serverColor !== null)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(serverName, "Mobile Renamed Mac");
  assert.equal(serverColor, null);
  assert.ok(
    patchPayloads.some((p) => p.name === "Mobile Renamed Mac" && p.clear_color === true),
    `expected PATCH with name & clear_color, got ${JSON.stringify(patchPayloads)}`,
  );
  assert.deepEqual(host.stateDb.getPendingCloudAppearanceSync(), { name: false, color: false });

  // 4. Offline switchMode -> goOnline() must push mode_hint and e2e_public_key_hint in PATCH /devices/:id.
  await host.goOffline();
  await host.switchMode("normal");
  patchPayloads.length = 0;
  await host.goOnline({});
  assert.equal(patchPayloads.length, 1);
  assert.equal(patchPayloads[0]?.mode_hint, "normal");
  assert.equal("e2e_public_key_hint" in patchPayloads[0]!, false);

  await host.goOffline();
  await host.switchMode("encrypted");
  patchPayloads.length = 0;
  await host.goOnline({});
  assert.equal(patchPayloads.length, 1);
  assert.equal(patchPayloads[0]?.mode_hint, "encrypted");
  assert.equal(patchPayloads[0]?.e2e_public_key_hint, host.getStatus().e2e_public_key);

  // 5. Agents/watch emits upsert on custom add/rename and updated snapshot on custom removal.
  const watchAbort = new AbortController();
  const receivedAgentEvents: Array<{
    type: string;
    agents?: Array<{ agent_id: string; name: string }>;
    agent?: { agent_id: string; name: string };
  }> = [];
  const watchDone = (async () => {
    try {
      for await (const ev of localClient.serverStream<
        Record<string, never>,
        {
          type: string;
          agents?: Array<{ agent_id: string; name: string }>;
          agent?: { agent_id: string; name: string };
        }
      >("aa.v3.Agents", "watch", {}, { instance: localDeviceId, signal: watchAbort.signal })) {
        receivedAgentEvents.push(ev);
      }
    } catch {
      // aborted
    }
  })();

  const waitForAgentEvent = async (pred: () => boolean, label: string) => {
    const end = Date.now() + 3_000;
    while (Date.now() < end) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for ${label}; events=${JSON.stringify(receivedAgentEvents.map((e) => ({ type: e.type, agent: e.agent?.agent_id, name: e.agent?.name, count: e.agents?.length })))}`);
  };

  await waitForAgentEvent(() => receivedAgentEvents.some((e) => e.type === "snapshot"), "initial agents snapshot");

  await localClient.unary(
    "aa.v3.Agents",
    "add_custom",
    { agent_id: "custom_sync_test", name: "Custom One", protocol: "acp", command: "echo", enabled: false },
    { instance: localDeviceId },
  );
  await waitForAgentEvent(
    () => receivedAgentEvents.some((e) => e.type === "upsert" && e.agent?.agent_id === "custom_sync_test" && e.agent?.name === "Custom One"),
    "custom agent add upsert",
  );

  await localClient.unary(
    "aa.v3.Agents",
    "update_settings",
    { agent_id: "custom_sync_test", name: "Custom Renamed" },
    { instance: localDeviceId },
  );
  await waitForAgentEvent(
    () => receivedAgentEvents.some((e) => e.type === "upsert" && e.agent?.agent_id === "custom_sync_test" && e.agent?.name === "Custom Renamed"),
    "custom agent rename upsert",
  );

  const countBeforeRemove = receivedAgentEvents.length;
  await localClient.unary(
    "aa.v3.Agents",
    "remove_custom",
    { agent_id: "custom_sync_test" },
    { instance: localDeviceId },
  );
  await waitForAgentEvent(
    () =>
      receivedAgentEvents
        .slice(countBeforeRemove)
        .some((e) => e.type === "snapshot" && !(e.agents ?? []).some((a) => a.agent_id === "custom_sync_test")),
    "custom agent removal snapshot",
  );

  watchAbort.abort();
  await watchDone;
});
