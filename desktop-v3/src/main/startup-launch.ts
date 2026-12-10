/**
 * Pure startup, silent-launch (`--hidden` / `--silent` / `--background`), and OS login-item helpers
 * for `desktop-v3`. Kept decoupled from Electron globals so every platform branch is unit-testable.
 */

export const HIDDEN_LAUNCH_ARG = "--hidden";
export const SILENT_LAUNCH_ARGS = ["--hidden", "--silent", "--background"] as const;

export interface LoginItemApi {
  getLoginItemSettings(options?: { path?: string; args?: string[] }): {
    openAtLogin?: boolean;
    wasOpenedAtLogin?: boolean;
    status?: "not-registered" | "enabled" | "requires-approval" | "not-found";
    executableWillLaunchAtLogin?: boolean;
  };
  setLoginItemSettings(settings: {
    openAtLogin?: boolean;
    path?: string;
    args?: string[];
  }): void;
}

export function hasSilentLaunchArg(argv: readonly string[]): boolean {
  return argv.some((arg) => (SILENT_LAUNCH_ARGS as readonly string[]).includes(arg));
}

export interface StartupSilentDecisionInput {
  argv: readonly string[];
  deepLink: string | null;
  wasOpenedAtLogin: boolean;
  silentLaunch: boolean;
}

/**
 * Decides whether the initial launch should stay hidden in the system tray (no BrowserWindow created yet,
 * macOS activation policy set to `accessory` until the user explicitly opens the app).
 */
export function shouldStartSilently(input: StartupSilentDecisionInput): boolean {
  if (input.deepLink !== null) return false;
  if (hasSilentLaunchArg(input.argv)) return true;
  if (input.wasOpenedAtLogin && input.silentLaunch) return true;
  return false;
}

/**
 * Decides whether a `second-instance` invocation should bring the window to the foreground.
 * External launchers (e.g. DSH plugin invoking `Agents Anywhere --hidden`) must not steal focus
 * or open a hidden tray instance unless a deep-link route was also supplied.
 */
export function shouldShowWindowOnSecondInstance(
  argv: readonly string[],
  deepLink: string | null,
): boolean {
  if (deepLink !== null) return true;
  if (hasSilentLaunchArg(argv)) return false;
  return true;
}

export function isLoginItemSupported(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32";
}

export interface OsLoginItemReadResult {
  supported: boolean;
  /** `null` when unsupported or unpackaged (dev Electron must not clobber persisted user preferences). */
  effectiveOpenAtLogin: boolean | null;
  wasOpenedAtLogin: boolean;
  requiresApproval: boolean;
}

export function readOsLoginItemState(
  api: Pick<LoginItemApi, "getLoginItemSettings">,
  options: {
    platform: NodeJS.Platform;
    isPackaged: boolean;
    execPath: string;
  },
): OsLoginItemReadResult {
  if (!isLoginItemSupported(options.platform)) {
    return {
      supported: false,
      effectiveOpenAtLogin: null,
      wasOpenedAtLogin: false,
      requiresApproval: false,
    };
  }
  if (!options.isPackaged) {
    return {
      supported: true,
      effectiveOpenAtLogin: null,
      wasOpenedAtLogin: false,
      requiresApproval: false,
    };
  }
  try {
    if (options.platform === "darwin") {
      const info = api.getLoginItemSettings();
      const requiresApproval = info.status === "requires-approval";
      return {
        supported: true,
        effectiveOpenAtLogin: Boolean(info.openAtLogin || requiresApproval),
        wasOpenedAtLogin: Boolean(info.wasOpenedAtLogin),
        requiresApproval,
      };
    }
    const info = api.getLoginItemSettings({ path: options.execPath });
    return {
      supported: true,
      effectiveOpenAtLogin: Boolean(info.executableWillLaunchAtLogin ?? info.openAtLogin),
      wasOpenedAtLogin: false,
      requiresApproval: false,
    };
  } catch {
    return {
      supported: true,
      effectiveOpenAtLogin: null,
      wasOpenedAtLogin: false,
      requiresApproval: false,
    };
  }
}

export function applyOsLoginItem(
  api: Pick<LoginItemApi, "setLoginItemSettings">,
  options: {
    platform: NodeJS.Platform;
    isPackaged: boolean;
    execPath: string;
    openAtLogin: boolean;
    silentLaunch: boolean;
  },
): boolean {
  if (!isLoginItemSupported(options.platform) || !options.isPackaged) {
    return false;
  }
  if (options.platform === "darwin") {
    api.setLoginItemSettings({ openAtLogin: options.openAtLogin });
    return true;
  }
  if (options.openAtLogin) {
    api.setLoginItemSettings({
      openAtLogin: true,
      path: options.execPath,
      args: options.silentLaunch ? [HIDDEN_LAUNCH_ARG] : [],
    });
  } else {
    // Clear both hidden and non-hidden run-key variants so toggling silentLaunch never leaves a stale entry.
    api.setLoginItemSettings({
      openAtLogin: false,
      path: options.execPath,
      args: [HIDDEN_LAUNCH_ARG],
    });
    api.setLoginItemSettings({
      openAtLogin: false,
      path: options.execPath,
      args: [],
    });
  }
  return true;
}
