/**
 * Linux backend of `anywhere-cli service`: a systemd **system** unit with `User=<installing user>`, started at boot by
 * `multi-user.target` the same way distro daemons such as sshd are — no login, linger or polkit involved.
 *
 * The command runs as the user; only the steps that touch `/etc/systemd/system` or `systemctl` go through one `sudo`
 * invocation (one password prompt). All process, clock and Connector-lock access goes through `LinuxServiceDeps`.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { writeAtomicFileSync } from "../../common/paths.js";
import { defaultIsPidAlive, readLocalAdminDiscovery, readLockFile } from "../../storage/lock.js";
import {
  LOCK_CONFLICT_EXIT_CODE,
  SYSTEM_UNIT_DIR,
  captureServiceEnvironment,
  parseKeyValueLines,
  renderSystemdUnit,
  serviceUnitName,
} from "./systemd-unit.js";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ExecRunner = (file: string, args: readonly string[]) => Promise<ExecResult>;

/** A root-only step; a batch of them runs as one `sudo` call so the user types the password once. */
export type PrivilegedStep =
  | { kind: "install-file"; src: string; dest: string }
  | { kind: "remove-file"; path: string }
  | { kind: "systemctl"; args: string[]; optional?: boolean };

export type PrivilegedRunner = (steps: readonly PrivilegedStep[]) => Promise<ExecResult>;

export type ServiceErrorCode =
  | "unsupported_platform"
  | "systemd_unavailable"
  | "invalid_runtime"
  | "run_as_root"
  | "sudo_unavailable"
  | "sudo_failed"
  | "already_running"
  | "not_installed"
  | "start_failed";

export class ServiceError extends Error {
  readonly code: ServiceErrorCode;
  readonly hint: string | undefined;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: ServiceErrorCode, message: string, options: { hint?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = "ServiceError";
    this.code = code;
    this.hint = options.hint;
    this.details = options.details;
  }
}

export interface LinuxServiceDeps {
  run: ExecRunner;
  runPrivileged: PrivilegedRunner;
  env: NodeJS.ProcessEnv;
  uid: number;
  homeDir: string;
  username: string;
  /** Overridable for tests; `/etc/systemd/system` in production. */
  unitDir: string;
  /** `sd_booted()`: systemd is PID 1. */
  isSystemdBooted: () => boolean;
  /** PID of a live Connector holding `dataDir`, or null. */
  livePid: (dataDir: string) => number | null;
  /** PID announced in `local-admin.json` (written once the Connector is ready), or null. */
  readyPid: (dataDir: string) => number | null;
  /** Gracefully stops a live Connector on `dataDir` (same path as `serve --replace`). */
  stopRunningInstance: (dataDir: string) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Ready timeout for `install` / `start` / `restart`. */
  readyTimeoutMs?: number;
}

export interface LinuxServiceRuntime {
  execPath: string;
  entryPath: string;
  /** True when the runtime is Electron running as Node (Desktop-bundled Connector). */
  electronRunAsNode: boolean;
}

export interface ServiceState {
  v: 1;
  backend: "systemd-system";
  unit: string;
  unit_path: string;
  user: string;
  exec_path: string;
  entry_path: string;
  connector_version: string;
  installed_at: string;
}

export interface ServiceStatus {
  platform: "linux";
  backend: "systemd-system";
  unit: string;
  unit_path: string;
  user: string;
  installed: boolean;
  /** Starts at boot (before anyone logs in). */
  enabled: boolean;
  active_state: string;
  sub_state: string;
  main_pid: number | null;
  /** PID of the live Connector for this data dir, whoever started it. */
  connector_pid: number | null;
  /** The live Connector is the one systemd runs. */
  connector_is_service: boolean;
  exec_path: string | null;
  entry_path: string | null;
  /** Paths recorded at install time no longer exist (e.g. nvm/fnm removed that Node version). */
  stale_runtime: boolean;
  logs_command: string;
}

