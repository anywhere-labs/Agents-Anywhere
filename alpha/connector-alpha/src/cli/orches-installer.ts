/**
 * Cross-platform CLI PATH shim & bundled Agent Skill installer for `orches` and `anywhere-cli`.
 *
 * Shared by remote owner-only `aa.v3.Device` RPCs (`get_orches_setup_status`, `install_orches_cli`,
 * `uninstall_orches_cli`, `install_orches_skills`) so Desktop, Web, iOS, and Android can inspect
 * and install `orches` + Agent Skills onto any connected online owned device (macOS / Linux / Windows).
 *
 * Safety invariants:
 * - Every managed shim carries a marker comment (`Managed by Agents Anywhere`) so update/uninstall
 *   NEVER overwrites or deletes unrelated user binaries.
 * - Detects externally installed `orches` binaries already on `$PATH` (e.g. npm global / Homebrew /
 *   manual Go build) and reports `cli_installed: true, cli_managed: false` so remote setup proceeds
 *   directly to installing/updating Agent Skills without colliding with user-managed binaries.
 * - Skills are inspected and written strictly in-process via `getOrchesSkillStatus` /
 *   `installOrchesSkill` against the fixed `ORCHES_SKILL_TARGETS` allowlist (never arbitrary paths).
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
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { z } from "meshcall";

import {
  DEFAULT_APP_CHANNEL,
  getChannelProfile,
  resolveChannel,
  type AppChannel,
  type ChannelIdentity,
} from "../common/channel.js";
import {
  channelShimMarkers,
  isManagedOrchesShim,
  physicalCommandName,
  posixSingleQuote,
  renderPosixOrchesShim,
  renderWindowsOrchesShim,
} from "./orches-shim.js";
import {
  getOrchesSkillStatus,
  installOrchesSkill,
  ORCHES_SKILL_TARGETS,
} from "./orches-skill.js";

export { isManagedOrchesShim, renderPosixOrchesShim, renderWindowsOrchesShim };

const execFileAsync = promisify(execFile);

const DEFAULT_CHANNEL_PROFILE = getChannelProfile(DEFAULT_APP_CHANNEL);

export const POSIX_SHIM_MARKER_PREFIX = `# Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}`;
export const POSIX_DESKTOP_SHIM_MARKER = `# Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker} Desktop`;
export const POSIX_CONNECTOR_SHIM_MARKER = `# Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}`;
export const WIN_SHIM_MARKER_PREFIX = `REM Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}`;
export const WIN_DESKTOP_SHIM_MARKER = `REM Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker} Desktop`;
export const WIN_CONNECTOR_SHIM_MARKER = `REM Managed by ${DEFAULT_CHANNEL_PROFILE.cliManagedMarker}`;

const MAX_SHELL_PROFILE_BYTES = 1024 * 1024;
const WIN_REGISTRY_TIMEOUT_MS = 15_000;
const WIN_REG_QUERY_TIMEOUT_MS = 3_000;

export const OrchesCliCommandNameSchema = z.enum(["orches", "anywhere-cli"]);
export type OrchesCliCommandName = z.infer<typeof OrchesCliCommandNameSchema>;

export const OrchesCliCommandStatusSchema = z
  .object({
    command: OrchesCliCommandNameSchema,
    path: z.string(),
    installed: z.boolean(),
    managed: z.boolean(),
    up_to_date: z.boolean(),
    conflict: z.boolean(),
    /** Non-null when this command is already resolved on `$PATH` outside our managed shim. */
    external_path: z.string().nullable().optional(),
  })
  .meta({ id: "OrchesCliCommandStatus" });
export type OrchesCliCommandStatus = z.infer<typeof OrchesCliCommandStatusSchema>;

export const OrchesSkillTargetStatusSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    dir: z.string(),
    detected: z.boolean(),
    installed: z.boolean(),
    up_to_date: z.boolean(),
  })
  .meta({ id: "OrchesSkillTargetStatus" });
export type OrchesSkillTargetStatus = z.infer<typeof OrchesSkillTargetStatusSchema>;

export const OrchesSetupStatusSchema = z
  .object({
    platform: z.enum(["macos", "linux", "windows"]),
    host_kind: z.enum(["desktop", "cli"]),
    can_install_cli: z.boolean(),
    bin_dir: z.string(),
    in_path: z.boolean(),
    cli_installed: z.boolean(),
    cli_managed: z.boolean(),
    cli_up_to_date: z.boolean(),
    needs_shell_restart: z.boolean(),
    path_export_line: z.string(),
    orches_command: OrchesCliCommandStatusSchema,
    anywhere_cli_command: OrchesCliCommandStatusSchema,
    skill_targets: z.array(OrchesSkillTargetStatusSchema),
  })
  .meta({ id: "OrchesSetupStatus" });
