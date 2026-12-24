/**
 * Headless Cordis v4 architecture tests for Desktop main-process core services and
 * `meshcall/cordis` LocalAdmin session Fibers (runs without Electron GUI).
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Context } from "cordis";

import { DesktopBusService } from "../src/main/cordis/desktop-bus.js";
import {
  DesktopConnectorService,
  DesktopNetworkPolicyService,
  DesktopSettingsService,
  DesktopUpdatesService,
} from "../src/main/cordis/core-services.js";
import { SettingsStore } from "../src/main/settings-store.js";
import type {
  DesktopLocalConnection,
  DesktopStateSnapshot,
  DesktopUpdateState,
} from "../src/shared/bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const CONNECTOR_ROOT =
  (path.basename(DESKTOP_ROOT).endsWith("-alpha") ||
    path.basename(path.resolve(DESKTOP_ROOT, "..")) === "alpha") &&
  existsSync(path.resolve(DESKTOP_ROOT, "..", "connector-alpha"))
    ? path.resolve(DESKTOP_ROOT, "..", "connector-alpha")
    : path.resolve(DESKTOP_ROOT, "..", "connector-v3");
const CONNECTOR_CLI = path.join(CONNECTOR_ROOT, "dist", "src", "cli.js");

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("DesktopBusService isolates throwing listeners and DesktopSettingsService/DesktopNetworkPolicyService compose via Cordis DI", async (t) => {
  const dir = makeTempDir(t, "aa-dsk-cordis-core-");
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });

  await ctx.use(DesktopBusService);
  await ctx.use(DesktopSettingsService, {
    store: new SettingsStore(path.join(dir, "settings.json"), {
      controlUrl: "https://control.example.test",
      theme: "dark",
      locale: "zh-CN",
    }),
    builtInDefaultControlUrl: "https://control.example.test",
  });
  await ctx.use(DesktopNetworkPolicyService);

  const bus = ctx.get("desktopBus")!;
  const settings = ctx.get("desktopSettings")!;
  const policy = ctx.get("networkPolicy")!;

  // Fault isolation on desktopBus
  const received: string[] = [];
  bus.on("theme:changed", () => {
    received.push("first");
    throw new Error("boom");
  });
  bus.on("theme:changed", () => {
    received.push("second");
  });
  assert.doesNotThrow(() => bus.emit("theme:changed"));
  assert.deepEqual(received, ["first", "second"]);

  // Settings reactive propagation + locale helper
  const settingChanges: Array<{ prevLocale?: string; nextLocale?: string }> = [];
  bus.on("settings:changed", ({ prev, next }) => {
    settingChanges.push({ prevLocale: prev.locale, nextLocale: next.locale });
  });
  assert.equal(settings.tr("中文", "English"), "中文");
  settings.update({ locale: "en" });
  assert.equal(settings.tr("中文", "English"), "English");
  assert.deepEqual(settingChanges, [{ prevLocale: "zh-CN", nextLocale: "en" }]);

  // Network policy origin allowlists & loopback SSRF guard
  assert.equal(
    policy.isAllowedRemoteOrigin(
      "https://control.example.test",
      new URL("https://control.example.test/api"),
    ),
    true,
  );
  policy.registerAllowedRemoteOrigin("http://127.0.0.1:9999");
  assert.equal(
    policy.isAllowedRemoteOrigin("http://127.0.0.1:9999", new URL("http://127.0.0.1:9999/")),
    false,
    "dynamically registered loopback origin must be rejected unless explicitly configured as controlUrl",
  );
  policy.registerAllowedRemoteOrigin("https://peer.example.com/path");
  assert.equal(
    policy.isAllowedRemoteOrigin("https://peer.example.com", new URL("https://peer.example.com/x")),
    true,
  );
  policy.registerAllowedWsEndpoint("wss://router.example.com:8443/ws");
  assert.equal(policy.isAllowedMeshWsUrl("wss://router.example.com:8443/connect"), true);
  assert.equal(policy.isAllowedMeshWsUrl("ws://127.0.0.1:41234/ws", "ws://127.0.0.1:41234"), true);
  assert.equal(policy.isAllowedMeshWsUrl("wss://evil.example.com/ws", "ws://127.0.0.1:41234"), false);

  policy.clearAllowlists();
  assert.equal(
    policy.isAllowedRemoteOrigin("https://peer.example.com", new URL("https://peer.example.com/x")),
    false,
  );
});

test(
  "Desktop Cordis DAG (Bus + Settings + Connector + Updates) boots live connector, swaps session Fibers on restart, relays remote commands, and cascades full teardown on root dispose",
  { timeout: 60_000 },
  async (t) => {
    const dir = makeTempDir(t, "aa-dsk-cordis-live-");
    const connectorDataDir = path.join(dir, "connector");
    const updatesDir = path.join(dir, "updates");

    const ctx = new Context();
    t.after(async () => {
      await ctx.fiber.dispose().catch(() => undefined);
    });

    await ctx.use(DesktopBusService);
    await ctx.use(DesktopSettingsService, {
      store: new SettingsStore(path.join(dir, "settings.json"), {
        controlUrl: "https://alpha.agents-anywhere.com",
        theme: "dark",
        locale: "zh-CN",
      }),
      builtInDefaultControlUrl: "https://alpha.agents-anywhere.com",
    });
    await ctx.use(DesktopNetworkPolicyService);

    await ctx.use(DesktopConnectorService, {
      entry: CONNECTOR_CLI,
      execPath: process.execPath,
      dataDir: connectorDataDir,
      env: () => ({ ...process.env, MESHCALL_STRICT: "1" }),
      autoRestart: false,
    });

    let fetchCount = 0;
    await ctx.use(DesktopUpdatesService, {
      directory: updatesDir,
      currentVersion: "3.0.1",
      channel: "alpha",
      serverVersion: "3.0.1",
      defaultControlUrl: "https://alpha.agents-anywhere.com",
      platform: "darwin",
      arch: process.arch,
      isPackaged: false,
      config: { feedUrl: "https://updates.example.test/v3" },
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      fetcher: async () => {
        fetchCount += 1;
        return new Response("version: 3.0.1\npath: app-3.0.1.dmg\n", { status: 200 });
      },
      openInstaller: async () => {},
      autoUpdater: null,
    });

    const bus = ctx.get("desktopBus")!;
    const connector = ctx.get("connector")!;
    const updates = ctx.get("updates")!;

    const busStates: DesktopStateSnapshot[] = [];
    const busConnections: Array<DesktopLocalConnection | null> = [];
    const busUpdateStates: DesktopUpdateState[] = [];
    bus.on("connector:state", (st) => busStates.push(st));
    bus.on("connector:local_connection", (conn) => busConnections.push(conn));
    bus.on("update:state", (st) => busUpdateStates.push(st));

    // 1. Start managed Connector through Cordis DesktopConnectorService
    const started = await connector.supervisor.start();
    assert.equal(started.ownership, "managed");
    assert.ok(started.localConnection?.credential.startsWith("mtun_"));
    assert.ok(busStates.some((s) => s.ownership === "managed"));
    assert.ok(busConnections.some((c) => c?.credential === started.localConnection?.credential));

    const firstSession = connector.supervisor.activeSession;
    assert.ok(firstSession, "expected active Cordis LocalAdmin session");
    assert.equal(firstSession.fiber.isLive, true);
    const firstPid = started.status?.pid;
    assert.ok(firstPid && firstPid > 0);

    // 2. Verify remote host update command emitted on desktopBus drives DesktopUpdatesService
    const fetchesBefore = fetchCount;
    bus.emit("connector:host_update_command", { command_id: "cmd-1", action: "check" });
    const deadline = Date.now() + 5_000;
    while (updates.service.getState().status !== "upToDate" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(fetchCount > fetchesBefore, "connector:host_update_command('check') should trigger updates.check()");
    assert.ok(busUpdateStates.some((s) => s.status === "upToDate"), "updates state transitions should broadcast on desktopBus");
    assert.equal(updates.service.getState().status, "upToDate");

    // 3. Restart replaces the Cordis session Fiber cleanly (old Fiber disposed, new Fiber live, new PID)
    const restarted = await connector.supervisor.restart();
    assert.equal(firstSession.fiber.isLive, false, "previous Cordis LocalAdmin session Fiber must be disposed on restart");
    const secondSession = connector.supervisor.activeSession;
    assert.ok(secondSession && secondSession !== firstSession);
    assert.equal(secondSession.fiber.isLive, true);
    assert.notEqual(restarted.status?.pid, firstPid);

    // 4. Disposing root Cordis Context cascades cleanly across all services and stops Connector child
    await ctx.fiber.dispose();
    assert.equal(secondSession.fiber.isLive, false);
    assert.equal(connector.supervisor.getState().ownership, "stopped");
    assert.equal(existsSync(path.join(connectorDataDir, "connector.lock")), false);
  },
);
