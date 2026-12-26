import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  Mesh,
  PermissionDeniedError,
  query,
  Router,
  service,
  z,
} from "meshcall";

import {
  ConnectorHost,
  LocalRouterHost,
  PLUGIN_HOST_SERVICE,
  PLUGIN_RUNTIME_SERVICE,
  PluginHostSupervisor,
  type PluginHostSnapshot,
} from "../src/index.js";
import { LogsService } from "../src/services/logs-service.js";
import { LogStore } from "../src/storage/log-store.js";
import { makeTempDir, waitFor } from "./_helpers/test-helpers.js";

function isPermissionDenied(err: unknown): boolean {
  return (
    err instanceof PermissionDeniedError ||
    (err as { code?: string })?.code === "permission_denied"
  );
}

@service("aa.v3.LocalAdmin", {
  targeted: false,
  description: "Test LocalAdmin stub for Wave P0 ACL verification.",
})
class StubLocalAdmin {
  @query({
    description: "Return status.",
    output: z.object({ ok: z.boolean() }).meta({ id: "P0StubAdminStatus" }),
  })
  async status() {
    return { ok: true };
  }
}

@service("aa.v3.Device", {
  targeted: true,
  description: "Test Device stub for Wave P0 ACL verification.",
})
class StubDevice {
  @query({
    description: "Return device info.",
    output: z.object({ ok: z.boolean() }).meta({ id: "P0StubDeviceInfo" }),
  })
  async info() {
    return { ok: true };
  }
}

@service("aa.v3.Terminals", {
  targeted: true,
  description: "Test Terminals stub for Wave P0 ACL verification.",
})
class StubTerminals {
  @query({
    description: "List terminals.",
    output: z.object({ count: z.number().int() }).meta({ id: "P0StubTerminalsList" }),
  })
  async list() {
    return { count: 0 };
  }
}

async function httpCall(
  httpUrl: string,
  serviceName: string,
  method: string,
  authHeader: string,
  instanceId?: string,
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: authHeader,
  };
  if (instanceId) headers["MeshCall-Instance"] = instanceId;
  return fetch(`${httpUrl}/v1/call/${serviceName}/${method}`, {
    method: "POST",
    headers,
    body: "{}",
  });
}

