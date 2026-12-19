import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConnectorSupervisor } from "../src/main/connector-supervisor.js";
import {
  assertSafeResetDirectory,
  executeFactoryReset,
  sanitizeBackupPayload,
} from "../src/main/factory-reset.js";
import { resolveScratchWorkspacesDir } from "../src/main/paths.js";
import { SecureStore, type SecretCipher } from "../src/main/secure-store.js";
import { SettingsStore } from "../src/main/settings-store.js";
import type { FactoryResetProgressEvent } from "../src/shared/bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const CONNECTOR_ROOT =
  (path.basename(DESKTOP_ROOT).endsWith("-alpha") || path.basename(path.resolve(DESKTOP_ROOT, "..")) === "alpha") &&
  existsSync(path.resolve(DESKTOP_ROOT, "..", "connector-alpha"))
    ? path.resolve(DESKTOP_ROOT, "..", "connector-alpha")
    : path.resolve(DESKTOP_ROOT, "..", "connector-v3");
const CONNECTOR_CLI = path.join(CONNECTOR_ROOT, "dist", "src", "cli.js");

function makeMemoryCipher(): SecretCipher {
  return {
    isAvailable: async () => true,
    encrypt: async (plain) => Buffer.from(`sealed:${plain}`, "utf8"),
    decrypt: async (buf) => {
      const text = buf.toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("bad cipher");
      return { result: text.slice("sealed:".length) };
    },
  };
}

test("SecureStore.clearAll and SettingsStore.reset completely remove persisted files and stale tmp artifacts", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-reset-stores-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const secFile = path.join(dir, "secure-store.json");
  const staleSecTmp = path.join(dir, "secure-store.json.99999.tmp");
  const secrets = new SecureStore(secFile, makeMemoryCipher());
  await secrets.set("client_e2e_private_key", "super-secret-privkey");
  await secrets.set("byok_api_key", "sk-live-secret");
  writeFileSync(staleSecTmp, "stale", "utf8");
  assert.equal(existsSync(secFile), true);

  await secrets.clearAll();
  assert.equal(existsSync(secFile), false);
  assert.equal(existsSync(staleSecTmp), false);
  assert.deepEqual(secrets.keys(), []);
  assert.equal(await secrets.get("client_e2e_private_key"), null);

  const setFile = path.join(dir, "desktop-settings.json");
  const staleSetTmp = path.join(dir, "desktop-settings.json.88888.tmp");
  const settings = new SettingsStore(setFile, {
    controlUrl: "",
    theme: "dark",
    locale: "zh-CN",
  });
  settings.update({
    controlUrl: "https://custom.example.com",
    theme: "light",
    locale: "en",
    localOnlyProfiles: ["p1"],
  });
  writeFileSync(staleSetTmp, "stale", "utf8");
  assert.equal(existsSync(setFile), true);

  const restored = settings.reset();
  assert.equal(existsSync(setFile), false);
  assert.equal(existsSync(staleSetTmp), false);
  assert.deepEqual(restored, {
    controlUrl: "",
    theme: "dark",
    locale: "zh-CN",
  });
});

test("sanitizeBackupPayload strips all secrets/keys/tokens recursively while keeping safe metadata", () => {
  const sanitized = sanitizeBackupPayload(
    {
      exportedAt: "2026-12-08T03:00:00.000Z",
      preferences: {
        orchesEnabled: true,
        assistantPrimary: false,
        assistantModel: {
          provider: "openai",
          model: "gpt-5",
          apiKey: "sk-must-not-leak",
        },
        assistantByokModels: [
          { id: "m1", name: "Custom", apiKey: "sk-byok-secret", baseUrl: "https://api.example.com" },
        ],
        assistantMcpServers: [
          { id: "mcp-1", name: "Local", url: "http://127.0.0.1:1234", token: "bearer-secret", enabled: true },
        ],
        nestedSecret: {
          privateKey: "x25519-priv",
          refreshToken: "rt-123",
          device_pub: "pub-123",
          dekB64: "dek-123",
        },
      },
      projects: [{ deviceId: "dev-1", cwd: "/Users/alice/code/my-app", name: "my-app", pinned: true }],
      assistantConversations: [
        {
          id: "c1",
          title: "Chat 1",
          updatedAt: 1700000000000,
          messages: [{ role: "user", content: "hello", accessToken: "tok-leak" }],
        },
      ],
    },
    { controlUrl: "https://aa.example.com", theme: "light", locale: "en" },
  );

  const json = JSON.stringify(sanitized);
  assert.equal(sanitized.excludesSecrets, true);
  assert.equal(json.includes("sk-must-not-leak"), false);
  assert.equal(json.includes("sk-byok-secret"), false);
  assert.equal(json.includes("bearer-secret"), false);
  assert.equal(json.includes("x25519-priv"), false);
  assert.equal(json.includes("rt-123"), false);
  assert.equal(json.includes("pub-123"), false);
  assert.equal(json.includes("dek-123"), false);
  assert.equal(json.includes("tok-leak"), false);

  assert.equal(json.includes("https://aa.example.com"), true);
  assert.equal(json.includes("/Users/alice/code/my-app"), true);
  assert.equal(json.includes("Chat 1"), true);
});

test("assertSafeResetDirectory refuses root, home, empty, and top-level system directories", () => {
  const fakeHome = path.join(os.tmpdir(), "aa-fake-home");
  assert.throws(() => assertSafeResetDirectory("", fakeHome));
  assert.throws(() => assertSafeResetDirectory("   ", fakeHome));
  assert.throws(() => assertSafeResetDirectory(path.parse(fakeHome).root, fakeHome));
  assert.throws(() => assertSafeResetDirectory(fakeHome, fakeHome));
  const safe = assertSafeResetDirectory(path.join(fakeHome, ".agents-anywhere", "connector-v3"), fakeHome);
  assert.ok(safe.endsWith("connector-v3"));
});

