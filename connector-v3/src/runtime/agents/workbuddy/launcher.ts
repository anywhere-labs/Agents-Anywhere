/**
 * Auto-launch helper for WorkBuddy Desktop when installed on this machine but not yet running.
 *
 * Used strictly on active adapter connection (`WorkBuddyChannel`), never during passive
 * agent scans (`probeWorkBuddyInstallation`) or read-only auth checks (`readWorkBuddyAccountViaWbipc`).
 * Safe in headless environments: refuses GUI launch on Linux without DISPLAY/WAYLAND_DISPLAY
 * and surfaces fast failures from macOS `open -g -a`.
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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
const DEFAULT_SUPPRESS_WINDOW_MS = 8_000;
const DEFAULT_WIN_SUPPRESS_WINDOW_MS = 10_000;
const DEFAULT_MAC_BUNDLE_ID = "com.tencent.workbuddy.mac";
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
  /** Optional explicit app bundle or executable path configured by the user (`spec.command`). */
  command?: string;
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

interface InflightWorkBuddyLaunch {
  promise: Promise<void>;
  claimInitialClient: () => WbipcClientLike | null;
  addWaiter: () => () => void;
}

/**
 * Module-level singleflight map held until WorkBuddy's `wbipc` is actually ready (or fails/times out)
 * so concurrent connects arriving after `open -g -j -a` exits never launch WorkBuddy Desktop twice.
 */
const inflightLaunches = new Map<string, InflightWorkBuddyLaunch>();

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

export interface WorkBuddyWindowSuppressorSpec {
  file: string;
  args: string[];
}

function escapePowerShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

/**
 * Reads the macOS `CFBundleIdentifier` from `<appPath>/Contents/Info.plist`, falling back
 * to WorkBuddy's official bundle ID if unreadable.
 */
export function readMacWorkBuddyBundleId(appPath: string): string {
  try {
    const plist = readFileSync(path.join(appPath, "Contents", "Info.plist"), "utf8");
    const match = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist);
    const id = match?.[1]?.trim();
    if (id) return id;
  } catch {
    // Fall back to default bundle ID.
  }
  return DEFAULT_MAC_BUNDLE_ID;
}

/**
 * Builds an OS-native, zero-permission background watcher that keeps WorkBuddy's initial
 * startup window hidden (macOS AppKit `NSRunningApplication.hide`) or minimized (Windows Win32
 * `ShowWindowAsync(SW_MINIMIZE)`) for a brief startup window, then exits cleanly so later manual
 * clicks on WorkBuddy work normally.
 */
