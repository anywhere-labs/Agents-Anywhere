/**
 * Path resolution for development checkouts and packaged Electron builds.
 *
 * Per spec §1.8 & §9, Desktop shares the exact same default Connector `dataDir` as `anywhere-cli`:
 * `~/.agents-anywhere/connector-v3` (overrideable via `AA_CONNECTOR_DATA_DIR`).
 */

import { existsSync } from "node:fs";
import os from "node:os";
import * as path from "node:path";

import {
  getDesktopChannelProfile,
  resolveDesktopChannel,
  type DesktopChannel,
} from "./channel.js";

function resolveSiblingPackageDir(appRoot: string, stableName: string, alphaName: string): string {
  const parent = path.resolve(appRoot, "..");
  const isAlphaLayout =
    path.basename(appRoot).endsWith("-alpha") || path.basename(parent) === "alpha";
  if (isAlphaLayout) {
    const alphaDir = path.join(parent, alphaName);
    if (existsSync(alphaDir)) return alphaDir;
  }
  return path.join(parent, stableName);
}

export function resolveConnectorDataDir(
  env: NodeJS.ProcessEnv = process.env,
  channel?: DesktopChannel,
): string {
  const explicit = env.AA_CONNECTOR_DATA_DIR?.trim() || env.AA_DESKTOP_CONNECTOR_DATA_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const resolvedChannel = channel ?? resolveDesktopChannel([], env);
  const dotDirName = getDesktopChannelProfile(resolvedChannel).dotDirName;
  return path.join(os.homedir(), dotDirName, "connector-v3");
}

export function resolveWebRoot(appRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return env.AA_DESKTOP_WEB_DIR?.trim()
    ? path.resolve(env.AA_DESKTOP_WEB_DIR.trim())
    : path.join(appRoot, "build", "web");
}

