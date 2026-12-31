import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { DEFAULT_DESKTOP_CHANNEL, getDesktopChannelProfile } from "../src/main/channel.js";
import { isCompatibleConnectorVersion } from "../src/main/connector-supervisor.js";
import { deepLinkFromArgv, deepLinkRoute } from "../src/main/deep-link.js";
import { resolveTrayIconPath } from "../src/main/paths.js";
import { ProfileReplaceError, profileWriteNotice } from "../src/main/profile-write.js";
import {
  createElectronKeychainCipher,
  SecureStore,
  SecureStoreError,
  type SecretCipher,
} from "../src/main/secure-store.js";
import { normalizeControlUrl, SettingsStore } from "../src/main/settings-store.js";
import { parseEnvOutput } from "../src/main/shell-env.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");

test("EXDEV preserves both stores, cleans only our temp and allows a later save", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-save-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "settings.json");
  const secure = path.join(dir, "secure.json");
  const settings = new SettingsStore(file, { controlUrl: "" });
  const { cipher } = makeMemoryCipher();
  const secrets = new SecureStore(secure, cipher);
  const other = "secure.json.other.tmp";
  fs.writeFileSync(path.join(dir, other), "other");
  const snapshot = () => fs.readdirSync(dir).sort().map((name) => [name, readFileSync(path.join(dir, name), "utf8")]);
  for (const existing of [false, true]) {
    const before = snapshot();
    const rename = t.mock.method(fs, "renameSync", () => {
      throw Object.assign(new Error("private path"), { code: "EXDEV" });
    });
    assert.throws(() => settings.update({ theme: "dark" }), ProfileReplaceError);
    await assert.rejects(secrets.set("key", "new"), ProfileReplaceError);
    rename.mock.restore();
    assert.deepEqual(snapshot(), before);
    assert.equal(settings.get().theme, existing ? "light" : undefined);
    assert.equal(await secrets.get("key"), existing ? "old" : null);
    settings.update({ theme: "light" });
    await secrets.set("key", "old");
  }
  settings.update({ theme: "dark" });
  await secrets.set("key", "new");
  assert.equal(new SettingsStore(file, { controlUrl: "" }).get().theme, "dark");
  assert.equal(await new SecureStore(secure, cipher).get("key"), "new");
});

test("profile warning coalesces concurrent failures and re-arms after a dialog failure", async () => {
  let count = 0;
  const warn = profileWriteNotice(async () => {
    count++;
    if (count === 1) throw new Error("dialog unavailable");
  });
  warn(Object.assign(new Error(), { code: "EXDEV" }));
  await tick();
  assert.equal(count, 0);
  warn(new ProfileReplaceError());
  warn(new ProfileReplaceError());
  await tick();
  assert.equal(count, 1);
  warn(new ProfileReplaceError());
  await tick();
  assert.equal(count, 2);
});

function makeMemoryCipher(opts: { available?: boolean; reEncrypt?: boolean } = {}): {
  cipher: SecretCipher;
  encryptCalls: () => number;
} {
  let calls = 0;
  let reEncryptOnce = opts.reEncrypt ?? false;
  return {
    encryptCalls: () => calls,
    cipher: {
      isAvailable: async () => opts.available ?? true,
      encrypt: async (plain: string) => {
        calls += 1;
        return Buffer.from(`sealed:${plain}`, "utf8");
      },
      decrypt: async (buf: Buffer) => {
        const text = buf.toString("utf8");
        if (!text.startsWith("sealed:")) throw new Error("bad cipher");
        const shouldReEncrypt = reEncryptOnce;
        reEncryptOnce = false;
        return { result: text.slice("sealed:".length), shouldReEncrypt };
      },
    },
  };
}

test("SecureStore encrypts atomically with 0600 mode, re-encrypts on rotation, and refuses Linux basic_text", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-sec-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "secure-store.json");

  const { cipher, encryptCalls } = makeMemoryCipher({ reEncrypt: true });
  const store = new SecureStore(file, cipher);
  assert.equal(await store.available(), true);

  await Promise.all([
    store.set("e2e.private_key", "priv-val-1"),
    store.set("tokens.managed", "tok-val-2"),
  ]);

  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  const onDisk = readFileSync(file, "utf8");
  assert.equal(onDisk.includes("priv-val-1"), false, "plaintext must never appear on disk");

  // Reload from disk and verify shouldReEncrypt triggers re-encryption.
  const reloaded = new SecureStore(file, cipher);
  const callsBefore = encryptCalls();
  assert.equal(await reloaded.get("e2e.private_key"), "priv-val-1");
  assert.equal(encryptCalls(), callsBefore + 1);
  assert.equal(await reloaded.get("tokens.managed"), "tok-val-2");

  await reloaded.delete("tokens.managed");
  assert.equal(await reloaded.get("tokens.managed"), null);
  await assert.rejects(() => reloaded.set("", "x"), SecureStoreError);

  // Decrypt failures must throw SecureStoreError (never return null and trick caller into wiping pairings).
  const badDecryptStore = new SecureStore(file, {
    isAvailable: async () => true,
    encrypt: async (p) => Buffer.from(p),
    decrypt: async () => {
      throw new Error("keychain locked");
    },
  });
  await assert.rejects(
    () => badDecryptStore.get("e2e.private_key"),
    (err: unknown) => err instanceof SecureStoreError && err.code === "keychain_decrypt_failed",
  );

  // Linux basic_text backend must be refused (spec §2).
  const linuxBasicCipher = createElectronKeychainCipher(
    {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "basic_text",
      encryptString: (s) => Buffer.from(s),
      decryptString: (b) => b.toString(),
    },
    "linux",
  );
  const linuxStore = new SecureStore(path.join(dir, "linux.json"), linuxBasicCipher);
  assert.equal(await linuxStore.available(), false);
  await assert.rejects(() => linuxStore.set("k", "v"), SecureStoreError);
});

