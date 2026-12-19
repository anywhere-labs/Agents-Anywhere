import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MacKeychainNoticeGate } from "../src/main/keychain-notice.js";
import { SecureStore, SecureStoreError, type SecretCipher } from "../src/main/secure-store.js";
import { SettingsStore } from "../src/main/settings-store.js";
import type { DesktopKeychainNoticeState } from "../src/shared/bridge.js";

function createControllableCipher(opts: { failDecrypt?: boolean } = {}) {
  let encryptCalls = 0;
  let decryptCalls = 0;
  let releaseOp: (() => void) | null = null;
  let holdNextOp = false;

  const cipher: SecretCipher = {
    isAvailable: async () => true,
    encrypt: async (plain: string) => {
      encryptCalls += 1;
      if (holdNextOp) {
        holdNextOp = false;
        await new Promise<void>((resolve) => {
          releaseOp = resolve;
        });
      }
      return Buffer.from(`sealed:${plain}`, "utf8");
    },
    decrypt: async (buf: Buffer) => {
      decryptCalls += 1;
      if (holdNextOp) {
        holdNextOp = false;
        await new Promise<void>((resolve) => {
          releaseOp = resolve;
        });
      }
      if (opts.failDecrypt) {
        throw new Error("User canceled keychain prompt");
      }
      return { result: buf.toString("utf8").replace(/^sealed:/u, ""), shouldReEncrypt: false };
    },
  };

  return {
    cipher,
    encryptCalls: () => encryptCalls,
    decryptCalls: () => decryptCalls,
    holdNext: () => {
      holdNextOp = true;
    },
    releaseHeld: () => {
      const fn = releaseOp;
      releaseOp = null;
      fn?.();
    },
  };
}

test("MacKeychainNoticeGate prompts once before first macOS keychain read/write, deduplicates concurrent ops, and persists only on success", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-kc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsFile = path.join(dir, "settings.json");
  const secretFile = path.join(dir, "secure-store.json");
  const settings = new SettingsStore(settingsFile, { controlUrl: "" });

  const states: DesktopKeychainNoticeState[] = [];
  let fallbackCalls = 0;
  const gate = new MacKeychainNoticeGate({
    platform: "darwin",
    isPersistedAcknowledged: () => settings.get().keychainNoticeAcknowledged === true,
    persistAcknowledged: () => settings.update({ keychainNoticeAcknowledged: true }),
    canPromptRenderer: () => true,
    showNativeFallback: async () => {
      fallbackCalls += 1;
    },
    onStateChange: (s) => states.push(s),
  });

  const ctrl = createControllableCipher();
  const store = new SecureStore(secretFile, ctrl.cipher, gate);

  // available(), missing get(), and delete() never trigger the keychain notice.
  assert.equal(await store.available(), true);
  assert.equal(await store.get("missing-key"), null);
  await store.delete("missing-key");
  assert.deepEqual(states, []);
  assert.equal(gate.getState(), "idle");

  // First real write pauses BEFORE invoking cipher.encrypt.
  ctrl.holdNext();
  const p1 = store.set("k1", "secret-1");
  const p2 = store.set("k2", "secret-2");
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(gate.getState(), "prompting");
  assert.deepEqual(states, ["prompting"]);
  assert.equal(ctrl.encryptCalls(), 0, "must not touch macOS Keychain before user acknowledges");

  // Acknowledging moves to "authorizing" while safeStorage runs, then back to "idle" after completion.
  gate.acknowledge();
  assert.equal(gate.getState(), "authorizing");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctrl.encryptCalls(), 1);
  assert.equal(settings.get().keychainNoticeAcknowledged, undefined);

  ctrl.releaseHeld();
  await Promise.all([p1, p2]);

  assert.equal(gate.getState(), "idle");
  assert.deepEqual(states, ["prompting", "authorizing", "idle"]);
  assert.equal(settings.get().keychainNoticeAcknowledged, true);
  assert.equal(fallbackCalls, 0);

  // New session loading persisted settings never prompts again.
  const reloadedSettings = new SettingsStore(settingsFile, { controlUrl: "" });
  assert.equal(reloadedSettings.get().keychainNoticeAcknowledged, true);
  const nextStates: DesktopKeychainNoticeState[] = [];
  const nextGate = new MacKeychainNoticeGate({
    platform: "darwin",
    isPersistedAcknowledged: () => reloadedSettings.get().keychainNoticeAcknowledged === true,
    persistAcknowledged: () => reloadedSettings.update({ keychainNoticeAcknowledged: true }),
    canPromptRenderer: () => true,
    showNativeFallback: async () => {
      fallbackCalls += 1;
    },
    onStateChange: (s) => nextStates.push(s),
  });
  const reloadedStore = new SecureStore(secretFile, ctrl.cipher, nextGate);
  assert.equal(await reloadedStore.get("k1"), "secret-1");
  assert.deepEqual(nextStates, []);

  // Factory reset clears persisted flag and resets session gate.
  reloadedSettings.reset();
  assert.equal(reloadedSettings.get().keychainNoticeAcknowledged, undefined);
  nextGate.reset();
  const afterReset = reloadedStore.get("k1");
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(nextGate.getState(), "prompting");
  nextGate.acknowledge();
  assert.equal(await afterReset, "secret-1");
});

