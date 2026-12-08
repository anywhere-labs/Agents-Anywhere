import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { DesktopUpdateState } from "../src/shared/bridge.js";
import {
  DesktopUpdateService,
  parseGenericFeedYaml,
  type AutoUpdaterAdapter,
  type AutoUpdaterProgressInfo,
  type AutoUpdaterUpdateInfo,
} from "../src/main/update-service.js";
import { compareUpdateVersions, isPrereleaseVersion } from "../src/main/update-version.js";

function createMockAutoUpdater(options?: {
  available?: AutoUpdaterUpdateInfo | null;
  failDownloadWith?: Error;
}) {
  const progressListeners = new Set<(info: AutoUpdaterProgressInfo) => void>();
  const downloadedListeners = new Set<(info: AutoUpdaterUpdateInfo) => void>();
  const errorListeners = new Set<(err: Error) => void>();
  const configured: Array<{ feedUrl: string; allowPrerelease: boolean; channel?: string }> = [];
  let downloadCalls = 0;
  let quitAndInstallCalls = 0;

  const adapter: AutoUpdaterAdapter = {
    configure(cfg) {
      configured.push(cfg);
    },
    async checkForUpdates() {
      return options?.available ?? null;
    },
    async downloadUpdate() {
      downloadCalls += 1;
      if (options?.failDownloadWith) {
        for (const l of errorListeners) l(options.failDownloadWith);
        throw options.failDownloadWith;
      }
      for (const l of progressListeners) {
        l({ percent: 50, transferred: 5_000_000, total: 10_000_000, bytesPerSecond: 2_500_000 });
      }
      if (options?.available) {
        for (const l of downloadedListeners) l(options.available);
      }
    },
    quitAndInstall() {
      quitAndInstallCalls += 1;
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
    configured,
    getDownloadCalls: () => downloadCalls,
    getQuitAndInstallCalls: () => quitAndInstallCalls,
  };
}

function fakeResponse(body: string | Uint8Array, init?: { status?: number; contentType?: string; url?: string }): Response {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const res = new Response(stream, {
    status: init?.status ?? 200,
    headers: {
      "content-type": init?.contentType ?? "application/json",
      "content-length": String(bytes.byteLength),
    },
  });
  if (init?.url) {
    Object.defineProperty(res, "url", { value: init.url });
  }
  return res;
}

test("compareUpdateVersions handles SemVer, prereleases, and multi-segment server versions", () => {
  assert.equal(compareUpdateVersions("3.0.0", "3.0.0-alpha.1"), 1);
  assert.equal(compareUpdateVersions("3.0.0-alpha.2", "3.0.0-alpha.1"), 1);
  assert.equal(compareUpdateVersions("3.0.0-alpha.10", "3.0.0-alpha.2"), 1);
  assert.equal(compareUpdateVersions("3.0.0-beta.1", "3.0.0-alpha.9"), 1);
  assert.equal(compareUpdateVersions("3.0.1", "3.0.0"), 1);
  assert.equal(compareUpdateVersions("3.0.0", "3.0.0"), 0);
  assert.equal(compareUpdateVersions("2.1.0", "3.0.0"), -1);
  assert.equal(compareUpdateVersions("not-a-version", "3.0.0"), null);
  assert.equal(isPrereleaseVersion("3.0.0-alpha.1"), true);
  assert.equal(isPrereleaseVersion("3.0.0"), false);
});

test("parseGenericFeedYaml extracts version, path, and releaseDate", () => {
  const yaml = [
    "version: 3.0.0-alpha.2",
    "files:",
    "  - url: AgentsAnywhere-3.0.0-alpha.2-arm64.zip",
    "path: AgentsAnywhere-3.0.0-alpha.2-arm64.zip",
    "releaseDate: '2026-12-07T01:00:00.000Z'",
  ].join("\n");
  assert.deepEqual(parseGenericFeedYaml(yaml), {
    version: "3.0.0-alpha.2",
    path: "AgentsAnywhere-3.0.0-alpha.2-arm64.zip",
    releaseDate: "2026-12-07T01:00:00.000Z",
  });
});

test("seamless auto-update silently downloads on background check and stops connector before quitAndInstall", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-auto-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    available: {
      version: "3.0.0-alpha.2",
      releaseNotes: "Improved Windows file picker & seamless updates.",
      releaseDate: "2026-12-07T01:00:00.000Z",
    },
  });
  const events: string[] = [];
  const states: DesktopUpdateState[] = [];

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-alpha.1",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    config: {
      feedUrl: "https://updates.example.com/v3",
      prereleaseFeedUrl: "https://updates.example.com/v3/prerelease",
    },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    beforeQuitAndInstall: async () => {
      events.push("beforeQuitAndInstall");
    },
    autoUpdater: mock.adapter,
    onState: (s) => states.push(s),
  });
  t.after(() => svc.dispose());

  await svc.check({ manual: false });
  // Auto-download triggers asynchronously right after check detects an update.
  await new Promise((r) => setTimeout(r, 20));

  const ready = svc.getState();
  assert.equal(ready.status, "ready");
  assert.equal(ready.mode, "auto");
  assert.equal(ready.source, "feed");
  assert.equal(ready.latestVersion, "3.0.0-alpha.2");
  assert.equal(ready.dialogOpen, false, "background seamless download should not pop a blocking modal");
  assert.equal(ready.progressPercent, 100);
  assert.equal(mock.getDownloadCalls(), 1);
  assert.equal(mock.configured[0]?.feedUrl, "https://updates.example.com/v3/prerelease");

  await svc.install();
  assert.deepEqual(events, ["beforeQuitAndInstall"]);
  assert.equal(mock.getQuitAndInstallCalls(), 1);
});

