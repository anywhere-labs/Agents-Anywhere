/**
 * Persistent background service manager for the bundled Go `codex-bridge` daemon and safe,
 * reversible `~/.codex/config.toml` (`chatgpt_base_url`) configuration for Codex Desktop.
 *
 * Architecture (mirroring Antigravity's Sidecar plugin):
 * - Installing the bridge copies the bundled `codex-bridge` binary into a shared user-level
 *   directory (`~/.agents-anywhere/codex-bridge/bin/`), registers a persistent OS background
 *   service (macOS LaunchAgent / Linux systemd --user / Windows logon task), and patches
 *   `~/.codex/config.toml` ONCE with a stable loopback URL (`config.json` preserves port/prefix/key
 *   across restarts so Codex Desktop stays connected without restarting whenever AA restarts).
 * - Uninstalling the bridge restores `~/.codex/config.toml` first (never clobbering manual user
 *   edits), stops & removes the OS background service, and cleans up the installed files.
 * - The AA `codex_desktop_bridge` toggle ONLY controls whether AA's `CodexAdapter` attaches to
 *   the running background service (`readLiveEndpoint()`) — toggling it or restarting AA NEVER
 *   stops the background service or touches `~/.codex/config.toml`.
 */
import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { CodexBridgeEndpoint } from "@anywhere-labs/aap-adapter-codex";

import { findExecutable } from "../../common/executable.js";
import { writeAtomicFileSync } from "../../common/paths.js";
import type { StateDb } from "../../storage/state-db.js";
import {
  extractTomlKeyValues,
  filterTomlLines,
  renderTomlDocument,
  splitTomlDocument,
  tomlString,
} from "../agent-config/fs-utils.js";

const execFileAsync = promisify(execFile);

export const CODEX_BRIDGE_BACKUP_KV_KEY = "codex_desktop_bridge_backup";
export const CODEX_BRIDGE_EXPECTED_VERSION = "0.2.1";
export const CODEX_BRIDGE_MACOS_LABEL = "com.agentsanywhere.codex-bridge";
export const CODEX_BRIDGE_LINUX_UNIT = "agents-anywhere-codex-bridge.service";
export const CODEX_BRIDGE_WINDOWS_TASK = "AgentsAnywhereCodexBridge";

const AA_LOOPBACK_BRIDGE_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/[a-z2-7]{32,}\/backend-api\/$/i;

export interface CodexBridgeConfigBackup {
  configPath: string;
  hadFile: boolean;
  hadKey: boolean;
  originalLine: string | null;
  activeBridgeUrl: string;
  pid: number;
  updatedAt: string;
}

export interface CodexBridgeServiceDescriptor {
  id: string;
  version: string;
  pid: number;
  port: number;
  key: string;
  chatgptBaseUrl: string;
  startedAt: string;
}

export interface CodexBridgeHealthPayload {
  ok: boolean;
  version: string;
  pid: number;
  port: number;
  host_connected: boolean;
  adapter_attached: boolean;
  chatgpt_base_url?: string;
}

export type CodexBridgeServiceState =
  | "not_installed"
  | "installed"
  | "outdated"
  | "stopped"
  | "error";

export interface CodexDesktopBridgeStatus {
  enabled: boolean;
  bridge_available: boolean;
  bridge_running: boolean;
  config_patched: boolean;
  config_path: string;
  has_backup: boolean;
  stale_backup: boolean;
  last_error: string | null;
  service_state?: CodexBridgeServiceState;
  service_version?: string | null;
  expected_service_version?: string;
  host_connected?: boolean;
  adapter_attached?: boolean;
  service_dir?: string;
}

export interface InstallCodexBridgeResult {
  outcome: "installed" | "updated" | "started" | "current";
  status: CodexDesktopBridgeStatus;
}

export interface UninstallCodexBridgeResult {
  uninstalled: boolean;
  config_restored: boolean;
  status: CodexDesktopBridgeStatus;
}

export interface CodexBridgeServiceDriver {
  isRegistered(serviceDir: string, homeDir: string): boolean;
  registerAndStart(opts: { binaryPath: string; serviceDir: string; homeDir: string }): Promise<void>;
  stopAndUnregister(opts: { serviceDir: string; homeDir: string }): Promise<void>;
}

export function isAaLoopbackBridgeUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  return AA_LOOPBACK_BRIDGE_URL_RE.test(raw.trim());
}

export function resolveCodexConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicitHome = env.CODEX_HOME?.trim();
  const baseDir = explicitHome ? path.resolve(explicitHome) : path.join(homeDir, ".codex");
  return path.join(baseDir, "config.toml");
}

export function resolveCodexBridgeServiceDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const explicit = env.AA_CODEX_BRIDGE_SERVICE_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  return path.join(homeDir, ".agents-anywhere", "codex-bridge");
}

