/**
 * Spawns an isolated `opencode serve --hostname 127.0.0.1 --port 0` child process.
 * XDG_STATE_HOME is redirected to a private temp dir (so service.json is never written);
 * XDG_DATA_HOME / CONFIG_HOME / CACHE_HOME stay inherited so the user's auth/model config is visible.
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { AapError } from "@anywhere-labs/aap";
import { killChildProcessTree, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";

import { OpenCodeClient, redactSecrets, type FetchLike } from "./http-client.js";
import { OPENCODE_MIN_VERSION, compareSemver } from "./service-discovery.js";
import type { OcInfo } from "./types.js";

export const SPAWN_START_TIMEOUT_MS = 15_000;
export const SPAWN_KILL_GRACE_MS = 2_000;

export interface ChildProcessLike extends EventEmitter {
  pid?: number;
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  exitCode: number | null;
  signalCode?: NodeJS.Signals | null;
}

export interface SpawnedServe {
  baseUrl: string;
  password: string;
  version: string;
  pid: number;
  client: OpenCodeClient;
  kill(): Promise<void>;
  onExit(cb: (reason: string) => void): () => void;
}

export interface SpawnOpenCodeServeOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  onStderr: (line: string) => void;
  signal?: AbortSignal;
  spawnImpl?: typeof nodeSpawn;
  tempRoot?: string;
  startupTimeoutMs?: number;
  randomBytes?: (n: number) => Buffer;
  fetchImpl?: FetchLike;
  /** Test seam: replaces killChildProcessTree for the spawned child. */
  killImpl?: (child: ChildProcessLike, signal: "SIGTERM" | "SIGKILL") => void;
}

function stripAnsi(line: string): string {
  return line.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "");
}

