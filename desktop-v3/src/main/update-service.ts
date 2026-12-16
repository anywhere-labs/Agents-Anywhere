/**
 * Dual-track Desktop v3 update engine:
 *   1. Primary track: `electron-updater` Generic HTTPS Feed (`latest-mac.yml` / `latest.yml` /
 *      `latest-linux.yml`) for seamless background differential download + one-click quit-and-install.
 *   2. Fallback / v2-compatible track: Generic Feed YAML probe (for unpackaged/unsigned builds) and
 *      live Control Plane `/healthz` version check + streaming HTTPS installer download & open.
 */

import fs from "node:fs";
import * as path from "node:path";

import type { DeviceRemoteUpdateState } from "../../generated/local-admin.js";
import type {
  DesktopUpdateErrorCode,
  DesktopUpdatePreferences,
  DesktopUpdateState,
} from "../shared/bridge.js";
import { downloadDesktopInstaller, isValidUpdateUrl } from "./update-download.js";
import { htmlToMarkdown } from "./release-notes.js";
import {
  compareUpdateVersions,
  isPrereleaseVersion,
  prereleaseChannelOf,
} from "./update-version.js";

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

export interface DesktopUpdateGitHubConfig {
  owner: string;
  repo: string;
}

export interface DesktopUpdateConfig {
  feedUrl?: string;
  prereleaseFeedUrl?: string;
  github?: DesktopUpdateGitHubConfig;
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
  /** Compiled built-in official control plane URL (`config.defaultControlUrl`). */
  defaultControlUrl?: string;
  platform: NodeJS.Platform;
  /** CPU architecture override (defaults to `process.arch`, used for Linux arm64 YAML selection). */
  arch?: string;
  isPackaged: boolean;
  config: DesktopUpdateConfig;
  initialAutoDownload?: boolean;
  initialAllowPrerelease?: boolean;
  /** Persisted unofficial server origins explicitly trusted for automatic update downloads. */
  initialTrustedUpdateOrigins?: string[];
  onPersistPreferences?: (prefs: { autoDownload: boolean; allowPrerelease: boolean }) => void;
  onPersistTrustedUpdateOrigins?: (origins: string[]) => void;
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
    return htmlToMarkdown(raw);
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .map((entry) => {
        const note = typeof entry?.note === "string" ? htmlToMarkdown(entry.note) : null;
        if (!note) return "";
        return entry?.version ? `### v${entry.version.replace(/^v/i, "")}\n\n${note}` : note;
      })
      .filter(Boolean);
    return parts.length > 0 ? parts.join("\n\n") : null;
  }
  return null;
}

function feedYamlCandidates(
  platform: NodeJS.Platform,
  arch: string,
  channel: string,
): string[] {
  const prefix = channel.trim() || "latest";
  if (platform === "darwin") return [`${prefix}-mac.yml`];
  if (platform === "linux") {
    return arch === "arm64"
      ? [`${prefix}-linux-arm64.yml`, `${prefix}-linux.yml`]
      : [`${prefix}-linux.yml`];
  }
  return [`${prefix}.yml`];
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

function pickInstallerAssetFromYaml(
  content: string,
  platform: NodeJS.Platform,
  fallbackPath?: string,
): string | null {
  const urls: string[] = [];
  const fileUrlRe = /^\s*-\s*url:\s*['"]?([^\r\n'"]+)['"]?\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = fileUrlRe.exec(content)) !== null) {
    if (m[1]?.trim()) urls.push(m[1].trim());
  }
  if (platform === "darwin") {
    const dmg = urls.find((u) => /\.dmg$/i.test(u));
    if (dmg) return dmg;
  } else if (platform === "win32") {
    const exe = urls.find((u) => /\.exe$/i.test(u));
    if (exe) return exe;
  } else if (platform === "linux") {
    const appImage = urls.find((u) => /\.AppImage$/i.test(u));
    if (appImage) return appImage;
  }
  return fallbackPath?.trim() || urls[0] || null;
}

export interface ParsedGitHubAtomEntry {
  tag: string;
  version: string;
  releaseNotes: string | null;
  releaseDate: string | null;
}

export function parseGitHubReleasesAtom(xml: string): ParsedGitHubAtomEntry[] {
  const entries: ParsedGitHubAtomEntry[] = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const hrefMatch = /<link\b[^>]*\bhref=["']([^"']*\/releases\/tag\/([^/"']+))["']/i.exec(block);
    const rawTag = hrefMatch?.[2]?.trim();
    if (!rawTag) continue;
    let tag: string;
    try {
      tag = decodeURIComponent(rawTag);
    } catch {
      tag = rawTag;
    }
    const version = tag.replace(/^v/i, "");
    if (compareUpdateVersions(version, "0.0.0") === null) continue;
    const updatedMatch = /<updated>([^<]+)<\/updated>/i.exec(block);
    const contentMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/i.exec(block);
    entries.push({
      tag,
      version,
      releaseDate: updatedMatch?.[1]?.trim() || null,
      releaseNotes: contentMatch?.[1] ? htmlToMarkdown(contentMatch[1]) : null,
    });
  }
  return entries;
}