export function installedCodexBridgeBinaryPath(
  serviceDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(serviceDir, "bin", platform === "win32" ? "codex-bridge.exe" : "codex-bridge");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Resolves the bundled native Go `codex-bridge` binary.
 * Priority: explicit `AA_CODEX_BRIDGE_BIN` -> bundled `../bin/codex-bridge-<platform>-<arch>` ->
 * dev build directories -> `codex-bridge` on `$PATH`.
 */
export function resolveCodexBridgeBinary(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const explicit = env.AA_CODEX_BRIDGE_BIN?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (existsSync(resolved)) return resolved;
  }
  const ext = platform === "win32" ? ".exe" : "";
  const archBin = `codex-bridge-${platform}-${arch}${ext}`;
  const plainBin = `codex-bridge${ext}`;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Bundled cli-bundle.mjs lives at <connector>/dist/src/cli-bundle.mjs -> <connector>/bin/
    path.resolve(here, "..", "..", "bin", archBin),
    path.resolve(here, "..", "..", "bin", plainBin),
    // Source / compiled connector-alpha/dist/src/runtime/agents -> sibling desktop-alpha/build/connector/bin
    path.resolve(here, "..", "..", "..", "..", "..", "desktop-alpha", "build", "connector", "bin", archBin),
    path.resolve(here, "..", "..", "..", "..", "..", "desktop-alpha", "build", "connector", "bin", plainBin),
    path.resolve(here, "..", "..", "..", "..", "..", "desktop-v3", "build", "connector", "bin", archBin),
    path.resolve(here, "..", "..", "..", "..", "..", "codex-bridge-alpha", "bin", plainBin),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  const onPath = findExecutable(["codex-bridge"], { env, platform });
  return onPath ?? null;
}

function readTopLevelChatgptBaseUrl(configPath: string): {
  existed: boolean;
  value: string | null;
  rawLine: string | null;
} {
  if (!existsSync(configPath)) {
    return { existed: false, value: null, rawLine: null };
  }
  const text = readFileSync(configPath, "utf8");
  const doc = splitTomlDocument(text);
  const kv = extractTomlKeyValues(doc.topLines);
  const value = kv.chatgpt_base_url ?? null;
  let rawLine: string | null = null;
  for (const line of doc.topLines) {
    const lineKv = extractTomlKeyValues([line]);
    if (Object.prototype.hasOwnProperty.call(lineKv, "chatgpt_base_url")) {
      rawLine = line;
      break;
    }
  }
  return { existed: true, value, rawLine };
}

/**
 * Atomically updates top-level `chatgpt_base_url` in `config.toml` while preserving all other keys,
 * comments, and sections, returning the durable backup record.
 */
export function patchCodexConfigForBridge(
  configPath: string,
  bridgeUrl: string,
  existingBackup: CodexBridgeConfigBackup | null,
  pid: number = process.pid,
): CodexBridgeConfigBackup {
  const current = readTopLevelChatgptBaseUrl(configPath);
  const keepExistingBackup =
    existingBackup !== null &&
    path.resolve(existingBackup.configPath) === path.resolve(configPath) &&
    isAaLoopbackBridgeUrl(current.value);

  const backup: CodexBridgeConfigBackup = keepExistingBackup
    ? {
        ...existingBackup,
        activeBridgeUrl: bridgeUrl,
        pid,
        updatedAt: new Date().toISOString(),
      }
    : {
        configPath: path.resolve(configPath),
        hadFile: current.existed,
        hadKey: current.rawLine !== null && !isAaLoopbackBridgeUrl(current.value),
        originalLine:
          current.rawLine !== null && !isAaLoopbackBridgeUrl(current.value) ? current.rawLine : null,
        activeBridgeUrl: bridgeUrl,
        pid,
        updatedAt: new Date().toISOString(),
      };

  const existingText = current.existed ? readFileSync(configPath, "utf8") : "";
  const doc = splitTomlDocument(existingText);
  const nextTop = filterTomlLines(doc.topLines, (key) => key !== "chatgpt_base_url");
  let insertAt = nextTop.length;
  while (insertAt > 0 && nextTop[insertAt - 1]!.trim() === "") insertAt -= 1;
  nextTop.splice(insertAt, 0, `chatgpt_base_url = ${tomlString(bridgeUrl)}`);

  const rendered = renderTomlDocument({ topLines: nextTop, sections: doc.sections });
  writeAtomicFileSync(configPath, rendered, 0o600);
  return backup;
}

/**
 * Restores `config.toml` from `backup` ONLY if the current `chatgpt_base_url` is still managed by AA.
 * Never overwrites a manual non-AA URL configured by the user.
 */
