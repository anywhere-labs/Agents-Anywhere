import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { DesktopUpdateState } from "../src/shared/bridge.js";
import {
  DesktopUpdateService,
  parseGenericFeedYaml,
  parseGitHubReleasesAtom,
  type AutoUpdaterAdapter,
  type AutoUpdaterFeedConfig,
  type AutoUpdaterProgressInfo,
  type AutoUpdaterUpdateInfo,
} from "../src/main/update-service.js";
import { htmlToMarkdown } from "../src/main/release-notes.js";
import { compareUpdateVersions, isPrereleaseVersion, prereleaseChannelOf } from "../src/main/update-version.js";

function createMockAutoUpdater(options?: {
  available?: AutoUpdaterUpdateInfo | null;
  checkByProvider?: (cfg: AutoUpdaterFeedConfig) => Promise<AutoUpdaterUpdateInfo | null>;
  failDownloadWith?: Error;
}) {
  const progressListeners = new Set<(info: AutoUpdaterProgressInfo) => void>();
  const downloadedListeners = new Set<(info: AutoUpdaterUpdateInfo) => void>();
  const errorListeners = new Set<(err: Error) => void>();
  const configured: AutoUpdaterFeedConfig[] = [];
  let lastConfigured: AutoUpdaterFeedConfig | null = null;
  let lastAvailable: AutoUpdaterUpdateInfo | null = options?.available ?? null;
  let downloadCalls = 0;
  let quitAndInstallCalls = 0;
  const quitAndInstallOptions: Array<{ silent?: boolean } | undefined> = [];

  const adapter: AutoUpdaterAdapter = {
    configure(cfg) {
      configured.push(cfg);
      lastConfigured = cfg;
    },
    async checkForUpdates() {
      if (options?.checkByProvider && lastConfigured) {
        lastAvailable = await options.checkByProvider(lastConfigured);
        return lastAvailable;
      }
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
      if (lastAvailable) {
        for (const l of downloadedListeners) l(lastAvailable);
      }
    },
    quitAndInstall(opts) {
      quitAndInstallCalls += 1;
      quitAndInstallOptions.push(opts);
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
    quitAndInstallOptions,
  };
}

function fakeResponse(
  body: string | Uint8Array,
  init?: { status?: number; contentType?: string; url?: string; headers?: Record<string, string> },
): Response {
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
      ...(init?.headers ?? {}),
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
  assert.equal(mock.configured[0]?.provider, "generic");
  assert.equal(
    mock.configured[0]?.provider === "generic" ? mock.configured[0].feedUrl : null,
    "https://updates.example.com/v3/prerelease",
  );

  await svc.install();
  assert.deepEqual(events, ["beforeQuitAndInstall"]);
  assert.equal(mock.getQuitAndInstallCalls(), 1);
});

test("code signature verification failure fails closed and NEVER downgrades to unverified installer download", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-sig-fail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    available: { version: "3.0.1" },
    failDownloadWith: new Error("Code signature at URL failed to pass validation"),
  });
  let installerDownloads = 0;
  let opened = 0;

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://updates.example.com/v3",
      downloadUrls: { darwin: "https://updates.example.com/v3/mac/latest" },
    },
    fetcher: async () => {
      installerDownloads += 1;
      return fakeResponse(new Uint8Array([1, 2, 3]), { contentType: "application/octet-stream" });
    },
    openInstaller: async () => {
      opened += 1;
    },
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checked = await svc.check({ manual: true });
  assert.equal(checked.status, "available");
  assert.equal(checked.mode, "auto");

  const afterDownload = await svc.download({ silent: false });
  assert.equal(afterDownload.status, "error");
  assert.equal(afterDownload.error, "downloadFailed");
  assert.equal(afterDownload.mode, "auto");
  assert.equal(afterDownload.canAutoInstall, true);
  assert.equal(installerDownloads, 0, "signature failure must never download an unverified installer");
  assert.equal(opened, 0, "signature failure must never open an installer");
});

test("macOS read-only volume error on a built-in official update degrades cleanly to the official DMG installer", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-ro-fallback-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    available: { version: "3.0.1" },
    failDownloadWith: new Error("Cannot update while running on a read-only volume (App Translocation)"),
  });
  const opened: string[] = [];
  const binary = new Uint8Array([0x78, 0x01, 0x02, 0x03, 0x04]);

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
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
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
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

