/**
 * Direct client connection from AA v3 `connector-v3` to `@agents-anywhere/dsh-agent-bridge`'s
 * local `meshcall-router`, discovering live DSH instances under
 * `~/.agents-anywhere/dsh-agent-bridge/endpoints/*.json`.
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { AapError, type AapClient, type AapHandler } from "@anywhere-labs/aap";
import { killChildProcessTree, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, connectMeshCall } from "@anywhere-labs/aap/meshcall";
import { ErrorCode, Mesh, MeshCallError, Router } from "meshcall";
import { inheritedEnv } from "../../common/child-env.js";
import {
  findExecutableAsync,
  isWindowsGuiExecutable,
  resolveSpawnCommand,
  type AsyncDirEntriesCache,
} from "../../common/executable.js";

export interface DshBridgeEndpointRecord {
  v: 1;
  protocol: "meshcall";
  instance_id: string;
  pid: number;
  started_at: string;
  router_url: string;
  http_url?: string;
  services: string[];
  token: string;
  aap_protocol_version?: string;
  bridge_version?: string;
  runtime_version?: string;
  profile_directory?: string;
  application?: { id?: string; kind?: string };
  launcher?: { runtime?: string };
}

export interface DshBridgeConnection {
  readonly client: AapClient;
  readonly instanceId: string;
  readonly pid: number;
  close(): Promise<void>;
  onExit(cb: (reason: string) => void): () => void;
}

export interface ConnectDshBridgeOptions {
  home?: string;
  timeoutMs?: number;
  autoStart?: boolean;
  args?: readonly string[];
  command?: string;
  killGraceMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
}

export interface DshAdapterOptions extends ConnectDshBridgeOptions {
  agentId?: string;
  agentTitle?: string;
  defaultCwd?: string;
  onExit?: (reason: string) => void;
}

export interface ParsedDshBridgeArgs {
  home?: string;
  app?: string;
  instance?: string;
  startTimeoutSeconds?: number;
  noStart: boolean;
  forwardArgs: string[];
}

interface DshRegisteredApp {
  id: string;
  kind: string;
  profileDirectory?: string;
  runtime?: string;
}

interface DshAppSelector {
  selector: string;
  matchedApp?: DshRegisteredApp;
}

interface DshStartupConfig {
  enabled: boolean;
  timeoutSeconds: number;
  defaultApp?: string;
}

export interface DshLaunchInfo {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export type DshBridgeInstallReason =
  | "live_endpoint"
  | "valid_launch_info"
  | "missing_proof"
  | "invalid_launch_info"
  | "missing_plugin_script"
  | "missing_runtime";

export interface DshBridgeInstallationProbe {
  path: string | undefined;
  version: string | null;
  reason: DshBridgeInstallReason;
}

export interface ProbeDshBridgeOptions {
  home?: string;
  args?: readonly string[];
  agentEnv?: Readonly<Record<string, string>> | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dirCache?: AsyncDirEntriesCache;
  probeVersion?: boolean;
}

/** Bounded backoff schedule (ms) for transient DSH plugin-reload auto-reconnect. */
export const DSH_RECONNECT_BACKOFF_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000];

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_STARTUP_TIMEOUT_SECONDS = 90;
const DEFAULT_KILL_GRACE_MS = 2_000;
const PID_WATCH_INTERVAL_MS = 5_000;
const MAX_ENSURE_STDOUT_BYTES = 64 * 1024;

/** Resolves `@agents-anywhere/dsh-agent-bridge` home directory. */
export function defaultDshBridgeHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.DSH_AGENT_BRIDGE_HOME?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".agents-anywhere", "dsh-agent-bridge");
}

function extractHomeFlagLenient(args: readonly string[]): string | undefined {
  try {
    return parseDshBridgeArgs(args).home;
  } catch {
    let home: string | undefined;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg.startsWith("--home=")) {
        const value = arg.slice("--home=".length).trim();
        if (value) home = value;
      } else if (arg === "--home") {
        const next = args[i + 1]?.trim();
        if (next && !next.startsWith("--")) {
          home = next;
          i += 1;
        }
      }
    }
    return home;
  }
}

/**
 * Single source of truth for resolving the effective `dsh-agent-bridge` home directory across
 * scanning, startup timeout resolution, and connection:
 * 1) `--home <path>` from the agent's configured `args`
 * 2) Explicit `options.home`
 * 3) `DSH_AGENT_BRIDGE_HOME` from the agent's configured `env` (overlaying process `env`)
 * 4) Default `~/.agents-anywhere/dsh-agent-bridge`
 */
