import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ConnectorHost,
  type HostSettingsChangedEvent,
} from "../src/index.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-connector-cordis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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