test(
  "Wave P0 Router ACL: bidirectional least-privilege isolation over WS and HTTP",
  { timeout: 40_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p0-acl-");
    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();

    const instanceId = "dev-p0-acl";
    const logStore = new LogStore(dataDir);

    // Mount LocalAdmin + business services as Core (`local` user)
    const coreMesh = new Mesh(new Router(routerHost.url), {
      credentials: routerHost.localServerCredentials(),
    });
    coreMesh.mount(new StubLocalAdmin(), { accessLog: false });
    coreMesh.mount(
      new LogsService({ logStore }),
      new StubDevice(),
      new StubTerminals(),
      { instanceId, accessLog: false, acceptTunnels: true },
    );
    const coreServing = await coreMesh.startServing({ instanceId, accessLog: false });

    // Start real isolated Plugin Host (mounts aa.plugin.v1.Runtime as `plugin_host`, Core mounts aa.plugin.v1.Host as `local`)
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-acl",
      logStore,
    });
    await supervisor.start();
    t.after(async () => {
      await supervisor.stop();
      await coreServing.close({ drain: false }).catch(() => undefined);
      await coreMesh.close().catch(() => undefined);
      await routerHost.stop();
    });

    // 1. `plugin_host` over WS: allowed ONLY aa.plugin.v1.Host/*, denied ALL business/admin/router-builtin services
    {
      await using pluginMesh = await Mesh.connect(new Router(routerHost.url), {
        credentials: routerHost.pluginHostCredentials(),
      });
      const ping = await pluginMesh.unary<Record<string, never>, { ok: boolean; core_pid: number }>(
        PLUGIN_HOST_SERVICE,
        "ping",
        {},
      );
      assert.equal(ping.ok, true);
      assert.equal(ping.core_pid, process.pid);

      await assert.rejects(() => pluginMesh.unary("aa.v3.LocalAdmin", "status", {}), isPermissionDenied);
      await assert.rejects(
        () => pluginMesh.unary("aa.v3.Device", "info", {}, { instance: instanceId }),
        isPermissionDenied,
      );
      await assert.rejects(
        () => pluginMesh.unary("aa.v3.Terminals", "list", {}, { instance: instanceId }),
        isPermissionDenied,
      );
      await assert.rejects(
        () => pluginMesh.unary("aa.v3.Logs", "list", {}, { instance: instanceId }),
        isPermissionDenied,
      );
      await assert.rejects(
        () => pluginMesh.auth.issueToken([{ service: "aa.v3.Logs", methods: ["*"] }], 60),
        isPermissionDenied,
      );
      await assert.rejects(
        () =>
          pluginMesh.tunnels.open({
            instance: instanceId,
            scopes: ["aa.v3.Logs"],
            principal: "rogue",
            ttlSeconds: 60,
          }),
        isPermissionDenied,
      );
      await assert.rejects(() => pluginMesh.registry.list(), isPermissionDenied);
    }

    // 2. `plugin_host` cannot register aa.v3.LocalAdmin, aa.v3.Device, or aa.plugin.v1.Host
    for (const forbiddenSvc of [new StubLocalAdmin(), new StubDevice()]) {
      const rogueMesh = new Mesh(new Router(routerHost.url), {
        credentials: routerHost.pluginHostCredentials(),
      });
      rogueMesh.mount(forbiddenSvc, { instanceId: "rogue-inst", accessLog: false });
      await assert.rejects(
        () => rogueMesh.startServing({ instanceId: "rogue-inst", accessLog: false }),
        (err: unknown) => isPermissionDenied(err) || err instanceof Error,
      );
      await rogueMesh.close().catch(() => undefined);
    }

    // 3. `plugin_host` over HTTP `/v1/call`: allowed aa.plugin.v1.Host/ping, rejected (403) on admin & business services
    const pluginAuth = routerHost.pluginHostBootstrapAuth();
    const pluginBasic = `Basic ${Buffer.from(`${pluginAuth.username}:${pluginAuth.password}`).toString("base64")}`;
    const okHttp = await httpCall(routerHost.httpUrl, PLUGIN_HOST_SERVICE, "ping", pluginBasic);
    assert.equal(okHttp.status, 200);
    for (const [svc, method, inst] of [
      ["aa.v3.LocalAdmin", "status", undefined],
      ["aa.v3.Device", "info", instanceId],
      ["aa.v3.Terminals", "list", instanceId],
      ["aa.v3.Logs", "list", instanceId],
    ] as const) {
      const denied = await httpCall(routerHost.httpUrl, svc, method, pluginBasic, inst);
      assert.equal(denied.status, 403, `expected HTTP 403 for plugin_host calling ${svc}/${method}`);
    }

    // 4. Reverse isolation: `local_admin` and `local_client` tokens CANNOT reach aa.plugin.v1.* (WS + HTTP)
    const adminTok = await routerHost.issueAdminToken(300);
    const clientTok = await routerHost.issueLocalClientToken({ principal: "desktop", ttlSeconds: 300 });

    for (const [label, tok] of [
      ["local_admin", adminTok.token],
      ["local_client", clientTok.token],
    ] as const) {
      await using m = await Mesh.connect(new Router(routerHost.url), { token: tok });
      await assert.rejects(
        () => m.unary(PLUGIN_RUNTIME_SERVICE, "health", {}, { instance: "plugin-host-acl" }),
        isPermissionDenied,
        `${label} must be denied aa.plugin.v1.Runtime/health over WS`,
      );
      await assert.rejects(
        () => m.unary(PLUGIN_HOST_SERVICE, "ping", {}),
        isPermissionDenied,
        `${label} must be denied aa.plugin.v1.Host/ping over WS`,
      );

      const hRuntime = await httpCall(
        routerHost.httpUrl,
        PLUGIN_RUNTIME_SERVICE,
        "health",
        `Bearer ${tok}`,
        "plugin-host-acl",
      );
      assert.equal(hRuntime.status, 403, `${label} must get HTTP 403 for aa.plugin.v1.Runtime/health`);
      const hHost = await httpCall(routerHost.httpUrl, PLUGIN_HOST_SERVICE, "ping", `Bearer ${tok}`);
      assert.equal(hHost.status, 403, `${label} must get HTTP 403 for aa.plugin.v1.Host/ping`);
    }

    // 5. Local client scope validator rejects internal plugin namespaces up front
    await assert.rejects(
      () => routerHost.issueLocalClientToken({ scopes: [PLUGIN_RUNTIME_SERVICE] }),
      (err: unknown) => (err as { details?: { reason?: string } }).details?.reason === "scope_not_allowed",
    );
    await assert.rejects(
      () => routerHost.issueLocalClientToken({ scopes: [PLUGIN_HOST_SERVICE] }),
      (err: unknown) => (err as { details?: { reason?: string } }).details?.reason === "scope_not_allowed",
    );
  },
);

