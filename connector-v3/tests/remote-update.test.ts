import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Mesh, MeshCallError, Router, type RpcContext } from "meshcall";

import { ConnectorHost } from "../src/host/connector-host.js";
import { DeviceService } from "../src/services/device-service.js";
import { DeviceClient, LocalAdminClient } from "../generated/clients/index.js";
import { StateDb } from "../src/storage/state-db.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("ConnectorHost remote update bridge: standalone unsupported -> Desktop attach -> start/progress/cancel/ready/install -> detach reset", { timeout: 30_000 }, async () => {
  const dataDir = makeTempDir("aa-remote-update-");
  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    skipLock: true,
    enablePresence: false,
    mcpPort: 0,
  });

  const ready = await host.start();
  let adminMesh: Mesh | null = null;
  let clientMesh: Mesh | null = null;

  try {
    adminMesh = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
    const admin = new LocalAdminClient(adminMesh);

    const tun = await admin.open_local_tunnel(undefined, 300, "test-owner");
    clientMesh = await Mesh.connect(new Router(tun.router_url), { tunnel: tun.credential, retry: false });
    const device = new DeviceClient(clientMesh, tun.device_id);

    // 1. Standalone CLI Connector without Desktop host reports supported=false and refuses commands
    const initial = await device.get_update_state();
    assert.equal(initial.supported, false);
    assert.equal(initial.status, "unsupported");
    await assert.rejects(
      () => device.start_update(),
      (err: unknown) => err instanceof MeshCallError && err.code === "failed_precondition",
    );

    // 2. Simulate Desktop host subscribing to watch_host_update_commands and reporting idle state
    const hostAbort = new AbortController();
    const receivedCommands: Array<{ command_id: string; action: string }> = [];
    const baseState = {
      supported: true,
      can_auto_install: true,
      status: "idle" as const,
      current_version: "3.0.0-beta.5",
      latest_version: null as string | null,
      release_notes: null as string | null,
      release_date: null as string | null,
      progress_percent: null as number | null,
      downloaded_bytes: 0,
      total_bytes: null as number | null,
      bytes_per_second: null as number | null,
      last_checked_at: null as string | null,
      error: null as string | null,
      error_detail: null as string | null,
    };

    const hostLoop = (async () => {
      for await (const cmd of admin.watch_host_update_commands({ signal: hostAbort.signal })) {
        receivedCommands.push(cmd);
        if (cmd.action === "start") {
          await admin.report_host_update_state({
            ...baseState,
            status: "downloading",
            latest_version: "3.0.0-beta.6",
            progress_percent: 42,
            downloaded_bytes: 42_000_000,
            total_bytes: 100_000_000,
            bytes_per_second: 5_000_000,
          });
        } else if (cmd.action === "cancel") {
          await admin.report_host_update_state({
            ...baseState,
            status: "available",
            latest_version: "3.0.0-beta.6",
            progress_percent: null,
            downloaded_bytes: 0,
            total_bytes: null,
            bytes_per_second: null,
          });
        }
      }
    })().catch(() => undefined);

    // Give the watch stream a brief moment to register on LocalAdmin before reporting state
    await new Promise((r) => setTimeout(r, 80));
    await admin.report_host_update_state(baseState);

    const attached = await device.get_update_state();
    assert.equal(attached.supported, true);
    assert.equal(attached.status, "idle");

    // 3. Remote owner opens Device/watch and receives initial snapshot.update + live update_updated events
    const watchAbort = new AbortController();
    const watchEvents: Array<{ type: string; status?: string; pct?: number | null }> = [];
    const watchLoop = (async () => {
      for await (const ev of device.watch({ signal: watchAbort.signal })) {
        watchEvents.push({
          type: ev.type,
          status: ev.update?.status,
          pct: ev.update?.progress_percent,
        });
      }
    })().catch(() => undefined);

    // Wait for snapshot
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(watchEvents[0]?.type, "snapshot");
    assert.equal(watchEvents[0]?.status, "idle");

    // 4. Remote start_update -> host receives command and transitions to downloading (42%)
    const started = await device.start_update();
    assert.equal(started.status, "downloading");
    assert.equal(started.progress_percent, 42);
    assert.equal(started.latest_version, "3.0.0-beta.6");

    // 5. Remote cancel_update -> host cancels back to available
    const cancelled = await device.cancel_update();
    assert.equal(cancelled.status, "available");
    assert.equal(cancelled.progress_percent, null);

    // 6. Install refused before ready
    await assert.rejects(
      () => device.install_update(),
      (err: unknown) => err instanceof MeshCallError && err.code === "failed_precondition",
    );

    // 7. Host reports ready -> remote install_update returns accepted=true BEFORE install command fires
    await admin.report_host_update_state({
      ...baseState,
      status: "ready",
      latest_version: "3.0.0-beta.6",
      progress_percent: 100,
      downloaded_bytes: 100_000_000,
      total_bytes: 100_000_000,
    });

    const installRes = await device.install_update();
    assert.equal(installRes.accepted, true);
    assert.equal(installRes.state.status, "installing");
    assert.equal(receivedCommands.some((c) => c.action === "install"), false, "install command must flush after RPC response");

    await new Promise((r) => setTimeout(r, 250));
    assert.equal(receivedCommands.some((c) => c.action === "install"), true, "install command should be delivered after flush delay");

    // 8. Desktop disconnects watch_host_update_commands -> Connector reverts to unsupported
    hostAbort.abort();
    await hostLoop;
    await new Promise((r) => setTimeout(r, 100));
    const afterDetach = await device.get_update_state();
    assert.equal(afterDetach.supported, false);
    assert.equal(afterDetach.status, "unsupported");

    watchAbort.abort();
    await watchLoop;
    assert.ok(watchEvents.some((e) => e.type === "update_updated" && e.status === "downloading" && e.pct === 42));
    assert.ok(watchEvents.some((e) => e.type === "update_updated" && e.status === "unsupported"));
  } finally {
    await clientMesh?.close().catch(() => undefined);
    await adminMesh?.close().catch(() => undefined);
    await host.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("DeviceService strictly blocks collaborators from remote update RPCs and omits update from collaborator watch", async () => {
  const dir = makeTempDir("aa-remote-update-acl-");
  const stateDb = new StateDb(dir);
  const service = new DeviceService({
    stateDb,
    dataDir: dir,
    resolveCaller: () => ({
      surface: "remote",
      kind: "remote_plain_client",
      clientId: "share:collab-1",
      role: "collaborator",
    }),
    getRemoteUpdateState: () => ({
      supported: true,
      can_auto_install: true,
      status: "available",
      current_version: "3.0.0-beta.5",
      latest_version: "3.0.0-beta.6",
      release_notes: null,
      release_date: null,
      progress_percent: null,
      downloaded_bytes: 0,
      total_bytes: null,
      bytes_per_second: null,
      last_checked_at: null,
      error: null,
      error_detail: null,
    }),
    onRemoteUpdateCommand: () => {
      throw new Error("should never be invoked for collaborator");
    },
  });

  const ctx = { signal: new AbortController().signal, metadata: {} } as unknown as RpcContext;
  try {
    for (const call of [
      () => service.get_update_state(ctx),
      () => service.check_update(ctx),
      () => service.start_update(ctx),
      () => service.cancel_update(ctx),
      () => service.install_update(ctx),
    ]) {
      await assert.rejects(
        call,
        (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
      );
    }

    const ac = new AbortController();
    const watchCtx = { signal: ac.signal, metadata: {} } as unknown as RpcContext;
    const iter = service.watch(watchCtx);
    const first = await iter.next();
    assert.equal(first.done, false);
    assert.equal(first.value?.type, "snapshot");
    assert.equal(first.value?.update, undefined);
    ac.abort();
    await iter.return?.();
  } finally {
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
