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
import type { DesktopChannel } from "./channel.js";
import { htmlToMarkdown } from "./release-notes.js";
import {
  createAutoUpdaterAdapterFromElectronUpdater,
  createElectronAutoUpdaterAdapter,
  doesCompletedCheckMatchDownload,
  waitForSettlementOrAbort,
  type AutoUpdaterAdapter,
  type AutoUpdaterCheckIdentity,
  type AutoUpdaterFeedConfig,
  type AutoUpdaterProgressInfo,
  type AutoUpdaterUpdateInfo,
} from "./update-auto-adapter.js";
import {
  candidateChannelOf,
  extractHttpOrigin,
  extractTagFromChannelNotFoundError,
  feedYamlCandidates,
  isCodeSignatureVerificationError,
  isReadOnlyRuntimeUpdateError,
  isUpdateCandidateEligible,
  isVersionEligibleForChannel,
  parseGenericFeedYaml,
  parseGitHubReleasesAtom,
  pickInstallerAssetFromUrls,
  pickInstallerAssetFromYaml,
  selectWinningUpdateCandidate,
  type ParsedGenericFeedYaml,
  type ParsedGitHubAtomEntry,
  type UpdateCandidate,
  type UpdateCandidateChannel,
  type UpdateCandidateProvider,
} from "./update-candidate.js";
import { downloadDesktopInstaller, isValidUpdateUrl } from "./update-download.js";
import {
  compareUpdateVersions,
  isPrereleaseVersion,
  prereleaseChannelOf,
} from "./update-version.js";

export {
  createAutoUpdaterAdapterFromElectronUpdater,
  createElectronAutoUpdaterAdapter,
  isCodeSignatureVerificationError,
  isReadOnlyRuntimeUpdateError,
  isUpdateCandidateEligible,
  parseGenericFeedYaml,
  parseGitHubReleasesAtom,
  pickInstallerAssetFromUrls,
  pickInstallerAssetFromYaml,
  selectWinningUpdateCandidate,
  type AutoUpdaterAdapter,
  type AutoUpdaterCheckIdentity,
  type AutoUpdaterFeedConfig,
  type AutoUpdaterProgressInfo,
  type AutoUpdaterUpdateInfo,
  type ParsedGenericFeedYaml,
  type ParsedGitHubAtomEntry,
  type UpdateCandidate,
  type UpdateCandidateChannel,
  type UpdateCandidateProvider,
};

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
  /** Optional explicit app channel (`"alpha"` isolates updates strictly to `-alpha.` releases). */
  channel?: DesktopChannel;
  /** Built-in sibling `server-v3` version recorded at build time (v2-compatible `/healthz` comparison). */
  serverVersion: string;
  /** Compiled built-in official control plane URL (`config.defaultControlUrl`). */
  defaultControlUrl?: string;
  platform: NodeJS.Platform;
  /** CPU architecture override (defaults to `process.arch`, used for arch-first asset & YAML selection). */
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
  /** Rollback hook called at most once per install attempt if install fails synchronously or asynchronously. */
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

interface CheckContext {
  checkGeneration: number;
  sessionGeneration: number;
  serverUrl: string | null;
  serverOrigin: string | null;
  allowPrerelease: boolean;
  signal: AbortSignal;
}

interface ActiveDownloadTask {
  id: number;
  generation: number;
  mode: "auto" | "installer";
  expectedVersion: string;
  channel: UpdateCandidateChannel;
  sourceOrigin: string | null;
  isUnofficial: boolean;
  failed: boolean;
  downloadedInfo: AutoUpdaterUpdateInfo | null;
}

interface ActiveUnderlyingAutoUpdaterCheck {
  identity: AutoUpdaterCheckIdentity;
  settlement: Promise<void>;
}

interface StagedAutoUpdate {
  taskId: number;
  version: string;
  channel: UpdateCandidateChannel;
  sourceOrigin: string | null;
  isUnofficial: boolean;
}