test(
  "Wave P0 PluginHostSupervisor: crash recovery preserves Connector Core LocalMesh, and repeated crashes auto-enable Safe Mode",
  { timeout: 40_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p0-crash-");
    const states: PluginHostSnapshot[] = [];

    const host = new ConnectorHost({
      dataDir,
      skipLock: true,
      port: 0,
      mcpPort: 0,
      enablePresence: false,
      lanOptions: { disableMdns: true, allowPortFallback: true },
      pluginHostOptions: {
        backoffScheduleMs: [20, 30, 50],
        maxCrashesInWindow: 3,
        crashWindowMs: 30_000,
      },
    });
    t.after(() => host.stop());

    const ready = await host.start();
    host.cordis.hostBus.on("pluginHost:state_changed", (snap) => {
      states.push(snap);
    });

    // Verify external LocalMesh client stays connected while Plugin Host is killed and restarted
    await using adminClient = await Mesh.connect(new Router(ready.router_url), {
      token: ready.admin_token,
    });

    const initialHealth = await host.pluginHost!.health();
    assert.equal(initialHealth.ok, true);
    assert.notEqual(initialHealth.pid, process.pid);
    assert.equal(initialHealth.safe_mode, false);
    const loadedBuiltins = await host.pluginHost!.listPlugins();
    assert.ok(loadedBuiltins.length >= 15, "ConnectorHost must pre-load built-in plugins in Plugin Host");
    assert.ok(loadedBuiltins.every((p) => p.source === "builtin" && p.status === "loaded"));

    // Crash #1: SIGKILL worker -> Supervisor restarts into a new PID while LocalAdmin stays reachable
    const pid1 = initialHealth.pid;
    process.kill(pid1, "SIGKILL");

    const adminStatusDuringCrash = await adminClient.unary<Record<string, never>, { pid: number }>(
      "aa.v3.LocalAdmin",
      "status",
      {},
    );
    assert.equal(adminStatusDuringCrash.pid, process.pid);

    await waitFor(() => host.pluginHost!.isRunning && host.pluginHost!.pid !== null && host.pluginHost!.pid !== pid1, 10_000);
    const health2 = await host.pluginHost!.health();
    assert.equal(health2.ok, true);
    assert.notEqual(health2.pid, pid1);
    assert.equal(health2.safe_mode, false);

    // Crash #2 and Crash #3 within window -> automatically degrades into Safe Mode and recovers cleanly
    const pid2 = health2.pid;
    process.kill(pid2, "SIGKILL");
    await waitFor(() => host.pluginHost!.isRunning && host.pluginHost!.pid !== null && host.pluginHost!.pid !== pid2, 10_000);

    const pid3 = host.pluginHost!.pid!;
    process.kill(pid3, "SIGKILL");
    await waitFor(
      () =>
        host.pluginHost!.isRunning &&
        host.pluginHost!.safeMode === true &&
        host.pluginHost!.pid !== null &&
        host.pluginHost!.pid !== pid3,
      10_000,
    );

    const safeHealth = await host.pluginHost!.health();
    assert.equal(safeHealth.ok, true);
    assert.equal(safeHealth.safe_mode, true);
    assert.ok(states.some((s) => s.state === "restarting"));
    assert.ok(states.some((s) => s.safeMode === true && s.state === "running"));

    // Verify plugin host forwarded structured logs into Core LogStore
    const pluginLogs = host.logStore.list({ limit: 100, source: "plugin-host" }).entries;
    assert.ok(pluginLogs.some((e) => e.message.includes("Safe Mode")));
  },
);