export function restoreCodexConfigFromBackup(
  backup: CodexBridgeConfigBackup,
): { restored: boolean; reason: "restored" | "removed_file" | "file_missing" | "user_modified" | "already_clean" } {
  const configPath = backup.configPath;
  if (!existsSync(configPath)) {
    return { restored: false, reason: "file_missing" };
  }
  const current = readTopLevelChatgptBaseUrl(configPath);
  if (current.value === null) {
    return { restored: false, reason: "already_clean" };
  }
  const matchesManaged =
    current.value === backup.activeBridgeUrl || isAaLoopbackBridgeUrl(current.value);
  if (!matchesManaged) {
    return { restored: false, reason: "user_modified" };
  }

  const existingText = readFileSync(configPath, "utf8");
  const doc = splitTomlDocument(existingText);
  const nextTop = filterTomlLines(doc.topLines, (key) => key !== "chatgpt_base_url");
  if (backup.hadKey && backup.originalLine) {
    let insertAt = nextTop.length;
    while (insertAt > 0 && nextTop[insertAt - 1]!.trim() === "") insertAt -= 1;
    nextTop.splice(insertAt, 0, backup.originalLine);
  }
  const rendered = renderTomlDocument({ topLines: nextTop, sections: doc.sections });
  if (!backup.hadFile && !rendered.trim()) {
    try {
      unlinkSync(configPath);
      return { restored: true, reason: "removed_file" };
    } catch {
      // Fall through to writing empty file if unlink fails.
    }
  }
  writeAtomicFileSync(configPath, rendered, 0o600);
  return { restored: true, reason: "restored" };
}

export function readServiceDescriptor(serviceDir: string): CodexBridgeServiceDescriptor | null {
  const file = path.join(serviceDir, "service.json");
  try {
    const st = statSync(file);
    if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) {
      return null;
    }
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CodexBridgeServiceDescriptor>;
    if (
      typeof raw.id !== "string" ||
      !raw.id ||
      typeof raw.pid !== "number" ||
      !Number.isSafeInteger(raw.pid) ||
      raw.pid < 1 ||
      typeof raw.port !== "number" ||
      !Number.isSafeInteger(raw.port) ||
      raw.port < 1 ||
      typeof raw.key !== "string" ||
      raw.key.length < 32 ||
      typeof raw.chatgptBaseUrl !== "string" ||
      !isAaLoopbackBridgeUrl(raw.chatgptBaseUrl)
    ) {
      return null;
    }
    return {
      id: raw.id,
      version: typeof raw.version === "string" ? raw.version : "0.0.0",
      pid: raw.pid,
      port: raw.port,
      key: raw.key,
      chatgptBaseUrl: raw.chatgptBaseUrl,
      startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    };
  } catch {
    return null;
  }
}

function readServiceBackupFile(serviceDir: string): CodexBridgeConfigBackup | null {
  const file = path.join(serviceDir, "backup.json");
  try {
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<CodexBridgeConfigBackup>;
    if (typeof raw.configPath !== "string" || typeof raw.activeBridgeUrl !== "string") {
      return null;
    }
    return {
      configPath: raw.configPath,
      hadFile: Boolean(raw.hadFile),
      hadKey: Boolean(raw.hadKey),
      originalLine: typeof raw.originalLine === "string" ? raw.originalLine : null,
      activeBridgeUrl: raw.activeBridgeUrl,
      pid: typeof raw.pid === "number" ? raw.pid : 0,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    };
  } catch {
    return null;
  }
}

function writeServiceBackupFile(serviceDir: string, backup: CodexBridgeConfigBackup): void {
  mkdirSync(serviceDir, { recursive: true, mode: 0o700 });
  writeAtomicFileSync(path.join(serviceDir, "backup.json"), `${JSON.stringify(backup, null, 2)}\n`, 0o600);
}