export function resolveConnectorEntry(options: {
  isPackaged: boolean;
  resourcesPath: string;
  appRoot: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options.env ?? process.env;
  if (env.AA_DESKTOP_CONNECTOR_ENTRY?.trim()) {
    return path.resolve(env.AA_DESKTOP_CONNECTOR_ENTRY.trim());
  }
  if (options.isPackaged) {
    return path.join(options.resourcesPath, "connector", "desktop-entry.mjs");
  }
  const bundled = path.join(options.appRoot, "build", "connector", "desktop-entry.mjs");
  if (existsSync(bundled)) return bundled;
  // Dev fallback: run sibling connector-v3 (or connector-alpha) compiled CLI directly.
  const connectorDir = resolveSiblingPackageDir(options.appRoot, "connector-v3", "connector-alpha");
  return path.join(connectorDir, "dist", "src", "cli.js");
}

/**
 * Resolves the standalone CLI entry (`cli-entry.mjs` without parent-PID watchdog in packaged builds,
 * or sibling `connector-v3/dist/src/cli.js` in development) invoked by PATH-installed `orches` and
 * `anywhere-cli` shims.
 */
export function resolveConnectorCliEntry(options: {
  isPackaged: boolean;
  resourcesPath: string;
  appRoot: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options.env ?? process.env;
  if (env.AA_DESKTOP_CONNECTOR_CLI_ENTRY?.trim()) {
    return path.resolve(env.AA_DESKTOP_CONNECTOR_CLI_ENTRY.trim());
  }
  if (options.isPackaged) {
    const cliEntry = path.join(options.resourcesPath, "connector", "cli-entry.mjs");
    if (existsSync(cliEntry)) return cliEntry;
    return path.join(options.resourcesPath, "connector", "desktop-entry.mjs");
  }
  const bundled = path.join(options.appRoot, "build", "connector", "cli-entry.mjs");
  if (existsSync(bundled)) return bundled;
  const connectorDir = resolveSiblingPackageDir(options.appRoot, "connector-v3", "connector-alpha");
  return path.join(connectorDir, "dist", "src", "cli.js");
}

/**
 * Resolves the bundled `frpc` binary shipped with Desktop (`@corsair-dev/frpc-<platform>-<arch>`).
 * Returns `null` when no bundled binary exists for the current platform/architecture so the
 * Connector falls back to `AA_FRPC_BIN` or `frpc` on `$PATH`.
 */
export function resolveBundledFrpcPath(options: {
  isPackaged: boolean;
  resourcesPath: string;
  appRoot: string;
  platform?: NodeJS.Platform;
  arch?: string;
}): string | null {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const pkgSegment = `frpc-${platform}-${arch}`;
  const binName = platform === "win32" ? "frpc.exe" : "frpc";
  const candidates = options.isPackaged
    ? [path.join(options.resourcesPath, "connector", "node_modules", "@corsair-dev", pkgSegment, binName)]
    : [
        path.join(options.appRoot, "build", "connector", "node_modules", "@corsair-dev", pkgSegment, binName),
        path.join(options.appRoot, "node_modules", "@corsair-dev", pkgSegment, binName),
      ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves the bundled native Go `orches` CLI binary (`connector/bin/orches-<platform>-<arch>[.exe]`).
 * Returns `null` when unavailable so the CLI installer cleanly falls back to the Electron-backed shim.
 */
export function resolveBundledOrchesBinPath(options: {
  isPackaged: boolean;
  resourcesPath: string;
  appRoot: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  const env = options.env ?? process.env;
  if (env.AA_ORCHES_BIN?.trim()) {
    const explicit = path.resolve(env.AA_ORCHES_BIN.trim());
    if (existsSync(explicit)) return explicit;
  }
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const ext = platform === "win32" ? ".exe" : "";
  const archBin = `orches-${platform}-${arch}${ext}`;
  const plainBin = `orches${ext}`;
  const candidates = options.isPackaged
    ? [
        path.join(options.resourcesPath, "connector", "bin", archBin),
        path.join(options.resourcesPath, "connector", "bin", plainBin),
      ]
    : [
        path.join(options.appRoot, "build", "connector", "bin", archBin),
        path.join(options.appRoot, "build", "connector", "bin", plainBin),
        path.join(resolveSiblingPackageDir(options.appRoot, "orches-cli", "orches-cli-alpha"), "bin", plainBin),
      ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveIconPath(
  appRoot: string,
  options?: {
    isPackaged?: boolean;
    resourcesPath?: string;
    platform?: NodeJS.Platform;
  },
): string {
  const platform = options?.platform ?? process.platform;
  const filename = platform === "win32" ? "icon.ico" : "icon.png";
  if (options?.isPackaged && options.resourcesPath) {
    const packaged = path.join(options.resourcesPath, "resources", filename);
    if (existsSync(packaged)) return packaged;
  }
  return path.join(appRoot, "resources", filename);
}

/**
 * Resolves the OS tray / menu-bar status icon:
 * - macOS: monochrome `trayTemplate.png` (paired with `trayTemplate@2x.png` for Retina), matching the `>_` glyph.
 * - Windows / Linux: theme-matched browser favicon `>_` PNG (`tray-dark.png` on dark taskbars, `tray-light.png` on light taskbars).
 */
export function resolveTrayIconPath(
  appRoot: string,
  options?: {
    isPackaged?: boolean;
    resourcesPath?: string;
    platform?: NodeJS.Platform;
    dark?: boolean;
  },
): string {
  const platform = options?.platform ?? process.platform;
  const filename =
    platform === "darwin"
      ? "trayTemplate.png"
      : options?.dark === false
        ? "tray-light.png"
        : "tray-dark.png";
  if (options?.isPackaged && options.resourcesPath) {
    const packaged = path.join(options.resourcesPath, "resources", filename);
    if (existsSync(packaged)) return packaged;
  }
  const local = path.join(appRoot, "resources", filename);
  if (existsSync(local)) return local;
  return resolveIconPath(appRoot, options);
}

export function resolveConfigPath(appRoot: string): string {
  return path.join(appRoot, "config.json");
}

export function resolveBuildInfoPath(appRoot: string): string {
  return path.join(appRoot, "build", "build-info.json");
}

export function resolveConnectorLogsDir(dataDir: string): string {
  return path.join(dataDir, "logs");
}

/**
 * Matches `connector-v3`'s scratch workspace root:
 * - Default production `dataDir` (`~/.agents-anywhere/connector-v3`) -> `~/.agents-anywhere/workspaces`
 * - Isolated / custom `dataDir` -> `<dataDir>/workspaces`
 */
export function resolveScratchWorkspacesDir(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  if (path.basename(resolved) === "connector-v3") {
    return path.join(path.dirname(resolved), "workspaces");
  }
  return path.join(resolved, "workspaces");
}
