import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh, query, service, z } from "meshcall";

import {
  ConnectorLock,
  ConnectorLockError,
  EXIT_ALREADY_RUNNING,
  EXIT_LOCK_UNRESPONSIVE,
  localAdminFilePath,
  lockFilePath,
  readLocalAdminDiscovery,
  readLockFile,
} from "../src/index.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-connector-v3-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ConnectorLock acquires exclusively, reports live conflict with exit code 4, and verifies instance_nonce on release", async (t) => {
  const dir = makeTempDir(t);
  const lock1 = await ConnectorLock.acquire({
    dataDir: dir,
    mode: "cli",
    connectorVersion: "3.0.0-alpha.1",
  });
  lock1.writeLocalAdminDiscovery({
    routerUrl: "ws://127.0.0.1:45678",
    adminToken: "mt_admin_test",
  });

  assert.equal(readLockFile(dir)?.instance_nonce, lock1.instanceNonce);
  assert.equal(readLocalAdminDiscovery(dir)?.instance_nonce, lock1.instanceNonce);

  await assert.rejects(
    () =>
      ConnectorLock.acquire({
        dataDir: dir,
        mode: "cli",
        connectorVersion: "3.0.0-alpha.1",
        probeLocalAdmin: async (disc) => ({
          pid: disc.pid,
          mode: disc.mode,
          router_url: disc.router_url,
          connector_version: disc.connector_version,
        }),
      }),
    (err: unknown) =>
      err instanceof ConnectorLockError &&
      err.code === "already_running" &&
      err.exitCode === EXIT_ALREADY_RUNNING &&
      err.routerUrl === "ws://127.0.0.1:45678",
  );

  lock1.release();
  assert.equal(existsSync(lockFilePath(dir)), false);
  assert.equal(existsSync(localAdminFilePath(dir)), false);
});

test("ConnectorLock reclaims dead-PID and PID-reused stale locks, but refuses wedged Connector with exit code 5", async (t) => {
  const dir = makeTempDir(t);
  const oldTime = new Date(Date.now() - 60_000).toISOString();

  // Case 1: Dead PID -> atomic rename reclaim succeeds.
  writeFileSync(
    lockFilePath(dir),
    JSON.stringify({
      v: 1,
      pid: 999_999,
      started_at: oldTime,
      instance_nonce: "dead-nonce",
      mode: "cli",
      connector_version: "3.0.0-alpha.1",
    }),
  );
  const reclaimed1 = await ConnectorLock.acquire({
    dataDir: dir,
    mode: "rpc",
    connectorVersion: "3.0.0-alpha.1",
    isPidAlive: () => false,
  });
  assert.equal(readLockFile(dir)?.instance_nonce, reclaimed1.instanceNonce);

  // Overwrite lock with a different nonce to ensure release() does NOT delete someone else's lock.
  writeFileSync(
    lockFilePath(dir),
    JSON.stringify({
      v: 1,
      pid: process.pid,
      started_at: oldTime,
      instance_nonce: "other-holder-nonce",
      mode: "cli",
      connector_version: "3.0.0-alpha.1",
    }),
  );
  reclaimed1.release();
  assert.equal(readLockFile(dir)?.instance_nonce, "other-holder-nonce");

  // Case 2: Alive PID past grace window + still a Connector -> exit code 5 (lock_held_unresponsive).
  await assert.rejects(
    () =>
      ConnectorLock.acquire({
        dataDir: dir,
        mode: "cli",
        connectorVersion: "3.0.0-alpha.1",
        isPidAlive: () => true,
        isConnectorProcess: async () => true,
        startupGraceMs: 50,
      }),
    (err: unknown) =>
      err instanceof ConnectorLockError &&
      err.code === "lock_held_unresponsive" &&
      err.exitCode === EXIT_LOCK_UNRESPONSIVE,
  );

  // Case 3: Alive PID past grace window + unrelated OS PID reuse -> reclaimed safely.
  const reclaimed2 = await ConnectorLock.acquire({
    dataDir: dir,
    mode: "cli",
    connectorVersion: "3.0.0-alpha.1",
    isPidAlive: () => true,
    isConnectorProcess: async () => false,
    startupGraceMs: 50,
  });
  assert.equal(readLockFile(dir)?.instance_nonce, reclaimed2.instanceNonce);
  reclaimed2.release();
});

@service("aa.v3.Stage1Probe", {
  description: "Stage 1 smoke test verifying meshcall@0.5.0 strict contract and LocalRouter",
})
class Stage1ProbeService {
  @query({
    description: "Echo a string to verify MeshCall v0.5.0 local router round-trip.",
    input: { text: z.string() },
    output: z.object({ echoed: z.string() }).meta({ id: "Stage1Echo" }),
  })
  async echo(text: string) {
    return { echoed: `ok:${text}` };
  }
}

test("meshcall@0.5.0 LocalRouter + strict @service smoke test", { timeout: 15_000 }, async (t) => {
  const prevStrict = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prevStrict === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prevStrict;
  });

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(new Stage1ProbeService(), { accessLog: false });
  await using _serving = await serverMesh.startServing();

  await using clientMesh = await Mesh.connect(router);
  const res = await clientMesh.unary<{ text: string }, { echoed: string }>(
    "aa.v3.Stage1Probe",
    "echo",
    { text: "stage1" },
  );
  assert.deepEqual(res, { echoed: "ok:stage1" });
});
