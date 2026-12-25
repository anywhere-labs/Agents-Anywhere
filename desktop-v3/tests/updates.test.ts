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
  holdDownload?: boolean;
  onQuitAndInstall?: (opts?: { silent?: boolean }) => void;
}) {
  const progressListeners = new Set<(info: AutoUpdaterProgressInfo) => void>();
  const downloadedListeners = new Set<(info: AutoUpdaterUpdateInfo) => void>();
  const errorListeners = new Set<(err: Error) => void>();
  const configured: AutoUpdaterFeedConfig[] = [];
  let lastConfigured: AutoUpdaterFeedConfig | null = null;
  let lastAvailable: AutoUpdaterUpdateInfo | null = options?.available ?? null;
  let downloadCalls = 0;
  let quitAndInstallCalls = 0;
  let resolveHeldDownload: (() => void) | null = null;
  let rejectHeldDownload: ((err: Error) => void) | null = null;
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
    async downloadUpdate(signal) {
      downloadCalls += 1;
      if (options?.failDownloadWith) {
        for (const l of errorListeners) l(options.failDownloadWith);
        throw options.failDownloadWith;
      }
      if (options?.holdDownload) {
        await new Promise<void>((resolve, reject) => {
          resolveHeldDownload = resolve;
          rejectHeldDownload = reject;
          signal?.addEventListener(
            "abort",
            () => reject(new Error("Download cancelled")),
            { once: true },
          );
        });
        return;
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
      options?.onQuitAndInstall?.(opts);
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
    emitProgress(info: AutoUpdaterProgressInfo) {
      for (const l of progressListeners) l(info);
    },
    emitDownloaded(info: AutoUpdaterUpdateInfo) {
      for (const l of downloadedListeners) l(info);
    },
    emitError(err: Error) {
      for (const l of errorListeners) l(err);
    },
    resolveDownload() {
      resolveHeldDownload?.();
      resolveHeldDownload = null;
      rejectHeldDownload = null;
    },
    rejectDownload(err: Error) {
      rejectHeldDownload?.(err);
      resolveHeldDownload = null;
      rejectHeldDownload = null;
    },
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

test("P1-11(a): async error emitted after quitAndInstall() returns revokes installing and invokes rollback once", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p1-11a-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({ available: { version: "3.0.2" } });
  let beforeCount = 0;
  let rollbackCount = 0;

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    beforeQuitAndInstall: async () => {
      beforeCount += 1;
    },
    onQuitAndInstallFailed: async () => {
      rollbackCount += 1;
      await new Promise((r) => setTimeout(r, 10));
    },
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.check({ manual: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svc.getState().status, "ready");

  // `quitAndInstall()` returns normally (no sync throw), leaving state in `installing`.
  const afterInstallCall = await svc.install();
  assert.equal(afterInstallCall.status, "installing");
  assert.equal(beforeCount, 1);
  assert.equal(rollbackCount, 0);

  // Squirrel / NSIS subsequently emits async `error` events.
  mock.emitError(new Error("Squirrel helper failed asynchronously"));
  mock.emitError(new Error("Duplicate async failure during rollback"));
  await new Promise((r) => setTimeout(r, 30));
  mock.emitError(new Error("Trailing async failure after rollback"));
  await new Promise((r) => setTimeout(r, 10));

  const failedState = svc.getState();
  assert.equal(failedState.status, "error");
  assert.equal(failedState.error, "installFailed");
  assert.equal(failedState.errorDetail, "Squirrel helper failed asynchronously");
  assert.equal(rollbackCount, 1, "onQuitAndInstallFailed must fire exactly once per install attempt");

  // Also verify sync emitError + sync throw inside quitAndInstall() stays idempotent (1 rollback).
  let syncRollbackCount = 0;
  const syncMock = createMockAutoUpdater({
    available: { version: "3.0.3" },
    onQuitAndInstall: () => {
      const err = new Error("Sync emit + throw failure");
      syncMock.emitError(err);
      throw err;
    },
  });
  const svc2 = new DesktopUpdateService({
    directory: path.join(dir, "sync"),
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    onQuitAndInstallFailed: async () => {
      syncRollbackCount += 1;
    },
    autoUpdater: syncMock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc2.dispose());

  await svc2.check({ manual: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svc2.getState().status, "ready");

  const syncAfter = await svc2.install();
  assert.equal(syncAfter.status, "error");
  assert.equal(syncAfter.error, "installFailed");
  assert.equal(syncRollbackCount, 1, "sync onError + sync throw must not double-invoke rollback");
});

test("P1-11(b): async signature error emitted after ready revokes ready and fails closed without manual fallback", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p1-11b-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({ available: { version: "3.0.2" } });
  let installerDownloads = 0;
  let opened = 0;
  let beforeQuitCalls = 0;
  let rollbackCalls = 0;

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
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
    beforeQuitAndInstall: async () => {
      beforeQuitCalls += 1;
    },
    onQuitAndInstallFailed: async () => {
      rollbackCalls += 1;
    },
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.check({ manual: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svc.getState().status, "ready");

  // Async signature verification failure arrives after download entered `ready`.
  mock.emitError(new Error("Code signature at URL failed to pass validation"));
  await new Promise((r) => setTimeout(r, 10));

  const state = svc.getState();
  assert.equal(state.status, "error");
  assert.equal(state.error, "downloadFailed");
  assert.match(state.errorDetail ?? "", /signature/i);
  assert.equal(state.mode, "auto", "signature error must NEVER downgrade to manual installer mode");
  assert.equal(state.canAutoInstall, true);
  assert.equal(installerDownloads, 0, "signature error must NEVER download an unverified manual installer");
  assert.equal(opened, 0);
  assert.equal(rollbackCalls, 0);

  // Subsequent install() must refuse because `ready` was revoked.
  const installAttempt = await svc.install();
  assert.equal(installAttempt.status, "error");
  assert.equal(beforeQuitCalls, 0);
  assert.equal(mock.getQuitAndInstallCalls(), 0);
});

test("P1-12(A): legacy /healthz server.version fallback obeys allowPrerelease=false and stays upToDate", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p1-12a-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.11",
    serverVersion: "3.0.0-beta.11",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    arch: "arm64",
    isPackaged: false,
    initialAllowPrerelease: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      downloadUrls: { darwin: "https://www.agents-anywhere.com/api/download/v3/mac/latest" },
    },
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
        // Legacy /healthz payload without `desktop_latest_version`, advertising a newer beta server.
        return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0-beta.12" }));
      }
      return fakeResponse('{"error":"no_release"}', {
        status: 404,
        headers: { "x-aa-update-status": "no-release" },
      });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const stableState = await svc.syncSession("https://v3.agents-anywhere.com/api/control");
  assert.equal(stableState.status, "upToDate", "beta server.version must NOT surface when allowPrerelease=false");
  assert.equal(stableState.latestVersion, "3.0.0-beta.11");

  // Enabling prereleases allows the exact same beta server.version to surface cleanly.
  const betaState = await svc.setPreferences({ allowPrerelease: true });
  assert.equal(betaState.status, "available");
  assert.equal(betaState.source, "server");
  assert.equal(betaState.latestVersion, "3.0.0-beta.12");
});

test("P1-12(B): atomic candidate never mixes Control beta.12 version with older Feed beta.11 DMG URL", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p1-12b-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const downloadedUrls: string[] = [];
  const staleFeedYaml = [
    "version: 3.0.0-beta.11",
    "files:",
    "  - url: AgentsAnywhere-3.0.0-beta.11-mac-x64.dmg",
    "  - url: AgentsAnywhere-3.0.0-beta.11-mac-arm64.dmg",
    "path: AgentsAnywhere-3.0.0-beta.11-mac-x64.zip",
  ].join("\n");

  const makeService = (subdir: string, currentVersion: string, includeControlDownloadUrl: boolean) =>
    new DesktopUpdateService({
      directory: path.join(dir, subdir),
      currentVersion,
      serverVersion: currentVersion,
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      arch: "arm64",
      isPackaged: false,
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      config: {
        feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
        downloadUrls: {
          darwin: "https://www.agents-anywhere.com/api/download/v3/mac/latest?from=update",
        },
      },
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0-beta.12",
              desktop_latest_version: "3.0.0-beta.12",
              ...(includeControlDownloadUrl
                ? {
                    desktop_download_urls: {
                      darwin:
                        "https://www.agents-anywhere.com/api/download/v3/AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
                    },
                  }
                : {}),
            }),
          );
        }
        if (url.endsWith("beta-mac.yml")) {
          return fakeResponse(staleFeedYaml, { contentType: "text/yaml" });
        }
        downloadedUrls.push(url);
        return fakeResponse(new Uint8Array([1, 2, 3, 4]), {
          contentType: "application/octet-stream",
          url,
        });
      },
      openInstaller: async () => undefined,
      onState: () => undefined,
    });

  // Case B1: current=beta.11, stale Feed has beta.11 DMG, Control has beta.12 + beta.12 DMG URL.
  const svc1 = makeService("b1", "3.0.0-beta.11", true);
  t.after(() => svc1.dispose());
  const state1 = await svc1.syncSession("https://v3.agents-anywhere.com/api/control");
  assert.equal(state1.status, "available");
  assert.equal(state1.latestVersion, "3.0.0-beta.12");
  assert.equal(state1.source, "server");
  await svc1.download({ silent: true });
  assert.deepEqual(downloadedUrls, [
    "https://www.agents-anywhere.com/api/download/v3/AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
  ]);

  // Case B2: current=beta.10 (BOTH Feed beta.11 and Control beta.12 are newer), Control has no
  // explicit desktop_download_urls -> must use official fallback URL, NEVER Feed's beta.11 DMG URL.
  downloadedUrls.length = 0;
  const svc2 = makeService("b2", "3.0.0-beta.10", false);
  t.after(() => svc2.dispose());
  const state2 = await svc2.syncSession("https://v3.agents-anywhere.com/api/control");
  assert.equal(state2.status, "available");
  assert.equal(state2.latestVersion, "3.0.0-beta.12");
  assert.equal(state2.source, "server");
  await svc2.download({ silent: true });
  assert.deepEqual(downloadedUrls, [
    "https://www.agents-anywhere.com/api/download/v3/mac/latest?from=update",
  ]);
  assert.equal(
    downloadedUrls.some((u) => u.includes("beta.11")),
    false,
    "must NEVER download stale beta.11 DMG while displaying beta.12",
  );
});

