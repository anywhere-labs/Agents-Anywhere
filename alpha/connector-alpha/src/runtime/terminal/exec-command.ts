import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";

import { inheritedEnv } from "../../common/child-env.js";
import { loginShell } from "../../common/login-shell.js";
import { resolveUserPath } from "../device/device-ops.js";
import { TerminalError } from "./terminal-manager.js";

const IS_WINDOWS = process.platform === "win32";

export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MIN_EXEC_TIMEOUT_MS = 1_000;
export const MAX_EXEC_TIMEOUT_MS = 120_000;
export const DEFAULT_EXEC_MAX_OUTPUT_CHARS = 16_000;
export const MIN_EXEC_MAX_OUTPUT_CHARS = 512;
export const MAX_EXEC_MAX_OUTPUT_CHARS = 128_000;
const KILL_GRACE_MS = 2_000;

export interface ExecCommandOptions {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputChars?: number;
  shell?: string;
  baseEnv?: Record<string, string>;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ExecCommandResult {
  command: string;
  cwd: string;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  duration_ms: number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function resolveExecCwd(input: string | undefined): string {
  const cwd = input !== undefined && input.trim().length > 0 ? resolveUserPath(input) : os.homedir();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new TerminalError("invalid_argument", `cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new TerminalError("invalid_argument", `cwd is not a directory: ${cwd}`);
  }
  return cwd;
}

function resolveShellInvocation(
  command: string,
  shellOverride?: string,
): { file: string; args: string[] } {
  const override = shellOverride?.trim();
  if (IS_WINDOWS) {
    const file = override || process.env.ComSpec || "cmd.exe";
    const lower = file.toLowerCase();
    if (lower.endsWith("powershell.exe") || lower.endsWith("pwsh.exe") || lower === "pwsh" || lower === "powershell") {
      return { file, args: ["-NoProfile", "-NonInteractive", "-Command", command] };
    }
    return { file, args: ["/d", "/s", "/c", command] };
  }
  const file = override || loginShell();
  return { file, args: ["-c", command] };
}

function killProcessTree(pid: number | undefined, force: boolean): void {
  if (pid === undefined) return;
  if (IS_WINDOWS) {
    try {
      const args = ["/pid", String(pid), "/T", ...(force ? ["/F"] : [])];
      const killer = execFile("taskkill", args, { windowsHide: true, timeout: 1500 }, (err) => {
        if (!err) return;
        try {
          process.kill(pid, force ? "SIGKILL" : "SIGTERM");
        } catch {
          // already exited
        }
      });
      killer.unref?.();
    } catch {
      try {
        process.kill(pid, force ? "SIGKILL" : "SIGTERM");
      } catch {
        // already exited
      }
    }
    return;
  }
  const sig: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // ESRCH
    }
  }
}

/**
 * Arm a timeout backed by monotonic `performance.now()`, re-arming if `setTimeout` fires early.
 */
function armMonotonicTimer(delayMs: number, onFire: () => void): () => void {
  const deadline = performance.now() + Math.max(0, delayMs);
  let timer: NodeJS.Timeout | undefined;
  let cancelled = false;

  const schedule = () => {
    if (cancelled) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      onFire();
      return;
    }
    timer = setTimeout(schedule, Math.ceil(remaining));
    timer.unref?.();
  };
  schedule();

  return () => {
    cancelled = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/**
 * Run a single non-interactive shell command with bounded stdout/stderr capture,
 * monotonic timeout enforcement, and clean process-tree teardown.
 */
export async function execCommand(options: ExecCommandOptions): Promise<ExecCommandResult> {
  if (typeof options.command !== "string" || options.command.trim().length === 0) {
    throw new TerminalError("invalid_argument", "command must be a non-empty string");
  }
  if (options.command.includes("\0")) {
    throw new TerminalError("invalid_argument", "command must not contain NUL bytes");
  }

  const cwd = resolveExecCwd(options.cwd);
  const timeoutMs = clampInt(
    options.timeoutMs,
    DEFAULT_EXEC_TIMEOUT_MS,
    MIN_EXEC_TIMEOUT_MS,
    MAX_EXEC_TIMEOUT_MS,
  );
  const maxOutputChars = clampInt(
    options.maxOutputChars,
    DEFAULT_EXEC_MAX_OUTPUT_CHARS,
    MIN_EXEC_MAX_OUTPUT_CHARS,
    MAX_EXEC_MAX_OUTPUT_CHARS,
  );
  const maxOutputBytes = maxOutputChars * 4;

  const { file, args } = resolveShellInvocation(options.command, options.shell);
  const baseEnv = options.baseEnv ? { ...options.baseEnv } : inheritedEnv();
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    TERM: baseEnv.TERM && baseEnv.TERM !== "" ? baseEnv.TERM : "dumb",
    PAGER: baseEnv.PAGER || "cat",
    GIT_TERMINAL_PROMPT: baseEnv.GIT_TERMINAL_PROMPT || "0",
    ...(options.env ?? {}),
  };

  if (options.signal?.aborted) {
    throw new TerminalError("invalid_argument", "command aborted before start");
  }

  const startedAt = performance.now();

  return new Promise<ExecCommandResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let cancelTimeout: (() => void) | undefined;
    let cancelKillEscalation: (() => void) | undefined;

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env,
        detached: !IS_WINDOWS,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      reject(
        new TerminalError("spawn_failed", `failed to spawn shell ${file}: ${(err as Error).message}`, {
          cause: err,
        }),
      );
      return;
    }

    const cleanup = () => {
      cancelTimeout?.();
      cancelTimeout = undefined;
      cancelKillEscalation?.();
      cancelKillEscalation = undefined;
      options.signal?.removeEventListener("abort", onAbort);
    };

    let terminating = false;
    const terminate = (reason: "timeout" | "abort") => {
      if (settled) return;
      if (reason === "timeout") timedOut = true;
      if (reason === "abort") aborted = true;
      if (terminating) return;
      terminating = true;
      killProcessTree(child.pid, false);
      cancelKillEscalation?.();
      cancelKillEscalation = armMonotonicTimer(KILL_GRACE_MS, () => {
        if (!settled) {
          killProcessTree(child.pid, true);
        }
      });
    };

    const onAbort = () => terminate("abort");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    cancelTimeout = armMonotonicTimer(timeoutMs, () => terminate("timeout"));

    const appendChunk = (
      target: Buffer[],
      currentBytes: number,
      chunk: Buffer,
    ): number => {
      if (currentBytes >= maxOutputBytes) {
        truncated = true;
        return currentBytes;
      }
      const remaining = maxOutputBytes - currentBytes;
      if (chunk.byteLength > remaining) {
        target.push(chunk.subarray(0, remaining));
        truncated = true;
        return maxOutputBytes;
      }
      target.push(chunk);
      return currentBytes + chunk.byteLength;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes = appendChunk(stderrChunks, stderrBytes, chunk);
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new TerminalError("spawn_failed", `failed to execute shell ${file}: ${err.message}`, {
          cause: err,
        }),
      );
    });

    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      let stdout = Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8");
      let stderr = Buffer.concat(stderrChunks, stderrBytes).toString("utf8");

      if (stdout.length + stderr.length > maxOutputChars) {
        const stderrBudget = Math.min(stderr.length, Math.max(Math.floor(maxOutputChars * 0.35), maxOutputChars - stdout.length));
        const stdoutBudget = Math.max(0, maxOutputChars - stderrBudget);
        if (stdout.length > stdoutBudget) {
          stdout = stdout.slice(0, stdoutBudget);
          truncated = true;
        }
        if (stderr.length > stderrBudget) {
          stderr = stderr.slice(0, stderrBudget);
          truncated = true;
        }
      }

      resolve({
        command: options.command,
        cwd,
        exit_code: timedOut || aborted ? null : code,
        signal: signal ?? (aborted ? "ABORTED" : null),
        timed_out: timedOut,
        stdout,
        stderr,
        truncated,
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
      });
    });
  });
}