function errText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export async function spawnOpenCodeServe(opts: SpawnOpenCodeServeOptions): Promise<SpawnedServe> {
  const startupTimeoutMs = opts.startupTimeoutMs ?? SPAWN_START_TIMEOUT_MS;
  const random = opts.randomBytes ?? nodeRandomBytes;
  const password = random(24).toString("base64url");
  const secrets = [password];
  const tempRoot = opts.tempRoot ?? os.tmpdir();

  let stateRoot: string;
  try {
    stateRoot = await mkdtemp(path.join(tempRoot, "aa-opencode-"));
  } catch (err) {
    throw new AapError("internal", `OpenCode 无法创建临时目录: ${redactSecrets(errText(err), secrets)}`);
  }
  const stateDir = path.join(stateRoot, "state");
  try {
    await mkdir(stateDir, { recursive: true });
  } catch (err) {
    await rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);
    throw new AapError("internal", `OpenCode 无法创建临时目录: ${redactSecrets(errText(err), secrets)}`);
  }
  const cleanupDir = (): Promise<void> => rm(stateRoot, { recursive: true, force: true }).catch(() => undefined);

  const childEnv: NodeJS.ProcessEnv = { ...opts.env };
  for (const key of Object.keys(childEnv)) {
    const upper = key.toUpperCase();
    if (upper === "OPENCODE_PASSWORD" || upper === "OPENCODE_SERVER_PASSWORD") delete childEnv[key];
  }
  childEnv.OPENCODE_SERVER_PASSWORD = password;
  childEnv.XDG_STATE_HOME = stateDir;

  const args = ["serve", "--hostname", "127.0.0.1", "--port", "0"];
  const resolved = resolveWindowsSpawnCommand(opts.command, args, { env: childEnv });
  const spawnFn = opts.spawnImpl ?? nodeSpawn;
  let child: ChildProcessLike;
  try {
    child = spawnFn(resolved.command, resolved.args, {
      cwd: opts.cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    }) as unknown as ChildProcessLike;
  } catch (err) {
    await cleanupDir();
    throw new AapError("internal", `OpenCode server failed to start: ${redactSecrets(errText(err), secrets)}`);
  }

  const killChild: (signal: "SIGTERM" | "SIGKILL") => void =
    opts.killImpl
      ? (signal) => opts.killImpl!(child, signal)
      : (signal) => {
          try {
            killChildProcessTree(child as unknown as ChildProcess, { signal });
          } catch {
            // best effort
          }
        };

  const closers: Array<() => void> = [];
  const exitListeners = new Set<(reason: string) => void>();
  const waiters: Array<() => void> = [];
  let exitReason: string | null = null;
  let childExited = false;
  let childExitCode: number | null = null;
  let intentionalKill = false;
  let started = false;

  const notifyExit = (code: number | null, signal: string | null) => {
    if (childExited) return;
    childExited = true;
    childExitCode = code;
    for (const closer of closers.splice(0)) {
      try {
        closer();
      } catch {
        // ignore
      }
    }
    for (const waiter of waiters.splice(0)) waiter();
    if (started && !intentionalKill && exitReason === null) {
      const suffix = code !== null ? `code ${code}` : `signal ${signal ?? "unknown"}`;
      exitReason = `the OpenCode server process exited (${suffix})`;
      for (const cb of [...exitListeners]) cb(exitReason);
    }
  };
  child.once("exit", (code: number | null, signal: NodeJS.Signals | null) => notifyExit(code, signal));
  child.once("error", (err: Error) => {
    opts.onStderr(redactSecrets(`[opencode] spawn error: ${errText(err)}`, secrets));
    notifyExit(null, null);
  });

  const waitForExitUpTo = (ms: number): Promise<void> => {
    if (childExited) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const onDone = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(onDone, ms);
      waiters.push(onDone);
    });
  };

  const kill = async (): Promise<void> => {
    intentionalKill = true;
    if (childExited) {
      await cleanupDir();
      return;
    }
    killChild("SIGTERM");
    await waitForExitUpTo(SPAWN_KILL_GRACE_MS);
    if (!childExited) killChild("SIGKILL");
    await cleanupDir();
  };

  let resolveBanner: ((url: string) => void) | undefined;
  const bannerPromise = new Promise<string>((resolve) => {
    resolveBanner = resolve;
  });
  const bannerRe = /server listening on\s+(https?:\/\/\S+)/u;
  if (child.stdout) {
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      const match = bannerRe.exec(stripAnsi(line));
      if (match?.[1]) resolveBanner?.(match[1]);
    });
    closers.push(() => rl.close());
  }
  if (child.stderr) {
    const rl = readline.createInterface({ input: child.stderr });
    rl.on("line", (line) => {
      opts.onStderr(redactSecrets(stripAnsi(line), secrets));
    });
    closers.push(() => rl.close());
  }

  const exitPromise = new Promise<void>((resolve) => {
    if (childExited) resolve();
    else waiters.push(resolve);
  });

  let baseUrl: string;
  try {
    if (opts.signal?.aborted) throw new AapError("cancelled", "OpenCode server startup was cancelled");
    baseUrl = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (err: Error | null, url?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(url ?? "");
      };
      const onAbort = () => finish(new AapError("cancelled", "OpenCode server startup was cancelled"));
      timer = setTimeout(
        () => finish(new AapError("internal", `OpenCode server did not start within ${startupTimeoutMs}ms`)),
        startupTimeoutMs,
      );
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      void bannerPromise.then((url) => finish(null, url));
      void exitPromise.then(() =>
        finish(new AapError("internal", `OpenCode server exited before listening (code ${childExitCode ?? "null"})`)),
      );
    });
  } catch (err) {
    await kill();
    if (err instanceof AapError) throw err;
    throw new AapError("internal", redactSecrets(errText(err), secrets));
  }

  const client = new OpenCodeClient({
    baseUrl,
    password,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  });

  let info: OcInfo;
  try {
    info = await client.info(opts.signal);
  } catch (err) {
    await kill();
    if (opts.signal?.aborted) {
      throw new AapError("cancelled", "OpenCode server startup was cancelled");
    }
    throw new AapError("internal", `OpenCode server info probe failed: ${redactSecrets(errText(err), secrets)}`);
  }
  if (compareSemver(info.version, OPENCODE_MIN_VERSION) < 0) {
    await kill();
    throw new AapError(
      "internal",
      `OpenCode server version ${info.version} is older than ${OPENCODE_MIN_VERSION.join(".")}`,
    );
  }

  started = true;
  const pid = info.pid > 0 ? info.pid : typeof child.pid === "number" ? child.pid : 0;

  return {
    baseUrl,
    password,
    version: info.version,
    pid,
    client,
    kill,
    onExit(cb: (reason: string) => void): () => void {
      if (exitReason !== null) {
        const reason = exitReason;
        queueMicrotask(() => cb(reason));
        return () => undefined;
      }
      exitListeners.add(cb);
      return () => exitListeners.delete(cb);
    },
  };
}