test("MacKeychainNoticeGate does not persist acknowledgment on Keychain denial, handles cancel, native fallback, and non-darwin no-op", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-kc-deny-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secretFile = path.join(dir, "secure-store.json");

  // Seed one encrypted key first using an unguarded store.
  const seed = new SecureStore(secretFile, createControllableCipher().cipher);
  await seed.set("client.key", "priv-abc");

  // 1. User clicks Deny in macOS Keychain: modal still closes cleanly ("idle") and flag stays unpersisted.
  let persisted = false;
  const denyStates: DesktopKeychainNoticeState[] = [];
  const denyGate = new MacKeychainNoticeGate({
    platform: "darwin",
    isPersistedAcknowledged: () => persisted,
    persistAcknowledged: () => {
      persisted = true;
    },
    canPromptRenderer: () => true,
    showNativeFallback: async () => undefined,
    onStateChange: (s) => denyStates.push(s),
  });
  const denyStore = new SecureStore(secretFile, createControllableCipher({ failDecrypt: true }).cipher, denyGate);

  const readPromise = denyStore.get("client.key");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(denyGate.getState(), "prompting");
  denyGate.acknowledge();
  await assert.rejects(
    () => readPromise,
    (err: unknown) => err instanceof SecureStoreError && err.code === "keychain_decrypt_failed",
  );
  assert.equal(denyGate.getState(), "idle", "dialog must close cleanly even when macOS denies access");
  assert.equal(persisted, false, "denied Keychain access must not persist acknowledgment");
  assert.deepEqual(denyStates, ["prompting", "authorizing", "idle"]);

  // Second read in the same session does NOT spam a second dialog.
  await assert.rejects(() => denyStore.get("client.key"), SecureStoreError);
  assert.deepEqual(denyStates, ["prompting", "authorizing", "idle"]);

  // 2. Canceling while prompting unblocks waiting callers cleanly without marking acknowledged.
  const cancelGate = new MacKeychainNoticeGate({
    platform: "darwin",
    isPersistedAcknowledged: () => false,
    persistAcknowledged: () => undefined,
    canPromptRenderer: () => true,
    showNativeFallback: async () => undefined,
  });
  const cancelStore = new SecureStore(secretFile, createControllableCipher().cipher, cancelGate);
  const canceledRead = cancelStore.get("client.key");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cancelGate.getState(), "prompting");
  cancelGate.cancel("window closed");
  await assert.rejects(() => canceledRead, SecureStoreError);
  assert.equal(cancelGate.getState(), "idle");

  // Reopening still prompts because cancel() does not mark acknowledgedThisSession.
  const retryRead = cancelStore.get("client.key");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cancelGate.getState(), "prompting");
  cancelGate.acknowledge();
  assert.equal(await retryRead, "priv-abc");

  // 3. Native fallback when renderer window is not available.
  let nativePromptCount = 0;
  const fallbackGate = new MacKeychainNoticeGate({
    platform: "darwin",
    isPersistedAcknowledged: () => false,
    persistAcknowledged: () => undefined,
    canPromptRenderer: () => false,
    showNativeFallback: async () => {
      nativePromptCount += 1;
    },
  });
  const fallbackStore = new SecureStore(secretFile, createControllableCipher().cipher, fallbackGate);
  assert.equal(await fallbackStore.get("client.key"), "priv-abc");
  assert.equal(nativePromptCount, 1);

  // 4. Non-darwin platforms are complete no-ops.
  let winPromptCount = 0;
  const winGate = new MacKeychainNoticeGate({
    platform: "win32",
    isPersistedAcknowledged: () => false,
    persistAcknowledged: () => {
      winPromptCount += 1;
    },
    canPromptRenderer: () => true,
    showNativeFallback: async () => {
      winPromptCount += 1;
    },
    onStateChange: () => {
      winPromptCount += 1;
    },
  });
  const winStore = new SecureStore(secretFile, createControllableCipher().cipher, winGate);
  assert.equal(await winStore.get("client.key"), "priv-abc");
  assert.equal(winPromptCount, 0);
  assert.equal(winGate.getState(), "idle");
});
