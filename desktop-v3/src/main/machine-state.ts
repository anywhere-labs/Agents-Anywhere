/**
 * Atomically publishes Desktop installation discovery metadata to both v2/v3 shared
 * `~/.agents-anywhere/connector-runtime.json` (`contracts/local-machine/2.0`) and v3-exclusive
 * `~/.agents-anywhere/desktop-v3.json` under `withMachineStateLock`.
 *
 * Invariants:
 * - Unpackaged dev launches (`packaged: false`) never overwrite a live packaged installation
 *   (`hasLivePackagedInstallation`).
 * - Updates preserve unknown fields and existing Connector state in `connector-runtime.json`,
 *   rejecting unsupported schema versions (`version !== 2`); writes use `open("wx", 0o600)` +
 *   `fsyncSync` + `renameSync`. Linux AppImage records `env.APPIMAGE` instead of temporary mount paths.
 *
 * Gotchas:
 * - Strips UTF-8 BOM on read for Windows interop; `desktop-v3.json` tolerates corrupt JSON while
 *   `connector-runtime.json` throws on invalid version to avoid clobbering shared state.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDesktopChannelProfile } from "./channel.js";
import { withMachineStateLock } from "./machine-state-lock.js";

export type DesktopInstallation = {
  platform: NodeJS.Platform;
  appPath: string;
  executablePath: string;
  launchArgs: string[];
  packaged: boolean;
  appId?: string;
  scheme?: string;
  version?: string;
  silentLaunchArgs?: string[];
  dataDir?: string;
};

/** Standalone v3 desktop install discovery record (`docs/v3/desktop-install.md`). */
export type DesktopV3InstallRecord = {
  v: 1;
  appId: string;
  scheme: string;
  version: string;
  platform: NodeJS.Platform;
  packaged: boolean;
  appPath: string;
  executablePath: string;
  launchArgs: string[];
  silentLaunchArgs: string[];
  dataDir: string;
  updatedAt: string;
};

/** Canonical shared local machine record path (`contracts/local-machine/2.0`). */
export const machineStatePath = (
  home = os.userInfo().homedir,
  dotDirName = getDesktopChannelProfile().dotDirName,
): string => path.join(home, dotDirName, "connector-runtime.json");

/** Canonical v3-exclusive Desktop installation discovery path (`docs/v3/desktop-install.md`). */
export const desktopV3InstallPath = (
  home = os.userInfo().homedir,
  dotDirName = getDesktopChannelProfile().dotDirName,
): string => path.join(home, dotDirName, "desktop-v3.json");