export type OrchesSetupStatus = z.infer<typeof OrchesSetupStatusSchema>;

export const OrchesCliInstallResponseSchema = z
  .object({
    ok: z.boolean(),
    error: z.string().nullable().optional(),
    updated_shell_profile: z.string().nullable().optional(),
    status: OrchesSetupStatusSchema,
  })
  .meta({ id: "OrchesCliInstallResponse" });
export type OrchesCliInstallResponse = z.infer<typeof OrchesCliInstallResponseSchema>;

export const OrchesSkillInstallEntrySchema = z
  .object({
    id: z.string(),
    label: z.string(),
    dir: z.string(),
    status: z.string(),
  })
  .meta({ id: "OrchesSkillInstallEntry" });
export type OrchesSkillInstallEntry = z.infer<typeof OrchesSkillInstallEntrySchema>;

export const OrchesSkillInstallResponseSchema = z
  .object({
    ok: z.boolean(),
    error: z.string().nullable().optional(),
    entries: z.array(OrchesSkillInstallEntrySchema),
    status: OrchesSetupStatusSchema,
  })
  .meta({ id: "OrchesSkillInstallResponse" });
export type OrchesSkillInstallResponse = z.infer<typeof OrchesSkillInstallResponseSchema>;

export interface OrchesInstallerOptions {
  channel?: AppChannel;
  execPath?: string;
  cliEntry?: string | null;
  /** Optional bundled standard Node.js runtime (`connector/bin/node-<platform>-<arch>[.exe]`). */
  bundledNodeBin?: string | null;
  /** Optional lightweight single-file TS `orches-bundle.mjs` (or `orches-cli.js`) entry. */
  orchesEntry?: string | null;
  orchesBin?: string | null;
  useElectronNode?: boolean;
  /** True when hosted inside Desktop (keeps `host_kind: "desktop"` & Desktop shim marker even on bundled Node). */
  desktopHost?: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Optional Connector dataDir so skill inspection/install discovers third-party plugin manifests in cache.db. */
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional explicit install directory override (primarily for tests). */
  binDirOverride?: string;
  /** Skip updating Windows user PATH registry via PowerShell (for tests). */
  skipWindowsRegistry?: boolean;
  /** Optional Windows HKCU\\Environment\\Path check override (primarily for deterministic tests). */
  windowsUserPathChecker?: (binDir: string) => boolean | Promise<boolean>;
}

interface ResolvedInstallerConfig {
  channel: AppChannel;
  profile: ChannelIdentity;
  execPath: string;
  cliEntry: string | null;
  bundledNodeBin: string | null;
  orchesEntry: string | null;
  orchesBin: string | null;
  useElectronNode: boolean;
  desktopHost: boolean;
  platform: NodeJS.Platform;
  homeDir: string;
  dataDir?: string;
  env: NodeJS.ProcessEnv;
  binDirOverride?: string;
  skipWindowsRegistry: boolean;
  windowsUserPathChecker?: (binDir: string) => boolean | Promise<boolean>;
}

function wirePlatform(platform: NodeJS.Platform): "macos" | "linux" | "windows" {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

function resolveDefaultCliEntry(): string | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "..", "cli.js"),
      path.resolve(here, "..", "cli.mjs"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // ignore bundled single-file resolution failures
  }
  const argv1 = process.argv[1]?.trim();
  if (argv1 && existsSync(argv1)) {
    return path.resolve(argv1);
  }
  return null;
}

