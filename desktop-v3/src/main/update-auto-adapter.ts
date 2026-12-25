/**
 * Electron `autoUpdater` adapter and check-feed serialization/binding primitives.
 *
 * Kept Electron-free at the module top level so both the `electron-updater` wrapper
 * (`createAutoUpdaterAdapterFromElectronUpdater`) and download feed-binding guards can
 * be unit-tested in pure Node without importing Electron runtime modules.
 */

import { compareUpdateVersions } from "./update-version.js";

export interface AutoUpdaterUpdateInfo {
  version: string;
  releaseNotes?: string | Array<{ version?: string; note?: string | null }> | null;
  releaseDate?: string | null;
  tag?: string | null;
  files?: Array<{ url?: string }>;
}

export interface AutoUpdaterProgressInfo {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export type AutoUpdaterFeedConfig =
  | {
      provider?: "generic";
      feedUrl: string;
      allowPrerelease: boolean;
      channel?: string;
      autoInstallOnAppQuit?: boolean;
    }
  | {
      provider: "github";
      owner: string;
      repo: string;
      allowPrerelease: boolean;
      autoInstallOnAppQuit?: boolean;
    };

export interface AutoUpdaterAdapter {
  configure(options: AutoUpdaterFeedConfig): void;
  checkForUpdates(): Promise<AutoUpdaterUpdateInfo | null>;
  downloadUpdate(signal?: AbortSignal): Promise<void>;
  quitAndInstall(options?: { silent?: boolean }): void;
  onDownloadProgress(listener: (info: AutoUpdaterProgressInfo) => void): () => void;
  onUpdateDownloaded(listener: (info: AutoUpdaterUpdateInfo) => void): () => void;
  onError(listener: (err: Error) => void): () => void;
  dispose?(): void;
}

/**
 * Exact feed identity bound to an individual underlying `autoUpdater.checkForUpdates()` call.
 * Prevents a check executed against feed A (e.g. a self-hosted server feed) from ever being
 * attributed to feed B or the official feed when switching servers or channels.
 */
export interface AutoUpdaterCheckIdentity {
  id: number;
  checkGeneration: number;
  sessionGeneration: number;
  provider: "generic" | "github";
  feedUrl: string;
  feedOrigin: string | null;
  channel: string;
  allowPrerelease: boolean;
  isUnofficial: boolean;
  serverUrl: string | null;
  serverOrigin: string | null;
  autoInstallOnAppQuit: boolean;
  resolvedVersion: string | null;
}

export interface ElectronCancellationTokenLike {
  cancel(): void;
}

export type ElectronCancellationTokenCtor = new () => ElectronCancellationTokenLike;

export interface ElectronAutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  autoRunAppAfterInstall: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  logger: unknown;
  setFeedURL(
    options:
      | { provider: "github"; owner: string; repo: string }
      | { provider: "generic"; url: string; channel?: string },
  ): void;
  checkForUpdates(): Promise<{
    isUpdateAvailable?: boolean;
    updateInfo?: AutoUpdaterUpdateInfo | null;
  } | null>;
  downloadUpdate(cancellationToken?: ElectronCancellationTokenLike): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  on(event: "download-progress", listener: (info: AutoUpdaterProgressInfo) => void): unknown;
  on(event: "update-downloaded", listener: (info: AutoUpdaterUpdateInfo) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  off(event: "download-progress", listener: (info: AutoUpdaterProgressInfo) => void): unknown;
  off(event: "update-downloaded", listener: (info: AutoUpdaterUpdateInfo) => void): unknown;
  off(event: "error", listener: (err: Error) => void): unknown;
}

/**
 * Waits until `prior` settles or `signal` aborts, whichever happens first.
 */
export function waitForSettlementOrAbort(
  prior: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    void prior.finally(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

/**
 * Verifies that the last completed underlying `autoUpdater.checkForUpdates()` matches the
 * candidate about to be downloaded via `autoUpdater.downloadUpdate()`. Fails closed if a
 * cross-feed or stale check ever left the singleton updater pointing at a different source.
 */
export function doesCompletedCheckMatchDownload(
  completed: AutoUpdaterCheckIdentity | null,
  target: {
    expectedVersion: string;
    feedUrl: string | null;
    sourceOrigin: string | null;
    isUnofficial: boolean;
  },
): boolean {
  if (!completed) return false;
  if (completed.isUnofficial !== target.isUnofficial) return false;
  if (target.feedUrl && completed.feedUrl !== target.feedUrl) return false;
  if (target.sourceOrigin !== completed.feedOrigin) return false;
  if (
    !completed.resolvedVersion ||
    compareUpdateVersions(completed.resolvedVersion, target.expectedVersion) !== 0
  ) {
    return false;
  }
  return true;
}

/**
 * Wraps an `electron-updater` `AppUpdater` instance with serialized `setFeedURL` /
 * `checkForUpdates()` execution so a concurrent check against a newly configured feed never
 * reuses `electron-updater`'s internal in-flight `this.checkForUpdatesPromise` from a prior feed.
 */
export function createAutoUpdaterAdapterFromElectronUpdater(
  updater: ElectronAutoUpdaterLike,
  CancellationTokenCtor?: ElectronCancellationTokenCtor,
  platform: NodeJS.Platform = process.platform,
): AutoUpdaterAdapter {
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.autoRunAppAfterInstall = true;
  updater.allowDowngrade = false;
  updater.logger = null;

  let desiredConfig: AutoUpdaterFeedConfig | null = null;
  let appliedConfig: AutoUpdaterFeedConfig | null = null;
  let inFlightCheckSettlement: Promise<void> | null = null;

  const applyConfig = (options: AutoUpdaterFeedConfig): void => {
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = options.autoInstallOnAppQuit ?? true;
    updater.allowPrerelease = options.allowPrerelease;
    updater.allowDowngrade = false;
    if (options.provider === "github") {
      updater.setFeedURL({
        provider: "github",
        owner: options.owner,
        repo: options.repo,
      });
    } else {
      updater.setFeedURL({
        provider: "generic",
        url: options.feedUrl,
        ...(options.channel ? { channel: options.channel } : {}),
      });
    }
    appliedConfig = options;
  };

  return {
    configure(options) {
      desiredConfig = options;
      // Never mutate `updater.setFeedURL` / `autoInstallOnAppQuit` while an underlying
      // `updater.checkForUpdates()` is still pending; `checkForUpdates()` will apply the
      // requested configuration right after the prior underlying check settles.
      if (!inFlightCheckSettlement) {
        applyConfig(options);
      }
    },
    async checkForUpdates() {
      const requestedConfig = desiredConfig;
      while (inFlightCheckSettlement) {
        await inFlightCheckSettlement;
      }
      if (requestedConfig && appliedConfig !== requestedConfig) {
        applyConfig(requestedConfig);
      }
      const rawPromise = updater.checkForUpdates();
      let settlement: Promise<void> | null = null;
      const clear = () => {
        if (settlement && inFlightCheckSettlement === settlement) {
          inFlightCheckSettlement = null;
        }
      };
      settlement = rawPromise.then(clear, clear);
      inFlightCheckSettlement = settlement;
      try {
        const result = await rawPromise;
        if (!result || result.isUpdateAvailable === false || !result.updateInfo?.version) {
          return null;
        }
        const info = result.updateInfo;
        return {
          version: info.version,
          releaseNotes: info.releaseNotes,
          releaseDate: info.releaseDate,
          ...(typeof info.tag === "string" ? { tag: info.tag } : {}),
          ...(Array.isArray(info.files) ? { files: info.files } : {}),
        };
      } finally {
        clear();
      }
    },
    async downloadUpdate(signal) {
      if (!signal || !CancellationTokenCtor) {
        await updater.downloadUpdate();
        return;
      }
      const token = new CancellationTokenCtor();
      const onAbort = () => token.cancel();
      if (signal.aborted) {
        token.cancel();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        await updater.downloadUpdate(token);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    quitAndInstall(options) {
      // On Windows NSIS (`oneClick: false`), passing `isSilent = true` (`/S`) + `isForceRunAfter = true`
      // (`--force-run`) performs an in-place silent upgrade with zero interactive setup wizard and
      // automatically relaunches the new version immediately after files are replaced.
      const isSilent = platform === "win32" ? true : Boolean(options?.silent);
      updater.quitAndInstall(isSilent, true);
    },
    onDownloadProgress(listener) {
      const handler = (info: AutoUpdaterProgressInfo) => listener(info);
      updater.on("download-progress", handler);
      return () => updater.off("download-progress", handler);
    },
    onUpdateDownloaded(listener) {
      const handler = (info: AutoUpdaterUpdateInfo) => listener(info);
      updater.on("update-downloaded", handler);
      return () => updater.off("update-downloaded", handler);
    },
    onError(listener) {
      const handler = (err: Error) => listener(err);
      updater.on("error", handler);
      return () => updater.off("error", handler);
    },
  };
}

/**
 * Wraps `electron-updater`'s singleton `autoUpdater` lazily so Node unit tests never trigger
 * Electron runtime imports.
 */
export async function createElectronAutoUpdaterAdapter(): Promise<AutoUpdaterAdapter> {
  const mod = await import("electron-updater");
  const fallbackDefault = (mod as unknown as {
    default?: {
      autoUpdater?: typeof mod.autoUpdater;
      CancellationToken?: typeof mod.CancellationToken;
    };
  }).default;
  const updater = mod.autoUpdater ?? fallbackDefault?.autoUpdater;
  const CancellationTokenCtor = mod.CancellationToken ?? fallbackDefault?.CancellationToken;
  if (!updater) {
    throw new Error("electron-updater did not export autoUpdater");
  }
  return createAutoUpdaterAdapterFromElectronUpdater(
    updater as unknown as ElectronAutoUpdaterLike,
    CancellationTokenCtor as unknown as ElectronCancellationTokenCtor | undefined,
  );
}
