import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh, MeshCallError, Router, UnavailableError } from "meshcall";

import {
  CloudClient,
  CloudHttpError,
  PresenceLoop,
  isRouterTokenExpiringSoon,
  type DeviceRouterTokens,
  type RouterTokenEntry,
} from "../src/host/cloud-client.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import { computeProfileId } from "../src/common/paths.js";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function makeEntry(routerUrl: string, token: string, expiresAtMs: number): RouterTokenEntry {
  return {
    router_id: "r1",
    router_url: routerUrl,
    token,
    token_id: `tok_${token}`,
    expires_at: new Date(expiresAtMs).toISOString(),
  };
}

test("ConnectorHost credentials.token consumes prefetched token once, always fetches fresh token on reconnect, and tracks real link drops", { timeout: 30_000 }, async (t) => {
  const dir = tmpDir("aa-v3-reconnect-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cloudRouter = await LocalRouter.start({ port: 0 });
  t.after(() => cloudRouter.stop().catch(() => undefined));

  let fetchCount = 0;
  let capturedTokenSource: (() => Promise<string>) | undefined;

  class StubCloudClient extends CloudClient {
    override async fetchRouterTokens(): Promise<DeviceRouterTokens> {
      fetchCount += 1;
      // 7-day expiry: previously caused stale cached token to be replayed forever on reconnect!
      const sevenDaysMs = Date.now() + 7 * 24 * 3600_000;
      return {
        device_id: "dev_reconnect_1",
        principal: "device:dev_reconnect_1",
        tokens: [makeEntry(cloudRouter.url, `mt_tok_${fetchCount}`, sevenDaysMs)],
      };
    }
  }

  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    enablePresence: false,
    remoteLinkMonitorIntervalMs: 30,
    cloudClient: new StubCloudClient(),
    buildRemoteMesh: (_entry, credentials) => {
      capturedTokenSource = credentials.token;
      return new Mesh(cloudRouter);
    },
  });

  // Pre-seed a logged-in enrolled profile so start() auto-connects to remote mesh.
  const serverUrl = "https://control.example.test";
  const userId = "usr_1";
  const profileId = computeProfileId(serverUrl, userId);

  await host.start();
  t.after(() => host.stop());

  host.stateDb.upsertProfileAuth(profileId, serverUrl, userId, {
    accessToken: "at_1",
    refreshToken: "rt_1",
    accessLevel: "full",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    user: { id: userId, email: "u@example.test" },
  });
  host.stateDb.upsertProfileBinding(profileId, serverUrl, userId, {
    deviceId: "dev_reconnect_1",
    deviceName: "Mac-Test",
    deviceSecret: "sec_1",
    mode: "normal",
    enrollOnline: true,
    allowMcp: false,
    e2ePrivateKey: "priv",
    e2ePublicKey: "pub",
  });
  host.stateDb.setActiveProfileId(profileId);

  await host.goOnline({});
  assert.equal(host.remoteConnected, true);
  assert.equal(host.getStatus().connection, "online");
  assert.equal(fetchCount, 1);
  assert.ok(capturedTokenSource, "buildRemoteMesh should receive credentials.token");
  const getToken = capturedTokenSource as () => Promise<string>;

  // 1st call consumes the prefetched 7-day token without double-fetching.
  const tok1 = await getToken();
  assert.equal(tok1, "mt_tok_1");
  assert.equal(fetchCount, 1);

  // 2nd call simulates MeshCall reconnecting after a cloud Router restart: MUST fetch a brand-new token!
  const tok2 = await getToken();
  assert.equal(tok2, "mt_tok_2");
  assert.equal(fetchCount, 2);

  // Stopping the cloud Router drops the live registration socket -> host must report offline/connecting, not phantom online!
  await cloudRouter.stop();
  await waitFor(
    () => host.remoteConnected === false && host.getStatus().connection === "connecting",
    5_000,
    "remote link monitor detects dropped router connection",
  );
  assert.equal(host.getStatus().online, false);
});