export function resolveEffectiveDshBridgeHome(options: {
  home?: string;
  args?: readonly string[];
  env?: NodeJS.ProcessEnv;
  agentEnv?: Readonly<Record<string, string>> | null;
} = {}): string {
  const argHome = options.args && options.args.length > 0 ? extractHomeFlagLenient(options.args) : undefined;
  const mergedEnv: NodeJS.ProcessEnv = options.agentEnv
    ? { ...(options.env ?? process.env), ...options.agentEnv }
    : (options.env ?? process.env);
  const rawHome = argHome ?? options.home ?? defaultDshBridgeHome(mergedEnv);
  const homeRoot =
    (process.platform === "win32"
      ? mergedEnv.USERPROFILE?.trim() || mergedEnv.HOME?.trim()
      : mergedEnv.HOME?.trim() || mergedEnv.USERPROFILE?.trim()) || os.homedir();
  return rawHome.replace(/^~(?=$|[\\/])/u, () => homeRoot);
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function parseEndpointRecord(raw: unknown): DshBridgeEndpointRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1 || r.protocol !== "meshcall") return null;
  if (typeof r.instance_id !== "string" || r.instance_id.trim() === "") return null;
  if (typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid <= 0) return null;
  if (typeof r.router_url !== "string" || !/^wss?:\/\//u.test(r.router_url)) return null;
  if (typeof r.token !== "string" || r.token.trim() === "") return null;
  if (typeof r.started_at !== "string" || r.started_at.trim() === "") return null;
  if (!Array.isArray(r.services) || !r.services.every((s): s is string => typeof s === "string")) return null;
  if (!r.services.includes(AAP_MESHCALL_AGENTS_SERVICE) || !r.services.includes(AAP_MESHCALL_SESSIONS_SERVICE)) return null;
  let application: { id?: string; kind?: string } | undefined;
  if (r.application && typeof r.application === "object" && !Array.isArray(r.application)) {
    const appObj = r.application as Record<string, unknown>;
    const id = typeof appObj.id === "string" && appObj.id.trim() !== "" ? appObj.id : undefined;
    const kind = typeof appObj.kind === "string" && appObj.kind.trim() !== "" ? appObj.kind : undefined;
    if (id || kind) {
      application = { ...(id ? { id } : {}), ...(kind ? { kind } : {}) };
    }
  }
  let launcher: { runtime?: string } | undefined;
  if (r.launcher && typeof r.launcher === "object" && !Array.isArray(r.launcher)) {
    const launcherObj = r.launcher as Record<string, unknown>;
    if (typeof launcherObj.runtime === "string" && launcherObj.runtime.trim() !== "") {
      launcher = { runtime: launcherObj.runtime };
    }
  }
  return {
    v: 1,
    protocol: "meshcall",
    instance_id: r.instance_id,
    pid: r.pid,
    started_at: r.started_at,
    router_url: r.router_url,
    ...(typeof r.http_url === "string" ? { http_url: r.http_url } : {}),
    services: r.services,
    token: r.token,
    ...(typeof r.aap_protocol_version === "string" ? { aap_protocol_version: r.aap_protocol_version } : {}),
    ...(typeof r.bridge_version === "string" ? { bridge_version: r.bridge_version } : {}),
    ...(typeof r.runtime_version === "string" ? { runtime_version: r.runtime_version } : {}),
    ...(typeof r.profile_directory === "string" ? { profile_directory: r.profile_directory } : {}),
    ...(application ? { application } : {}),
    ...(launcher ? { launcher } : {}),
  };
}

/**
 * Reads live `dsh-agent-bridge` endpoint discovery records under `<homeDir>/endpoints/*.json`,
 * filtering to live OS processes and sorting newest-first by `started_at`.
 */
