import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AppUpdater, CancellationToken } from "electron-updater";
import type { DownloadUpdateOptions } from "electron-updater/out/AppUpdater.js";

import {
  createAutoUpdaterAdapterFromElectronUpdater,
  doesCompletedCheckMatchDownload,
  type AutoUpdaterCheckIdentity,
  type AutoUpdaterUpdateInfo,
  type ElectronAutoUpdaterLike,
} from "../src/main/update-auto-adapter.js";
import { DesktopUpdateService } from "../src/main/update-service.js";
import { flushTurns, waitForState, waitUntil } from "./_helpers/update-test-harness.js";

/**
 * Faithfully simulates `electron-updater@6.8.11` `AppUpdater.js:234-275`:
 * - `setFeedURL` replaces the active provider immediately.
 * - `checkForUpdates()` returns the SAME in-flight `checkForUpdatesPromise` if called again
 *   before the previous check settles.
 */
function createElectronUpdater6811Mock() {
  let currentFeedUrl = "";
  let checkForUpdatesPromise: Promise<{
    isUpdateAvailable?: boolean;
    updateInfo?: AutoUpdaterUpdateInfo | null;
  } | null> | null = null;
  const setFeedCalls: Array<{ feedUrl: string; whileInFlight: boolean }> = [];
  const startedChecks: Array<{
    feedUrl: string;
    resolve: (result: { isUpdateAvailable?: boolean; updateInfo?: AutoUpdaterUpdateInfo | null } | null) => void;
    reject: (err: Error) => void;
  }> = [];
  const reusedPromiseCount = { value: 0 };

  const updater: ElectronAutoUpdaterLike = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    autoRunAppAfterInstall: true,
    allowPrerelease: false,
    allowDowngrade: false,
    logger: console,
    setFeedURL(options) {
      const feedUrl =
        options.provider === "github"
          ? `https://github.com/${options.owner}/${options.repo}`
          : options.url;
      setFeedCalls.push({ feedUrl, whileInFlight: checkForUpdatesPromise !== null });
      currentFeedUrl = feedUrl;
    },
    checkForUpdates() {
      if (checkForUpdatesPromise !== null) {
        reusedPromiseCount.value += 1;
        return checkForUpdatesPromise;
      }
      const feedAtStart = currentFeedUrl;
      const promise = new Promise<{
        isUpdateAvailable?: boolean;
        updateInfo?: AutoUpdaterUpdateInfo | null;
      } | null>((resolve, reject) => {
        startedChecks.push({ feedUrl: feedAtStart, resolve, reject });
      })
        .then((res) => {
          checkForUpdatesPromise = null;
          return res;
        })
        .catch((err) => {
          checkForUpdatesPromise = null;
          throw err;
        });
      checkForUpdatesPromise = promise;
      return promise;
    },
    async downloadUpdate() {
      return [];
    },
    quitAndInstall() {},
    on() {
      return updater;
    },
    off() {
      return updater;
    },
  };

  return { updater, setFeedCalls, startedChecks, reusedPromiseCount };
}