export function buildWorkBuddyWindowSuppressorSpec(
  appPath: string,
  platform: NodeJS.Platform = process.platform,
  options: { durationMs?: number; bundleId?: string } = {},
): WorkBuddyWindowSuppressorSpec | null {
  if (platform === "darwin") {
    const bundleId = options.bundleId ?? readMacWorkBuddyBundleId(appPath);
    const durationMs = Math.max(1_000, Math.min(30_000, Math.round(options.durationMs ?? DEFAULT_SUPPRESS_WINDOW_MS)));
    const script = [
      "ObjC.import('AppKit');",
      `const bid = ${JSON.stringify(bundleId)};`,
      `const durationMs = ${durationMs};`,
      "const ws = $.NSWorkspace.sharedWorkspace;",
      "const initialFront = ws.frontmostApplication;",
      "const prevApp = initialFront && ObjC.unwrap(initialFront.bundleIdentifier) !== bid ? initialFront : null;",
      "const start = Date.now();",
      "while (Date.now() - start < durationMs) {",
      "  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bid);",
      "  for (let i = 0; i < apps.count; i++) {",
      "    const app = apps.objectAtIndex(i);",
      "    if (!app.isHidden) {",
      "      app.hide;",
      "      if (prevApp && !prevApp.isTerminated) {",
      "        prevApp.activateWithOptions(0);",
      "      }",
      "    }",
      "  }",
      "  delay(Date.now() - start < 3000 ? 0.025 : 0.1);",
      "}",
    ].join(" ");
    return {
      file: "/usr/bin/osascript",
      args: ["-l", "JavaScript", "-e", script],
    };
  }

  if (platform === "win32") {
    const durationMs = Math.max(
      1_000,
      Math.min(30_000, Math.round(options.durationMs ?? DEFAULT_WIN_SUPPRESS_WINDOW_MS)),
    );
    const procName = path.win32.basename(appPath, path.win32.extname(appPath)) || "WorkBuddy";
    const escapedProcName = escapePowerShellSingleQuoted(procName);
    const psScript = [
      "try {",
      "  Add-Type -TypeDefinition @'",
      "using System;",
      "using System.Collections.Generic;",
      "using System.Runtime.InteropServices;",
      "public static class AAWbWin {",
      "  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);",
      "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);",
      "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);",
      "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr hWnd);",
      "  [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd);",
      "  [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int cmd);",
      "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
      "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);",
      "  public static int MinimizePids(uint[] pids, IntPtr prevFg) {",
      "    var set = new HashSet<uint>(pids);",
      "    int count = 0;",
      "    EnumWindows((hWnd, lp) => {",
      "      uint pid = 0;",
      "      GetWindowThreadProcessId(hWnd, out pid);",
      "      if (set.Contains(pid) && IsWindowVisible(hWnd) && !IsIconic(hWnd)) {",
      "        ShowWindowAsync(hWnd, 6);",
      "        count++;",
      "      }",
      "      return true;",
      "    }, IntPtr.Zero);",
      "    if (count > 0 && prevFg != IntPtr.Zero && IsWindowVisible(prevFg)) { SetForegroundWindow(prevFg); }",
      "    return count;",
      "  }",
      "}",
      "'@ -ErrorAction Stop;",
      "  $prevFg = [AAWbWin]::GetForegroundWindow();",
      `  $deadline = [DateTime]::UtcNow.AddMilliseconds(${durationMs});`,
      "  while ([DateTime]::UtcNow -lt $deadline) {",
      `    $pids = @(Get-Process -Name ${escapedProcName} -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id });`,
      "    if ($pids.Count -gt 0) { [void][AAWbWin]::MinimizePids($pids, $prevFg); }",
      "    Start-Sleep -Milliseconds 100;",
      "  }",
      "} catch {}",
    ].join("\n");
    return {
      file: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", psScript],
    };
  }

  return null;
}

