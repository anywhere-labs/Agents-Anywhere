import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SettingsStore } from "../src/main/settings-store.js";
import {
  applyOsLoginItem,
  hasSilentLaunchArg,
  HIDDEN_LAUNCH_ARG,
  isLoginItemSupported,
  readOsLoginItemState,
  shouldShowWindowOnSecondInstance,
  shouldStartSilently,
  type LoginItemApi,
} from "../src/main/startup-launch.js";

test("hasSilentLaunchArg recognizes --hidden, --silent, and --background flags", () => {
  assert.equal(hasSilentLaunchArg(["/app/Agents Anywhere"]), false);
  assert.equal(hasSilentLaunchArg(["/app/Agents Anywhere", "--hidden"]), true);
  assert.equal(hasSilentLaunchArg(["/app/Agents Anywhere", "--silent"]), true);
  assert.equal(hasSilentLaunchArg(["/app/Agents Anywhere", "--background"]), true);
  assert.equal(hasSilentLaunchArg(["/app/Agents Anywhere", "--hidden=true"]), false);
});

test("shouldStartSilently handles flags, deep links, and macOS login-item launches", () => {
  // Normal launch opens window.
  assert.equal(
    shouldStartSilently({
      argv: ["/app/Agents Anywhere"],
      deepLink: null,
      wasOpenedAtLogin: false,
      silentLaunch: true,
    }),
    false,
  );
  // Explicit --hidden / --silent / --background starts silently.
  assert.equal(
    shouldStartSilently({
      argv: ["/app/Agents Anywhere", "--hidden"],
      deepLink: null,
      wasOpenedAtLogin: false,
      silentLaunch: false,
    }),
    true,
  );
  // Deep link always overrides silent flag or login-item launch.
  assert.equal(
    shouldStartSilently({
      argv: ["/app/Agents Anywhere", "--hidden"],
      deepLink: "/settings",
      wasOpenedAtLogin: true,
      silentLaunch: true,
    }),
    false,
  );
  // macOS login item respects silentLaunch preference.
  assert.equal(
    shouldStartSilently({
      argv: ["/app/Agents Anywhere"],
      deepLink: null,
      wasOpenedAtLogin: true,
      silentLaunch: true,
    }),
    true,
  );
  assert.equal(
    shouldStartSilently({
      argv: ["/app/Agents Anywhere"],
      deepLink: null,
      wasOpenedAtLogin: true,
      silentLaunch: false,
    }),
    false,
  );
});

test("shouldShowWindowOnSecondInstance stays quiet for silent invocations without deep links", () => {
  assert.equal(shouldShowWindowOnSecondInstance(["/app/Agents Anywhere"], null), true);
  assert.equal(shouldShowWindowOnSecondInstance(["/app/Agents Anywhere", "--hidden"], null), false);
  assert.equal(shouldShowWindowOnSecondInstance(["/app/Agents Anywhere", "--background"], null), false);
  assert.equal(shouldShowWindowOnSecondInstance(["/app/Agents Anywhere", "--hidden"], "/settings"), true);
});