function resolveDefaultBundledNodeBin(
  cliEntry: string | null,
  platform: NodeJS.Platform,
): string | null {
  if (!cliEntry) return null;
  const ext = platform === "win32" ? ".exe" : "";
  const archBin = `node-${platform}-${process.arch}${ext}`;
  const baseDir = path.dirname(cliEntry);
  for (const candidate of [
    path.join(baseDir, "bin", archBin),
    path.resolve(baseDir, "..", "..", "bin", archBin),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveDefaultOrchesEntry(cliEntry: string | null): string | null {
  if (!cliEntry) return null;
  const baseDir = path.dirname(cliEntry);
  for (const candidate of [
    path.join(baseDir, "dist", "src", "orches-bundle.mjs"),
    path.join(baseDir, "orches-bundle.mjs"),
    path.join(baseDir, "orches-cli.js"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveInstallerConfig(opts: OrchesInstallerOptions = {}): ResolvedInstallerConfig {
  const env = opts.env ?? process.env;
  const channel = resolveChannel({
    ...(opts.channel !== undefined ? { channel: opts.channel } : {}),
    env,
  });
  const profile = getChannelProfile(channel);
  const platform = opts.platform ?? process.platform;
  const homeDir = opts.homeDir ?? os.homedir();

  const rawCliEntry =
    opts.cliEntry !== undefined
      ? opts.cliEntry
      : env.AA_CONNECTOR_CLI_ENTRY?.trim() || resolveDefaultCliEntry();
  const cliEntry = rawCliEntry && existsSync(rawCliEntry) ? path.resolve(rawCliEntry) : null;

  const rawBundledNode =
    opts.bundledNodeBin !== undefined
      ? opts.bundledNodeBin
      : env.AA_BUNDLED_NODE_BIN?.trim() || resolveDefaultBundledNodeBin(cliEntry, platform);
  const bundledNodeBin =
    rawBundledNode && existsSync(rawBundledNode) ? path.resolve(rawBundledNode) : null;

  const rawOrchesEntry =
    opts.orchesEntry !== undefined
      ? opts.orchesEntry
      : env.AA_ORCHES_ENTRY?.trim() || resolveDefaultOrchesEntry(cliEntry);
  const orchesEntry =
    rawOrchesEntry && existsSync(rawOrchesEntry) ? path.resolve(rawOrchesEntry) : null;

  const useElectronNode =
    opts.useElectronNode ??
    (bundledNodeBin ? false : env.AA_CONNECTOR_USE_ELECTRON_NODE === "1");
  const desktopHost =
    opts.desktopHost ??
    (env.AA_CONNECTOR_HOST_KIND === "desktop" || useElectronNode || Boolean(bundledNodeBin));
  const execPath =
    opts.execPath?.trim() ||
    bundledNodeBin ||
    env.AA_CONNECTOR_EXEC_PATH?.trim() ||
    process.execPath;

  const rawOrchesBin =
    opts.orchesBin !== undefined
      ? opts.orchesBin
      : env.AA_ORCHES_BIN?.trim() || null;
  const orchesBin = rawOrchesBin && existsSync(rawOrchesBin) ? path.resolve(rawOrchesBin) : null;

  return {
    channel,
    profile,
    execPath,
    cliEntry,
    bundledNodeBin,
    orchesEntry,
    orchesBin,
    useElectronNode,
    desktopHost,
    platform,
    homeDir,
    ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
    env,
    binDirOverride: opts.binDirOverride,
    skipWindowsRegistry: Boolean(opts.skipWindowsRegistry),
    windowsUserPathChecker: opts.windowsUserPathChecker,
  };
}

function shimFilename(commandName: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? `${commandName}.cmd` : commandName;
}

type ShimFileInspection =
  | { state: "absent" }
  | { state: "managed"; content: string; executable: boolean }
  | { state: "non_managed"; executable: boolean; isSymlink: boolean }
  | { state: "unreadable"; error: string };

const MAX_MANAGED_SHIM_BYTES = 8 * 1024;

function inspectShimFile(
  filePath: string,
  platform: NodeJS.Platform,
  channel: AppChannel = DEFAULT_APP_CHANNEL,
): ShimFileInspection {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { state: "absent" };
    }
    return {
      state: "unreadable",
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (lst.isSymbolicLink()) {
    return {
      state: "non_managed",
      executable: isExecutableFile(filePath, platform),
      isSymlink: true,
    };
  }
  if (!lst.isFile()) {
    return { state: "non_managed", executable: false, isSymlink: false };
  }
  const executable = isExecutableFile(filePath, platform);
  if (lst.size > MAX_MANAGED_SHIM_BYTES) {
    return { state: "non_managed", executable, isSymlink: false };
  }
  try {
    const content = readFileSync(filePath, "utf8");
    if (isManagedOrchesShim(content, platform, channel)) {
      return { state: "managed", content, executable };
    }
    return { state: "non_managed", executable, isSymlink: false };
  } catch (err) {
    return {
      state: "unreadable",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function cleanupLegacyAaConnectorShim(
  binDir: string,
  platform: NodeJS.Platform,
  channel: AppChannel = DEFAULT_APP_CHANNEL,
): void {
  if (channel !== "release") return;
  const legacyPath = path.join(binDir, shimFilename("aa-connector", platform));
  const inspected = inspectShimFile(legacyPath, platform, channel);
  if (inspected.state === "managed") {
    try {
      unlinkSync(legacyPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        // Best-effort legacy cleanup; do not abort primary install/uninstall.
      }
    }
  }
}

function writeManagedShimAtomically(
  dest: string,
  content: string,
  platform: NodeJS.Platform,
  expectExistingManaged: boolean,
  channel: AppChannel = DEFAULT_APP_CHANNEL,
): void {
  const mode = platform === "win32" ? 0o644 : 0o755;
  if (!expectExistingManaged) {
    // Exclusive create refuses to clobber a file or symlink created concurrently.
    writeFileSync(dest, content, { encoding: "utf8", mode, flag: "wx" });
    if (platform !== "win32") chmodSync(dest, 0o755);
    return;
  }
  // Re-verify existing file is still a regular managed shim (never a symlink) before replacing.
  const current = inspectShimFile(dest, platform, channel);
  if (current.state !== "managed") {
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
      // ignore temp cleanup error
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

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") {
      return /\.(?:exe|cmd|bat|com)$/iu.test(filePath);
    }
    accessSync(filePath, fsConstants.X_OK);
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

// Shell profiles and the Windows registry only affect future logins. Make the shim
// visible to the running host and to Agents it spawns, without modifying injected envs.
function prependHostBin(binDir: string, platform: NodeJS.Platform): void {
  const win = platform === "win32";
  const key = win && process.env.PATH === undefined && process.env.Path !== undefined ? "Path" : "PATH";
  const current = process.env[key];
  process.env[key] = current ? binDir + (win ? ";" : ":") + current : binDir;
}

interface PathResolution {
  /** First executable matching `command` in `$PATH` order (what the shell would actually execute). */
  firstExecutable: { path: string; managed: boolean } | null;
  /** First non-managed executable matching `command` anywhere in `$PATH`. */
  firstExternal: string | null;
}

function* commandPaths(commandName: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const pathVal = env.PATH ?? env.Path ?? "";
  const dirs = splitPathEnv(pathVal, platform);
  const names =
    platform === "win32"
      ? [`${commandName}.exe`, `${commandName}.cmd`, `${commandName}.bat`]
      : [commandName];
  for (const dir of dirs) {
    for (const name of names) yield path.join(dir, name);
  }
}

/** Presence checks only the command an Agent can actually run. No shell, profiles or registry. */
export async function orchesCliOnPath(opts: OrchesInstallerOptions = {}): Promise<boolean> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const profile = getChannelProfile(opts.channel ?? resolveChannel({ env }));
  const candidates = new Set(commandPaths(physicalCommandName("orches", profile), env, platform));
  // A slow network mount early in PATH must not block a later local hit.
  const checks = Array.from(candidates, async (candidate) => {
    if (!(await fs.stat(candidate)).isFile()) throw new Error("Not a file");
    if (platform !== "win32") await fs.access(candidate, fsConstants.X_OK);
  });
  return Promise.any(checks).then(() => true, () => false);
}

function resolveCommandOnPath(
  commandName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  channel: AppChannel = DEFAULT_APP_CHANNEL,
): PathResolution {
  let firstExecutable: { path: string; managed: boolean } | null = null;
  let firstExternal: string | null = null;

  for (const candidate of commandPaths(commandName, env, platform)) {
    if (!isExecutableFile(candidate, platform)) continue;
    const managed = inspectShimFile(candidate, platform, channel).state === "managed";
    firstExecutable ??= { path: candidate, managed };
    if (!managed) {
      firstExternal = candidate;
      break;
    }
  }
  return { firstExecutable, firstExternal };
}

function posixCandidateDirs(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  profile: ChannelIdentity = DEFAULT_CHANNEL_PROFILE,
): string[] {
  const pathDirs = splitPathEnv(env.PATH, "darwin").map((d) => path.resolve(d));
  const localBin = path.join(homeDir, ".local", "bin");
  const candidates: string[] = [];
  const add = (dir: string) => {
    const resolved = path.resolve(dir);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  const primaryCommand = profile.cliCommandNames[0];
  for (const preferred of ["/usr/local/bin", "/opt/homebrew/bin", localBin]) {
    if (inspectShimFile(path.join(preferred, primaryCommand), "darwin", profile.channel).state === "managed") {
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

export function resolveOrchesInstallBinDir(opts: OrchesInstallerOptions = {}): string {
  const config = resolveInstallerConfig(opts);
  if (config.binDirOverride) return path.resolve(config.binDirOverride);

  if (config.platform === "win32") {
    const localAppData = config.env.LOCALAPPDATA?.trim() || path.join(config.homeDir, "AppData", "Local");
    return path.join(localAppData, config.profile.cliWinBinDirName, "bin");
  }

  const candidates = posixCandidateDirs(config.homeDir, config.env, config.profile);
  return candidates[0] ?? path.join(config.homeDir, ".local", "bin");
}

function inspectCommand(
  command: OrchesCliCommandName,
  binDir: string,
  config: ResolvedInstallerConfig,
): OrchesCliCommandStatus {
  const physicalName = physicalCommandName(command, config.profile);
  const filePath = path.join(binDir, shimFilename(physicalName, config.platform));
  const canRender = command === "orches"
    ? Boolean(config.orchesBin || (config.bundledNodeBin && config.orchesEntry) || config.cliEntry)
    : Boolean(config.cliEntry);
  const expected = canRender
    ? config.platform === "win32"
      ? renderWindowsOrchesShim(command, config)
      : renderPosixOrchesShim(command, config)
    : null;
  const inspected = inspectShimFile(filePath, config.platform, config.channel);
  const pathRes = resolveCommandOnPath(physicalName, config.env, config.platform, config.channel);
  const externalOnPath = pathRes.firstExternal;

  if (inspected.state === "absent") {
    return {
      command,
      path: externalOnPath ?? filePath,
      installed: Boolean(externalOnPath),
      managed: false,
      up_to_date: Boolean(externalOnPath),
      conflict: false,
      external_path: externalOnPath,
    };
  }

  if (inspected.state === "managed") {
    const shadowedByExternal =
      pathRes.firstExecutable && !pathRes.firstExecutable.managed
        ? pathRes.firstExecutable.path
        : null;
    return {
      command,
      path: filePath,
      installed: true,
      managed: true,
      up_to_date: inspected.executable && (expected !== null ? inspected.content === expected : true),
      conflict: false,
      external_path: shadowedByExternal,
    };
  }

  if (inspected.state === "unreadable") {
    return {
      command,
      path: filePath,
      installed: Boolean(externalOnPath),
      managed: false,
      up_to_date: false,
      conflict: true,
      external_path: externalOnPath,
    };
  }

  // Non-managed existing file (or symlink / directory) at target path:
  // Never assume non-executable files are installed commands just because binDir is in PATH.
  return {
    command,
    path: filePath,
    installed: inspected.executable || Boolean(externalOnPath),
    managed: false,
    up_to_date: false,
    conflict: true,
    external_path: externalOnPath,
  };
}

function formatShellPathHint(binDir: string, homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    // Direct PowerShell snippet (no outer double-quoted wrapper) safe to paste verbatim into PowerShell,
    // preserving REG_EXPAND_SZ / %VAR% references and array semantics on single-entry User PATH.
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
    // Reject command-scoped temporary env overrides like `PATH="$HOME/.local/bin:$PATH" /usr/bin/true`.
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

export function hasActivePathEntryInProfile(
  content: string,
  resolvedBin: string,
  displayDir: string,
  shellBase = "zsh",
  channel: AppChannel = DEFAULT_APP_CHANNEL,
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

function isPosixProfileConfigured(
  binDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  channel: AppChannel = DEFAULT_APP_CHANNEL,
): boolean {
  const profilePath = resolvePosixShellProfilePath(homeDir, env, platform);
  if (!profilePath) {
    // Unsupported shell (e.g. fish): cannot auto-edit profile; manual hint covers it.
    return true;
  }
  const read = readPosixProfileFile(profilePath);
  if (!read.ok || !read.exists) return false;
  const normalizedHome = path.resolve(homeDir);
  const resolvedBin = path.resolve(binDir);
  const displayDir = resolvedBin.startsWith(`${normalizedHome}/`)
    ? `$HOME/${resolvedBin.slice(normalizedHome.length + 1)}`
    : resolvedBin;
  const shellBase = path.basename(env.SHELL ?? "").toLowerCase();
  return hasActivePathEntryInProfile(read.content, resolvedBin, displayDir, shellBase, channel);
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
    if (existsSync(bashrc)) return bashrc;
    if (existsSync(bashProfile)) return bashProfile;
    // Preserve existing ~/.profile login behavior instead of shadowing it with a new ~/.bash_profile.
    if (existsSync(profile)) return profile;
    return platform === "darwin" ? bashProfile : bashrc;
  }
  // Fish or unknown/unconfigured shells: do not blindly write ~/.zshrc; return manual hint instead.
  return null;
}

function readPosixProfileFile(
  profilePath: string,
): { ok: true; exists: boolean; content: string; byteLength: number } | { ok: false; error: string } {
  let lst;
  try {
    lst = lstatSync(profilePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: true, exists: false, content: "", byteLength: 0 };
    }
    return { ok: false, error: `Cannot inspect shell profile ${profilePath}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, error: `Refusing to modify non-regular shell profile: ${profilePath}` };
  }
  if (lst.size > MAX_SHELL_PROFILE_BYTES) {
    return { ok: false, error: `Refusing to read oversized shell profile (>1 MiB): ${profilePath}` };
  }
  try {
    const buf = readFileSync(profilePath);
    if (buf.includes(0)) {
      return { ok: false, error: `Refusing to modify binary shell profile: ${profilePath}` };
    }
    return { ok: true, exists: true, content: buf.toString("utf8"), byteLength: buf.byteLength };
  } catch (err) {
    return { ok: false, error: `Cannot read shell profile ${profilePath}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function ensurePosixProfilePath(
  binDir: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  channel: AppChannel = DEFAULT_APP_CHANNEL,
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

  const read = readPosixProfileFile(profilePath);
  if (!read.ok) {
    return { updatedProfile: null, exportLine, error: read.error };
  }

  const shellBase = path.basename(env.SHELL ?? "").toLowerCase();
  if (hasActivePathEntryInProfile(read.content, resolvedBin, displayDir, shellBase, channel)) {
    return { updatedProfile: null, exportLine, error: null };
  }

  const markers = channelShimMarkers(channel);
  const block = [
    markers.profileBlockStart,
    exportLine,
    markers.profileBlockEnd,
    "",
  ].join("\n");

  const prefix =
    !read.exists || read.content.length === 0
      ? ""
      : read.content.endsWith("\n")
        ? "\n"
        : "\n\n";
  const payload = `${prefix}${block}`;
  if (read.byteLength + Buffer.byteLength(payload, "utf8") > MAX_SHELL_PROFILE_BYTES) {
    return {
      updatedProfile: null,
      exportLine,
      error: `Refusing to update shell profile ${profilePath}: appending PATH block would exceed 1 MiB limit`,
    };
  }

  try {
    if (!read.exists) {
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

/**
 * Build an idempotent PowerShell script that updates HKCU\\Environment\\Path safely:
 * - Forces array semantics with `@(...)` so a single-entry User PATH never concatenates without `;`.
 * - Reads with `DoNotExpandEnvironmentNames` and preserves `RegistryValueKind` (`ExpandString`/`String`)
 *   so existing `%USERPROFILE%` references are never flattened or truncated at 1024 chars.
 */
export function buildWindowsUserPathScript(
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

async function ensureWindowsUserPath(binDir: string): Promise<boolean> {
  const script = buildWindowsUserPathScript(binDir);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { timeout: WIN_REGISTRY_TIMEOUT_MS, windowsHide: true },
  );
  return stdout.includes("UPDATED");
}

function expandKnownWindowsEnvVars(entry: string, env: NodeJS.ProcessEnv): string {
  return entry.replace(/%([^%]+)%/gu, (full, name: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
    return key && env[key] ? env[key]! : full;
  });
}

export function buildWindowsReadUserPathScript(): string {
  return [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false);",
    "if ($key) { try { $v = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); if ($null -ne $v) { [Console]::Out.Write([string]$v) } } finally { $key.Close() } }",
  ].join(" ");
}

export function windowsPathContainsDir(rawPath: string, binDir: string, env: NodeJS.ProcessEnv = {}): boolean {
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
  config: ResolvedInstallerConfig,
  fresh = false,
): Promise<boolean> {
  if (config.skipWindowsRegistry) return true;
  if (config.windowsUserPathChecker) {
    try {
      return Boolean(await config.windowsUserPathChecker(binDir));
    } catch {
      return false;
    }
  }
  return isBinDirInWindowsRegistryPathAsync(binDir, config.env, fresh);
}

export async function getOrchesSetupStatus(
  opts: OrchesInstallerOptions = {},
  internalOptions: { afterInstall?: boolean } = {},
): Promise<OrchesSetupStatus> {
  const config = resolveInstallerConfig(opts);
  const binDir = resolveOrchesInstallBinDir(opts);
  const orches = inspectCommand("orches", binDir, config);
  const anywhereCli = inspectCommand("anywhere-cli", binDir, config);
  let inPath = isDirInPath(binDir, config.env, config.platform);
  const pathExportLine = formatShellPathHint(binDir, config.homeDir, config.env, config.platform);

  const canInstallCli = Boolean(config.orchesBin || (config.bundledNodeBin && config.orchesEntry) || config.cliEntry);
  const managedInstalled =
    orches.installed &&
    orches.managed &&
    (!config.cliEntry || (anywhereCli.installed && anywhereCli.managed));
  const anyManaged = (orches.installed && orches.managed) || (anywhereCli.installed && anywhereCli.managed);
  // An executable external `orches` resolved on `$PATH` is ready to use even if it lives inside `binDir`
  // (e.g. Homebrew `/opt/homebrew/bin/orches` or user-built `~/.local/bin/orches`).
  const externalOrchesReady = !orches.managed && Boolean(orches.external_path);
  const cliInstalled = managedInstalled || externalOrchesReady;
  const pathConfigured =
    inPath ||
    !orches.managed ||
    (config.platform === "win32"
      ? await isWindowsUserPathConfigured(binDir, config, Boolean(internalOptions.afterInstall))
      : isPosixProfileConfigured(binDir, config.homeDir, config.env, config.platform, config.channel));
  if (!opts.env && !inPath && orches.managed && (internalOptions.afterInstall || pathConfigured)) {
    // Recheck after the asynchronous registry lookup in case setup changed concurrently.
    const shim = inspectShimFile(orches.path, config.platform, config.channel);
    if (shim.state === "managed" && shim.executable && !isDirInPath(binDir, process.env, config.platform)) {
      prependHostBin(binDir, config.platform);
    }
    inPath = isDirInPath(binDir, process.env, config.platform);
  }
  const cliUpToDate = managedInstalled
    ? orches.up_to_date && (!config.cliEntry || anywhereCli.up_to_date) && pathConfigured
    : externalOrchesReady;

  const skillTargets = getOrchesSkillStatus({
    homeDir: config.homeDir,
    ...(config.dataDir ? { dataDir: config.dataDir } : {}),
  });

  return {
    platform: wirePlatform(config.platform),
    host_kind: config.desktopHost ? "desktop" : "cli",
    can_install_cli: canInstallCli,
    bin_dir: binDir,
    in_path: externalOrchesReady ? true : inPath,
    cli_installed: cliInstalled,
    cli_managed: anyManaged,
    cli_up_to_date: cliUpToDate,
    needs_shell_restart: managedInstalled && !inPath,
    path_export_line: pathExportLine,
    orches_command: orches,
    anywhere_cli_command: anywhereCli,
    skill_targets: skillTargets,
  };
}

export async function installOrchesCli(
  opts: OrchesInstallerOptions = {},
): Promise<OrchesCliInstallResponse> {
  const config = resolveInstallerConfig(opts);
  const binDir = resolveOrchesInstallBinDir(opts);

  if (!config.orchesBin && !(config.bundledNodeBin && config.orchesEntry) && !config.cliEntry) {
    return {
      ok: false,
      error: "Cannot locate orches or anywhere-cli binary on this host.",
      updated_shell_profile: null,
      status: await getOrchesSetupStatus(opts),
    };
  }

  const preOrches = inspectCommand("orches", binDir, config);
  const preCli = inspectCommand("anywhere-cli", binDir, config);

  // If an executable external `orches` is already available on `$PATH` (even inside `binDir`,
  // e.g. Homebrew or manual install in `~/.local/bin`), preserve it without overwriting.
  if (!preOrches.managed && preOrches.external_path) {
    return {
      ok: true,
      error: null,
      updated_shell_profile: null,
      status: await getOrchesSetupStatus(opts),
    };
  }

  const commandsToWrite: OrchesCliCommandName[] = config.cliEntry
    ? ["orches", "anywhere-cli"]
    : ["orches"];
  const conflicts = commandsToWrite
    .map((cmd) => (cmd === "orches" ? preOrches : preCli))
    .filter((c) => c.conflict);
  if (conflicts.length > 0) {
    return {
      ok: false,
      error: `Refusing to overwrite non-managed file(s): ${conflicts.map((c) => c.path).join(", ")}`,
      updated_shell_profile: null,
      status: await getOrchesSetupStatus(opts),
    };
  }

  try {
    mkdirSync(binDir, { recursive: true });
    for (const command of commandsToWrite) {
      const physicalName = physicalCommandName(command, config.profile);
      const dest = path.join(binDir, shimFilename(physicalName, config.platform));
      const pre = command === "orches" ? preOrches : preCli;
      const content =
        config.platform === "win32"
          ? renderWindowsOrchesShim(command, config)
          : renderPosixOrchesShim(command, config);
      writeManagedShimAtomically(dest, content, config.platform, pre.managed, config.channel);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      updated_shell_profile: null,
      status: await getOrchesSetupStatus(opts),
    };
  }
  cleanupLegacyAaConnectorShim(binDir, config.platform, config.channel);

  let updatedShellProfile: string | null = null;
  let pathError: string | null = null;
  const alreadyInPath = isDirInPath(binDir, config.env, config.platform);

  if (!alreadyInPath) {
    if (config.platform === "win32") {
      if (!config.skipWindowsRegistry) {
        try {
          await ensureWindowsUserPath(binDir);
        } catch (err) {
          pathError = `Installed shims, but failed to update Windows user PATH: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          inFlightWinRegistryChecks.delete(normalizePathForCompare(binDir, "win32"));
        }
      }
    } else {
      const res = ensurePosixProfilePath(binDir, config.homeDir, config.env, config.platform, config.channel);
      updatedShellProfile = res.updatedProfile;
      if (res.error) {
        pathError = res.error;
      }
    }
  }

  const status = await getOrchesSetupStatus(opts, { afterInstall: true });
  const effectiveUpToDate = pathError === null && status.cli_up_to_date;
  const fullyInstalled = status.cli_installed && effectiveUpToDate;
  const error =
    pathError ??
    (!fullyInstalled ? "CLI shims were written, but post-install verification did not confirm executable and PATH status." : null);

  return {
    ok: error === null,
    error,
    updated_shell_profile: updatedShellProfile,
    status: {
      ...status,
      cli_up_to_date: effectiveUpToDate,
    },
  };
}

export async function uninstallOrchesCli(
  opts: OrchesInstallerOptions = {},
): Promise<OrchesCliInstallResponse> {
  const config = resolveInstallerConfig(opts);
  const binDir = resolveOrchesInstallBinDir(opts);
  const errors: string[] = [];

  for (const command of ["orches", "anywhere-cli"] as const) {
    const physicalName = physicalCommandName(command, config.profile);
    const filePath = path.join(binDir, shimFilename(physicalName, config.platform));
    const inspected = inspectShimFile(filePath, config.platform, config.channel);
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
  cleanupLegacyAaConnectorShim(binDir, config.platform, config.channel);

  const status = await getOrchesSetupStatus(opts);
  return {
    ok: errors.length === 0,
    error: errors.length > 0 ? errors.join("; ") : null,
    updated_shell_profile: null,
    status,
  };
}

export function validateOrchesSkillTargets(
  targets?: readonly string[],
  options?: { homeDir?: string; dataDir?: string },
): string[] | undefined {
  if (!targets || targets.length === 0) return undefined;
  const knownIds = options?.dataDir
    ? getOrchesSkillStatus({
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
        dataDir: options.dataDir,
      }).map((t) => t.id)
    : ORCHES_SKILL_TARGETS.map((t) => t.id);
  const validIds = new Set<string>(["all", ...knownIds]);
  const normalized: string[] = [];
  for (const raw of targets) {
    for (const piece of raw.split(",")) {
      const token = piece.trim().toLowerCase();
      if (!token) continue;
      if (!validIds.has(token)) {
        const expected = ["all", ...knownIds].join("|");
        throw new Error(`Unknown skill target "${token}" (expected ${expected})`);
      }
      if (!normalized.includes(token)) normalized.push(token);
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

export async function installOrchesSkillsOnHost(
  opts: OrchesInstallerOptions = {},
  targets?: readonly string[],
): Promise<OrchesSkillInstallResponse> {
  const config = resolveInstallerConfig(opts);
  const normalizedTargets = validateOrchesSkillTargets(targets, {
    homeDir: config.homeDir,
    ...(config.dataDir ? { dataDir: config.dataDir } : {}),
  });
  const res = installOrchesSkill({
    homeDir: config.homeDir,
    ...(config.dataDir ? { dataDir: config.dataDir } : {}),
    ...(normalizedTargets ? { targets: normalizedTargets } : {}),
  });
  return {
    ok: true,
    error: null,
    entries: res.entries.map((entry) => ({
      id: entry.id,
      label: entry.label,
      dir: entry.dir,
      status: entry.status,
    })),
    status: await getOrchesSetupStatus(opts),
  };
}
