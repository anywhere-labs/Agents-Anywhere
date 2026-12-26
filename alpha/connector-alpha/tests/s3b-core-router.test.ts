import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Mesh, PermissionDeniedError, query, Router, RouterCredentials, service, z } from "meshcall";

import { LocalRouterHost, hashRouterPassword } from "../src/host/local-router-host.js";
import { LogsService } from "../src/services/logs-service.js";
import { LogStore } from "../src/storage/log-store.js";

const INSTANCE_ID = "dev-s3b-router";

function makeTempDir(t: test.TestContext, prefix = "aa-s3b-router-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

@service("aa.v3.LocalAdmin", {
  targeted: false,
  description: "Test stand-in for the LocalAdmin service used to exercise router scopes.",
})
class FakeLocalAdmin {
  @query({
    description: "Return a constant marker.",
    output: z.object({ ok: z.boolean() }).meta({ id: "S3bRouterFakeStatus" }),
  })
  async status() {
    return { ok: true };
  }
}

function isPermissionish(err: unknown): boolean {
  return err instanceof PermissionDeniedError || (err as { code?: string })?.code === "permission_denied";
}

test("LocalRouterHost: 0600 auth file, no anonymous user, admin / client tokens and tunnels", { timeout: 40_000 }, async (t) => {
  const dataDir = makeTempDir(t);
  const host = new LocalRouterHost({ dataDir });
  const descriptor = await host.start();
  t.after(() => host.stop());

  assert.ok(host.isRunning);
  assert.match(descriptor.url, /^ws:\/\/127\.0\.0\.1:\d+/);
  assert.ok(descriptor.pid !== null && descriptor.pid > 0);
  assert.equal(host.pid, descriptor.pid);
  // second start is a no-op returning the same endpoint
  assert.equal((await host.start()).url, descriptor.url);

  // Auth file: 0600, pbkdf2 hashes, exactly two users ("local" + least-privilege "plugin_host"), no anonymous user.
  const authPath = path.join(dataDir, "local-router-auth.json");
  assert.equal(statSync(authPath).mode & 0o777, 0o600);
  const auth = JSON.parse(readFileSync(authPath, "utf8")) as {
    users: Array<{ username: string; password_hash: string; roles: string[]; register: string[]; call: string[] }>;
  };
  assert.equal(auth.users.length, 2);
  const user = auth.users.find((u) => u.username === "local")!;
  const pluginUser = auth.users.find((u) => u.username === "plugin_host")!;
  assert.ok(user && pluginUser, "expected local and plugin_host users");
  assert.ok(!auth.users.some((u) => u.username === "anonymous"));
  assert.match(user.password_hash, /^pbkdf2-sha256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.match(pluginUser.password_hash, /^pbkdf2-sha256\$600000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.deepEqual([...user.roles].sort(), ["client", "server"]);
  assert.ok(user.register.includes("aa.v3.LocalAdmin"));
  assert.ok(user.register.includes("aap.v1.Sessions"));
  assert.ok(user.register.includes("aa.plugin.v1.Host"));
  assert.ok(!user.register.includes("aa.v3.DeviceAdmin"));
  assert.ok(user.call.includes("aa.plugin.v1.Runtime/*"));
  assert.ok(user.call.includes("meshcall.router.v1.TunnelService/*"));
  assert.ok(!user.call.includes("aa.v3.DeviceAdmin/*"));
  assert.deepEqual([...pluginUser.register], ["aa.plugin.v1.Runtime"]);
  assert.deepEqual([...pluginUser.call], ["aa.plugin.v1.Host/*"]);
  // Neither plaintext password is ever persisted.
  const rawAuth = readFileSync(authPath, "utf8");
  const creds = host.localServerCredentials();
  const pluginAuth = host.pluginHostBootstrapAuth();
  assert.ok(!rawAuth.includes(creds.password ?? "<none>"));
  assert.ok(!rawAuth.includes(pluginAuth.password));
  assert.notEqual(creds.password, pluginAuth.password);
  assert.notEqual(hashRouterPassword("x"), hashRouterPassword("x"), "salted");

  // No usable anonymous access: the Router still reports a built-in "anonymous" identity,
  // but it holds no register/call rights at all (observed meshcall@0.5.0 behavior).
  {
    await using anon = await Mesh.connect(new Router(host.url));
    const anonymous = await anon.auth.whoami();
    assert.deepEqual([...anonymous.register], []);
    assert.deepEqual([...anonymous.call], []);
    await assert.rejects(() => anon.unary("aa.v3.LocalAdmin", "status", {}), isPermissionish);
    await assert.rejects(
      () => anon.unary("aa.v3.Logs", "list", {}, { instance: INSTANCE_ID }),
      isPermissionish,
    );
    await assert.rejects(
      () => anon.auth.issueToken([{ service: "aa.v3.Logs", methods: ["*"] }], 60),
      isPermissionish,
    );
  }
  // Wrong password is refused too.
  await assert.rejects(async () => {
    await using bad = await Mesh.connect(new Router(host.url), {
      credentials: RouterCredentials.basic("local", "wrong-password"),
    });
    await bad.auth.whoami();
  });

  // Mount LocalAdmin + a business service as the "local" router user.
  const logStore = new LogStore(dataDir);
  const serverMesh = new Mesh(new Router(host.url), { credentials: host.localServerCredentials() });
  serverMesh.mount(new FakeLocalAdmin(), { accessLog: false });
  serverMesh.mount(new LogsService({ logStore }), {
    instanceId: INSTANCE_ID,
    accessLog: false,
    acceptTunnels: true,
  });
  await using _serving = await serverMesh.startServing({ instanceId: INSTANCE_ID, accessLog: false });

  // Admin token: principal local_admin, may call LocalAdmin and business services.
  const adminToken = await host.issueAdminToken(600);
  assert.ok(adminToken.token.startsWith("mt_"));
  assert.equal(adminToken.principal, "local_admin");
  assert.ok(adminToken.scopes.some((s) => s.service.startsWith("aa.v3.LocalAdmin")));
  await using adminMesh = await Mesh.connect(new Router(host.url), { token: adminToken.token });
  const who = await adminMesh.auth.whoami();
  assert.equal(who.principal, "local_admin");
  assert.deepEqual(await adminMesh.unary("aa.v3.LocalAdmin", "status", {}), { ok: true });
  const adminLogs = await adminMesh.unary<Record<string, never>, { entries: unknown[] }>(
    "aa.v3.Logs",
    "list",
    {},
    { instance: INSTANCE_ID },
  );
  assert.ok(Array.isArray(adminLogs.entries));

  // Client token: principal local_client[:x]; business only, never LocalAdmin.
  const clientToken = await host.issueLocalClientToken({ principal: "desktop", ttlSeconds: 600 });
  assert.equal(clientToken.principal, "local_client:desktop");
  assert.ok(!clientToken.scopes.some((s) => s.service.includes("LocalAdmin") || s.service.includes("DeviceAdmin")));
  await using clientMesh = await Mesh.connect(new Router(host.url), { token: clientToken.token });
  await assert.rejects(() => clientMesh.unary("aa.v3.LocalAdmin", "status", {}), isPermissionish);
  const clientLogs = await clientMesh.unary<Record<string, never>, { entries: unknown[] }>(
    "aa.v3.Logs",
    "list",
    {},
    { instance: INSTANCE_ID },
  );
  assert.ok(Array.isArray(clientLogs.entries));
  assert.equal((await host.issueLocalClientToken()).principal, "local_client");

  // Scope restrictions are validated before reaching the Router.
  await assert.rejects(
    () => host.issueLocalClientToken({ scopes: ["aa.v3.LocalAdmin"] }),
    (err: unknown) => (err as { details?: { reason?: string } }).details?.reason === "scope_not_allowed",
  );
  await assert.rejects(
    () => host.issueLocalClientToken({ scopes: ["aa.v3.DeviceAdmin"] }),
    (err: unknown) => (err as { details?: { reason?: string } }).details?.reason === "scope_not_allowed",
  );
  await assert.rejects(() => host.issueLocalClientToken({ scopes: [] }));
  await assert.rejects(() => host.issueLocalClientToken({ principal: "bad principal!" }));
  await assert.rejects(
    () => host.openLocalTunnel({ instanceId: INSTANCE_ID, scopes: ["aa.v3.LocalAdmin"] }),
    (err: unknown) => (err as { details?: { reason?: string } }).details?.reason === "scope_not_allowed",
  );

  // Local tunnel: reaches the business instance without `instance`, never LocalAdmin.
  const tunnel = await host.openLocalTunnel({
    instanceId: INSTANCE_ID,
    scopes: ["aa.v3.Logs"],
    principal: "web",
    ttlSeconds: 600,
  });
  assert.ok(tunnel.credential.startsWith("mtun_"));
  assert.equal(tunnel.instance_id, INSTANCE_ID);
  assert.equal(tunnel.principal, "local_client:web");
  await using tunnelMesh = await Mesh.connect(new Router(host.url), { tunnel: tunnel.credential });
  const viaTunnel = await tunnelMesh.unary<Record<string, never>, { entries: unknown[] }>(
    "aa.v3.Logs",
    "list",
    {},
  );
  assert.ok(Array.isArray(viaTunnel.entries));
  await assert.rejects(() => tunnelMesh.unary("aa.v3.LocalAdmin", "status", {}));
});

test("LocalRouterHost.stop() unlinks the auth file, ends the router process and is idempotent", { timeout: 20_000 }, async (t) => {
  const dataDir = makeTempDir(t);
  const host = new LocalRouterHost({ dataDir });
  await host.start();
  const authPath = path.join(dataDir, "local-router-auth.json");
  assert.equal(existsSync(authPath), true);
  const pid = host.pid!;
  await host.stop();
  assert.equal(host.isRunning, false);
  assert.equal(existsSync(authPath), false);
  assert.throws(() => host.url, /not started/);
  assert.throws(() => host.localServerCredentials(), /not started/);
  await assert.rejects(() => host.issueAdminToken(), /not started/);
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
  await host.stop();
  // restart works and rotates the password
  await host.start();
  assert.equal(existsSync(authPath), true);
  await host.stop();
});
