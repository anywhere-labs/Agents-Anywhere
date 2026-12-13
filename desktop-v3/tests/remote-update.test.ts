import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  DesktopUpdateService,
  toDeviceRemoteUpdateState,
  type AutoUpdaterAdapter,
  type AutoUpdaterProgressInfo,
  type AutoUpdaterUpdateInfo,
} from "../src/main/update-service.js";
import type { DesktopUpdateState } from "../src/shared/bridge.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeAutoUpdater() {
  const progressListeners = new Set<(info: AutoUpdaterProgressInfo) => void>();
  const downloadedListeners = new Set<(info: AutoUpdaterUpdateInfo) => void>();
  const errorListeners = new Set<(err: Error) => void>();
  let downloadSignal: AbortSignal | undefined;
  let resolveDownload: (() => void) | null = null;
  let rejectDownload: ((err: Error) => void) | null = null;
  const quitCalls: Array<{ silent?: boolean }> = [];

  const adapter: AutoUpdaterAdapter = {
    configure() {},
    async checkForUpdates() {
      return {
        version: "3.0.0-beta.6",
        releaseNotes: "Remote update test release",
        releaseDate: "2026-12-13T00:00:00Z",
      };
    },
    downloadUpdate(signal) {
      downloadSignal = signal;
      return new Promise<void>((resolve, reject) => {
        resolveDownload = resolve;
        rejectDownload = reject;
        signal?.addEventListener(
          "abort",
          () => reject(new Error("Download cancelled")),
          { once: true },
        );
      });
    },
    quitAndInstall(opts) {
      quitCalls.push({ ...(opts ?? {}) });
    },
    onDownloadProgress(listener) {
      progressListeners.add(listener);
      return () => progressListeners.delete(listener);
    },
    onUpdateDownloaded(listener) {
      downloadedListeners.add(listener);
      return () => downloadedListeners.delete(listener);
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
  };

  return {
    adapter,
    quitCalls,
    getDownloadSignal: () => downloadSignal,
    emitProgress(info: AutoUpdaterProgressInfo) {
      for (const l of progressListeners) l(info);
    },
    finishDownload() {
      for (const l of downloadedListeners) {
        l({ version: "3.0.0-beta.6", releaseNotes: "Remote update test release" });
      }
      resolveDownload?.();
    },
    failDownload(err: Error) {
      rejectDownload?.(err);
    },
  };
}

test("DesktopUpdateService remote flow: startRemoteUpdate checks+downloads silently, cancel aborts Track 1, and silent install passes silent=true", async () => {
  const dir = makeTempDir("aa-dsk-remote-upd-");
  const fake = createFakeAutoUpdater();
  const states: DesktopUpdateState[] = [];
  let beforeQuitCalled = 0;

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.5",
    serverVersion: "3.0.0-beta.5",
    platform: "win32",
    isPackaged: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    initialAutoDownload: false,
    initialAllowPrerelease: true,
    fetcher: async () => new Response("not used", { status: 404 }),
    openInstaller: async () => {},
    beforeQuitAndInstall: async () => {
      beforeQuitCalled += 1;
    },
    autoUpdater: fake.adapter,
    onState: (s) => states.push(s),
  });

  try {
    // 1. startRemoteUpdate checks silently (dialogOpen stays false) and starts download
    const startPromise = svc.startRemoteUpdate();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(svc.getState().status, "downloading");
    assert.equal(svc.getState().dialogOpen, false, "remote update must not pop a dialog on the remote desktop");
    assert.equal(svc.getState().latestVersion, "3.0.0-beta.6");

    fake.emitProgress({ percent: 35, transferred: 35_000_000, total: 100_000_000, bytesPerSecond: 4_000_000 });
    const mappedDownloading = toDeviceRemoteUpdateState(svc.getState());
    assert.equal(mappedDownloading.supported, true);
    assert.equal(mappedDownloading.can_auto_install, true);
    assert.equal(mappedDownloading.status, "downloading");
    assert.equal(mappedDownloading.progress_percent, 35);
    assert.equal(mappedDownloading.downloaded_bytes, 35_000_000);

    // 2. Cancel aborts Track 1 signal and returns cleanly to available
    const cancelled = svc.cancel();
    assert.equal(cancelled.status, "available");
    assert.equal(cancelled.progressPercent, null);
    assert.equal(fake.getDownloadSignal()?.aborted, true);
    await startPromise;

    // 3. Re-start download -> finishes to ready -> remote install passes { silent: true }
    const secondDownload = svc.startRemoteUpdate();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(svc.getState().status, "downloading");
    fake.finishDownload();
    await secondDownload;
    assert.equal(svc.getState().status, "ready");

    await svc.install({ silent: true });
    assert.equal(beforeQuitCalled, 1);
    assert.deepEqual(fake.quitCalls, [{ silent: true }]);
  } finally {
    svc.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("DesktopUpdateService refuses interactive installer launch when install({ silent: true }) is called on unsigned/installer-only build", async () => {
  const dir = makeTempDir("aa-dsk-remote-unsigned-");
  let openInstallerCalled = 0;

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.5",
    serverVersion: "3.0.0-beta.5",
    platform: "darwin",
    isPackaged: false,
    config: { feedUrl: "https://updates.example.com/v3" },
    initialAutoDownload: false,
    initialAllowPrerelease: true,
    fetcher: async (url) => {
      const s = String(url);
      if (s.endsWith(".yml")) {
        return new Response(
          "version: 3.0.0-beta.6\npath: app-3.0.0-beta.6.dmg\n",
          { status: 200 },
        );
      }
      return new Response(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "14",
        },
      });
    },
    openInstaller: async () => {
      openInstallerCalled += 1;
    },
    autoUpdater: null,
    onState: () => {},
  });

  try {
    const state = await svc.startRemoteUpdate();
    assert.equal(state.status, "ready");
    assert.equal(state.canAutoInstall, false);
    assert.equal(openInstallerCalled, 0, "remote download must not auto-open DMG");

    const afterInstall = await svc.install({ silent: true });
    assert.equal(openInstallerCalled, 0, "remote silent install must refuse opening interactive DMG");
    assert.equal(afterInstall.status, "error");
    assert.equal(afterInstall.error, "installFailed");
  } finally {
    svc.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