export async function readDshBridgeEndpoints(homeDir: string = defaultDshBridgeHome()): Promise<DshBridgeEndpointRecord[]> {
  const endpointsDir = path.join(homeDir, "endpoints");
  let entries: string[];
  try {
    entries = await readdir(endpointsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const records: DshBridgeEndpointRecord[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const content = await readFile(path.join(endpointsDir, name), "utf8");
      const parsed = parseEndpointRecord(JSON.parse(content));
      if (parsed && processAlive(parsed.pid)) {
        records.push(parsed);
      }
    } catch {
      // Ignore malformed or concurrently removed endpoint files.
    }
  }
  records.sort((a, b) => (Date.parse(b.started_at) || 0) - (Date.parse(a.started_at) || 0));
  return records;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Parses AA launch arguments intended for `dsh-agent-bridge`. */
export function parseDshBridgeArgs(args: readonly string[] = []): ParsedDshBridgeArgs {
  const result: ParsedDshBridgeArgs = {
    noStart: false,
    forwardArgs: [],
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx > 0 && arg.startsWith("--") ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx > 0 && arg.startsWith("--") ? arg.slice(eqIdx + 1) : undefined;
    const takeValue = (): string => {
      if (inlineVal !== undefined) return inlineVal;
      const next = args[++i];
      if (next === undefined || next.startsWith("--")) {
        throw new AapError("invalid_argument", `${flag} requires a value`);
      }
      return next;
    };

    if (flag === "--home") {
      const value = takeValue().trim();
      if (!value) throw new AapError("invalid_argument", "--home requires a non-empty path");
      result.home = value;
      continue;
    }
    if (flag === "--check" || flag === "--list" || flag === "--ensure-started") {
      continue;
    }
    if (flag === "--no-start") {
      result.noStart = true;
      result.forwardArgs.push(flag);
      continue;
    }
    if (flag === "--app") {
      const value = takeValue();
      result.app = value;
      result.forwardArgs.push(flag, value);
      continue;
    }
    if (flag === "--instance") {
      const value = takeValue();
      result.instance = value;
      result.forwardArgs.push(flag, value);
      continue;
    }
    if (flag === "--start-timeout") {
      const raw = takeValue();
      const seconds = Number(raw);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new AapError("invalid_argument", "--start-timeout requires a positive number (seconds)");
      }
      result.startTimeoutSeconds = seconds;
      result.forwardArgs.push(flag, raw);
      continue;
    }
    if (flag === "--protocol") {
      const value = takeValue().toLowerCase();
      if (value !== "auto" && value !== "aap") {
        throw new AapError("invalid_argument", "--protocol must be 'auto' or 'aap' for native DSH bridge");
      }
      result.forwardArgs.push(flag, value);
      continue;
    }
    result.forwardArgs.push(arg);
  }
  return result;
}

async function readDshRegisteredApps(homeDir: string): Promise<DshRegisteredApp[]> {
  const appsDir = path.join(homeDir, "apps");
  let names: string[];
  try {
    names = await readdir(appsDir);
  } catch {
    return [];
  }
  const apps: DshRegisteredApp[] = [];
  for (const name of names) {
    if (!/^[a-f0-9]{24}\.json$/u.test(name)) continue;
    try {
      const raw = JSON.parse(await readFile(path.join(appsDir, name), "utf8")) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      if (typeof obj.id !== "string" || typeof obj.kind !== "string") continue;
      const launcherObj =
        obj.launcher && typeof obj.launcher === "object" && !Array.isArray(obj.launcher)
          ? (obj.launcher as Record<string, unknown>)
          : undefined;
      apps.push({
        id: obj.id,
        kind: obj.kind,
        ...(typeof obj.profileDirectory === "string" ? { profileDirectory: obj.profileDirectory } : {}),
        ...(typeof launcherObj?.runtime === "string" ? { runtime: launcherObj.runtime } : {}),
      });
    } catch {
      // Ignore malformed app entries.
    }
  }
  return apps;
}

async function resolveDshAppSelector(homeDir: string, selector: string): Promise<DshAppSelector> {
  const apps = await readDshRegisteredApps(homeDir);
  const matches = apps.filter((app) => app.id === selector || app.kind === selector);
  if (matches.length === 1) {
    return { selector, matchedApp: matches[0] };
  }
  return { selector };
}

function endpointMatchesApp(record: DshBridgeEndpointRecord, selector: DshAppSelector): boolean {
  const app = selector.matchedApp;
  if (app) {
    if (record.application?.id === app.id) return true;
    if (
      app.runtime
      && app.profileDirectory
      && record.launcher?.runtime === app.runtime
      && record.profile_directory === app.profileDirectory
    ) {
      return true;
    }
    return false;
  }
  return record.application?.id === selector.selector || record.application?.kind === selector.selector;
}

async function readDshStartupConfig(homeDir: string): Promise<DshStartupConfig> {
  try {
    const raw = JSON.parse(await readFile(path.join(homeDir, "startup.json"), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { enabled: true, timeoutSeconds: DEFAULT_STARTUP_TIMEOUT_SECONDS };
    }
    const obj = raw as Record<string, unknown>;
    const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
    const timeoutSeconds =
      typeof obj.timeoutSeconds === "number"
      && Number.isInteger(obj.timeoutSeconds)
      && obj.timeoutSeconds >= 1
      && obj.timeoutSeconds <= 600
        ? obj.timeoutSeconds
        : DEFAULT_STARTUP_TIMEOUT_SECONDS;
    const defaultApp = typeof obj.defaultApp === "string" && obj.defaultApp.trim() !== ""
      ? obj.defaultApp
      : undefined;
    return { enabled, timeoutSeconds, ...(defaultApp ? { defaultApp } : {}) };
  } catch {
    return { enabled: true, timeoutSeconds: DEFAULT_STARTUP_TIMEOUT_SECONDS };
  }
}

/** Resolves the outer `AgentProcess` startup timeout to accommodate DSH cold start + plugin boot. */
export async function resolveDshStartupTimeoutMs(
  homeDir: string,
  defaultMs: number,
  args?: readonly string[],
): Promise<number> {
  let parsed: ParsedDshBridgeArgs;
  try {
    parsed = parseDshBridgeArgs(args);
  } catch {
    return defaultMs;
  }
  const effectiveHome = parsed.home ?? homeDir;
  if (parsed.noStart || parsed.instance !== undefined) return defaultMs;
  const cfg = await readDshStartupConfig(effectiveHome);
  if (!cfg.enabled) return defaultMs;
  const timeoutSeconds = parsed.startTimeoutSeconds ?? cfg.timeoutSeconds;
  return Math.min(615_000, Math.max(defaultMs, (timeoutSeconds + 15) * 1000));
}

export function isDefaultLauncherCommand(
  command: string | undefined,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!command || command.trim() === "") return true;
  const trimmed = command.trim();
  const isWindows = platform === "win32";
  const normalize = (value: string): string => (isWindows ? value.toLowerCase() : value);
  if (normalize(trimmed) === "dsh-agent-bridge" || normalize(trimmed) === "dsh-agent-bridge.cmd") return true;
  const posixLauncher = path.resolve(homeDir, "bin", "dsh-agent-bridge");
  const winLauncher = path.resolve(homeDir, "bin", "dsh-agent-bridge.cmd");
  const resolved = path.resolve(trimmed);
  return normalize(resolved) === normalize(posixLauncher) || normalize(resolved) === normalize(winLauncher);
}

function parseDshLaunchInfo(raw: unknown): DshLaunchInfo | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.command !== "string" || obj.command.trim() === "") return null;
  if (!Array.isArray(obj.args) || !obj.args.every((arg): arg is string => typeof arg === "string")) return null;
  const env: Record<string, string> = {};
  if (obj.env !== undefined) {
    if (!obj.env || typeof obj.env !== "object" || Array.isArray(obj.env)) return null;
    for (const [k, v] of Object.entries(obj.env)) {
      if (typeof v !== "string") return null;
      env[k] = v;
    }
  }
  return { command: obj.command.trim(), args: obj.args, env };
}

