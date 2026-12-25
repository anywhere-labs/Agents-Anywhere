/**
 * Shared deterministic test harness for Desktop update state-machine and adapter tests.
 * Replaces ad-hoc wall-clock `setTimeout` sleeps with event-driven signal waiters and
 * immediate macrotask flushing (`setImmediate`).
 */

import type { DesktopUpdateState } from "../../src/shared/bridge.js";
import type {
  AutoUpdaterAdapter,
  AutoUpdaterFeedConfig,
  AutoUpdaterProgressInfo,
  AutoUpdaterUpdateInfo,
  DesktopUpdateService,
} from "../../src/main/update-service.js";

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Yields across a few Node event-loop turns (`setImmediate`) without wall-clock `setTimeout` delays.
 * Useful when asserting that a rejected/blocked side effect does NOT happen.
 */
export async function flushTurns(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Waits deterministically until `predicate()` returns true, yielding via `setImmediate`
 * (zero fixed millisecond sleeps) with a generous ceiling to fail fast on deadlocks.
 */
export async function waitUntil(
  predicate: () => boolean,
  label = "condition",
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function waitForState(
  svc: DesktopUpdateService,
  predicate: (state: DesktopUpdateState) => boolean,
  label = "DesktopUpdateService state",
  timeoutMs = 2_000,
): Promise<DesktopUpdateState> {
  await waitUntil(() => predicate(svc.getState()), label, timeoutMs);
  return svc.getState();
}

export function fakeResponse(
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

export function createMockAutoUpdater(options?: {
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
    waitForDownloadCalls: (count: number) =>
      waitUntil(() => downloadCalls >= count, `downloadCalls >= ${count}`),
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

/**
 * Raw `AutoUpdaterAdapter` mock faithfully reproducing `electron-updater@6.8.11`
 * `AppUpdater.js:234-275` (`checkForUpdatesPromise` reuse + `updateInfoAndProvider` binding).
 */
export function createElectronUpdater6811AdapterMock() {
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
    waitForCheckRun: (count: number) =>
      waitUntil(() => checkRuns.length >= count, `checkRuns.length >= ${count}`),
    getReusedCheckPromiseCount: () => reusedCheckPromiseCount,
    emitError(err: Error) {
      for (const l of errorListeners) l(err);
    },
  };
}

/**
 * Controllable per-download-run `AutoUpdaterAdapter` for cancel/redownload & late-event race tests.
 */
export function createControllableDownloadUpdater(
  available: AutoUpdaterUpdateInfo = { version: "3.0.0-beta.12", releaseNotes: "Beta 12" },
) {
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
      return available;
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
    waitForRun: (count: number) => waitUntil(() => runs.length >= count, `download runs >= ${count}`),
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
}
