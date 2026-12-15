/**
 * One-click PATH installer & bundled Agent Skill installer for `orches` and `anywhere-cli` CLIs
 * shipped inside Agents Anywhere Desktop.
 *
 * Strategy:
 * - macOS / Linux: installs tiny `0755` POSIX wrapper scripts (`orches`, `anywhere-cli`) into the
 *   best writable directory already on `$PATH` (`/usr/local/bin`, `/opt/homebrew/bin`) or falls
 *   back to `~/.local/bin` (idempotently adding `~/.local/bin` to `~/.zshrc` / `~/.bashrc` if needed).
 * - Windows: installs `orches.cmd` and `anywhere-cli.cmd` into `%LOCALAPPDATA%\AgentsAnywhere\bin`
 *   and adds that directory to the per-user `Path` environment variable (no UAC/admin required).
 * - Every shim is tagged with a marker comment so update/uninstall NEVER touches unrelated user binaries.
 * - Legacy Desktop-managed `aa-connector` shims (from earlier beta installs) are automatically cleaned up.
 */

import { execFile } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type {
  DesktopCliCommandStatus,
  DesktopCliInstallResult,
  DesktopCliSkillInstallResult,
  DesktopCliSkillTargetStatus,
  DesktopCliStatus,
} from "../shared/bridge.js";

const execFileAsync = promisify(execFile);

export const POSIX_SHIM_MARKER = "# Managed by Agents Anywhere Desktop";
export const WIN_SHIM_MARKER = "REM Managed by Agents Anywhere Desktop";
const PROFILE_BLOCK_START = "# >>> Agents Anywhere CLI >>>";
const PROFILE_BLOCK_END = "# <<< Agents Anywhere CLI <<<";
const CLI_EXEC_TIMEOUT_MS = 15_000;

