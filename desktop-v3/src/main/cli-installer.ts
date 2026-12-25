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
import { randomBytes } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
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
import {
  DEFAULT_DESKTOP_CHANNEL,
  getDesktopChannelProfile,
  resolveDesktopChannel,
  type DesktopChannel,
  type DesktopChannelProfile,
} from "./channel.js";

const execFileAsync = promisify(execFile);

const DEFAULT_CHANNEL_PROFILE = getDesktopChannelProfile(DEFAULT_DESKTOP_CHANNEL);

export const POSIX_SHIM_MARKER = `# Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}`;
export const WIN_SHIM_MARKER = `REM Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}`;
const MAX_MANAGED_SHIM_BYTES = 8 * 1024;
const MAX_SHELL_PROFILE_BYTES = 1024 * 1024;
const CLI_EXEC_TIMEOUT_MS = 15_000;
const WIN_REG_QUERY_TIMEOUT_MS = 3_000;

function channelShimMarkers(channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL) {
  const profile = getDesktopChannelProfile(channel);
  const connectorMarker = profile.cliManagedMarker.replace(/\s+Desktop$/u, "");
  return {
    posixDesktop: `# Managed by ${profile.cliManagedMarker}`,
    posixConnector: `# Managed by ${connectorMarker}`,
    winDesktop: `REM Managed by ${profile.cliManagedMarker}`,
    winConnector: `REM Managed by ${connectorMarker}`,
    profileBlockStart: `# >>> ${profile.cliPathMarker} >>>`,
    profileBlockEnd: `# <<< ${profile.cliPathMarker} <<<`,
  };
}

function resolveInstallerChannel(opts: Pick<CliInstallerOptions, "channel" | "env">): DesktopChannel {
  if (opts.channel) return opts.channel;
  return resolveDesktopChannel([], opts.env ?? process.env);
}

function physicalCommandName(command: DesktopCliCommandName, profile: DesktopChannelProfile): string {
  return command === "orches" ? profile.cliCommandNames.orches : profile.cliCommandNames.connector;
}

