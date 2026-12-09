import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withMachineStateLock } from "./machine-state-lock.js";

export type DesktopInstallation = {
  platform: NodeJS.Platform;
  appPath: string;
  executablePath: string;
  launchArgs: string[];
  packaged: boolean;
};

/** Canonical shared local machine record path (`contracts/local-machine/2.0`). */
export const machineStatePath = (home = os.userInfo().homedir): string =>
  path.join(home, ".agents-anywhere", "connector-runtime.json");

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
  return { ...input, appPath, launchArgs: input.packaged ? [] : [appPath] };
}

/**
 * Publishes Desktop installation metadata in `~/.agents-anywhere/connector-runtime.json`
 * (`contracts/local-machine/2.0`) while preserving Connector IDs, runtime ownership,
 * onboarding state, and unknown fields.
 */
export class MachineStateStore {
  constructor(
    readonly filePath = machineStatePath(),
    private readonly warn?: (message: string) => void,
  ) {}

  async recordInstallation(input: DesktopInstallation): Promise<void> {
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
    const desktop: DesktopInstallation = {
      ...input,
      appPath,
      executablePath,
      launchArgs,
    };
    await this.transact((state) => {
      const existing =
        state.desktop && typeof state.desktop === "object" && !Array.isArray(state.desktop)
          ? (state.desktop as Record<string, unknown>)
          : {};
      const next = { ...existing, ...desktop };
      if (JSON.stringify(state.desktop) === JSON.stringify(next)) {
        return { value: null, changed: false };
      }
      state.desktop = next;
      return { value: null, changed: true };
    });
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
        const temporary = `${this.filePath}.${randomUUID()}.tmp`;
        try {
          const fd = fs.openSync(temporary, "wx", 0o600);
          try {
            fs.writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          fs.renameSync(temporary, this.filePath);
        } finally {
          fs.rmSync(temporary, { force: true });
        }
        return value;
      },
      { warn: this.warn },
    );
  }
}