test("unsigned macOS Squirrel signature failure degrades cleanly into v2 installer download & open", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-fallback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    available: { version: "3.0.1" },
    failDownloadWith: new Error("Code signature at URL failed to pass validation"),
  });
  const opened: string[] = [];
  const binary = new Uint8Array([0x78, 0x01, 0x02, 0x03, 0x04]);

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://updates.example.com/v3",
      downloadUrls: { darwin: "https://updates.example.com/v3/mac/latest" },
    },
    fetcher: async (url) => {
      if (String(url) === "https://updates.example.com/v3/mac/latest") {
        return fakeResponse(binary, {
          contentType: "application/octet-stream",
          url: "https://updates.example.com/v3/AgentsAnywhere-3.0.1.dmg",
        });
      }
      return fakeResponse("", { status: 404 });
    },
    openInstaller: async (filePath) => {
      opened.push(filePath);
    },
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checked = await svc.check({ manual: true });
  assert.equal(checked.status, "available");
  assert.equal(checked.mode, "auto");

  const afterDownload = await svc.download({ silent: false });
  assert.equal(afterDownload.mode, "installer");
  assert.equal(afterDownload.canAutoInstall, false);
  assert.equal(afterDownload.status, "ready");
  assert.equal(opened.length, 1);
  assert.ok(opened[0]!.endsWith(".dmg"));
});

test("v2-compatible /healthz fallback detects newer server version and honors ignore persistence", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-healthz-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/healthz")) {
      return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.1.0" }));
    }
    return fakeResponse("not found", { status: 404 });
  };

  const persisted: Array<{ autoDownload: boolean; allowPrerelease: boolean }> = [];
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "win32",
    isPackaged: false,
    config: {
      feedUrl: "https://updates.example.com/v3",
      downloadUrls: { win32: "https://updates.example.com/v3/windows/latest" },
    },
    onPersistPreferences: (p) => persisted.push(p),
    fetcher,
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const state = await svc.syncSession("https://v3.agents-anywhere.com");
  assert.equal(state.status, "available");
  assert.equal(state.source, "server");
  assert.equal(state.mode, "installer");
  assert.equal(state.latestVersion, "3.1.0");
  assert.equal(state.ignored, false);

  const ignored = svc.ignore();
  assert.equal(ignored.ignored, true);
  assert.equal(ignored.dialogOpen, false);

  // Subsequent background check respects persisted ignore state.
  const recheckedBg = await svc.check({ manual: false });
  assert.equal(recheckedBg.ignored, true);

  // Explicit manual check surfaces the update again.
  const recheckedManual = await svc.check({ manual: true });
  assert.equal(recheckedManual.ignored, false);
  assert.equal(recheckedManual.dialogOpen, true);

  await svc.setPreferences({ autoDownload: false, allowPrerelease: true });
  assert.deepEqual(persisted.at(-1), { autoDownload: false, allowPrerelease: true });
});

test("check() probes /healthz before checkFeed so server-advertised feedUrl takes effect on the first check", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-order-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const requestedUrls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url === "https://v3.example.test/healthz") {
      return fakeResponse(
        JSON.stringify({
          ok: true,
          status: "ok",
          version: "3.0.0",
          desktop_update_feed_url: "https://cdn.example.test/desktop-v3",
        }),
      );
    }
    if (url === "https://cdn.example.test/desktop-v3/latest-mac.yml") {
      return fakeResponse("version: 3.0.5\npath: AgentsAnywhere-3.0.5.dmg\n");
    }
    return fakeResponse("not found", { status: 404 });
  };

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: false,
    config: {},
    fetcher,
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const state = await svc.syncSession("https://v3.example.test");
  assert.equal(state.status, "available");
  assert.equal(state.source, "feed");
  assert.equal(state.latestVersion, "3.0.5");
  assert.deepEqual(requestedUrls, [
    "https://v3.example.test/healthz",
    "https://cdn.example.test/desktop-v3/latest-mac.yml",
  ]);
});