test("executeFactoryReset aborts before deleting anything if stopping the local Connector fails", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-reset-abort-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, ".agents-anywhere", "connector-v3");
  const updatesDir = path.join(root, "userData", "updates");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(updatesDir, { recursive: true });
  writeFileSync(path.join(dataDir, "state.db"), "keep-me", "utf8");

  let secretsCleared = false;
  let browserCleared = false;
  let settingsReset = false;
  let restarted = false;

  const res = await executeFactoryReset({
    connectorDataDir: dataDir,
    updatesDir,
    homeDir: root,
    disposeSideBrowser: () => undefined,
    stopConnector: async () => {
      throw new Error("External connector PID 12345 could not be stopped");
    },
    clearSecrets: async () => {
      secretsCleared = true;
    },
    clearBrowserStorage: async () => {
      browserCleared = true;
    },
    resetSettings: () => {
      settingsReset = true;
    },
    restartFresh: async () => {
      restarted = true;
    },
  });

  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /PID 12345/);
  assert.equal(secretsCleared, false);
  assert.equal(browserCleared, false);
  assert.equal(settingsReset, false);
  assert.equal(restarted, false);
  assert.equal(readFileSync(path.join(dataDir, "state.db"), "utf8"), "keep-me");
});

test("executeFactoryReset stops a real Connector, wipes dataDir + scratch + updates + stores, preserves user project code, and reboots with fresh machine_id", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-reset-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dataDir = path.join(root, ".agents-anywhere", "connector-v3");
  const scratchDir = resolveScratchWorkspacesDir(dataDir);
  const userProjectDir = path.join(root, "code", "my-important-repo");
  const userDataDir = path.join(root, "userData");
  const updatesDir = path.join(userDataDir, "updates");

  mkdirSync(scratchDir, { recursive: true });
  mkdirSync(userProjectDir, { recursive: true });
  mkdirSync(updatesDir, { recursive: true });
  writeFileSync(path.join(scratchDir, "temp-chat.txt"), "scratch", "utf8");
  writeFileSync(path.join(userProjectDir, "README.md"), "DO NOT DELETE", "utf8");
  writeFileSync(path.join(updatesDir, "installer.dmg"), "cached-installer", "utf8");

  const secrets = new SecureStore(path.join(userDataDir, "secure-store.json"), makeMemoryCipher());
  await secrets.set("client_e2e_private_key", "old-priv-key");

  const settings = new SettingsStore(path.join(userDataDir, "desktop-settings.json"), {
    controlUrl: "",
    theme: "dark",
    locale: "zh-CN",
  });
  settings.update({ controlUrl: "https://old.example.com", theme: "light", locale: "en" });

  const supervisor = new ConnectorSupervisor({
    entry: CONNECTOR_CLI,
    execPath: process.execPath,
    dataDir,
    env: () => ({ ...process.env }),
    autoRestart: false,
  });
  t.after(async () => {
    await supervisor.stop().catch(() => undefined);
  });

  const boot1 = await supervisor.start();
  assert.equal(boot1.ownership, "managed");
  assert.ok(boot1.localConnection?.deviceId);
  const oldDeviceId = boot1.localConnection.deviceId;
  assert.equal(existsSync(path.join(dataDir, "state.db")), true);
  mkdirSync(path.join(dataDir, "logs"), { recursive: true });
  writeFileSync(path.join(dataDir, "logs", "old.ndjson"), "{\"msg\":\"old\"}\n", "utf8");

  const progress: FactoryResetProgressEvent[] = [];
  let browserCleared = false;

  const result = await executeFactoryReset({
    connectorDataDir: dataDir,
    updatesDir,
    homeDir: root,
    disposeSideBrowser: () => undefined,
    stopConnector: () => supervisor.stopForFactoryReset(),
    clearSecrets: () => secrets.clearAll(),
    clearBrowserStorage: async () => {
      browserCleared = true;
    },
    resetSettings: () => {
      settings.reset();
    },
    restartFresh: async () => {
      await supervisor.start();
    },
    onProgress: (ev) => progress.push(ev),
  });

  assert.equal(result.ok, true);
  assert.equal(browserCleared, true);
  assert.equal(existsSync(scratchDir), false, "scratch workspaces must be wiped");
  assert.equal(existsSync(updatesDir), false, "cached updates must be wiped");
  assert.equal(existsSync(path.join(userDataDir, "secure-store.json")), false);
  assert.equal(existsSync(path.join(userDataDir, "desktop-settings.json")), false);
  assert.equal(readFileSync(path.join(userProjectDir, "README.md"), "utf8"), "DO NOT DELETE");
  assert.equal(settings.get().controlUrl, "");

  // Freshly rebooted Connector has a brand-new local device_id (new machine_id), no old logs, and offline unauthenticated state.
  const boot2 = supervisor.getState();
  assert.equal(boot2.ownership, "managed");
  assert.ok(boot2.localConnection?.deviceId);
  assert.notEqual(boot2.localConnection.deviceId, oldDeviceId);
  assert.equal(existsSync(path.join(dataDir, "logs", "old.ndjson")), false);
  assert.equal(boot2.status?.logged_in, false);

  assert.deepEqual(
    progress.map((p) => p.step),
    [
      "stopping_services",
      "clearing_secrets",
      "clearing_browser_data",
      "clearing_connector_data",
      "restarting",
      "restarting",
    ],
  );
  assert.equal(progress.at(-1)?.status, "done");
  assert.equal(progress.at(-1)?.percent, 100);
});
