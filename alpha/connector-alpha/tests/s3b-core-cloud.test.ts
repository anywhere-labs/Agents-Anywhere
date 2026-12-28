import assert from "node:assert/strict";
import test from "node:test";
import { waitFor } from "./_helpers/test-helpers.js";

import { LocalRouter, Mesh, UnauthenticatedError, method, query, service, z } from "meshcall";

import {
  CloudClient,
  CloudHttpError,
  PresenceLoop,
  backoffDelay,
  createPreviewControlApi,
  isDeviceIdConflict,
  type PresenceReport,
  type RouterTokenEntry,
} from "../src/host/cloud-client.js";

// ---------------------------------------------------------------------------
// mock fetch
// ---------------------------------------------------------------------------

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(
  handler: (req: RecordedRequest) => { status?: number; body?: unknown } | undefined,
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    const req: RecordedRequest = {
      method: init?.method ?? "GET",
      url: String(input),
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    requests.push(req);
    const res = handler(req) ?? { status: 404, body: { detail: "no route" } };
    const status = res.status ?? 200;
    const empty = res.body === undefined || status === 204;
    return new Response(empty ? null : JSON.stringify(res.body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

const SERVER = "https://aa.example.com/";

test("CloudClient: device login flow (start / poll statuses / approved) and token refresh / logout", async () => {
  let pollCount = 0;
  const { fetchImpl, requests } = mockFetch((req) => {
    const route = `${req.method} ${new URL(req.url).pathname}`;
    switch (route) {
      case "POST /auth/device/start":
        return {
          body: {
            device_code: "dc-1",
            user_code: "K7M2-9P4X",
            verification_uri: "https://aa.example.com/claim",
            verification_uri_complete: "https://aa.example.com/claim?code=K7M2-9P4X",
            expires_in: 600,
            interval: 3,
          },
        };
      case "POST /auth/device/poll": {
        pollCount++;
        if (pollCount === 1) return { status: 202, body: { status: "pending" } };
        if (pollCount === 2) return { status: 200, body: { status: "slow_down", interval: 10 } };
        if (pollCount === 3) return { status: 400, body: { error: "authorization_pending" } };
        if (pollCount === 4) return { status: 400, body: { detail: { code: "expired_token" } } };
        if (pollCount === 5) return { status: 403, body: { error: "access_denied" } };
        if (pollCount === 6) return { status: 500, body: { detail: "boom" } };
        return {
          body: {
            access_token: "at-1",
            refresh_token: "rt-1-aaaaaaaaaaaaaaaa",
            expires_in: 900,
            access_level: "full",
            user: { id: "u-1", email: "a@b.c", display_name: "Alice" },
          },
        };
      }
      case "POST /auth/refresh":
        return { body: { access_token: "at-2", refresh_token: "rt-2-bbbbbbbbbbbbbbbb", expires_in: 900 } };
      case "POST /auth/logout":
        return { body: { ok: true } };
      default:
        return undefined;
    }
  });
  let now = Date.parse("2026-12-01T00:00:00.000Z");
  const client = new CloudClient({ fetchImpl, now: () => now });

  const start = await client.startDeviceLogin(SERVER, { accessLevel: "full", clientName: "Desktop" });
  assert.equal(start.deviceCode, "dc-1");
  assert.equal(start.userCode, "K7M2-9P4X");
  assert.equal(start.intervalSeconds, 3);
  assert.equal(start.accessLevel, "full");
  assert.equal(start.expiresAt, "2026-12-01T00:10:00.000Z");
  assert.equal(start.verificationUriComplete, "https://aa.example.com/claim?code=K7M2-9P4X");
  assert.equal(requests[0]!.url, "https://aa.example.com/auth/device/start");
  assert.deepEqual(requests[0]!.body, { access_level: "full", client_name: "Desktop" });

  assert.deepEqual(await client.pollDeviceLogin(SERVER, "dc-1"), { status: "pending" });
  assert.deepEqual(await client.pollDeviceLogin(SERVER, "dc-1"), { status: "slow_down", intervalSeconds: 10 });
  assert.deepEqual(await client.pollDeviceLogin(SERVER, "dc-1"), { status: "pending" });
  assert.deepEqual(await client.pollDeviceLogin(SERVER, "dc-1"), { status: "expired" });
  assert.deepEqual(await client.pollDeviceLogin(SERVER, "dc-1"), { status: "denied" });
  await assert.rejects(
    () => client.pollDeviceLogin(SERVER, "dc-1"),
    (err: unknown) => err instanceof CloudHttpError && err.status === 500,
  );
  const approved = await client.pollDeviceLogin(SERVER, "dc-1");
  assert.equal(approved.status, "approved");
  if (approved.status !== "approved") throw new Error("unreachable");
  assert.equal(approved.tokens.accessToken, "at-1");
  assert.equal(approved.tokens.refreshToken, "rt-1-aaaaaaaaaaaaaaaa");
  assert.equal(approved.tokens.accessLevel, "full");
  assert.equal(approved.tokens.expiresAt, "2026-12-01T00:15:00.000Z");
  assert.deepEqual(approved.tokens.user, { id: "u-1", email: "a@b.c", name: "Alice" });

  now += 1000;
  const refreshed = await client.refreshAccessToken(SERVER, "rt-1-aaaaaaaaaaaaaaaa", "full");
  assert.equal(refreshed.accessToken, "at-2");
  assert.equal(refreshed.refreshToken, "rt-2-bbbbbbbbbbbbbbbb");
  assert.equal(refreshed.accessLevel, "full");
  assert.equal(refreshed.user, undefined);
  assert.deepEqual(requests.at(-1)!.body, { refresh_token: "rt-1-aaaaaaaaaaaaaaaa" });

  await client.logoutToken(SERVER, "rt-2-bbbbbbbbbbbbbbbb", "at-2");
  const logoutReq = requests.at(-1)!;
  assert.equal(new URL(logoutReq.url).pathname, "/auth/logout");
  assert.equal(logoutReq.headers.authorization, "Bearer at-2");

  await assert.rejects(() => client.startDeviceLogin("ftp://nope"), /http\(s\)/);
});

test("CloudClient: register (409 conflict surfaced), update, delete, router tokens, drive; errors never leak secrets", async () => {
  let registerCalls = 0;
  const { fetchImpl, requests } = mockFetch((req) => {
    const route = `${req.method} ${new URL(req.url).pathname}`;
    if (route === "POST /devices/register") {
      registerCalls++;
      if (registerCalls === 1) return { status: 409, body: { detail: "device_id already registered" } };
      if (registerCalls === 3) return { status: 401, body: { detail: "token expired" } };
      return {
        body: {
          device: { id: "dev-uuid-2", name: "Mac", platform: "macos", connector_version: "3.0.0", mode_hint: "encrypted" },
          device_secret: "ds-secret-0123456789",
        },
      };
    }
    if (route === "PATCH /devices/dev-uuid-2") {
      return { body: { device: { id: "dev-uuid-2", name: "Renamed", platform: "macos", connector_version: "3.0.0", mode_hint: "normal" } } };
    }
    if (route === "DELETE /devices/dev-uuid-2") return { status: 204 };
    if (route === "DELETE /devices/gone") return { status: 404, body: { detail: "nope" } };
    if (route === "POST /devices/router-token") {
      return {
        body: {
          device_id: "dev-uuid-2",
          principal: "device:dev-uuid-2",
          tokens: [{ router_id: "r1", router_url: "wss://r1.example.com", token: "mt_x", token_id: "t1", expires_at: "2026-12-02T00:00:00Z" }],
        },
      };
    }
    if (route === "GET /drive/files/f%2F1/download-url") {
      return {
        body: {
          file: { id: "f/1", name: "a.bin" },
          download: { method: "GET", url: "https://s3.example.com/a.bin?sig=1" },
        },
      };
    }
    return undefined;
  });
  const client = new CloudClient({ fetchImpl });

  await assert.rejects(
    () =>
      client.registerDevice(SERVER, "at-secret-token", {
        deviceId: "dev-uuid-1",
        name: "Mac",
        platform: "macos",
        modeHint: "encrypted",
        connectorVersion: "3.0.0",
        e2ePublicKeyHint: "pub",
      }),
    (err: unknown) => isDeviceIdConflict(err) && (err as CloudHttpError).status === 409,
  );
  assert.deepEqual(requests[0]!.body, {
    device_id: "dev-uuid-1",
    name: "Mac",
    platform: "macos",
    mode_hint: "encrypted",
    connector_version: "3.0.0",
    e2e_public_key_hint: "pub",
  });
  assert.equal(requests[0]!.headers.authorization, "Bearer at-secret-token");

  const registered = await client.registerDevice(SERVER, "at-secret-token", {
    deviceId: "dev-uuid-2",
    name: "Mac",
    platform: "macos",
    modeHint: "normal",
    connectorVersion: "3.0.0",
  });
  assert.equal(registered.device.id, "dev-uuid-2");
  assert.equal(registered.device_secret, "ds-secret-0123456789");
  assert.ok(!("e2e_public_key_hint" in (requests[1]!.body as object)));

  await assert.rejects(
    () =>
      client.registerDevice(SERVER, "at-secret-token", {
        deviceId: "dev-uuid-3",
        name: "Mac",
        platform: "macos",
        modeHint: "normal",
        connectorVersion: "3.0.0",
      }),
    (err: unknown) => {
      assert.ok(err instanceof CloudHttpError);
      assert.equal(err.isUnauthorized, true);
      assert.ok(!err.message.includes("at-secret-token"));
      assert.equal(isDeviceIdConflict(err), false);
      return true;
    },
  );

  const updated = await client.updateDevice(SERVER, "at", "dev-uuid-2", { name: "Renamed", modeHint: "normal" });
  assert.equal(updated?.name, "Renamed");
  assert.deepEqual(requests.at(-1)!.body, { name: "Renamed", mode_hint: "normal" });
  assert.equal(requests.at(-1)!.method, "PATCH");

  await client.deleteDevice(SERVER, "at", "dev-uuid-2");
  await client.deleteDevice(SERVER, "at", "gone"); // 404 tolerated
  assert.equal(requests.at(-2)!.method, "DELETE");

  const tokens = await client.fetchRouterTokens(SERVER, "dev-uuid-2", "ds-secret-0123456789");
  assert.equal(tokens.tokens[0]!.router_url, "wss://r1.example.com");
  assert.deepEqual(requests.at(-1)!.body, { device_id: "dev-uuid-2", device_secret: "ds-secret-0123456789" });
  assert.equal(requests.at(-1)!.headers.authorization, undefined);

  const drive = await client.fetchDriveDownloadUrl(SERVER, {
    deviceId: "dev-uuid-2",
    deviceSecret: "ds-secret-0123456789",
    fileId: "f/1",
  });
  assert.equal(drive.download.url, "https://s3.example.com/a.bin?sig=1");
  assert.equal(requests.at(-1)!.headers["x-aa-device-id"], "dev-uuid-2");
  assert.equal(requests.at(-1)!.headers["x-aa-device-secret"], "ds-secret-0123456789");
});

test("createPreviewControlApi maps createSlot / updateSlot / closeSlot and reports unavailable when offline", async () => {
  let creds: { serverUrl: string; accessToken: string; deviceId?: string } | null = {
    serverUrl: SERVER,
    accessToken: "at-1",
    deviceId: "dev-1",
  };
  const { fetchImpl, requests } = mockFetch((req) => {
    const route = `${req.method} ${new URL(req.url).pathname}`;
    if (route === "POST /previews") {
      return {
        status: 201,
        body: {
          preview_id: "p1",
          url: "https://p1.preview.example.com",
          subdomain: "p1",
          frp_server_addr: "frp.example.com:7000",
          preview_ticket: "ticket-1",
          visibility: "private",
          expires_at: "2026-12-01T01:00:00Z",
        },
      };
    }
    if (route === "PATCH /previews/p1") return { body: { visibility: "public", title: "T" } };
    if (route === "DELETE /previews/p1") return { status: 204 };
    if (route === "DELETE /previews/p2") return { status: 404, body: { detail: "gone" } };
    return undefined;
  });
  const api = createPreviewControlApi(() => creds, { fetchImpl });

  const grant = await api.createSlot({ local_port: 3000, local_host: "127.0.0.1", visibility: "private", ttl_minutes: 30 });
  assert.equal(grant.preview_id, "p1");
  assert.equal(grant.preview_ticket, "ticket-1");
  assert.deepEqual(requests[0]!.body, { local_port: 3000, local_host: "127.0.0.1", visibility: "private", ttl_minutes: 30 });
  assert.equal(requests[0]!.headers.authorization, "Bearer at-1");
  assert.equal(requests[0]!.headers["x-aa-device-id"], "dev-1");

  const updated = await api.updateSlot({ preview_id: "p1", visibility: "public", title: "T" });
  assert.equal(updated.preview_id, "p1");
  assert.equal(updated.visibility, "public");
  assert.deepEqual(requests[1]!.body, { visibility: "public", title: "T" });

  await api.closeSlot("p1");
  await api.closeSlot("p2"); // 404 tolerated
  assert.equal(requests.at(-1)!.method, "DELETE");

  creds = null;
  await assert.rejects(() => api.createSlot({ local_port: 1, local_host: "127.0.0.1", visibility: "private" }), /previews_unavailable/);
  assert.equal(requests.length, 4, "no request while offline");
});

test("backoffDelay is capped and jittered", () => {
  assert.equal(backoffDelay(1, 1000, 30_000, () => 1), 1000);
  assert.equal(backoffDelay(1, 1000, 30_000, () => 0), 500);
  assert.equal(backoffDelay(10, 1000, 30_000, () => 1), 30_000);
});

// ---------------------------------------------------------------------------
// PresenceLoop against a real LocalRouter (anonymous, port 0) with a mock aa.v3.Control
// ---------------------------------------------------------------------------

const PresenceItemSchema = z.record(z.string(), z.unknown()).meta({ id: "S3bPresenceItem" });

@service("aa.v3.Control", {
  targeted: false,
  description: "Test stand-in for the control plane presence stream.",
})
class FakeControl {
  readonly reports: PresenceReport[] = [];
  streams = 0;

  @method.clientStream({
    description: "Collect presence reports.",
    request: z.object({}),
    inputItem: PresenceItemSchema,
    response: z.object({ ok: z.boolean() }).meta({ id: "S3bPresenceAck" }),
  })
  async presence(_request: unknown, items: AsyncIterable<unknown>) {
    this.streams++;
    for await (const item of items) this.reports.push(item as PresenceReport);
    return { ok: true };
  }
}

@service("aa.v3.Control", {
  targeted: false,
  description: "Test stand-in for an older control plane that has no presence stream.",
})
class OldControl {
  @query({
    description: "Placeholder method.",
    output: z.object({ queued: z.number() }).meta({ id: "S3bOldPushAck" }),
  })
  async notify_push() {
    return { queued: 0 };
  }
}

const TOKEN_ENTRY = (router_url: string): RouterTokenEntry => ({
  router_id: "r1",
  router_url,
  token: "",
  token_id: "t1",
  expires_at: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
});

test("PresenceLoop omits unknown CLI availability and preserves the last confirmed value on timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const options = {
    deviceId: "dev-1", platform: "macos" as const, connectorVersion: "test",
    getMode: () => "normal" as const, tokens: [],
  };
  assert.equal("orches_cli_installed" in new PresenceLoop(options).buildReport(), false);
  let result: boolean | undefined;
  const loop = new PresenceLoop({
    ...options,
    probeOrchesCli: () => result === undefined ? new Promise<boolean>(() => {}) : Promise.resolve(result),
  });
  const notify = t.mock.method(loop, "reportNow");
  for (const expected of [undefined, true, false]) {
    if (expected !== undefined) {
      result = expected;
      await loop.refreshOrchesCli();
      assert.equal(loop.buildReport().orches_cli_installed, expected);
    }
    result = undefined;
    const check = loop.refreshOrchesCli();
    t.mock.timers.tick(500);
    await check;
    assert.equal(loop.buildReport().orches_cli_installed, expected);
  }
  assert.equal(notify.mock.callCount(), 2);
});

test("PresenceLoop streams reports, strips content in encrypted mode and reports now on demand", { timeout: 30_000 }, async (t) => {
  await using router = await LocalRouter.start({ port: 0 });
  const control = new FakeControl();
  const serverMesh = new Mesh(router).mount(control, { accessLog: false });
  await using _serving = await serverMesh.startServing({ accessLog: false });

  let mode: "normal" | "encrypted" = "normal";
  let installed = false;
  const loop = new PresenceLoop({
    deviceId: "dev-1",
    platform: "macos",
    connectorVersion: "3.0.0-test",
    getMode: () => mode,
    probeOrchesCli: async () => installed,
    getSnapshot: () => ({
      summary: { runtimes: ["codex"], active_sessions: 2, pending_approvals: 1 },
      projects: [{ id: "p1", cwd: "/work/a", name: "a" }],
      sessions: [{ id: "codex:s1", agent_id: "codex", cwd: "/work/a", title: "Fix bug" }],
    }),
    e2ePublicKey: "E2E_PUB_KEY",
    tokens: [TOKEN_ENTRY(router.url)],
    meshFactory: () => new Mesh(router),
    intervalMs: 60_000,
    initialBackoffMs: 20,
    maxBackoffMs: 100,
  });
  t.after(() => loop.stop());
  loop.start();
  assert.ok(loop.running);

  await waitFor(() => control.reports.length >= 1, 5000, "first normal report");
  const first = control.reports[0]!;
  assert.equal(first.device_id, "dev-1");
  assert.equal(first.mode_hint, "normal");
  assert.equal(first.orches_cli_installed, false);
  assert.equal(first.connector_version, "3.0.0-test");
  assert.deepEqual(first.summary, { runtimes: ["codex"], active_sessions: 2, pending_approvals: 1 });
  assert.equal(first.projects?.[0]?.cwd, "/work/a");
  assert.equal(first.sessions?.[0]?.title, "Fix bug");
  assert.equal(first.e2e_public_key_hint, undefined);

  mode = "encrypted";
  installed = true;
  await loop.refreshOrchesCli();
  await waitFor(() => control.reports.length >= 2, 5000, "encrypted report after reportNow");
  const second = control.reports[1]!;
  assert.equal(second.mode_hint, "encrypted");
  assert.equal(second.orches_cli_installed, true);
  assert.equal(second.e2e_public_key_hint, "E2E_PUB_KEY");
  for (const forbidden of ["summary", "projects", "sessions"]) {
    assert.equal(forbidden in second, false, `${forbidden} must be stripped in encrypted mode`);
  }
  assert.ok(!JSON.stringify(loop.buildReport()).includes("Fix bug"));
  await loop.refreshOrchesCli(); // unchanged status must not send another frame
  mode = "normal";
  installed = false;
  await loop.refreshOrchesCli();
  await waitFor(() => control.reports.length >= 3, 5000, "uninstall refresh");
  assert.equal(control.reports[2]?.orches_cli_installed, false);
  assert.equal(control.reports[2]?.mode_hint, "normal");

  await loop.stop();
  assert.equal(loop.running, false);
  assert.equal(control.streams, 1);
});

test("PresenceLoop tolerates a control plane without presence, then reconnects and refreshes tokens on 401", { timeout: 30_000 }, async (t) => {
  // 1) aa.v3.Control mounted without `presence`: method_not_found must not crash the loop and is logged once.
  await using router = await LocalRouter.start({ port: 0 });
  const oldControl = new Mesh(router).mount(new OldControl(), { accessLog: false });
  const oldServing = await oldControl.startServing({ accessLog: false });
  const logs: string[] = [];
  const missing = new PresenceLoop({
    deviceId: "dev-1",
    platform: "linux",
    connectorVersion: "3.0.0",
    getMode: () => "normal",
    tokens: [TOKEN_ENTRY(router.url)],
    meshFactory: () => new Mesh(router),
    methodMissingBackoffMs: 30,
    initialBackoffMs: 10,
    log: (_level, message) => logs.push(message),
  });
  missing.start();
  await waitFor(() => missing.lastError !== undefined, 5000, "method_not_found error");
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(missing.running);
  assert.equal(logs.filter((m) => m.includes("does not implement")).length, 1);
  await missing.stop();
  await oldServing.close();

  // 2) Unauthenticated first, refreshTokens() supplies working tokens, loop reconnects and reports.
  const control = new FakeControl();
  const serverMesh = new Mesh(router).mount(control, { accessLog: false });
  await using _serving = await serverMesh.startServing({ accessLog: false });

  let created = 0;
  let refreshed = 0;
  const seenTokens: string[] = [];
  const loop = new PresenceLoop({
    deviceId: "dev-2",
    platform: "windows",
    connectorVersion: "3.0.0",
    getMode: () => "normal",
    tokens: [{ ...TOKEN_ENTRY(router.url), token: "stale" }],
    refreshTokens: async () => {
      refreshed++;
      return [{ ...TOKEN_ENTRY(router.url), token: "fresh" }];
    },
    meshFactory: (entry) => {
      seenTokens.push(entry.token);
      if (created++ === 0) {
        return {
          clientStream: async () => {
            throw new UnauthenticatedError("token expired");
          },
          close: async () => undefined,
        } as unknown as Mesh;
      }
      return new Mesh(router);
    },
    intervalMs: 60_000,
    initialBackoffMs: 10,
    maxBackoffMs: 50,
  });
  t.after(() => loop.stop());
  loop.start();
  await waitFor(() => control.reports.length >= 1, 5000, "report after reconnect");
  assert.equal(refreshed, 1);
  assert.deepEqual(seenTokens.slice(0, 2), ["stale", "fresh"]);
  assert.equal(control.reports[0]!.device_id, "dev-2");
  await loop.stop();
});