function removeFileQuietly(filePath: string): void {
  try {
    if (existsSync(filePath)) rmSync(filePath, { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

async function probeBridgeHealth(
  desc: CodexBridgeServiceDescriptor,
  timeoutMs = 1000,
): Promise<CodexBridgeHealthPayload | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${desc.port}/aa/health`, {
      method: "GET",
      headers: { Authorization: `Bearer ${desc.key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<CodexBridgeHealthPayload>;
    if (data.ok !== true) return null;
    return {
      ok: true,
      version: typeof data.version === "string" ? data.version : desc.version,
      pid: typeof data.pid === "number" ? data.pid : desc.pid,
      port: typeof data.port === "number" ? data.port : desc.port,
      host_connected: Boolean(data.host_connected),
      adapter_attached: Boolean(data.adapter_attached),
      ...(typeof data.chatgpt_base_url === "string" ? { chatgpt_base_url: data.chatgpt_base_url } : {}),
    };
  } catch {
    return null;
  }
}

async function probeBinaryVersion(binaryPath: string): Promise<string | null> {
  if (!existsSync(binaryPath)) return null;
  try {
    const { stdout } = await execFileAsync(binaryPath, ["--version"], {
      windowsHide: true,
      timeout: 3000,
    });
    const trimmed = stdout.trim();
    return /^\d+\.\d+\.\d+/.test(trimmed) ? trimmed : null;
  } catch {
    return null;
  }
}

async function stopDaemonProcess(serviceDir: string): Promise<void> {
  const desc = readServiceDescriptor(serviceDir);
  if (!desc || !isProcessAlive(desc.pid)) {
    removeFileQuietly(path.join(serviceDir, "service.json"));
    return;
  }
  try {
    process.kill(desc.pid, "SIGTERM");
  } catch {
    // Process may have exited already.
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && isProcessAlive(desc.pid)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  if (isProcessAlive(desc.pid)) {
    try {
      process.kill(desc.pid, "SIGKILL");
    } catch {
      // Ignore.
    }
  }
  removeFileQuietly(path.join(serviceDir, "service.json"));
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function spawnDetachedBridgeDaemon(binaryPath: string, serviceDir: string): void {
  const logsDir = path.join(serviceDir, "logs");
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logsDir, "codex-bridge.log");
  let logFd: number | "ignore" = "ignore";
  try {
    logFd = openSync(logPath, "a", 0o600);
  } catch {
    logFd = "ignore";
  }
  const child = spawn(binaryPath, ["--service-dir", serviceDir], {
    detached: true,
    stdio: ["ignore", "ignore", logFd],
    windowsHide: true,
  });
  child.unref();
}

export function createDetachedServiceDriver(): CodexBridgeServiceDriver {
  return {
    isRegistered(serviceDir) {
      return existsSync(installedCodexBridgeBinaryPath(serviceDir));
    },
    async registerAndStart({ binaryPath, serviceDir }) {
      await stopDaemonProcess(serviceDir);
      spawnDetachedBridgeDaemon(binaryPath, serviceDir);
    },
    async stopAndUnregister({ serviceDir }) {
      await stopDaemonProcess(serviceDir);
    },
  };
}

function createOsServiceDriver(platform: NodeJS.Platform = process.platform): CodexBridgeServiceDriver {
  if (platform === "darwin") {
    const plistPathFor = (homeDir: string) =>
      path.join(homeDir, "Library", "LaunchAgents", `${CODEX_BRIDGE_MACOS_LABEL}.plist`);
    const domain = () => `gui/${typeof process.getuid === "function" ? process.getuid() : 501}`;
    return {
      isRegistered(_serviceDir, homeDir) {
        return existsSync(plistPathFor(homeDir));
      },
      async registerAndStart({ binaryPath, serviceDir, homeDir }) {
        const plistPath = plistPathFor(homeDir);
        const logsDir = path.join(serviceDir, "logs");
        mkdirSync(logsDir, { recursive: true, mode: 0o700 });
        mkdirSync(path.dirname(plistPath), { recursive: true });
        const logFile = path.join(logsDir, "codex-bridge.log");

        // Unload any previous agent cleanly before updating the plist/binary.
        await execFileAsync("launchctl", ["bootout", `${domain()}/${CODEX_BRIDGE_MACOS_LABEL}`], {
          timeout: 5000,
        }).catch(() => undefined);
        await stopDaemonProcess(serviceDir);

        const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(CODEX_BRIDGE_MACOS_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(binaryPath)}</string>
    <string>--service-dir</string>
    <string>${xmlEscape(serviceDir)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logFile)}</string>
</dict>
</plist>
`;
        writeAtomicFileSync(plistPath, plist, 0o644);
        try {
          await execFileAsync("launchctl", ["bootstrap", domain(), plistPath], { timeout: 8000 });
        } catch {
          await execFileAsync("launchctl", ["load", "-w", plistPath], { timeout: 8000 }).catch(() => {
            // Headless CI / non-GUI session fallback
            spawnDetachedBridgeDaemon(binaryPath, serviceDir);
          });
        }
      },
      async stopAndUnregister({ serviceDir, homeDir }) {
        const plistPath = plistPathFor(homeDir);
        await execFileAsync("launchctl", ["bootout", `${domain()}/${CODEX_BRIDGE_MACOS_LABEL}`], {
          timeout: 5000,
        }).catch(async () => {
          if (existsSync(plistPath)) {
            await execFileAsync("launchctl", ["unload", "-w", plistPath], { timeout: 5000 }).catch(() => undefined);
          }
        });
        removeFileQuietly(plistPath);
        await stopDaemonProcess(serviceDir);
      },
    };
  }

  if (platform === "linux") {
    const unitPathFor = (homeDir: string) =>
      path.join(homeDir, ".config", "systemd", "user", CODEX_BRIDGE_LINUX_UNIT);
    return {
      isRegistered(serviceDir, homeDir) {
        return existsSync(unitPathFor(homeDir)) || existsSync(installedCodexBridgeBinaryPath(serviceDir, "linux"));
      },
      async registerAndStart({ binaryPath, serviceDir, homeDir }) {
        const unitPath = unitPathFor(homeDir);
        mkdirSync(path.dirname(unitPath), { recursive: true });
        await execFileAsync("systemctl", ["--user", "stop", CODEX_BRIDGE_LINUX_UNIT], { timeout: 5000 }).catch(
          () => undefined,
        );
        await stopDaemonProcess(serviceDir);
        const unit = `[Unit]
Description=Agents Anywhere Codex Desktop Bridge
After=network.target

[Service]
Type=simple
ExecStart="${binaryPath.replace(/"/g, '\\"')}" --service-dir "${serviceDir.replace(/"/g, '\\"')}"
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
        writeAtomicFileSync(unitPath, unit, 0o644);
        try {
          await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 5000 });
          await execFileAsync("systemctl", ["--user", "enable", "--now", CODEX_BRIDGE_LINUX_UNIT], {
            timeout: 8000,
          });
        } catch {
          // Headless / container environment without systemd user bus.
          spawnDetachedBridgeDaemon(binaryPath, serviceDir);
        }
      },
      async stopAndUnregister({ serviceDir, homeDir }) {
        const unitPath = unitPathFor(homeDir);
        await execFileAsync("systemctl", ["--user", "disable", "--now", CODEX_BRIDGE_LINUX_UNIT], {
          timeout: 5000,
        }).catch(() => undefined);
        removeFileQuietly(unitPath);
        await execFileAsync("systemctl", ["--user", "daemon-reload"], { timeout: 5000 }).catch(() => undefined);
        await stopDaemonProcess(serviceDir);
      },
    };
  }

  if (platform === "win32") {
    return {
      isRegistered(serviceDir) {
        return existsSync(installedCodexBridgeBinaryPath(serviceDir, "win32"));
      },
      async registerAndStart({ binaryPath, serviceDir }) {
        await stopDaemonProcess(serviceDir);
        const tr = `"${binaryPath}" --service-dir "${serviceDir}"`;
        await execFileAsync(
          "schtasks",
          ["/Create", "/F", "/SC", "ONLOGON", "/TN", CODEX_BRIDGE_WINDOWS_TASK, "/TR", tr],
          { windowsHide: true, timeout: 8000 },
        ).catch(() => undefined);
        spawnDetachedBridgeDaemon(binaryPath, serviceDir);
      },
      async stopAndUnregister({ serviceDir }) {
        await execFileAsync("schtasks", ["/Delete", "/F", "/TN", CODEX_BRIDGE_WINDOWS_TASK], {
          windowsHide: true,
          timeout: 8000,
        }).catch(() => undefined);
        await stopDaemonProcess(serviceDir);
      },
    };
  }

  return createDetachedServiceDriver();
}

export interface CodexBridgeKvStore {
  getBackup(key: string): Promise<CodexBridgeConfigBackup | null> | CodexBridgeConfigBackup | null;
  setBackup(key: string, value: CodexBridgeConfigBackup | null): Promise<void> | void;
}

export interface CodexBridgeManagerOptions {
  stateDb?: StateDb;
  kvStore?: CodexBridgeKvStore;
  resolveBinary?: (env?: NodeJS.ProcessEnv) => string | null;
  serviceDriver?: CodexBridgeServiceDriver;
  platform?: NodeJS.Platform;
  log?: (level: "info" | "warn", msg: string, extra?: Record<string, unknown>) => void;
}

export class CodexBridgeManager {
  private readonly stateDb: StateDb | undefined;
  private readonly kvStore: CodexBridgeKvStore | undefined;
  private readonly resolveBinaryFn: (env?: NodeJS.ProcessEnv) => string | null;
  private readonly driver: CodexBridgeServiceDriver;
  private readonly platform: NodeJS.Platform;
  private readonly logFn: (level: "info" | "warn", msg: string, extra?: Record<string, unknown>) => void;

  private lastError: string | null = null;
  private installLock: Promise<InstallCodexBridgeResult> | null = null;

  constructor(options: CodexBridgeManagerOptions) {
    this.stateDb = options.stateDb;
    this.kvStore = options.kvStore;
    this.platform = options.platform ?? process.platform;
    this.logFn = options.log ?? (() => undefined);
    this.resolveBinaryFn = options.resolveBinary ?? ((env) => resolveCodexBridgeBinary(env, this.platform));
    this.driver = options.serviceDriver ?? createOsServiceDriver(this.platform);
  }

  private readLegacyStateBackupSafe(): CodexBridgeConfigBackup | null {
    if (!this.stateDb) return null;
    try {
      return this.stateDb.getKv<CodexBridgeConfigBackup>(CODEX_BRIDGE_BACKUP_KV_KEY);
    } catch {
      return null;
    }
  }

  private clearLegacyStateBackupSafe(): void {
    if (!this.stateDb) return;
    try {
      this.stateDb.setKv(CODEX_BRIDGE_BACKUP_KV_KEY, null);
    } catch {
      // Ignore if StateDb was already closed.
    }
  }

  private async readStoredBackupSafe(): Promise<CodexBridgeConfigBackup | null> {
    if (this.kvStore) {
      try {
        return await this.kvStore.getBackup(CODEX_BRIDGE_BACKUP_KV_KEY);
      } catch {
        return null;
      }
    }
    return this.readLegacyStateBackupSafe();
  }

  private async writeStoredBackupSafe(backup: CodexBridgeConfigBackup): Promise<void> {
    if (this.kvStore) {
      try {
        await this.kvStore.setBackup(CODEX_BRIDGE_BACKUP_KV_KEY, backup);
      } catch {
        // Best-effort KV mirror alongside serviceDir/backup.json.
      }
      return;
    }
    this.clearLegacyStateBackupSafe();
  }

  private async clearStoredBackupSafe(): Promise<void> {
    if (this.kvStore) {
      try {
        await this.kvStore.setBackup(CODEX_BRIDGE_BACKUP_KV_KEY, null);
      } catch {
        // Best-effort KV cleanup.
      }
    }
    this.clearLegacyStateBackupSafe();
  }

  /**
   * Pure read: returns the live persistent background service endpoint if running, or `undefined`.
   * Never starts, stops, installs, or mutates `~/.codex/config.toml`.
   */
  readLiveEndpoint(opts?: {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  }): CodexBridgeEndpoint | undefined {
    const serviceDir = resolveCodexBridgeServiceDir(opts?.env ?? process.env, opts?.homeDir);
    const desc = readServiceDescriptor(serviceDir);
    if (!desc || !isProcessAlive(desc.pid)) return undefined;
    return { port: desc.port, key: desc.key };
  }

  /**
   * Startup migration guard: only cleans up legacy pre-v0.2 child-process backups stored in
   * `StateDb` when the owning Connector PID is dead AND no persistent background service is active.
   */
  recoverStaleBackup(opts?: { env?: NodeJS.ProcessEnv; homeDir?: string }): boolean {
    const legacy = this.readLegacyStateBackupSafe();
    if (!legacy) return false;
    if (legacy.pid === process.pid || isProcessAlive(legacy.pid)) {
      return false;
    }
    const serviceDir = resolveCodexBridgeServiceDir(opts?.env ?? process.env, opts?.homeDir);
    if (readServiceBackupFile(serviceDir) || this.readLiveEndpoint(opts)) {
      // Already migrated to persistent background service; simply clear obsolete StateDb backup.
      this.clearLegacyStateBackupSafe();
      return false;
    }
    try {
      const res = restoreCodexConfigFromBackup(legacy);
      this.clearLegacyStateBackupSafe();
      this.logFn("info", "recovered stale legacy Codex bridge config backup after unclean exit", {
        configPath: legacy.configPath,
        reason: res.reason,
      });
      return res.restored;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logFn("warn", "failed to recover stale legacy Codex bridge backup", { error: this.lastError });
      return false;
    }
  }

  /**
   * Async startup recovery guard for isolated Plugin Host (reads from scoped Plugin KV or legacy `StateDb`).
   * Restores `~/.codex/config.toml` if an unclean legacy backup belongs to a dead PID and no persistent
   * background service is active, then clears the obsolete KV entry.
   */
  async recoverStaleBackupAsync(opts?: { env?: NodeJS.ProcessEnv; homeDir?: string }): Promise<boolean> {
    const stored = await this.readStoredBackupSafe();
    if (!stored) return false;
    if (stored.pid === process.pid || isProcessAlive(stored.pid)) {
      return false;
    }
    const serviceDir = resolveCodexBridgeServiceDir(opts?.env ?? process.env, opts?.homeDir);
    if (readServiceBackupFile(serviceDir) || this.readLiveEndpoint(opts)) {
      await this.clearStoredBackupSafe();
      return false;
    }
    try {
      const res = restoreCodexConfigFromBackup(stored);
      await this.clearStoredBackupSafe();
      this.logFn("info", "recovered stale legacy Codex bridge config backup after unclean exit", {
        configPath: stored.configPath,
        reason: res.reason,
      });
      return res.restored;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logFn("warn", "failed to recover stale legacy Codex bridge backup", { error: this.lastError });
      return false;
    }
  }

  /**
   * Installs or updates the persistent background `codex-bridge` service, waits for it to bind its
   * stable loopback port, and patches `~/.codex/config.toml` once (saving a durable backup first).
   */
  async installService(opts?: {
    enabled?: boolean;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  }): Promise<InstallCodexBridgeResult> {
    if (this.installLock) return this.installLock;
    const work = this.doInstallService(opts);
    this.installLock = work;
    try {
      return await work;
    } finally {
      if (this.installLock === work) this.installLock = null;
    }
  }

  private async doInstallService(opts?: {
    enabled?: boolean;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  }): Promise<InstallCodexBridgeResult> {
    const env = opts?.env ?? process.env;
    const homeDir = opts?.homeDir ?? os.homedir();
    const serviceDir = resolveCodexBridgeServiceDir(env, homeDir);
    const configPath = resolveCodexConfigPath(env, homeDir);
    const installedBin = installedCodexBridgeBinaryPath(serviceDir, this.platform);

    const bundledBin = this.resolveBinaryFn(env);
    if (!bundledBin) {
      const msg = "Bundled codex-bridge binary was not found on this device";
      this.lastError = msg;
      throw new Error(msg);
    }

    const hadInstalledBin = existsSync(installedBin);
    const prevVersion = await probeBinaryVersion(installedBin);
    const expectedVersion = (await probeBinaryVersion(bundledBin)) ?? CODEX_BRIDGE_EXPECTED_VERSION;
    const existingDesc = readServiceDescriptor(serviceDir);
    const existingHealth = existingDesc && isProcessAlive(existingDesc.pid)
      ? await probeBridgeHealth(existingDesc, 800)
      : null;
    const currentToml = readTopLevelChatgptBaseUrl(configPath);

    const alreadyCurrent =
      hadInstalledBin &&
      prevVersion === expectedVersion &&
      existingHealth !== null &&
      existingDesc !== null &&
      this.driver.isRegistered(serviceDir, homeDir) &&
      currentToml.value === existingDesc.chatgptBaseUrl;

    if (alreadyCurrent) {
      this.lastError = null;
      const status = await this.getStatus({ enabled: opts?.enabled ?? false, env, homeDir });
      return { outcome: "current", status };
    }

    let outcome: InstallCodexBridgeResult["outcome"];
    if (!hadInstalledBin) {
      outcome = "installed";
    } else if (prevVersion !== expectedVersion) {
      outcome = "updated";
    } else {
      outcome = "started";
    }

    try {
      // Stop any running daemon before replacing binary so file replacement is clean on all OSes.
      await this.driver.stopAndUnregister({ serviceDir, homeDir }).catch(() => undefined);

      mkdirSync(path.dirname(installedBin), { recursive: true, mode: 0o700 });
      const stagedBin = `${installedBin}.staging-${process.pid}-${Date.now()}`;
      copyFileSync(bundledBin, stagedBin);
      if (this.platform !== "win32") {
        chmodSync(stagedBin, 0o755);
      }
      renameSync(stagedBin, installedBin);

      await this.driver.registerAndStart({ binaryPath: installedBin, serviceDir, homeDir });

      // Wait for service.json + /aa/health to come up.
      let liveDesc: CodexBridgeServiceDescriptor | null = null;
      let liveHealth: CodexBridgeHealthPayload | null = null;
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const candidate = readServiceDescriptor(serviceDir);
        if (candidate && isProcessAlive(candidate.pid)) {
          const h = await probeBridgeHealth(candidate, 500);
          if (h) {
            liveDesc = candidate;
            liveHealth = h;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!liveDesc || !liveHealth) {
        throw new Error("Codex desktop bridge service did not become ready in time");
      }

      const existingBackup = readServiceBackupFile(serviceDir) ?? (await this.readStoredBackupSafe());
      const backup = patchCodexConfigForBridge(configPath, liveDesc.chatgptBaseUrl, existingBackup, liveDesc.pid);
      writeServiceBackupFile(serviceDir, backup);
      await this.writeStoredBackupSafe(backup);

      this.lastError = null;
      this.logFn("info", "Codex desktop bridge background service ready", {
        outcome,
        version: liveHealth.version,
        port: liveDesc.port,
        configPath,
      });
      const status = await this.getStatus({ enabled: opts?.enabled ?? false, env, homeDir });
      return { outcome, status };
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logFn("warn", "Codex desktop bridge install failed", { error: this.lastError });
      throw err;
    }
  }

  /**
   * Restores `~/.codex/config.toml` FIRST, then stops and removes the background service and files.
   */
  async uninstallService(opts?: {
    enabled?: boolean;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  }): Promise<UninstallCodexBridgeResult> {
    const env = opts?.env ?? process.env;
    const homeDir = opts?.homeDir ?? os.homedir();
    const serviceDir = resolveCodexBridgeServiceDir(env, homeDir);
    const configPath = resolveCodexConfigPath(env, homeDir);
    const installedBin = installedCodexBridgeBinaryPath(serviceDir, this.platform);

    let configRestored = false;
    const backup = readServiceBackupFile(serviceDir) ?? (await this.readStoredBackupSafe());
    if (backup) {
      try {
        const res = restoreCodexConfigFromBackup(backup);
        configRestored = res.restored;
        this.logFn("info", "restored Codex config.toml during bridge uninstall", {
          configPath: backup.configPath,
          reason: res.reason,
        });
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.logFn("warn", "failed to restore Codex config.toml during uninstall", {
          error: this.lastError,
        });
      }
    } else {
      // Defensive fallback: if config.toml still has an AA loopback URL even without backup.json,
      // remove only that AA line cleanly without touching any other settings.
      const current = readTopLevelChatgptBaseUrl(configPath);
      if (isAaLoopbackBridgeUrl(current.value)) {
        const synthetic: CodexBridgeConfigBackup = {
          configPath,
          hadFile: true,
          hadKey: false,
          originalLine: null,
          activeBridgeUrl: current.value!,
          pid: 0,
          updatedAt: new Date().toISOString(),
        };
        const res = restoreCodexConfigFromBackup(synthetic);
        configRestored = res.restored;
      }
    }

    await this.driver.stopAndUnregister({ serviceDir, homeDir }).catch(() => undefined);
    removeFileQuietly(path.join(serviceDir, "service.json"));
    removeFileQuietly(path.join(serviceDir, "backup.json"));
    removeFileQuietly(path.join(serviceDir, "config.json"));
    removeFileQuietly(installedBin);
    await this.clearStoredBackupSafe();
    this.lastError = null;

    const status = await this.getStatus({ enabled: opts?.enabled ?? false, env, homeDir });
    return {
      uninstalled: true,
      config_restored: configRestored,
      status,
    };
  }

  /**
   * Restores `~/.codex/config.toml` from backup (and stops/uninstalls the background service so
   * Codex Desktop never hits a dead loopback port). Retained for backward compatibility.
   */
  async restoreConfigAndUninstall(opts?: {
    enabled?: boolean;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  }): Promise<{ restored: boolean; status: CodexDesktopBridgeStatus }> {
    const res = await this.uninstallService(opts);
    return { restored: res.config_restored, status: res.status };
  }

  async getStatus(opts: {
    enabled: boolean;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
  }): Promise<CodexDesktopBridgeStatus> {
    const env = opts.env ?? process.env;
    const homeDir = opts.homeDir ?? os.homedir();
    const serviceDir = resolveCodexBridgeServiceDir(env, homeDir);
    const configPath = resolveCodexConfigPath(env, homeDir);
    const installedBin = installedCodexBridgeBinaryPath(serviceDir, this.platform);
    const bundledBin = this.resolveBinaryFn(env);

    const hasInstalledBin = existsSync(installedBin);
    const registered = this.driver.isRegistered(serviceDir, homeDir);
    const backup = readServiceBackupFile(serviceDir) ?? (await this.readStoredBackupSafe());
    const current = readTopLevelChatgptBaseUrl(configPath);
    const configPatched = isAaLoopbackBridgeUrl(current.value);

    const desc = readServiceDescriptor(serviceDir);
    const health = desc && isProcessAlive(desc.pid) ? await probeBridgeHealth(desc, 800) : null;
    const running = health !== null;
    const expectedVersion =
      (bundledBin ? await probeBinaryVersion(bundledBin) : null) ?? CODEX_BRIDGE_EXPECTED_VERSION;
    const serviceVersion = health?.version ?? (hasInstalledBin ? await probeBinaryVersion(installedBin) : null);

    let serviceState: CodexBridgeServiceState;
    if (!hasInstalledBin && !registered && !running) {
      serviceState = "not_installed";
    } else if (!running) {
      serviceState = "stopped";
    } else if (serviceVersion && serviceVersion !== expectedVersion) {
      serviceState = "outdated";
    } else {
      serviceState = "installed";
    }

    const staleBackup = Boolean(!running && configPatched);

    return {
      enabled: opts.enabled,
      bridge_available: bundledBin !== null,
      bridge_running: running,
      config_patched: configPatched,
      config_path: configPath,
      has_backup: backup !== null,
      stale_backup: staleBackup,
      last_error: this.lastError,
      service_state: serviceState,
      service_version: serviceVersion,
      expected_service_version: expectedVersion,
      host_connected: health?.host_connected ?? false,
      adapter_attached: health?.adapter_attached ?? false,
      service_dir: serviceDir,
    };
  }
}