function extractTagFromChannelNotFoundError(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (
    code !== "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" &&
    !/ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|Cannot find .* in the latest release artifacts/i.test(message)
  ) {
    return null;
  }
  const m = /\/releases\/download\/([^/\s)]+)\//i.exec(message);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

function extractHttpOrigin(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isCodeSignatureVerificationError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /code\s*sign|signature|not\s*signed|invalid\s*cert|incorrect\s*certificate/i.test(message);
}

export function isReadOnlyRuntimeUpdateError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (isCodeSignatureVerificationError(err)) return false;
  return /readonly\s*volume|read-only|app\s*translocation|cannot\s*update\s*while\s*running/i.test(
    message,
  );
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
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updater.autoRunAppAfterInstall = true;
  updater.allowDowngrade = false;
  updater.logger = null;

  return {
    configure(options) {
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
    },
    async checkForUpdates() {
      const result = await updater.checkForUpdates();
      if (!result?.updateInfo?.version) return null;
      const info = result.updateInfo as AutoUpdaterUpdateInfo;
      return {
        version: info.version,
        releaseNotes: info.releaseNotes,
        releaseDate: info.releaseDate,
        ...(typeof info.tag === "string" ? { tag: info.tag } : {}),
        ...(Array.isArray(info.files) ? { files: info.files } : {}),
      };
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
      const isSilent = process.platform === "win32" ? true : Boolean(options?.silent);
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

export class DesktopUpdateService {
  private state: DesktopUpdateState;
  private serverUrl: string | null = null;
  private generation = 0;
  private checkPromise: Promise<DesktopUpdateState> | null = null;
  private checkManualRequested = false;
  private downloadPromise: Promise<DesktopUpdateState> | null = null;
  private checkAbort: AbortController | null = null;
  private downloadAbort: AbortController | null = null;
  private installerPath: string | null = null;
  private installerVersion: string | null = null;
  private feedInstallerUrl: string | null = null;
  private serverDownloadUrls: Partial<Record<string, string>> | null = null;
  private serverFeedUrl: string | null = null;
  private readonly officialControlOrigin: string | null;
  private readonly trustedUpdateOrigins = new Set<string>();
  private autoInstallDisabled = false;
  private disposed = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private nextPeriodicDueAtMs = 0;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(private readonly options: DesktopUpdateServiceOptions) {
    this.officialControlOrigin = extractHttpOrigin(options.defaultControlUrl);
    for (const entry of options.initialTrustedUpdateOrigins ?? []) {
      const normalized = extractHttpOrigin(entry);
      if (normalized) this.trustedUpdateOrigins.add(normalized);
    }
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
      unofficialServerOrigin: null,
      unofficialAutoDownloadTrusted: false,
      updateSourceOrigin: null,
      isUnofficialUpdate: false,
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
          if (
            this.options.platform === "darwin" &&
            !this.state.isUnofficialUpdate &&
            isReadOnlyRuntimeUpdateError(err)
          ) {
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
    this.feedInstallerUrl = null;
    const nextUnofficialOrigin = this.currentUnofficialServerOrigin();
    const nextTrusted = this.isCurrentUnofficialServerTrusted();
    if (!normalized) {
      // Offline mode keeps any official feed-discovered update intact; clear server-only or unofficial updates.
      if (
        (this.state.source === "server" || this.state.isUnofficialUpdate) &&
        this.state.status !== "installing"
      ) {
        this.resetToIdle();
      } else {
        this.publish({
          unofficialServerOrigin: null,
          unofficialAutoDownloadTrusted: false,
        });
      }
      return Promise.resolve(this.getState());
    }
    if (this.state.isUnofficialUpdate && this.state.status !== "installing") {
      this.resetToIdle();
    } else {
      this.publish({
        unofficialServerOrigin: nextUnofficialOrigin,
        unofficialAutoDownloadTrusted: nextTrusted,
      });
    }
    // Don't interrupt an active download or an already-ready seamless official update.
    if (
      this.state.status === "downloading" ||
      this.state.status === "ready" ||
      this.state.status === "installing"
    ) {
      return Promise.resolve(this.getState());
    }
    return this.check({ manual: false });
  }

  check(opts?: { manual?: boolean; silent?: boolean }): Promise<DesktopUpdateState> {
    const manual = Boolean(opts?.manual);
    const silent = Boolean(opts?.silent);
    if (this.downloadPromise || this.state.status === "installing") {
      return Promise.resolve(this.getState());
    }
    if (this.state.status === "ready" && !manual) {
      return Promise.resolve(this.getState());
    }
    if (this.checkPromise) {
      if (manual && !silent) this.checkManualRequested = true;
      return this.checkPromise;
    }

    this.checkAbort?.abort();
    const generation = ++this.generation;
    const controller = new AbortController();
    this.checkAbort = controller;
    this.checkManualRequested = manual && !silent;
    const prevReadyState = this.state.status === "ready" ? { ...this.state } : null;

    this.publish({
      status: "checking",
      canAutoInstall: this.canUseAutoUpdater(),
      error: null,
      errorDetail: null,
    });

    const promise = (async () => {
      let feedError: unknown = null;
      let serverError: unknown = null;
      let serverAnnouncedDesktop = false;
      let feedSucceeded = false;
      let found: {
        version: string;
        source: "feed" | "server";
        mode: "auto" | "installer";
        releaseNotes: string | null;
        releaseDate: string | null;
        sourceOrigin: string | null;
        isUnofficial: boolean;
      } | null = null;

      try {
        // Probe Control Plane `/healthz` first when connected so self-hosted servers advertising
        // `desktop_update_feed_url` / `desktop_download_urls` take effect on the very first check
        // (while official/offline sessions ignore non-official overrides).
        let serverResult: {
          version: string;
          source: "feed" | "server";
          mode: "auto" | "installer";
          releaseNotes: string | null;
          releaseDate: string | null;
          sourceOrigin: string | null;
          isUnofficial: boolean;
        } | null = null;
        if (this.serverUrl) {
          try {
            const health = await this.checkServerHealth(this.serverUrl, controller.signal);
            serverAnnouncedDesktop = health.announcedDesktop;
            serverResult = health.update;
          } catch (err) {
            serverError = err;
          }
        }

        // Track 1: Primary Generic HTTPS Feed (`www.agents-anywhere.com/api/download/v3/update*`
        // or self-hosted server-advertised feed). Preferred over `/healthz` version fallback
        // whenever it reports a newer update.
        const feedUrl = this.effectiveFeedUrl();
        if (feedUrl) {
          try {
            const feedResult = await this.checkFeed(feedUrl, controller.signal);
            feedSucceeded = true;
            if (feedResult && compareUpdateVersions(feedResult.version, this.options.currentVersion) === 1) {
              if (this.state.allowPrerelease || !isPrereleaseVersion(feedResult.version)) {
                found = feedResult;
              }
            }
          } catch (err) {
            feedError = err;
            if (
              this.options.platform === "darwin" &&
              this.isOfficialUpdateOrigin(feedUrl) &&
              isReadOnlyRuntimeUpdateError(err)
            ) {
              this.autoInstallDisabled = true;
            }
          }
        }

        // Track 1b: Built-in GitHub Releases fallback when the primary Generic HTTPS Feed is
        // unconfigured or unreachable (e.g. 404 / transient mirror outage).
        const githubCfg = this.effectiveGithubConfig();
        if (!found && !feedSucceeded && githubCfg) {
          try {
            const ghResult = await this.checkGitHubReleases(githubCfg, controller.signal);
            feedSucceeded = true;
            feedError = null;
            if (ghResult && compareUpdateVersions(ghResult.version, this.options.currentVersion) === 1) {
              if (this.state.allowPrerelease || !isPrereleaseVersion(ghResult.version)) {
                found = ghResult;
              }
            }
          } catch (err) {
            if (!feedError) feedError = err;
            else {
              const primaryMsg = feedError instanceof Error ? feedError.message : String(feedError);
              const ghMsg = err instanceof Error ? err.message : String(err);
              feedError = new Error(`${primaryMsg}; GitHub fallback failed: ${ghMsg}`);
            }
            if (this.options.platform === "darwin" && isReadOnlyRuntimeUpdateError(err)) {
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

        const effectiveManual = (manual && !silent) || this.checkManualRequested;
        const checkedAt = new Date().toISOString();
        const unofficialServerOrigin = this.currentUnofficialServerOrigin();
        const unofficialAutoDownloadTrusted = this.isCurrentUnofficialServerTrusted();
        if (found) {
          // If the exact same version from the same trust tier is already downloaded and ready,
          // preserve `ready` state instead of resetting back to `available` and re-downloading.
          if (
            prevReadyState?.latestVersion &&
            compareUpdateVersions(found.version, prevReadyState.latestVersion) === 0 &&
            Boolean(prevReadyState.isUnofficialUpdate) === found.isUnofficial &&
            (prevReadyState.updateSourceOrigin ?? null) === found.sourceOrigin
          ) {
            this.publish({
              status: "ready",
              latestVersion: prevReadyState.latestVersion,
              releaseNotes: found.releaseNotes ?? prevReadyState.releaseNotes,
              releaseDate: found.releaseDate ?? prevReadyState.releaseDate,
              source: prevReadyState.source ?? found.source,
              mode: prevReadyState.mode,
              canAutoInstall: prevReadyState.canAutoInstall,
              unofficialServerOrigin,
              unofficialAutoDownloadTrusted,
              updateSourceOrigin: found.sourceOrigin,
              isUnofficialUpdate: found.isUnofficial,
              ignored: false,
              dialogOpen: effectiveManual ? true : prevReadyState.dialogOpen,
              progressPercent: 100,
              downloadedBytes: prevReadyState.downloadedBytes,
              totalBytes: prevReadyState.totalBytes,
              bytesPerSecond: null,
              lastCheckedAt: checkedAt,
              error: null,
              errorDetail: null,
            });
            return this.getState();
          }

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
            unofficialServerOrigin,
            unofficialAutoDownloadTrusted,
            updateSourceOrigin: found.sourceOrigin,
            isUnofficialUpdate: found.isUnofficial,
            ignored,
            // Seamless UX: auto-download silently without interrupting active work; when auto-download
            // is disabled or manual check triggered, open dialog on manual check only (never on silent remote check).
            dialogOpen: effectiveManual && !ignored ? true : false,
            progressPercent: null,
            downloadedBytes: 0,
            totalBytes: null,
            bytesPerSecond: null,
            lastCheckedAt: checkedAt,
            error: null,
            errorDetail: null,
          });

          const allowAutoDownload = found.isUnofficial
            ? unofficialAutoDownloadTrusted
            : this.state.autoDownload;
          if (allowAutoDownload && !ignored && mode === "auto") {
            void this.download({ silent: !effectiveManual });
          }
          return this.getState();
        }

        // No newer version found; never silently swallow feed failures as fake "upToDate" just
        // because `/healthz` responded 200 without an explicit `desktop_latest_version`.
        const hadAnyFeed = Boolean(feedUrl || githubCfg);
        const hadServer = Boolean(this.serverUrl);
        const allFeedsFailed = hadAnyFeed && !feedSucceeded && feedError !== null;
        const serverOnlyFailed = !hadAnyFeed && hadServer && serverError !== null;

        if ((allFeedsFailed && !serverAnnouncedDesktop) || serverOnlyFailed) {
          const err = feedError ?? serverError;
          const detail = err instanceof Error ? err.message : String(err ?? "Update check failed");
          this.publish({
            status: "error",
            unofficialServerOrigin,
            unofficialAutoDownloadTrusted,
            lastCheckedAt: checkedAt,
            error: "checkFailed",
            errorDetail: detail,
          });
          return this.getState();
        }

        this.publish({
          status: "upToDate",
          latestVersion: this.options.currentVersion,
          unofficialServerOrigin,
          unofficialAutoDownloadTrusted,
          updateSourceOrigin: null,
          isUnofficialUpdate: false,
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
          this.checkManualRequested = false;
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
    if (silent && this.isUntrustedUnofficialUpdate()) {
      return Promise.resolve(this.getState());
    }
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
          await this.options.autoUpdater!.downloadUpdate(controller.signal);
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
          // Code signature verification failures must fail closed (never downgrade to an unverified
          // installer download). Only built-in official updates running on a macOS read-only volume
          // or App Translocation path may fall back to the built-in official `.dmg` installer.
          const officialReadOnlyFallbackUrl =
            this.options.platform === "darwin" &&
            !this.state.isUnofficialUpdate &&
            isReadOnlyRuntimeUpdateError(err)
              ? this.resolveOfficialBuiltInInstallerDownloadUrl()
              : null;
          if (officialReadOnlyFallbackUrl) {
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

  /**
   * Cancels an in-flight download (both `electron-updater` Track 1 via `CancellationToken`
   * and direct installer Track 2 via `AbortSignal`), returning to `available` (or `idle`).
   */
  cancel(): DesktopUpdateState {
    if (this.state.status !== "downloading" && !this.downloadPromise) {
      return this.getState();
    }
    ++this.generation;
    this.downloadAbort?.abort();
    this.downloadAbort = null;
    this.downloadPromise = null;
    this.publish({
      status: this.state.latestVersion ? "available" : "idle",
      progressPercent: null,
      downloadedBytes: 0,
      totalBytes: null,
      bytesPerSecond: null,
      error: null,
      errorDetail: null,
    });
    return this.getState();
  }

  /**
   * Remote-triggered update entry point: checks silently if not already `available`,
   * then begins downloading silently without popping up a modal on the remote desktop.
   * Refuses silent remote download when the discovered update comes from an untrusted
   * unofficial server so remote commands cannot bypass local confirmation.
   */
  async startRemoteUpdate(): Promise<DesktopUpdateState> {
    if (
      this.state.status === "downloading" ||
      this.state.status === "ready" ||
      this.state.status === "installing"
    ) {
      return this.getState();
    }
    if (this.state.status !== "available" || !this.state.latestVersion) {
      await this.check({ manual: true, silent: true });
    }
    if (this.state.status === "available" && this.state.latestVersion) {
      if (this.isUntrustedUnofficialUpdate()) {
        this.publish({
          status: "error",
          error: "downloadFailed",
          errorDetail:
            "Remote updates from an untrusted unofficial server require local confirmation on this computer.",
        });
        return this.getState();
      }
      return await this.download({ silent: true });
    }
    return this.getState();
  }

  async install(opts?: { silent?: boolean }): Promise<DesktopUpdateState> {
    if (this.state.status !== "ready") {
      return this.getState();
    }

    const silent = Boolean(opts?.silent);
    if (silent && this.isUntrustedUnofficialUpdate()) {
      this.publish({
        status: "error",
        error: "installFailed",
        errorDetail:
          "Silent installation of updates from an untrusted unofficial server is not allowed; install locally on this computer.",
      });
      return this.getState();
    }
    if (this.state.mode === "auto" && this.options.autoUpdater && this.canUseAutoUpdater()) {
      this.publish({ status: "installing", error: null, errorDetail: null });
      try {
        await this.options.beforeQuitAndInstall?.();
        const effectiveSilent = this.options.platform === "win32" ? true : silent;
        this.options.autoUpdater.quitAndInstall({ silent: effectiveSilent });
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

    if (silent) {
      this.publish({
        status: "error",
        error: "installFailed",
        errorDetail:
          "Automatic restart-to-update is not supported on this Desktop build; install manually on the device.",
      });
      return this.getState();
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

    let trustUpdated = false;
    if (patch.trustUnofficialOrigin) {
      const normalizedOrigin = extractHttpOrigin(patch.trustUnofficialOrigin.origin);
      if (normalizedOrigin) {
        if (patch.trustUnofficialOrigin.trusted) {
          if (!this.trustedUpdateOrigins.has(normalizedOrigin)) {
            this.trustedUpdateOrigins.add(normalizedOrigin);
            trustUpdated = true;
          }
        } else if (this.trustedUpdateOrigins.delete(normalizedOrigin)) {
          trustUpdated = true;
        }
        this.options.onPersistTrustedUpdateOrigins?.([...this.trustedUpdateOrigins]);
      }
    }

    if (
      typeof patch.autoDownload === "boolean" ||
      typeof patch.allowPrerelease === "boolean"
    ) {
      this.options.onPersistPreferences?.({
        autoDownload: nextAutoDownload,
        allowPrerelease: nextAllowPrerelease,
      });
    }

    const unofficialServerOrigin = this.currentUnofficialServerOrigin();
    const unofficialAutoDownloadTrusted = this.isCurrentUnofficialServerTrusted();
    this.publish({
      autoDownload: nextAutoDownload,
      allowPrerelease: nextAllowPrerelease,
      unofficialServerOrigin,
      unofficialAutoDownloadTrusted,
    });

    if (channelChanged) {
      return this.check({ manual: false });
    }
    const allowNow = this.state.isUnofficialUpdate
      ? unofficialAutoDownloadTrusted && trustUpdated
      : nextAutoDownload;
    if (allowNow && this.state.status === "available" && !this.state.ignored && this.state.mode === "auto") {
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
    return Boolean(this.effectiveFeedUrl(allowPrerelease) || this.effectiveGithubConfig());
  }

  private effectiveGithubConfig(): DesktopUpdateGitHubConfig | null {
    const gh = this.options.config.github;
    const owner = gh?.owner?.trim();
    const repo = gh?.repo?.trim();
    if (!owner || !repo) return null;
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
    return { owner, repo };
  }

  private effectiveArch(): string {
    return this.options.arch ?? process.arch;
  }

  private preferredPrereleaseChannel(): string {
    return prereleaseChannelOf(this.options.currentVersion) ?? "beta";
  }

  private officialUpdateOrigins(): Set<string> {
    const origins = new Set<string>();
    const feedOrigin = extractHttpOrigin(this.options.config.feedUrl);
    if (feedOrigin) origins.add(feedOrigin);
    const prereleaseOrigin = extractHttpOrigin(this.options.config.prereleaseFeedUrl);
    if (prereleaseOrigin) origins.add(prereleaseOrigin);
    if (this.options.config.downloadUrls) {
      for (const url of Object.values(this.options.config.downloadUrls)) {
        const origin = extractHttpOrigin(url);
        if (origin) origins.add(origin);
      }
    }
    if (this.effectiveGithubConfig()) {
      origins.add("https://github.com");
    }
    return origins;
  }

  private isOfficialUpdateOrigin(urlOrOrigin: string | null | undefined): boolean {
    const origin = extractHttpOrigin(urlOrOrigin);
    return origin !== null && this.officialUpdateOrigins().has(origin);
  }

  private isConnectedToOfficialServer(serverUrl = this.serverUrl): boolean {
    if (!serverUrl) return true;
    const serverOrigin = extractHttpOrigin(serverUrl);
    return (
      serverOrigin !== null &&
      this.officialControlOrigin !== null &&
      serverOrigin === this.officialControlOrigin
    );
  }

  private currentUnofficialServerOrigin(serverUrl = this.serverUrl): string | null {
    if (!serverUrl || this.isConnectedToOfficialServer(serverUrl)) return null;
    return extractHttpOrigin(serverUrl);
  }

  private isCurrentUnofficialServerTrusted(): boolean {
    const origin = this.currentUnofficialServerOrigin();
    return origin !== null && this.trustedUpdateOrigins.has(origin);
  }

  private isUntrustedUnofficialUpdate(): boolean {
    return Boolean(this.state.isUnofficialUpdate) && !this.isCurrentUnofficialServerTrusted();
  }

  private effectiveFeedUrl(allowPrerelease = this.state.allowPrerelease): string | null {
    const serverFeed =
      this.serverFeedUrl &&
      (!this.isConnectedToOfficialServer() || this.isOfficialUpdateOrigin(this.serverFeedUrl))
        ? this.serverFeedUrl
        : null;
    const candidate = allowPrerelease
      ? this.options.config.prereleaseFeedUrl || serverFeed || this.options.config.feedUrl
      : serverFeed || this.options.config.feedUrl;
    if (!candidate) return null;
    const cleaned = candidate.trim().replace(/\/+$/u, "");
    return isValidUpdateUrl(cleaned, this.options.allowInsecureLocalhost) ? cleaned : null;
  }

  private resolveOfficialBuiltInInstallerDownloadUrl(): string | null {
    if (
      this.feedInstallerUrl &&
      isValidUpdateUrl(this.feedInstallerUrl, this.options.allowInsecureLocalhost) &&
      this.isOfficialUpdateOrigin(this.feedInstallerUrl)
    ) {
      return this.feedInstallerUrl;
    }
    const fromConfig = this.options.config.downloadUrls?.[this.options.platform];
    if (
      fromConfig &&
      isValidUpdateUrl(fromConfig, this.options.allowInsecureLocalhost) &&
      this.isOfficialUpdateOrigin(fromConfig)
    ) {
      return fromConfig;
    }
    return null;
  }

  private resolveInstallerDownloadUrl(): string | null {
    if (!this.state.isUnofficialUpdate) {
      return this.resolveOfficialBuiltInInstallerDownloadUrl();
    }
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
    sourceOrigin: string | null;
    isUnofficial: boolean;
  } | null> {
    this.feedInstallerUrl = null;
    const feedOrigin = extractHttpOrigin(feedUrl);
    const feedIsOfficial = this.isOfficialUpdateOrigin(feedUrl);
    const usingDedicatedPrereleaseUrl =
      this.state.allowPrerelease &&
      Boolean(this.options.config.prereleaseFeedUrl) &&
      this.options.config.prereleaseFeedUrl !== this.options.config.feedUrl &&
      feedUrl === this.options.config.prereleaseFeedUrl!.trim().replace(/\/+$/u, "");
    const channel = usingDedicatedPrereleaseUrl
      ? "latest"
      : this.state.allowPrerelease
        ? this.preferredPrereleaseChannel()
        : "latest";

    if (this.options.autoUpdater && this.canUseAutoUpdater()) {
      this.options.autoUpdater.configure({
        provider: "generic",
        feedUrl,
        allowPrerelease: this.state.allowPrerelease,
        channel,
        autoInstallOnAppQuit: feedIsOfficial || this.isCurrentUnofficialServerTrusted(),
      });
      const info = await this.options.autoUpdater.checkForUpdates();
      if (!info?.version) return null;
      return {
        version: info.version.trim(),
        source: "feed",
        mode: "auto",
        releaseNotes: formatReleaseNotes(info.releaseNotes),
        releaseDate: info.releaseDate ?? null,
        sourceOrigin: feedOrigin,
        isUnofficial: !feedIsOfficial,
      };
    }

    // Unpackaged / unsigned fallback: fetch the Generic Feed YAML directly.
    const candidates = feedYamlCandidates(this.options.platform, this.effectiveArch(), channel);
    let lastError: Error | null = null;
    for (const yamlName of candidates) {
      const result = await this.fetchFeedYaml(`${feedUrl}/${yamlName}`, `${feedUrl}/`, signal);
      if (result.kind === "no-release") return null;
      if (result.kind === "ok") {
        let installerUrl = result.installerUrl;
        if (this.isConnectedToOfficialServer() && installerUrl && !this.isOfficialUpdateOrigin(installerUrl)) {
          installerUrl = null;
        }
        if (installerUrl) this.feedInstallerUrl = installerUrl;
        const installerOrigin = extractHttpOrigin(installerUrl);
        const installerIsOfficial = !installerUrl || this.isOfficialUpdateOrigin(installerUrl);
        const isUnofficial = !feedIsOfficial || !installerIsOfficial;
        return {
          version: result.parsed.version,
          source: "feed",
          mode: "installer",
          releaseNotes: null,
          releaseDate: result.parsed.releaseDate ?? null,
          sourceOrigin: isUnofficial ? (installerOrigin ?? feedOrigin) : feedOrigin,
          isUnofficial,
        };
      }
      lastError = result.error;
    }
    throw lastError ?? new Error("Update feed returned no valid metadata");
  }

  private async checkGitHubReleases(
    github: DesktopUpdateGitHubConfig,
    signal: AbortSignal,
  ): Promise<{
    version: string;
    source: "feed";
    mode: "auto" | "installer";
    releaseNotes: string | null;
    releaseDate: string | null;
    sourceOrigin: string | null;
    isUnofficial: boolean;
  } | null> {
    this.feedInstallerUrl = null;
    if (this.options.autoUpdater && this.canUseAutoUpdater()) {
      this.options.autoUpdater.configure({
        provider: "github",
        owner: github.owner,
        repo: github.repo,
        allowPrerelease: this.state.allowPrerelease,
      });
      try {
        const info = await this.options.autoUpdater.checkForUpdates();
        if (!info?.version) return null;
        if (info.tag && Array.isArray(info.files) && info.files.length > 0) {
          const assetName = pickInstallerAssetFromYaml(
            info.files.map((f) => (f?.url ? `  - url: ${f.url}` : "")).join("\n"),
            this.options.platform,
          );
          if (assetName) {
            const candidate = `https://github.com/${github.owner}/${github.repo}/releases/download/${encodeURIComponent(info.tag)}/${encodeURIComponent(assetName)}`;
            if (isValidUpdateUrl(candidate, this.options.allowInsecureLocalhost)) {
              this.feedInstallerUrl = candidate;
            }
          }
        }
        return {
          version: info.version.trim(),
          source: "feed",
          mode: "auto",
          releaseNotes: formatReleaseNotes(info.releaseNotes),
          releaseDate: info.releaseDate ?? null,
          sourceOrigin: "https://github.com",
          isUnofficial: false,
        };
      } catch (err) {
        // Legacy stable releases (e.g. v2.x) lack v3 `latest-*.yml` assets; if GitHub's latest
        // stable tag is older than or equal to the installed version, treat as up-to-date.
        const missingTag = extractTagFromChannelNotFoundError(err);
        if (missingTag && !this.state.allowPrerelease) {
          const cmp = compareUpdateVersions(missingTag, this.options.currentVersion);
          if (cmp !== null && cmp <= 0) {
            return null;
          }
        }
        throw err;
      }
    }

    // Unpackaged / unsigned fallback: read GitHub's zero-rate-limit `releases.atom` feed,
    // pick the newest eligible release, and inspect its platform YAML asset.
    const atomUrl = `https://github.com/${github.owner}/${github.repo}/releases.atom`;
    const xml = await this.fetchTextWithTimeout(
      atomUrl,
      "application/atom+xml, application/xml, text/xml, */*",
      signal,
      524_288,
    );
    const entries = parseGitHubReleasesAtom(xml).filter(
      (entry) => this.state.allowPrerelease || !isPrereleaseVersion(entry.version),
    );
    entries.sort((a, b) => compareUpdateVersions(b.version, a.version) ?? 0);
    const newest = entries[0];
    if (!newest || compareUpdateVersions(newest.version, this.options.currentVersion) !== 1) {
      return null;
    }

    const baseDownload = `https://github.com/${github.owner}/${github.repo}/releases/download/${encodeURIComponent(newest.tag)}/`;
    const tagChannel = prereleaseChannelOf(newest.version);
    const channels = tagChannel ? [tagChannel, "latest"] : ["latest"];
    const tried = new Set<string>();
    let lastError: Error | null = null;
    for (const ch of channels) {
      for (const yamlName of feedYamlCandidates(this.options.platform, this.effectiveArch(), ch)) {
        if (tried.has(yamlName)) continue;
        tried.add(yamlName);
        const result = await this.fetchFeedYaml(`${baseDownload}${yamlName}`, baseDownload, signal);
        if (result.kind === "ok") {
          if (result.installerUrl && this.isOfficialUpdateOrigin(result.installerUrl)) {
            this.feedInstallerUrl = result.installerUrl;
          }
          return {
            version: result.parsed.version,
            source: "feed",
            mode: "installer",
            releaseNotes: newest.releaseNotes,
            releaseDate: result.parsed.releaseDate ?? newest.releaseDate,
            sourceOrigin: "https://github.com",
            isUnofficial: false,
          };
        }
        if (result.kind === "error") lastError = result.error;
      }
    }
    throw lastError ?? new Error(`Release ${newest.tag} has no matching update metadata`);
  }

  private async fetchTextWithTimeout(
    url: string,
    accept: string,
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<string> {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.config.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    );
    timeout.unref();
    try {
      const res = await this.options.fetcher(url, {
        headers: { accept },
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`Update feed returned HTTP ${res.status}`);
      }
      return await readBoundedText(res, controller.signal, maxBytes);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  private async fetchFeedYaml(
    yamlUrl: string,
    assetBaseUrl: string,
    signal: AbortSignal,
  ): Promise<
    | { kind: "ok"; parsed: ParsedGenericFeedYaml; installerUrl: string | null }
    | { kind: "no-release" }
    | { kind: "error"; error: Error }
  > {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.config.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    );
    timeout.unref();
    try {
      const res = await this.options.fetcher(yamlUrl, {
        headers: { accept: "text/yaml, text/plain, */*" },
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      if (
        res.status === 404 &&
        res.headers.get("x-aa-update-status")?.trim().toLowerCase() === "no-release"
      ) {
        return { kind: "no-release" };
      }
      if (!res.ok) {
        return { kind: "error", error: new Error(`Update feed returned HTTP ${res.status}`) };
      }
      const text = await readBoundedText(res, controller.signal, 131_072);
      const parsed = parseGenericFeedYaml(text);
      if (!parsed) {
        return { kind: "error", error: new Error("Invalid update feed YAML") };
      }
      let installerUrl: string | null = null;
      const assetPath = pickInstallerAssetFromYaml(text, this.options.platform, parsed.path);
      if (assetPath) {
        try {
          const resolved = new URL(assetPath, assetBaseUrl).href;
          if (isValidUpdateUrl(resolved, this.options.allowInsecureLocalhost)) {
            installerUrl = resolved;
          }
        } catch {
          installerUrl = null;
        }
      }
      return { kind: "ok", parsed, installerUrl };
    } catch (err) {
      return {
        kind: "error",
        error: err instanceof Error ? err : new Error(String(err)),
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
    announcedDesktop: boolean;
    update: {
      version: string;
      source: "server";
      mode: "auto" | "installer";
      releaseNotes: string | null;
      releaseDate: string | null;
      sourceOrigin: string | null;
      isUnofficial: boolean;
    } | null;
  }> {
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

      const connectedOfficial = this.isConnectedToOfficialServer(serverUrl);
      const serverOrigin = extractHttpOrigin(serverUrl);
      this.serverFeedUrl = null;
      this.serverDownloadUrls = null;

      if (typeof payload.desktop_update_feed_url === "string" && payload.desktop_update_feed_url.trim()) {
        const candidateFeed = payload.desktop_update_feed_url.trim();
        if (
          isValidUpdateUrl(candidateFeed, this.options.allowInsecureLocalhost) &&
          (!connectedOfficial || this.isOfficialUpdateOrigin(candidateFeed))
        ) {
          this.serverFeedUrl = candidateFeed;
        }
      }
      if (payload.desktop_download_urls && typeof payload.desktop_download_urls === "object") {
        const filtered: Partial<Record<string, string>> = {};
        for (const [plat, rawUrl] of Object.entries(payload.desktop_download_urls as Record<string, unknown>)) {
          if (typeof rawUrl !== "string") continue;
          const trimmed = rawUrl.trim();
          if (!isValidUpdateUrl(trimmed, this.options.allowInsecureLocalhost)) continue;
          if (connectedOfficial && !this.isOfficialUpdateOrigin(trimmed)) continue;
          filtered[plat] = trimmed;
        }
        if (Object.keys(filtered).length > 0) {
          this.serverDownloadUrls = filtered;
        }
      }

      const platformServerDownloadUrl = this.serverDownloadUrls?.[this.options.platform] ?? null;
      const officialConfigDownloadUrl = this.options.config.downloadUrls?.[this.options.platform] ?? null;
      const resolvedServerUpdateOrigin = connectedOfficial
        ? (extractHttpOrigin(platformServerDownloadUrl) ?? extractHttpOrigin(officialConfigDownloadUrl) ?? serverOrigin)
        : (extractHttpOrigin(platformServerDownloadUrl) ?? serverOrigin);

      const explicitDesktopVersion =
        typeof payload.desktop_latest_version === "string" ? payload.desktop_latest_version.trim() : "";
      if (explicitDesktopVersion) {
        const cmp = compareUpdateVersions(explicitDesktopVersion, this.options.currentVersion);
        if (cmp === 1 && (this.state.allowPrerelease || !isPrereleaseVersion(explicitDesktopVersion))) {
          return {
            announcedDesktop: true,
            update: {
              version: explicitDesktopVersion,
              source: "server",
              mode: "installer",
              releaseNotes:
                typeof payload.desktop_release_notes === "string" ? payload.desktop_release_notes : null,
              releaseDate: null,
              sourceOrigin: resolvedServerUpdateOrigin,
              isUnofficial: !connectedOfficial,
            },
          };
        }
        return { announcedDesktop: true, update: null };
      }

      const serverVersion = typeof payload.version === "string" ? payload.version.trim() : "";
      if (!serverVersion) return { announcedDesktop: false, update: null };
      const cmp = compareUpdateVersions(serverVersion, this.options.serverVersion);
      if (cmp === null) {
        throw new Error("Unsupported server version format.");
      }
      if (cmp > 0) {
        return {
          announcedDesktop: false,
          update: {
            version: serverVersion,
            source: "server",
            mode: "installer",
            releaseNotes: null,
            releaseDate: null,
            sourceOrigin: resolvedServerUpdateOrigin,
            isUnofficial: !connectedOfficial,
          },
        };
      }
      return { announcedDesktop: false, update: null };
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

  /** Cancels any in-flight update check/download and cleans downloads & trust state before Factory Reset deletes `updatesDir`. */
  cancelForFactoryReset(): void {
    this.trustedUpdateOrigins.clear();
    this.serverUrl = null;
    this.serverFeedUrl = null;
    this.serverDownloadUrls = null;
    this.feedInstallerUrl = null;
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
      unofficialServerOrigin: this.currentUnofficialServerOrigin(),
      unofficialAutoDownloadTrusted: this.isCurrentUnofficialServerTrusted(),
      updateSourceOrigin: null,
      isUnofficialUpdate: false,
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

export function toDeviceRemoteUpdateState(state: DesktopUpdateState): DeviceRemoteUpdateState {
  const mappedStatus =
    state.status === "upToDate" ? ("up_to_date" as const) : state.status;
  return {
    supported: true,
    can_auto_install: state.canAutoInstall,
    status: mappedStatus,
    current_version: state.currentVersion,
    latest_version: state.latestVersion,
    release_notes: state.releaseNotes,
    release_date: state.releaseDate,
    progress_percent: state.progressPercent,
    downloaded_bytes: state.downloadedBytes,
    total_bytes: state.totalBytes,
    bytes_per_second: state.bytesPerSecond,
    last_checked_at: state.lastCheckedAt,
    error: state.error,
    error_detail: state.errorDetail,
  };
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