test("official server completely ignores non-official /healthz feed and download URL overrides", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-official-ignore-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    checkByProvider: async (cfg) => {
      assert.equal(cfg.provider, "generic");
      assert.equal(cfg.feedUrl, "https://www.agents-anywhere.com/api/download/v3/update");
      return { version: "3.0.5", releaseNotes: "Official update" };
    },
  });
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      downloadUrls: { darwin: "https://www.agents-anywhere.com/api/download/v3/mac/latest" },
    },
    fetcher: async (input) => {
      if (String(input) === "https://v3.agents-anywhere.com/api/control/healthz") {
        return fakeResponse(
          JSON.stringify({
            ok: true,
            status: "ok",
            version: "3.0.0",
            desktop_update_feed_url: "https://evil.example.test/hijack-feed",
            desktop_download_urls: { darwin: "https://evil.example.test/hijack.dmg" },
          }),
        );
      }
      return fakeResponse("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.syncSession("https://v3.agents-anywhere.com/api/control");
  await new Promise((r) => setTimeout(r, 20));
  const state = svc.getState();
  assert.equal(state.status, "ready");
  assert.equal(state.isUnofficialUpdate, false);
  assert.equal(state.unofficialServerOrigin, null);
  assert.equal(state.updateSourceOrigin, "https://www.agents-anywhere.com");
  assert.equal(mock.getDownloadCalls(), 1, "official auto-download stays seamless");
});

test("self-hosted server without custom update URLs continues using built-in official feed with auto-download", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-selfhost-official-feed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    checkByProvider: async (cfg) => {
      assert.equal(cfg.provider, "generic");
      assert.equal(cfg.feedUrl, "https://www.agents-anywhere.com/api/download/v3/update");
      return { version: "3.0.5" };
    },
  });
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
    },
    fetcher: async (input) => {
      if (String(input) === "https://selfhost.corp.test/api/control/healthz") {
        return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
      }
      return fakeResponse("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.syncSession("https://selfhost.corp.test/api/control");
  await new Promise((r) => setTimeout(r, 20));
  const state = svc.getState();
  assert.equal(state.status, "ready");
  assert.equal(state.unofficialServerOrigin, "https://selfhost.corp.test");
  assert.equal(state.isUnofficialUpdate, false);
  assert.equal(state.updateSourceOrigin, "https://www.agents-anywhere.com");
  assert.equal(mock.getDownloadCalls(), 1);
});

