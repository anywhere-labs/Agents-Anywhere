/**
 * Auto-launch helper for WorkBuddy Desktop when installed on this machine but not yet running.
 *
 * Used strictly on active adapter connection (`WorkBuddyChannel`), never during passive
 * agent scans (`probeWorkBuddyInstallation`) or read-only auth checks (`readWorkBuddyAccountViaWbipc`).
 * Safe in headless environments: refuses GUI launch on Linux without DISPLAY/WAYLAND_DISPLAY
 * and surfaces fast failures from macOS `open -g -a`.
 */

import { spawn } from "node:child_process";
import os from "node:os";

import { inheritedEnv } from "../../../common/child-env.js";
import {
  WbipcClient,
  WbipcError,
  findInstalledWorkBuddyAppPath,
  resolveWorkBuddyConfigDir,
  type WbipcClientLike,
} from "./wbipc-client.js";

const DEFAULT_LAUNCH_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAC_OPEN_TIMEOUT_MS = 10_000;
const MAX_OPEN_STDERR_BYTES = 2_048;

export type WorkBuddyAppLauncher = (
  appPath: string,
  options: {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
) => Promise<void>;

export interface ConnectWbipcWithAutoStartOptions {
  configDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  appPaths?: readonly string[];
  /** Auto-launch installed WorkBuddy Desktop when wbipc is not running (default: true, unless WORKBUDDY_NO_AUTO_START=1). */
  autoStart?: boolean;
  launchTimeoutMs?: number;
  pollIntervalMs?: number;
  connectWbipc?: (signal?: AbortSignal) => Promise<WbipcClientLike>;
  launchApp?: WorkBuddyAppLauncher;
  now?: () => number;
  signal?: AbortSignal;
  onStderr?: (line: string) => void;
}

export interface ConnectWbipcWithAutoStartResult {
  client: WbipcClientLike;
  autoLaunched: boolean;
}

/** Module-level singleflight map so concurrent connects never spawn WorkBuddy Desktop twice. */
const inflightLaunches = new Map<string, Promise<void>>();

export function isWorkBuddyAutoStartDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.WORKBUDDY_NO_AUTO_START?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function canAutoLaunchWorkBuddyGui(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === "darwin" || platform === "win32") return true;
  if (platform === "linux") {
    return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
  }
  return false;
}