test("SettingsStore normalizes URLs and allows clearing to empty string", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-set-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SettingsStore(path.join(dir, "settings.json"), { controlUrl: "" });
  assert.deepEqual(store.get(), { controlUrl: "" });
  assert.equal(normalizeControlUrl("https://aa.example.test///"), "https://aa.example.test");
  assert.equal(normalizeControlUrl("  "), "");
  assert.throws(() => normalizeControlUrl("ftp://bad.test"), /http\(s\)/);

  store.update({
    controlUrl: "https://aa.example.test/",
    theme: "light",
    locale: "en",
    localOnlyProfiles: ["prof-1", "prof-1"],
    trustedUpdateOrigins: [
      "https://selfhost.example.test/api/control",
      "https://SELFHOST.EXAMPLE.TEST/",
      "ftp://invalid.test",
      "https://user:pass@bad.test",
    ],
    defaultControlUrl: "https://spoofed.example.test",
    windowBounds: { x: 100, y: 80, width: 1280, height: 800, maximized: false },
  });
  const reloaded = new SettingsStore(path.join(dir, "settings.json"), { controlUrl: "" });
  assert.equal(reloaded.get().controlUrl, "https://aa.example.test");
  assert.equal(reloaded.get().theme, "light");
  assert.equal(reloaded.get().locale, "en");
  assert.deepEqual(reloaded.get().localOnlyProfiles, ["prof-1"]);
  assert.deepEqual(reloaded.get().trustedUpdateOrigins, ["https://selfhost.example.test"]);
  assert.equal(reloaded.get().defaultControlUrl, undefined, "runtime-only defaultControlUrl must never persist");
  assert.deepEqual(reloaded.get().windowBounds, { x: 100, y: 80, width: 1280, height: 800, maximized: false });

  // Factory reset clears trustedUpdateOrigins cleanly.
  const resetDefaults = reloaded.reset();
  assert.equal(resetDefaults.trustedUpdateOrigins, undefined);
});