test("unofficial server custom update feed disables auto-download & silent remote updates until explicitly trusted", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-unofficial-trust-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    checkByProvider: async (cfg) => {
      assert.equal(cfg.provider, "generic");
      assert.equal(cfg.feedUrl, "https://cdn.corp.test/desktop-v3");
      return { version: "3.0.5", releaseNotes: "Self-hosted internal build" };
    },
  });
  const persistedTrusted: string[][] = [];
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    onPersistTrustedUpdateOrigins: (origins) => persistedTrusted.push(origins),
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
    },
    fetcher: async (input) => {
      if (String(input) === "https://selfhost.corp.test/healthz") {
        return fakeResponse(
          JSON.stringify({
            ok: true,
            status: "ok",
            version: "3.0.0",
            desktop_update_feed_url: "https://cdn.corp.test/desktop-v3",
          }),
        );
      }
      return fakeResponse("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  // 1. Discovered on first check, marked unofficial, auto-download blocked by default.
  const state = await svc.syncSession("https://selfhost.corp.test");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(state.status, "available");
  assert.equal(state.source, "feed");
  assert.equal(state.latestVersion, "3.0.5");
  assert.equal(state.unofficialServerOrigin, "https://selfhost.corp.test");
  assert.equal(state.unofficialAutoDownloadTrusted, false);
  assert.equal(state.isUnofficialUpdate, true);
  assert.equal(state.updateSourceOrigin, "https://cdn.corp.test");
  assert.equal(mock.configured[0]?.autoInstallOnAppQuit, false);
  assert.equal(mock.getDownloadCalls(), 0, "untrusted unofficial feed must NOT auto-download");

  // 2. Remote silent startRemoteUpdate() must be refused while untrusted.
  const remoteStart = await svc.startRemoteUpdate();
  assert.equal(remoteStart.status, "error");
  assert.equal(remoteStart.error, "downloadFailed");
  assert.equal(mock.getDownloadCalls(), 0);

  // 3. Explicit local download({ silent: false }) works, but silent remote install is still blocked.
  const manualDownloaded = await svc.download({ silent: false });
  assert.equal(manualDownloaded.status, "ready");
  assert.equal(mock.getDownloadCalls(), 1);

  const blockedSilentInstall = await svc.install({ silent: true });
  assert.equal(blockedSilentInstall.status, "error");
  assert.equal(blockedSilentInstall.error, "installFailed");
  assert.equal(mock.getQuitAndInstallCalls(), 0);

  // 4. Explicitly trusting the unofficial origin persists it and enables auto-download & silent install.
  const trustedState = await svc.setPreferences({
    trustUnofficialOrigin: { origin: "https://selfhost.corp.test", trusted: true },
  });
  assert.equal(trustedState.unofficialAutoDownloadTrusted, true);
  assert.deepEqual(persistedTrusted.at(-1), ["https://selfhost.corp.test"]);
  assert.equal(trustedState.autoDownload, true, "global official autoDownload stays intact");

  const recheckedReady = await svc.check({ manual: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(recheckedReady.status === "available" || svc.getState().status === "ready", true);
  assert.equal(svc.getState().status, "ready");
  await svc.install({ silent: true });
  assert.equal(mock.getQuitAndInstallCalls(), 1);

  // 5. Revoking trust removes the origin without touching global autoDownload; factory reset wipes state.
  const untrustedState = await svc.setPreferences({
    trustUnofficialOrigin: { origin: "https://selfhost.corp.test", trusted: false },
  });
  assert.equal(untrustedState.unofficialAutoDownloadTrusted, false);
  assert.equal(untrustedState.autoDownload, true);
  assert.deepEqual(persistedTrusted.at(-1), []);

  svc.cancelForFactoryReset();
  const afterReset = svc.getState();
  assert.equal(afterReset.unofficialServerOrigin, null);
  assert.equal(afterReset.unofficialAutoDownloadTrusted, false);
  assert.equal(afterReset.isUnofficialUpdate, false);
  assert.equal(afterReset.updateSourceOrigin, null);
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

test("primary generic feed 404 falls back cleanly to GitHub Releases in packaged autoUpdater mode", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-gh-auto-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    checkByProvider: async (cfg) => {
      if (cfg.provider !== "github") {
        throw new Error("HttpError: 404 Not Found");
      }
      return {
        version: "3.0.0-beta.5",
        tag: "v3.0.0-beta.5",
        releaseNotes: "Beta 5 fixes.",
        files: [
          { url: "AgentsAnywhere-3.0.0-beta.5-mac-universal.zip" },
          { url: "AgentsAnywhere-3.0.0-beta.5-mac-universal.dmg" },
        ],
      };
    },
  });

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.4",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      prereleaseFeedUrl: "https://www.agents-anywhere.com/api/download/v3/update/prerelease",
      github: { owner: "anywhere-labs", repo: "Agents-Anywhere" },
    },
    fetcher: async (input) => {
      if (String(input).endsWith("/healthz")) {
        return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
      }
      return fakeResponse("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.syncSession("https://v3.agents-anywhere.com/api/control");
  const state = svc.getState();
  assert.equal(state.status, "available");
  assert.equal(state.mode, "auto");
  assert.equal(state.latestVersion, "3.0.0-beta.5");
  assert.equal(mock.configured.length, 2);
  assert.equal(mock.configured[0]?.provider, "generic");
  assert.equal(mock.configured[1]?.provider, "github");
});

test("primary feed failure is NOT swallowed as fake upToDate when /healthz only returns matching serverVersion", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-no-swallow-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.4",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      prereleaseFeedUrl: "https://www.agents-anywhere.com/api/download/v3/update/prerelease",
    },
    fetcher: async (input) => {
      if (String(input).endsWith("/healthz")) {
        return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
      }
      return fakeResponse('{"error":"Not found"}', { status: 404 });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const state = await svc.syncSession("https://v3.agents-anywhere.com/api/control");
  assert.equal(state.status, "error");
  assert.equal(state.error, "checkFailed");
  assert.match(state.errorDetail ?? "", /404/);
});

test("unpackaged GitHub Releases Atom fallback resolves beta-mac.yml and prefers .dmg installer", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-gh-atom-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(prereleaseChannelOf("3.0.0-beta.4"), "beta");
  assert.equal(prereleaseChannelOf("3.0.0"), null);

  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.5"/>
    <updated>2026-12-12T00:00:00Z</updated>
    <content type="html">&lt;p&gt;Fix updater &amp;amp; scrolling&lt;/p&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v2.2.0"/>
    <updated>2026-11-15T00:00:00Z</updated>
  </entry>
</feed>`;
  assert.equal(parseGitHubReleasesAtom(atomXml).length, 2);

  const requestedUrls: string[] = [];
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.4",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: false,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      github: { owner: "anywhere-labs", repo: "Agents-Anywhere" },
    },
    fetcher: async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "https://www.agents-anywhere.com/api/download/v3/update/beta-mac.yml") {
        return fakeResponse("not found", { status: 404 });
      }
      if (url === "https://github.com/anywhere-labs/Agents-Anywhere/releases.atom") {
        return fakeResponse(atomXml, { contentType: "application/atom+xml" });
      }
      if (
        url ===
        "https://github.com/anywhere-labs/Agents-Anywhere/releases/download/v3.0.0-beta.5/beta-mac.yml"
      ) {
        return fakeResponse(
          [
            "version: 3.0.0-beta.5",
            "files:",
            "  - url: AgentsAnywhere-3.0.0-beta.5-mac-universal.zip",
            "  - url: AgentsAnywhere-3.0.0-beta.5-mac-universal.dmg",
            "path: AgentsAnywhere-3.0.0-beta.5-mac-universal.zip",
            "releaseDate: '2026-12-12T00:00:00.000Z'",
          ].join("\n"),
          { contentType: "text/yaml" },
        );
      }
      return fakeResponse("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checked = await svc.check({ manual: true });
  assert.equal(checked.status, "available");
  assert.equal(checked.latestVersion, "3.0.0-beta.5");
  assert.equal(checked.releaseNotes, "Fix updater & scrolling");
  assert.ok(requestedUrls.includes("https://www.agents-anywhere.com/api/download/v3/update/beta-mac.yml"));
  assert.ok(requestedUrls.includes("https://github.com/anywhere-labs/Agents-Anywhere/releases.atom"));
});

test("stable channel treats X-AA-Update-Status: no-release and older GitHub v2 tag missing latest-mac.yml as upToDate", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-stable-empty-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 1: Primary generic feed explicitly signals no v3 stable release yet.
  const svcGeneric = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.4",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: false,
    initialAllowPrerelease: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      github: { owner: "anywhere-labs", repo: "Agents-Anywhere" },
    },
    fetcher: async () =>
      fakeResponse('{"error":"no_stable_v3_release"}', {
        status: 404,
        headers: { "x-aa-update-status": "no-release" },
      }),
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svcGeneric.dispose());
  assert.equal((await svcGeneric.check({ manual: true })).status, "upToDate");

  // Case 2: Packaged GitHub fallback sees v2.2.0 missing latest-mac.yml (< 3.0.0-beta.4).
  const mock = createMockAutoUpdater({
    checkByProvider: async (cfg) => {
      if (cfg.provider !== "github") {
        throw new Error("HttpError: 404 Not Found");
      }
      const err = new Error(
        "Cannot find latest-mac.yml in the latest release artifacts (https://github.com/anywhere-labs/Agents-Anywhere/releases/download/v2.2.0/latest-mac.yml): HttpError: 404",
      ) as Error & { code?: string };
      err.code = "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";
      throw err;
    },
  });
  const svcGithub = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.4",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    initialAllowPrerelease: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      github: { owner: "anywhere-labs", repo: "Agents-Anywhere" },
    },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svcGithub.dispose());
  assert.equal((await svcGithub.check({ manual: true })).status, "upToDate");
});

test("manual check upgrades in-flight background check dialogOpen and preserves already-ready state", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-manual-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let releaseCheck!: () => void;
  const checkGate = new Promise<void>((resolve) => {
    releaseCheck = resolve;
  });
  let checkCount = 0;

  const mock = createMockAutoUpdater({
    checkByProvider: async () => {
      checkCount += 1;
      if (checkCount === 1) await checkGate;
      return { version: "3.0.0-beta.5", releaseNotes: "Ready update" };
    },
  });

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.4",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: {
      feedUrl: "https://updates.example.com/v3",
      prereleaseFeedUrl: "https://updates.example.com/v3/prerelease",
    },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  // Start background check, then trigger manual check while it is still in flight.
  const bg = svc.check({ manual: false });
  const manual = svc.check({ manual: true });
  releaseCheck();
  await Promise.all([bg, manual]);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(svc.getState().status, "ready");
  assert.equal(svc.getState().dialogOpen, true, "manual check during in-flight bg check should open dialog");
  assert.equal(mock.getDownloadCalls(), 1);

  // Manual re-check finding the same already-downloaded version must preserve `ready` without re-downloading.
  svc.closeDialog();
  const rechecked = await svc.check({ manual: true });
  assert.equal(rechecked.status, "ready");
  assert.equal(rechecked.dialogOpen, true);
  assert.equal(mock.getDownloadCalls(), 1);
});

test("htmlToMarkdown converts real GitHub Releases Atom HTML (headings, links, tables, code blocks inside lists) into clean Markdown", () => {
  const atomEscaped = [
    "&lt;h2&gt;What&#39;s Changed&lt;/h2&gt;",
    "&lt;h3&gt;Connector &amp;amp; Orches CLI (&lt;code&gt;aa-connector&lt;/code&gt;)&lt;/h3&gt;",
    "&lt;ul&gt;",
    "&lt;li&gt;&lt;strong&gt;Fix Windows update&lt;/strong&gt; by &lt;a href=&quot;https://github.com/t4wefan&quot;&gt;@t4wefan&lt;/a&gt; in &lt;a href=&quot;https://github.com/anywhere-labs/Agents-Anywhere/pull/1080&quot;&gt;#1080&lt;/a&gt;&lt;/li&gt;",
    "&lt;li&gt;&lt;strong&gt;Install CLI&lt;/strong&gt;:",
    "&lt;div class=&quot;highlight highlight-source-shell&quot;&gt;&lt;pre&gt;npm install -g @agents-anywhere/connector@beta&lt;/pre&gt;&lt;/div&gt;",
    "&lt;/li&gt;",
    "&lt;/ul&gt;",
    "&lt;table&gt;&lt;thead&gt;&lt;tr&gt;&lt;th&gt;Component&lt;/th&gt;&lt;th&gt;Version&lt;/th&gt;&lt;/tr&gt;&lt;/thead&gt;",
    "&lt;tbody&gt;&lt;tr&gt;&lt;td&gt;Desktop v3&lt;/td&gt;&lt;td&gt;&lt;code&gt;3.0.0-beta.7&lt;/code&gt;&lt;/td&gt;&lt;/tr&gt;&lt;/tbody&gt;&lt;/table&gt;",
  ].join("\n");

  const md = htmlToMarkdown(atomEscaped);
  assert.ok(md);
  assert.ok(md.includes("## What's Changed"));
  assert.ok(md.includes("### Connector & Orches CLI (`aa-connector`)"));
  assert.ok(
    md.includes(
      "- **Fix Windows update** by [@t4wefan](https://github.com/t4wefan) in [#1080](https://github.com/anywhere-labs/Agents-Anywhere/pull/1080)",
    ),
  );
  // Fenced code block inside <li> stays on its own indented lines so GFM parses it properly.
  assert.ok(md.includes("- **Install CLI**:\n\n  ```shell\n  npm install -g @agents-anywhere/connector@beta\n  ```"));
  // Table becomes clean GFM Markdown table.
  assert.ok(md.includes("| Component | Version |\n| --- | --- |\n| Desktop v3 | `3.0.0-beta.7` |"));
  // Zero leaked raw HTML tags.
  assert.doesNotMatch(md, /<\/?(?:h[1-6]|ul|li|p|div|pre|code|table|tr|td|th|strong|a)\b/i);

  // Plain Markdown passes through untouched; empty / placeholder returns null.
  assert.equal(htmlToMarkdown("## Already Markdown\n- item `a < b`"), "## Already Markdown\n- item `a < b`");
  assert.equal(htmlToMarkdown("No content."), null);
});

test("Windows auto-update install() invokes silent NSIS quitAndInstall(true, true) for seamless restart-to-update", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-win-silent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    available: {
      version: "3.0.0-beta.8",
      releaseNotes: "<h2>Highlights</h2><ul><li>Seamless Windows update</li></ul>",
    },
  });

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.7",
    serverVersion: "3.0.0",
    platform: "win32",
    isPackaged: true,
    initialAutoDownload: true,
    config: {
      feedUrl: "https://updates.example.com/v3",
      prereleaseFeedUrl: "https://updates.example.com/v3/prerelease",
    },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.check({ manual: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svc.getState().status, "ready");
  // Release notes returned as HTML from GitHub provider are normalized into Markdown.
  assert.equal(svc.getState().releaseNotes, "## Highlights\n\n- Seamless Windows update");

  // Even default interactive `install()` (without `{ silent: true }`) passes `{ silent: true }` on win32.
  await svc.install();
  assert.deepEqual(mock.quitAndInstallOptions, [{ silent: true }]);
});