test("applyOsLoginItem and readOsLoginItemState handle darwin, win32, linux, and unpackaged dev builds", () => {
  assert.equal(isLoginItemSupported("darwin"), true);
  assert.equal(isLoginItemSupported("win32"), true);
  assert.equal(isLoginItemSupported("linux"), false);

  const calls: Array<{ openAtLogin?: boolean; path?: string; args?: string[] }> = [];
  const fakeApi: LoginItemApi = {
    getLoginItemSettings: (opts) =>
      opts?.path
        ? { openAtLogin: false, executableWillLaunchAtLogin: true }
        : { openAtLogin: true, wasOpenedAtLogin: true, status: "enabled" },
    setLoginItemSettings: (s) => {
      calls.push(s);
    },
  };

  // Unpackaged dev build never writes OS login items or overrides stored preference.
  assert.equal(
    applyOsLoginItem(fakeApi, {
      platform: "darwin",
      isPackaged: false,
      execPath: "/Electron.app/Contents/MacOS/Electron",
      openAtLogin: true,
      silentLaunch: true,
    }),
    false,
  );
  assert.equal(calls.length, 0);
  assert.deepEqual(
    readOsLoginItemState(fakeApi, {
      platform: "darwin",
      isPackaged: false,
      execPath: "/Electron.app/Contents/MacOS/Electron",
    }),
    { supported: true, effectiveOpenAtLogin: null, wasOpenedAtLogin: false, requiresApproval: false },
  );

  // Linux reports unsupported.
  assert.deepEqual(
    readOsLoginItemState(fakeApi, {
      platform: "linux",
      isPackaged: true,
      execPath: "/usr/bin/agents-anywhere",
    }),
    { supported: false, effectiveOpenAtLogin: null, wasOpenedAtLogin: false, requiresApproval: false },
  );

  // Packaged macOS: registers openAtLogin and surfaces wasOpenedAtLogin / requires-approval.
  assert.equal(
    applyOsLoginItem(fakeApi, {
      platform: "darwin",
      isPackaged: true,
      execPath: "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
      openAtLogin: true,
      silentLaunch: true,
    }),
    true,
  );
  assert.deepEqual(calls, [{ openAtLogin: true }]);
  assert.deepEqual(
    readOsLoginItemState(fakeApi, {
      platform: "darwin",
      isPackaged: true,
      execPath: "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
    }),
    { supported: true, effectiveOpenAtLogin: true, wasOpenedAtLogin: true, requiresApproval: false },
  );

  const approvalApi: Pick<LoginItemApi, "getLoginItemSettings"> = {
    getLoginItemSettings: () => ({ openAtLogin: false, wasOpenedAtLogin: false, status: "requires-approval" }),
  };
  assert.deepEqual(
    readOsLoginItemState(approvalApi, {
      platform: "darwin",
      isPackaged: true,
      execPath: "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
    }),
    { supported: true, effectiveOpenAtLogin: true, wasOpenedAtLogin: false, requiresApproval: true },
  );

  // Packaged Windows: registers --hidden when silentLaunch=true, clears both variants on disable.
  calls.length = 0;
  const winExec = "C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe";
  applyOsLoginItem(fakeApi, {
    platform: "win32",
    isPackaged: true,
    execPath: winExec,
    openAtLogin: true,
    silentLaunch: true,
  });
  applyOsLoginItem(fakeApi, {
    platform: "win32",
    isPackaged: true,
    execPath: winExec,
    openAtLogin: true,
    silentLaunch: false,
  });
  applyOsLoginItem(fakeApi, {
    platform: "win32",
    isPackaged: true,
    execPath: winExec,
    openAtLogin: false,
    silentLaunch: true,
  });
  assert.deepEqual(calls, [
    { openAtLogin: true, path: winExec, args: [HIDDEN_LAUNCH_ARG] },
    { openAtLogin: true, path: winExec, args: [] },
    { openAtLogin: false, path: winExec, args: [HIDDEN_LAUNCH_ARG] },
    { openAtLogin: false, path: winExec, args: [] },
  ]);
  assert.deepEqual(
    readOsLoginItemState(fakeApi, {
      platform: "win32",
      isPackaged: true,
      execPath: winExec,
    }),
    { supported: true, effectiveOpenAtLogin: true, wasOpenedAtLogin: false, requiresApproval: false },
  );
});

test("SettingsStore persists openAtLogin and silentLaunch and strips runtime-only flags", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-desktop-startup-settings-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "desktop-settings.json");

  const store = new SettingsStore(file, {
    controlUrl: "https://api.example.test",
    openAtLogin: false,
    silentLaunch: true,
  });
  assert.equal(store.get().openAtLogin, false);
  assert.equal(store.get().silentLaunch, true);

  store.update({
    openAtLogin: true,
    silentLaunch: false,
    loginItemSupported: true,
    loginItemRequiresApproval: true,
  });

  const persisted = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  assert.equal(persisted.openAtLogin, true);
  assert.equal(persisted.silentLaunch, false);
  assert.equal("loginItemSupported" in persisted, false);
  assert.equal("loginItemRequiresApproval" in persisted, false);

  const reloaded = new SettingsStore(file, {
    controlUrl: "https://api.example.test",
    openAtLogin: false,
    silentLaunch: true,
  });
  assert.equal(reloaded.get().openAtLogin, true);
  assert.equal(reloaded.get().silentLaunch, false);

  const reset = reloaded.reset();
  assert.equal(reset.openAtLogin, false);
  assert.equal(reset.silentLaunch, true);
});