export async function readDshLaunchInfo(homeDir: string): Promise<DshLaunchInfo | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(homeDir, "bin", "dsh-agent-bridge.json"), "utf8")) as unknown;
    return parseDshLaunchInfo(raw);
  } catch {
    return null;
  }
}

function probeDshBridgeVersion(
  command: string,
  scriptPath: string,
  launchEnv: Record<string, string>,
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<string | null> {
  return new Promise((resolve) => {
    const mergedEnv = { ...inheritedEnv(baseEnv), ...launchEnv };
    const resolved =
      platform === "win32"
        ? resolveWindowsSpawnCommand(command, [scriptPath, "--version"], { env: mergedEnv })
        : { command, args: [scriptPath, "--version"], windowsVerbatimArguments: false };
    // Without `ELECTRON_RUN_AS_NODE=1`, spawning a Windows GUI Electron binary (e.g. `DSH NEXT.exe`)
    // triggers `second-instance` and pulls a minimized desktop window back to the foreground.
    if (
      platform === "win32" &&
      mergedEnv.ELECTRON_RUN_AS_NODE !== "1" &&
      /\.exe$/iu.test(resolved.command) &&
      isWindowsGuiExecutable(resolved.command)
    ) {
      resolve(null);
      return;
    }
    try {
      execFile(
        resolved.command,
        resolved.args,
        {
          timeout: 3_000,
          env: mergedEnv,
          windowsHide: true,
          ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          const line = stdout.split(/\r?\n/u).find((l) => l.trim() !== "");
          resolve(line ? line.trim().slice(0, 120) : null);
        },
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Verifies whether `@agents-anywhere/dsh-agent-bridge` has genuinely been installed and run at least once
 * inside DSH:
 * 1. If a live AAP endpoint record exists under `<homeDir>/endpoints/*.json`, the plugin is actively running.
 * 2. Otherwise, `<homeDir>/bin/dsh-agent-bridge.json` must exist, match v1 schema, point to an existing
 *    plugin entrypoint file (`args[0]`), and reference a runnable runtime executable (`command`).
 * A stale leftover launcher script whose plugin or DSH runtime was deleted is rejected as not installed.
 */
export async function probeDshBridgeInstallation(
  options: ProbeDshBridgeOptions = {},
): Promise<DshBridgeInstallationProbe> {
  const env: NodeJS.ProcessEnv = options.agentEnv
    ? { ...(options.env ?? process.env), ...options.agentEnv }
    : (options.env ?? process.env);
  const platform = options.platform ?? process.platform;
  const homeDir = resolveEffectiveDshBridgeHome({
    ...(options.home ? { home: options.home } : {}),
    ...(options.args ? { args: options.args } : {}),
    env,
  });
  const binDir = path.join(homeDir, "bin");
  const defaultLauncher = path.join(binDir, platform === "win32" ? "dsh-agent-bridge.cmd" : "dsh-agent-bridge");
  const foundLauncher = await findExecutableAsync(["dsh-agent-bridge"], {
    folders: [binDir],
    env,
    platform,
    pathEnv: "",
    ...(options.dirCache ? { dirCache: options.dirCache } : {}),
  }).catch(() => undefined);

  const liveEndpoints = await readDshBridgeEndpoints(homeDir).catch(() => []);
  if (liveEndpoints.length > 0) {
    return {
      path: foundLauncher ?? defaultLauncher,
      version: liveEndpoints[0]?.bridge_version ?? null,
      reason: "live_endpoint",
    };
  }

  let rawText: string;
  try {
    rawText = await readFile(path.join(binDir, "dsh-agent-bridge.json"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { path: undefined, version: null, reason: "missing_proof" };
    }
    return { path: undefined, version: null, reason: "invalid_launch_info" };
  }

  let launchInfo: DshLaunchInfo | null = null;
  try {
    launchInfo = parseDshLaunchInfo(JSON.parse(rawText));
  } catch {
    launchInfo = null;
  }
  if (!launchInfo) {
    return { path: undefined, version: null, reason: "invalid_launch_info" };
  }

  const scriptPath = launchInfo.args[0]?.trim();
  if (!scriptPath) {
    return { path: undefined, version: null, reason: "invalid_launch_info" };
  }
  const scriptExists = await stat(scriptPath)
    .then((entry) => entry.isFile())
    .catch(() => false);
  if (!scriptExists) {
    return { path: undefined, version: null, reason: "missing_plugin_script" };
  }

  const resolvedCommand = await findExecutableAsync([launchInfo.command], {
    env,
    platform,
    ...(options.dirCache ? { dirCache: options.dirCache } : {}),
  }).catch(() => undefined);
  if (!resolvedCommand) {
    return { path: undefined, version: null, reason: "missing_runtime" };
  }

  const version =
    options.probeVersion === false
      ? null
      : await probeDshBridgeVersion(resolvedCommand, scriptPath, launchInfo.env, env, platform).catch(() => null);
  return {
    path: foundLauncher ?? defaultLauncher,
    version,
    reason: "valid_launch_info",
  };
}

function killChildWithGrace(child: ChildProcess, graceMs = DEFAULT_KILL_GRACE_MS): NodeJS.Timeout | undefined {
  if (child.exitCode !== null || child.signalCode !== null) return undefined;
  if (process.platform === "win32") {
    killChildProcessTree(child);
    return undefined;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    return undefined;
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited child.
      }
    }
  }, graceMs);
  forceTimer.unref?.();
  return forceTimer;
}

async function ensureDshStarted(
  homeDir: string,
  launchSpec: {
    command: string;
    args: string[];
    env: Record<string, string>;
  },
  options: {
    env?: NodeJS.ProcessEnv;
    forwardArgs?: readonly string[];
    killGraceMs?: number;
    signal?: AbortSignal;
    onStderr?: (line: string) => void;
    timeoutMs: number;
  },
): Promise<{ instanceId?: string }> {
  if (options.signal?.aborted) {
    throw new AapError("cancelled", "DSH connection cancelled");
  }

  return await new Promise<{ instanceId?: string }>((resolve, reject) => {
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let rl: readline.Interface | undefined;
    let abortReason: "cancelled" | "timeout" | null = null;
    let child: ChildProcess;

    const clearTimeoutAndSignal = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const clearForceKill = () => {
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = undefined;
      }
    };

    const closeReadline = () => {
      rl?.close();
      rl = undefined;
    };

    const fail = (err: AapError) => {
      if (settled) return;
      settled = true;
      clearTimeoutAndSignal();
      closeReadline();
      reject(err);
    };

    const onAbort = () => {
      if (settled || abortReason !== null) return;
      abortReason = "cancelled";
      forceKillTimer = killChildWithGrace(child, options.killGraceMs);
      fail(new AapError("cancelled", "DSH connection cancelled"));
    };

    try {
      const childEnv = { ...(options.env ?? process.env), ...launchSpec.env };
      const spawnCmd = resolveSpawnCommand(
        launchSpec.command,
        [...launchSpec.args, ...(options.forwardArgs ?? []), "--home", homeDir, "--ensure-started"],
        childEnv,
      );
      child = spawn(spawnCmd.file, spawnCmd.args, {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        ...(spawnCmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      fail(new AapError("internal", `Failed to auto-start DSH: ${errorMessage(err)}`));
      return;
    }

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
      if (options.signal.aborted) {
        onAbort();
        return;
      }
    }

    timeoutTimer = setTimeout(() => {
      if (settled || abortReason !== null) return;
      abortReason = "timeout";
      forceKillTimer = killChildWithGrace(child, options.killGraceMs);
      fail(new AapError("internal", `DSH did not finish starting within ${Math.round(options.timeoutMs / 1000)}s`));
    }, options.timeoutMs);
    timeoutTimer.unref?.();

    let stdoutBytes = 0;
    const stdoutChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes >= MAX_ENSURE_STDOUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_ENSURE_STDOUT_BYTES - stdoutBytes);
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });

    const stderrLines: string[] = [];
    if (child.stderr) {
      rl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
      rl.on("line", (line) => {
        options.onStderr?.(line);
        const trimmed = line.trim();
        if (trimmed) {
          stderrLines.push(trimmed);
          if (stderrLines.length > 20) stderrLines.shift();
        }
      });
    }

    child.once("error", (err) => {
      clearForceKill();
      if (abortReason === "cancelled") {
        fail(new AapError("cancelled", "DSH connection cancelled"));
        return;
      }
      fail(new AapError("internal", `Failed to auto-start DSH: ${errorMessage(err)}`));
    });

    child.once("close", (code, signal) => {
      clearForceKill();
      closeReadline();
      if (settled) {
        clearTimeoutAndSignal();
        return;
      }
      if (abortReason === "cancelled") {
        fail(new AapError("cancelled", "DSH connection cancelled"));
        return;
      }
      if (abortReason === "timeout") {
        fail(new AapError("internal", `DSH did not finish starting within ${Math.round(options.timeoutMs / 1000)}s`));
        return;
      }
      if (code === 0) {
        let instanceId: string | undefined;
        try {
          const text = Buffer.concat(stdoutChunks).toString("utf8").trim();
          if (text) {
            const parsed = JSON.parse(text) as { instanceId?: unknown };
            if (typeof parsed.instanceId === "string" && parsed.instanceId.trim() !== "") {
              instanceId = parsed.instanceId;
            }
          }
        } catch {
          // Non-JSON stdout still leaves fresh endpoint discovery on disk.
        }
        settled = true;
        clearTimeoutAndSignal();
        resolve(instanceId ? { instanceId } : {});
        return;
      }
      const joinedStderr = stderrLines.join("\n");
      if (/未知选项 --ensure-started|Unknown option --ensure-started/u.test(joinedStderr)) {
        fail(
          new AapError(
            "internal",
            "No running DSH instance found. Start DSH Desktop or update @agents-anywhere/dsh-agent-bridge to support automatic startup.",
          ),
        );
        return;
      }
      const lastLine = stderrLines.at(-1)?.replace(/^dsh-agent-bridge:\s*/u, "") ?? "";
      fail(
        new AapError(
          "internal",
          lastLine || `Failed to auto-start DSH (${signal ? `signal ${signal}` : `exit ${code ?? "?"}`})`,
        ),
      );
    });
  });
}

function sortEndpointsForConnect(
  records: DshBridgeEndpointRecord[],
  preferredInstanceId?: string,
  defaultAppId?: string,
): DshBridgeEndpointRecord[] {
  const rank = (record: DshBridgeEndpointRecord): number => {
    if (preferredInstanceId && record.instance_id === preferredInstanceId) return 0;
    if (defaultAppId && record.application?.id === defaultAppId) return 1;
    return 2;
  };
  return [...records].sort((a, b) => {
    const rankDiff = rank(a) - rank(b);
    if (rankDiff !== 0) return rankDiff;
    return (Date.parse(b.started_at) || 0) - (Date.parse(a.started_at) || 0);
  });
}

async function connectToEndpoints(
  records: DshBridgeEndpointRecord[],
  timeoutMs: number,
  options: {
    preferredInstanceId?: string;
    defaultAppId?: string;
    instanceFilter?: string;
    appSelector?: DshAppSelector;
    signal?: AbortSignal;
  } = {},
): Promise<{ connection: DshBridgeConnection } | { matched: false } | { lastError: string }> {
  let filtered = records;
  if (options.instanceFilter) {
    const prefix = options.instanceFilter;
    filtered = filtered.filter((r) => r.instance_id === prefix || r.instance_id.startsWith(prefix));
  }
  if (options.appSelector) {
    const appSelector = options.appSelector;
    filtered = filtered.filter((r) => endpointMatchesApp(r, appSelector));
  }
  if (filtered.length === 0) return { matched: false };

  const ordered = sortEndpointsForConnect(filtered, options.preferredInstanceId, options.defaultAppId);
  const signal = options.signal;
  let lastError = "unknown error";
  for (const record of ordered) {
    if (signal?.aborted) {
      throw new AapError("cancelled", "DSH connection cancelled");
    }
    let mesh: Mesh | undefined;
    let client: AapClient | undefined;
    try {
      mesh = await Mesh.connect(new Router(record.router_url), {
        token: record.token,
        retry: false,
        reconnect: { enabled: false },
      });
      client = connectMeshCall(mesh, { instance: record.instance_id });
      const callTimeoutSignal = AbortSignal.timeout(timeoutMs);
      const effectiveSignal = signal
        ? AbortSignal.any([signal, callTimeoutSignal])
        : callTimeoutSignal;
      await client.getAgents({ signal: effectiveSignal });
      if (signal?.aborted) {
        await client.close().catch(() => undefined);
        await mesh.close().catch(() => undefined);
        throw new AapError("cancelled", "DSH connection cancelled");
      }

      let closed = false;
      let transportClosed = false;
      let exitReason: string | null = null;
      const exitCallbacks = new Set<(reason: string) => void>();
      const watchAc = new AbortController();
      const activeClient = client;
      const activeMesh = mesh;

      const closeTransport = async (): Promise<void> => {
        if (transportClosed) return;
        transportClosed = true;
        await activeClient.close().catch(() => undefined);
        await activeMesh.close().catch(() => undefined);
      };

      let pidTimer: NodeJS.Timeout | undefined;
      const fireExit = (reason: string): void => {
        if (closed || exitReason !== null) return;
        exitReason = reason;
        if (pidTimer) {
          clearInterval(pidTimer);
          pidTimer = undefined;
        }
        watchAc.abort();
        void closeTransport();
        for (const cb of [...exitCallbacks]) {
          try {
            cb(reason);
          } catch {
            // Listener failures must not propagate into the liveness watcher.
          }
        }
      };

      void (async () => {
        try {
          for await (const _ of activeClient.watchAgents({ signal: watchAc.signal })) {
            // Keep the long-lived stream open purely as a connection liveness signal.
          }
          if (!closed && !watchAc.signal.aborted) {
            fireExit("DSH local MeshCall Router disconnected");
          }
        } catch {
          if (!closed && !watchAc.signal.aborted) {
            fireExit("DSH local MeshCall Router disconnected");
          }
        }
      })();

      pidTimer = setInterval(() => {
        if (!processAlive(record.pid)) {
          fireExit(`DSH process (pid ${record.pid}) exited`);
        }
      }, PID_WATCH_INTERVAL_MS);
      pidTimer.unref?.();

      return {
        connection: {
          client: activeClient,
          instanceId: record.instance_id,
          pid: record.pid,
          close: async () => {
            closed = true;
            if (pidTimer) {
              clearInterval(pidTimer);
              pidTimer = undefined;
            }
            watchAc.abort();
            await closeTransport();
          },
          onExit: (cb) => {
            const reason: string | null = exitReason;
            if (reason !== null) {
              queueMicrotask(() => cb(reason));
              return () => undefined;
            }
            exitCallbacks.add(cb);
            return () => {
              exitCallbacks.delete(cb);
            };
          },
        },
      };
    } catch (err) {
      await client?.close().catch(() => undefined);
      await mesh?.close().catch(() => undefined);
      if (signal?.aborted) {
        throw new AapError("cancelled", "DSH connection cancelled");
      }
      lastError = errorMessage(err);
    }
  }
  return { lastError };
}

/**
 * Connects to a running DSH instance over its local `meshcall-router`, or auto-starts DSH via
 * the plugin launcher when configured and no live instance is reachable.
 */
export async function connectDshBridge(options: ConnectDshBridgeOptions = {}): Promise<DshBridgeConnection> {
  if (options.signal?.aborted) {
    throw new AapError("cancelled", "DSH connection cancelled");
  }
  const parsed = parseDshBridgeArgs(options.args);
  const homeDir = resolveEffectiveDshBridgeHome({
    ...(options.home ? { home: options.home } : {}),
    ...(options.args ? { args: options.args } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const [startupConfig, candidates, appSelector] = await Promise.all([
    readDshStartupConfig(homeDir),
    readDshBridgeEndpoints(homeDir),
    parsed.app ? resolveDshAppSelector(homeDir, parsed.app) : Promise.resolve(undefined),
  ]);

  let firstError: string | undefined;
  if (candidates.length > 0) {
    const attempt = await connectToEndpoints(candidates, timeoutMs, {
      defaultAppId: startupConfig.defaultApp,
      ...(parsed.instance ? { instanceFilter: parsed.instance } : {}),
      ...(appSelector ? { appSelector } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if ("connection" in attempt) return attempt.connection;
    if ("lastError" in attempt) firstError = attempt.lastError;
  }

  if (parsed.instance !== undefined) {
    if (firstError !== undefined) {
      throw new AapError("internal", `Could not connect to DSH: ${firstError}`);
    }
    throw new AapError("internal", `No running DSH instance matching '${parsed.instance}' found.`);
  }

  const mayAutoStart = options.autoStart !== false && !parsed.noStart && startupConfig.enabled;
  if (mayAutoStart) {
    const customCommand = !isDefaultLauncherCommand(options.command, homeDir)
      ? options.command!.trim()
      : undefined;
    const launchSpec = customCommand
      ? { command: customCommand, args: [] as string[], env: {} as Record<string, string> }
      : await readDshLaunchInfo(homeDir);
    if (launchSpec) {
      const startTimeoutSeconds = parsed.startTimeoutSeconds ?? startupConfig.timeoutSeconds;
      const ensured = await ensureDshStarted(homeDir, launchSpec, {
        env: options.env,
        forwardArgs: parsed.forwardArgs,
        ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
        signal: options.signal,
        onStderr: options.onStderr,
        timeoutMs: (startTimeoutSeconds + 10) * 1000,
      });
      const freshCandidates = await readDshBridgeEndpoints(homeDir);
      if (freshCandidates.length > 0) {
        const attempt = await connectToEndpoints(freshCandidates, timeoutMs, {
          ...(ensured.instanceId ? { preferredInstanceId: ensured.instanceId } : {}),
          defaultAppId: startupConfig.defaultApp,
          ...(appSelector ? { appSelector } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if ("connection" in attempt) return attempt.connection;
        if ("lastError" in attempt) firstError = attempt.lastError;
      }
    }
  }

  if (firstError !== undefined) {
    throw new AapError("internal", `Could not connect to DSH: ${firstError}`);
  }
  throw new AapError(
    "internal",
    "No running DSH instance found. Start DSH Desktop with @agents-anywhere/dsh-agent-bridge enabled.",
  );
}

/** True when an older AAP server (e.g. legacy `dsh-agent-bridge` or stdio child) does not implement an optional method. */
export function isUnknownAapMethodError(err: unknown): boolean {
  if (err instanceof MeshCallError && err.code === ErrorCode.METHOD_NOT_FOUND) {
    return true;
  }
  if (err instanceof AapError) {
    if (err.code === "unsupported_capability") return true;
    if (err.details?.mesh_code === ErrorCode.METHOD_NOT_FOUND) return true;
    if (/unknown (?:unary |stream )?method/i.test(err.message)) return true;
  }
  return false;
}

/** Resolves when `signal` aborts (or immediately if already aborted). Keeps fallback watch streams alive until cancelled. */
export function waitForAbort(signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise<void>(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** First-party native AAP adapter for DSH, mirroring `AgyAgentAdapter` / `ClaudeAgentAdapter` / `CodexAdapter`. */
export class DshAgentAdapter implements AapHandler {
  readonly instanceId: string;
  readonly pid: number;
  private readonly conn: DshBridgeConnection;
  private readonly offExit: (() => void) | undefined;

  private constructor(conn: DshBridgeConnection, offExit?: () => void) {
    this.conn = conn;
    this.instanceId = conn.instanceId;
    this.pid = conn.pid;
    this.offExit = offExit;
  }

  static async connect(options: DshAdapterOptions = {}): Promise<DshAgentAdapter> {
    const env = options.env;
    const conn = await connectDshBridge({
      ...options,
      home: resolveEffectiveDshBridgeHome({
        ...(options.home ? { home: options.home } : {}),
        ...(options.args ? { args: options.args } : {}),
        ...(env ? { env } : {}),
      }),
    });
    const offExit = options.onExit ? conn.onExit(options.onExit) : undefined;
    return new DshAgentAdapter(conn, offExit);
  }

  async close(): Promise<void> {
    this.offExit?.();
    await this.conn.close();
  }

  getAgents: AapHandler["getAgents"] = (_p, ctx) => this.conn.client.getAgents(ctx);
  watchAgents: AapHandler["watchAgents"] = (_p, ctx) => this.conn.client.watchAgents(ctx);
  authenticate: AapHandler["authenticate"] = (p, ctx) => this.conn.client.authenticate(p, ctx);
  inspectContext: AapHandler["inspectContext"] = (p, ctx) => this.conn.client.inspectContext(p, ctx);
  getSessions: AapHandler["getSessions"] = (p, ctx) => this.conn.client.getSessions(p, ctx);
  watchSessions: AapHandler["watchSessions"] = (p, ctx) => this.conn.client.watchSessions(p, ctx);
  getSession: AapHandler["getSession"] = (p, ctx) => this.conn.client.getSession(p.session_id, ctx);
  createSession: AapHandler["createSession"] = (p, ctx) => this.conn.client.createSession(p, ctx);
  renameSession: AapHandler["renameSession"] = (p, ctx) => this.conn.client.renameSession(p.session_id, p.title, ctx);
  deleteSession: AapHandler["deleteSession"] = (p, ctx) => this.conn.client.deleteSession(p.session_id, ctx);
  forkSession: AapHandler["forkSession"] = (p, ctx) => this.conn.client.forkSession(p, ctx);
  rewindSession: AapHandler["rewindSession"] = (p, ctx) => this.conn.client.rewindSession(p, ctx);
  runSessionAction: AapHandler["runSessionAction"] = (p, ctx) => this.conn.client.runSessionAction(p, ctx);
  getSnapshot: AapHandler["getSnapshot"] = (p, ctx) => this.conn.client.getSnapshot(p, ctx);
  getTimeline: AapHandler["getTimeline"] = (p, ctx) => this.conn.client.getTimeline(p, ctx);
  watchSession: AapHandler["watchSession"] = (p, ctx) => this.conn.client.watchSession(p, ctx);
  send: AapHandler["send"] = (p, ctx) => this.conn.client.send(p, ctx);
  cancelQueued: AapHandler["cancelQueued"] = (p, ctx) => this.conn.client.cancelQueued(p.session_id, p.queue_id, ctx);
  promoteQueued: AapHandler["promoteQueued"] = (p, ctx) => this.conn.client.promoteQueued(p, ctx);
  interrupt: AapHandler["interrupt"] = (p, ctx) => this.conn.client.interrupt(p.session_id, p.slot_id, ctx);
  setSelections: AapHandler["setSelections"] = (p, ctx) => this.conn.client.setSelections(p.session_id, p.values, ctx);
  runCommand: AapHandler["runCommand"] = (p, ctx) => this.conn.client.runCommand(p, ctx);
  interact: AapHandler["interact"] = (p, ctx) => this.conn.client.interact(p, ctx);
  getCommands: AapHandler["getCommands"] = async (p, ctx) => {
    try {
      return await this.conn.client.getCommands(p.session_id, ctx);
    } catch (err) {
      if (!isUnknownAapMethodError(err)) {
        throw err;
      }
      const { session } = await this.conn.client.getSession(p.session_id, ctx);
      return { commands: session.commands };
    }
  };
  getSlots: AapHandler["getSlots"] = async (p, ctx) => {
    try {
      return await this.conn.client.getSlots(p, ctx);
    } catch (err) {
      if (!isUnknownAapMethodError(err)) {
        throw err;
      }
      const snap = await this.conn.client.getSnapshot({ session_id: p.session_id, max_turns: 1 }, ctx);
      const kindSet = p.kinds ? new Set(p.kinds) : null;
      return { slots: kindSet ? snap.slots.filter((s) => kindSet.has(s.kind)) : snap.slots };
    }
  };
  watchSlots: AapHandler["watchSlots"] = async function* (this: DshAgentAdapter, p, ctx) {
    try {
      for await (const ev of this.conn.client.watchSlots(p, ctx)) {
        yield ev;
      }
    } catch (err) {
      if (!isUnknownAapMethodError(err)) {
        throw err;
      }
      const { slots } = await this.getSlots(p, ctx);
      if (ctx.signal?.aborted) return;
      yield { type: "slots_snapshot", slots };
      // Legacy DSH bridge has no `watch_slots`: keep the stream open until either the caller
      // aborts or the DSH connection closes so clients do not treat EOF as a disconnect loop.
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) {
          resolve();
          return;
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          ctx.signal?.removeEventListener("abort", done);
          offExit();
          resolve();
        };
        const offExit = this.conn.onExit(done);
        ctx.signal?.addEventListener("abort", done, { once: true });
      });
    }
  };
  getSlot: AapHandler["getSlot"] = (p, ctx) => this.conn.client.getSlot(p, ctx);
  watchSlot: AapHandler["watchSlot"] = (p, ctx) => this.conn.client.watchSlot(p, ctx);
}