export function resolveDesktopExecutablePath(options: {
  platform: NodeJS.Platform;
  packaged: boolean;
  execPath: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options.env ?? process.env;
  const appImage = env.APPIMAGE?.trim();
  if (options.platform === "linux" && options.packaged && appImage) {
    return appImage;
  }
  return options.execPath;
}

/** Packaged macOS launches the `.app` executable; dev Electron needs the project argument. */
export function desktopInstallation(input: {
  executablePath: string;
  appPath: string;
  packaged: boolean;
  platform: NodeJS.Platform;
  appId?: string;
  scheme?: string;
  version?: string;
  silentLaunchArgs?: string[];
  dataDir?: string;
}): DesktopInstallation {
  let appPath = input.appPath;
  const paths = input.platform === "win32" ? path.win32 : path.posix;
  if (input.packaged) {
    appPath =
      input.platform === "darwin"
        ? paths.resolve(input.executablePath, "../../..")
        : paths.dirname(input.executablePath);
    if (input.platform === "darwin" && !appPath.endsWith(".app")) {
      throw new Error("Desktop app bundle path is invalid.");
    }
  }
  return {
    platform: input.platform,
    appPath,
    executablePath: input.executablePath,
    launchArgs: input.packaged ? [] : [appPath],
    packaged: input.packaged,
    ...(input.appId !== undefined ? { appId: input.appId } : {}),
    ...(input.scheme !== undefined ? { scheme: input.scheme } : {}),
    ...(input.version !== undefined ? { version: input.version } : {}),
    ...(input.silentLaunchArgs !== undefined ? { silentLaunchArgs: [...input.silentLaunchArgs] } : {}),
    ...(input.dataDir !== undefined ? { dataDir: input.dataDir } : {}),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isLiveExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  if (!path.isAbsolute(filePath)) return false;
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    fs.accessSync(filePath, platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true when an existing installation object describes a packaged Desktop build for the
 * current OS whose executable still exists on disk. Unpackaged dev runs must not clobber it.
 */
function hasLivePackagedInstallation(existing: unknown, platform: NodeJS.Platform): boolean {
  if (!isPlainObject(existing)) return false;
  if (existing.packaged !== true) return false;
  if (existing.platform !== platform) return false;
  if (typeof existing.executablePath !== "string") return false;
  if (!isLiveExecutableFile(existing.executablePath, platform)) return false;
  if (platform === "darwin" && typeof existing.appPath === "string" && path.isAbsolute(existing.appPath)) {
    try {
      if (!fs.statSync(existing.appPath).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function writeAtomicJsonFile(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, filePath);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function stripUpdatedAt(record: Record<string, unknown>): Record<string, unknown> {
  const { updatedAt: _ignored, ...rest } = record;
  return rest;
}

/**
 * Publishes Desktop installation metadata to:
 * 1. `~/.agents-anywhere/connector-runtime.json` (`contracts/local-machine/2.0`, preserving
 *    Connector IDs, runtime ownership, onboarding state, and unknown fields), and
 * 2. `~/.agents-anywhere/desktop-v3.json` (`docs/v3/desktop-install.md`, v3-exclusive
 *    install & silent-launch capability record immune to legacy v2 overwrites).
 *
 * Unpackaged development launches (`packaged: false`) never overwrite a live packaged installation.
 */
export class MachineStateStore {
  readonly desktopV3FilePath: string;

  constructor(
    readonly filePath = machineStatePath(),
    private readonly warn?: (message: string) => void,
    desktopV3FilePath?: string,
  ) {
    this.desktopV3FilePath =
      desktopV3FilePath ?? path.join(path.dirname(filePath), "desktop-v3.json");
  }

  private normalizeInstallation(input: DesktopInstallation): DesktopInstallation {
    if (!path.isAbsolute(input.appPath) || !path.isAbsolute(input.executablePath)) {
      throw new Error("Desktop installation paths must be absolute.");
    }
    const appPath = fs.realpathSync(input.appPath);
    const executablePath = fs.realpathSync(input.executablePath);
    const launchArgs = input.launchArgs.map((arg) => (arg === input.appPath ? appPath : arg));
    if (!fs.statSync(executablePath).isFile()) {
      throw new Error("Desktop executable is not a file.");
    }
    fs.accessSync(executablePath, input.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK);
    if (!input.packaged && !fs.statSync(appPath).isDirectory()) {
      throw new Error("Desktop app path is not a directory.");
    }
    if (input.silentLaunchArgs !== undefined) {
      if (
        !Array.isArray(input.silentLaunchArgs) ||
        input.silentLaunchArgs.some((arg) => typeof arg !== "string" || arg.trim() === "")
      ) {
        throw new Error("Desktop silentLaunchArgs must contain non-empty strings.");
      }
    }
    if (input.dataDir !== undefined && !path.isAbsolute(input.dataDir)) {
      throw new Error("Desktop dataDir must be absolute.");
    }
    return {
      platform: input.platform,
      appPath,
      executablePath,
      launchArgs,
      packaged: input.packaged,
      ...(input.appId !== undefined ? { appId: input.appId } : {}),
      ...(input.scheme !== undefined ? { scheme: input.scheme } : {}),
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.silentLaunchArgs !== undefined ? { silentLaunchArgs: [...input.silentLaunchArgs] } : {}),
      ...(input.dataDir !== undefined ? { dataDir: path.resolve(input.dataDir) } : {}),
    };
  }

  async recordInstallation(input: DesktopInstallation): Promise<void> {
    const desktop = this.normalizeInstallation(input);

    await this.transact((state) => {
      const existing = isPlainObject(state.desktop) ? state.desktop : {};
      if (!desktop.packaged && hasLivePackagedInstallation(existing, desktop.platform)) {
        return { value: null, changed: false };
      }
      const next = { ...existing, ...desktop };
      if (JSON.stringify(state.desktop) === JSON.stringify(next)) {
        return { value: null, changed: false };
      }
      state.desktop = next;
      return { value: null, changed: true };
    });

    await this.recordDesktopV3Install(desktop);
  }

  private async recordDesktopV3Install(desktop: DesktopInstallation): Promise<void> {
    const defaultProfile = getDesktopChannelProfile();
    const record: DesktopV3InstallRecord = {
      v: 1,
      appId: desktop.appId ?? defaultProfile.appId,
      scheme: desktop.scheme ?? desktop.appId ?? defaultProfile.deepLinkScheme,
      version: desktop.version ?? "",
      platform: desktop.platform,
      packaged: desktop.packaged,
      appPath: desktop.appPath,
      executablePath: desktop.executablePath,
      launchArgs: [...desktop.launchArgs],
      silentLaunchArgs: desktop.silentLaunchArgs ? [...desktop.silentLaunchArgs] : [],
      dataDir: desktop.dataDir ?? path.join(path.dirname(this.filePath), "connector-v3"),
      updatedAt: new Date().toISOString(),
    };

    await withMachineStateLock(
      this.desktopV3FilePath,
      () => {
        let existing: Record<string, unknown> | null = null;
        if (fs.existsSync(this.desktopV3FilePath)) {
          try {
            const parsed: unknown = JSON.parse(
              fs.readFileSync(this.desktopV3FilePath, "utf8").replace(/^\uFEFF/, ""),
            );
            if (isPlainObject(parsed)) {
              existing = parsed;
            }
          } catch {
            // A damaged v3 discovery file is replaced by a fresh valid record written by Desktop itself.
            existing = null;
          }
        }
        if (!desktop.packaged && hasLivePackagedInstallation(existing, desktop.platform)) {
          return;
        }
        if (
          existing &&
          JSON.stringify(stripUpdatedAt(existing)) === JSON.stringify(stripUpdatedAt(record))
        ) {
          return;
        }
        writeAtomicJsonFile(this.desktopV3FilePath, record);
      },
      { warn: this.warn },
    );
  }

  private transact<T>(
    update: (state: Record<string, unknown>) => { value: T; changed: boolean },
  ): Promise<T> {
    return withMachineStateLock(
      this.filePath,
      () => {
        const parsed: unknown = fs.existsSync(this.filePath)
          ? JSON.parse(fs.readFileSync(this.filePath, "utf8").replace(/^\uFEFF/, ""))
          : { version: 2, connectorIds: [] };
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          (parsed as Record<string, unknown>).version !== 2
        ) {
          throw new Error("Unsupported local Connector record version.");
        }
        const state = parsed as Record<string, unknown>;
        const { value, changed } = update(state);
        if (!changed) return value;
        writeAtomicJsonFile(this.filePath, state);
        return value;
      },
      { warn: this.warn },
    );
  }
}