function spawnStartupWindowSuppressor(
  appPath: string,
  options: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv },
): void {
  const skip = options.env.WORKBUDDY_NO_HIDE_ON_LAUNCH?.trim().toLowerCase();
  if (skip === "1" || skip === "true" || skip === "yes") return;
  const spec = buildWorkBuddyWindowSuppressorSpec(appPath, options.platform);
  if (!spec) return;
  try {
    const child = spawn(spec.file, spec.args, {
      env: inheritedEnv(options.env),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", () => {
      // Best-effort helper; never fail WorkBuddy launch if suppressor cannot spawn.
    });
    child.unref();
  } catch {
    // Best-effort helper.
  }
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

  // Start the OS-level startup window suppressor BEFORE launching WorkBuddy so it captures
  // the user's current foreground app/window before WorkBuddy's Electron mainWindow.show() fires.
  spawnStartupWindowSuppressor(appPath, { platform: options.platform, env: options.env });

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

function awaitWithWbipcAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new WbipcError("E_REVOKED", "wbipc connection cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new WbipcError("E_REVOKED", "wbipc connection cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function launchAndWaitReadyDeduplicated(
  key: string,
  appPath: string,
  launchApp: WorkBuddyAppLauncher,
  connectFn: (signal?: AbortSignal) => Promise<WbipcClientLike>,
  options: {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    launchTimeoutMs: number;
    pollIntervalMs: number;
    now: () => number;
    signal?: AbortSignal;
    onStderr?: (line: string) => void;
  },
): Promise<WbipcClientLike> {
  let entry = inflightLaunches.get(key);
  if (!entry) {
    let activeWaiters = 0;
    let finished = false;
    let initialClient: WbipcClientLike | null = null;
    const pollAbort = new AbortController();

    const sharedPromise = (async () => {
      // Do not bind the shared launch/poll lifecycle to any single caller's AbortSignal;
      // individual callers cancel only their own wait, and polling aborts only if ALL waiters leave.
      await launchApp(appPath, {
        platform: options.platform,
        env: options.env,
      });

      const deadlineAt = options.now() + options.launchTimeoutMs;
      while (true) {
        if (pollAbort.signal.aborted || activeWaiters <= 0) {
          throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
        }
        try {
          const client = await connectFn(pollAbort.signal);
          if (pollAbort.signal.aborted || activeWaiters <= 0) {
            client.close();
            throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
          }
          initialClient = client;
          options.onStderr?.("[workbuddy] WorkBuddy Desktop local IPC is ready.");
          return;
        } catch (pollErr) {
          if (pollAbort.signal.aborted || activeWaiters <= 0) {
            throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
          }
          // WorkBuddy writes `wbipc/endpoint.json` non-atomically during startup, so polling can briefly observe
          // `E_TICKET_INVALID` (truncated JSON or pre-rotation ticket) alongside `E_NOT_WORKBUDDY`.
          if (
            !(pollErr instanceof WbipcError) ||
            (pollErr.code !== "E_NOT_WORKBUDDY" && pollErr.code !== "E_TICKET_INVALID")
          ) {
            throw pollErr;
          }
        }
        const current = options.now();
        if (current >= deadlineAt) {
          const secs = Math.max(1, Math.round(options.launchTimeoutMs / 1000));
          throw new WbipcError(
            "E_NOT_WORKBUDDY",
            `Launched WorkBuddy Desktop, but its local IPC did not become ready within ${secs}s. Open WorkBuddy Desktop, make sure you are signed in, and try again.`,
          );
        }
        await sleepUntilDeadline(
          Math.min(current + options.pollIntervalMs, deadlineAt),
          options.now,
          pollAbort.signal,
        );
      }
    })().finally(() => {
      finished = true;
      if (inflightLaunches.get(key) === created) {
        inflightLaunches.delete(key);
      }
      if (activeWaiters <= 0 && initialClient) {
        initialClient.close();
        initialClient = null;
      }
    });
    // Prevent unhandled rejections if all callers abort before the shared launch settles.
    sharedPromise.catch(() => undefined);

    const created: InflightWorkBuddyLaunch = {
      promise: sharedPromise,
      claimInitialClient: () => {
        const claimed = initialClient;
        initialClient = null;
        return claimed;
      },
      addWaiter: () => {
        activeWaiters += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          activeWaiters -= 1;
          if (activeWaiters <= 0) {
            if (!finished) {
              pollAbort.abort();
            } else if (initialClient) {
              initialClient.close();
              initialClient = null;
            }
          }
        };
      },
    };
    inflightLaunches.set(key, created);
    entry = created;
  }

  const releaseWaiter = entry.addWaiter();
  try {
    await awaitWithWbipcAbort(entry.promise, options.signal);
    if (options.signal?.aborted) {
      throw new WbipcError("E_REVOKED", "wbipc connection cancelled");
    }
    const claimed = entry.claimInitialClient();
    if (claimed) return claimed;
    return await connectFn(options.signal);
  } finally {
    releaseWaiter();
  }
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
      ...(options.command ? { command: options.command } : {}),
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

    // 2. Launch installed WorkBuddy Desktop once (deduplicated until IPC is ready) and await readiness.
    options.onStderr?.(`[workbuddy] WorkBuddy Desktop is not running; launching ${appPath}...`);
    const launchFn = options.launchApp ?? defaultLaunchWorkBuddyApp;
    const client = await launchAndWaitReadyDeduplicated(
      `${configDir}|${appPath}`,
      appPath,
      launchFn,
      connectFn,
      {
        platform,
        env,
        launchTimeoutMs,
        pollIntervalMs,
        now,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onStderr ? { onStderr: options.onStderr } : {}),
      },
    );
    return { client, autoLaunched: true };
  }
}
