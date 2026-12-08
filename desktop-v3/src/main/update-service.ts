/**
 * Dual-track Desktop v3 update engine:
 *   1. Primary track: `electron-updater` Generic HTTPS Feed (`latest-mac.yml` / `latest.yml` /
 *      `latest-linux.yml`) for seamless background differential download + one-click quit-and-install.
 *   2. Fallback / v2-compatible track: Generic Feed YAML probe (for unpackaged/unsigned builds) and
 *      live Control Plane `/healthz` version check + streaming HTTPS installer download & open.
 */

import fs from "node:fs";
import * as path from "node:path";

import type {
  DesktopUpdateErrorCode,
  DesktopUpdatePreferences,
  DesktopUpdateState,
} from "../shared/bridge.js";
import { downloadDesktopInstaller, isValidUpdateUrl } from "./update-download.js";
import { compareUpdateVersions, isPrereleaseVersion } from "./update-version.js";

export interface AutoUpdaterUpdateInfo {
  version: string;
  releaseNotes?: string | Array<{ version?: string; note?: string | null }> | null;
  releaseDate?: string | null;
}

export interface AutoUpdaterProgressInfo {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

export interface AutoUpdaterAdapter {
  configure(options: {
    feedUrl: string;
    allowPrerelease: boolean;
    channel?: string;
  }): void;
  checkForUpdates(): Promise<AutoUpdaterUpdateInfo | null>;
  downloadUpdate(): Promise<void>;
  quitAndInstall(): void;
  onDownloadProgress(listener: (info: AutoUpdaterProgressInfo) => void): () => void;
  onUpdateDownloaded(listener: (info: AutoUpdaterUpdateInfo) => void): () => void;
  onError(listener: (err: Error) => void): () => void;
  dispose?(): void;
}

export interface DesktopUpdateConfig {
  feedUrl?: string;
  prereleaseFeedUrl?: string;
  downloadUrls?: Partial<Record<string, string>>;
  healthTimeoutMs?: number;
  downloadTimeoutMs?: number;
  periodicCheckIntervalMs?: number;
  startupCheckDelayMs?: number;
}

export interface DesktopUpdateServiceOptions {
  directory: string;
  currentVersion: string;
  /** Built-in sibling `server-v3` version recorded at build time (v2-compatible `/healthz` comparison). */
  serverVersion: string;
  platform: NodeJS.Platform;
  isPackaged: boolean;
  config: DesktopUpdateConfig;
  initialAutoDownload?: boolean;
  initialAllowPrerelease?: boolean;
  onPersistPreferences?: (prefs: Required<DesktopUpdatePreferences>) => void;
  fetcher: typeof fetch;
  openInstaller: (filePath: string) => Promise<void>;
  beforeQuitAndInstall?: () => Promise<void>;
  /** Rollback hook called if `beforeQuitAndInstall` or `autoUpdater.quitAndInstall` throws. */
  onQuitAndInstallFailed?: (err: unknown) => void | Promise<void>;
  autoUpdater?: AutoUpdaterAdapter | null;
  onState: (state: DesktopUpdateState) => void;
  allowInsecureLocalhost?: boolean;
  /** Wall-clock source override (tests). */
  now?: () => number;
}

interface PersistedUpdateState {
  ignoredVersions?: Record<string, string>;
}

interface ParsedGenericFeedYaml {
  version: string;
  path?: string;
  releaseDate?: string;
}

const DEFAULT_PERIODIC_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const DEFAULT_STARTUP_DELAY_MS = 15_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

function formatReleaseNotes(
  raw: AutoUpdaterUpdateInfo["releaseNotes"],
): string | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed || null;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .map((entry) => {
        const note = typeof entry?.note === "string" ? entry.note.trim() : "";
        if (!note) return "";
        return entry?.version ? `${entry.version}\n${note}` : note;
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join("\n\n") : null;
  }
  return null;
}

function feedYamlFilename(platform: NodeJS.Platform, allowPrerelease: boolean): string {
  const prefix = allowPrerelease ? "alpha" : "latest";
  if (platform === "darwin") return `${prefix}-mac.yml`;
  if (platform === "linux") return `${prefix}-linux.yml`;
  return `${prefix}.yml`;
}

export function parseGenericFeedYaml(content: string): ParsedGenericFeedYaml | null {
  const versionMatch = /^version:\s*['"]?([^\s'"]+)['"]?\s*$/m.exec(content);
  if (!versionMatch?.[1]) return null;
  const pathMatch = /^path:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(content);
  const dateMatch = /^releaseDate:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(content);
  return {
    version: versionMatch[1].trim(),
    ...(pathMatch?.[1] ? { path: pathMatch[1].trim() } : {}),
    ...(dateMatch?.[1] ? { releaseDate: dateMatch[1].trim() } : {}),
  };
}

function isSignatureOrUnsupportedAutoUpdateError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /code\s*sign|signature|shipit|squirrel|not\s*signed|readonly\s*volume|read-only|app\s*translocation|cannot\s*update\s*while\s*running/i.test(
    message,
  );
}