test("deepLinkRoute, parseEnvOutput, and version compatibility helpers", () => {
  const scheme = getDesktopChannelProfile(DEFAULT_DESKTOP_CHANNEL).deepLinkScheme;
  assert.equal(
    deepLinkRoute(`${scheme}://oauth/tokens/callback?code=abc&state=1`),
    "/oauth/tokens/callback?code=abc&state=1",
  );
  assert.equal(
    deepLinkRoute(
      `${scheme}://auth/desktop-login?server=https%3A%2F%2Fv3.example.test%2Fapi%2Fcontrol&user_id=u1&token=aaml_12345678901234567890`,
    ),
    "/auth/desktop-login?server=https%3A%2F%2Fv3.example.test%2Fapi%2Fcontrol&user_id=u1&token=aaml_12345678901234567890",
  );
  assert.equal(deepLinkRoute(`${scheme}://groups/rm_test`), "/groups/rm_test");
  assert.equal(deepLinkFromArgv(["app", "aa://groups/rm_12"]), "/groups/rm_12");
  assert.equal(deepLinkRoute("aa://groups/accept?token=abc"), "/groups/accept?token=abc");
  assert.equal(deepLinkFromArgv(["app", "aa:///groups/rm_12"]), "/groups/rm_12");
  assert.equal(deepLinkRoute("aa:///groups/accept?token=abc"), "/groups/accept?token=abc");
  assert.equal(deepLinkRoute("aa:////groups/rm_12"), null);
  assert.equal(deepLinkRoute("aa:///groups/%2e%2e/settings"), null);
  assert.equal(deepLinkRoute("aa://groups/%2e%2e/settings"), null);
  assert.equal(deepLinkRoute("aa://settings"), null);
  assert.equal(deepLinkRoute(`${scheme}://settings#encryption`), "/settings#encryption");
  assert.equal(deepLinkRoute(`${scheme}://claim?code=K7M2-9P4X`), "/claim?code=K7M2-9P4X");
  assert.equal(deepLinkRoute(`${scheme}://orches`), "/orches");
  assert.equal(deepLinkRoute(`${scheme}://orches/conv-1`), "/orches/conv-1");
  assert.equal(deepLinkRoute(`${scheme}://sessions/dev-1/ses-2`), "/sessions/dev-1/ses-2");
  assert.equal(deepLinkRoute(`${scheme}://devices/dev-1`), "/devices/dev-1");
  assert.equal(deepLinkRoute(`${scheme}://new?device=dev-1&agent=codex`), "/new?device=dev-1&agent=codex");
  assert.equal(
    deepLinkRoute(`${scheme}://new?device=dev-1&cwd=/Users/alice/c++`),
    "/new?device=dev-1&cwd=%2FUsers%2Falice%2Fc%2B%2B",
  );
  assert.equal(deepLinkRoute(`${scheme}://drive?path=%2FExports`), "/drive?path=%2FExports");
  assert.equal(deepLinkRoute(`${scheme}://help/agents/codex`), "/help/agents/codex");
  assert.equal(deepLinkRoute(`${scheme}://help/a/b/c`), null);
  assert.equal(deepLinkRoute(`${scheme}://help/-x`), null);
  assert.equal(deepLinkRoute(`${scheme}://help/${"a".repeat(65)}`), null);
  assert.equal(deepLinkRoute(`${scheme}://sessions/dev-1/%2e%2e`), null);
  assert.equal(deepLinkRoute(`${scheme}://sessions/dev-1/../settings`), null);
  assert.equal(deepLinkRoute(`${scheme}://new?cwd=%0A/etc`), null);
  assert.equal(deepLinkRoute("https://evil.test/settings"), null);
  assert.equal(deepLinkRoute(`${scheme}://unknown/route`), null);
  assert.equal(deepLinkRoute(`${scheme}://devices/..`), null);
  assert.equal(
    deepLinkFromArgv(["electron", ".", `${scheme}://settings`]),
    "/settings",
  );

  const env = parseEnvOutput("motd banner\n__AA_DESKTOP_ENV__PATH=/opt/bin:/usr/bin\0FOO=bar=baz\0");
  assert.equal(env.PATH, "/opt/bin:/usr/bin");
  assert.equal(env.FOO, "bar=baz");

  assert.equal(isCompatibleConnectorVersion("3.0.0-alpha.1", "3.0.0-alpha.1"), true);
  assert.equal(isCompatibleConnectorVersion("3.0.0-beta.5", "3.0.0-beta.5"), true);
  assert.equal(isCompatibleConnectorVersion("3.0.0-beta.3", "3.0.0-beta.5"), false);
  assert.equal(isCompatibleConnectorVersion("3.0.0-beta.5", "3.0.0"), false);
  assert.equal(isCompatibleConnectorVersion("3.0.4", "3.0.0-alpha.1"), true);
  assert.equal(isCompatibleConnectorVersion("3.0.1", "3.0.5"), true);
  assert.equal(isCompatibleConnectorVersion("3.1.0", "3.0.0-alpha.1"), false);
  assert.equal(isCompatibleConnectorVersion("2.2.0", "3.0.0-alpha.1"), false);
});

test("resolveTrayIconPath uses browser favicon (>_) across macOS, Windows, and Linux", () => {
  const macTray = resolveTrayIconPath(DESKTOP_ROOT, { platform: "darwin" });
  assert.equal(path.basename(macTray), "trayTemplate.png");
  assert.equal(existsSync(macTray), true, "trayTemplate.png must exist");
  assert.equal(
    existsSync(path.join(path.dirname(macTray), "trayTemplate@2x.png")),
    true,
    "trayTemplate@2x.png must exist for Retina menu bars",
  );
  const winDark = resolveTrayIconPath(DESKTOP_ROOT, { platform: "win32", dark: true });
  assert.equal(path.basename(winDark), "tray-dark.png");
  assert.equal(existsSync(winDark), true, "tray-dark.png must exist for dark Windows taskbars");

  const winLight = resolveTrayIconPath(DESKTOP_ROOT, { platform: "win32", dark: false });
  assert.equal(path.basename(winLight), "tray-light.png");
  assert.equal(existsSync(winLight), true, "tray-light.png must exist for light Windows taskbars");

  // Windows tray icons must match the browser favicon PNGs byte-for-byte.
  const webRoot =
    (path.basename(DESKTOP_ROOT).endsWith("-alpha") || path.basename(path.resolve(DESKTOP_ROOT, "..")) === "alpha") &&
    existsSync(path.resolve(DESKTOP_ROOT, "..", "web-alpha"))
      ? path.resolve(DESKTOP_ROOT, "..", "web-alpha")
      : path.resolve(DESKTOP_ROOT, "..", "web-v3");
  const webPublic = path.join(webRoot, "public");
  assert.deepEqual(
    readFileSync(winDark),
    readFileSync(path.join(webPublic, "favicon-dark-mode.png")),
  );
  assert.deepEqual(
    readFileSync(winLight),
    readFileSync(path.join(webPublic, "favicon-light-mode.png")),
  );
});