export interface InstallResult {
  status: ServiceStatus;
  replaced_pid: number | null;
}

export interface UninstallResult {
  removed: boolean;
}

const STATE_FILE = "service.json";
const DEFAULT_READY_TIMEOUT_MS = 20_000;

export function defaultExecRunner(): ExecRunner {
  return (file, args) =>
    new Promise((resolve) => {
      execFile(file, [...args], { timeout: 30_000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 127) : 0;
        resolve({ code, stdout: stdout ?? "", stderr: stderr ?? (err ? err.message : "") });
      });
    });
}

/**
 * Compiles privileged steps into one `sudo /bin/sh -c` script. Every path is passed as a positional argument, never
 * spliced into the script text, so no quoting is involved.
 */
export function compilePrivilegedScript(steps: readonly PrivilegedStep[]): { script: string; args: string[] } {
  const args: string[] = [];
  const ref = (value: string) => {
    args.push(value);
    return `"\${${args.length}}"`;
  };
  const lines = ["set -e"];
  for (const step of steps) {
    if (step.kind === "install-file") {
      lines.push(`install -m 0644 -o root -g root ${ref(step.src)} ${ref(step.dest)}`);
    } else if (step.kind === "remove-file") {
      lines.push(`rm -f ${ref(step.path)}`);
    } else {
      const cmd = `systemctl ${step.args.map(ref).join(" ")}`;
      lines.push(step.optional ? `${cmd} || true` : cmd);
    }
  }
  return { script: lines.join("\n"), args };
}

/**
 * Runs privileged steps through `sudo`. Interactive callers let sudo prompt on the terminal (it reads the password from
 * the TTY, so stdout/stderr can still be captured); non-interactive callers use `sudo -n` and fail fast instead of hanging.
 */
export function defaultPrivilegedRunner(options: { interactive: boolean; announce?: () => void }): PrivilegedRunner {
  return (steps) => {
    const { script, args } = compilePrivilegedScript(steps);
    const sudoArgs = [...(options.interactive ? [] : ["-n"]), "--", "/bin/sh", "-c", script, "sh", ...args];
    options.announce?.();
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      const child = spawn("sudo", sudoArgs, { stdio: [options.interactive ? "inherit" : "ignore", "pipe", "pipe"] });
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (err: NodeJS.ErrnoException) => {
        resolve({ code: err.code === "ENOENT" ? 127 : 1, stdout, stderr: err.message });
      });
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  };
}

export function defaultLinuxServiceDeps(
  env: NodeJS.ProcessEnv,
  stopRunningInstance: (dataDir: string) => Promise<unknown>,
  privileged: { interactive: boolean; announce?: () => void },
): LinuxServiceDeps {
  const info = os.userInfo();
  return {
    run: defaultExecRunner(),
    runPrivileged: defaultPrivilegedRunner(privileged),
    env,
    uid: info.uid,
    homeDir: os.homedir(),
    username: info.username,
    unitDir: SYSTEM_UNIT_DIR,
    isSystemdBooted: () => existsSync("/run/systemd/system"),
    livePid: (dataDir) => {
      const lock = readLockFile(dataDir);
      return lock && defaultIsPidAlive(lock.pid) ? lock.pid : null;
    },
    readyPid: (dataDir) => readLocalAdminDiscovery(dataDir)?.pid ?? null,
    stopRunningInstance,
    sleep: (ms) => delay(ms),
    now: () => Date.now(),
  };
}

/** Rejects runtimes whose path will not survive (AppImage mounts, temp dirs). */
export function validateServiceRuntime(runtime: LinuxServiceRuntime): void {
  for (const [label, p] of [
    ["Node runtime", runtime.execPath],
    ["Connector entry", runtime.entryPath],
  ] as const) {
    if (/^\/tmp\/\.mount_/u.test(p)) {
      throw new ServiceError(
        "invalid_runtime",
        `${label} lives inside a temporary AppImage mount (${p}) that disappears when the app exits`,
        { hint: "Install the CLI with `npm install -g anywhere-cli` and run `anywhere-cli service install` from it." },
      );
    }
    if (!path.isAbsolute(p) || !existsSync(p)) {
      throw new ServiceError("invalid_runtime", `${label} not found: ${p}`);
    }
  }
}