test("install() invokes onQuitAndInstallFailed rollback when autoUpdater.quitAndInstall throws", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-rollback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({ available: { version: "3.0.2" } });
  const failingAdapter: AutoUpdaterAdapter = {
    ...mock.adapter,
    quitAndInstall() {
      throw new Error("Squirrel helper failed");
    },
  };

  const lifecycle: string[] = [];
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    beforeQuitAndInstall: async () => {
      lifecycle.push("before");
    },
    onQuitAndInstallFailed: async () => {
      lifecycle.push("rollback");
    },
    autoUpdater: failingAdapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.check({ manual: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svc.getState().status, "ready");

  const after = await svc.install();
  assert.equal(after.status, "error");
  assert.equal(after.error, "installFailed");
  assert.deepEqual(lifecycle, ["before", "rollback"]);
});

test("checkNowIfOverdue() immediately checks after OS sleep advances wall clock past periodic due time", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-sleep-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let fakeNow = 10_000_000;
  let feedCalls = 0;
  const fetcher: typeof fetch = async () => {
    feedCalls += 1;
    return fakeResponse("version: 3.0.0\n");
  };

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: false,
    config: {
      feedUrl: "https://updates.example.com/v3",
      startupCheckDelayMs: 0,
      periodicCheckIntervalMs: 4 * 60 * 60 * 1000,
    },
    fetcher,
    openInstaller: async () => undefined,
    onState: () => undefined,
    now: () => fakeNow,
  });
  t.after(() => svc.dispose());

  svc.startBackgroundSchedule();
  // 1 hour later: not overdue yet.
  fakeNow += 60 * 60 * 1000;
  assert.equal(await svc.checkNowIfOverdue(), null);
  assert.equal(feedCalls, 0);

  // 4 more hours later (5 hours total wall clock, simulating laptop sleep): overdue!
  fakeNow += 4 * 60 * 60 * 1000;
  const res = await svc.checkNowIfOverdue();
  assert.ok(res);
  assert.equal(res.status, "upToDate");
  assert.equal(feedCalls, 1);
});

test("cleans stale downloads on startup, ignores stale-version installer cache, and cancels cleanly on factory reset", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-cleanup-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const downloadsDir = path.join(dir, "downloads");
  fs.mkdirSync(downloadsDir, { recursive: true });
  const stalePart = path.join(downloadsDir, "AgentsAnywhere-3.0.0.dmg.part");
  const staleOld = path.join(downloadsDir, "AgentsAnywhere-2.9.0.dmg");
  fs.writeFileSync(stalePart, "partial");
  fs.writeFileSync(staleOld, "old-installer");

  let feedVersion = "3.1.0";
  let downloadRequests = 0;
  let abortedInFlight = false;
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: false,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://updates.example.com/v3",
      downloadUrls: { darwin: "https://updates.example.com/v3/mac/latest" },
    },
    fetcher: async (input, init) => {
      const url = String(input);
      if (url.endsWith("latest-mac.yml")) {
        return fakeResponse(`version: ${feedVersion}\npath: AgentsAnywhere-${feedVersion}.dmg\n`);
      }
      if (url.endsWith(".dmg") || url === "https://updates.example.com/v3/mac/latest") {
        downloadRequests += 1;
        if (downloadRequests === 1) {
          return fakeResponse(new Uint8Array([1, 2, 3, 4]), {
            contentType: "application/octet-stream",
            url: `https://updates.example.com/v3/AgentsAnywhere-${feedVersion}.dmg`,
          });
        }
        // Second download hangs until aborted by cancelForFactoryReset().
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            abortedInFlight = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return fakeResponse("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  // Startup sweeps orphaned files from updates/downloads.
  assert.equal(fs.existsSync(stalePart), false);
  assert.equal(fs.existsSync(staleOld), false);

  await svc.check({ manual: true });
  const downloaded = await svc.download({ silent: true });
  assert.equal(downloaded.status, "ready");
  assert.equal(downloadRequests, 1);

  // When a newer version appears, the cached 3.1.0 installer must NOT be reused.
  feedVersion = "3.2.0";
  const checkedNew = await svc.check({ manual: true });
  assert.equal(checkedNew.status, "available");
  assert.equal(checkedNew.latestVersion, "3.2.0");

  // Start downloading 3.2.0 and cancel via factory reset while in flight.
  const inflight = svc.download({ silent: true });
  await new Promise((r) => setTimeout(r, 10));
  svc.cancelForFactoryReset();
  await inflight;
  assert.equal(abortedInFlight, true);
  assert.equal(svc.getState().status, "idle");
  assert.equal(fs.existsSync(downloadsDir) ? fs.readdirSync(downloadsDir).length : 0, 0);
});