test("P1-12(C): official /healthz validated serverDownloadUrls are honored while non-official URLs stay rejected", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p1-12c-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const officialSpecificDmg =
    "https://www.agents-anywhere.com/api/download/v3/releases/AgentsAnywhere-3.0.1-mac-arm64.dmg";
  const officialFallbackDmg = "https://www.agents-anywhere.com/api/download/v3/mac/latest?from=update";
  const evilDmg = "https://evil.example.test/hijack.dmg";

  const fetchedOfficial: string[] = [];
  const svcOfficial = new DesktopUpdateService({
    directory: path.join(dir, "official"),
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    arch: "arm64",
    isPackaged: false,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      downloadUrls: { darwin: officialFallbackDmg },
    },
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
        return fakeResponse(
          JSON.stringify({
            ok: true,
            status: "ok",
            version: "3.0.1",
            desktop_latest_version: "3.0.1",
            desktop_download_urls: { darwin: officialSpecificDmg },
          }),
        );
      }
      if (url.endsWith("latest-mac.yml")) {
        return fakeResponse("version: 3.0.0\n", { contentType: "text/yaml" });
      }
      fetchedOfficial.push(url);
      return fakeResponse(new Uint8Array([9, 8, 7, 6]), {
        contentType: "application/octet-stream",
        url,
      });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svcOfficial.dispose());

  const st1 = await svcOfficial.syncSession("https://v3.agents-anywhere.com/api/control");
  assert.equal(st1.status, "available");
  assert.equal(st1.isUnofficialUpdate, false);
  await svcOfficial.download({ silent: true });
  assert.deepEqual(
    fetchedOfficial,
    [officialSpecificDmg],
    "validated official serverDownloadUrls must be honored instead of discarded",
  );

  // Non-official URL on official /healthz must still be rejected and never fetched.
  const fetchedHijack: string[] = [];
  const svcHijack = new DesktopUpdateService({
    directory: path.join(dir, "hijack"),
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    arch: "arm64",
    isPackaged: false,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      downloadUrls: { darwin: officialFallbackDmg },
    },
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
        return fakeResponse(
          JSON.stringify({
            ok: true,
            status: "ok",
            version: "3.0.1",
            desktop_latest_version: "3.0.1",
            desktop_download_urls: { darwin: evilDmg },
          }),
        );
      }
      if (url.endsWith("latest-mac.yml")) {
        return fakeResponse("version: 3.0.0\n", { contentType: "text/yaml" });
      }
      fetchedHijack.push(url);
      return fakeResponse(new Uint8Array([9, 8, 7, 6]), {
        contentType: "application/octet-stream",
        url,
      });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svcHijack.dispose());

  await svcHijack.syncSession("https://v3.agents-anywhere.com/api/control");
  await svcHijack.download({ silent: true });
  assert.deepEqual(fetchedHijack, [officialFallbackDmg]);
  assert.equal(fetchedHijack.includes(evilDmg), false);
});

