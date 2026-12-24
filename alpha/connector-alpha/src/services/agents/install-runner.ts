import { execFile, spawn } from "node:child_process";

import { inheritedEnv } from "../../common/child-env.js";
import { compactEnv } from "../../common/network-proxy.js";
import { wrapWindowsPowerShellCommand } from "../../runtime/agents/agent-updater.js";

export interface InstallRunResult {
  exitCode: number | null;
  output: string;
  error?: string;
}

/** Runs an install or update command of the catalog (never a client's) and keeps the end of its output. */
export type InstallRunner = (
  command: string,
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; onOutput?: (outputTail: string) => void },
) => Promise<InstallRunResult>;

export const INSTALL_TIMEOUT_MS = 30 * 60_000;
export const INSTALL_OUTPUT_THROTTLE_MS = 350;
export const KEPT_OUTPUT = 8 * 1024;

function killInstallTree(pid: number | undefined, force: boolean, childAlive = true): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    const killer = execFile(
      "taskkill",
      ["/pid", String(pid), "/T", ...(force ? ["/F"] : [])],
      { windowsHide: true, timeout: 1500 },
      (err) => {
        if (!err || !childAlive) return;
        try {
          process.kill(pid, force ? "SIGKILL" : "SIGTERM");
        } catch {
          // already exited
        }
      },
    );
    killer.unref?.();
    return;
  }
  const sig: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, sig);
  } catch {
    if (childAlive) {
      try {
        process.kill(pid, sig);
      } catch {
        // ESRCH
      }
    }
  }
}

export const defaultInstallRunner: InstallRunner = (command, { timeoutMs, signal, env, onOutput }) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ exitCode: null, output: "", error: "install cancelled" });
      return;
    }
    const windows = process.platform === "win32";
    const child = spawn(
      windows ? "powershell.exe" : "sh",
      windows
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            wrapWindowsPowerShellCommand(command),
          ]
        : ["-c", command],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: compactEnv(env ?? inheritedEnv()),
        detached: !windows,
        windowsHide: true,
      },
    );
    let output = "";
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-KEPT_OUTPUT);
      onOutput?.(output);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    let settled = false;
    let killEscalation: NodeJS.Timeout | undefined;
    const clearEscalation = () => {
      if (killEscalation) {
        clearTimeout(killEscalation);
        killEscalation = undefined;
      }
    };
    const finish = (result: InstallRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const terminate = (errorMessage: string) => {
      killInstallTree(child.pid, false, child.exitCode === null && child.signalCode === null);
      if (!killEscalation) {
        killEscalation = setTimeout(() => {
          killEscalation = undefined;
          // Always escalate to the detached process group even if the outer `sh` exited on SIGTERM
          // (e.g. Linux `dash` leaving a SIGTERM-ignoring grandchild alive in `-child.pid`).
          killInstallTree(child.pid, true, child.exitCode === null && child.signalCode === null);
        }, 2_000);
        killEscalation.unref?.();
      }
      finish({ exitCode: null, output, error: errorMessage });
    };
    const onAbort = () => terminate("install cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      terminate(`the install did not finish in ${Math.round(timeoutMs / 60_000)} minutes`);
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (err) => {
      clearEscalation();
      finish({ exitCode: null, output, error: err.message });
    });
    child.on("close", (code) => {
      clearEscalation();
      finish({ exitCode: code, output });
    });
  });