test("ConnectorHost destroys local credentials, goes offline, and bumps remote_logout_seq when reconnect token refresh gets 401 revoked", { timeout: 30_000 }, async (t) => {
  const dir = tmpDir("aa-v3-revoked-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cloudRouter = await LocalRouter.start({ port: 0 });
  t.after(() => cloudRouter.stop().catch(() => undefined));

  let revoked = false;
  let capturedTokenSource: (() => Promise<string>) | undefined;

  class RevokableCloudClient extends CloudClient {
    override async fetchRouterTokens(): Promise<DeviceRouterTokens> {
      if (revoked) {
        throw new CloudHttpError(401, "Device credentials revoked", undefined, "device_revoked");
      }
      return {
        device_id: "dev_revoke_1",
        principal: "device:dev_revoke_1",
        tokens: [makeEntry(cloudRouter.url, "mt_initial", Date.now() + 7 * 24 * 3600_000)],
      };
    }
  }

  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    enablePresence: false,
    remoteLinkMonitorIntervalMs: 30,
    cloudClient: new RevokableCloudClient(),
    buildRemoteMesh: (_entry, credentials) => {
      capturedTokenSource = credentials.token;
      return new Mesh(cloudRouter);
    },
  });

  await host.start();
  t.after(() => host.stop());

  const serverUrl = "https://control.example.test";
  const userId = "usr_revoke";
  const profileId = computeProfileId(serverUrl, userId);
  host.stateDb.upsertProfileAuth(profileId, serverUrl, userId, {
    accessToken: "at_1",
    refreshToken: "rt_1",
    accessLevel: "full",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    user: { id: userId },
  });
  host.stateDb.upsertProfileBinding(profileId, serverUrl, userId, {
    deviceId: "dev_revoke_1",
    deviceName: "Mac-Revoke",
    deviceSecret: "sec_1",
    mode: "normal",
    enrollOnline: true,
    allowMcp: false,
    e2ePrivateKey: "priv",
    e2ePublicKey: "pub",
  });
  host.stateDb.setActiveProfileId(profileId);

  await host.goOnline({});
  assert.equal(host.getStatus().connection, "online");
  assert.ok(capturedTokenSource);
  const getRevokableToken = capturedTokenSource as () => Promise<string>;
  // Consume initial token once.
  assert.equal(await getRevokableToken(), "mt_initial");

  // Server deletes/revokes the device; next reconnect token request receives 401.
  revoked = true;
  await assert.rejects(() => getRevokableToken(), CloudHttpError);

  await waitFor(
    () =>
      host.getStatus().connection === "offline" &&
      host.getStatus().logged_in === false &&
      host.getStatus().remote_logout_seq === 1,
    5_000,
    "revoked credentials destroyed and host offline",
  );
  assert.equal(host.remoteConnected, false);
  assert.equal(host.getStatus().device_id, null);
  assert.equal(host.getStatus().active_profile_id, null);
  assert.equal(host.stateDb.getProfile(profileId), null);
});

test("DeviceAdmin/force_logout returns ok, destroys local credentials, goes offline, and bumps remote_logout_seq", { timeout: 30_000 }, async (t) => {
  const dir = tmpDir("aa-v3-force-logout-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cloudRouter = await LocalRouter.start({ port: 0 });
  t.after(() => cloudRouter.stop().catch(() => undefined));

  let logoutTokenCalled = false;
  class ForceLogoutCloudClient extends CloudClient {
    override async fetchRouterTokens(): Promise<DeviceRouterTokens> {
      return {
        device_id: "dev_force_logout_1",
        principal: "device:dev_force_logout_1",
        tokens: [makeEntry(cloudRouter.url, "mt_force_1", Date.now() + 7 * 24 * 3600_000)],
      };
    }

    override async logoutToken(): Promise<void> {
      logoutTokenCalled = true;
    }
  }

  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    enablePresence: false,
    remoteLinkMonitorIntervalMs: 30,
    cloudClient: new ForceLogoutCloudClient(),
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });

  await host.start();
  t.after(() => host.stop());

  const serverUrl = "https://control.example.test";
  const userId = "usr_force_logout";
  const profileId = computeProfileId(serverUrl, userId);
  host.stateDb.upsertProfileAuth(profileId, serverUrl, userId, {
    accessToken: "at_fl",
    refreshToken: "rt_fl",
    accessLevel: "full",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    user: { id: userId },
  });
  host.stateDb.upsertProfileBinding(profileId, serverUrl, userId, {
    deviceId: "dev_force_logout_1",
    deviceName: "Mac-Force-Logout",
    deviceSecret: "sec_fl",
    mode: "normal",
    enrollOnline: true,
    allowMcp: false,
    e2ePrivateKey: "priv",
    e2ePublicKey: "pub",
  });
  host.stateDb.setActiveProfileId(profileId);

  await host.goOnline({});
  assert.equal(host.getStatus().connection, "online");
  assert.equal(host.getStatus().remote_logout_seq, 0);

  await using controlMesh = await Mesh.connect(new Router(cloudRouter.url), { retry: false });
  const res = await controlMesh.unary<{ reason: string }, { ok: boolean }>(
    "aa.v3.DeviceAdmin",
    "force_logout",
    { reason: "remote_logout" },
    { instance: "dev_force_logout_1" },
  );
  assert.deepEqual(res, { ok: true });

  await waitFor(
    () =>
      host.getStatus().connection === "offline" &&
      host.getStatus().logged_in === false &&
      host.getStatus().remote_logout_seq === 1,
    5_000,
    "force_logout destroys credentials and switches host offline",
  );
  assert.equal(host.remoteConnected, false);
  assert.equal(host.getStatus().device_id, null);
  assert.equal(host.getStatus().active_profile_id, null);
  assert.equal(host.stateDb.getProfile(profileId), null);
  assert.equal(logoutTokenCalled, true);
});