test("P1-13: switching server invalidates in-flight checkPromise, queries server B, and discards stale server A result", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p1-13-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let resolveServerA!: (res: Response) => void;
  let resolveServerB!: (res: Response) => void;
  const serverAPromise = new Promise<Response>((resolve) => {
    resolveServerA = resolve;
  });
  const serverBPromise = new Promise<Response>((resolve) => {
    resolveServerB = resolve;
  });

  const queriedUrls: string[] = [];
  const downloadedUrls: string[] = [];

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    arch: "arm64",
    isPackaged: false,
    initialAutoDownload: false,
    config: {
      feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
    },
    fetcher: async (input) => {
      const url = String(input);
      queriedUrls.push(url);
      if (url === "https://server-a.corp.test/healthz") {
        // Deliberately ignore AbortSignal to verify generation/origin guards discard stale results even on late resolve.
        return await serverAPromise;
      }
      if (url === "https://server-b.corp.test/healthz") {
        return await serverBPromise;
      }
      if (url.endsWith("latest-mac.yml")) {
        return fakeResponse("version: 3.0.0\n", { contentType: "text/yaml" });
      }
      downloadedUrls.push(url);
      return fakeResponse(new Uint8Array([1, 2, 3, 4]), {
        contentType: "application/octet-stream",
        url,
      });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  // 1. Start check on Server A (still pending).
  const checkA = svc.syncSession("https://server-a.corp.test");
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(queriedUrls.includes("https://server-a.corp.test/healthz"));

  // 2. Switch to Server B BEFORE Server A resolves.
  const checkB = svc.syncSession("https://server-b.corp.test");
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    queriedUrls.includes("https://server-b.corp.test/healthz"),
    "switching server must invalidate in-flight checkPromise and query server B /healthz",
  );

  // 3. Server A resolves first with hijacked feed/version/URL while Server B is active.
  resolveServerA(
    fakeResponse(
      JSON.stringify({
        ok: true,
        status: "ok",
        version: "3.9.9",
        desktop_latest_version: "3.9.9",
        desktop_update_feed_url: "https://cdn-a.corp.test/feed",
        desktop_download_urls: { darwin: "https://cdn-a.corp.test/server-a-3.9.9.dmg" },
      }),
    ),
  );
  await checkA;
  assert.equal(svc.getState().latestVersion, null, "stale server A result must not commit while server B is active");
  assert.equal(
    queriedUrls.some((u) => u.startsWith("https://cdn-a.corp.test")),
    false,
    "stale server A must not probe server A feed after switching to server B",
  );

  // 4. Server B resolves cleanly with its own update.
  resolveServerB(
    fakeResponse(
      JSON.stringify({
        ok: true,
        status: "ok",
        version: "3.0.2",
        desktop_latest_version: "3.0.2",
        desktop_download_urls: { darwin: "https://cdn-b.corp.test/server-b-3.0.2.dmg" },
      }),
    ),
  );
  const stateB = await checkB;
  assert.equal(stateB.status, "available");
  assert.equal(stateB.latestVersion, "3.0.2");
  assert.equal(stateB.unofficialServerOrigin, "https://server-b.corp.test");
  assert.equal(stateB.updateSourceOrigin, "https://cdn-b.corp.test");

  await svc.download({ silent: false });
  assert.deepEqual(downloadedUrls, ["https://cdn-b.corp.test/server-b-3.0.2.dmg"]);

  // Also verify reverse race order: Server C starts -> switch to Server D -> D finishes FIRST -> C resolves late.
  let resolveServerC!: (res: Response) => void;
  const serverCPromise = new Promise<Response>((resolve) => {
    resolveServerC = resolve;
  });
  const svc2 = new DesktopUpdateService({
    directory: path.join(dir, "reverse-race"),
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    arch: "arm64",
    isPackaged: false,
    initialAutoDownload: false,
    config: { feedUrl: "https://www.agents-anywhere.com/api/download/v3/update" },
    fetcher: async (input) => {
      const url = String(input);
      if (url === "https://server-c.corp.test/healthz") return await serverCPromise;
      if (url === "https://server-d.corp.test/healthz") {
        return fakeResponse(
          JSON.stringify({
            ok: true,
            status: "ok",
            version: "3.0.3",
            desktop_latest_version: "3.0.3",
            desktop_download_urls: { darwin: "https://cdn-d.corp.test/d.dmg" },
          }),
        );
      }
      if (url.endsWith("latest-mac.yml")) {
        return fakeResponse("version: 3.0.0\n", { contentType: "text/yaml" });
      }
      return fakeResponse("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    onState: () => undefined,
  });
  t.after(() => svc2.dispose());

  const checkC = svc2.syncSession("https://server-c.corp.test");
  await new Promise((r) => setTimeout(r, 10));
  const stateD = await svc2.syncSession("https://server-d.corp.test");
  assert.equal(stateD.status, "available");
  assert.equal(stateD.latestVersion, "3.0.3");
  assert.equal(stateD.updateSourceOrigin, "https://cdn-d.corp.test");

  // Server C finally resolves AFTER Server D already committed -> must be silently discarded.
  resolveServerC(
    fakeResponse(
      JSON.stringify({
        ok: true,
        status: "ok",
        version: "9.9.9",
        desktop_latest_version: "9.9.9",
        desktop_download_urls: { darwin: "https://cdn-c.corp.test/c.dmg" },
      }),
    ),
  );
  await checkC;
  assert.equal(svc2.getState().latestVersion, "3.0.3");
  assert.equal(svc2.getState().updateSourceOrigin, "https://cdn-d.corp.test");
});

test("P2-10(arch): Apple Silicon (arch=arm64) selects mac-arm64.dmg over earlier mac-x64.dmg in merged beta-mac.yml", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p2-10-arch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mergedYaml = [
    "version: 3.0.0-beta.12",
    "files:",
    "  - url: AgentsAnywhere-3.0.0-beta.12-mac-x64.zip",
    "    sha512: x64-zip==",
    "  - url: AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip",
    "    sha512: arm64-zip==",
    "  - url: AgentsAnywhere-3.0.0-beta.12-mac-x64.dmg",
    "    sha512: x64-dmg==",
    "  - url: AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
    "    sha512: arm64-dmg==",
    "path: AgentsAnywhere-3.0.0-beta.12-mac-x64.zip",
    "releaseDate: '2026-12-19T00:00:00.000Z'",
  ].join("\n");

  const runForArch = async (arch: "arm64" | "x64"): Promise<string[]> => {
    const downloads: string[] = [];
    const svc = new DesktopUpdateService({
      directory: path.join(dir, arch),
      currentVersion: "3.0.0-beta.11",
      serverVersion: "3.0.0-beta.11",
      platform: "darwin",
      arch,
      isPackaged: false,
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      config: {
        feedUrl: "https://www.agents-anywhere.com/api/download/v3/update",
      },
      fetcher: async (input) => {
        const url = String(input);
        if (url.endsWith("beta-mac.yml")) {
          return fakeResponse(mergedYaml, { contentType: "text/yaml" });
        }
        downloads.push(url);
        return fakeResponse(new Uint8Array([1, 2, 3, 4]), {
          contentType: "application/octet-stream",
          url,
        });
      },
      openInstaller: async () => undefined,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    const checked = await svc.check({ manual: true });
    assert.equal(checked.status, "available");
    assert.equal(checked.latestVersion, "3.0.0-beta.12");
    await svc.download({ silent: true });
    return downloads;
  };

  assert.deepEqual(await runForArch("arm64"), [
    "https://www.agents-anywhere.com/api/download/v3/update/AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
  ]);
  assert.deepEqual(await runForArch("x64"), [
    "https://www.agents-anywhere.com/api/download/v3/update/AgentsAnywhere-3.0.0-beta.12-mac-x64.dmg",
  ]);
});

test("P2-10(cancel-guard): late update-downloaded and download-progress events after cancel() are ignored", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p2-10-cancel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const mock = createMockAutoUpdater({
    available: { version: "3.0.0-beta.12", releaseNotes: "Beta 12" },
    holdDownload: true,
  });

  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0-beta.11",
    serverVersion: "3.0.0-beta.11",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    initialAllowPrerelease: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.check({ manual: true });
  const downloadPromise = svc.download({ silent: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(svc.getState().status, "downloading");

  // While downloading 3.0.0-beta.12, a mismatched version event must be ignored.
  mock.emitDownloaded({ version: "3.0.0-beta.11", releaseNotes: "Stale beta 11" });
  assert.equal(svc.getState().status, "downloading");

  // User cancels download -> returns to `available`.
  const cancelled = svc.cancel();
  assert.equal(cancelled.status, "available");
  assert.equal(cancelled.progressPercent, null);
  await downloadPromise;

  // Late progress & update-downloaded events arrive after cancel -> MUST be ignored.
  mock.emitProgress({ percent: 99, transferred: 99, total: 100, bytesPerSecond: 100 });
  mock.emitDownloaded({ version: "3.0.0-beta.12", releaseNotes: "Late beta 12" });
  assert.equal(svc.getState().status, "available", "late update-downloaded after cancel must NOT return to ready");
  assert.equal(svc.getState().progressPercent, null);
});

test("P2-10(channel-toggle): disabling allowPrerelease clears ineligible beta ready state while keeping eligible stable ready", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-p2-10-channel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 1: Ineligible beta is `ready`, user disables prereleases -> ready is cleared and re-checked on stable.
  const betaMock = createMockAutoUpdater({
    checkByProvider: async (cfg) => {
      if (cfg.allowPrerelease) {
        return { version: "3.0.0-beta.12", releaseNotes: "Beta 12" };
      }
      return null;
    },
  });
  const svcBeta = new DesktopUpdateService({
    directory: path.join(dir, "beta"),
    currentVersion: "3.0.0-beta.11",
    serverVersion: "3.0.0-beta.11",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    initialAllowPrerelease: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    autoUpdater: betaMock.adapter,
    onState: () => undefined,
  });
  t.after(() => svcBeta.dispose());

  await svcBeta.check({ manual: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svcBeta.getState().status, "ready");
  assert.equal(svcBeta.getState().latestVersion, "3.0.0-beta.12");

  const afterDisablePrerelease = await svcBeta.setPreferences({ allowPrerelease: false });
  assert.equal(afterDisablePrerelease.allowPrerelease, false);
  assert.equal(
    afterDisablePrerelease.status,
    "upToDate",
    "ineligible beta ready state must be cleared when allowPrerelease is turned off",
  );
  assert.equal(afterDisablePrerelease.latestVersion, "3.0.0-beta.11");
  await svcBeta.install();
  assert.equal(betaMock.getQuitAndInstallCalls(), 0, "cleared ineligible beta must not install");

  // Case 2: Stable update `3.0.0` is `ready` while allowPrerelease=true, user turns allowPrerelease OFF -> stays ready!
  const stableMock = createMockAutoUpdater({
    available: { version: "3.0.0", releaseNotes: "Stable 3.0.0" },
  });
  const svcStable = new DesktopUpdateService({
    directory: path.join(dir, "stable"),
    currentVersion: "2.9.0",
    serverVersion: "2.9.0",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    initialAllowPrerelease: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    autoUpdater: stableMock.adapter,
    onState: () => undefined,
  });
  t.after(() => svcStable.dispose());

  await svcStable.check({ manual: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(svcStable.getState().status, "ready");
  assert.equal(svcStable.getState().latestVersion, "3.0.0");

  const keptStable = await svcStable.setPreferences({ allowPrerelease: false });
  assert.equal(keptStable.allowPrerelease, false);
  assert.equal(keptStable.status, "ready", "eligible stable ready download must be preserved");
  assert.equal(keptStable.latestVersion, "3.0.0");
  await svcStable.install();
  assert.equal(stableMock.getQuitAndInstallCalls(), 1);

  // Case 3: In-flight beta download aborted when allowPrerelease is turned OFF, and late update-downloaded is ignored.
  const inflightBetaMock = createMockAutoUpdater({
    checkByProvider: async (cfg) => (cfg.allowPrerelease ? { version: "3.0.0-beta.12" } : null),
    holdDownload: true,
  });
  const svcInflight = new DesktopUpdateService({
    directory: path.join(dir, "inflight-beta"),
    currentVersion: "3.0.0-beta.11",
    serverVersion: "3.0.0-beta.11",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    initialAllowPrerelease: true,
    config: { feedUrl: "https://updates.example.com/v3" },
    fetcher: async () => fakeResponse("", { status: 404 }),
    openInstaller: async () => undefined,
    autoUpdater: inflightBetaMock.adapter,
    onState: () => undefined,
  });
  t.after(() => svcInflight.dispose());

  await svcInflight.check({ manual: true });
  const betaDl = svcInflight.download({ silent: false });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(svcInflight.getState().status, "downloading");

  const afterOff = await svcInflight.setPreferences({ allowPrerelease: false });
  await betaDl;
  assert.equal(afterOff.status, "upToDate");
  inflightBetaMock.emitDownloaded({ version: "3.0.0-beta.12" });
  assert.equal(svcInflight.getState().status, "upToDate", "late beta downloaded event after turning off prereleases must be ignored");
});

test("Round-2 P2-1: syncSession() server switch preserves official downloads to ready and cleanly cancels invalid unofficial downloads (never stuck in downloading)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-r2-p2-1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 1A: Track 1 official auto-update download stays alive across syncSession() server switch and finishes cleanly to `ready`.
  {
    const mock = createMockAutoUpdater({
      available: { version: "3.0.1", releaseNotes: "Official 3.0.1" },
      holdDownload: true,
    });
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "official-auto"),
      currentVersion: "3.0.0",
      serverVersion: "3.0.0",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      config: { feedUrl: "https://www.agents-anywhere.com/api/download/v3/update" },
      fetcher: async (input) => {
        const url = String(input);
        if (url.endsWith("/healthz")) {
          return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
        }
        return fakeResponse("not found", { status: 404 });
      },
      openInstaller: async () => undefined,
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    const checked = await svc.syncSession("https://v3.agents-anywhere.com/api/control");
    assert.equal(checked.status, "available");
    assert.equal(checked.isUnofficialUpdate, false);

    const dlPromise = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(svc.getState().status, "downloading");

    // Switch to another server URL while the official built-in download is in flight!
    const afterSwitch = await svc.syncSession("https://selfhost.corp.test/api/control");
    assert.equal(afterSwitch.status, "downloading");
    assert.equal(afterSwitch.unofficialServerOrigin, "https://selfhost.corp.test");

    // Progress updates and completion MUST still apply instead of being discarded by sessionGeneration!
    mock.emitProgress({ percent: 60, transferred: 60, total: 100, bytesPerSecond: 1000 });
    assert.equal(svc.getState().progressPercent, 60);

    // Also switch to offline mode mid-download -> official download STILL completes cleanly to ready!
    await svc.syncSession(null);
    assert.equal(svc.getState().status, "downloading");

    mock.emitDownloaded({ version: "3.0.1", releaseNotes: "Official 3.0.1 final" });
    mock.resolveDownload();
    const finalState = await dlPromise;
    assert.equal(finalState.status, "ready", "official download must finish to ready after syncSession() switch");
    assert.equal(finalState.latestVersion, "3.0.1");
    assert.equal(finalState.progressPercent, 100);
    assert.equal(finalState.releaseNotes, "Official 3.0.1 final");
  }

  // Case 1B: Track 2 official direct installer download also finishes cleanly to `ready` across syncSession() switch.
  {
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "official-installer"),
      currentVersion: "3.0.0",
      serverVersion: "3.0.0",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      arch: "arm64",
      isPackaged: false,
      initialAutoDownload: false,
      config: { feedUrl: "https://www.agents-anywhere.com/api/download/v3/update" },
      fetcher: async (input) => {
        const url = String(input);
        if (url.endsWith("/healthz")) {
          return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
        }
        if (url.endsWith("latest-mac.yml")) {
          return fakeResponse(
            "version: 3.0.1\npath: AgentsAnywhere-3.0.1-mac-arm64.dmg\n",
            { contentType: "text/yaml" },
          );
        }
        if (url.endsWith("AgentsAnywhere-3.0.1-mac-arm64.dmg")) {
          await bodyGate;
          return fakeResponse(new Uint8Array([1, 2, 3, 4, 5, 6]), {
            contentType: "application/octet-stream",
            url,
          });
        }
        return fakeResponse("not found", { status: 404 });
      },
      openInstaller: async () => undefined,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    const checked = await svc.syncSession("https://v3.agents-anywhere.com/api/control");
    assert.equal(checked.status, "available");
    const dlPromise = svc.download({ silent: true });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(svc.getState().status, "downloading");

    await svc.syncSession("https://other-server.corp.test");
    assert.equal(svc.getState().status, "downloading");

    releaseBody();
    const done = await dlPromise;
    assert.equal(done.status, "ready", "official Track 2 download must finish to ready after syncSession() switch");
    assert.equal(done.latestVersion, "3.0.1");
  }

  // Case 1C: Unofficial custom-feed download IS cancelled & reset cleanly when switching to a different server.
  {
    const mock = createMockAutoUpdater({
      checkByProvider: async (cfg) => {
        if (cfg.provider === "generic" && cfg.feedUrl === "https://cdn-a.corp.test/update") {
          return { version: "3.0.5", releaseNotes: "Unofficial A" };
        }
        if (cfg.provider === "generic" && cfg.feedUrl === "https://cdn-b.corp.test/update") {
          return { version: "3.0.6", releaseNotes: "Unofficial B" };
        }
        return null;
      },
      holdDownload: true,
    });
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "unofficial-switch"),
      currentVersion: "3.0.0",
      serverVersion: "3.0.0",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      config: { feedUrl: "https://www.agents-anywhere.com/api/download/v3/update" },
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://server-a.corp.test/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0",
              desktop_update_feed_url: "https://cdn-a.corp.test/update",
            }),
          );
        }
        if (url === "https://server-b.corp.test/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0",
              desktop_update_feed_url: "https://cdn-b.corp.test/update",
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

    const stateA = await svc.syncSession("https://server-a.corp.test");
    assert.equal(stateA.status, "available");
    assert.equal(stateA.latestVersion, "3.0.5");
    assert.equal(stateA.isUnofficialUpdate, true);

    const dlA = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(svc.getState().status, "downloading");

    // Switching to Server B cancels Server A's unofficial download and checks Server B (never stuck in downloading).
    const stateB = await svc.syncSession("https://server-b.corp.test");
    await dlA;
    assert.equal(stateB.status, "available");
    assert.equal(stateB.latestVersion, "3.0.6");
    assert.equal(stateB.updateSourceOrigin, "https://cdn-b.corp.test");

    // Late downloaded event from cancelled Server A download must be ignored.
    mock.emitDownloaded({ version: "3.0.5", releaseNotes: "Late A" });
    assert.equal(svc.getState().status, "available");
    assert.equal(svc.getState().latestVersion, "3.0.6");
  }
});

