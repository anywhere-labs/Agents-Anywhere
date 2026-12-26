/**
 * Focused, event-driven concurrency & race regression tests for `DesktopUpdateService`
 * (split out of the legacy Round-2/3 mega-tests in `updates.test.ts`, with zero wall-clock sleeps).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DesktopUpdateService } from "../src/main/update-service.js";
import {
  createControllableDownloadUpdater,
  createDeferred,
  createElectronUpdater6811AdapterMock,
  createMockAutoUpdater,
  fakeResponse,
  flushTurns,
  waitForState,
} from "./_helpers/update-test-harness.js";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeServerHealthzFetcher(feeds: Record<string, string | null>) {
  return async (input: string | URL | Request) => {
    const url = String(input);
    for (const [origin, feedUrl] of Object.entries(feeds)) {
      if (url === `${origin}/healthz` || url === `${origin}/api/control/healthz`) {
        const body: Record<string, unknown> = { ok: true, status: "ok", version: "3.0.0" };
        if (feedUrl) body.desktop_update_feed_url = feedUrl;
        return fakeResponse(JSON.stringify(body));
      }
    }
    return fakeResponse("not found", { status: 404 });
  };
}

// ── 1. Server switches during in-flight downloads ────────────────────────────────────────────────────────────────

test("Track 1 official auto-update download survives syncSession() server switch and offline mode to ready", async (t) => {
  const dir = makeTempDir(t, "aa-upd-track1-switch-");
  const mock = createMockAutoUpdater({
    available: { version: "3.0.1", releaseNotes: "Official 3.0.1" },
    holdDownload: true,
  });
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    config: { feedUrl: "https://www.agents-anywhere.com/api/download/v3/update" },
    fetcher: makeServerHealthzFetcher({ "https://v3.agents-anywhere.com": null }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checked = await svc.syncSession("https://v3.agents-anywhere.com/api/control");
  assert.equal(checked.status, "available");
  assert.equal(checked.isUnofficialUpdate, false);

  const dlPromise = svc.download({ silent: false });
  await waitForState(svc, (s) => s.status === "downloading", "track1 downloading");

  const afterSwitch = await svc.syncSession("https://selfhost.corp.test/api/control");
  assert.equal(afterSwitch.status, "downloading");
  assert.equal(afterSwitch.unofficialServerOrigin, "https://selfhost.corp.test");

  mock.emitProgress({ percent: 60, transferred: 60, total: 100, bytesPerSecond: 1000 });
  assert.equal(svc.getState().progressPercent, 60);

  await svc.syncSession(null);
  assert.equal(svc.getState().status, "downloading");

  mock.emitDownloaded({ version: "3.0.1", releaseNotes: "Official 3.0.1 final" });
  mock.resolveDownload();
  const finalState = await dlPromise;
  assert.equal(finalState.status, "ready");
  assert.equal(finalState.latestVersion, "3.0.1");
  assert.equal(finalState.progressPercent, 100);
  assert.equal(finalState.releaseNotes, "Official 3.0.1 final");
});

test("Track 2 official direct installer download survives syncSession() server switch to ready", async (t) => {
  const dir = makeTempDir(t, "aa-upd-track2-switch-");
  const bodyGate = createDeferred<void>();
  const svc = new DesktopUpdateService({
    directory: dir,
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
      if (url.endsWith("/healthz")) return fakeResponse(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }));
      if (url.endsWith("latest-mac.yml")) {
        return fakeResponse("version: 3.0.1\npath: AgentsAnywhere-3.0.1-mac-arm64.dmg\n", { contentType: "text/yaml" });
      }
      if (url.endsWith("AgentsAnywhere-3.0.1-mac-arm64.dmg")) {
        await bodyGate.promise;
        return fakeResponse(new Uint8Array([1, 2, 3, 4, 5, 6]), { contentType: "application/octet-stream", url });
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
  await waitForState(svc, (s) => s.status === "downloading", "track2 downloading");

  await svc.syncSession("https://other-server.corp.test");
  assert.equal(svc.getState().status, "downloading");

  bodyGate.resolve();
  const done = await dlPromise;
  assert.equal(done.status, "ready");
  assert.equal(done.latestVersion, "3.0.1");
});

test("Unofficial custom-feed download cancels cleanly on syncSession() server switch and ignores late events", async (t) => {
  const dir = makeTempDir(t, "aa-upd-unofficial-switch-");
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
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    config: { feedUrl: "https://www.agents-anywhere.com/api/download/v3/update" },
    fetcher: makeServerHealthzFetcher({
      "https://server-a.corp.test": "https://cdn-a.corp.test/update",
      "https://server-b.corp.test": "https://cdn-b.corp.test/update",
    }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const stateA = await svc.syncSession("https://server-a.corp.test");
  assert.equal(stateA.status, "available");
  assert.equal(stateA.isUnofficialUpdate, true);

  const dlA = svc.download({ silent: false });
  await waitForState(svc, (s) => s.status === "downloading", "unofficial downloading");

  const stateB = await svc.syncSession("https://server-b.corp.test");
  await dlA;
  assert.equal(stateB.status, "available");
  assert.equal(stateB.latestVersion, "3.0.6");
  assert.equal(stateB.updateSourceOrigin, "https://cdn-b.corp.test");

  mock.emitDownloaded({ version: "3.0.5", releaseNotes: "Late A" });
  assert.equal(svc.getState().status, "available");
  assert.equal(svc.getState().latestVersion, "3.0.6");
});

// ── 2. Same-version cancel + immediate redownload races ──────────────────────────────────────────────────────────

test("Same-version cancel + immediate redownload waits for A to settle and ignores all late A events", async (t) => {
  const dir = makeTempDir(t, "aa-upd-cancel-redownload-");
  const mock = createControllableDownloadUpdater();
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
  const dlA = svc.download({ silent: false });
  await mock.waitForRun(1);

  svc.cancel();
  assert.equal(mock.runs[0]!.signal?.aborted, true);
  const dlB = svc.download({ silent: false });
  await flushTurns();
  assert.equal(svc.getState().status, "downloading");
  assert.equal(mock.runs.length, 1, "download B must wait for cancelled A to settle");

  mock.emitProgress({ percent: 99, transferred: 99, total: 100, bytesPerSecond: 1000 });
  mock.emitDownloaded({ version: "3.0.0-beta.12", releaseNotes: "Late from A" });
  mock.emitError(new Error("Late cancellation error from A"));
  assert.equal(svc.getState().status, "downloading");
  assert.equal(svc.getState().progressPercent, 0);

  mock.runs[0]!.reject(new Error("Download A cancelled"));
  await dlA;
  await mock.waitForRun(2);
  assert.equal(svc.getState().status, "downloading");

  mock.emitProgress({ percent: 45, transferred: 45, total: 100, bytesPerSecond: 2000 });
  assert.equal(svc.getState().progressPercent, 45);
  mock.emitDownloaded({ version: "3.0.0-beta.12", releaseNotes: "Fresh from B" });
  assert.equal(svc.getState().status, "downloading", "ready waits for B's Promise to resolve");

  mock.runs[1]!.resolve();
  const finalB = await dlB;
  assert.equal(finalB.status, "ready");
  assert.equal(finalB.releaseNotes, "Fresh from B");
  assert.equal(finalB.progressPercent, 100);
});

test("Stray late update-downloaded from cancelled A never marks redownload B ready prematurely", async (t) => {
  const dir = makeTempDir(t, "aa-upd-stray-downloaded-");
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
  const dlA = svc.download({ silent: false });
  await mock.waitForDownloadCalls(1);
  svc.cancel();
  await dlA;

  const dlB = svc.download({ silent: false });
  await mock.waitForDownloadCalls(2);
  assert.equal(svc.getState().status, "downloading");

  mock.emitDownloaded({ version: "3.0.0-beta.12", releaseNotes: "Stray late A" });
  assert.equal(svc.getState().status, "downloading");

  mock.rejectDownload(new Error("Network dropped during B"));
  const failedB = await dlB;
  assert.equal(failedB.status, "error");
  assert.equal(failedB.error, "downloadFailed");
});

// ── 3. Underlying checkForUpdates() serialization across server switches ─────────────────────────────────────────

test("Switching self-hosted A -> official serializes checkForUpdates() and downloads only official release", async (t) => {
  const dir = makeTempDir(t, "aa-upd-ser-a-to-off-");
  const mock = createElectronUpdater6811AdapterMock();
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: { feedUrl: "https://feed.test/update" },
    fetcher: makeServerHealthzFetcher({
      "https://selfhost-a.corp.test": "https://cdn-a.test/update",
      "https://v3.agents-anywhere.com": null,
    }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checkA = svc.syncSession("https://selfhost-a.corp.test");
  await mock.waitForCheckRun(1);
  assert.equal(mock.checkRuns[0]!.feedUrl, "https://cdn-a.test/update");

  const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
  await flushTurns();
  assert.equal(mock.configureCalls.length, 1);
  assert.equal(mock.configureCalls.some((c) => c.whileCheckInFlight), false);
  assert.equal(mock.getReusedCheckPromiseCount(), 0);

  mock.checkRuns[0]!.resolve({ version: "3.0.5", releaseNotes: "Unofficial A build" });
  await checkA;
  await mock.waitForCheckRun(2);
  assert.equal(mock.downloadedFrom.length, 0);
  assert.equal(mock.checkRuns[1]!.feedUrl, "https://feed.test/update");
  assert.equal(mock.checkRuns[1]!.cfg.autoInstallOnAppQuit, true);

  mock.checkRuns[1]!.resolve({ version: "3.0.1", releaseNotes: "Official 3.0.1" });
  await checkOfficial;
  const finalState = await waitForState(svc, (s) => s.status === "ready", "official ready");
  assert.equal(finalState.latestVersion, "3.0.1");
  assert.equal(finalState.isUnofficialUpdate, false);
  assert.equal(finalState.updateSourceOrigin, "https://feed.test");
  assert.deepEqual(mock.downloadedFrom, [{ feedUrl: "https://feed.test/update", version: "3.0.1" }]);
});

test("Switching self-hosted A (newer) -> official (upToDate) settles to upToDate with zero downloads", async (t) => {
  const dir = makeTempDir(t, "aa-upd-ser-a-to-uptodate-");
  const mock = createElectronUpdater6811AdapterMock();
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: { feedUrl: "https://feed.test/update" },
    fetcher: makeServerHealthzFetcher({
      "https://selfhost-a.corp.test": "https://cdn-a.test/update",
      "https://v3.agents-anywhere.com": null,
    }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checkA = svc.syncSession("https://selfhost-a.corp.test");
  await mock.waitForCheckRun(1);
  const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
  await flushTurns();

  mock.checkRuns[0]!.resolve({ version: "3.0.5", releaseNotes: "Unofficial A" });
  await checkA;
  await mock.waitForCheckRun(2);
  assert.equal(mock.checkRuns[1]!.feedUrl, "https://feed.test/update");

  mock.checkRuns[1]!.resolve({ version: "3.0.0" });
  const finalState = await checkOfficial;
  await flushTurns();
  assert.equal(finalState.status, "upToDate");
  assert.equal(finalState.isUnofficialUpdate, false);
  assert.equal(mock.downloadedFrom.length, 0);
});

test("Switching official -> self-hosted B preserves unofficial classification and supports manual download", async (t) => {
  const dir = makeTempDir(t, "aa-upd-ser-off-to-b-");
  const mock = createElectronUpdater6811AdapterMock();
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: true,
    config: { feedUrl: "https://feed.test/update" },
    fetcher: makeServerHealthzFetcher({
      "https://v3.agents-anywhere.com": null,
      "https://selfhost-b.corp.test": "https://cdn-b.test/update",
    }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
  await mock.waitForCheckRun(1);
  const checkB = svc.syncSession("https://selfhost-b.corp.test");
  await flushTurns();
  assert.equal(mock.configureCalls.length, 1);

  mock.checkRuns[0]!.resolve({ version: "3.0.1", releaseNotes: "Official 3.0.1" });
  await checkOfficial;
  await mock.waitForCheckRun(2);
  assert.equal(mock.checkRuns[1]!.feedUrl, "https://cdn-b.test/update");
  assert.equal(mock.checkRuns[1]!.cfg.autoInstallOnAppQuit, false);

  mock.checkRuns[1]!.resolve({ version: "3.0.6", releaseNotes: "Self-hosted B build" });
  const stateB = await checkB;
  await flushTurns();
  assert.equal(stateB.status, "available");
  assert.equal(stateB.isUnofficialUpdate, true);
  assert.equal(stateB.unofficialServerOrigin, "https://selfhost-b.corp.test");
  assert.equal(mock.downloadedFrom.length, 0);

  const manualDownloaded = await svc.download({ silent: false });
  assert.equal(manualDownloaded.status, "ready");
  assert.deepEqual(mock.downloadedFrom, [{ feedUrl: "https://cdn-b.test/update", version: "3.0.6" }]);
});

test("Rapid triple switch A -> B -> official skips intermediate B completely", async (t) => {
  const dir = makeTempDir(t, "aa-upd-ser-triple-");
  const mock = createElectronUpdater6811AdapterMock();
  const svc = new DesktopUpdateService({
    directory: dir,
    currentVersion: "3.0.0",
    serverVersion: "3.0.0",
    defaultControlUrl: "https://v3.agents-anywhere.com/api/control",
    platform: "darwin",
    isPackaged: true,
    initialAutoDownload: false,
    config: { feedUrl: "https://feed.test/update" },
    fetcher: makeServerHealthzFetcher({
      "https://selfhost-a.corp.test": "https://cdn-a.test/update",
      "https://selfhost-b.corp.test": "https://cdn-b.test/update",
      "https://v3.agents-anywhere.com": null,
    }),
    openInstaller: async () => undefined,
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  const checkA = svc.syncSession("https://selfhost-a.corp.test");
  await mock.waitForCheckRun(1);
  const checkB = svc.syncSession("https://selfhost-b.corp.test");
  await flushTurns();
  const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
  await checkB;
  assert.equal(mock.checkRuns.length, 1);

  mock.checkRuns[0]!.resolve({ version: "3.0.5" });
  await checkA;
  await mock.waitForCheckRun(2);
  assert.equal(mock.checkRuns.length, 2);
  assert.equal(mock.checkRuns[1]!.feedUrl, "https://feed.test/update");
  assert.equal(mock.getReusedCheckPromiseCount(), 0);
  assert.equal(mock.configureCalls.some((c) => c.whileCheckInFlight), false);

  mock.checkRuns[1]!.resolve({ version: "3.0.2" });
  const finalState = await checkOfficial;
  assert.equal(finalState.status, "available");
  assert.equal(finalState.latestVersion, "3.0.2");
  assert.equal(finalState.isUnofficialUpdate, false);
});

// ── 4. Late global error isolation & fail-closed install/signature guarantees ────────────────────────────────────

test("Cancelled download A late global error leaves B healthy, while async install error triggers rollback once", async (t) => {
  const dir = makeTempDir(t, "aa-upd-late-err-install-");
  const mock = createControllableDownloadUpdater();
  let rollbackCount = 0;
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
    onQuitAndInstallFailed: async () => {
      rollbackCount += 1;
    },
    autoUpdater: mock.adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  await svc.check({ manual: true });
  const dlA = svc.download({ silent: false });
  await mock.waitForRun(1);
  svc.cancel();
  mock.runs[0]!.reject(new Error("Download A cancelled"));
  await dlA;

  const dlB = svc.download({ silent: false });
  await mock.waitForRun(2);
  mock.emitError(new Error("Late socket hang up from cancelled download A"));
  await flushTurns();
  assert.equal(svc.getState().status, "downloading");
  assert.equal(mock.runs[1]!.signal?.aborted, false);

  mock.emitProgress({ percent: 80, transferred: 80, total: 100, bytesPerSecond: 5000 });
  mock.emitDownloaded({ version: "3.0.0-beta.12", releaseNotes: "Healthy B" });
  mock.runs[1]!.resolve();
  const readyB = await dlB;
  assert.equal(readyB.status, "ready");
  assert.equal(readyB.releaseNotes, "Healthy B");

  const installing = await svc.install();
  assert.equal(installing.status, "installing");
  mock.emitError(new Error("Squirrel helper failed asynchronously"));
  const failed = await waitForState(svc, (s) => s.status === "error", "installFailed state");
  assert.equal(failed.error, "installFailed");
  assert.equal(failed.errorDetail, "Squirrel helper failed asynchronously");
  assert.equal(rollbackCount, 1);
});

test("Real download B rejection still fails cleanly after ignoring cancelled A's late global error", async (t) => {
  const dir = makeTempDir(t, "aa-upd-real-b-reject-");
  const mock = createControllableDownloadUpdater();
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
  const dlA = svc.download({ silent: false });
  await mock.waitForRun(1);
  svc.cancel();
  mock.runs[0]!.reject(new Error("Download A cancelled"));
  await dlA;

  const dlB = svc.download({ silent: false });
  await mock.waitForRun(2);
  mock.emitError(new Error("Stale late error from A"));
  assert.equal(svc.getState().status, "downloading");

  const realErrB = new Error("net::ERR_CONNECTION_RESET during B");
  mock.emitError(realErrB);
  mock.runs[1]!.reject(realErrB);
  const failedB = await dlB;
  assert.equal(failedB.status, "error");
  assert.equal(failedB.error, "downloadFailed");
  assert.equal(failedB.errorDetail, "net::ERR_CONNECTION_RESET during B");
});

test("Signature verification failure via onError during download fails closed immediately", async (t) => {
  const dir = makeTempDir(t, "aa-upd-sig-fail-closed-");
  const mock = createControllableDownloadUpdater();
  let installerFetches = 0;
  const svc = new DesktopUpdateService({
    directory: dir,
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
  await mock.waitForRun(1);

  mock.emitError(new Error("Code signature at URL failed to pass validation"));
  assert.equal(svc.getState().status, "error");
  assert.equal(svc.getState().error, "downloadFailed");
  assert.equal(svc.getState().mode, "auto");
  assert.equal(mock.runs[0]!.signal?.aborted, true);
  assert.equal(installerFetches, 0);

  mock.runs[0]!.resolve();
  const afterResolve = await dlB;
  assert.equal(afterResolve.status, "error");
  assert.equal(afterResolve.error, "downloadFailed");
  assert.equal(installerFetches, 0);
});