async function sleepUntilDeadline(
  targetTimeMs: number,
  now: () => number,
  signal?: AbortSignal,
): Promise<void> {
  while (true) {
    if (signal?.aborted) {
      throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
    }
    const remaining = targetTimeMs - now();
    if (remaining <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, remaining);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new WbipcError("E_REVOKED", "wbipc connection cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export interface WorkBuddyLaunchSpec {
  file: string;
  args: string[];
  mode: "wait_exit" | "detached";
}

function escapePowerShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

/**
 * Builds the OS-native background launch command for WorkBuddy Desktop:
 * - macOS: `/usr/bin/open -g -j -a <appPath>` (`-g` never steals focus; `-j` launches hidden)
 * - Windows: hidden PowerShell `Start-Process -FilePath <appPath> -WindowStyle Minimized`
 * - Linux: direct detached spawn (caller already verified DISPLAY/WAYLAND_DISPLAY)
 */
export function buildWorkBuddyLaunchSpec(
  appPath: string,
  platform: NodeJS.Platform = process.platform,
): WorkBuddyLaunchSpec {
  if (platform === "darwin") {
    return {
      file: "/usr/bin/open",
      args: ["-g", "-j", "-a", appPath],
      mode: "wait_exit",
    };
  }
  if (platform === "win32") {
    const cmd = `$ErrorActionPreference = 'Stop'; Start-Process -FilePath ${escapePowerShellSingleQuoted(appPath)} -WindowStyle Minimized`;
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", cmd],
      mode: "wait_exit",
    };
  }
  return {
    file: appPath,
    args: [],
    mode: "detached",
  };
}

export const defaultLaunchWorkBuddyApp: WorkBuddyAppLauncher = async (appPath, options) => {
  if (options.signal?.aborted) {
    throw new WbipcError("E_REVOKED", "WorkBuddy launch cancelled");
  }
  const childEnv = inheritedEnv(options.env);
  const spec = buildWorkBuddyLaunchSpec(appPath, options.platform);

  if (spec.mode === "wait_exit") {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stderr = "";
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(spec.file, spec.args, {
          env: childEnv,
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        });
      } catch (err) {
        reject(
          new WbipcError(
            "E_NOT_WORKBUDDY",
            `Failed to launch WorkBuddy Desktop: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
        return;
      }
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        finish(new WbipcError("E_REVOKED", "WorkBuddy launch cancelled"));
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        finish(new WbipcError("E_NOT_WORKBUDDY", "Timed out launching WorkBuddy Desktop in the background."));
      }, MAC_OPEN_TIMEOUT_MS);
      timer.unref?.();
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length < MAX_OPEN_STDERR_BYTES) {
          stderr = (stderr + chunk.toString("utf8")).slice(0, MAX_OPEN_STDERR_BYTES);
        }
      });
      child.once("error", (err) => {
        finish(new WbipcError("E_NOT_WORKBUDDY", `Failed to launch WorkBuddy Desktop: ${err.message}`));
      });
      child.once("close", (code) => {
        if (code === 0) {
          finish();
        } else {
          const detail = stderr.trim();
          finish(
            new WbipcError(
              "E_NOT_WORKBUDDY",
              detail
                ? `Failed to launch WorkBuddy Desktop: ${detail}`
                : `Failed to launch WorkBuddy Desktop (launcher exited with code ${code ?? "null"}).`,
            ),
          );
        }
      });
    });
    return;
  }

  // Linux GUI launch: spawn detached and unref so WorkBuddy Desktop survives independently.
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.file, spec.args, {
        env: childEnv,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (err) {
      reject(
        new WbipcError(
          "E_NOT_WORKBUDDY",
          `Failed to launch WorkBuddy Desktop: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };
    child.once("error", (err) => {
      finish(new WbipcError("E_NOT_WORKBUDDY", `Failed to launch WorkBuddy Desktop: ${err.message}`));
    });
    child.once("spawn", () => {
      child.unref();
      finish();
    });
  });
};

async function launchOnceDeduplicated(
  key: string,
  appPath: string,
  launchApp: WorkBuddyAppLauncher,
  options: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<void> {
  let pending = inflightLaunches.get(key);
  if (!pending) {
    pending = launchApp(appPath, options).finally(() => {
      if (inflightLaunches.get(key) === pending) {
        inflightLaunches.delete(key);
      }
    });
    inflightLaunches.set(key, pending);
  }
  await pending;
}

/**
 * Connects to WorkBuddy Desktop's local `wbipc` endpoint, automatically launching the installed
 * desktop app in the background and waiting for `wbipc` readiness when it is not yet running.
 */
export async function connectWbipcWithAutoStart(
  options: ConnectWbipcWithAutoStartOptions = {},
): Promise<ConnectWbipcWithAutoStartResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const configDir = options.configDir ?? resolveWorkBuddyConfigDir(env, homeDir);
  const now = options.now ?? Date.now;
  const launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const connectFn =
    options.connectWbipc ??
    ((signal?: AbortSignal) =>
      WbipcClient.connect({
        configDir,
        env,
        platform,
        ...(signal ? { signal } : {}),
      }));

  // 1. Fast path: connect directly if WorkBuddy Desktop is already running.
  try {
    const client = await connectFn(options.signal);
    return { client, autoLaunched: false };
  } catch (err) {
    if (!(err instanceof WbipcError) || err.code !== "E_NOT_WORKBUDDY") {
      throw err;
    }
    if (options.signal?.aborted) {
      throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
    }
    if (options.autoStart === false || isWorkBuddyAutoStartDisabled(env)) {
      throw err;
    }

    const appPath = findInstalledWorkBuddyAppPath({
      env,
      platform,
      homeDir,
      ...(options.appPaths ? { appPaths: options.appPaths } : {}),
    });
    if (!appPath) {
      throw err;
    }
    if (!canAutoLaunchWorkBuddyGui(platform, env)) {
      options.onStderr?.(
        "[workbuddy] skipping auto-start in headless environment (no DISPLAY/WAYLAND_DISPLAY).",
      );
      throw new WbipcError(
        "E_NOT_WORKBUDDY",
        "WorkBuddy Desktop is not running and cannot be auto-started in a headless environment.",
      );
    }

    // 2. Launch installed WorkBuddy Desktop once (deduplicated) and poll until wbipc accepts connections.
    options.onStderr?.(`[workbuddy] WorkBuddy Desktop is not running; launching ${appPath}...`);
    const launchFn = options.launchApp ?? defaultLaunchWorkBuddyApp;
    await launchOnceDeduplicated(`${configDir}|${appPath}`, appPath, launchFn, {
      platform,
      env,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const deadlineAt = now() + launchTimeoutMs;
    while (true) {
      if (options.signal?.aborted) {
        throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
      }
      try {
        const client = await connectFn(options.signal);
        options.onStderr?.("[workbuddy] WorkBuddy Desktop local IPC is ready.");
        return { client, autoLaunched: true };
      } catch (pollErr) {
        // WorkBuddy writes `wbipc/endpoint.json` non-atomically during startup, so polling can briefly observe
        // `E_TICKET_INVALID` (truncated JSON or pre-rotation ticket) alongside `E_NOT_WORKBUDDY`.
        if (
          !(pollErr instanceof WbipcError) ||
          (pollErr.code !== "E_NOT_WORKBUDDY" && pollErr.code !== "E_TICKET_INVALID")
        ) {
          throw pollErr;
        }
      }
      const current = now();
      if (current >= deadlineAt) {
        const secs = Math.max(1, Math.round(launchTimeoutMs / 1000));
        throw new WbipcError(
          "E_NOT_WORKBUDDY",
          `Launched WorkBuddy Desktop, but its local IPC did not become ready within ${secs}s. Open WorkBuddy Desktop, make sure you are signed in, and try again.`,
        );
      }
      await sleepUntilDeadline(Math.min(current + pollIntervalMs, deadlineAt), now, options.signal);
    }
  }
}