test("Round-2 P2-2: same-version cancel + immediate redownload ignores late events from download A until download B completes", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-r2-p2-2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 2A: Download A settles asynchronously AFTER cancel() while download B (same version) is already requested.
  {
    const progressListeners = new Set<(info: AutoUpdaterProgressInfo) => void>();
    const downloadedListeners = new Set<(info: AutoUpdaterUpdateInfo) => void>();
    const errorListeners = new Set<(err: Error) => void>();
    const runs: Array<{
      signal: AbortSignal | undefined;
      resolve: () => void;
      reject: (err: Error) => void;
    }> = [];

    const adapter: AutoUpdaterAdapter = {
      configure() {},
      async checkForUpdates() {
        return { version: "3.0.0-beta.12", releaseNotes: "Beta 12" };
      },
      downloadUpdate(signal) {
        return new Promise<void>((resolve, reject) => {
          runs.push({ signal, resolve, reject });
        });
      },
      quitAndInstall() {},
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

    const svc = new DesktopUpdateService({
      directory: path.join(dir, "async-settle"),
      currentVersion: "3.0.0-beta.11",
      serverVersion: "3.0.0-beta.11",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      config: { feedUrl: "https://updates.example.com/v3" },
      fetcher: async () => fakeResponse("", { status: 404 }),
      openInstaller: async () => undefined,
      autoUpdater: adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    await svc.check({ manual: true });
    const dlA = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(runs.length, 1);
    assert.equal(svc.getState().status, "downloading");

    // Cancel A (note: adapter has NOT settled run[0] yet!) and immediately start B for the SAME version.
    svc.cancel();
    assert.equal(runs[0]!.signal?.aborted, true);
    const dlB = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(svc.getState().status, "downloading");
    assert.equal(runs.length, 1, "download B must wait for cancelled download A to settle before invoking downloadUpdate()");

    // Late events from A arrive while B is waiting for A to settle -> ALL must be ignored!
    for (const l of progressListeners) {
      l({ percent: 99, transferred: 99, total: 100, bytesPerSecond: 1000 });
    }
    for (const l of downloadedListeners) {
      l({ version: "3.0.0-beta.12", releaseNotes: "Late from A" });
    }
    for (const l of errorListeners) {
      l(new Error("Late cancellation error from A"));
    }
    assert.equal(svc.getState().status, "downloading", "late events from A must NEVER mark B ready or failed");
    assert.equal(svc.getState().progressPercent, 0, "late progress from A must NOT pollute B");

    // Now settle cancelled A -> B starts its own downloadUpdate() call!
    runs[0]!.reject(new Error("Download A cancelled"));
    await dlA;
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(runs.length, 2, "download B must start after A settles");
    assert.equal(svc.getState().status, "downloading");

    // Progress and update-downloaded for B before B's Promise resolves:
    for (const l of progressListeners) {
      l({ percent: 45, transferred: 45, total: 100, bytesPerSecond: 2000 });
    }
    assert.equal(svc.getState().progressPercent, 45);
    for (const l of downloadedListeners) {
      l({ version: "3.0.0-beta.12", releaseNotes: "Fresh from B" });
    }
    assert.equal(
      svc.getState().status,
      "downloading",
      "ready transition must be driven by B's downloadUpdate() Promise resolving, not global event alone",
    );

    // Resolve B's Promise -> transitions cleanly to ready with B's releaseNotes!
    runs[1]!.resolve();
    const finalB = await dlB;
    assert.equal(finalB.status, "ready");
    assert.equal(finalB.latestVersion, "3.0.0-beta.12");
    assert.equal(finalB.releaseNotes, "Fresh from B");
    assert.equal(finalB.progressPercent, 100);
  }

  // Case 2B: Even if A rejected immediately on abort and B is already running downloadUpdate(),
  // a stray late `update-downloaded` event from A for the same version MUST NOT mark B `ready` before B completes.
  {
    const mock = createMockAutoUpdater({
      available: { version: "3.0.0-beta.12", releaseNotes: "Beta 12" },
      holdDownload: true,
    });
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "stray-late-event"),
      currentVersion: "3.0.0-beta.11",
      serverVersion: "3.0.0-beta.11",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      config: { feedUrl: "https://updates.example.com/v3" },
      fetcher: async () => fakeResponse("", { status: 404 }),
      openInstaller: async () => undefined,
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    await svc.check({ manual: true });
    const dlA = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    svc.cancel();
    await dlA;

    const dlB = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(svc.getState().status, "downloading");
    assert.equal(mock.getDownloadCalls(), 2);

    // Stray late `update-downloaded` from A arrives while B is still downloading:
    mock.emitDownloaded({ version: "3.0.0-beta.12", releaseNotes: "Stray late A" });
    assert.equal(
      svc.getState().status,
      "downloading",
      "stray late update-downloaded from A must NOT prematurely mark B ready while B is still downloading",
    );

    // If B later fails, state transitions cleanly to `error` (not stuck in false `ready`).
    mock.rejectDownload(new Error("Network dropped during B"));
    const failedB = await dlB;
    assert.equal(failedB.status, "error");
    assert.equal(failedB.error, "downloadFailed");
  }
});

/**
 * Raw `AutoUpdaterAdapter` mock faithfully reproducing `electron-updater@6.8.11`
 * `AppUpdater.js:234-275` (`checkForUpdatesPromise` reuse + `updateInfoAndProvider` binding).
 * Any concurrent `configure()` / `checkForUpdates()` call while a prior check is still pending
 * would immediately reuse the prior feed's Promise and record a serialization violation.
 */
function createElectronUpdater6811AdapterMock() {
  const progressListeners = new Set<(info: AutoUpdaterProgressInfo) => void>();
  const downloadedListeners = new Set<(info: AutoUpdaterUpdateInfo) => void>();
  const errorListeners = new Set<(err: Error) => void>();

  let currentConfig: AutoUpdaterFeedConfig | null = null;
  let inFlightCheckPromise: Promise<AutoUpdaterUpdateInfo | null> | null = null;
  let updateInfoAndProvider: { feedUrl: string; info: AutoUpdaterUpdateInfo } | null = null;

  const configureCalls: Array<{ cfg: AutoUpdaterFeedConfig; whileCheckInFlight: boolean }> = [];
  const checkRuns: Array<{
    cfg: AutoUpdaterFeedConfig;
    feedUrl: string;
    resolve: (info: AutoUpdaterUpdateInfo | null) => void;
    reject: (err: Error) => void;
  }> = [];
  const downloadedFrom: Array<{ feedUrl: string; version: string }> = [];
  let reusedCheckPromiseCount = 0;

  const feedUrlOf = (cfg: AutoUpdaterFeedConfig): string =>
    cfg.provider === "github"
      ? `https://github.com/${cfg.owner}/${cfg.repo}/releases`
      : cfg.feedUrl;

  const adapter: AutoUpdaterAdapter = {
    configure(cfg) {
      configureCalls.push({ cfg, whileCheckInFlight: inFlightCheckPromise !== null });
      currentConfig = cfg;
    },
    checkForUpdates() {
      // Exact `electron-updater@6.8.11` `AppUpdater.js:257-261` behavior:
      // returns the SAME in-flight Promise if called before the prior check settles.
      if (inFlightCheckPromise !== null) {
        reusedCheckPromiseCount += 1;
        return inFlightCheckPromise;
      }
      const cfgAtStart = currentConfig!;
      const feedUrl = feedUrlOf(cfgAtStart);
      const promise = new Promise<AutoUpdaterUpdateInfo | null>((resolve, reject) => {
        checkRuns.push({ cfg: cfgAtStart, feedUrl, resolve, reject });
      })
        .then((info) => {
          inFlightCheckPromise = null;
          if (info?.version) {
            updateInfoAndProvider = { feedUrl, info };
          }
          return info;
        })
        .catch((err) => {
          inFlightCheckPromise = null;
          throw err;
        });
      inFlightCheckPromise = promise;
      return promise;
    },
    async downloadUpdate() {
      if (!updateInfoAndProvider) {
        throw new Error("Please check update first");
      }
      downloadedFrom.push({
        feedUrl: updateInfoAndProvider.feedUrl,
        version: updateInfoAndProvider.info.version,
      });
      for (const l of downloadedListeners) {
        l(updateInfoAndProvider.info);
      }
    },
    quitAndInstall() {},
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
    configureCalls,
    checkRuns,
    downloadedFrom,
    getReusedCheckPromiseCount: () => reusedCheckPromiseCount,
    emitError(err: Error) {
      for (const l of errorListeners) l(err);
    },
  };
}

test("Round-3 P1-4: server switches serialize underlying checkForUpdates() and prevent cross-feed misclassification/auto-download", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-r3-p1-4-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Case 1A: Self-hosted Server A (`https://cdn-a.test/update`, v3.0.5) -> Official (`https://feed.test`, v3.0.1)
  // while A's underlying `checkForUpdates()` is still pending and `autoDownload: true`.
  {
    const mock = createElectronUpdater6811AdapterMock();
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "selfhost-to-official"),
      currentVersion: "3.0.0",
      serverVersion: "3.0.0",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: true,
      config: { feedUrl: "https://feed.test/update" },
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://selfhost-a.corp.test/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0",
              desktop_update_feed_url: "https://cdn-a.test/update",
            }),
          );
        }
        if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
          return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
        }
        return fakeResponse("not found", { status: 404 });
      },
      openInstaller: async () => undefined,
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    // 1. Start check on self-hosted Server A; underlying checkForUpdates() is pending on cdn-a.test.
    const checkA = svc.syncSession("https://selfhost-a.corp.test");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mock.checkRuns.length, 1);
    assert.equal(mock.checkRuns[0]!.feedUrl, "https://cdn-a.test/update");

    // 2. Switch back to Official BEFORE cdn-a.test's underlying check settles!
    const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
    await new Promise((r) => setTimeout(r, 15));

    // Must NOT have called configure(official) or checkForUpdates() while A is still in flight.
    assert.equal(mock.configureCalls.length, 1, "must wait for A to settle before calling configure(official)");
    assert.equal(mock.configureCalls.some((c) => c.whileCheckInFlight), false);
    assert.equal(mock.checkRuns.length, 1);
    assert.equal(mock.getReusedCheckPromiseCount(), 0, "must NEVER reuse electron-updater checkForUpdatesPromise");
    assert.equal(mock.downloadedFrom.length, 0);

    // 3. cdn-a.test settles with a HIGHER unofficial version 3.0.5 -> MUST be discarded, NOT misattributed to official!
    mock.checkRuns[0]!.resolve({ version: "3.0.5", releaseNotes: "Unofficial A build" });
    await checkA;
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(mock.downloadedFrom.length, 0, "unofficial 3.0.5 from cdn-a.test must NEVER auto-download as official");
    assert.equal(mock.checkRuns.length, 2, "official check must start cleanly once A settles");
    assert.equal(mock.checkRuns[1]!.feedUrl, "https://feed.test/update");
    assert.equal(mock.checkRuns[1]!.cfg.autoInstallOnAppQuit, true);
    assert.equal(mock.getReusedCheckPromiseCount(), 0);

    // 4. Official feed resolves with 3.0.1 -> committed strictly as official and auto-downloaded from https://feed.test/update.
    mock.checkRuns[1]!.resolve({ version: "3.0.1", releaseNotes: "Official 3.0.1" });
    await checkOfficial;
    await new Promise((r) => setTimeout(r, 20));

    const finalState = svc.getState();
    assert.equal(finalState.status, "ready");
    assert.equal(finalState.latestVersion, "3.0.1");
    assert.equal(finalState.isUnofficialUpdate, false);
    assert.equal(finalState.updateSourceOrigin, "https://feed.test");
    assert.equal(finalState.unofficialServerOrigin, null);
    assert.deepEqual(mock.downloadedFrom, [
      { feedUrl: "https://feed.test/update", version: "3.0.1" },
    ]);
  }

  // Case 1A-upToDate: Self-hosted Server A (v3.0.5) -> Official (no update / v3.0.0) -> upToDate with ZERO downloads.
  {
    const mock = createElectronUpdater6811AdapterMock();
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "selfhost-to-official-uptodate"),
      currentVersion: "3.0.0",
      serverVersion: "3.0.0",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: true,
      config: { feedUrl: "https://feed.test/update" },
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://selfhost-a.corp.test/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0",
              desktop_update_feed_url: "https://cdn-a.test/update",
            }),
          );
        }
        if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
          return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
        }
        return fakeResponse("not found", { status: 404 });
      },
      openInstaller: async () => undefined,
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    const checkA = svc.syncSession("https://selfhost-a.corp.test");
    await new Promise((r) => setTimeout(r, 10));
    const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
    await new Promise((r) => setTimeout(r, 10));

    mock.checkRuns[0]!.resolve({ version: "3.0.5", releaseNotes: "Unofficial A" });
    await checkA;
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(mock.checkRuns.length, 2);
    assert.equal(mock.checkRuns[1]!.feedUrl, "https://feed.test/update");

    mock.checkRuns[1]!.resolve({ version: "3.0.0" });
    const finalState = await checkOfficial;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(finalState.status, "upToDate");
    assert.equal(finalState.isUnofficialUpdate, false);
    assert.equal(mock.downloadedFrom.length, 0, "must never download unofficial build when official is up to date");
  }

  // Case 1B: Official (`https://feed.test`, v3.0.1) -> Self-hosted Server B (`https://cdn-b.test/update`, v3.0.6)
  // while official check is still pending. Self-hosted B stays properly classified as unofficial and manual download works.
  {
    const mock = createElectronUpdater6811AdapterMock();
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "official-to-selfhost"),
      currentVersion: "3.0.0",
      serverVersion: "3.0.0",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: true,
      config: { feedUrl: "https://feed.test/update" },
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
          return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
        }
        if (url === "https://selfhost-b.corp.test/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0",
              desktop_update_feed_url: "https://cdn-b.test/update",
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

    const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mock.checkRuns.length, 1);
    assert.equal(mock.checkRuns[0]!.feedUrl, "https://feed.test/update");

    // Switch to Self-hosted Server B while Official check is still pending.
    const checkB = svc.syncSession("https://selfhost-b.corp.test");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(mock.configureCalls.length, 1, "must wait for official check to settle before configure(cdn-b)");
    assert.equal(mock.configureCalls.some((c) => c.whileCheckInFlight), false);
    assert.equal(mock.getReusedCheckPromiseCount(), 0);

    // Official resolves with 3.0.1 -> discarded because user switched to Server B.
    mock.checkRuns[0]!.resolve({ version: "3.0.1", releaseNotes: "Official 3.0.1" });
    await checkOfficial;
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(mock.checkRuns.length, 2);
    assert.equal(mock.checkRuns[1]!.feedUrl, "https://cdn-b.test/update");
    assert.equal(mock.checkRuns[1]!.cfg.autoInstallOnAppQuit, false);
    assert.equal(mock.getReusedCheckPromiseCount(), 0);

    mock.checkRuns[1]!.resolve({ version: "3.0.6", releaseNotes: "Self-hosted B build" });
    const stateB = await checkB;
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(stateB.status, "available");
    assert.equal(stateB.latestVersion, "3.0.6");
    assert.equal(stateB.isUnofficialUpdate, true);
    assert.equal(stateB.unofficialServerOrigin, "https://selfhost-b.corp.test");
    assert.equal(stateB.updateSourceOrigin, "https://cdn-b.test");
    assert.equal(mock.downloadedFrom.length, 0, "untrusted self-hosted B must not auto-download");

    // Normal self-hosted manual download still works cleanly against cdn-b.test.
    const manualDownloaded = await svc.download({ silent: false });
    assert.equal(manualDownloaded.status, "ready");
    assert.deepEqual(mock.downloadedFrom, [
      { feedUrl: "https://cdn-b.test/update", version: "3.0.6" },
    ]);
  }

  // Case 1C: Rapid triple switch `self-hosted A -> self-hosted B -> Official` while A is pending
  // skips intermediate B completely and runs only Official after A settles.
  {
    const mock = createElectronUpdater6811AdapterMock();
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "triple-switch"),
      currentVersion: "3.0.0",
      serverVersion: "3.0.0",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      config: { feedUrl: "https://feed.test/update" },
      fetcher: async (input) => {
        const url = String(input);
        if (url === "https://selfhost-a.corp.test/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0",
              desktop_update_feed_url: "https://cdn-a.test/update",
            }),
          );
        }
        if (url === "https://selfhost-b.corp.test/healthz") {
          return fakeResponse(
            JSON.stringify({
              ok: true,
              status: "ok",
              version: "3.0.0",
              desktop_update_feed_url: "https://cdn-b.test/update",
            }),
          );
        }
        if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
          return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
        }
        return fakeResponse("not found", { status: 404 });
      },
      openInstaller: async () => undefined,
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    const checkA = svc.syncSession("https://selfhost-a.corp.test");
    await new Promise((r) => setTimeout(r, 10));
    const checkB = svc.syncSession("https://selfhost-b.corp.test");
    await new Promise((r) => setTimeout(r, 10));
    const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
    await new Promise((r) => setTimeout(r, 10));

    // Intermediate B aborted cleanly while waiting on A without touching autoUpdater.
    await checkB;
    assert.equal(mock.checkRuns.length, 1);

    mock.checkRuns[0]!.resolve({ version: "3.0.5" });
    await checkA;
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(mock.checkRuns.length, 2, "intermediate B must be skipped; only Official runs after A settles");
    assert.equal(mock.checkRuns[1]!.feedUrl, "https://feed.test/update");
    assert.equal(mock.getReusedCheckPromiseCount(), 0);
    assert.equal(mock.configureCalls.some((c) => c.whileCheckInFlight), false);

    mock.checkRuns[1]!.resolve({ version: "3.0.2" });
    const finalState = await checkOfficial;
    assert.equal(finalState.status, "available");
    assert.equal(finalState.latestVersion, "3.0.2");
    assert.equal(finalState.isUnofficialUpdate, false);
    assert.equal(finalState.updateSourceOrigin, "https://feed.test");
  }
});

