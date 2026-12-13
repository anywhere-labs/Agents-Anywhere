import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import {
  applyDesktopServiceProxy,
  buildElectronProxyPlan,
  matchesDesktopProxyAuth,
  type ElectronProxyConfigLike,
} from "../src/main/network-proxy.js";
import { SettingsStore } from "../src/main/settings-store.js";

test("Desktop service proxy plan builds system, direct, and fixed_servers configs with mandatory loopback bypass", async () => {
  const sys = buildElectronProxyPlan({ serviceProxyMode: "system", serviceProxyUrl: null, serviceProxyNoProxy: null });
  assert.deepEqual(sys.electronConfig, { mode: "system" });
  assert.equal(sys.proxyAuth, null);

  const direct = buildElectronProxyPlan({
    serviceProxyMode: "direct",
    serviceProxyUrl: "http://127.0.0.1:7890",
    serviceProxyNoProxy: null,
  });
  assert.deepEqual(direct.electronConfig, { mode: "direct" });
  assert.equal(direct.url, "http://127.0.0.1:7890");
  assert.equal(direct.proxyAuth, null);

  const customHttp = buildElectronProxyPlan(
    {
      serviceProxyMode: "custom",
      serviceProxyUrl: "http://alice:s3cr3t@127.0.0.1:7890/",
      serviceProxyNoProxy: "corp.local, *.internal",
    },
    { strict: true },
  );
  assert.equal(customHttp.mode, "custom");
  assert.equal(customHttp.url, "http://alice:s3cr3t@127.0.0.1:7890");
  assert.equal(customHttp.electronConfig.mode, "fixed_servers");
  assert.equal(customHttp.electronConfig.proxyRules, "http://127.0.0.1:7890");
  assert.equal(
    customHttp.electronConfig.proxyBypassRules,
    "<local>;localhost;127.0.0.1;::1;corp.local;*.internal",
  );
  assert.deepEqual(customHttp.proxyAuth, {
    host: "127.0.0.1",
    port: 7890,
    username: "alice",
    password: "s3cr3t",
  });
  assert.ok(matchesDesktopProxyAuth(customHttp.proxyAuth, { isProxy: true, host: "127.0.0.1", port: 7890 }));
  assert.equal(matchesDesktopProxyAuth(customHttp.proxyAuth, { isProxy: false, host: "127.0.0.1", port: 7890 }), null);
  assert.equal(matchesDesktopProxyAuth(customHttp.proxyAuth, { isProxy: true, host: "other.host", port: 7890 }), null);

  const customSocks = buildElectronProxyPlan(
    { serviceProxyMode: "custom", serviceProxyUrl: "socks5h://127.0.0.1:1080", serviceProxyNoProxy: null },
    { strict: true },
  );
  assert.equal(customSocks.electronConfig.proxyRules, "socks5://127.0.0.1:1080");

  assert.throws(
    () =>
      buildElectronProxyPlan(
        { serviceProxyMode: "custom", serviceProxyUrl: "invalid-url", serviceProxyNoProxy: null },
        { strict: true },
      ),
    /http:\/\/, https:\/\/, or socks5:\/\//i,
  );

  // Applies to all provided Electron sessions (defaultSession + electron-updater + side-browser)
  const applied: ElectronProxyConfigLike[] = [];
  const fakeSessions = [
    { setProxy: async (c: ElectronProxyConfigLike) => void applied.push(c) },
    { setProxy: async (c: ElectronProxyConfigLike) => void applied.push(c) },
    { setProxy: async (c: ElectronProxyConfigLike) => void applied.push(c) },
  ];
  await applyDesktopServiceProxy(
    { serviceProxyMode: "custom", serviceProxyUrl: "http://127.0.0.1:7890", serviceProxyNoProxy: null },
    fakeSessions,
  );
  assert.equal(applied.length, 3);
  for (const cfg of applied) {
    assert.equal(cfg.mode, "fixed_servers");
    assert.equal(cfg.proxyRules, "http://127.0.0.1:7890");
    assert.ok(cfg.proxyBypassRules?.includes("127.0.0.1"));
  }
});

test("SettingsStore persists serviceProxyMode, serviceProxyUrl, and serviceProxyNoProxy", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-proxy-settings-"));
  try {
    const file = path.join(dir, "desktop-settings.json");
    const store1 = new SettingsStore(file, {
      controlUrl: "https://v3.agents-anywhere.com/api/control",
      serviceProxyMode: "system",
      serviceProxyUrl: null,
      serviceProxyNoProxy: null,
    });
    assert.equal(store1.get().serviceProxyMode, "system");
    store1.update({
      serviceProxyMode: "custom",
      serviceProxyUrl: "http://127.0.0.1:7890/",
      serviceProxyNoProxy: "intranet.local; *.corp",
    });
    const store2 = new SettingsStore(file, {
      controlUrl: "https://v3.agents-anywhere.com/api/control",
      serviceProxyMode: "system",
    });
    assert.equal(store2.get().serviceProxyMode, "custom");
    assert.equal(store2.get().serviceProxyUrl, "http://127.0.0.1:7890");
    assert.equal(store2.get().serviceProxyNoProxy, "intranet.local,*.corp");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