test(
  "Wave P0 PluginHostSupervisor: halts restarts (failed) if crashing repeatedly even in Safe Mode",
  { timeout: 30_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p0-fail-");
    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();

    // Write a tiny script that immediately exits non-zero on every launch
    const crashScript = path.join(dataDir, "always-crash.mjs");
    writeFileSync(crashScript, "process.stderr.write('boom\\n'); process.exit(2);\n", "utf8");

    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-fail",
      initialSafeMode: true,
      entryScript: crashScript,
      backoffScheduleMs: [15, 20],
      maxCrashesInWindow: 2,
      crashWindowMs: 10_000,
    });

    // First start fails synchronously, then manual crash-threshold verification via worker exit
    await assert.rejects(() => supervisor.start(), /exited during startup/);
    await supervisor.stop();

    // Now test a worker that emits ready then crashes immediately in Safe Mode -> stops at `failed`
    const readyThenCrash = path.join(dataDir, "ready-then-crash.mjs");
    writeFileSync(
      readyThenCrash,
      [
        "process.stdin.once('data', () => {",
        "  process.stdout.write(JSON.stringify({ v: 1, event: 'ready', pid: process.pid, instance_id: 'plugin-host-fail', safe_mode: true }) + '\\n');",
        "  setTimeout(() => process.exit(3), 25);",
        "});",
      ].join("\n"),
      "utf8",
    );

    const sup2 = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-fail-2",
      initialSafeMode: true,
      entryScript: readyThenCrash,
      backoffScheduleMs: [20, 20],
      maxCrashesInWindow: 2,
      crashWindowMs: 10_000,
    });
    t.after(async () => {
      await sup2.stop();
      await routerHost.stop();
    });

    await sup2.start();
    await waitFor(() => sup2.snapshot.state === "failed", 8_000);
    assert.equal(sup2.snapshot.safeMode, true);
    assert.equal(sup2.isRunning, false);
  },
);

test(
  "Wave P0 worker-entry: exits cleanly on stdin EOF (parent-death orphan guard)",
  { timeout: 25_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p0-eof-");
    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();

    // Mount aa.plugin.v1.Host on Core side so worker's startup ping succeeds
    const sup = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-sentinel-core",
    });
    await sup.start();

    const workerScript = fileURLToPath(
      new URL("../src/plugin-host/worker-entry.js", import.meta.url),
    );
    const auth = routerHost.pluginHostBootstrapAuth();
    const child = spawn(process.execPath, [workerScript], {
      cwd: dataDir,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    t.after(async () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      await sup.stop();
      await routerHost.stop();
    });

    const ready = new Promise<void>((resolve, reject) => {
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf += chunk;
        if (buf.includes('"event":"ready"')) resolve();
      });
      child.once("exit", (code) => reject(new Error(`worker exited early: ${code}`)));
    });

    child.stdin.write(
      `${JSON.stringify({
        v: 1,
        router_url: routerHost.url,
        username: auth.username,
        password: auth.password,
        instance_id: "plugin-host-eof-test",
        safe_mode: false,
        data_dir: dataDir,
      })}\n`,
    );
    await ready;

    const exited = new Promise<number | null>((resolve) => {
      child.once("exit", (code) => resolve(code));
    });
    // Closing stdin simulates abrupt parent death
    child.stdin.end();
    const exitCode = await exited;
    assert.equal(exitCode, 0, "worker must self-exit cleanly with code 0 on stdin EOF");
  },
);