export class LinuxServiceManager {
  readonly #deps: LinuxServiceDeps;
  readonly #dataDir: string;
  readonly #version: string;

  constructor(deps: LinuxServiceDeps, dataDir: string, connectorVersion: string) {
    this.#deps = deps;
    this.#dataDir = dataDir;
    this.#version = connectorVersion;
  }

  get unit(): string {
    return serviceUnitName(this.#deps.username);
  }

  get unitPath(): string {
    return path.join(this.#deps.unitDir, this.unit);
  }

  get logsCommand(): string {
    return `journalctl -u ${this.unit} -e`;
  }

  async install(runtime: LinuxServiceRuntime, options: { replace: boolean }): Promise<InstallResult> {
    this.#preflight();
    validateServiceRuntime(runtime);

    const servicePid = (await this.#show()).main_pid;
    let replacedPid: number | null = null;
    const livePid = this.#deps.livePid(this.#dataDir);
    if (livePid !== null && livePid !== servicePid) {
      if (!options.replace) {
        throw new ServiceError(
          "already_running",
          `A Connector (PID ${livePid}) is already running for ${this.#dataDir} outside the service`,
          {
            hint: "Stop it first (`anywhere-cli stop`, or quit Agents Anywhere Desktop), or pass --replace to hand it over to the service.",
            details: { pid: livePid, data_dir: this.#dataDir },
          },
        );
      }
      await this.#deps.stopRunningInstance(this.#dataDir);
      replacedPid = livePid;
    }

    const environment = captureServiceEnvironment(this.#deps.env, runtime.execPath);
    if (runtime.electronRunAsNode) environment.ELECTRON_RUN_AS_NODE = "1";
    const unit = renderSystemdUnit({
      user: this.#deps.username,
      homeDir: this.#deps.homeDir,
      execPath: runtime.execPath,
      entryPath: runtime.entryPath,
      dataDir: this.#dataDir,
      environment,
    });

    // Stage the unit in a private temp dir; `install` copies it into place as root:root 0644.
    const stagingDir = mkdtempSync(path.join(os.tmpdir(), "aa-service-"));
    const staged = path.join(stagingDir, this.unit);
    try {
      writeFileSync(staged, unit, { mode: 0o644 });
      await this.#privileged([
        { kind: "install-file", src: staged, dest: this.unitPath },
        { kind: "systemctl", args: ["daemon-reload"] },
        { kind: "systemctl", args: ["enable", this.unit] },
        // `restart` starts a stopped unit and picks up a rewritten unit for a running one.
        { kind: "systemctl", args: ["restart", this.unit] },
      ]);
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }

    this.#writeState({
      v: 1,
      backend: "systemd-system",
      unit: this.unit,
      unit_path: this.unitPath,
      user: this.#deps.username,
      exec_path: runtime.execPath,
      entry_path: runtime.entryPath,
      connector_version: this.#version,
      installed_at: new Date(this.#deps.now()).toISOString(),
    });

    const status = await this.#waitReady();
    return { status, replaced_pid: replacedPid };
  }

  async uninstall(): Promise<UninstallResult> {
    this.#preflight();
    const existed = existsSync(this.unitPath);
    if (existed) {
      await this.#privileged([
        // An already-stopped or half-removed unit makes these fail; removal must still go through.
        { kind: "systemctl", args: ["disable", "--now", this.unit], optional: true },
        { kind: "remove-file", path: this.unitPath },
        { kind: "systemctl", args: ["daemon-reload"] },
        { kind: "systemctl", args: ["reset-failed", this.unit], optional: true },
      ]);
    }
    rmSync(this.#statePath(), { force: true });
    return { removed: existed };
  }

  async status(): Promise<ServiceStatus> {
    this.#requireSystemd();
    const shown = await this.#show();
    const state = this.#readState();
    const connectorPid = this.#deps.livePid(this.#dataDir);
    const installed = existsSync(this.unitPath);
    const execPath = installed ? (state?.exec_path ?? null) : null;
    const entryPath = installed ? (state?.entry_path ?? null) : null;
    return {
      platform: "linux",
      backend: "systemd-system",
      unit: this.unit,
      unit_path: this.unitPath,
      user: this.#deps.username,
      installed,
      enabled: shown.unit_file_state === "enabled",
      active_state: shown.active_state,
      sub_state: shown.sub_state,
      main_pid: shown.main_pid,
      connector_pid: connectorPid,
      connector_is_service: connectorPid !== null && connectorPid === shown.main_pid,
      exec_path: execPath,
      entry_path: entryPath,
      stale_runtime: Boolean((execPath && !existsSync(execPath)) || (entryPath && !existsSync(entryPath))),
      logs_command: this.logsCommand,
    };
  }

  async control(action: "start" | "stop" | "restart"): Promise<ServiceStatus> {
    this.#preflight();
    const current = await this.status();
    if (!current.installed) {
      throw new ServiceError("not_installed", "The Connector service is not installed", {
        hint: "Run `anywhere-cli service install` first.",
      });
    }
    if (action !== "stop") {
      const livePid = this.#deps.livePid(this.#dataDir);
      if (livePid !== null && livePid !== current.main_pid) {
        throw new ServiceError(
          "already_running",
          `A Connector (PID ${livePid}) is already running for ${this.#dataDir} outside the service`,
          { hint: "Stop it first with `anywhere-cli stop`.", details: { pid: livePid, data_dir: this.#dataDir } },
        );
      }
    }
    await this.#privileged([{ kind: "systemctl", args: [action, this.unit] }]);
    return action === "stop" ? this.status() : this.#waitReady();
  }

  /** Checks shared by every command that changes the service. */
  #preflight(): void {
    if (this.#deps.uid === 0) {
      throw new ServiceError("run_as_root", "Run this command as the user who should own the Connector, without sudo", {
        hint:
          "The service runs as whoever installs it, using that user's agents and files. It asks for the administrator password itself when needed.",
      });
    }
    this.#requireSystemd();
  }

  #requireSystemd(): void {
    if (!this.#deps.isSystemdBooted()) {
      throw new ServiceError("systemd_unavailable", "This system is not running systemd", {
        hint: "Keep `anywhere-cli serve` running with your init system, tmux or screen instead.",
      });
    }
  }

  async #privileged(steps: PrivilegedStep[]): Promise<void> {
    const res = await this.#deps.runPrivileged(steps);
    if (res.code === 0) return;
    const output = (res.stderr || res.stdout).trim();
    // `defaultPrivilegedRunner` reports a missing sudo binary as the spawn error itself.
    if (/spawn sudo ENOENT/u.test(output)) {
      throw new ServiceError("sudo_unavailable", "Administrator access is needed, but `sudo` is not installed", {
        hint: "Install sudo as root (for example `su -c 'apt install sudo'`), then try again.",
      });
    }
    const passwordNeeded = /a password is required|a terminal is required/iu.test(output);
    throw new ServiceError(
      "sudo_failed",
      passwordNeeded
        ? "Administrator access is needed to change the system service"
        : `Could not change the system service: ${output || `exit code ${res.code}`}`,
      {
        hint: passwordNeeded
          ? "Run the command in a terminal so sudo can ask for your password, or run `sudo -v` first."
          : /not in the sudoers|not allowed to run sudo/iu.test(output)
            ? "Ask an administrator to give this user sudo access, or to run the command for you."
            : `See logs with \`${this.logsCommand}\`.`,
      },
    );
  }

