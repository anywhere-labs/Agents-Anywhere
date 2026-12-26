/**
 * Desktop Alpha SSOT client-config contract parity & versioned SettingsStore /
 * DesktopSettingsService lifecycle tests (`alpha/contracts/aa-v3/client-config.json`).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Context } from "cordis";

import {
  assertSafeConfigKey,
  CLIENT_CONFIG_SCHEMA_VERSION,
  CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST,
  DESKTOP_CLIENT_CONFIG_DEFAULTS,
  DESKTOP_CLIENT_CONFIG_SPECS,
  isReservedConfigMetaKey,
  isSensitiveConfigKey,
  normalizeUiAppearanceWithDefault,
  ReservedConfigMetaKeyError,
  SensitiveConfigKeyError,
} from "../src/main/client-config-contract.js";
import { DesktopSettingsService } from "../src/main/cordis/core-services.js";
import { DesktopBusService } from "../src/main/cordis/desktop-bus.js";
import { SettingsStore } from "../src/main/settings-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Compiled tests run from `alpha/desktop-alpha/dist/tests/*.test.js`.
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const CONTRACT_PATH = path.resolve(DESKTOP_ROOT, "..", "contracts/aa-v3/client-config.json");

interface ContractKey {
  id: string;
  type: string;
  nullable: boolean;
  scope: string;
  default: unknown;
  allowed_values?: string[];
}

interface ClientConfigContract {
  schema_version: number;
  sensitive_key_denylist: string[];
  keys: ContractKey[];
  vectors: {
    defaults: Array<{ key: string; platform: string; expect: unknown }>;
    normalization: Array<{ key: string; raw_type: string; raw: unknown; expect: unknown }>;
    sensitive_keys: { rejected: string[]; allowed: string[] };
  };
}

function loadContract(): ClientConfigContract {
  return JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as ClientConfigContract;
}

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("Desktop client-config contract matches alpha/contracts/aa-v3/client-config.json 1:1", () => {
  const contract = loadContract();
  const keyById = new Map(contract.keys.map((k) => [k.id, k]));
  const desktopSpecIds = new Set<string>(DESKTOP_CLIENT_CONFIG_SPECS.map((s) => s.id));

  assert.equal(CLIENT_CONFIG_SCHEMA_VERSION, contract.schema_version);
  assert.deepEqual([...CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST], contract.sensitive_key_denylist);
  assert.equal(DESKTOP_CLIENT_CONFIG_SPECS.length, 4);

  for (const spec of DESKTOP_CLIENT_CONFIG_SPECS) {
    const contractKey = keyById.get(spec.id);
    assert.ok(contractKey, `Missing SSOT key ${spec.id}`);
    assert.equal(spec.type, contractKey.type);
    assert.equal(spec.nullable, contractKey.nullable);
    assert.equal(spec.scope, contractKey.scope);
    assert.deepEqual(spec.defaultValue, contractKey.default);
    if (spec.allowedValues) {
      assert.deepEqual([...spec.allowedValues], contractKey.allowed_values);
    }
  }

  // Defaults vectors for Desktop-consumed keys
  const defaultVectors = contract.vectors.defaults.filter(
    (v) => desktopSpecIds.has(v.key) && v.platform === "default",
  );
  assert.ok(defaultVectors.length >= 3);
  for (const vec of defaultVectors) {
    assert.deepEqual(
      DESKTOP_CLIENT_CONFIG_DEFAULTS[vec.key as keyof typeof DESKTOP_CLIENT_CONFIG_DEFAULTS],
      vec.expect,
    );
  }

  // Normalization vectors for ui.appearance
  const appearanceVectors = contract.vectors.normalization.filter((v) => v.key === "ui.appearance");
  assert.ok(appearanceVectors.length >= 2);
  for (const vec of appearanceVectors) {
    assert.equal(normalizeUiAppearanceWithDefault(vec.raw), vec.expect);
  }

  // Sensitive key denylist and reserved __config.* meta-key guards
  assert.ok(contract.vectors.sensitive_keys.rejected.length >= 10);
  for (const bad of contract.vectors.sensitive_keys.rejected) {
    assert.equal(isSensitiveConfigKey(bad), true, `expected rejected: ${bad}`);
    assert.throws(() => assertSafeConfigKey(bad), SensitiveConfigKeyError);
  }
  for (const good of contract.vectors.sensitive_keys.allowed) {
    assert.equal(isSensitiveConfigKey(good), false, `expected allowed: ${good}`);
    assert.doesNotThrow(() => assertSafeConfigKey(good));
  }
  for (const reserved of ["__config", "__config.schema_version", "__config.claimed.legacy"]) {
    assert.equal(isReservedConfigMetaKey(reserved), true);
    assert.throws(() => assertSafeConfigKey(reserved), ReservedConfigMetaKeyError);
  }
});

test("SettingsStore migrates v0 -> v1 atomically, reloads cleanly, and emits settings:changed via DesktopSettingsService", async (t) => {
  const dir = makeTempDir(t, "aa-dsk-cfg-v0-");
  const file = path.join(dir, "desktop-settings.json");

  // Seed a legacy v0 file (no __schemaVersion, invalid theme, trailing slash controlUrl, stray runtime-only flag).
  writeFileSync(
    file,
    JSON.stringify({
      controlUrl: "https://alpha.example.test///",
      theme: "sepia",
      locale: "en",
      updateAutoDownload: false,
      defaultControlUrl: "https://spoofed.example.test",
    }),
    "utf8",
  );

  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });

  await ctx.use(DesktopBusService);
  await ctx.use(DesktopSettingsService, {
    store: new SettingsStore(file, {
      controlUrl: "",
      theme: "system",
      locale: "zh-CN",
      updateAutoDownload: true,
    }),
    builtInDefaultControlUrl: "https://alpha.agents-anywhere.com/api/control",
  });

  const bus = ctx.get("desktopBus")!;
  const settingsSvc = ctx.get("desktopSettings")!;

  const loaded = settingsSvc.get();
  assert.equal(settingsSvc.schemaVersion, CLIENT_CONFIG_SCHEMA_VERSION);
  assert.equal(loaded.controlUrl, "https://alpha.example.test");
  assert.equal(loaded.theme, "system");
  assert.equal(loaded.locale, "en");
  assert.equal(loaded.updateAutoDownload, false);
  assert.equal(loaded.defaultControlUrl, undefined);
  assert.equal("__schemaVersion" in loaded, false);

  // Disk file was atomically migrated to __schemaVersion = 1 with zero leftover .tmp artifacts.
  const entries = readdirSync(dir);
  assert.deepEqual(entries, ["desktop-settings.json"]);
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(onDisk.__schemaVersion, 1);
  assert.equal(onDisk.theme, "system");
  assert.equal(onDisk.controlUrl, "https://alpha.example.test");
  assert.equal("defaultControlUrl" in onDisk, false);

  // DesktopSettingsService exposes sensitive-key / reserved-meta helpers and emits settings:changed.
  assert.equal(settingsSvc.isSensitiveKey("provider.api_key"), true);
  assert.equal(settingsSvc.isSensitiveKey("ui.appearance"), false);
  assert.throws(() => settingsSvc.assertSafeKey("auth.refresh_token"), SensitiveConfigKeyError);
  assert.throws(() => settingsSvc.assertSafeKey("__config.schema_version"), ReservedConfigMetaKeyError);

  const events: Array<{ prevTheme?: string; nextTheme?: string }> = [];
  bus.on("settings:changed", ({ prev, next }) => {
    events.push({ prevTheme: prev.theme, nextTheme: next.theme });
  });

  settingsSvc.update({ theme: "dark", updateAllowPrerelease: true });
  assert.deepEqual(events, [{ prevTheme: "system", nextTheme: "dark" }]);

  // Reloading in a new SettingsStore sees persisted v1 values cleanly.
  const reloaded = new SettingsStore(file, { controlUrl: "", theme: "system" });
  assert.equal(reloaded.schemaVersion, 1);
  assert.equal(reloaded.get().theme, "dark");
  assert.equal(reloaded.get().updateAllowPrerelease, true);
  assert.equal("__schemaVersion" in reloaded.get(), false);
});

test("SettingsStore downgrade safety preserves __schemaVersion = 99 and unknown future keys on disk without leaking into DesktopSettings", async (t) => {
  const dir = makeTempDir(t, "aa-dsk-cfg-v99-");
  const file = path.join(dir, "desktop-settings.json");

  writeFileSync(
    file,
    JSON.stringify({
      __schemaVersion: 99,
      controlUrl: "https://alpha.example.test",
      theme: "dark",
      locale: "zh-CN",
      futureExperimentalChannel: "canary",
      futureWindowLayout: { split: "horizontal", ratio: 0.65 },
    }),
    "utf8",
  );

  const store = new SettingsStore(file, {
    controlUrl: "",
    theme: "system",
    locale: "zh-CN",
  });

  const runtimeBefore = store.get();
  assert.equal(store.schemaVersion, 99);
  assert.equal(runtimeBefore.theme, "dark");
  assert.equal(runtimeBefore.controlUrl, "https://alpha.example.test");
  // Unknown future keys and __schemaVersion MUST NOT leak into IPC-facing DesktopSettings.
  assert.equal("__schemaVersion" in runtimeBefore, false);
  assert.equal("futureExperimentalChannel" in runtimeBefore, false);
  assert.equal("futureWindowLayout" in runtimeBefore, false);

  // Updating a known field persists atomically while preserving __schemaVersion = 99 & unknown fields.
  const runtimeAfter = store.update({ theme: "light", updateAutoDownload: false });
  assert.equal(runtimeAfter.theme, "light");
  assert.equal(runtimeAfter.updateAutoDownload, false);
  assert.equal("__schemaVersion" in runtimeAfter, false);
  assert.equal("futureExperimentalChannel" in runtimeAfter, false);
  assert.equal("futureWindowLayout" in runtimeAfter, false);

  const persisted = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(persisted.__schemaVersion, 99);
  assert.equal(persisted.theme, "light");
  assert.equal(persisted.updateAutoDownload, false);
  assert.equal(persisted.futureExperimentalChannel, "canary");
  assert.deepEqual(persisted.futureWindowLayout, { split: "horizontal", ratio: 0.65 });

  // Reloading in a fresh store continues preserving v99 & future keys cleanly.
  const reloaded = new SettingsStore(file, { controlUrl: "", theme: "system" });
  assert.equal(reloaded.schemaVersion, 99);
  assert.equal(reloaded.get().theme, "light");
  assert.equal("futureExperimentalChannel" in reloaded.get(), false);
});