test("PresenceLoop proactively refreshes expiring tokens, refreshes after consecutive non-401 errors, and stops on 401 revocation", { timeout: 15_000 }, async (t) => {
  assert.equal(isRouterTokenExpiringSoon({ expires_at: new Date(Date.now() + 10_000).toISOString() }, Date.now(), 60_000), true);
  assert.equal(isRouterTokenExpiringSoon({ expires_at: new Date(Date.now() + 600_000).toISOString() }, Date.now(), 60_000), false);

  const dialedTokens: string[] = [];
  let refreshCalls = 0;
  let revokedCalled = false;

  const loop = new PresenceLoop({
    deviceId: "dev_pres_1",
    platform: "macos",
    connectorVersion: "3.0.0-test",
    getMode: () => "normal",
    // Initial token expires in 1 second (< 5 min proactive margin).
    tokens: [makeEntry("ws://127.0.0.1:1", "mt_expiring", Date.now() + 1_000)],
    proactiveRefreshMarginMs: 60_000,
    initialBackoffMs: 10,
    maxBackoffMs: 20,
    refreshTokens: async () => {
      refreshCalls += 1;
      if (refreshCalls === 1) {
        return [makeEntry("ws://127.0.0.1:1", "mt_fresh_1", Date.now() + 3600_000)];
      }
      if (refreshCalls === 2) {
        return [makeEntry("ws://127.0.0.1:1", "mt_fresh_2", Date.now() + 3600_000)];
      }
      throw new CloudHttpError(401, "device revoked");
    },
    onRevoked: () => {
      revokedCalled = true;
    },
    meshFactory: (entry) => {
      dialedTokens.push(entry.token);
      return {
        clientStream: async () => {
          // Simulate proxy turning 401 into non-401 WS 1006 UnavailableError.
          throw new UnavailableError("Connection was lost", { retryable: true });
        },
        close: async () => undefined,
      } as unknown as Mesh;
    },
  });
  t.after(() => loop.stop());

  loop.start();
  await waitFor(() => revokedCalled && !loop.running, 5_000, "presence loop stops on 401 revocation");

  // Proactive refresh happened BEFORE the very first dial, so `mt_expiring` was never dialed!
  assert.equal(dialedTokens[0], "mt_fresh_1");
  assert.ok(dialedTokens.includes("mt_fresh_2"), "repeated non-401 failures triggered token refresh");
  assert.equal(refreshCalls, 3);
});

test("PresenceLoop immediately refreshes tokens and calls onRevoked on first device-not-found error", { timeout: 15_000 }, async (t) => {
  let refreshCalls = 0;
  let revokedCalled = false;

  const loop = new PresenceLoop({
    deviceId: "dev_pres_not_found",
    platform: "macos",
    connectorVersion: "3.0.0-test",
    getMode: () => "normal",
    tokens: [makeEntry("ws://127.0.0.1:1", "mt_valid", Date.now() + 3600_000)],
    initialBackoffMs: 10,
    maxBackoffMs: 20,
    refreshTokens: async () => {
      refreshCalls += 1;
      throw new CloudHttpError(401, "device revoked");
    },
    onRevoked: () => {
      revokedCalled = true;
    },
    meshFactory: () =>
      ({
        clientStream: async () => {
          throw new MeshCallError("invalid_argument", "device dev_pres_not_found not found", { retryable: false });
        },
        close: async () => undefined,
      }) as unknown as Mesh,
  });
  t.after(() => loop.stop());

  loop.start();
  await waitFor(() => revokedCalled && !loop.running, 5_000, "presence loop stops immediately on device not found");
  assert.equal(refreshCalls, 1);
});