test("createAutoUpdaterAdapterFromElectronUpdater serializes setFeedURL and checkForUpdates against electron-updater@6.8.11 promise reuse", async () => {
  const mock = createElectronUpdater6811Mock();
  const adapter = createAutoUpdaterAdapterFromElectronUpdater(mock.updater);

  // Start check A on unofficial feed A.
  adapter.configure({
    provider: "generic",
    feedUrl: "https://cdn-a.test/update",
    allowPrerelease: false,
    channel: "latest",
    autoInstallOnAppQuit: false,
  });
  const checkA = adapter.checkForUpdates();
  assert.equal(mock.startedChecks.length, 1);
  assert.equal(mock.startedChecks[0]!.feedUrl, "https://cdn-a.test/update");

  // While A is still pending, configure official feed and request check B directly on the adapter.
  adapter.configure({
    provider: "generic",
    feedUrl: "https://feed.test/update",
    allowPrerelease: false,
    channel: "latest",
    autoInstallOnAppQuit: true,
  });
  const checkB = adapter.checkForUpdates();
  await flushTurns();

  // Neither `setFeedURL` nor `checkForUpdates` may overlap with in-flight check A.
  assert.equal(mock.setFeedCalls.length, 1, "setFeedURL must NOT run while check A is in flight");
  assert.equal(mock.setFeedCalls.some((c) => c.whileInFlight), false);
  assert.equal(mock.startedChecks.length, 1);
  assert.equal(mock.reusedPromiseCount.value, 0, "must NEVER reuse electron-updater checkForUpdatesPromise");
  assert.equal(mock.updater.autoInstallOnAppQuit, false, "must NOT mutate autoInstallOnAppQuit mid-check");

  // Settle check A -> check B now configures official feed and starts a fresh underlying check.
  mock.startedChecks[0]!.resolve({
    isUpdateAvailable: true,
    updateInfo: { version: "3.0.5", releaseNotes: "Unofficial A" },
  });
  const resA = await checkA;
  assert.equal(resA?.version, "3.0.5");

  await waitUntil(() => mock.startedChecks.length >= 2, "check B start");
  assert.equal(mock.startedChecks.length, 2);
  assert.equal(mock.startedChecks[1]!.feedUrl, "https://feed.test/update");
  assert.equal(mock.updater.autoInstallOnAppQuit, true);
  assert.equal(mock.reusedPromiseCount.value, 0);

  mock.startedChecks[1]!.resolve({
    isUpdateAvailable: true,
    updateInfo: { version: "3.0.1", releaseNotes: "Official" },
  });
  const resB = await checkB;
  assert.equal(resB?.version, "3.0.1");

  // Verify `isUpdateAvailable: false` returns null instead of leaking an unavailable UpdateInfo.
  const checkC = adapter.checkForUpdates();
  await waitUntil(() => mock.startedChecks.length >= 3, "check C start");
  mock.startedChecks[2]!.resolve({
    isUpdateAvailable: false,
    updateInfo: { version: "3.0.9" },
  });
  assert.equal(await checkC, null);
});

test("doesCompletedCheckMatchDownload enforces exact feed URL, origin, trust tier, and version binding", () => {
  const officialCheck: AutoUpdaterCheckIdentity = {
    id: 1,
    checkGeneration: 1,
    sessionGeneration: 1,
    provider: "generic",
    feedUrl: "https://feed.test/update",
    feedOrigin: "https://feed.test",
    channel: "latest",
    allowPrerelease: false,
    isUnofficial: false,
    serverUrl: "https://v3.agents-anywhere.com/api/control",
    serverOrigin: "https://v3.agents-anywhere.com",
    autoInstallOnAppQuit: true,
    resolvedVersion: "3.0.1",
  };

  assert.equal(
    doesCompletedCheckMatchDownload(officialCheck, {
      expectedVersion: "3.0.1",
      feedUrl: "https://feed.test/update",
      sourceOrigin: "https://feed.test",
      isUnofficial: false,
    }),
    true,
  );
  assert.equal(
    doesCompletedCheckMatchDownload(null, {
      expectedVersion: "3.0.1",
      feedUrl: "https://feed.test/update",
      sourceOrigin: "https://feed.test",
      isUnofficial: false,
    }),
    false,
  );
  assert.equal(
    doesCompletedCheckMatchDownload(
      { ...officialCheck, feedUrl: "https://cdn-a.test/update", feedOrigin: "https://cdn-a.test", isUnofficial: true },
      {
        expectedVersion: "3.0.1",
        feedUrl: "https://feed.test/update",
        sourceOrigin: "https://feed.test",
        isUnofficial: false,
      },
    ),
    false,
  );
  assert.equal(
    doesCompletedCheckMatchDownload(officialCheck, {
      expectedVersion: "3.0.5",
      feedUrl: "https://feed.test/update",
      sourceOrigin: "https://feed.test",
      isUnofficial: false,
    }),
    false,
  );
});