export interface CliInstallerOptions {
  channel?: DesktopChannel;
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
  /** Optional Windows HKCU\\Environment\\Path check override (primarily for deterministic tests). */
  windowsUserPathChecker?: (binDir: string) => boolean | Promise<boolean>;
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function escapeWinCmdDoubleQuoted(value: string): string {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("Refusing to render Windows shim with control characters in path");
  }
  return value.replace(/%/gu, "%%").replace(/"/gu, '""');
}

export type DesktopCliCommandName = "orches" | "anywhere-cli";

export function renderPosixShim(
  command: DesktopCliCommandName,
  execPath: string,
  cliEntry: string,
  orchesBin?: string | null,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): string {
  const markers = channelShimMarkers(channel);
  const isAlpha = channel === "alpha";
  if (command === "orches" && orchesBin) {
    const lines = [
      "#!/bin/sh",
      markers.posixDesktop,
      "set -eu",
    ];
    if (isAlpha) {
      lines.push("export AA_CHANNEL=alpha");
      lines.push(`exec ${posixSingleQuote(orchesBin)} --alpha "$@"`);
    } else {
      lines.push(`exec ${posixSingleQuote(orchesBin)} "$@"`);
    }
    lines.push("");
    return lines.join("\n");
  }
  const extraArg = isAlpha
    ? command === "orches"
      ? " --alpha orches"
      : " --alpha"
    : command === "orches"
      ? " orches"
      : "";
  const lines = [
    "#!/bin/sh",
    markers.posixDesktop,
    "set -eu",
    "export ELECTRON_RUN_AS_NODE=1",
  ];
  if (isAlpha) {
    lines.push("export AA_CHANNEL=alpha");
  }
  lines.push(`exec ${posixSingleQuote(execPath)} ${posixSingleQuote(cliEntry)}${extraArg} "$@"`);
  lines.push("");
  return lines.join("\n");
}

export function renderWindowsShim(
  command: DesktopCliCommandName,
  execPath: string,
  cliEntry: string,
  orchesBin?: string | null,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): string {
  const markers = channelShimMarkers(channel);
  const isAlpha = channel === "alpha";
  if (command === "orches" && orchesBin) {
    const lines = [
      "@echo off",
      markers.winDesktop,
      "setlocal DisableDelayedExpansion",
    ];
    if (isAlpha) {
      lines.push('set "AA_CHANNEL=alpha"');
      lines.push(`"${escapeWinCmdDoubleQuoted(orchesBin)}" --alpha %*`);
    } else {
      lines.push(`"${escapeWinCmdDoubleQuoted(orchesBin)}" %*`);
    }
    lines.push("");
    return lines.join("\r\n");
  }
  const extraArg = isAlpha
    ? command === "orches"
      ? " --alpha orches"
      : " --alpha"
    : command === "orches"
      ? " orches"
      : "";
  const lines = [
    "@echo off",
    markers.winDesktop,
    "setlocal DisableDelayedExpansion",
    'set "ELECTRON_RUN_AS_NODE=1"',
  ];
  if (isAlpha) {
    lines.push('set "AA_CHANNEL=alpha"');
  }
  lines.push(
    `"${escapeWinCmdDoubleQuoted(execPath)}" "${escapeWinCmdDoubleQuoted(cliEntry)}"${extraArg} %*`,
  );
  lines.push("");
  return lines.join("\r\n");
}

function shimFilename(commandName: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? `${commandName}.cmd` : commandName;
}

type DesktopShimInspection =
  | { state: "absent" }
  | { state: "managed"; content: string; executable: boolean }
  | { state: "non_managed" }
  | { state: "unreadable"; error: string };

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") return /\.(?:exe|cmd|bat|com)$/iu.test(filePath);
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isManagedShim(
  content: string | null,
  platform: NodeJS.Platform,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): boolean {
  if (!content || content.includes("\0")) return false;
  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length < 3 || lines.length > 8) return false;
  const markers = channelShimMarkers(channel);
  if (platform === "win32") {
    return (
      lines[0] === "@echo off" &&
      (lines[1] === markers.winDesktop || lines[1] === markers.winConnector)
    );
  }
  return (
    lines[0] === "#!/bin/sh" &&
    (lines[1] === markers.posixDesktop || lines[1] === markers.posixConnector)
  );
}

function inspectShimFile(
  filePath: string,
  platform: NodeJS.Platform,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): DesktopShimInspection {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { state: "absent" };
    return { state: "unreadable", error: err instanceof Error ? err.message : String(err) };
  }
  if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_MANAGED_SHIM_BYTES) {
    return { state: "non_managed" };
  }
  try {
    const content = readFileSync(filePath, "utf8");
    if (isManagedShim(content, platform, channel)) {
      return { state: "managed", content, executable: isExecutableFile(filePath, platform) };
    }
    return { state: "non_managed" };
  } catch (err) {
    return { state: "unreadable", error: err instanceof Error ? err.message : String(err) };
  }
}

function cleanupLegacyAaConnectorShim(
  binDir: string,
  platform: NodeJS.Platform,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): void {
  if (channel !== "release") return;
  const legacyPath = path.join(binDir, shimFilename("aa-connector", platform));
  if (inspectShimFile(legacyPath, platform, channel).state === "managed") {
    try {
      unlinkSync(legacyPath);
    } catch {
      // ignore if already gone
    }
  }
}