test("Round-3 P2-6: cancelled download A late global error does not abort download B, while real rejections, signature failures, and async install errors still fail closed", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-updates-r3-p2-6-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const createControllableUpdater = () => {
    const progressListeners = new Set<(info: AutoUpdaterProgressInfo) => void>();
    const downloadedListeners = new Set<(info: AutoUpdaterUpdateInfo) => void>();
    const errorListeners = new Set<(err: Error) => void>();
    const runs: Array<{
      signal: AbortSignal | undefined;
      resolve: () => void;
      reject: (err: Error) => void;
    }> = [];

    const adapter: AutoUpdaterAdapter = {
      configure() {},
      async checkForUpdates() {
        return { version: "3.0.0-beta.12", releaseNotes: "Beta 12" };
      },
      downloadUpdate(signal) {
        return new Promise<void>((resolve, reject) => {
          runs.push({ signal, resolve, reject });
        });
      },
      quitAndInstall() {},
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
      runs,
      emitProgress(info: AutoUpdaterProgressInfo) {
        for (const l of progressListeners) l(info);
      },
      emitDownloaded(info: AutoUpdaterUpdateInfo) {
        for (const l of downloadedListeners) l(info);
      },
      emitError(err: Error) {
        for (const l of errorListeners) l(err);
      },
    };
  };

  // Case 2A + 2D: Download A cancelled -> A's Promise settles -> Download B starts ->
  // late global `error` from A arrives -> B stays healthy and finishes cleanly to `ready` ->
  // then real async `error` during `installing` still triggers rollback once and moves to `installFailed`.
  {
    const mock = createControllableUpdater();
    let rollbackCount = 0;
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "late-error-then-install-error"),
      currentVersion: "3.0.0-beta.11",
      serverVersion: "3.0.0-beta.11",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      config: { feedUrl: "https://updates.example.com/v3" },
      fetcher: async () => fakeResponse("", { status: 404 }),
      openInstaller: async () => undefined,
      onQuitAndInstallFailed: async () => {
        rollbackCount += 1;
      },
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    await svc.check({ manual: true });

    // Start Download A, cancel it, and settle A's Promise BEFORE starting B.
    const dlA = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mock.runs.length, 1);

    svc.cancel();
    assert.equal(mock.runs[0]!.signal?.aborted, true);
    mock.runs[0]!.reject(new Error("Download A cancelled"));
    await dlA;
    assert.equal(svc.getState().status, "available");

    // Start Download B; B now actively owns `downloadUpdate()`.
    const dlB = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mock.runs.length, 2);
    assert.equal(svc.getState().status, "downloading");
    assert.equal(mock.runs[1]!.signal?.aborted, false);

    // Late untagged global `error` event from cancelled Download A arrives while B is healthy!
    mock.emitError(new Error("Late socket hang up from cancelled download A"));
    await new Promise((r) => setTimeout(r, 10));

    assert.equal(svc.getState().status, "downloading", "late global error from A must NOT fail Download B");
    assert.equal(svc.getState().error, null);
    assert.equal(mock.runs[1]!.signal?.aborted, false, "late global error from A must NOT abort Download B");

    // Download B completes cleanly -> reaches `ready`!
    mock.emitProgress({ percent: 80, transferred: 80, total: 100, bytesPerSecond: 5000 });
    mock.emitDownloaded({ version: "3.0.0-beta.12", releaseNotes: "Healthy B" });
    mock.runs[1]!.resolve();
    const readyB = await dlB;
    assert.equal(readyB.status, "ready");
    assert.equal(readyB.error, null);
    assert.equal(readyB.progressPercent, 100);
    assert.equal(readyB.releaseNotes, "Healthy B");

    // Real async `error` during `installing` MUST STILL trigger rollback and transition to `installFailed`.
    const installing = await svc.install();
    assert.equal(installing.status, "installing");
    mock.emitError(new Error("Squirrel helper failed asynchronously"));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(svc.getState().status, "error");
    assert.equal(svc.getState().error, "installFailed");
    assert.equal(svc.getState().errorDetail, "Squirrel helper failed asynchronously");
    assert.equal(rollbackCount, 1);
  }

  // Case 2B: Real Download B rejection STILL fails cleanly to `error` after ignoring A's late global error.
  {
    const mock = createControllableUpdater();
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "real-b-rejection"),
      currentVersion: "3.0.0-beta.11",
      serverVersion: "3.0.0-beta.11",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      config: { feedUrl: "https://updates.example.com/v3" },
      fetcher: async () => fakeResponse("", { status: 404 }),
      openInstaller: async () => undefined,
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    await svc.check({ manual: true });
    const dlA = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    svc.cancel();
    mock.runs[0]!.reject(new Error("Download A cancelled"));
    await dlA;

    const dlB = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    mock.emitError(new Error("Stale late error from A"));
    assert.equal(svc.getState().status, "downloading");

    // Now B genuinely fails (emits error + rejects its own downloadUpdate() Promise, matching electron-updater).
    const realErrB = new Error("net::ERR_CONNECTION_RESET during B");
    mock.emitError(realErrB);
    mock.runs[1]!.reject(realErrB);
    const failedB = await dlB;
    assert.equal(failedB.status, "error");
    assert.equal(failedB.error, "downloadFailed");
    assert.equal(failedB.errorDetail, "net::ERR_CONNECTION_RESET during B");
  }

  // Case 2C: Signature verification failure via `onError` during Download B STILL fails closed immediately
  // without ever downgrading to manual installer or reaching `ready`.
  {
    const mock = createControllableUpdater();
    let installerFetches = 0;
    const svc = new DesktopUpdateService({
      directory: path.join(dir, "signature-fail-closed"),
      currentVersion: "3.0.0-beta.11",
      serverVersion: "3.0.0-beta.11",
      defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
      platform: "darwin",
      isPackaged: true,
      initialAutoDownload: false,
      initialAllowPrerelease: true,
      config: {
        feedUrl: "https://updates.example.com/v3",
        downloadUrls: { darwin: "https://updates.example.com/v3/mac/latest" },
      },
      fetcher: async () => {
        installerFetches += 1;
        return fakeResponse(new Uint8Array([1, 2, 3]), { contentType: "application/octet-stream" });
      },
      openInstaller: async () => undefined,
      autoUpdater: mock.adapter,
      onState: () => undefined,
    });
    t.after(() => svc.dispose());

    await svc.check({ manual: true });
    const dlB = svc.download({ silent: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(svc.getState().status, "downloading");

    mock.emitError(new Error("Code signature at URL failed to pass validation"));
    assert.equal(svc.getState().status, "error");
    assert.equal(svc.getState().error, "downloadFailed");
    assert.equal(svc.getState().mode, "auto");
    assert.equal(mock.runs[0]!.signal?.aborted, true);
    assert.equal(installerFetches, 0);

    // Even if the underlying promise later resolves instead of rejecting, state must remain fail-closed `error`.
    mock.runs[0]!.resolve();
    const afterResolve = await dlB;
    assert.equal(afterResolve.status, "error");
    assert.equal(afterResolve.error, "downloadFailed");
    assert.equal(installerFetches, 0);
  }
});
