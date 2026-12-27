/**
 * Antigravity native Connect RPC & Desktop Sidecar plugin management helpers.
 *
 * Bridges AA Connector/Desktop with `@anywhere-labs/aap-adapter-agy`:
 * - Resolves a standalone Node binary for `installAgySidecar` (Electron hosts cannot pass their own
 *   `process.execPath` because `aap-adapter-agy` rejects `process.versions.electron`).
 * - Probes installed `agents-anywhere` plugin version/enabled state, Antigravity Desktop process,
 *   live Sidecar `desktop.json`, and local `language_server` availability.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { installAgySidecar } from "@anywhere-labs/aap-adapter-agy";
import { sanitizeChildEnv } from "@anywhere-labs/aap/adapters";

import { findExecutable } from "../../common/executable.js";
import { managedRuntimeBinCatalogFolder } from "./managed-npm.js";

const execFileAsync = promisify(execFile);

export const AGY_SIDECAR_PLUGIN_NAME = "agents-anywhere";
export const AGY_SIDECAR_EXPECTED_VERSION = "0.1.8";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
}

function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  if (typeof raw !== "string") return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some((id) => id.length === 0)) return null;
  return { major, minor, patch, prerelease };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/u.test(ai);
    const bNum = /^\d+$/u.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

/**
 * Returns true when `installed` is a valid semver `>= expected`.
 * Prevents a newer Sidecar plugin installed by a coexisting channel from being flagged
 * as permanently "outdated" by an older Connector.
 */
export function isSidecarVersionCurrent(
  installed: string | null | undefined,
  expected: string = AGY_SIDECAR_EXPECTED_VERSION,
): boolean {
  const parsedInstalled = parseSemver(installed);
  const parsedExpected = parseSemver(expected);
  if (!parsedInstalled || !parsedExpected) return false;
  return compareSemver(parsedInstalled, parsedExpected) >= 0;
}

export type AgyTransportMode = "acp" | "native";

export type AgyPluginState =
  | "installed"
  | "outdated"
  | "disabled"
  | "not_installed"
  | "agy_missing"
  | "error";

export interface AgyNativeIntegrationStatus {
  transport: AgyTransportMode;
  desktop_integration_enabled: boolean;
  plugin_state: AgyPluginState;
  plugin_version: string | null;
  expected_plugin_version: string;
  desktop_running: boolean;
  sidecar_connected: boolean;
  node_available: boolean;
  language_server_available: boolean;
  detail: string | null;
}

const BUNDLED_STANDARD_NODE_PATH_RE = /(?:^|\/)connector\/bin\/node(?:-[a-z0-9._-]+)?(?:\.exe)?$/u;

export function isBundledStandardNodePath(candidate: string): boolean {
  const norm = candidate.replace(/\\/g, "/").toLowerCase();
  return BUNDLED_STANDARD_NODE_PATH_RE.test(norm);
}

export function isElectronExecutablePath(candidate: string): boolean {
  const norm = candidate.replace(/\\/g, "/").toLowerCase();
  // Desktop bundles a standalone standard Node runtime under `.../connector/bin/node-<platform>-<arch>[.exe]`.
  // Even though it lives inside `Agents Anywhere[ Alpha].app/Contents/Resources/...`, it is NOT Electron.
  if (BUNDLED_STANDARD_NODE_PATH_RE.test(norm)) {
    return false;
  }
  return (
    norm.includes("electron.app/") ||
    norm.endsWith("/electron") ||
    norm.endsWith("/electron.exe") ||
    norm.includes("/agents anywhere.app/") ||
    norm.includes("/agents anywhere alpha.app/") ||
    norm.endsWith("/agents anywhere.exe") ||
    norm.endsWith("/agents anywhere alpha.exe")
  );
}

/**
 * Resolves a standalone `node` binary suitable for the Antigravity Sidecar plugin (`sidecar.json`).
 * Never returns an Electron binary (`process.versions.electron` is rejected by `installAgySidecar`).
 */
export function resolveStandaloneNodeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  runtime: { execPath?: string; isElectron?: boolean; bundledNodeBin?: string | null } = {},
): string | null {
  const explicit = env.AA_NODE_BIN?.trim();
  if (explicit && existsSync(explicit) && !isElectronExecutablePath(explicit)) {
    return path.resolve(explicit);
  }
  const managedFolder = managedRuntimeBinCatalogFolder(env);
  const expandedManaged = managedFolder.replace(/^~(?=$|[\\/])/u, () => os.homedir());
  const managedNode = path.join(expandedManaged, platform === "win32" ? "node.exe" : "node");
  if (existsSync(managedNode) && !isElectronExecutablePath(managedNode)) {
    return managedNode;
  }
  const found = findExecutable(["node"], { env, platform });
  if (found && !isElectronExecutablePath(found)) {
    return found;
  }
  const bundledNode = runtime.bundledNodeBin?.trim() || env.AA_BUNDLED_NODE_BIN?.trim();
  if (bundledNode && existsSync(bundledNode) && !isElectronExecutablePath(bundledNode)) {
    return path.resolve(bundledNode);
  }
  const isElectron = runtime.isElectron ?? Boolean(process.versions.electron);
  const execPath = runtime.execPath ?? process.execPath;
  if (!isElectron && existsSync(execPath) && !isElectronExecutablePath(execPath)) {
    return execPath;
  }
  return null;
}

export function resolveAgyLanguageServerPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string | null {
  const explicit = env.AGY_LANGUAGE_SERVER?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const candidates: string[] = [];
  if (platform === "darwin") {
    candidates.push(
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server",
      path.join(homeDir, "Applications/Antigravity.app/Contents/Resources/bin/language_server"),
    );
  } else if (platform === "win32") {
    for (const base of [
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs") : undefined,
      env.ProgramFiles,
    ]) {
      if (base) candidates.push(path.join(base, "Antigravity", "resources", "bin", "language_server.exe"));
    }
  } else {
    candidates.push(
      "/opt/Antigravity/resources/bin/language_server",
      "/usr/share/antigravity/resources/bin/language_server",
    );
  }
  return candidates.find((p) => existsSync(p)) ?? null;
}

export function resolveAgyPluginDirectory(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const geminiRoot = env.AGY_GEMINI_DIR?.trim() || path.join(homeDir, ".gemini");
  return path.join(geminiRoot, ".aap");
}

function checkSidecarDescriptorAlive(pluginDir: string): boolean {
  const file = path.join(pluginDir, "desktop.json");
  try {
    const st = statSync(file);
    if (process.getuid && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0)) {
      return false;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      id?: unknown;
      pid?: unknown;
      socketPath?: unknown;
      key?: unknown;
    };
    if (
      typeof parsed.pid !== "number" ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid < 1 ||
      typeof parsed.id !== "string" ||
      !parsed.id ||
      typeof parsed.socketPath !== "string" ||
      !parsed.socketPath ||
      typeof parsed.key !== "string" ||
      !/^[0-9a-f]{64}$/u.test(parsed.key)
    ) {
      return false;
    }
    process.kill(parsed.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function isAntigravityDesktopRunning(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    if (platform === "win32") {
      const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
        windowsHide: true,
        timeout: 4000,
        maxBuffer: 4 << 20,
      });
      return stdout.split(/\r?\n/u).some((line) => /^"Antigravity\.exe"/i.test(line.trim()));
    }
    const col = platform === "linux" ? "args=" : "comm=";
    const { stdout } = await execFileAsync("ps", ["-A", "-o", col], {
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 4 << 20,
    });
    return stdout.split(/\r?\n/u).some((line) => {
      const trimmed = line.trim();
      if (platform === "darwin") {
        return /\/Antigravity\.app\/Contents\/MacOS\/Antigravity$/i.test(trimmed);
      }
      return /\/(?:antigravity|Antigravity)\/(?:antigravity|Antigravity)(?:\s|$)/.test(trimmed);
    });
  } catch {
    return false;
  }
}

export async function probeAgyNativeStatus(opts: {
  transport: AgyTransportMode;
  desktopIntegrationEnabled?: boolean;
  agyCommand?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  bundledNodeBin?: string | null;
}): Promise<AgyNativeIntegrationStatus> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const pluginDir = resolveAgyPluginDirectory(env, homeDir);
  const nodeBin = resolveStandaloneNodeExecutable(env, platform, {
    ...(opts.bundledNodeBin !== undefined ? { bundledNodeBin: opts.bundledNodeBin } : {}),
  });
  const lsPath = resolveAgyLanguageServerPath(env, platform, homeDir);
  const sidecarConnected = checkSidecarDescriptorAlive(pluginDir);
  const desktopRunning = await isAntigravityDesktopRunning(platform);

  const agyCmd = opts.agyCommand?.trim() || "agy";
  let pluginState: AgyPluginState = "not_installed";
  let pluginVersion: string | null = null;
  let detail: string | null = null;

  try {
    const { stdout } = await execFileAsync(agyCmd, ["plugin", "list", "--json"], {
      env: sanitizeChildEnv(process.env, env),
      windowsHide: true,
      timeout: 8000,
      maxBuffer: 2 << 20,
    });
    const list = JSON.parse(stdout) as Array<{ name?: unknown; enabled?: unknown; version?: unknown }>;
    if (!Array.isArray(list)) {
      pluginState = "error";
      detail = "Unexpected response from agy plugin list";
    } else {
      const found = list.find((item) => item?.name === AGY_SIDECAR_PLUGIN_NAME);
      if (!found) {
        pluginState = "not_installed";
      } else {
        pluginVersion = typeof found.version === "string" ? found.version : null;
        if (found.enabled === false) {
          pluginState = "disabled";
        } else if (isSidecarVersionCurrent(pluginVersion, AGY_SIDECAR_EXPECTED_VERSION)) {
          pluginState = "installed";
        } else {
          pluginState = "outdated";
        }
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      pluginState = "agy_missing";
    } else {
      pluginState = "error";
      detail = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    transport: opts.transport,
    desktop_integration_enabled: opts.desktopIntegrationEnabled === true,
    plugin_state: pluginState,
    plugin_version: pluginVersion,
    expected_plugin_version: AGY_SIDECAR_EXPECTED_VERSION,
    desktop_running: desktopRunning,
    sidecar_connected: sidecarConnected,
    node_available: nodeBin !== null,
    language_server_available: lsPath !== null,
    detail,
  };
}

export async function installAgySidecarPlugin(opts: {
  transport: AgyTransportMode;
  desktopIntegrationEnabled?: boolean;
  agyCommand?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  bundledNodeBin?: string | null;
}): Promise<{
  outcome: "installed" | "updated" | "current" | "disabled";
  status: AgyNativeIntegrationStatus;
}> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const nodeBin = resolveStandaloneNodeExecutable(env, platform, {
    ...(opts.bundledNodeBin !== undefined ? { bundledNodeBin: opts.bundledNodeBin } : {}),
  });
  if (!nodeBin) {
    throw new Error("Standalone Node.js runtime not found. Install Node.js to enable the Antigravity desktop plugin.");
  }
  const pluginDir = resolveAgyPluginDirectory(env, homeDir);
  const outcome = await installAgySidecar({
    directory: pluginDir,
    agyCommand: opts.agyCommand?.trim() || "agy",
    env,
    node: nodeBin,
  });
  const status = await probeAgyNativeStatus(opts);
  return { outcome, status };
}