function writeManagedShimAtomically(
  dest: string,
  content: string,
  platform: NodeJS.Platform,
  expectExistingManaged: boolean,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): void {
  const mode = platform === "win32" ? 0o644 : 0o755;
  if (!expectExistingManaged) {
    writeFileSync(dest, content, { encoding: "utf8", mode, flag: "wx" });
    if (platform !== "win32") chmodSync(dest, 0o755);
    return;
  }
  if (inspectShimFile(dest, platform, channel).state !== "managed") {
    throw new Error(`Refusing to overwrite non-managed file: ${dest}`);
  }
  const tmp = path.join(
    path.dirname(dest),
    `.${path.basename(dest)}.aa-tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode, flag: "wx" });
    if (platform !== "win32") chmodSync(tmp, 0o755);
    renameSync(tmp, dest);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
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

function posixCandidateDirs(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  profile: DesktopChannelProfile = DEFAULT_CHANNEL_PROFILE,
): string[] {
  const pathDirs = splitPathEnv(env.PATH, "darwin").map((d) => path.resolve(d));
  const localBin = path.join(homeDir, ".local", "bin");
  const candidates: string[] = [];
  const add = (dir: string) => {
    const resolved = path.resolve(dir);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  // Prefer already-managed location first, then well-known writable PATH directories, then ~/.local/bin.
  for (const preferred of ["/usr/local/bin", "/opt/homebrew/bin", localBin]) {
    if (
      inspectShimFile(path.join(preferred, profile.cliCommandNames.orches), "darwin", profile.channel).state ===
      "managed"
    ) {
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
  const profile = getDesktopChannelProfile(resolveInstallerChannel(opts));

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(homeDir, "AppData", "Local");
    return path.join(localAppData, profile.cliWinBinDirName, "bin");
  }

  const candidates = posixCandidateDirs(homeDir, env, profile);
  return candidates[0] ?? path.join(homeDir, ".local", "bin");
}

function inspectCommand(
  command: DesktopCliCommandName,
  binDir: string,
  opts: CliInstallerOptions,
): DesktopCliCommandStatus {
  const platform = opts.platform ?? process.platform;
  const channel = resolveInstallerChannel(opts);
  const profile = getDesktopChannelProfile(channel);
  const physicalName = physicalCommandName(command, profile);
  const filePath = path.join(binDir, shimFilename(physicalName, platform));
  const expected =
    platform === "win32"
      ? renderWindowsShim(command, opts.execPath, opts.cliEntry, opts.orchesBin, channel)
      : renderPosixShim(command, opts.execPath, opts.cliEntry, opts.orchesBin, channel);
  const inspected = inspectShimFile(filePath, platform, channel);

  if (inspected.state === "absent") {
    return {
      command,
      path: filePath,
      installed: false,
      managed: false,
      upToDate: false,
      conflict: false,
    };
  }
  if (inspected.state === "managed") {
    return {
      command,
      path: filePath,
      installed: true,
      managed: true,
      upToDate: inspected.executable && inspected.content === expected,
      conflict: false,
    };
  }
  return {
    command,
    path: filePath,
    installed: true,
    managed: false,
    upToDate: false,
    conflict: true,
  };
}

function stripShellComment(line: string): string {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/u.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitShellStatements(code: string): string[] {
  const out: string[] = [];
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|") {
      const seg = code.slice(start, i).trim();
      if (seg) out.push(seg);
      if ((ch === "&" || ch === "|") && code[i + 1] === ch) i += 1;
      start = i + 1;
    }
  }
  const tail = code.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function extractFirstShellValue(rhs: string): string {
  const trimmed = rhs.trimStart();
  if (!trimmed) return "";
  if (trimmed.startsWith("(")) {
    let quote: "'" | '"' | null = null;
    let escaped = false;
    let depth = 0;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && quote !== "'") {
        escaped = true;
        continue;
      }
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) return trimmed.slice(0, i + 1);
      }
    }
    return trimmed;
  }
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      return trimmed.slice(0, i);
    }
  }
  return trimmed;
}

function isInsideSingleQuotes(str: string, pos: number): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < pos; i++) {
    const ch = str[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    }
  }
  return quote === "'";
}

function containsExactPathToken(codePart: string, token: string): boolean {
  if (!token) return false;
  const needsVarExpansion = token.includes("$");
  let idx = codePart.indexOf(token);
  while (idx !== -1) {
    const before = idx === 0 ? "" : codePart[idx - 1] ?? "";
    let afterIdx = idx + token.length;
    if (codePart[afterIdx] === "/") afterIdx += 1;
    const after = afterIdx >= codePart.length ? "" : codePart[afterIdx] ?? "";
    const beforeOk = !before || /[=:"'(\s]/u.test(before);
    const afterOk = !after || /[:;"')\s]/u.test(after);
    if (beforeOk && afterOk && (!needsVarExpansion || !isInsideSingleQuotes(codePart, idx))) {
      return true;
    }
    idx = codePart.indexOf(token, idx + 1);
  }
  return false;
}

function rhsPreservesExistingPath(rhs: string, allowZshLowercasePath: boolean): boolean {
  const patterns = allowZshLowercasePath
    ? ["$PATH", "${PATH}", "$path", "${path}"]
    : ["$PATH", "${PATH}"];
  for (const pat of patterns) {
    let idx = rhs.indexOf(pat);
    while (idx !== -1) {
      const after = rhs[idx + pat.length] ?? "";
      const boundaryOk = pat.endsWith("}") || !/[A-Za-z0-9_]/u.test(after);
      if (boundaryOk && !isInsideSingleQuotes(rhs, idx)) {
        return true;
      }
      idx = rhs.indexOf(pat, idx + 1);
    }
  }
  return false;
}

type PathStatementEffect = "adds_target" | "overwrites_without_prev" | "none";

function classifyPathStatement(
  statement: string,
  resolvedBin: string,
  displayDir: string,
  allowZshLowercasePath: boolean,
): PathStatementEffect {
  const prefixMatch = /^(?:export\s+|typeset\s+(?:-[a-zA-Z]+\s+)*)/u.exec(statement);
  const hasKeywordPrefix = Boolean(prefixMatch);
  const rest = prefixMatch ? statement.slice(prefixMatch[0].length) : statement;
  const upperMatch = /^PATH(\+?=)(.*)$/u.exec(rest);
  if (upperMatch) {
    const op = upperMatch[1]!;
    const rawRhs = upperMatch[2] ?? "";
    const rhs = extractFirstShellValue(rawRhs);
    if (!hasKeywordPrefix && rawRhs.trimStart().slice(rhs.length).trim().length > 0) {
      return "none";
    }
    if (containsExactPathToken(rhs, resolvedBin) || containsExactPathToken(rhs, displayDir)) {
      return "adds_target";
    }
    if (op === "=" && !rhsPreservesExistingPath(rhs, allowZshLowercasePath)) {
      return "overwrites_without_prev";
    }
    return "none";
  }
  if (allowZshLowercasePath) {
    const zshArrayMatch = /^path(\+?=)(\s*\(.*)$/u.exec(rest);
    if (zshArrayMatch) {
      const op = zshArrayMatch[1]!;
      const rawRhs = zshArrayMatch[2] ?? "";
      const rhs = extractFirstShellValue(rawRhs);
      if (!hasKeywordPrefix && rawRhs.trimStart().slice(rhs.length).trim().length > 0) {
        return "none";
      }
      if (containsExactPathToken(rhs, resolvedBin) || containsExactPathToken(rhs, displayDir)) {
        return "adds_target";
      }
      if (op === "=" && !rhsPreservesExistingPath(rhs, true)) {
        return "overwrites_without_prev";
      }
      return "none";
    }
  }
  return "none";
}

function buildWindowsUserPathScript(
  binDir: string,
  options: { includeBroadcast?: boolean } = {},
): string {
  if (/[\r\n\0]/u.test(binDir)) {
    throw new Error("Refusing to write Windows PATH containing control characters");
  }
  const escaped = binDir.replace(/'/gu, "''");
  const broadcastBlock =
    options.includeBroadcast === false
      ? ""
      : " try { $sig = '[DllImport(\"user32.dll\",SetLastError=true,CharSet=CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'; $u32 = Add-Type -MemberDefinition $sig -Name 'AAEnvNotify' -Namespace 'Win32' -PassThru -ErrorAction SilentlyContinue; if ($u32) { $res = [UIntPtr]::Zero; [void]$u32::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 2000, [ref]$res) } } catch {};";
  return [
    `$dir = '${escaped}';`,
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true);",
    "if (-not $key) { throw 'Cannot open HKCU\\Environment' };",
    "try {",
    "$raw = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);",
    "$kind = try { $key.GetValueKind('Path') } catch { [Microsoft.Win32.RegistryValueKind]::ExpandString };",
    "$cur = if ($null -eq $raw) { '' } else { [string]$raw };",
    "$parts = @($cur.Split(';') | Where-Object { $_ -and $_.Trim() -ne '' });",
    "$targetNorm = $dir.TrimEnd('\\').ToLowerInvariant();",
    "$exists = @($parts | Where-Object { $_.Trim().Trim([char]34).TrimEnd('\\').ToLowerInvariant() -eq $targetNorm }).Count -gt 0;",
    `if (-not $exists) { $next = (@($parts) + @($dir)) -join ';'; if ($kind -ne [Microsoft.Win32.RegistryValueKind]::String -and $kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) { $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString }; $key.SetValue('Path', $next, $kind);${broadcastBlock} Write-Output 'UPDATED' } else { Write-Output 'PRESENT' }`,
    "} finally { $key.Close() }",
  ].join(" ");
}

function formatShellPathHint(binDir: string, homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return buildWindowsUserPathScript(binDir, { includeBroadcast: false });
  }
  const normalizedHome = path.resolve(homeDir);
  const resolvedBin = path.resolve(binDir);
  const displayDir = resolvedBin.startsWith(`${normalizedHome}/`)
    ? `$HOME/${resolvedBin.slice(normalizedHome.length + 1)}`
    : resolvedBin;
  const shellBase = path.basename(env.SHELL ?? "").toLowerCase();
  if (shellBase === "fish") {
    return `fish_add_path ${posixSingleQuote(resolvedBin)}`;
  }
  return `export PATH="${displayDir}:$PATH"`;
}

function hasActivePathEntryInProfile(
  content: string,
  resolvedBin: string,
  displayDir: string,
  shellBase = "zsh",
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): boolean {
  const allowZshLowercasePath = shellBase.toLowerCase() === "zsh";
  const markers = channelShimMarkers(channel);
  let active = false;
  let inManagedBlock = false;
  let managedBlockHasPath = false;
  let managedBlockOverwrote = false;
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === markers.profileBlockStart) {
      inManagedBlock = true;
      managedBlockHasPath = false;
      managedBlockOverwrote = false;
      continue;
    }
    if (line === markers.profileBlockEnd) {
      if (inManagedBlock) {
        if (managedBlockHasPath) active = true;
        else if (managedBlockOverwrote) active = false;
      }
      inManagedBlock = false;
      managedBlockHasPath = false;
      managedBlockOverwrote = false;
      continue;
    }
    if (line.startsWith("#")) continue;
    const codePart = stripShellComment(line).trim();
    if (!codePart) continue;
    for (const stmt of splitShellStatements(codePart)) {
      const effect = classifyPathStatement(stmt, resolvedBin, displayDir, allowZshLowercasePath);
      if (effect === "adds_target") {
        if (inManagedBlock) {
          managedBlockHasPath = true;
          managedBlockOverwrote = false;
        } else {
          active = true;
        }
      } else if (effect === "overwrites_without_prev") {
        if (inManagedBlock) {
          managedBlockHasPath = false;
          managedBlockOverwrote = true;
        } else {
          active = false;
        }
      }
    }
  }
  return active;
}

function resolvePosixShellProfilePath(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const shellBase = path.basename(env.SHELL ?? "").toLowerCase();
  if (shellBase === "zsh") {
    return path.join(homeDir, ".zshrc");
  }
  if (shellBase === "bash") {
    const bashrc = path.join(homeDir, ".bashrc");
    const bashProfile = path.join(homeDir, ".bash_profile");
    const profile = path.join(homeDir, ".profile");
    return existsSync(bashrc)
      ? bashrc
      : existsSync(bashProfile)
        ? bashProfile
        : existsSync(profile)
          ? profile
          : platform === "darwin"
            ? bashProfile
            : bashrc;
  }
  return null;
}

function isPosixProfileConfigured(
  binDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): boolean {
  const profilePath = resolvePosixShellProfilePath(homeDir, env, platform);
  if (!profilePath) return true;
  try {
    const lst = lstatSync(profilePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_SHELL_PROFILE_BYTES) return false;
    const buf = readFileSync(profilePath);
    if (buf.includes(0)) return false;
    const normalizedHome = path.resolve(homeDir);
    const resolvedBin = path.resolve(binDir);
    const displayDir = resolvedBin.startsWith(`${normalizedHome}/`)
      ? `$HOME/${resolvedBin.slice(normalizedHome.length + 1)}`
      : resolvedBin;
    const shellBase = path.basename(env.SHELL ?? "").toLowerCase();
    return hasActivePathEntryInProfile(buf.toString("utf8"), resolvedBin, displayDir, shellBase, channel);
  } catch {
    return false;
  }
}

function ensurePosixProfilePath(
  binDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  channel: DesktopChannel = DEFAULT_DESKTOP_CHANNEL,
): { updatedProfile: string | null; exportLine: string; error: string | null } {
  const normalizedHome = path.resolve(homeDir);
  const resolvedBin = path.resolve(binDir);
  const displayDir = resolvedBin.startsWith(`${normalizedHome}/`)
    ? `$HOME/${resolvedBin.slice(normalizedHome.length + 1)}`
    : resolvedBin;
  const exportLine = formatShellPathHint(binDir, homeDir, env, platform);

  const profilePath = resolvePosixShellProfilePath(homeDir, env, platform);
  if (!profilePath) {
    return { updatedProfile: null, exportLine, error: null };
  }

  let exists = false;
  let current = "";
  let currentByteLength = 0;
  try {
    const lst = lstatSync(profilePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { updatedProfile: null, exportLine, error: `Refusing to modify non-regular shell profile: ${profilePath}` };
    }
    if (lst.size > MAX_SHELL_PROFILE_BYTES) {
      return { updatedProfile: null, exportLine, error: `Refusing to read oversized shell profile (>1 MiB): ${profilePath}` };
    }
    const buf = readFileSync(profilePath);
    if (buf.includes(0)) {
      return { updatedProfile: null, exportLine, error: `Refusing to modify binary shell profile: ${profilePath}` };
    }
    exists = true;
    current = buf.toString("utf8");
    currentByteLength = buf.byteLength;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return {
        updatedProfile: null,
        exportLine,
        error: `Cannot read shell profile ${profilePath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const shellBase = path.basename(env.SHELL ?? "").toLowerCase();
  if (hasActivePathEntryInProfile(current, resolvedBin, displayDir, shellBase, channel)) {
    return { updatedProfile: null, exportLine, error: null };
  }

  const markers = channelShimMarkers(channel);
  const block = [
    markers.profileBlockStart,
    exportLine,
    markers.profileBlockEnd,
    "",
  ].join("\n");
  const prefix = !exists || current.length === 0 ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  const payload = `${prefix}${block}`;
  if (currentByteLength + Buffer.byteLength(payload, "utf8") > MAX_SHELL_PROFILE_BYTES) {
    return {
      updatedProfile: null,
      exportLine,
      error: `Refusing to update shell profile ${profilePath}: appending PATH block would exceed 1 MiB limit`,
    };
  }
  try {
    if (!exists) {
      writeFileSync(profilePath, payload, { encoding: "utf8", flag: "wx" });
    } else {
      appendFileSync(profilePath, payload, "utf8");
    }
    return { updatedProfile: profilePath, exportLine, error: null };
  } catch (err) {
    return {
      updatedProfile: null,
      exportLine,
      error: `Failed to update shell profile ${profilePath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function ensureWindowsUserPath(binDir: string): Promise<boolean> {
  const script = buildWindowsUserPathScript(binDir);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { timeout: CLI_EXEC_TIMEOUT_MS, windowsHide: true },
  );
  return stdout.includes("UPDATED");
}

async function runBundledOrchesJson<T>(
  opts: CliInstallerOptions,
  orchesArgs: string[],
): Promise<T> {
  const useNative = Boolean(opts.orchesBin && existsSync(opts.orchesBin));
  const channel = resolveInstallerChannel(opts);
  const env: NodeJS.ProcessEnv = {
    ...(opts.env ?? process.env),
    ...(channel === "alpha" ? { AA_CHANNEL: "alpha" } : {}),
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
  const channelArgs = channel === "alpha" ? ["--alpha"] : [];
  const { stdout } = await execFileAsync(
    useNative ? (opts.orchesBin as string) : opts.execPath,
    useNative
      ? [...channelArgs, ...orchesArgs, "--json"]
      : [opts.cliEntry, ...channelArgs, "orches", ...orchesArgs, "--json"],
    { env, timeout: CLI_EXEC_TIMEOUT_MS, windowsHide: true },
  );
  const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; data?: T; error?: { message?: string } };
  if (!parsed?.ok) {
    throw new Error(parsed?.error?.message || "Bundled orches CLI command failed");
  }
  return parsed.data as T;
}

function expandKnownWindowsEnvVars(entry: string, env: NodeJS.ProcessEnv): string {
  return entry.replace(/%([^%]+)%/gu, (full, name: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key && env[key] ? env[key]! : full;
  });
}

function buildWindowsReadUserPathScript(): string {
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false);",
    "if ($key) { try { $v = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -ne $v) { [Console]::Out.Write([string]$v) } } finally { $key.Close() } }",
  ].join(" ");
}

function windowsPathContainsDir(rawPath: string, binDir: string, env: NodeJS.ProcessEnv): boolean {
  if (!rawPath) return false;
  const target = normalizePathForCompare(binDir, "win32");
  return splitPathEnv(rawPath, "win32").some((entry) => {
    if (normalizePathForCompare(entry, "win32") === target) return true;
    const expanded = expandKnownWindowsEnvVars(entry, env);
    return expanded !== entry && normalizePathForCompare(expanded, "win32") === target;
  });
}

const inFlightWinRegistryChecks = new Map<string, Promise<boolean>>();

async function isBinDirInWindowsRegistryPathAsync(
  binDir: string,
  env: NodeJS.ProcessEnv,
  fresh = false,
): Promise<boolean> {
  const key = normalizePathForCompare(binDir, "win32");
  if (!fresh) {
    const existing = inFlightWinRegistryChecks.get(key);
    if (existing) return existing;
  }

  const task = (async (): Promise<boolean> => {
    try {
      const encoded = Buffer.from(buildWindowsReadUserPathScript(), "utf16le").toString("base64");
      const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { encoding: "utf8", timeout: WIN_REG_QUERY_TIMEOUT_MS, windowsHide: true },
      );
      return windowsPathContainsDir(stdout.replace(/^\uFEFF/u, "").trim(), binDir, env);
    } catch {
      return false;
    }
  })().finally(() => {
    if (inFlightWinRegistryChecks.get(key) === task) {
      inFlightWinRegistryChecks.delete(key);
    }
  });

  inFlightWinRegistryChecks.set(key, task);
  return task;
}

async function isWindowsUserPathConfigured(
  binDir: string,
  env: NodeJS.ProcessEnv,
  opts: CliInstallerOptions,
  fresh = false,
): Promise<boolean> {
  if (opts.skipWindowsRegistry) return true;
  if (opts.windowsUserPathChecker) {
    try {
      return Boolean(await opts.windowsUserPathChecker(binDir));
    } catch {
      return false;
    }
  }
  return isBinDirInWindowsRegistryPathAsync(binDir, env, fresh);
}

export async function getDesktopCliStatus(
  opts: CliInstallerOptions,
  options: { includeSkills?: boolean; freshRegistryCheck?: boolean } = {},
): Promise<DesktopCliStatus> {
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const binDir = resolveInstallBinDir(opts);

  const orches = inspectCommand("orches", binDir, opts);
  const anywhereCli = inspectCommand("anywhere-cli", binDir, opts);
  const inPath = isDirInPath(binDir, env, platform);

  const pathExportLine = formatShellPathHint(binDir, homeDir, env, platform);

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

  const channel = resolveInstallerChannel(opts);
  const installed = orches.installed && orches.managed && anywhereCli.installed && anywhereCli.managed;
  const pathConfigured =
    inPath ||
    !installed ||
    (platform === "win32"
      ? await isWindowsUserPathConfigured(binDir, env, opts, Boolean(options.freshRegistryCheck))
      : isPosixProfileConfigured(binDir, homeDir, env, platform, channel));

  return {
    platform,
    binDir,
    inPath,
    installed,
    upToDate: orches.upToDate && anywhereCli.upToDate && pathConfigured,
    needsShellRestart: installed && !inPath,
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

  const channel = resolveInstallerChannel(opts);
  const profile = getDesktopChannelProfile(channel);
  try {
    mkdirSync(binDir, { recursive: true });
    for (const command of ["orches", "anywhere-cli"] as const) {
      const physicalName = physicalCommandName(command, profile);
      const dest = path.join(binDir, shimFilename(physicalName, platform));
      const pre = command === "orches" ? preOrches : preCli;
      const content =
        platform === "win32"
          ? renderWindowsShim(command, opts.execPath, opts.cliEntry, opts.orchesBin, channel)
          : renderPosixShim(command, opts.execPath, opts.cliEntry, opts.orchesBin, channel);
      writeManagedShimAtomically(dest, content, platform, pre.managed, channel);
    }
  } catch (err) {
    const status = await getDesktopCliStatus(opts);
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      status,
    };
  }
  // Remove any legacy Desktop-managed `aa-connector` shim from earlier beta installs (release only).
  cleanupLegacyAaConnectorShim(binDir, platform, channel);

  let updatedShellProfile: string | null = null;
  let pathError: string | null = null;
  const alreadyInPath = isDirInPath(binDir, env, platform);

  if (!alreadyInPath) {
    if (platform === "win32") {
      if (!opts.skipWindowsRegistry) {
        try {
          await ensureWindowsUserPath(binDir);
        } catch (err) {
          pathError = `Installed shims, but failed to update Windows user PATH: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          inFlightWinRegistryChecks.delete(normalizePathForCompare(binDir, "win32"));
        }
      }
    } else {
      const res = ensurePosixProfilePath(binDir, homeDir, env, platform, channel);
      updatedShellProfile = res.updatedProfile;
      if (res.error) pathError = res.error;
    }
  }

  const status = await getDesktopCliStatus(opts, { freshRegistryCheck: true });
  const effectiveUpToDate = pathError === null && status.upToDate;
  const fullyInstalled = status.installed && effectiveUpToDate;
  const error =
    pathError ??
    (!fullyInstalled
      ? "CLI shims were written, but post-install verification did not confirm executable and PATH status."
      : null);

  return {
    ok: error === null,
    ...(error ? { error } : {}),
    updatedShellProfile,
    status: {
      ...status,
      upToDate: effectiveUpToDate,
    },
  };
}

export async function uninstallDesktopCli(opts: CliInstallerOptions): Promise<DesktopCliInstallResult> {
  const platform = opts.platform ?? process.platform;
  const channel = resolveInstallerChannel(opts);
  const profile = getDesktopChannelProfile(channel);
  const binDir = resolveInstallBinDir(opts);
  const errors: string[] = [];

  for (const command of ["orches", "anywhere-cli"] as const) {
    const physicalName = physicalCommandName(command, profile);
    const filePath = path.join(binDir, shimFilename(physicalName, platform));
    const inspected = inspectShimFile(filePath, platform, channel);
    if (inspected.state === "managed") {
      try {
        unlinkSync(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          errors.push(`Failed to remove ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else if (inspected.state === "unreadable") {
      errors.push(`Cannot inspect ${filePath} for uninstall: ${inspected.error}`);
    }
  }
  cleanupLegacyAaConnectorShim(binDir, platform, channel);

  const status = await getDesktopCliStatus(opts);
  return {
    ok: errors.length === 0,
    ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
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