test("real electron-updater@6.8.11 AppUpdater integration: switching self-hosted A -> official never leaks A's checkForUpdatesPromise or downloads from A", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-real-electron-updater-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let resolveCdnA!: (yaml: string) => void;
  const cdnAPromise = new Promise<string>((resolve) => {
    resolveCdnA = resolve;
  });
  const httpRequests: string[] = [];
  const downloads: Array<{ baseUrl: string; version: string }> = [];

  class HeadlessTestAppUpdater extends AppUpdater {
    constructor(userDataPath: string) {
      super(null, {
        version: "3.0.0",
        name: "Agents Anywhere",
        isPackaged: true,
        appUpdateConfigPath: path.join(userDataPath, "app-update.yml"),
        userDataPath,
        baseCachePath: path.join(userDataPath, "cache"),
        whenReady: () => Promise.resolve(),
        quit: () => undefined,
        relaunch: () => undefined,
        onQuit: () => undefined,
      });
      // Inject an in-memory HTTP executor matching `Provider.httpRequest()` without needing Electron net.
      (this as unknown as { httpExecutor: unknown }).httpExecutor = {
        async request(options: { hostname?: string; path?: string; protocol?: string }) {
          const fullUrl = `${options.protocol ?? "https:"}//${options.hostname ?? ""}${options.path ?? ""}`;
          httpRequests.push(fullUrl);
          if (options.hostname === "cdn-a.test") {
            return await cdnAPromise;
          }
          if (options.hostname === "feed.test") {
            return [
              "version: 3.0.1",
              "files:",
              "  - url: AgentsAnywhere-3.0.1-mac-arm64.zip",
              "    sha512: official-sha512==",
              "path: AgentsAnywhere-3.0.1-mac-arm64.zip",
              "sha512: official-sha512==",
              "releaseDate: '2026-12-19T00:00:00.000Z'",
            ].join("\n");
          }
          throw new Error(`Unexpected request: ${fullUrl}`);
        },
      };
    }

    protected override async doDownloadUpdate(downloadUpdateOptions: DownloadUpdateOptions) {
      const providerWithBaseUrl = downloadUpdateOptions.updateInfoAndProvider.provider as unknown as {
        baseUrl?: URL;
      };
      const baseUrl = providerWithBaseUrl.baseUrl?.href ?? "";
      const version = downloadUpdateOptions.updateInfoAndProvider.info.version;
      downloads.push({ baseUrl, version });
      this.dispatchUpdateDownloaded({
        ...downloadUpdateOptions.updateInfoAndProvider.info,
        downloadedFile: path.join(dir, `update-${version}.zip`),
      });
      return { updateFile: path.join(dir, `update-${version}.zip`) };
    }

    override quitAndInstall(): void {}
  }

  const realUpdater = new HeadlessTestAppUpdater(dir);
  const adapter = createAutoUpdaterAdapterFromElectronUpdater(
    realUpdater as unknown as ElectronAutoUpdaterLike,
    CancellationToken,
  );

  const svc = new DesktopUpdateService({
    directory: path.join(dir, "updates"),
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
        return new Response(
          JSON.stringify({
            ok: true,
            status: "ok",
            version: "3.0.0",
            desktop_update_feed_url: "https://cdn-a.test/update",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://v3.agents-anywhere.com/api/control/healthz") {
        return new Response(JSON.stringify({ ok: true, status: "ok", version: "3.0.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    },
    openInstaller: async () => undefined,
    autoUpdater: adapter,
    onState: () => undefined,
  });
  t.after(() => svc.dispose());

  // 1. Start check on self-hosted Server A (`https://cdn-a.test/update` stays pending inside real AppUpdater).
  const checkA = svc.syncSession("https://selfhost-a.corp.test");
  await waitUntil(() => httpRequests.length >= 1, "initial cdn-a.test request");
  assert.equal(httpRequests.length, 1);
  assert.ok(httpRequests[0]!.startsWith("https://cdn-a.test/update/"));

  // 2. Switch back to Official server while real AppUpdater.checkForUpdatesPromise is still pending!
  const checkOfficial = svc.syncSession("https://v3.agents-anywhere.com/api/control");
  await flushTurns();
  assert.equal(httpRequests.length, 1, "official feed request must wait until cdn-a.test settles");
  assert.equal(downloads.length, 0);

  // 3. Resolve cdn-a.test with a HIGHER unofficial version 3.0.5 -> must be discarded!
  resolveCdnA(
    [
      "version: 3.0.5",
      "files:",
      "  - url: AgentsAnywhere-3.0.5-mac-arm64.zip",
      "    sha512: unofficial-sha512==",
      "path: AgentsAnywhere-3.0.5-mac-arm64.zip",
      "sha512: unofficial-sha512==",
      "releaseDate: '2026-12-19T00:00:00.000Z'",
    ].join("\n"),
  );
  await checkA;
  await checkOfficial;
  const finalState = await waitForState(svc, (s) => s.status === "ready", "official auto-download ready");

  assert.equal(finalState.status, "ready");
  assert.equal(finalState.latestVersion, "3.0.1");
  assert.equal(finalState.isUnofficialUpdate, false);
  assert.equal(finalState.updateSourceOrigin, "https://feed.test");
  assert.equal(httpRequests.length, 2);
  assert.ok(httpRequests[1]!.startsWith("https://feed.test/update/"));
  assert.deepEqual(downloads, [{ baseUrl: "https://feed.test/update/", version: "3.0.1" }]);
});