/**
 * Wraps `electron-updater`'s singleton `autoUpdater` lazily so Node unit tests never trigger
 * Electron runtime imports.
 */
export async function createElectronAutoUpdaterAdapter(): Promise<AutoUpdaterAdapter> {
  const mod = await import("electron-updater");
  const updater = mod.autoUpdater ?? (mod as unknown as { default?: { autoUpdater?: typeof mod.autoUpdater } }).default?.autoUpdater;
  if (!updater) {
    throw new Error("electron-updater did not export autoUpdater");
  }
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.autoRunAppAfterInstall = true;
  updater.allowDowngrade = false;
  updater.logger = null;

  return {
    configure({ feedUrl, allowPrerelease, channel }) {
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = true;
      updater.allowPrerelease = allowPrerelease;
      updater.allowDowngrade = false;
      updater.setFeedURL({
        provider: "generic",
        url: feedUrl,
        ...(channel ? { channel } : {}),
      });
    },
    async checkForUpdates() {
      const result = await updater.checkForUpdates();
      if (!result?.updateInfo?.version) return null;
      return {
        version: result.updateInfo.version,
        releaseNotes: result.updateInfo.releaseNotes,
        releaseDate: result.updateInfo.releaseDate,
      };
    },
    async downloadUpdate() {
      await updater.downloadUpdate();
    },
    quitAndInstall() {
      updater.quitAndInstall(false, true);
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

export class DesktopUpdateService {
  private state: DesktopUpdateState;
  private serverUrl: string | null = null;
  private generation = 0;
  private checkPromise: Promise<DesktopUpdateState> | null = null;
  private downloadPromise: Promise<DesktopUpdateState> | null = null;
  private checkAbort: AbortController | null = null;
  private downloadAbort: AbortController | null = null;
  private installerPath: string | null = null;
  private installerVersion: string | null = null;
  private feedInstallerUrl: string | null = null;
  private serverDownloadUrls: Partial<Record<string, string>> | null = null;
  private serverFeedUrl: string | null = null;
  private autoInstallDisabled = false;
  private disposed = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private nextPeriodicDueAtMs = 0;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(private readonly options: DesktopUpdateServiceOptions) {
    const defaultAllowPrerelease =
      options.initialAllowPrerelease ?? isPrereleaseVersion(options.currentVersion);
    const defaultAutoDownload = options.initialAutoDownload ?? true;
    const initialCanAutoInstall = this.canUseAutoUpdater(defaultAllowPrerelease);
    this.state = {
      revision: 0,
      currentVersion: options.currentVersion,
      latestVersion: null,
      releaseNotes: null,
      releaseDate: null,
      status: "idle",
      mode: initialCanAutoInstall ? "auto" : "installer",
      source: null,
      canAutoInstall: initialCanAutoInstall,
      autoDownload: defaultAutoDownload,
      allowPrerelease: defaultAllowPrerelease,
      ignored: false,
      dialogOpen: false,
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes: null,
      bytesPerSecond: null,
      lastCheckedAt: null,
      error: null,
      errorDetail: null,
    };

    if (options.autoUpdater) {
      this.unsubscribers.push(
        options.autoUpdater.onDownloadProgress((info) => {
          if (this.disposed || this.state.mode !== "auto") return;
          if (this.state.status !== "downloading") return;
          const pct = Number.isFinite(info.percent)
            ? Math.max(0, Math.min(100, Math.round(info.percent)))
            : info.total > 0
              ? Math.min(100, Math.round((info.transferred / info.total) * 100))
              : null;
          this.publish({
            progressPercent: pct,
            downloadedBytes: Math.max(0, Math.round(info.transferred || 0)),
            totalBytes: info.total > 0 ? Math.round(info.total) : null,
            bytesPerSecond: info.bytesPerSecond > 0 ? Math.round(info.bytesPerSecond) : null,
          });
        }),
        options.autoUpdater.onUpdateDownloaded((info) => {
          if (this.disposed || this.state.mode !== "auto") return;
          this.publish({
            status: "ready",
            latestVersion: info.version || this.state.latestVersion,
            releaseNotes: formatReleaseNotes(info.releaseNotes) ?? this.state.releaseNotes,
            releaseDate: info.releaseDate ?? this.state.releaseDate,
            progressPercent: 100,
            downloadedBytes: this.state.totalBytes ?? this.state.downloadedBytes,
            bytesPerSecond: null,
            error: null,
            errorDetail: null,
          });
        }),
        options.autoUpdater.onError((err) => {
          if (this.disposed) return;
          if (isSignatureOrUnsupportedAutoUpdateError(err)) {
            this.autoInstallDisabled = true;
          }
        }),
      );
    }
    this.cleanupDownloadsDir(null);
  }

  private cleanupDownloadsDir(keepPath: string | null): void {
    const downloadsDir = path.join(this.options.directory, "downloads");
    try {
      if (!fs.existsSync(downloadsDir)) return;
      const keepResolved = keepPath ? path.resolve(keepPath) : null;
      for (const name of fs.readdirSync(downloadsDir)) {
        const full = path.resolve(path.join(downloadsDir, name));
        if (keepResolved && full === keepResolved) continue;
        try {
          fs.rmSync(full, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    } catch {
      // ignore cleanup failure
    }
  }
  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  startBackgroundSchedule(): void {
    if (this.disposed) return;
    const startupDelay = this.options.config.startupCheckDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
    if (startupDelay > 0 && !this.startupTimer) {
      const targetAt = this.now() + startupDelay;
      const armStartup = () => {
        const remaining = targetAt - this.now();
        if (remaining > 50) {
          this.startupTimer = setTimeout(armStartup, remaining);
          this.startupTimer.unref();
          return;
        }
        this.startupTimer = null;
        if (!this.disposed && this.state.status === "idle") {
          void this.check({ manual: false });
        }
      };
      this.startupTimer = setTimeout(armStartup, startupDelay);
      this.startupTimer.unref();
    }
    this.scheduleNextPeriodicCheck();
  }

  /**
   * Called on OS sleep/resume (`powerMonitor.on("resume")`): `setTimeout` pauses during OS
   * sleep, so compare the wall clock against `nextPeriodicDueAtMs` and either run an overdue
   * background check immediately or re-arm the timer for the true remaining wall-clock duration.
   */
  async checkNowIfOverdue(): Promise<DesktopUpdateState | null> {
    if (this.disposed || this.nextPeriodicDueAtMs <= 0) return null;
    const remaining = this.nextPeriodicDueAtMs - this.now();
    if (remaining <= 1_000) {
      if (this.periodicTimer) {
        clearTimeout(this.periodicTimer);
        this.periodicTimer = null;
      }
      if (
        this.state.status !== "checking" &&
        this.state.status !== "downloading" &&
        this.state.status !== "ready" &&
        this.state.status !== "installing"
      ) {
        return this.check({ manual: false });
      }
      this.scheduleNextPeriodicCheck();
      return this.getState();
    }
    if (this.periodicTimer) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
      this.armPeriodicTimer(remaining);
    }
    return null;
  }

  getState(): DesktopUpdateState {
    return { ...this.state };
  }

  syncSession(serverUrl: string | null): Promise<DesktopUpdateState> {
    const normalized = serverUrl?.trim().replace(/\/+$/u, "") || null;
    if (normalized === this.serverUrl) {
      if (this.checkPromise) return this.checkPromise;
      return Promise.resolve(this.getState());
    }
    this.serverUrl = normalized;
    this.serverFeedUrl = null;
    this.serverDownloadUrls = null;
    if (!normalized) {
      // Offline mode keeps any feed-discovered update intact; only clear server-only updates.
      if (this.state.source === "server" && this.state.status !== "installing") {
        this.resetToIdle();
      }
      return Promise.resolve(this.getState());
    }
    // Don't interrupt an active download or an already-ready seamless update.
    if (
      this.state.status === "downloading" ||
      this.state.status === "ready" ||
      this.state.status === "installing"
    ) {
      return Promise.resolve(this.getState());
    }
    return this.check({ manual: false });
  }

  check(opts?: { manual?: boolean }): Promise<DesktopUpdateState> {
    const manual = Boolean(opts?.manual);
    if (this.downloadPromise || this.state.status === "installing") {
      return Promise.resolve(this.getState());
    }
    if (this.state.status === "ready" && !manual) {
      return Promise.resolve(this.getState());
    }
    if (this.checkPromise) {
      if (manual) return this.checkPromise;
      return this.checkPromise;
    }

    this.checkAbort?.abort();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.checkAbort = controller;

    this.publish({
      status: "checking",
      canAutoInstall: this.canUseAutoUpdater(),
      error: null,
      errorDetail: null,
    });

    const promise = (async () => {
      let feedError: unknown = null;
      let serverError: unknown = null;
      let found: {
        version: string;
        source: "feed" | "server";
        mode: "auto" | "installer";
        releaseNotes: string | null;
        releaseDate: string | null;
      } | null = null;

      try {
        // Probe Control Plane `/healthz` first when connected so server-advertised
        // `desktop_update_feed_url` / `desktop_download_urls` take effect on the very first check
        // rather than waiting until the next periodic interval.
        let serverResult: {
          version: string;
          source: "feed" | "server";
          mode: "auto" | "installer";
          releaseNotes: string | null;
          releaseDate: string | null;
        } | null = null;
        if (this.serverUrl) {
          try {
            serverResult = await this.checkServerHealth(this.serverUrl, controller.signal);
          } catch (err) {
            serverError = err;
          }
        }

        // Track 1: Generic HTTPS Feed (electron-updater when packaged, YAML probe otherwise).
        // Preferred over `/healthz` version fallback whenever it reports a newer update.
        const feedUrl = this.effectiveFeedUrl();
        if (feedUrl) {
          try {
            const feedResult = await this.checkFeed(feedUrl, controller.signal);
            if (feedResult && compareUpdateVersions(feedResult.version, this.options.currentVersion) === 1) {
              if (this.state.allowPrerelease || !isPrereleaseVersion(feedResult.version)) {
                found = feedResult;
              }
            }
          } catch (err) {
            feedError = err;
            if (isSignatureOrUnsupportedAutoUpdateError(err)) {
              this.autoInstallDisabled = true;
            }
          }
        }

        // Track 2 fallback: v2-compatible `/healthz` version detection when Track 1 had no newer update.
        if (!found && serverResult) {
          found = serverResult;
        }

        if (generation !== this.generation || controller.signal.aborted) {
          return this.getState();
        }

        const checkedAt = new Date().toISOString();
        if (found) {
          if (this.installerVersion !== found.version) {
            this.cleanupDownloadsDir(null);
            this.installerPath = null;
            this.installerVersion = null;
          }
          const ignored = !manual && this.isVersionIgnored(found.version);
          const canAutoInstall = found.mode === "auto" && this.canUseAutoUpdater();
          const mode: "auto" | "installer" = canAutoInstall ? "auto" : "installer";
          this.publish({
            status: "available",
            latestVersion: found.version,
            releaseNotes: found.releaseNotes,
            releaseDate: found.releaseDate,
            source: found.source,
            mode,
            canAutoInstall,
            ignored,
            // Seamless UX: auto-download silently without interrupting active work; when auto-download
            // is disabled or manual check triggered, open dialog on manual check only.
            dialogOpen: manual && !ignored ? true : false,
            progressPercent: null,
            downloadedBytes: 0,
            totalBytes: null,
            bytesPerSecond: null,
            lastCheckedAt: checkedAt,
            error: null,
            errorDetail: null,
          });

          if (this.state.autoDownload && !ignored && mode === "auto") {
            void this.download({ silent: !manual });
          }
          return this.getState();
        }

        // No newer version found; distinguish genuine up-to-date from all sources failing.
        const hadFeed = Boolean(feedUrl);
        const hadServer = Boolean(this.serverUrl);
        const allAttemptedFailed =
          (hadFeed || hadServer) &&
          (!hadFeed || feedError !== null) &&
          (!hadServer || serverError !== null);

        if (allAttemptedFailed) {
          const err = feedError ?? serverError;
          const detail = err instanceof Error ? err.message : String(err ?? "Update check failed");
          this.publish({
            status: "error",
            lastCheckedAt: checkedAt,
            error: "checkFailed",
            errorDetail: detail,
          });
          return this.getState();
        }

        this.publish({
          status: "upToDate",
          latestVersion: this.options.currentVersion,
          ignored: false,
          dialogOpen: false,
          lastCheckedAt: checkedAt,
          error: null,
          errorDetail: null,
        });
        return this.getState();
      } finally {
        if (this.checkAbort === controller) {
          this.checkAbort = null;
          this.checkPromise = null;
        }
        this.scheduleNextPeriodicCheck();
      }
    })();

    this.checkPromise = promise;
    return promise;
  }

  download(opts?: { silent?: boolean }): Promise<DesktopUpdateState> {
    if (this.downloadPromise) return this.downloadPromise;
    if (this.state.status === "ready") return Promise.resolve(this.getState());
    if (
      this.state.status !== "available" &&
      this.state.status !== "error"
    ) {
      return Promise.resolve(this.getState());
    }
    if (!this.state.latestVersion) {
      return Promise.resolve(this.getState());
    }

    const silent = Boolean(opts?.silent);
    const generation = this.generation;
    const controller = new AbortController();
    this.downloadAbort = controller;

    if (this.state.mode === "auto" && this.options.autoUpdater && this.canUseAutoUpdater()) {
      this.publish({
        status: "downloading",
        dialogOpen: silent ? this.state.dialogOpen : true,
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: null,
        bytesPerSecond: null,
        error: null,
        errorDetail: null,
      });

      const promise = (async () => {
        try {
          await this.options.autoUpdater!.downloadUpdate();
          if (generation !== this.generation || controller.signal.aborted) {
            return this.getState();
          }
          if (this.state.status !== "ready") {
            this.publish({
              status: "ready",
              progressPercent: 100,
              bytesPerSecond: null,
              error: null,
              errorDetail: null,
            });
          }
          return this.getState();
        } catch (err) {
          if (generation !== this.generation || controller.signal.aborted) {
            return this.getState();
          }
          // If native Squirrel.Mac / electron-updater fails due to code signing or read-only volume,
          // degrade gracefully into v2-compatible installer download mode.
          if (isSignatureOrUnsupportedAutoUpdateError(err) && this.resolveInstallerDownloadUrl()) {
            this.autoInstallDisabled = true;
            this.publish({
              mode: "installer",
              canAutoInstall: false,
              status: "available",
              error: null,
              errorDetail: null,
            });
            if (this.downloadAbort === controller) {
              this.downloadAbort = null;
              this.downloadPromise = null;
            }
            return this.download({ silent });
          }
          this.publish({
            status: "error",
            error: "downloadFailed",
            errorDetail: err instanceof Error ? err.message : String(err),
          });
          return this.getState();
        } finally {
          if (this.downloadAbort === controller) {
            this.downloadAbort = null;
            this.downloadPromise = null;
          }
        }
      })();
      this.downloadPromise = promise;
      return promise;
    }

    // Track 2: v2-compatible direct HTTPS installer download.
    const downloadUrl = this.resolveInstallerDownloadUrl();
    if (!downloadUrl || !isValidUpdateUrl(downloadUrl, this.options.allowInsecureLocalhost)) {
      this.publish({
        status: "error",
        dialogOpen: true,
        error: "downloadNotConfigured",
        errorDetail: "No valid HTTPS installer URL configured for this platform.",
      });
      return Promise.resolve(this.getState());
    }

    const timeoutMs = this.options.config.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timeout.unref();

    const targetVersion = this.state.latestVersion;
    this.publish({
      status: "downloading",
      mode: "installer",
      canAutoInstall: false,
      dialogOpen: silent ? this.state.dialogOpen : true,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: null,
      bytesPerSecond: null,
      error: null,
      errorDetail: null,
    });

    const promise = (async () => {
      try {
        const canReuseExisting =
          Boolean(this.installerPath) &&
          this.installerVersion === targetVersion &&
          fs.existsSync(this.installerPath!);
        if (!canReuseExisting) {
          if (this.installerPath) {
            try {
              fs.rmSync(this.installerPath, { force: true });
            } catch {
              // ignore stale installer cleanup failure
            }
            this.installerPath = null;
            this.installerVersion = null;
          }
          const downloadedPath = await downloadDesktopInstaller({
            url: downloadUrl,
            directory: path.join(this.options.directory, "downloads"),
            platform: this.options.platform,
            fetcher: this.options.fetcher,
            signal: controller.signal,
            allowInsecureLocalhost: this.options.allowInsecureLocalhost,
            onProgress: (progress) => {
              if (generation !== this.generation) return;
              const pct =
                progress.totalBytes && progress.totalBytes > 0
                  ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
                  : null;
              this.publish({
                progressPercent: pct,
                downloadedBytes: progress.downloadedBytes,
                totalBytes: progress.totalBytes,
                bytesPerSecond: progress.bytesPerSecond,
              });
            },
          });
          if (generation !== this.generation || controller.signal.aborted) {
            fs.rmSync(downloadedPath, { force: true });
            if (timedOut && generation === this.generation) {
              throw new Error(`Update download timed out after ${Math.round(timeoutMs / 1000)}s`);
            }
            return this.getState();
          }
          this.installerPath = downloadedPath;
          this.installerVersion = targetVersion;
          this.cleanupDownloadsDir(downloadedPath);
        }
        if (timedOut) {
          throw new Error(`Update download timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        controller.signal.throwIfAborted();
        if (generation !== this.generation) return this.getState();
        this.publish({
          status: "ready",
          progressPercent: 100,
          bytesPerSecond: null,
          error: null,
          errorDetail: null,
        });
        if (!silent) {
          return await this.install();
        }
        return this.getState();
      } catch (err) {
        if (generation === this.generation && (!controller.signal.aborted || timedOut)) {
          const code: DesktopUpdateErrorCode =
            this.state.status === "installing" ? "openFailed" : "downloadFailed";
          this.publish({
            status: "error",
            error: code,
            errorDetail: timedOut
              ? `Update download timed out after ${Math.round(timeoutMs / 1000)}s`
              : err instanceof Error
                ? err.message
                : String(err),
          });
        }
        return this.getState();
      } finally {
        clearTimeout(timeout);
        if (this.downloadAbort === controller) {
          this.downloadAbort = null;
          this.downloadPromise = null;
        }
      }
    })();

    this.downloadPromise = promise;
    return promise;
  }

  async install(): Promise<DesktopUpdateState> {
    if (this.state.status !== "ready") {
      return this.getState();
    }

    if (this.state.mode === "auto" && this.options.autoUpdater && this.canUseAutoUpdater()) {
      this.publish({ status: "installing", error: null, errorDetail: null });
      try {
        await this.options.beforeQuitAndInstall?.();
        this.options.autoUpdater.quitAndInstall();
        return this.getState();
      } catch (err) {
        try {
          await this.options.onQuitAndInstallFailed?.(err);
        } catch {
          // Never mask the original quitAndInstall error.
        }
        this.publish({
          status: "error",
          error: "installFailed",
          errorDetail: err instanceof Error ? err.message : String(err),
        });
        return this.getState();
      }
    }

    if (!this.installerPath || !fs.existsSync(this.installerPath)) {
      this.publish({
        status: "available",
        error: "openFailed",
        errorDetail: "Downloaded installer is missing; please download again.",
      });
      return this.getState();
    }

    this.publish({ status: "installing", error: null, errorDetail: null });
    try {
      await this.options.openInstaller(this.installerPath);
      this.publish({ status: "ready", dialogOpen: false, error: null, errorDetail: null });
      return this.getState();
    } catch (err) {
      this.publish({
        status: "error",
        error: "openFailed",
        errorDetail: err instanceof Error ? err.message : String(err),
      });
      return this.getState();
    }
  }

  ignore(): DesktopUpdateState {
    if (!this.state.latestVersion || this.downloadPromise || this.state.status === "installing") {
      return this.getState();
    }
    try {
      const key = this.ignoreKey();
      const map = this.readIgnoredMap();
      map[key] = this.state.latestVersion;
      this.writeIgnoredMap(map);
      this.publish({
        ignored: true,
        dialogOpen: false,
        error: null,
        errorDetail: null,
      });
    } catch (err) {
      this.publish({
        error: "ignoreFailed",
        errorDetail: err instanceof Error ? err.message : String(err),
      });
    }
    return this.getState();
  }

  openDialog(): DesktopUpdateState {
    if (
      this.state.status === "available" ||
      this.state.status === "downloading" ||
      this.state.status === "ready" ||
      this.state.status === "installing" ||
      this.state.status === "error"
    ) {
      this.publish({ dialogOpen: true });
    }
    return this.getState();
  }

  closeDialog(): DesktopUpdateState {
    if (this.state.dialogOpen) {
      this.publish({ dialogOpen: false });
    }
    return this.getState();
  }

  setPreferences(patch: DesktopUpdatePreferences): Promise<DesktopUpdateState> {
    const nextAutoDownload =
      typeof patch.autoDownload === "boolean" ? patch.autoDownload : this.state.autoDownload;
    const nextAllowPrerelease =
      typeof patch.allowPrerelease === "boolean"
        ? patch.allowPrerelease
        : this.state.allowPrerelease;
    const channelChanged = nextAllowPrerelease !== this.state.allowPrerelease;

    this.options.onPersistPreferences?.({
      autoDownload: nextAutoDownload,
      allowPrerelease: nextAllowPrerelease,
    });
    this.publish({
      autoDownload: nextAutoDownload,
      allowPrerelease: nextAllowPrerelease,
    });

    if (channelChanged) {
      return this.check({ manual: false });
    }
    if (nextAutoDownload && this.state.status === "available" && !this.state.ignored && this.state.mode === "auto") {
      return this.download({ silent: true });
    }
    return Promise.resolve(this.getState());
  }

  dispose(): void {
    this.disposed = true;
    ++this.generation;
    this.checkAbort?.abort();
    this.downloadAbort?.abort();
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
    }
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
    this.options.autoUpdater?.dispose?.();
  }

  private canUseAutoUpdater(allowPrerelease = this.state.allowPrerelease): boolean {
    if (this.autoInstallDisabled) return false;
    if (!this.options.autoUpdater || !this.options.isPackaged) return false;
    return Boolean(this.effectiveFeedUrl(allowPrerelease));
  }

  private effectiveFeedUrl(allowPrerelease = this.state.allowPrerelease): string | null {
    const candidate = allowPrerelease
      ? this.options.config.prereleaseFeedUrl || this.serverFeedUrl || this.options.config.feedUrl
      : this.serverFeedUrl || this.options.config.feedUrl;
    if (!candidate) return null;
    const cleaned = candidate.trim().replace(/\/+$/u, "");
    return isValidUpdateUrl(cleaned, this.options.allowInsecureLocalhost) ? cleaned : null;
  }

  private resolveInstallerDownloadUrl(): string | null {
    if (this.feedInstallerUrl && isValidUpdateUrl(this.feedInstallerUrl, this.options.allowInsecureLocalhost)) {
      return this.feedInstallerUrl;
    }
    const fromServer = this.serverDownloadUrls?.[this.options.platform];
    if (fromServer && isValidUpdateUrl(fromServer, this.options.allowInsecureLocalhost)) {
      return fromServer;
    }
    const fromConfig = this.options.config.downloadUrls?.[this.options.platform];
    if (fromConfig && isValidUpdateUrl(fromConfig, this.options.allowInsecureLocalhost)) {
      return fromConfig;
    }
    return null;
  }

  private async checkFeed(
    feedUrl: string,
    signal: AbortSignal,
  ): Promise<{
    version: string;
    source: "feed";
    mode: "auto" | "installer";
    releaseNotes: string | null;
    releaseDate: string | null;
  } | null> {
    this.feedInstallerUrl = null;
    if (this.options.autoUpdater && this.canUseAutoUpdater()) {
      const usingDedicatedPrereleaseUrl =
        this.state.allowPrerelease &&
        Boolean(this.options.config.prereleaseFeedUrl) &&
        this.options.config.prereleaseFeedUrl !== this.options.config.feedUrl;
      this.options.autoUpdater.configure({
        feedUrl,
        allowPrerelease: this.state.allowPrerelease,
        channel: usingDedicatedPrereleaseUrl ? "latest" : this.state.allowPrerelease ? "alpha" : "latest",
      });
      const info = await this.options.autoUpdater.checkForUpdates();
      if (!info?.version) return null;
      return {
        version: info.version.trim(),
        source: "feed",
        mode: "auto",
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        releaseDate: info.releaseDate ?? null,
      };
    }

    // Unpackaged / unsigned fallback: fetch the Generic Feed YAML directly (`latest-*.yml` / `alpha-*.yml`).
    const usingDedicatedPrereleaseUrl =
      this.state.allowPrerelease &&
      Boolean(this.options.config.prereleaseFeedUrl) &&
      this.options.config.prereleaseFeedUrl !== this.options.config.feedUrl;
    const yamlName = feedYamlFilename(
      this.options.platform,
      this.state.allowPrerelease && !usingDedicatedPrereleaseUrl,
    );
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.config.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    );
    timeout.unref();
    try {
      const yamlUrl = `${feedUrl}/${yamlName}`;
      const res = await this.options.fetcher(yamlUrl, {
        headers: { accept: "text/yaml, text/plain, */*" },
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Update feed returned HTTP ${res.status}`);
      }
      const text = await readBoundedText(res, controller.signal, 131_072);
      const parsed = parseGenericFeedYaml(text);
      if (!parsed) {
        throw new Error("Invalid update feed YAML");
      }
      if (parsed.path) {
        try {
          const resolved = new URL(parsed.path, `${feedUrl}/`).href;
          if (isValidUpdateUrl(resolved, this.options.allowInsecureLocalhost)) {
            this.feedInstallerUrl = resolved;
          }
        } catch {
          this.feedInstallerUrl = null;
        }
      }
      return {
        version: parsed.version,
        source: "feed",
        mode: "installer",
        releaseNotes: null,
        releaseDate: parsed.releaseDate ?? null,
      };
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  private async checkServerHealth(
    serverUrl: string,
    signal: AbortSignal,
  ): Promise<{
    version: string;
    source: "server";
    mode: "auto" | "installer";
    releaseNotes: string | null;
    releaseDate: string | null;
  } | null> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timeoutMs = this.options.config.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref();

    try {
      const res = await this.options.fetcher(`${serverUrl}/healthz`, {
        headers: { accept: "application/json" },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Server health check failed (${res.status}).`);
      }
      const raw = await readBoundedText(res, controller.signal, 65_536);
      const payload = JSON.parse(raw) as Record<string, unknown>;
      const healthy = payload?.ok === true || payload?.status === "ok";
      if (!healthy) {
        throw new Error("Server health response is not healthy.");
      }

      if (typeof payload.desktop_update_feed_url === "string" && payload.desktop_update_feed_url.trim()) {
        this.serverFeedUrl = payload.desktop_update_feed_url.trim();
      }
      if (payload.desktop_download_urls && typeof payload.desktop_download_urls === "object") {
        this.serverDownloadUrls = payload.desktop_download_urls as Partial<Record<string, string>>;
      }

      const explicitDesktopVersion =
        typeof payload.desktop_latest_version === "string" ? payload.desktop_latest_version.trim() : "";
      if (explicitDesktopVersion) {
        const cmp = compareUpdateVersions(explicitDesktopVersion, this.options.currentVersion);
        if (cmp === 1 && (this.state.allowPrerelease || !isPrereleaseVersion(explicitDesktopVersion))) {
          return {
            version: explicitDesktopVersion,
            source: "server",
            mode: "installer",
            releaseNotes:
              typeof payload.desktop_release_notes === "string" ? payload.desktop_release_notes : null,
            releaseDate: null,
          };
        }
        return null;
      }

      const serverVersion = typeof payload.version === "string" ? payload.version.trim() : "";
      if (!serverVersion) return null;
      const cmp = compareUpdateVersions(serverVersion, this.options.serverVersion);
      if (cmp === null) {
        throw new Error("Unsupported server version format.");
      }
      if (cmp > 0) {
        return {
          version: serverVersion,
          source: "server",
          mode: "installer",
          releaseNotes: null,
          releaseDate: null,
        };
      }
      return null;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  private armPeriodicTimer(delayMs: number): void {
    const arm = () => {
      if (this.disposed) return;
      const remaining = this.nextPeriodicDueAtMs - this.now();
      if (remaining > 1_000) {
        this.periodicTimer = setTimeout(arm, remaining);
        this.periodicTimer.unref();
        return;
      }
      this.periodicTimer = null;
      if (
        this.state.status !== "downloading" &&
        this.state.status !== "ready" &&
        this.state.status !== "installing"
      ) {
        void this.check({ manual: false });
      } else {
        this.scheduleNextPeriodicCheck();
      }
    };
    this.periodicTimer = setTimeout(arm, Math.max(1, delayMs));
    this.periodicTimer.unref();
  }

  private scheduleNextPeriodicCheck(): void {
    if (this.disposed) return;
    const intervalMs = this.options.config.periodicCheckIntervalMs ?? DEFAULT_PERIODIC_INTERVAL_MS;
    if (intervalMs <= 0) return;
    if (this.periodicTimer) {
      clearTimeout(this.periodicTimer);
      this.periodicTimer = null;
    }
    this.nextPeriodicDueAtMs = this.now() + intervalMs;
    this.armPeriodicTimer(intervalMs);
  }

  /** Cancels any in-flight update check/download and cleans downloads before Factory Reset deletes `updatesDir`. */
  cancelForFactoryReset(): void {
    this.resetToIdle();
  }

  private resetToIdle(): void {
    ++this.generation;
    this.checkAbort?.abort();
    this.downloadAbort?.abort();
    this.checkAbort = null;
    this.downloadAbort = null;
    this.checkPromise = null;
    this.downloadPromise = null;
    this.cleanupDownloadsDir(null);
    this.installerPath = null;
    this.installerVersion = null;
    this.publish({
      status: "idle",
      latestVersion: null,
      releaseNotes: null,
      releaseDate: null,
      source: null,
      ignored: false,
      dialogOpen: false,
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes: null,
      bytesPerSecond: null,
      error: null,
      errorDetail: null,
    });
  }

  private ignoreKey(): string {
    return this.state.source === "server" && this.serverUrl
      ? `server:${this.serverUrl}`
      : `feed:${this.state.allowPrerelease ? "prerelease" : "stable"}`;
  }

  private isVersionIgnored(version: string): boolean {
    const map = this.readIgnoredMap();
    const candidates = [
      map[`feed:${this.state.allowPrerelease ? "prerelease" : "stable"}`],
      this.serverUrl ? map[`server:${this.serverUrl}`] : undefined,
    ];
    return candidates.some(
      (ignored) => typeof ignored === "string" && compareUpdateVersions(ignored, version) === 0,
    );
  }

  private stateFilePath(): string {
    return path.join(this.options.directory, "state.json");
  }

  private readIgnoredMap(): Record<string, string> {
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath(), "utf8")) as PersistedUpdateState;
      const map = raw?.ignoredVersions;
      if (!map || typeof map !== "object" || Array.isArray(map)) return {};
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(map)) {
        if (typeof v === "string" && v.trim()) clean[k] = v.trim();
      }
      return clean;
    } catch {
      return {};
    }
  }

  private writeIgnoredMap(map: Record<string, string>): void {
    fs.mkdirSync(this.options.directory, { recursive: true, mode: 0o700 });
    const file = this.stateFilePath();
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ignoredVersions: map }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  private publish(patch: Partial<DesktopUpdateState>): void {
    this.state = {
      ...this.state,
      ...patch,
      revision: this.state.revision + 1,
    };
    this.options.onState(this.getState());
  }
}

async function readBoundedText(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty response body.");
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let content = "";
  let totalBytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        throw new Error("Response exceeded size limit.");
      }
      content += decoder.decode(value, { stream: true });
    }
    return content + decoder.decode();
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => undefined);
  }
}