export interface CliInstallerOptions {
  execPath: string;
  cliEntry: string;
  /** Optional bundled native Go `orches` binary; when present, `orches` skips Electron entirely. */
  orchesBin?: string | null;
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional explicit directory override (primarily for tests). */
  binDirOverride?: string;
  /** Skip updating Windows user PATH registry via PowerShell (for tests). */
  skipWindowsRegistry?: boolean;
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function escapeWinCmdDoubleQuoted(value: string): string {
  return value.replace(/"/gu, '""');
}

export type DesktopCliCommandName = "orches" | "anywhere-cli";

export function renderPosixShim(
  command: DesktopCliCommandName,
  execPath: string,
  cliEntry: string,
  orchesBin?: string | null,
): string {
  if (command === "orches" && orchesBin) {
    return [
      "#!/bin/sh",
      POSIX_SHIM_MARKER,
      "set -eu",
      `exec ${posixSingleQuote(orchesBin)} "$@"`,
      "",
    ].join("\n");
  }
  const extraArg = command === "orches" ? " orches" : "";
  return [
    "#!/bin/sh",
    POSIX_SHIM_MARKER,
    "set -eu",
    "export ELECTRON_RUN_AS_NODE=1",
    `exec ${posixSingleQuote(execPath)} ${posixSingleQuote(cliEntry)}${extraArg} "$@"`,
    "",
  ].join("\n");
}

export function renderWindowsShim(
  command: DesktopCliCommandName,
  execPath: string,
  cliEntry: string,
  orchesBin?: string | null,
): string {
  if (command === "orches" && orchesBin) {
    return [
      "@echo off",
      WIN_SHIM_MARKER,
      `"${escapeWinCmdDoubleQuoted(orchesBin)}" %*`,
      "",
    ].join("\r\n");
  }
  const extraArg = command === "orches" ? " orches" : "";
  return [
    "@echo off",
    WIN_SHIM_MARKER,
    "setlocal",
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"${escapeWinCmdDoubleQuoted(execPath)}" "${escapeWinCmdDoubleQuoted(cliEntry)}"${extraArg} %*`,
    "",
  ].join("\r\n");
}

function shimFilename(command: DesktopCliCommandName | "aa-connector", platform: NodeJS.Platform): string {
  return platform === "win32" ? `${command}.cmd` : command;
}

function cleanupLegacyAaConnectorShim(binDir: string, platform: NodeJS.Platform): void {
  const legacyPath = path.join(binDir, shimFilename("aa-connector", platform));
  const existing = readUtf8Safe(legacyPath);
  if (isManagedShim(existing, platform)) {
    try {
      unlinkSync(legacyPath);
    } catch {
      // ignore if already gone
    }
  }
}

function readUtf8Safe(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function isManagedShim(content: string | null, platform: NodeJS.Platform): boolean {
  if (!content) return false;
  return platform === "win32"
    ? content.includes(WIN_SHIM_MARKER)
    : content.includes(POSIX_SHIM_MARKER);
}

function isDirWritable(dir: string): boolean {
  try {
    accessSync(dir, fsConstants.W_OK | fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function splitPathEnv(rawPath: string | undefined, platform: NodeJS.Platform): string[] {
  if (!rawPath) return [];
  const sep = platform === "win32" ? ";" : ":";
  return rawPath
    .split(sep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
    .filter(Boolean);
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform): string {
  const resolved = platform === "win32" ? path.win32.resolve(p) : path.resolve(p);
  const trimmed = resolved.replace(/[\\/]+$/u, "") || resolved;
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function isDirInPath(dir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const target = normalizePathForCompare(dir, platform);
  const pathVal = env.PATH ?? env.Path ?? "";
  return splitPathEnv(pathVal, platform).some((entry) => normalizePathForCompare(entry, platform) === target);
}

function posixCandidateDirs(homeDir: string, env: NodeJS.ProcessEnv): string[] {
  const pathDirs = splitPathEnv(env.PATH, "darwin").map((d) => path.resolve(d));
  const localBin = path.join(homeDir, ".local", "bin");
  const candidates: string[] = [];
  const add = (dir: string) => {
    const resolved = path.resolve(dir);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  // Prefer already-managed location first, then well-known writable PATH directories, then ~/.local/bin.
  for (const preferred of ["/usr/local/bin", "/opt/homebrew/bin", localBin]) {
    if (existsSync(path.join(preferred, "orches")) && isManagedShim(readUtf8Safe(path.join(preferred, "orches")), "darwin")) {
      add(preferred);
    }
  }
  for (const preferred of ["/opt/homebrew/bin", "/usr/local/bin"]) {
    if (pathDirs.includes(preferred) && isDirWritable(preferred)) {
      add(preferred);
    }
  }
  add(localBin);
  return candidates;
}

export function resolveInstallBinDir(opts: CliInstallerOptions): string {
  if (opts.binDirOverride) return path.resolve(opts.binDirOverride);
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homeDir, "AppData", "Local");
    return path.join(localAppData, "AgentsAnywhere", "bin");
  }

  const candidates = posixCandidateDirs(homeDir, env);
  return candidates[0] ?? path.join(homeDir, ".local", "bin");
}

function inspectCommand(
  command: DesktopCliCommandName,
  binDir: string,
  opts: CliInstallerOptions,
): DesktopCliCommandStatus {
  const platform = opts.platform ?? process.platform;
  const filePath = path.join(binDir, shimFilename(command, platform));
  const expected =
    platform === "win32"
      ? renderWindowsShim(command, opts.execPath, opts.cliEntry, opts.orchesBin)
      : renderPosixShim(command, opts.execPath, opts.cliEntry, opts.orchesBin);
  const existing = readUtf8Safe(filePath);

  if (existing === null) {
    return {
      command,
      path: filePath,
      installed: false,
      managed: false,
      upToDate: false,
      conflict: false,
    };
  }
  const managed = isManagedShim(existing, platform);
  return {
    command,
    path: filePath,
    installed: true,
    managed,
    upToDate: managed && existing === expected,
    conflict: !managed,
  };
}

function ensurePosixProfilePath(
  binDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): { updatedProfile: string | null; exportLine: string } {
  const normalizedHome = path.resolve(homeDir);
  const resolvedBin = path.resolve(binDir);
  const displayDir = resolvedBin.startsWith(`${normalizedHome}/`)
    ? `$HOME/${resolvedBin.slice(normalizedHome.length + 1)}`
    : resolvedBin;
  const exportLine = `export PATH="${displayDir}:$PATH"`;

  const shell = env.SHELL ?? "";
  const profileName = shell.endsWith("bash")
    ? existsSync(path.join(homeDir, ".bashrc"))
      ? ".bashrc"
      : ".bash_profile"
    : ".zshrc";
  const profilePath = path.join(homeDir, profileName);
  const current = readUtf8Safe(profilePath) ?? "";

  if (current.includes(PROFILE_BLOCK_START) || current.includes(resolvedBin) || current.includes(displayDir)) {
    return { updatedProfile: null, exportLine };
  }

  const block = [
    "",
    PROFILE_BLOCK_START,
    exportLine,
    PROFILE_BLOCK_END,
    "",
  ].join("\n");
  writeFileSync(profilePath, `${current.replace(/\n*$/u, "")}${block}`, "utf8");
  return { updatedProfile: profilePath, exportLine };
}

async function ensureWindowsUserPath(binDir: string): Promise<boolean> {
  const escaped = binDir.replace(/'/gu, "''");
  const script = [
    `$dir = '${escaped}'`,
    "$cur = [Environment]::GetEnvironmentVariable('Path', 'User')",
    "$parts = @()",
    "if ($cur) { $parts = $cur.Split(';') | Where-Object { $_ -and $_.Trim() -ne '' } }",
    "$exists = $parts | Where-Object { $_.TrimEnd('\\').ToLowerInvariant() -eq $dir.TrimEnd('\\').ToLowerInvariant() }",
    "if (-not $exists) {",
    "  $next = (($parts + $dir) -join ';')",
    "  [Environment]::SetEnvironmentVariable('Path', $next, 'User')",
    "  Write-Output 'UPDATED'",
    "} else {",
    "  Write-Output 'PRESENT'",
    "}",
  ].join("; ");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { timeout: CLI_EXEC_TIMEOUT_MS, windowsHide: true },
  );
  return stdout.includes("UPDATED");
}

async function runBundledOrchesJson<T>(
  opts: CliInstallerOptions,
  orchesArgs: string[],
): Promise<T> {
  const useNative = Boolean(opts.orchesBin && existsSync(opts.orchesBin));
  const env: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
  };
  if (useNative) {
    delete env.ELECTRON_RUN_AS_NODE;
  } else {
    env.ELECTRON_RUN_AS_NODE = "1";
  }
  if (opts.homeDir) {
    env.HOME = opts.homeDir;
    env.USERPROFILE = opts.homeDir;
  }
  const { stdout } = await execFileAsync(
    useNative ? (opts.orchesBin as string) : opts.execPath,
    useNative ? [...orchesArgs, "--json"] : [opts.cliEntry, "orches", ...orchesArgs, "--json"],
    { env, timeout: CLI_EXEC_TIMEOUT_MS, windowsHide: true },
  );
  const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; data?: T; error?: { message?: string } };
  if (!parsed?.ok) {
    throw new Error(parsed?.error?.message || "Bundled orches CLI command failed");
  }
  return parsed.data as T;
}

export async function getDesktopCliStatus(
  opts: CliInstallerOptions,
  options: { includeSkills?: boolean } = {},
): Promise<DesktopCliStatus> {
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const binDir = resolveInstallBinDir(opts);

  const orches = inspectCommand("orches", binDir, opts);
  const anywhereCli = inspectCommand("anywhere-cli", binDir, opts);
  const inPath = isDirInPath(binDir, env, platform);

  const normalizedHome = path.resolve(homeDir);
  const displayDir =
    platform !== "win32" && binDir.startsWith(`${normalizedHome}/`)
      ? `$HOME/${binDir.slice(normalizedHome.length + 1)}`
      : binDir;
  const pathExportLine = platform === "win32" ? `setx PATH "%PATH%;${binDir}"` : `export PATH="${displayDir}:$PATH"`;

  let skillTargets: DesktopCliSkillTargetStatus[] = [];
  const hasOrchesRunner = Boolean((opts.orchesBin && existsSync(opts.orchesBin)) || existsSync(opts.cliEntry));
  if (options.includeSkills !== false && hasOrchesRunner) {
    try {
      const data = await runBundledOrchesJson<{ targets: DesktopCliSkillTargetStatus[] }>(opts, ["skill", "status"]);
      if (Array.isArray(data?.targets)) skillTargets = data.targets;
    } catch {
      skillTargets = [];
    }
  }

  return {
    platform,
    binDir,
    inPath,
    installed: orches.installed && orches.managed && anywhereCli.installed && anywhereCli.managed,
    upToDate: orches.upToDate && anywhereCli.upToDate,
    needsShellRestart: false,
    pathExportLine,
    commands: {
      orches,
      anywhereCli,
      aaConnector: anywhereCli,
    },
    skillTargets,
  };
}

export async function installDesktopCli(opts: CliInstallerOptions): Promise<DesktopCliInstallResult> {
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const binDir = resolveInstallBinDir(opts);

  // Guard against overwriting non-managed existing binaries.
  const preOrches = inspectCommand("orches", binDir, opts);
  const preCli = inspectCommand("anywhere-cli", binDir, opts);
  const conflicts = [preOrches, preCli].filter((c) => c.conflict);
  if (conflicts.length > 0) {
    const status = await getDesktopCliStatus(opts);
    return {
      ok: false,
      error: `Refusing to overwrite non-managed file(s): ${conflicts.map((c) => c.path).join(", ")}`,
      status,
    };
  }

  mkdirSync(binDir, { recursive: true });
  for (const command of ["orches", "anywhere-cli"] as const) {
    const dest = path.join(binDir, shimFilename(command, platform));
    const content =
      platform === "win32"
        ? renderWindowsShim(command, opts.execPath, opts.cliEntry, opts.orchesBin)
        : renderPosixShim(command, opts.execPath, opts.cliEntry, opts.orchesBin);
    writeFileSync(dest, content, "utf8");
    if (platform !== "win32") {
      chmodSync(dest, 0o755);
    }
  }
  // Remove any legacy Desktop-managed `aa-connector` shim from earlier beta installs.
  cleanupLegacyAaConnectorShim(binDir, platform);

  let updatedShellProfile: string | null = null;
  let needsShellRestart = false;
  const alreadyInPath = isDirInPath(binDir, env, platform);

  if (!alreadyInPath) {
    if (platform === "win32") {
      if (!opts.skipWindowsRegistry) {
        try {
          const updated = await ensureWindowsUserPath(binDir);
          if (updated) needsShellRestart = true;
        } catch {
          needsShellRestart = true;
        }
      }
    } else {
      const res = ensurePosixProfilePath(binDir, homeDir, env);
      updatedShellProfile = res.updatedProfile;
      needsShellRestart = true;
    }
  }

  const status = await getDesktopCliStatus(opts);
  return {
    ok: true,
    updatedShellProfile,
    status: {
      ...status,
      needsShellRestart,
    },
  };
}

export async function uninstallDesktopCli(opts: CliInstallerOptions): Promise<DesktopCliInstallResult> {
  const platform = opts.platform ?? process.platform;
  const binDir = resolveInstallBinDir(opts);

  for (const command of ["orches", "anywhere-cli"] as const) {
    const info = inspectCommand(command, binDir, opts);
    if (info.installed && info.managed) {
      try {
        unlinkSync(info.path);
      } catch {
        // ignore if already gone
      }
    }
  }
  cleanupLegacyAaConnectorShim(binDir, platform);

  const status = await getDesktopCliStatus(opts);
  return {
    ok: true,
    updatedShellProfile: null,
    status,
  };
}

export async function installDesktopCliSkill(
  opts: CliInstallerOptions,
  targets?: readonly string[],
): Promise<DesktopCliSkillInstallResult> {
  const args = ["skill", "install"];
  if (targets && targets.length > 0) {
    args.push("--target", targets.join(","));
  }
  try {
    const data = await runBundledOrchesJson<{
      entries: Array<{ id: string; label: string; dir: string; status: string }>;
    }>(opts, args);
    const status = await getDesktopCliStatus(opts);
    return {
      ok: true,
      entries: data.entries ?? [],
      status,
    };
  } catch (err) {
    const status = await getDesktopCliStatus(opts, { includeSkills: false });
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      entries: [],
      status,
    };
  }
}