interface ActiveInstallAttempt {
  id: number;
  rollbackPromise: Promise<DesktopUpdateState> | null;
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

function formatErrorDetail(err: unknown, fallback = "Update failed"): string {
  return err instanceof Error ? err.message : String(err ?? fallback);
}

export class DesktopUpdateService {
  private state: DesktopUpdateState;
  private serverUrl: string | null = null;
  private generation = 0;
  private sessionGeneration = 0;
  private checkGeneration = 0;
  private checkPromise: Promise<DesktopUpdateState> | null = null;
  private checkManualRequested = false;
  private underlyingCheckSeq = 0;
  private activeUnderlyingCheck: ActiveUnderlyingAutoUpdaterCheck | null = null;
  private lastCompletedUnderlyingCheck: AutoUpdaterCheckIdentity | null = null;
  private downloadPromise: Promise<DesktopUpdateState> | null = null;
  private checkAbort: AbortController | null = null;
  private downloadAbort: AbortController | null = null;
  private downloadTaskSeq = 0;
  private activeDownloadTask: ActiveDownloadTask | null = null;
  private pendingAutoDownloadSettlement: Promise<void> | null = null;
  private activeAutoDownloadOwnerTaskId: number | null = null;
  private stagedAutoUpdate: StagedAutoUpdate | null = null;
  private installAttemptSeq = 0;
  private activeInstallAttempt: ActiveInstallAttempt | null = null;
  private lastFailedInstallAttempt: { id: number; promise: Promise<DesktopUpdateState> } | null = null;
  private activeCandidate: UpdateCandidate | null = null;
  private committedServerFeedUrl: string | null = null;
  private installerPath: string | null = null;
  private installerVersion: string | null = null;
  private installerCandidateUrl: string | null = null;
  private readonly appChannel: DesktopChannel;
  private readonly officialControlOrigin: string | null;
  private readonly trustedUpdateOrigins = new Set<string>();
  private autoInstallDisabled = false;
  private disposed = false;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setTimeout> | null = null;
  private nextPeriodicDueAtMs = 0;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(private readonly options: DesktopUpdateServiceOptions) {
    this.appChannel =
      options.channel === "alpha" || prereleaseChannelOf(options.currentVersion) === "alpha"
        ? "alpha"
        : "release";
    this.officialControlOrigin = extractHttpOrigin(options.defaultControlUrl);
    for (const entry of options.initialTrustedUpdateOrigins ?? []) {
      const normalized = extractHttpOrigin(entry);
      if (normalized) this.trustedUpdateOrigins.add(normalized);
    }
    const defaultAllowPrerelease =
      this.appChannel === "alpha"
        ? true
        : (options.initialAllowPrerelease ?? isPrereleaseVersion(options.currentVersion));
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
          this.handleAutoUpdaterProgress(info);
        }),
        options.autoUpdater.onUpdateDownloaded((info) => {
          this.handleAutoUpdaterDownloaded(info);
        }),
        options.autoUpdater.onError((err) => {
          void this.handleAutoUpdaterError(err);
        }),
      );
    }
    this.cleanupDownloadsDir(null);
  }

  private handleAutoUpdaterProgress(info: AutoUpdaterProgressInfo): void {
    if (this.disposed || this.state.mode !== "auto" || this.state.status !== "downloading") return;
    const task = this.activeDownloadTask;
    if (!task || task.mode !== "auto" || task.failed) return;
    if (this.activeAutoDownloadOwnerTaskId !== task.id) return;
    if (task.generation !== this.generation) return;
    if (!isVersionEligibleForChannel(task.expectedVersion, this.state.allowPrerelease, this.appChannel)) return;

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
  }

  private handleAutoUpdaterDownloaded(info: AutoUpdaterUpdateInfo): void {
    if (this.disposed || this.state.mode !== "auto" || this.state.status !== "downloading") return;
    const task = this.activeDownloadTask;
    if (!task || task.mode !== "auto" || task.failed) return;
    // Only record metadata for the task that currently owns `autoUpdater.downloadUpdate()`,
    // and never transition to `ready` directly from this global listener: `ready` is committed
    // strictly when that task's own `downloadUpdate()` Promise resolves so a late event from a
    // cancelled prior download of the same version cannot prematurely mark a new download ready.
    if (this.activeAutoDownloadOwnerTaskId !== task.id) return;
    if (task.generation !== this.generation) return;

    const reportedVersion = info.version?.trim() || null;
    if (reportedVersion && compareUpdateVersions(reportedVersion, task.expectedVersion) !== 0) {
      return;
    }
    const effectiveVersion = reportedVersion ?? task.expectedVersion;
    if (!isVersionEligibleForChannel(effectiveVersion, this.state.allowPrerelease, this.appChannel)) {
      return;
    }
    task.downloadedInfo = info;
  }

  private handleAutoUpdaterError(err: unknown): Promise<DesktopUpdateState> | void {
    if (this.disposed) return;

    if (
      this.activeInstallAttempt !== null ||
      (this.state.status === "installing" && this.state.mode === "auto")
    ) {
      return this.handleAutoUpdaterFailure(err, {
        installAttemptId: this.activeInstallAttempt?.id ?? null,
      });
    }
    if (this.state.mode === "auto" && this.state.status === "ready") {
      return this.handleAutoUpdaterFailure(err);
    }
    if (this.state.mode === "auto" && this.state.status === "downloading") {
      const task = this.activeDownloadTask;
      if (
        !task ||
        task.mode !== "auto" ||
        task.failed ||
        this.activeAutoDownloadOwnerTaskId !== task.id ||
        task.generation !== this.generation
      ) {
        return;
      }
      // In `electron-updater@6.8.11`, every real download failure rejects the scoped
      // `downloadUpdate()` Promise (handled in `download()`'s catch block). An untagged global
      // `error` event while a healthy download Promise is pending may belong to a previously
      // cancelled download settling late, so ignore it here unless it is a fail-closed code
      // signature verification error.
      if (isCodeSignatureVerificationError(err)) {
        return this.handleAutoUpdaterFailure(err, { downloadTaskId: task.id });
      }
      return;
    }

    // During `checking` (or idle/available), let `check()` handle fallback to GitHub/Control
    // while still remembering macOS read-only runtime status for official updates.
    const activeCheckIsUnofficial = this.activeUnderlyingCheck?.identity.isUnofficial ?? false;
    if (
      !isCodeSignatureVerificationError(err) &&
      this.options.platform === "darwin" &&
      !this.state.isUnofficialUpdate &&
      !activeCheckIsUnofficial &&
      isReadOnlyRuntimeUpdateError(err)
    ) {
      this.autoInstallDisabled = true;
    }
  }

  /**
   * Single unified idempotent failure teardown helper for BOTH sync throws and async `onError`
   * events across `installing`, `ready`, and `downloading` auto-updater phases.
   *
   * Guarantees:
   * - Fires `onQuitAndInstallFailed` at most once per install attempt.
   * - Revokes `installing` / `ready` / active download state and transitions cleanly to `error`.
   * - Preserves fail-closed code signature verification (never downgrades to manual installer).
   */
  private handleAutoUpdaterFailure(
    err: unknown,
    opts?: {
      installAttemptId?: number | null;
      downloadTaskId?: number | null;
      fromDownloadCatch?: boolean;
    },
  ): Promise<DesktopUpdateState> {
    if (this.disposed) return Promise.resolve(this.getState());

    const detail = formatErrorDetail(err);
    const isSigErr = isCodeSignatureVerificationError(err);
    const isOfficialDarwinReadOnly =
      !isSigErr &&
      this.options.platform === "darwin" &&
      !this.state.isUnofficialUpdate &&
      isReadOnlyRuntimeUpdateError(err);
    if (isOfficialDarwinReadOnly) {
      this.autoInstallDisabled = true;
    }

    // Phase 1: Install attempt teardown (sync throw or async `error` after `quitAndInstall()`).
    if (
      opts?.installAttemptId != null ||
      this.activeInstallAttempt !== null ||
      (this.state.status === "installing" && this.state.mode === "auto")
    ) {
      const requestedId = opts?.installAttemptId ?? this.activeInstallAttempt?.id ?? null;
      if (requestedId !== null) {
        if (this.activeInstallAttempt?.id === requestedId && this.activeInstallAttempt.rollbackPromise) {
          return this.activeInstallAttempt.rollbackPromise;
        }
        if (this.lastFailedInstallAttempt?.id === requestedId) {
          return this.lastFailedInstallAttempt.promise;
        }
        if (opts?.installAttemptId != null && this.activeInstallAttempt?.id !== requestedId) {
          return Promise.resolve(this.getState());
        }
      } else if (this.activeInstallAttempt?.rollbackPromise) {
        return this.activeInstallAttempt.rollbackPromise;
      }

      const attempt = this.activeInstallAttempt;
      this.stagedAutoUpdate = null;
      this.activeDownloadTask = null;
      this.activeAutoDownloadOwnerTaskId = null;

      const rollbackPromise = (async (): Promise<DesktopUpdateState> => {
        try {
          await this.options.onQuitAndInstallFailed?.(err);
        } catch {
          // Never mask the original quitAndInstall error.
        }
        if (attempt && this.activeInstallAttempt?.id === attempt.id) {
          this.activeInstallAttempt = null;
        }
        if (!this.disposed) {
          this.publish({
            status: "error",
            mode: "auto",
            canAutoInstall: this.canUseAutoUpdater(),
            progressPercent: null,
            bytesPerSecond: null,
            error: "installFailed",
            errorDetail: detail,
          });
        }
        return this.getState();
      })();

      if (attempt) {
        attempt.rollbackPromise = rollbackPromise;
        this.lastFailedInstallAttempt = { id: attempt.id, promise: rollbackPromise };
      }
      return rollbackPromise;
    }

    // Phase 2: Ready-state async failure (e.g. post-download signature verification failure).
    // Revokes `ready` and fails closed without ever downgrading to an unverified manual installer.
    if (this.state.mode === "auto" && this.state.status === "ready") {
      if (this.activeDownloadTask) this.activeDownloadTask.failed = true;
      this.stagedAutoUpdate = null;
      this.activeDownloadTask = null;
      this.activeAutoDownloadOwnerTaskId = null;
      this.publish({
        status: "error",
        mode: "auto",
        canAutoInstall: this.canUseAutoUpdater(),
        progressPercent: null,
        downloadedBytes: 0,
        totalBytes: null,
        bytesPerSecond: null,
        error: "downloadFailed",
        errorDetail: detail,
      });
      return Promise.resolve(this.getState());
    }

    // Phase 3: Active download failure (signature verification `onError` or rejected `downloadUpdate()`).
    if (this.state.mode === "auto" && this.state.status === "downloading") {
      const task = this.activeDownloadTask;
      if (opts?.downloadTaskId != null && task?.id !== opts.downloadTaskId) {
        return Promise.resolve(this.getState());
      }
      if (task?.failed) {
        return Promise.resolve(this.getState());
      }

      if (task) task.failed = true;
      this.activeDownloadTask = null;
      this.activeAutoDownloadOwnerTaskId = null;
      this.stagedAutoUpdate = null;
      if (!opts?.fromDownloadCatch && this.downloadAbort) {
        const activeAbort = this.downloadAbort;
        this.downloadAbort = null;
        this.downloadPromise = null;
        activeAbort.abort();
      }
      this.publish({
        status: "error",
        mode: "auto",
        canAutoInstall: this.canUseAutoUpdater(),
        progressPercent: null,
        bytesPerSecond: null,
        error: "downloadFailed",
        errorDetail: detail,
      });
      return Promise.resolve(this.getState());
    }

    return Promise.resolve(this.getState());
  }

  private invalidateInFlightCheck(): void {
    ++this.checkGeneration;
    this.checkAbort?.abort();
    this.checkAbort = null;
    this.checkPromise = null;
    this.checkManualRequested = false;
  }

  private isCheckContextCurrent(ctx: CheckContext): boolean {
    if (this.disposed) return false;
    if (ctx.signal.aborted) return false;
    if (ctx.checkGeneration !== this.checkGeneration) return false;
    if (ctx.sessionGeneration !== this.sessionGeneration) return false;
    if (ctx.serverUrl !== this.serverUrl) return false;
    if (ctx.serverOrigin !== extractHttpOrigin(this.serverUrl)) return false;
    if (ctx.allowPrerelease !== this.state.allowPrerelease) return false;
    return true;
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

  /**
   * Returns true when an active `downloading` or `ready` update comes from an official built-in
   * feed that remains valid across control-plane server switches.
   */
  private isOfficialBuiltInUpdatePreservable(): boolean {
    if (this.state.isUnofficialUpdate) return false;
    if (this.state.source !== "feed") return false;
    const version =
      this.stagedAutoUpdate?.version ??
      this.activeDownloadTask?.expectedVersion ??
      this.activeCandidate?.version ??
      this.state.latestVersion;
    if (!version || !isVersionEligibleForChannel(version, this.state.allowPrerelease, this.appChannel)) {
      return false;
    }
    const sourceOrigin =
      this.activeDownloadTask?.sourceOrigin ??
      this.stagedAutoUpdate?.sourceOrigin ??
      this.activeCandidate?.sourceOrigin ??
      this.state.updateSourceOrigin;
    if (sourceOrigin && !this.isOfficialUpdateOrigin(sourceOrigin)) {
      return false;
    }
    return true;
  }

  syncSession(serverUrl: string | null): Promise<DesktopUpdateState> {
    const normalized = serverUrl?.trim().replace(/\/+$/u, "") || null;
    if (normalized === this.serverUrl) {
      if (this.checkPromise) return this.checkPromise;
      return Promise.resolve(this.getState());
    }

    this.serverUrl = normalized;
    ++this.sessionGeneration;
    this.committedServerFeedUrl = null;
    this.invalidateInFlightCheck();

    const nextUnofficialOrigin = this.currentUnofficialServerOrigin();
    const nextTrusted = this.isCurrentUnofficialServerTrusted();
    if (!normalized) {
      if (this.state.status === "installing") {
        this.publish({
          unofficialServerOrigin: null,
          unofficialAutoDownloadTrusted: false,
        });
        return Promise.resolve(this.getState());
      }
      if (
        (this.state.status === "downloading" || this.state.status === "ready") &&
        this.isOfficialBuiltInUpdatePreservable()
      ) {
        this.publish({
          unofficialServerOrigin: null,
          unofficialAutoDownloadTrusted: false,
        });
        return Promise.resolve(this.getState());
      }
      // Offline mode clears server-only, unofficial, non-official downloads, or interrupted checks.
      if (
        this.state.source === "server" ||
        this.state.isUnofficialUpdate ||
        this.state.status === "checking" ||
        this.state.status === "downloading" ||
        this.state.status === "ready"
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

    if (this.state.status === "installing") {
      this.publish({
        unofficialServerOrigin: nextUnofficialOrigin,
        unofficialAutoDownloadTrusted: nextTrusted,
      });
      return Promise.resolve(this.getState());
    }

    if (this.state.status === "downloading" || this.state.status === "ready") {
      if (this.isOfficialBuiltInUpdatePreservable()) {
        // Keep a valid official built-in download/ready update running seamlessly across server switches.
        this.publish({
          unofficialServerOrigin: nextUnofficialOrigin,
          unofficialAutoDownloadTrusted: nextTrusted,
        });
        return Promise.resolve(this.getState());
      }
      // Non-official or server-specific download/ready state is invalid for the new server:
      // cleanly cancel & reset before checking the new server (never leaving UI stuck in `downloading`).
      this.resetToIdle();
      return this.check({ manual: false });
    }

    const shouldClearStaleUpdate =
      this.state.isUnofficialUpdate ||
      this.state.source === "server" ||
      this.state.status === "checking";

    if (shouldClearStaleUpdate) {
      this.resetToIdle();
    } else {
      this.publish({
        unofficialServerOrigin: nextUnofficialOrigin,
        unofficialAutoDownloadTrusted: nextTrusted,
      });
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
    const checkGeneration = ++this.checkGeneration;
    const sessionGeneration = this.sessionGeneration;
    const serverUrl = this.serverUrl;
    const allowPrerelease = this.state.allowPrerelease;
    const controller = new AbortController();
    const ctx: CheckContext = {
      checkGeneration,
      sessionGeneration,
      serverUrl,
      serverOrigin: extractHttpOrigin(serverUrl),
      allowPrerelease,
      signal: controller.signal,
    };
    this.checkAbort = controller;
    this.checkManualRequested = manual && !silent;
    const prevReadyState = this.state.status === "ready" ? { ...this.state } : null;
    const prevReadyCandidate = this.state.status === "ready" ? this.activeCandidate : null;

    this.publish({
      status: "checking",
      canAutoInstall: this.canUseAutoUpdater(allowPrerelease),
      error: null,
      errorDetail: null,
    });

    const promise = (async () => {
      let feedError: unknown = null;
      let serverError: unknown = null;
      let serverAnnouncedDesktop = false;
      let serverFeedUrl: string | null = null;
      let feedSucceeded = false;
      const eligibleCandidates: UpdateCandidate[] = [];

      try {
        // Probe Control Plane `/healthz` first when connected so self-hosted servers advertising
        // `desktop_update_feed_url` / `desktop_download_urls` take effect on the very first check
        // (while official/offline sessions ignore non-official overrides).
        if (ctx.serverUrl) {
          try {
            const health = await this.checkServerHealth(ctx.serverUrl, ctx.signal);
            if (!this.isCheckContextCurrent(ctx)) return this.getState();
            serverAnnouncedDesktop = health.announcedDesktop;
            serverFeedUrl = health.serverFeedUrl;
            if (
              health.candidate &&
              isUpdateCandidateEligible(health.candidate, {
                currentVersion: this.options.currentVersion,
                bundledServerVersion: this.options.serverVersion,
                allowPrerelease: ctx.allowPrerelease,
                currentChannel: this.appChannel,
              })
            ) {
              eligibleCandidates.push(health.candidate);
            }
          } catch (err) {
            if (!this.isCheckContextCurrent(ctx)) return this.getState();
            serverError = err;
          }
        }

        if (!this.isCheckContextCurrent(ctx)) return this.getState();

        // Track 1: Primary Generic HTTPS Feed (`www.agents-anywhere.com/api/download/v3/update*`
        // or self-hosted server-advertised feed).
        const feedUrl = this.effectiveFeedUrl(ctx.allowPrerelease, serverFeedUrl, ctx.serverUrl);
        let feedProducedCandidate = false;
        if (feedUrl) {
          try {
            const feedCandidate = await this.checkFeed(feedUrl, ctx);
            if (!this.isCheckContextCurrent(ctx)) return this.getState();
            feedSucceeded = true;
            if (
              feedCandidate &&
              isUpdateCandidateEligible(feedCandidate, {
                currentVersion: this.options.currentVersion,
                bundledServerVersion: this.options.serverVersion,
                allowPrerelease: ctx.allowPrerelease,
                currentChannel: this.appChannel,
              })
            ) {
              eligibleCandidates.push(feedCandidate);
              feedProducedCandidate = true;
            }
          } catch (err) {
            if (!this.isCheckContextCurrent(ctx)) return this.getState();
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

        if (!this.isCheckContextCurrent(ctx)) return this.getState();

        // Track 1b: Built-in GitHub Releases fallback when the primary Generic HTTPS Feed is
        // unconfigured or unreachable (e.g. 404 / transient mirror outage).
        const githubCfg = this.effectiveGithubConfig();
        if (!feedProducedCandidate && !feedSucceeded && githubCfg) {
          try {
            const ghCandidate = await this.checkGitHubReleases(githubCfg, ctx);
            if (!this.isCheckContextCurrent(ctx)) return this.getState();
            feedSucceeded = true;
            feedError = null;
            if (
              ghCandidate &&
              isUpdateCandidateEligible(ghCandidate, {
                currentVersion: this.options.currentVersion,
                bundledServerVersion: this.options.serverVersion,
                allowPrerelease: ctx.allowPrerelease,
                currentChannel: this.appChannel,
              })
            ) {
              eligibleCandidates.push(ghCandidate);
            }
          } catch (err) {
            if (!this.isCheckContextCurrent(ctx)) return this.getState();
            if (!feedError) feedError = err;
            else {
              const primaryMsg = formatErrorDetail(feedError);
              const ghMsg = formatErrorDetail(err);
              feedError = new Error(`${primaryMsg}; GitHub fallback failed: ${ghMsg}`);
            }
            if (this.options.platform === "darwin" && isReadOnlyRuntimeUpdateError(err)) {
              this.autoInstallDisabled = true;
            }
          }
        }

        if (!this.isCheckContextCurrent(ctx)) {
          return this.getState();
        }

        this.committedServerFeedUrl = serverFeedUrl;
        const found = selectWinningUpdateCandidate(eligibleCandidates);

        const effectiveManual = (manual && !silent) || this.checkManualRequested;
        const checkedAt = new Date().toISOString();
        const unofficialServerOrigin = this.currentUnofficialServerOrigin();
        const unofficialAutoDownloadTrusted = this.isCurrentUnofficialServerTrusted();

        if (found) {
          const isUnofficial = !found.trustedSource;
          // If the exact same version from the same trust tier & origin is already downloaded and ready,
          // preserve `ready` state instead of resetting back to `available` and re-downloading.
          if (
            prevReadyState?.latestVersion &&
            isVersionEligibleForChannel(prevReadyState.latestVersion, ctx.allowPrerelease, this.appChannel) &&
            compareUpdateVersions(found.version, prevReadyState.latestVersion) === 0 &&
            Boolean(prevReadyState.isUnofficialUpdate) === isUnofficial &&
            (prevReadyState.updateSourceOrigin ?? null) === found.sourceOrigin
          ) {
            this.activeCandidate = prevReadyCandidate ?? found;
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
              isUnofficialUpdate: isUnofficial,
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

          if (
            this.installerVersion !== found.version ||
            (found.installerUrl && this.installerCandidateUrl && this.installerCandidateUrl !== found.installerUrl)
          ) {
            this.cleanupDownloadsDir(null);
            this.installerPath = null;
            this.installerVersion = null;
            this.installerCandidateUrl = null;
          }
          this.stagedAutoUpdate = null;
          this.activeCandidate = found;

          const ignored = !manual && this.isVersionIgnored(found.version);
          const canAutoInstall = found.mode === "auto" && this.canUseAutoUpdater(ctx.allowPrerelease);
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
            isUnofficialUpdate: isUnofficial,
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

          const allowAutoDownload = isUnofficial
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
        const hadServer = Boolean(ctx.serverUrl);
        const allFeedsFailed = hadAnyFeed && !feedSucceeded && feedError !== null;
        const serverOnlyFailed = !hadAnyFeed && hadServer && serverError !== null;

        this.activeCandidate = null;
        this.stagedAutoUpdate = null;

        if ((allFeedsFailed && !serverAnnouncedDesktop) || serverOnlyFailed) {
          const err = feedError ?? serverError;
          const detail = formatErrorDetail(err, "Update check failed");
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
          releaseNotes: null,
          releaseDate: null,
          source: null,
          unofficialServerOrigin,
          unofficialAutoDownloadTrusted,
          updateSourceOrigin: null,
          isUnofficialUpdate: false,
          ignored: false,
          dialogOpen: false,
          progressPercent: null,
          downloadedBytes: 0,
          totalBytes: null,
          bytesPerSecond: null,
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
    const targetVersion = this.activeCandidate?.version ?? this.state.latestVersion;
    if (!isVersionEligibleForChannel(targetVersion, this.state.allowPrerelease, this.appChannel)) {
      return Promise.resolve(this.getState());
    }

    const generation = this.generation;
    const controller = new AbortController();
    this.downloadAbort = controller;

    if (this.state.mode === "auto" && this.options.autoUpdater && this.canUseAutoUpdater()) {
      const task: ActiveDownloadTask = {
        id: ++this.downloadTaskSeq,
        generation,
        mode: "auto",
        expectedVersion: targetVersion,
        channel: candidateChannelOf(targetVersion),
        sourceOrigin: this.state.updateSourceOrigin ?? null,
        isUnofficial: Boolean(this.state.isUnofficialUpdate),
        failed: false,
        downloadedInfo: null,
      };
      this.activeDownloadTask = task;
      this.stagedAutoUpdate = null;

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

      const isTaskCurrent = (): boolean =>
        !this.disposed &&
        !task.failed &&
        this.activeDownloadTask?.id === task.id &&
        generation === this.generation &&
        !controller.signal.aborted;

      const promise = (async () => {
        try {
          while (this.pendingAutoDownloadSettlement || this.activeUnderlyingCheck) {
            const prior =
              this.pendingAutoDownloadSettlement ?? this.activeUnderlyingCheck?.settlement;
            if (!prior) break;
            await waitForSettlementOrAbort(prior, controller.signal);
            if (!isTaskCurrent()) {
              return this.getState();
            }
          }
          if (!isTaskCurrent()) {
            return this.getState();
          }
          if (
            !doesCompletedCheckMatchDownload(this.lastCompletedUnderlyingCheck, {
              expectedVersion: task.expectedVersion,
              feedUrl: this.activeCandidate?.feedUrl ?? null,
              sourceOrigin: task.sourceOrigin,
              isUnofficial: task.isUnofficial,
            })
          ) {
            return await this.handleAutoUpdaterFailure(
              new Error(
                "Update feed state changed before download could start; please check for updates again.",
              ),
              { downloadTaskId: task.id, fromDownloadCatch: true },
            );
          }

          this.activeAutoDownloadOwnerTaskId = task.id;
          const rawDownload = this.options.autoUpdater!.downloadUpdate(controller.signal);
          let settlement: Promise<void> | null = null;
          const clearSettlement = () => {
            if (settlement && this.pendingAutoDownloadSettlement === settlement) {
              this.pendingAutoDownloadSettlement = null;
            }
          };
          settlement = rawDownload.then(clearSettlement, clearSettlement);
          this.pendingAutoDownloadSettlement = settlement;

          try {
            await rawDownload;
          } finally {
            clearSettlement();
          }
          if (!isTaskCurrent()) {
            return this.getState();
          }
          const downloadedInfo = task.downloadedInfo;
          const reportedVersion = downloadedInfo?.version?.trim() || null;
          const effectiveVersion =
            reportedVersion && compareUpdateVersions(reportedVersion, task.expectedVersion) === 0
              ? reportedVersion
              : task.expectedVersion;
          if (!isVersionEligibleForChannel(effectiveVersion, this.state.allowPrerelease, this.appChannel)) {
            return this.getState();
          }
          this.stagedAutoUpdate = {
            taskId: task.id,
            version: effectiveVersion,
            channel: candidateChannelOf(effectiveVersion),
            sourceOrigin: task.sourceOrigin,
            isUnofficial: task.isUnofficial,
          };
          this.publish({
            status: "ready",
            latestVersion: effectiveVersion,
            releaseNotes: formatReleaseNotes(downloadedInfo?.releaseNotes) ?? this.state.releaseNotes,
            releaseDate: downloadedInfo?.releaseDate ?? this.state.releaseDate,
            progressPercent: 100,
            downloadedBytes: this.state.totalBytes ?? this.state.downloadedBytes,
            bytesPerSecond: null,
            error: null,
            errorDetail: null,
          });
          return this.getState();
        } catch (err) {
          if (
            this.disposed ||
            task.failed ||
            generation !== this.generation ||
            controller.signal.aborted
          ) {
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
            if (this.activeAutoDownloadOwnerTaskId === task.id) {
              this.activeAutoDownloadOwnerTaskId = null;
            }
            if (this.activeDownloadTask?.id === task.id) {
              this.activeDownloadTask = null;
            }
            if (this.activeCandidate) {
              this.activeCandidate = {
                ...this.activeCandidate,
                mode: "installer",
                installerUrl: officialReadOnlyFallbackUrl,
              };
            }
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
          return await this.handleAutoUpdaterFailure(err, {
            downloadTaskId: task.id,
            fromDownloadCatch: true,
          });
        } finally {
          if (this.activeAutoDownloadOwnerTaskId === task.id) {
            this.activeAutoDownloadOwnerTaskId = null;
          }
          if (this.activeDownloadTask?.id === task.id) {
            this.activeDownloadTask = null;
          }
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
      this.downloadAbort = null;
      this.publish({
        status: "error",
        dialogOpen: true,
        error: "downloadNotConfigured",
        errorDetail: "No valid HTTPS installer URL configured for this platform.",
      });
      return Promise.resolve(this.getState());
    }

    const attemptId = ++this.downloadTaskSeq;
    const task: ActiveDownloadTask = {
      id: attemptId,
      generation,
      mode: "installer",
      expectedVersion: targetVersion,
      channel: candidateChannelOf(targetVersion),
      sourceOrigin: this.state.updateSourceOrigin ?? null,
      isUnofficial: Boolean(this.state.isUnofficialUpdate),
      failed: false,
      downloadedInfo: null,
    };
    this.activeDownloadTask = task;

    const timeoutMs = this.options.config.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timeout.unref();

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

    const isAttemptCurrent = (): boolean =>
      !this.disposed &&
      this.activeDownloadTask?.id === attemptId &&
      generation === this.generation &&
      !controller.signal.aborted;

    const promise = (async () => {
      try {
        const canReuseExisting =
          Boolean(this.installerPath) &&
          this.installerVersion === targetVersion &&
          this.installerCandidateUrl === downloadUrl &&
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
            this.installerCandidateUrl = null;
          }
          const downloadedPath = await downloadDesktopInstaller({
            url: downloadUrl,
            directory: path.join(this.options.directory, "downloads"),
            platform: this.options.platform,
            fetcher: this.options.fetcher,
            signal: controller.signal,
            allowInsecureLocalhost: this.options.allowInsecureLocalhost,
            onProgress: (progress) => {
              if (!isAttemptCurrent()) {
                return;
              }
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
          if (
            !isAttemptCurrent() ||
            !isVersionEligibleForChannel(targetVersion, this.state.allowPrerelease, this.appChannel)
          ) {
            fs.rmSync(downloadedPath, { force: true });
            if (timedOut && this.activeDownloadTask?.id === attemptId && generation === this.generation) {
              throw new Error(`Update download timed out after ${Math.round(timeoutMs / 1000)}s`);
            }
            return this.getState();
          }
          this.installerPath = downloadedPath;
          this.installerVersion = targetVersion;
          this.installerCandidateUrl = downloadUrl;
          this.cleanupDownloadsDir(downloadedPath);
        }
        if (timedOut) {
          throw new Error(`Update download timed out after ${Math.round(timeoutMs / 1000)}s`);
        }
        controller.signal.throwIfAborted();
        if (
          !isAttemptCurrent() ||
          !isVersionEligibleForChannel(targetVersion, this.state.allowPrerelease, this.appChannel)
        ) {
          return this.getState();
        }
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
        if (
          !this.disposed &&
          this.activeDownloadTask?.id === attemptId &&
          generation === this.generation &&
          (!controller.signal.aborted || timedOut)
        ) {
          const code: DesktopUpdateErrorCode =
            this.state.status === "installing" ? "openFailed" : "downloadFailed";
          this.publish({
            status: "error",
            error: code,
            errorDetail: timedOut
              ? `Update download timed out after ${Math.round(timeoutMs / 1000)}s`
              : formatErrorDetail(err),
          });
        }
        return this.getState();
      } finally {
        clearTimeout(timeout);
        if (this.activeDownloadTask?.id === attemptId) {
          this.activeDownloadTask = null;
        }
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
    this.activeDownloadTask = null;
    this.activeAutoDownloadOwnerTaskId = null;
    this.stagedAutoUpdate = null;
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
      const attemptId = ++this.installAttemptSeq;
      this.activeInstallAttempt = { id: attemptId, rollbackPromise: null };
      this.publish({ status: "installing", error: null, errorDetail: null });
      try {
        await this.options.beforeQuitAndInstall?.();
        if (this.disposed) return this.getState();
        if (this.activeInstallAttempt?.id === attemptId && this.activeInstallAttempt.rollbackPromise) {
          return await this.activeInstallAttempt.rollbackPromise;
        }
        if (this.lastFailedInstallAttempt?.id === attemptId) {
          return await this.lastFailedInstallAttempt.promise;
        }
        if (this.activeInstallAttempt?.id !== attemptId) {
          return this.getState();
        }
        const effectiveSilent = this.options.platform === "win32" ? true : silent;
        this.options.autoUpdater.quitAndInstall({ silent: effectiveSilent });
        if (this.activeInstallAttempt?.id === attemptId && this.activeInstallAttempt.rollbackPromise) {
          return await this.activeInstallAttempt.rollbackPromise;
        }
        if (this.lastFailedInstallAttempt?.id === attemptId) {
          return await this.lastFailedInstallAttempt.promise;
        }
        return this.getState();
      } catch (err) {
        return await this.handleAutoUpdaterFailure(err, { installAttemptId: attemptId });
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
        errorDetail: formatErrorDetail(err),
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
        errorDetail: formatErrorDetail(err),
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
    // Alpha channel is permanently locked to the alpha feed: toggling `allowPrerelease` must
    // never switch Alpha onto Stable or Beta feeds.
    const nextAllowPrerelease =
      this.appChannel === "alpha"
        ? true
        : typeof patch.allowPrerelease === "boolean"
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

    if (channelChanged) {
      this.invalidateInFlightCheck();

      const activeVersion =
        this.stagedAutoUpdate?.version ??
        this.activeDownloadTask?.expectedVersion ??
        this.activeCandidate?.version ??
        this.state.latestVersion;
      const activeVersionIneligible =
        Boolean(activeVersion) &&
        !isVersionEligibleForChannel(activeVersion!, nextAllowPrerelease, this.appChannel);

      if (
        activeVersionIneligible &&
        this.state.status !== "installing" &&
        (this.state.status === "ready" ||
          this.state.status === "downloading" ||
          this.state.status === "available" ||
          this.downloadPromise !== null)
      ) {
        ++this.generation;
        this.downloadAbort?.abort();
        this.downloadAbort = null;
        this.downloadPromise = null;
        this.activeDownloadTask = null;
        this.activeAutoDownloadOwnerTaskId = null;
        this.stagedAutoUpdate = null;
        this.activeCandidate = null;
        this.lastCompletedUnderlyingCheck = null;
        this.cleanupDownloadsDir(null);
        this.installerPath = null;
        this.installerVersion = null;
        this.installerCandidateUrl = null;
        this.publish({
          status: "idle",
          latestVersion: null,
          releaseNotes: null,
          releaseDate: null,
          source: null,
          autoDownload: nextAutoDownload,
          allowPrerelease: nextAllowPrerelease,
          unofficialServerOrigin,
          unofficialAutoDownloadTrusted,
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
        return this.check({ manual: false });
      }

      this.publish({
        autoDownload: nextAutoDownload,
        allowPrerelease: nextAllowPrerelease,
        unofficialServerOrigin,
        unofficialAutoDownloadTrusted,
      });

      if (
        this.state.status === "installing" ||
        this.state.status === "downloading" ||
        (this.state.status === "ready" && !nextAllowPrerelease)
      ) {
        return Promise.resolve(this.getState());
      }
      return this.check({ manual: false });
    }

    this.publish({
      autoDownload: nextAutoDownload,
      allowPrerelease: nextAllowPrerelease,
      unofficialServerOrigin,
      unofficialAutoDownloadTrusted,
    });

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
    ++this.sessionGeneration;
    ++this.checkGeneration;
    this.checkAbort?.abort();
    this.downloadAbort?.abort();
    this.activeDownloadTask = null;
    this.activeAutoDownloadOwnerTaskId = null;
    this.stagedAutoUpdate = null;
    this.activeInstallAttempt = null;
    this.activeCandidate = null;
    this.lastCompletedUnderlyingCheck = null;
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

  private canUseAutoUpdater(
    allowPrerelease = this.state.allowPrerelease,
    serverFeedOverride: string | null = this.committedServerFeedUrl,
    serverUrl = this.serverUrl,
  ): boolean {
    if (this.autoInstallDisabled) return false;
    if (!this.options.autoUpdater || !this.options.isPackaged) return false;
    return Boolean(
      this.effectiveFeedUrl(allowPrerelease, serverFeedOverride, serverUrl) ||
        this.effectiveGithubConfig(),
    );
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
    if (this.appChannel === "alpha") return "alpha";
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

  private isCurrentUnofficialServerTrusted(serverUrl = this.serverUrl): boolean {
    const origin = this.currentUnofficialServerOrigin(serverUrl);
    return origin !== null && this.trustedUpdateOrigins.has(origin);
  }

  private isUntrustedUnofficialUpdate(): boolean {
    if (!this.state.isUnofficialUpdate) return false;
    const currentOrigin = this.currentUnofficialServerOrigin();
    if (!currentOrigin) return true;
    if (this.activeCandidate?.serverOrigin && this.activeCandidate.serverOrigin !== currentOrigin) {
      return true;
    }
    return !this.trustedUpdateOrigins.has(currentOrigin);
  }

  private effectiveFeedUrl(
    allowPrerelease = this.state.allowPrerelease,
    serverFeedOverride: string | null = this.committedServerFeedUrl,
    serverUrl = this.serverUrl,
  ): string | null {
    const serverFeed =
      serverFeedOverride &&
      (!this.isConnectedToOfficialServer(serverUrl) || this.isOfficialUpdateOrigin(serverFeedOverride))
        ? serverFeedOverride
        : null;
    const effectivePrerelease = this.appChannel === "alpha" ? true : allowPrerelease;
    const candidate = effectivePrerelease
      ? this.options.config.prereleaseFeedUrl || serverFeed || this.options.config.feedUrl
      : serverFeed || this.options.config.feedUrl;
    if (!candidate) return null;
    const cleaned = candidate.trim().replace(/\/+$/u, "");
    return isValidUpdateUrl(cleaned, this.options.allowInsecureLocalhost) ? cleaned : null;
  }

  private resolveOfficialConfigInstallerUrl(): string | null {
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

  private resolveOfficialBuiltInInstallerDownloadUrl(): string | null {
    const candidate = this.activeCandidate;
    if (
      candidate?.installerUrl &&
      isValidUpdateUrl(candidate.installerUrl, this.options.allowInsecureLocalhost) &&
      this.isOfficialUpdateOrigin(candidate.installerUrl)
    ) {
      return candidate.installerUrl;
    }
    return this.resolveOfficialConfigInstallerUrl();
  }

  private resolveInstallerDownloadUrl(): string | null {
    const candidate = this.activeCandidate;
    if (candidate) {
      const matchedUrl = candidate.installerUrl;
      if (matchedUrl && isValidUpdateUrl(matchedUrl, this.options.allowInsecureLocalhost)) {
        if (candidate.trustedSource && !this.isOfficialUpdateOrigin(matchedUrl)) {
          return null;
        }
        return matchedUrl;
      }
      if (candidate.trustedSource) {
        return this.resolveOfficialConfigInstallerUrl();
      }
      const fromConfig = this.options.config.downloadUrls?.[this.options.platform];
      if (fromConfig && isValidUpdateUrl(fromConfig, this.options.allowInsecureLocalhost)) {
        return fromConfig;
      }
      return null;
    }
    if (!this.state.isUnofficialUpdate) {
      return this.resolveOfficialBuiltInInstallerDownloadUrl();
    }
    const fromConfig = this.options.config.downloadUrls?.[this.options.platform];
    if (fromConfig && isValidUpdateUrl(fromConfig, this.options.allowInsecureLocalhost)) {
      return fromConfig;
    }
    return null;
  }

  /**
   * Serializes underlying `autoUpdater.configure()` + `autoUpdater.checkForUpdates()` calls so
   * a new check for a different server/feed/channel NEVER mutates `setFeedURL` or reuses
   * `electron-updater`'s internal in-flight `checkForUpdatesPromise` from an earlier feed.
   */
  private async runAutoUpdaterCheck(
    buildRequest: () => {
      config: AutoUpdaterFeedConfig;
      identity: Omit<AutoUpdaterCheckIdentity, "id" | "resolvedVersion">;
    },
    ctx: CheckContext,
    canStillUseAutoUpdater: () => boolean,
  ): Promise<
    | { kind: "ok"; info: AutoUpdaterUpdateInfo | null; identity: AutoUpdaterCheckIdentity }
    | { kind: "stale" }
    | { kind: "unavailable" }
  > {
    while (this.activeUnderlyingCheck) {
      await waitForSettlementOrAbort(this.activeUnderlyingCheck.settlement, ctx.signal);
      if (!this.isCheckContextCurrent(ctx)) {
        return { kind: "stale" };
      }
    }
    if (!this.isCheckContextCurrent(ctx)) {
      return { kind: "stale" };
    }
    if (!this.options.autoUpdater || !canStillUseAutoUpdater()) {
      return { kind: "unavailable" };
    }

    const { config, identity: identityInput } = buildRequest();
    const underlyingCheckId = ++this.underlyingCheckSeq;
    const identity: AutoUpdaterCheckIdentity = {
      id: underlyingCheckId,
      ...identityInput,
      resolvedVersion: null,
    };

    this.options.autoUpdater.configure(config);
    const rawCheck = this.options.autoUpdater.checkForUpdates();

    const clearActive = () => {
      if (this.activeUnderlyingCheck?.identity.id === underlyingCheckId) {
        this.activeUnderlyingCheck = null;
      }
    };
    const settlement = rawCheck.then(clearActive, clearActive);
    this.activeUnderlyingCheck = { identity, settlement };

    try {
      const info = await rawCheck;
      const resolvedVersion = info?.version?.trim() || null;
      const completed: AutoUpdaterCheckIdentity = {
        ...identity,
        resolvedVersion,
      };
      if (resolvedVersion) {
        this.lastCompletedUnderlyingCheck = completed;
      }
      if (!this.isCheckContextCurrent(ctx)) {
        return { kind: "stale" };
      }
      return { kind: "ok", info: resolvedVersion ? info : null, identity: completed };
    } finally {
      clearActive();
    }
  }

  private async checkFeed(
    feedUrl: string,
    ctx: CheckContext,
  ): Promise<UpdateCandidate | null> {
    const arch = this.effectiveArch();
    const feedOrigin = extractHttpOrigin(feedUrl);
    const feedIsOfficial = this.isOfficialUpdateOrigin(feedUrl);
    const connectedOfficial = this.isConnectedToOfficialServer(ctx.serverUrl);
    const usingDedicatedPrereleaseUrl =
      ctx.allowPrerelease &&
      Boolean(this.options.config.prereleaseFeedUrl) &&
      this.options.config.prereleaseFeedUrl !== this.options.config.feedUrl &&
      feedUrl === this.options.config.prereleaseFeedUrl!.trim().replace(/\/+$/u, "");
    const channel = usingDedicatedPrereleaseUrl
      ? "latest"
      : ctx.allowPrerelease
        ? this.preferredPrereleaseChannel()
        : "latest";

    if (this.options.autoUpdater && this.canUseAutoUpdater(ctx.allowPrerelease, feedUrl, ctx.serverUrl)) {
      const autoResult = await this.runAutoUpdaterCheck(
        () => {
          const autoInstallOnAppQuit =
            feedIsOfficial || this.isCurrentUnofficialServerTrusted(ctx.serverUrl);
          return {
            config: {
              provider: "generic",
              feedUrl,
              allowPrerelease: ctx.allowPrerelease,
              channel,
              autoInstallOnAppQuit,
            },
            identity: {
              checkGeneration: ctx.checkGeneration,
              sessionGeneration: ctx.sessionGeneration,
              provider: "generic",
              feedUrl,
              feedOrigin,
              channel,
              allowPrerelease: ctx.allowPrerelease,
              isUnofficial: !feedIsOfficial,
              serverUrl: ctx.serverUrl,
              serverOrigin: ctx.serverOrigin,
              autoInstallOnAppQuit,
            },
          };
        },
        ctx,
        () => this.canUseAutoUpdater(ctx.allowPrerelease, feedUrl, ctx.serverUrl),
      );
      if (autoResult.kind === "stale") {
        return null;
      }
      if (autoResult.kind === "ok") {
        const { info, identity } = autoResult;
        if (!info?.version) return null;
        const version = info.version.trim();
        const identityIsOfficial = !identity.isUnofficial;
        let installerUrl: string | null = null;
        if (Array.isArray(info.files) && info.files.length > 0) {
          const assetPath = pickInstallerAssetFromUrls(
            info.files.map((f) => f?.url ?? "").filter(Boolean),
            this.options.platform,
            arch,
          );
          if (assetPath) {
            try {
              const resolved = new URL(assetPath, `${identity.feedUrl}/`).href;
              if (
                isValidUpdateUrl(resolved, this.options.allowInsecureLocalhost) &&
                (!identityIsOfficial || this.isOfficialUpdateOrigin(resolved))
              ) {
                installerUrl = resolved;
              }
            } catch {
              installerUrl = null;
            }
          }
        }
        return {
          version,
          channel: candidateChannelOf(version),
          source: "feed",
          provider: "generic-feed",
          mode: "auto",
          platform: this.options.platform,
          arch,
          installerUrl,
          feedUrl: identity.feedUrl,
          releaseNotes: formatReleaseNotes(info.releaseNotes),
          releaseDate: info.releaseDate ?? null,
          sourceOrigin: identity.feedOrigin,
          trustedSource: identityIsOfficial,
          serverOrigin: identityIsOfficial ? null : identity.serverOrigin,
        };
      }
    }

    // Unpackaged / unsigned fallback: fetch the Generic Feed YAML directly.
    const candidates = feedYamlCandidates(this.options.platform, arch, channel);
    let lastError: Error | null = null;
    for (const yamlName of candidates) {
      const result = await this.fetchFeedYaml(`${feedUrl}/${yamlName}`, `${feedUrl}/`, arch, ctx.signal);
      if (result.kind === "no-release") return null;
      if (result.kind === "ok") {
        let installerUrl = result.installerUrl;
        if (connectedOfficial && installerUrl && !this.isOfficialUpdateOrigin(installerUrl)) {
          installerUrl = null;
        }
        const installerOrigin = extractHttpOrigin(installerUrl);
        const installerIsOfficial = !installerUrl || this.isOfficialUpdateOrigin(installerUrl);
        const trustedSource = feedIsOfficial && installerIsOfficial;
        return {
          version: result.parsed.version,
          channel: candidateChannelOf(result.parsed.version),
          source: "feed",
          provider: "generic-feed",
          mode: "installer",
          platform: this.options.platform,
          arch,
          installerUrl,
          feedUrl,
          releaseNotes: null,
          releaseDate: result.parsed.releaseDate ?? null,
          sourceOrigin: trustedSource ? feedOrigin : (installerOrigin ?? feedOrigin),
          trustedSource,
          serverOrigin: trustedSource ? null : ctx.serverOrigin,
        };
      }
      lastError = result.error;
    }
    throw lastError ?? new Error("Update feed returned no valid metadata");
  }

  private async checkGitHubReleases(
    github: DesktopUpdateGitHubConfig,
    ctx: CheckContext,
  ): Promise<UpdateCandidate | null> {
    const arch = this.effectiveArch();
    const githubFeedUrl = `https://github.com/${github.owner}/${github.repo}/releases`;

    // In alpha channel, skip electron-updater's generic GitHub provider because it only inspects
    // the single newest overall release tag (which may be Stable/Beta); fall straight through to
    // the Atom feed filtered strictly to `-alpha.` tags and `alpha-*.yml` assets.
    if (
      this.appChannel !== "alpha" &&
      this.options.autoUpdater &&
      this.canUseAutoUpdater(ctx.allowPrerelease, null, ctx.serverUrl)
    ) {
      try {
        const autoResult = await this.runAutoUpdaterCheck(
          () => ({
            config: {
              provider: "github",
              owner: github.owner,
              repo: github.repo,
              allowPrerelease: ctx.allowPrerelease,
            },
            identity: {
              checkGeneration: ctx.checkGeneration,
              sessionGeneration: ctx.sessionGeneration,
              provider: "github",
              feedUrl: githubFeedUrl,
              feedOrigin: "https://github.com",
              channel: ctx.allowPrerelease ? this.preferredPrereleaseChannel() : "latest",
              allowPrerelease: ctx.allowPrerelease,
              isUnofficial: false,
              serverUrl: ctx.serverUrl,
              serverOrigin: null,
              autoInstallOnAppQuit: true,
            },
          }),
          ctx,
          () => this.canUseAutoUpdater(ctx.allowPrerelease, null, ctx.serverUrl),
        );
        if (autoResult.kind === "stale") {
          return null;
        }
        if (autoResult.kind === "ok") {
          const { info, identity } = autoResult;
          if (!info?.version) return null;
          const version = info.version.trim();
          let installerUrl: string | null = null;
          if (info.tag && Array.isArray(info.files) && info.files.length > 0) {
            const assetName = pickInstallerAssetFromUrls(
              info.files.map((f) => f?.url ?? "").filter(Boolean),
              this.options.platform,
              arch,
            );
            if (assetName) {
              const candidate = `https://github.com/${github.owner}/${github.repo}/releases/download/${encodeURIComponent(info.tag)}/${encodeURIComponent(assetName)}`;
              if (isValidUpdateUrl(candidate, this.options.allowInsecureLocalhost)) {
                installerUrl = candidate;
              }
            }
          }
          return {
            version,
            channel: candidateChannelOf(version),
            source: "feed",
            provider: "github",
            mode: "auto",
            platform: this.options.platform,
            arch,
            installerUrl,
            feedUrl: identity.feedUrl,
            releaseNotes: formatReleaseNotes(info.releaseNotes),
            releaseDate: info.releaseDate ?? null,
            sourceOrigin: identity.feedOrigin,
            trustedSource: !identity.isUnofficial,
            serverOrigin: null,
          };
        }
      } catch (err) {
        // Legacy stable releases (e.g. v2.x) lack v3 `latest-*.yml` assets; if GitHub's latest
        // stable tag is older than or equal to the installed version, treat as up-to-date.
        const missingTag = extractTagFromChannelNotFoundError(err);
        if (missingTag && !ctx.allowPrerelease) {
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
      ctx.signal,
      524_288,
    );
    const entries = parseGitHubReleasesAtom(xml).filter((entry) =>
      isVersionEligibleForChannel(entry.version, ctx.allowPrerelease, this.appChannel),
    );
    entries.sort((a, b) => compareUpdateVersions(b.version, a.version) ?? 0);
    const newest = entries[0];
    if (!newest || compareUpdateVersions(newest.version, this.options.currentVersion) !== 1) {
      return null;
    }

    const baseDownload = `https://github.com/${github.owner}/${github.repo}/releases/download/${encodeURIComponent(newest.tag)}/`;
    const tagChannel = prereleaseChannelOf(newest.version);
    const channels =
      this.appChannel === "alpha"
        ? ["alpha"]
        : tagChannel
          ? [tagChannel, "latest"]
          : ["latest"];
    const tried = new Set<string>();
    let lastError: Error | null = null;
    for (const ch of channels) {
      for (const yamlName of feedYamlCandidates(this.options.platform, arch, ch)) {
        if (tried.has(yamlName)) continue;
        tried.add(yamlName);
        const result = await this.fetchFeedYaml(`${baseDownload}${yamlName}`, baseDownload, arch, ctx.signal);
        if (result.kind === "ok") {
          const installerUrl =
            result.installerUrl && this.isOfficialUpdateOrigin(result.installerUrl)
              ? result.installerUrl
              : null;
          return {
            version: result.parsed.version,
            channel: candidateChannelOf(result.parsed.version),
            source: "feed",
            provider: "github",
            mode: "installer",
            platform: this.options.platform,
            arch,
            installerUrl,
            feedUrl: atomUrl,
            releaseNotes: newest.releaseNotes,
            releaseDate: result.parsed.releaseDate ?? newest.releaseDate,
            sourceOrigin: "https://github.com",
            trustedSource: true,
            serverOrigin: null,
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
    arch: string,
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
      const assetPath = pickInstallerAssetFromYaml(text, this.options.platform, arch, parsed.path);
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
    serverFeedUrl: string | null;
    candidate: UpdateCandidate | null;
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

      const arch = this.effectiveArch();
      const connectedOfficial = this.isConnectedToOfficialServer(serverUrl);
      const serverOrigin = extractHttpOrigin(serverUrl);
      let serverFeedUrl: string | null = null;
      let serverDownloadUrls: Partial<Record<string, string>> | null = null;

      if (typeof payload.desktop_update_feed_url === "string" && payload.desktop_update_feed_url.trim()) {
        const candidateFeed = payload.desktop_update_feed_url.trim();
        if (
          isValidUpdateUrl(candidateFeed, this.options.allowInsecureLocalhost) &&
          (!connectedOfficial || this.isOfficialUpdateOrigin(candidateFeed))
        ) {
          serverFeedUrl = candidateFeed;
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
          serverDownloadUrls = filtered;
        }
      }

      const platformServerDownloadUrl =
        serverDownloadUrls?.[`${this.options.platform}-${arch}`] ??
        serverDownloadUrls?.[this.options.platform] ??
        null;
      const officialConfigDownloadUrl = this.resolveOfficialConfigInstallerUrl();
      const fallbackConfigDownloadUrl = connectedOfficial
        ? officialConfigDownloadUrl
        : (() => {
            const rawCfg = this.options.config.downloadUrls?.[this.options.platform];
            return rawCfg && isValidUpdateUrl(rawCfg, this.options.allowInsecureLocalhost) ? rawCfg : null;
          })();
      const matchedInstallerUrl = platformServerDownloadUrl ?? fallbackConfigDownloadUrl;
      const resolvedServerUpdateOrigin = connectedOfficial
        ? (extractHttpOrigin(platformServerDownloadUrl) ?? extractHttpOrigin(officialConfigDownloadUrl) ?? serverOrigin)
        : (extractHttpOrigin(platformServerDownloadUrl) ?? serverOrigin);

      const explicitDesktopVersion =
        typeof payload.desktop_latest_version === "string" ? payload.desktop_latest_version.trim() : "";
      if (explicitDesktopVersion) {
        if (compareUpdateVersions(explicitDesktopVersion, "0.0.0") === null) {
          return { announcedDesktop: true, serverFeedUrl, candidate: null };
        }
        return {
          announcedDesktop: true,
          serverFeedUrl,
          candidate: {
            version: explicitDesktopVersion,
            channel: candidateChannelOf(explicitDesktopVersion),
            source: "server",
            provider: "server-desktop",
            mode: "installer",
            platform: this.options.platform,
            arch,
            installerUrl: matchedInstallerUrl,
            feedUrl: null,
            releaseNotes:
              typeof payload.desktop_release_notes === "string" ? payload.desktop_release_notes : null,
            releaseDate: null,
            sourceOrigin: resolvedServerUpdateOrigin,
            trustedSource: connectedOfficial,
            serverOrigin,
          },
        };
      }

      const serverVersion = typeof payload.version === "string" ? payload.version.trim() : "";
      if (!serverVersion) {
        return { announcedDesktop: false, serverFeedUrl, candidate: null };
      }
      if (compareUpdateVersions(serverVersion, this.options.serverVersion) === null) {
        throw new Error("Unsupported server version format.");
      }
      return {
        announcedDesktop: false,
        serverFeedUrl,
        candidate: {
          version: serverVersion,
          channel: candidateChannelOf(serverVersion),
          source: "server",
          provider: "server-version",
          mode: "installer",
          platform: this.options.platform,
          arch,
          installerUrl: matchedInstallerUrl,
          feedUrl: null,
          releaseNotes: null,
          releaseDate: null,
          sourceOrigin: resolvedServerUpdateOrigin,
          trustedSource: connectedOfficial,
          serverOrigin,
        },
      };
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
    ++this.sessionGeneration;
    this.committedServerFeedUrl = null;
    this.resetToIdle();
  }

  private resetToIdle(): void {
    ++this.generation;
    this.invalidateInFlightCheck();
    this.downloadAbort?.abort();
    this.downloadAbort = null;
    this.downloadPromise = null;
    this.activeDownloadTask = null;
    this.activeAutoDownloadOwnerTaskId = null;
    this.stagedAutoUpdate = null;
    this.activeCandidate = null;
    this.lastCompletedUnderlyingCheck = null;
    this.activeInstallAttempt = null;
    this.cleanupDownloadsDir(null);
    this.installerPath = null;
    this.installerVersion = null;
    this.installerCandidateUrl = null;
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