  async #show(): Promise<{
    active_state: string;
    sub_state: string;
    main_pid: number | null;
    unit_file_state: string;
    exec_main_status: number | null;
  }> {
    const res = await this.#deps.run("systemctl", [
      "show",
      this.unit,
      "-p",
      "ActiveState",
      "-p",
      "SubState",
      "-p",
      "MainPID",
      "-p",
      "UnitFileState",
      "-p",
      "ExecMainStatus",
    ]);
    const kv = res.code === 0 ? parseKeyValueLines(res.stdout) : {};
    const pid = Number(kv.MainPID);
    const exitStatus = Number(kv.ExecMainStatus);
    return {
      active_state: kv.ActiveState || "unknown",
      sub_state: kv.SubState || "unknown",
      main_pid: Number.isInteger(pid) && pid > 0 ? pid : null,
      unit_file_state: kv.UnitFileState || "unknown",
      exec_main_status: Number.isInteger(exitStatus) && kv.ExecMainStatus !== "" ? exitStatus : null,
    };
  }

  /** Waits until systemd's main PID is the ready Connector announced in `local-admin.json`. */
  async #waitReady(): Promise<ServiceStatus> {
    const deadline = this.#deps.now() + (this.#deps.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    for (;;) {
      const shown = await this.#show();
      // Right after a successful `systemctl restart`, "inactive" means the process already exited, and
      // "auto-restart" means it crashed and systemd is about to retry: both are start failures worth reporting now.
      if (shown.active_state === "failed" || shown.active_state === "inactive" || shown.sub_state === "auto-restart") {
        throw await this.#startFailure(shown.exec_main_status);
      }
      if (shown.active_state === "active" && shown.main_pid !== null && this.#deps.readyPid(this.#dataDir) === shown.main_pid) {
        return this.status();
      }
      if (this.#deps.now() >= deadline) {
        throw await this.#startFailure(null, true);
      }
      await this.#deps.sleep(250);
    }
  }

  async #startFailure(exitStatus: number | null, timedOut = false): Promise<ServiceError> {
    // Readable without sudo for members of `adm` / `systemd-journal` (the first user on Ubuntu/Debian); best effort.
    const journal = await this.#deps.run("journalctl", ["-u", this.unit, "-n", "20", "--no-pager", "-o", "cat"]);
    const recentLogs = journal.code === 0 ? journal.stdout.trim() : "";
    const conflict = exitStatus === LOCK_CONFLICT_EXIT_CODE;
    return new ServiceError(
      "start_failed",
      timedOut
        ? "The Connector service did not become ready in time"
        : conflict
          ? "The Connector service exited because another Connector already uses this data directory"
          : `The Connector service failed to start${exitStatus !== null ? ` (exit code ${exitStatus})` : ""}`,
      {
        hint: conflict
          ? "Stop the other Connector with `anywhere-cli stop`, then run `anywhere-cli service start`."
          : `See logs with \`${this.logsCommand}\` (add sudo if it shows nothing).`,
        details: { ...(exitStatus !== null ? { exit_code: exitStatus } : {}), ...(recentLogs ? { recent_logs: recentLogs } : {}) },
      },
    );
  }

  #statePath(): string {
    return path.join(this.#dataDir, STATE_FILE);
  }

  #readState(): ServiceState | null {
    try {
      const parsed = JSON.parse(readFileSync(this.#statePath(), "utf8")) as Partial<ServiceState>;
      return parsed && parsed.v === 1 && parsed.backend === "systemd-system" ? (parsed as ServiceState) : null;
    } catch {
      return null;
    }
  }

  #writeState(state: ServiceState): void {
    writeAtomicFileSync(this.#statePath(), `${JSON.stringify(state, null, 2)}\n`, 0o600);
  }
}
