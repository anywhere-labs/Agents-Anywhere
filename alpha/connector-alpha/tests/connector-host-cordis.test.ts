import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Context } from "cordis";
import { MeshCallClientService } from "meshcall/cordis";

import {
  LocalAdminRpcPlugin,
  LogsRpcPlugin,
} from "../generated/cordis/index.js";
import {
  ConnectorHost,
  type HostSettingsChangedEvent,
} from "../src/index.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-connector-cordis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

test("ConnectorHost Cordis Fibers: hostBus fan-out, LocalMcp & LanRuntime toggle, and full root teardown", async (t) => {
  const dir = makeTempDir(t);
  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    enablePresence: false,
    lanOptions: { disableMdns: true, allowPortFallback: true },
  });
  t.after(async () => {
    await host.stop();
  });

  await host.start();

  // 1. Core Cordis services are active on the host Context; remoteMesh stays unmounted while offline
  assert.ok(host.cordis.get("hostBus"), "hostBus service should be active after start()");
  assert.ok(host.cordis.get("telemetry"), "telemetry service should be active after start()");
  assert.equal(host.cordis.get("remoteMesh"), undefined, "remoteMesh must not be active while offline");

  // 2. External plugin can subscribe via `host.cordis` and is auto-unsubscribed on Fiber dispose
  const observedSettings: HostSettingsChangedEvent[] = [];
  const watcherFiber = host.cordis.use({
    name: "test-settings-observer",
    inject: ["hostBus"] as const,
    apply(ctx) {
      ctx.hostBus.on("settings:changed", (ev) => {
        observedSettings.push(ev);
      });
    },
  });
  await watcherFiber;

  await host.renameDevice("Cordis-Studio-M4");
  assert.equal(observedSettings.length, 1);
  assert.equal(observedSettings[0]?.deviceNameChanged, true);
  assert.equal(observedSettings[0]?.skipCloudAppearanceSync, true);

  await host.setTelemetry(false);
  assert.equal(observedSettings.length, 2);
  assert.equal(observedSettings[1]?.telemetryEnabledChanged, true);

  await watcherFiber.dispose();
  await host.renameDevice("Cordis-Studio-M4-After-Dispose");
  assert.equal(
    observedSettings.length,
    2,
    "disposing a Cordis plugin must automatically detach its hostBus listeners",
  );

  // 3. LocalMcpService Fiber mounts/unmounts dynamically with `setMcpPolicy`
  await host.setMcpPolicy({ allowLocalMcp: true });
  const mcpActive = host.cordis.get("localMcp");
  assert.ok(mcpActive?.isRunning, "localMcp Fiber should be active when allowLocalMcp=true");
  assert.ok(mcpActive?.url?.startsWith("http://127.0.0.1:"), "localMcp should report loopback URL");

  await host.setMcpPolicy({ allowLocalMcp: false });
  assert.equal(
    host.cordis.get("localMcp"),
    undefined,
    "disabling allowLocalMcp should dispose the localMcp Fiber",
  );

  // 4. LanRuntimeService Fiber mounts/unmounts cleanly with `updateLanSettings`
  assert.equal(host.cordis.get("lanRuntime"), undefined);
  const lanOn = await host.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false });
  assert.equal(lanOn.running, true);
  assert.ok(host.cordis.get("lanRuntime")?.isRunning, "lanRuntime Fiber should be active");
  assert.ok((host.cordis.get("lanRuntime")?.port ?? 0) > 0);

  const lanOff = await host.updateLanSettings({ enabled: false });
  assert.equal(lanOff.running, false);
  assert.equal(
    host.cordis.get("lanRuntime"),
    undefined,
    "disabling LAN should dispose the lanRuntime Fiber cleanly",
  );

  // 5. Full root teardown disposes every remaining Cordis service
  await host.stop();
  assert.equal(host.cordis.get("hostBus"), undefined);
  assert.equal(host.cordis.get("telemetry"), undefined);
  assert.equal(host.cordis.get("localMcp"), undefined);
  assert.equal(host.cordis.get("lanRuntime"), undefined);
});

test("meshcall/cordis (0.5.4) + generated Cordis plugins talk to live ConnectorHost and auto-cancel streams on Fiber dispose", async (t) => {
  const dir = makeTempDir(t);
  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    enablePresence: false,
    lanOptions: { disableMdns: true, allowPortFallback: true },
  });
  t.after(async () => {
    await host.stop();
  });

  const ready = await host.start();
  host.logStore.log("info", "cordis-e2e", "hello-from-live-connector");

  // Client-side Cordis Context consuming ConnectorHost via published `meshcall/cordis`
  const clientRoot = new Context();
  t.after(async () => {
    await clientRoot.fiber.dispose();
  });

  await clientRoot.use(MeshCallClientService, {
    router: ready.router_url,
    meshOptions: { token: ready.admin_token },
  });
  await clientRoot.use(LocalAdminRpcPlugin);
  await clientRoot.use(LogsRpcPlugin, { instance: ready.local_tunnel.device_id });

  // 1. Untargeted `ctx.rpc.localAdmin.status()`
  const status = await clientRoot.rpc.localAdmin.status();
  assert.equal(status.data_dir, dir);
  assert.equal(status.router_url, ready.router_url);

  // 2. Targeted `ctx.rpc.logs.watch()` with zero manual AbortController
  const seenMessages: string[] = [];
  let streamExited = false;
  const tailFiber = clientRoot.use({
    name: "live-logs-tail",
    inject: ["rpc:logs"] as const,
    apply(ctx) {
      const stream = ctx.rpc.logs.watch(20);
      void (async () => {
        try {
          for await (const entry of stream) {
            seenMessages.push(entry.message);
          }
        } catch {
          // cancelled on Fiber dispose
        } finally {
          streamExited = true;
        }
      })();
    },
  });
  await tailFiber;

  await waitFor(() => seenMessages.includes("hello-from-live-connector"));
  host.logStore.log("info", "cordis-e2e", "second-live-entry");
  await waitFor(() => seenMessages.includes("second-live-entry"));

  assert.ok(
    tailFiber.getEffects().some((e) => e.label === "meshcall.stream(aa.v3.Logs/watch)"),
    "expected meshcall.stream effect tracked on consumer Fiber",
  );

  // Disposing consumer Fiber cancels the live server stream automatically
  await tailFiber.dispose();
  await waitFor(() => streamExited);
});

