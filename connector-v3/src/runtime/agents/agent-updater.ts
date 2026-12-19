/**
 * Built-in agent update detection and one-click update planning/execution.
 *
 * Only agents with an official, reliable public version source and safe non-interactive
 * upgrade command are marked `supported: true`. All network requests and upgrade commands
 * honor the Connector's `serviceProxy` configuration.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";

import { inspectWindowsPeExecutable } from "@anywhere-labs/aap/adapters";

import { inheritedEnv } from "../../common/child-env.js";
import { findExecutable, resolveSpawnCommand } from "../../common/executable.js";
import type { AgentInstallMethod, AgentPlatform, CatalogAgent } from "./agent-catalog.js";
import { installMethods, verifyInstalledAgentBinary } from "./agent-catalog.js";
import {
  isManagedToolsPath,
  NPM_MIRROR_REGISTRY,
  NPM_OFFICIAL_REGISTRY,
  parseCatalogNpmCommand,
} from "./managed-npm.js";

export type AgentUpdateStatus = "unsupported" | "up_to_date" | "update_available" | "error";
export type AgentUpdateOutcome = "updated" | "up_to_date" | "unchanged" | "unverified" | "failed";
export type AgentUpdateMethodKind = "native" | "script" | "npm" | "brew" | "winget";
/** Desktop apps that bundle and manage their own Codex CLI on macOS. */
export type EmbeddedCodexApp = "chatgpt_app" | "codex_app";

export interface AgentUpdateInfo {
  agent_id: string;
  supported: boolean;
  status: AgentUpdateStatus;
  current_version: string | null;
  latest_version: string | null;
  update_available: boolean;
  can_update: boolean;
  update_method: AgentUpdateMethodKind | null;
  update_command: string | null;
  /** Set when a desktop app owns this installation's updates (e.g. Codex bundled inside ChatGPT.app). */
  update_managed_by?: EmbeddedCodexApp;
  checked_at: string | null;
  cached: boolean;
  error: string | null;
}

export interface AgentUpdatePlan {
  method: AgentUpdateMethodKind;
  command: string;
  /** Resolved absolute path of the external package manager executable (e.g. `/opt/homebrew/bin/npm`). */
  managerPath?: string;
  /** Directory containing the resolved external package manager (and colocated Node runtime) to prepend to `PATH`. */
  managerBinDir?: string;
  /** Managed npm installation under `~/.agents-anywhere/tools/` (updated via `runManagedNpmInstall`). */
  managedNpm?: {
    packageSpec: string;
    extraFlags: string[];
  };
  /** Special staging mode for Antigravity CLI whose official bootstrapper exits 0 if target already exists. */
  stagedBinary?: {
    targetPath: string;
    binaryName: string;
    buildCommand: (stagingDir: string) => string;
  };
}

export interface AgentUpdateRunnerResult {
  exitCode: number | null;
  output: string;
  error?: string;
}

export type AgentUpdateRunner = (
  command: string,
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) => Promise<AgentUpdateRunnerResult>;

export type AgentUpdateCheckExec = (
  program: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv },
) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

type LatestVersionSource =
  | { kind: "claude_gcs_then_npm"; gcsUrl: string; npmPackage: string }
  | { kind: "npm"; npmPackage: string }
  | { kind: "antigravity_manifest"; baseUrl: string }
  | { kind: "github_atom"; owner: string; repo: string }
  | { kind: "cli_check_then_github_atom"; args: readonly string[]; owner: string; repo: string }
  | { kind: "cursor_install_script"; url: string };

const CLAUDE_GCS_LATEST_URL =
  "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/latest";
const ANTIGRAVITY_UPDATER_BASE_URL =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";

const AGENT_UPDATE_SOURCES: Readonly<Record<string, LatestVersionSource>> = {
  claude: {
    kind: "claude_gcs_then_npm",
    gcsUrl: CLAUDE_GCS_LATEST_URL,
    npmPackage: "@anthropic-ai/claude-code",
  },
  codex: { kind: "npm", npmPackage: "@openai/codex" },
  // 0.118+ requires Node 24; keep update checks on the Node 22-compatible bridge line.
  zcode: { kind: "npm", npmPackage: "zcode-acp-server@0.117.0" },
  antigravity: { kind: "antigravity_manifest", baseUrl: ANTIGRAVITY_UPDATER_BASE_URL },
  pi: { kind: "npm", npmPackage: "@earendil-works/pi-coding-agent" },
  omp: {
    kind: "cli_check_then_github_atom",
    args: ["update", "--check"],
    owner: "can1357",
    repo: "oh-my-pi",
  },
  amp: { kind: "npm", npmPackage: "@sourcegraph/amp" },
  auggie: { kind: "npm", npmPackage: "@augmentcode/auggie" },
  copilot: { kind: "npm", npmPackage: "@github/copilot" },
  cursor: { kind: "cursor_install_script", url: "https://cursor.com/install?win32=true" },
  opencode: { kind: "npm", npmPackage: "@opencode/cli" },
  qwen: { kind: "npm", npmPackage: "@qwen-code/qwen-code" },
  kimi: { kind: "npm", npmPackage: "@moonshot-ai/kimi-code" },
  minimax: { kind: "npm", npmPackage: "@minimax-ai/code" },
  goose: { kind: "github_atom", owner: "aaif-goose", repo: "goose" },
  kilo: { kind: "npm", npmPackage: "@kilocode/cli" },
  qoder: { kind: "npm", npmPackage: "@qoder-ai/qodercli" },
  codebuddy: { kind: "npm", npmPackage: "@tencent-ai/codebuddy-code" },
};

export const AGENT_UPDATE_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const CHECK_FETCH_TIMEOUT_MS = 10_000;

export function supportsAgentUpdateCheck(agentId: string): boolean {
  return Object.prototype.hasOwnProperty.call(AGENT_UPDATE_SOURCES, agentId);
}

// ── Semver parsing & comparison ────────────────────────────────────────────────────────────────────────────────

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/u;
const SEMVER_EXACT_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

export function extractAgentSemver(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = SEMVER_EXTRACT_RE.exec(trimmed);
  return match?.[1] ?? null;
}

function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_EXACT_RE.exec(version.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".").filter(Boolean) : [],
  };
}

/**
 * Compares two semver strings: returns `-1` if `a < b`, `0` if equal, `1` if `a > b`,
 * or `null` if either string is not a valid semver.
 */
export function compareAgentVersions(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/u.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/u.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

// ── Install origin detection & update planning ─────────────────────────────────────────────────────────────────

export type DetectedOrigin =
  | "brew_cask"
  | "brew_formula"
  | "winget"
  | "pnpm"
  | "bun"
  | "yarn"
  | "managed_npm"
  | "npm"
  | "native"
  | "app_bundle";

export interface ResolvedInstallOrigin {
  origin: DetectedOrigin;
  embeddedCodexApp: EmbeddedCodexApp | null;
  program: string | null;
  resolvedProgram: string | null;
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

/** Reads at most `maxBytes` from the head of a file without loading large binaries into memory. */
export function safeReadFileHeadBytes(filePath: string, maxBytes = 2048): Buffer {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function safeReadShimHead(filePath: string): string {
  const head = safeReadFileHeadBytes(filePath, 2048);
  return head.length > 0 ? head.toString("utf8") : "";
}

const MACHO_MAGICS = new Set([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
]);

/** Validates native executable magic bytes and rejects shell/shebang wrapper scripts (`#!`). */
export function inspectNativeBinaryHeader(
  head: Buffer,
  platform: AgentPlatform,
): { ok: true } | { ok: false; reason: string } {
  if (head.length < 2) {
    return { ok: false, reason: "file is empty or truncated" };
  }
  if (head[0] === 0x23 && head[1] === 0x21) {
    return { ok: false, reason: "file is a custom script/wrapper starting with '#!'" };
  }
  if (platform === "windows") {
    if (head[0] === 0x4d && head[1] === 0x5a) {
      return { ok: true };
    }
    return { ok: false, reason: "file is not a valid Windows PE executable" };
  }
  if (head.length < 4) {
    return { ok: false, reason: "file header is too short to be a native binary" };
  }
  if (platform === "linux") {
    if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
      return { ok: true };
    }
    return { ok: false, reason: "file is not a valid Linux ELF executable" };
  }
  const magic = head.readUInt32BE(0);
  if (MACHO_MAGICS.has(magic)) {
    return { ok: true };
  }
  return { ok: false, reason: "file is not a valid macOS Mach-O executable" };
}

export function inspectNativeBinaryFile(
  filePath: string,
  platform: AgentPlatform,
): { ok: true } | { ok: false; reason: string } {
  if (/\.(?:cmd|bat|ps1|sh|bash|zsh)$/iu.test(filePath)) {
    return { ok: false, reason: `refusing script wrapper extension (${path.extname(filePath)})` };
  }
  const head = safeReadFileHeadBytes(filePath, 64);
  const headerCheck = inspectNativeBinaryHeader(head, platform);
  if (!headerCheck.ok) return headerCheck;
  if (platform === "windows") {
    const pe = inspectWindowsPeExecutable(filePath);
    if (!pe.valid) {
      return { ok: false, reason: pe.reason };
    }
  }
  return { ok: true };
}

function embeddedCodexAppOf(normalizedPath: string): EmbeddedCodexApp | null {
  if (/(?:^|\/)ChatGPT\.app\/Contents\//iu.test(normalizedPath)) return "chatgpt_app";
  if (/(?:^|\/)Codex\.app\/Contents\//iu.test(normalizedPath)) return "codex_app";
  return null;
}

/**
 * Single source of truth for agent install origin resolution shared by `checkAgentUpdate()`,
 * `resolveAgentUpdatePlan()`, and `AgentsService`.
 *
 * Separates original `program` path from its `realpath` target and ranks strong ownership evidence
 * strictly ahead of broad prefix fallbacks (e.g. `/opt/homebrew/`):
 * 1) macOS Codex desktop app bundle (`ChatGPT.app`, `Codex.app`)
 * 2) AA managed tools root (`~/.agents-anywhere/tools/...`)
 * 3) True Homebrew `Caskroom` (`brew_cask`) and `Cellar` (`brew_formula`, even with internal `node_modules`)
 * 4) Strong native installer roots (`~/.local/share/claude`, `~/.pi/agent/...`, `~/.omp/...`, `~/.qoder/...`, WinGet)
 * 5) Explicit Node package managers (`pnpm`, `bun`, `yarn`, `node_modules` / npm / nvm / fnm / volta / mise / asdf)
 * 6) Weak native bin paths (`~/.local/bin/claude`, `~/.local/bin/omp`)
 * 7) Broad `/opt/homebrew/` or `/home/linuxbrew/` prefix ONLY as weak fallback
 */
export function resolveInstallOrigin(
  agentId: string,
  program: string | null | undefined,
  platform: AgentPlatform,
  realpathFn: (p: string) => string = safeRealpath,
  readTextFn: (p: string) => string = safeReadShimHead,
): ResolvedInstallOrigin {
  if (!program) {
    return { origin: "native", embeddedCodexApp: null, program: null, resolvedProgram: null };
  }
  const resolved = realpathFn(program);
  const origNorm = program.replace(/\\/gu, "/");
  const realNorm = resolved.replace(/\\/gu, "/");
  const matchesEither = (re: RegExp): boolean => re.test(realNorm) || (realNorm !== origNorm && re.test(origNorm));

  const make = (origin: DetectedOrigin, embeddedCodexApp: EmbeddedCodexApp | null = null): ResolvedInstallOrigin => ({
    origin,
    embeddedCodexApp,
    program,
    resolvedProgram: resolved,
  });

  // 1) App bundle (macOS Codex inside ChatGPT.app / Codex.app) — checked BEFORE Homebrew so
  //    `/opt/homebrew/bin/codex -> /Applications/Codex.app/Contents/...` resolves as `app_bundle`.
  if (platform === "macos" && agentId === "codex") {
    const app = embeddedCodexAppOf(realNorm) ?? (realNorm !== origNorm ? embeddedCodexAppOf(origNorm) : null);
    if (app) return make("app_bundle", app);
  }

  // 2) AA managed tools root — checked BEFORE Homebrew so `/opt/homebrew/bin/codex -> ~/.agents-anywhere/tools/...`
  //    resolves as `managed_npm`.
  if (isManagedToolsPath(realNorm) || (realNorm !== origNorm && isManagedToolsPath(origNorm))) {
    return make("managed_npm");
  }

  // 3) True Homebrew Caskroom & Cellar — checked BEFORE `node_modules` so real Cellar formulas that
  //    internally vendor `node_modules` under `/Cellar/<formula>/...` remain `brew_formula`.
  if (matchesEither(/\/Caskroom\//iu)) return make("brew_cask");
  if (matchesEither(/\/Cellar\//iu)) return make("brew_formula");

  // 4) Strong native installer roots on the real target (and Windows WinGet / WindowsApps).
  if (platform === "windows" && matchesEither(/\/(?:Microsoft\/WinGet|WindowsApps)\//iu)) {
    return make("winget");
  }
  if (agentId === "claude" && /\/\.local\/share\/claude\//iu.test(realNorm)) {
    return make("native");
  }
  if (agentId === "pi" && /\/\.pi\/agent\/(?:bin|install)\//iu.test(realNorm)) {
    return make("native");
  }
  if (
    agentId === "omp" &&
    (/\/\.omp\//iu.test(realNorm) || /\/appdata\/local\/omp\/omp\.exe$/iu.test(realNorm))
  ) {
    return make("native");
  }
  if (agentId === "qoder" && /\/\.qoder\/(?:bin|entry)\//iu.test(realNorm)) {
    return make("native");
  }

  // 5) Explicit Node package managers (`pnpm`, `bun`, `yarn`, `node_modules` / npm / version managers) —
  //    checked BEFORE broad `/opt/homebrew/` & `/home/linuxbrew/` fallback so Homebrew Node global npm
  //    installs (`/opt/homebrew/bin/claude -> /opt/homebrew/lib/node_modules/...` and Linuxbrew equivalents)
  //    resolve as `npm`.
  const isWinShim = platform === "windows" && /\.(?:cmd|ps1|bat)$/iu.test(program);
  const shimText = isWinShim ? readTextFn(program) : "";

  if (matchesEither(/(?:^|\/)(?:\.?pnpm|pnpm-global)\//iu) || (shimText && /[\\/]\.pnpm[\\/]|pnpm/iu.test(shimText))) {
    return make("pnpm");
  }
  if (matchesEither(/(?:^|\/)\.?bun\//iu)) {
    return make("bun");
  }
  if (matchesEither(/(?:^|\/)yarn\/(?:bin|global)\//iu) || matchesEither(/\/AppData\/Local\/Yarn\//iu)) {
    return make("yarn");
  }
  if (
    matchesEither(/(?:^|\/)node_modules\//iu) ||
    matchesEither(/(?:^|\/)(?:npm|nvm|nvm4w|fnm|volta|asdf|mise|nodenv|corepack|nodejs|node_global|node-global)\//iu) ||
    (isWinShim && /node_modules|node\.exe|\bnpm\b/iu.test(shimText)) ||
    // Native standalone Claude/Pi/Codex/Qoder/CodeBuddy/OMP on Windows (outside `~/.pi/agent/`) is an `.exe`;
    // a `.cmd`/`.ps1`/`.bat` shim elsewhere is Node/npm-managed.
    (isWinShim &&
      (agentId === "claude" ||
        agentId === "pi" ||
        agentId === "codex" ||
        agentId === "qoder" ||
        agentId === "codebuddy" ||
        agentId === "omp"))
  ) {
    return make("npm");
  }

  // 6) Standard native bin locations on the real target.
  if (agentId === "claude" && /\/\.local\/bin\/claude(?:\.exe)?$/iu.test(realNorm)) {
    return make("native");
  }
  if (agentId === "omp" && /\/\.local\/bin\/omp$/iu.test(realNorm)) {
    return make("native");
  }

  // 7) Broad Homebrew prefix ONLY as a weak fallback when none of the strong ownership signals above matched.
  if (matchesEither(/\/(?:opt\/homebrew|home\/linuxbrew)\//iu)) {
    return make("brew_formula");
  }

  return make("native");
}

/** Detects whether a Codex CLI path (or its symlink target) lives inside a desktop app bundle that updates it. */
export function detectEmbeddedCodexApp(
  program: string | null | undefined,
  realpathFn: (p: string) => string = safeRealpath,
): EmbeddedCodexApp | null {
  return resolveInstallOrigin("codex", program, "macos", realpathFn).embeddedCodexApp;
}

export function detectInstallOrigin(
  agentId: string,
  program: string | null | undefined,
  platform: AgentPlatform,
  realpathFn: (p: string) => string = safeRealpath,
  readTextFn: (p: string) => string = safeReadShimHead,
): DetectedOrigin {
  return resolveInstallOrigin(agentId, program, platform, realpathFn, readTextFn).origin;
}

/**
 * Builds the cache fingerprint for an agent update check so cached `latest_version` entries
 * never bleed across version changes, install-path switches, platform changes, or origin reclassifications.
 */
export function buildAgentUpdateSourceFingerprint(
  version: string | null | undefined,
  program: string | null | undefined,
  platform: AgentPlatform,
  origin: DetectedOrigin,
): string {
  return `${version ?? ""}|${program ?? ""}|${platform}|${origin}`;
}

export function shellQuote(value: string, platform: AgentPlatform): string {
  if (platform === "windows") {
    return `'${value.replace(/'/gu, "''")}'`;
  }
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function formatExecutableInvocation(executablePath: string, platform: AgentPlatform): string {
  if (platform === "windows") {
    return `& ${shellQuote(executablePath, "windows")}`;
  }
  return shellQuote(executablePath, platform);
}

function quoteCommandArgsForPlatform(args: readonly string[], platform: AgentPlatform): string[] {
  if (platform !== "windows") return [...args];
  return args.map((tok) =>
    !isAlreadyQuoted(tok) && /[@,;&|$`'"\s]/u.test(tok) ? shellQuote(tok, "windows") : tok,
  );
}

function isAlreadyQuoted(token: string): boolean {
  return (
    (token.startsWith("'") && token.endsWith("'") && token.length >= 2) ||
    (token.startsWith('"') && token.endsWith('"') && token.length >= 2)
  );
}

/**
 * Prepares a package-manager command for the target platform shell.
 *
 * On Windows, `defaultInstallRunner` executes via `powershell.exe -Command`:
 * 1. Bare `npm`/`pnpm`/`yarn` resolves to `.ps1` before `.cmd` and fails under `Restricted`/GPO policies;
 *    rewriting to `npm.cmd`/`pnpm.cmd`/`yarn.cmd` bypasses `.ps1` completely.
 * 2. Unquoted `@scope/pkg@latest` triggers PowerShell's `@` splatting operator and `,` triggers array splitting,
 *    causing scoped npm packages like `@openai/codex@latest` to fail 100% of the time unless single-quoted.
 */
/**
 * Appends directories to `PATH` (preserving existing entries first and avoiding case-insensitive
 * duplicates on Windows) so colocated `npm.cmd`/`node.exe` beside an agent shim are discoverable.
 */
export function appendPathDirsEnv(
  env: NodeJS.ProcessEnv,
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const cleaned = dirs.map((d) => d.trim()).filter(Boolean);
  if (cleaned.length === 0) return env;
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  const pathKey = isWin ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH") : "PATH";
  const existing = (env[pathKey] ?? "").split(sep).filter(Boolean);
  const seen = new Set(existing.map((p) => (isWin ? p.toLowerCase() : p)));
  const additions: string[] = [];
  for (const dir of cleaned) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    additions.push(dir);
  }
  if (additions.length === 0) return env;
  return {
    ...env,
    [pathKey]: [...existing, ...additions].join(sep),
  };
}

/**
 * Prepends directories to the front of `PATH` (deduplicating against existing entries so the
 * selected directories always take precedence, case-insensitively on Windows).
 */
export function prependPathDirsEnv(
  env: NodeJS.ProcessEnv,
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const cleaned = dirs.map((d) => d.trim()).filter(Boolean);
  if (cleaned.length === 0) return env;
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  const pathKey = isWin ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH") : "PATH";
  const existing = (env[pathKey] ?? "").split(sep).filter(Boolean);
  const head: string[] = [];
  const seen = new Set<string>();
  for (const dir of cleaned) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    head.push(dir);
  }
  const tail: string[] = [];
  for (const dir of existing) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    tail.push(dir);
  }
  return {
    ...env,
    [pathKey]: [...head, ...tail].join(sep),
  };
}

/**
 * Wraps a Windows PowerShell install/update command so `$env:Path` appends any newly registered
 * Machine/User `Path` entries from the Windows Registry (preserving existing `$env:Path` priority
 * at the front). This avoids failing with "node/npm not recognized" when Node.js was installed
 * or added to PATH after Agents Anywhere Desktop started, without swallowing the command's exit status.
 */
export function wrapWindowsPowerShellCommand(command: string): string {
  const refreshPrefix =
    "try { $__cur = @($env:Path -split ';' | Where-Object { $_ }); $__seen = @{}; foreach ($__p in $__cur) { $__seen[$__p.ToLowerInvariant()] = $true }; $__add = @(([Environment]::GetEnvironmentVariable('Path','Machine'), [Environment]::GetEnvironmentVariable('Path','User')) -join ';' -split ';' | Where-Object { $_ -and -not $__seen.ContainsKey($_.ToLowerInvariant()) } | ForEach-Object { $__seen[$_.ToLowerInvariant()] = $true; $_ }); if ($__add.Count -gt 0) { $env:Path = ($__cur + $__add) -join ';' } } catch {}";
  return `${refreshPrefix}; ${command}`;
}

export function prepareInstallCommandForPlatform(
  command: string,
  method: AgentInstallMethod["id"] | AgentUpdateMethodKind,
  platform: AgentPlatform,
): string {
  if (platform !== "windows" || method !== "npm") return command;
  const parts = command.trim().split(/\s+/u);
  if (parts.length === 0) return command;
  const head = parts[0]!.toLowerCase();
  if (head === "npm" || head === "pnpm" || head === "yarn") {
    parts[0] = `${head}.cmd`;
  }
  for (let i = 1; i < parts.length; i += 1) {
    const tok = parts[i]!;
    if (!isAlreadyQuoted(tok) && /[@,;&|$`'"\s]/u.test(tok)) {
      parts[i] = shellQuote(tok, "windows");
    }
  }
  return parts.join(" ");
}

function extractNpmPackageWithLatest(installCommand: string): string | null {
  const parts = installCommand.trim().split(/\s+/u);
  const last = parts[parts.length - 1];
  if (!last) return null;
  const unquoted = isAlreadyQuoted(last) ? last.slice(1, -1) : last;
  const slashIdx = unquoted.indexOf("/");
  const tagIdx = unquoted.indexOf("@", slashIdx >= 0 ? slashIdx + 1 : 1);
  return tagIdx === -1 ? `${unquoted}@latest` : unquoted;
}

/**
 * Strips `~/.agents-anywhere/tools/...` entries from `PATH` so external package-manager detection
 * never confuses AA's internal managed npm runtime for a user-installed system `npm`.
 */
export function stripManagedToolsFromPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const isWin = platform === "win32";
  const sep = isWin ? ";" : ":";
  const pathKey = isWin ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH") : "PATH";
  const raw = env[pathKey];
  if (!raw) return env;
  const filtered = raw
    .split(sep)
    .filter((entry) => entry && !isManagedToolsPath(`${entry}/`));
  return { ...env, [pathKey]: filtered.join(sep) };
}

/**
 * Returns candidate sibling bin directories for an external agent binary (`program` and its `realpath`
 * target, plus `<prefix>/bin` when located under `<prefix>/lib/node_modules/...`), excluding AA managed
 * tools directories. Used both to locate the matching external package manager and to enrich `PATH`
 * when running external upgrades.
 */
export function externalManagerBinDirs(
  program: string | null | undefined,
  resolvedProgram: string | null | undefined,
  platform: AgentPlatform,
): string[] {
  const isWin = platform === "windows";
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | null | undefined) => {
    if (!dir) return;
    const trimmed = dir.trim();
    if (!trimmed) return;
    if (isManagedToolsPath(`${trimmed}/`)) return;
    const key = isWin ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(trimmed);
  };
  // Prioritize `<prefix>/bin` inferred from `lib/node_modules/` so symlinks placed in an unrelated
  // directory (e.g. `/usr/local/bin/claude -> /opt/homebrew/lib/node_modules/...`) resolve the
  // package manager from the real prefix first.
  if (!isWin) {
    for (const raw of [resolvedProgram, program]) {
      if (!raw || !raw.startsWith("/")) continue;
      const libNm = /^(.*)\/lib\/node_modules\//u.exec(raw);
      if (libNm?.[1]) {
        add(path.posix.join(libNm[1], "bin"));
      }
    }
  }
  for (const raw of [program, resolvedProgram]) {
    if (!raw) continue;
    const isAbs = isWin ? path.win32.isAbsolute(raw) : raw.startsWith("/");
    if (!isAbs) continue;
    if (isWin) {
      add(path.win32.dirname(raw));
      const nm = /^(.*)[\\/]node_modules[\\/]/iu.exec(raw);
      if (nm?.[1]) {
        add(nm[1]);
        if (/[\\/]lib$/iu.test(nm[1])) {
          add(path.win32.dirname(nm[1]));
        }
      }
    } else {
      add(path.posix.dirname(raw));
      const libNm = /^(.*)\/lib\/node_modules\//u.exec(raw);
      if (libNm?.[1]) {
        add(path.posix.join(libNm[1], "bin"));
      }
    }
  }
  return dirs;
}

export function findExternalNodeManager(
  manager: "npm" | "pnpm" | "bun" | "yarn",
  options: {
    program: string | null | undefined;
    resolvedProgram: string | null | undefined;
    platform: AgentPlatform;
    env?: NodeJS.ProcessEnv;
    siblingOnly?: boolean;
  },
): string | undefined {
  const nodePlat: NodeJS.Platform =
    options.platform === "windows" ? "win32" : options.platform === "macos" ? "darwin" : "linux";
  const baseEnv = stripManagedToolsFromPath(options.env ?? process.env, nodePlat);
  const siblingDirs = externalManagerBinDirs(options.program, options.resolvedProgram, options.platform);
  const normalizeWinManager = (found: string | undefined): string | undefined => {
    if (!found || options.platform !== "windows") return found;
    if (/\.ps1$/iu.test(found)) {
      const cmdCandidate = found.replace(/\.ps1$/iu, ".cmd");
      if (existsSync(cmdCandidate)) return cmdCandidate;
    }
    return found;
  };
  if (siblingDirs.length > 0) {
    const siblingFound = normalizeWinManager(
      findExecutable([manager], {
        folders: siblingDirs,
        env: baseEnv,
        pathEnv: "",
        platform: nodePlat,
      }),
    );
    if (siblingFound) return siblingFound;
  }
  if (options.siblingOnly) return undefined;
  return normalizeWinManager(
    findExecutable([manager], {
      env: baseEnv,
      platform: nodePlat,
    }),
  );
}

export function buildExternalNodeManagerUpgradeCommand(
  manager: "npm" | "pnpm" | "bun" | "yarn",
  pkgWithTag: string,
  platform: AgentPlatform,
  extraFlags: readonly string[] = [],
  managerPath?: string,
): string {
  const forwardedFlags = extraFlags.filter((flag) => {
    if (flag === "--ignore-scripts") return true;
    return manager === "npm";
  });
  const subArgs =
    manager === "pnpm"
      ? ["add", "-g"]
      : manager === "bun"
        ? ["install", "-g"]
        : manager === "yarn"
          ? ["global", "add"]
          : ["install", "-g"];
  const args = quoteCommandArgsForPlatform([...subArgs, ...forwardedFlags, pkgWithTag], platform);
  const trimmedPath = managerPath?.trim();
  const executable = trimmedPath
    ? formatExecutableInvocation(trimmedPath, platform)
    : platform === "windows" && (manager === "npm" || manager === "pnpm" || manager === "yarn")
      ? `${manager}.cmd`
      : manager;
  return `${executable} ${args.join(" ")}`;
}

function toNpmUpgradeCommand(
  installCommand: string,
  platform: AgentPlatform,
  managerPath?: string,
): string {
  const parts = installCommand.trim().split(/\s+/u);
  if (parts.length === 0) return installCommand;
  const last = parts[parts.length - 1]!;
  // Append `@latest` unless the package already carries a dist-tag/version suffix (ignoring leading `@scope/`).
  const slashIdx = last.indexOf("/");
  const tagIdx = last.indexOf("@", slashIdx >= 0 ? slashIdx + 1 : 1);
  if (tagIdx === -1) {
    parts[parts.length - 1] = `${last}@latest`;
  }
  const trimmedPath = managerPath?.trim();
  if (trimmedPath) {
    const rest = quoteCommandArgsForPlatform(parts.slice(1), platform);
    return `${formatExecutableInvocation(trimmedPath, platform)}${rest.length > 0 ? ` ${rest.join(" ")}` : ""}`;
  }
  return prepareInstallCommandForPlatform(parts.join(" "), "npm", platform);
}

/** Detects transient Windows NTFS file-lock errors (e.g. `codex.exe` or daemon still releasing handles). */
export function isWindowsFileLockOutput(result: AgentUpdateRunnerResult): boolean {
  const combined = `${result.error ?? ""}\n${result.output}`;
  return /\b(?:EBUSY|EPERM|EACCES)\b|being used by another process|access is denied|resource busy or locked|daemon or updater is starting or running|cannot access the file/iu.test(
    combined,
  );
}

/** Parses Codex's own "managed by npm/pnpm/bun" refusal output when `codex update` declines to self-update. */
export function detectCodexExternalManagerFromOutput(output: string): "npm" | "pnpm" | "bun" | null {
  if (/managed by pnpm|pnpm add -g @openai\/codex/iu.test(output)) return "pnpm";
  if (/managed by bun|bun (?:install|add) -g @openai\/codex/iu.test(output)) return "bun";
  if (/managed by npm|npm install -g @openai\/codex/iu.test(output)) return "npm";
  return null;
}

/** Builds a best-effort command to stop Codex's background app-server daemon before replacing binaries on Windows. */
export function buildCodexDaemonStopCommand(program: string | null | undefined, platform: AgentPlatform): string {
  const exe = program?.trim() || "codex";
  if (platform === "windows") {
    return `& ${shellQuote(exe, "windows")} app-server daemon stop`;
  }
  return `${shellQuote(exe, platform)} app-server daemon stop`;
}

function toBrewUpgradeCommand(installCommand: string, preferCask: boolean): string {
  const trimmed = installCommand.trim();
  const replaced = trimmed.replace(/^brew\s+install\b/u, "brew upgrade");
  if (preferCask && !/\s--cask\b/u.test(replaced)) {
    return replaced.replace(/^brew\s+upgrade\s+/u, "brew upgrade --cask ");
  }
  return replaced;
}

function toWingetUpgradeCommand(installCommand: string): string {
  const match = /^winget\s+install\s+(.+)$/iu.exec(installCommand.trim());
  const pkg = match?.[1]?.trim();
  if (!pkg) return installCommand;
  return `winget upgrade --id ${pkg} --accept-source-agreements --accept-package-agreements`;
}

export interface ResolveAgentUpdatePlanOptions {
  agent: CatalogAgent;
  program: string | null;
  platform: AgentPlatform;
  /** Availability of catalog install methods (e.g. from `AgentScanEntry.install_methods`). */
  availableMethods: ReadonlyArray<{ id: AgentInstallMethod["id"]; command: string; available: boolean }>;
  env?: NodeJS.ProcessEnv;
  /** True/false when scan explicitly probed external system `npm` (distinct from AA's built-in managed npm). */
  externalNpmAvailable?: boolean;
  realpathFn?: (p: string) => string;
  readTextFn?: (p: string) => string;
  hasExecutableFn?: (name: string) => boolean;
  inspectBinaryFn?: (filePath: string, platform: AgentPlatform) => { ok: true } | { ok: false; reason: string };
}

export function resolveAgentUpdatePlan(options: ResolveAgentUpdatePlanOptions): AgentUpdatePlan | null {
  const { agent, program, platform, availableMethods, realpathFn, readTextFn } = options;
  if (!supportsAgentUpdateCheck(agent.id)) return null;

  const originInfo = resolveInstallOrigin(agent.id, program, platform, realpathFn, readTextFn);
  const resolvedProgram = originInfo.resolvedProgram;

  const managerBinDirOf = (managerPath: string): string =>
    platform === "windows" ? path.win32.dirname(managerPath) : path.posix.dirname(managerPath);

  const resolveManager = (
    manager: "npm" | "pnpm" | "bun" | "yarn",
  ): { found: boolean; managerPath?: string; managerBinDir?: string } => {
    if (options.hasExecutableFn) {
      return { found: options.hasExecutableFn(manager) };
    }
    const detectedPath = findExternalNodeManager(manager, {
      program,
      resolvedProgram,
      platform,
      ...(options.env ? { env: options.env } : {}),
    });
    if (!detectedPath) return { found: false };
    return { found: true, managerPath: detectedPath, managerBinDir: managerBinDirOf(detectedPath) };
  };

  const findMethod = (id: AgentInstallMethod["id"]) =>
    availableMethods.find((m) => m.id === id && m.available) ?? null;

  // Fallback to catalog methods if scan did not include availability metadata.
  const catalogForPlatform = installMethods(agent, platform);
  const effectiveMethod = (id: AgentInstallMethod["id"]) => {
    const scanned = availableMethods.find((m) => m.id === id);
    if (scanned) return scanned.available ? scanned : null;
    const cat = catalogForPlatform.find((m) => m.id === id);
    return cat ? { id: cat.id, command: cat.command, available: true } : null;
  };

  // Special case: Antigravity CLI bootstrapper refuses to overwrite an existing `agy` binary.
  // Stage into a sibling directory on the same filesystem via `-d <stagingDir>` and atomically swap.
  if (agent.id === "antigravity") {
    const scriptMethod = effectiveMethod("script");
    if (!program || !scriptMethod) return null;
    const targetPath = resolvedProgram ?? program;
    const inspectFn = options.inspectBinaryFn ?? inspectNativeBinaryFile;
    if (options.inspectBinaryFn || existsSync(targetPath)) {
      const check = inspectFn(targetPath, platform);
      if (!check.ok) {
        // Never plan an in-place overwrite of a user custom wrapper script or non-binary file.
        return null;
      }
    }
    const binaryName = platform === "windows" ? "agy.exe" : "agy";
    const displayCmd =
      platform === "windows"
        ? "& ([scriptblock]::Create((irm https://antigravity.google/cli/install.ps1))) -d <staging>"
        : "curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- -d <staging>";
    return {
      method: "script",
      command: displayCmd,
      stagedBinary: {
        targetPath,
        binaryName,
        buildCommand: (stagingDir: string) =>
          platform === "windows"
            ? `& ([scriptblock]::Create((irm https://antigravity.google/cli/install.ps1))) -d ${shellQuote(stagingDir, "windows")}`
            : `curl -fsSL https://antigravity.google/cli/install.sh | bash -s -- -d ${shellQuote(stagingDir, platform)}`,
      },
    };
  }

  const origin = originInfo.origin;

  // A CLI embedded in a desktop app bundle (e.g. Codex inside ChatGPT.app / Codex.app) is updated by that
  // app; its own `update` command refuses to run, so there is no safe one-click update plan.
  if (origin === "app_bundle") return null;

  if (origin === "brew_cask" || origin === "brew_formula") {
    const brewMethod = effectiveMethod("brew");
    if (brewMethod) {
      return {
        method: "brew",
        command: toBrewUpgradeCommand(brewMethod.command, origin === "brew_cask"),
      };
    }
    return null;
  }

  if (origin === "winget") {
    const wingetMethod = effectiveMethod("winget");
    if (wingetMethod) {
      return {
        method: "winget",
        command: toWingetUpgradeCommand(wingetMethod.command),
      };
    }
    return null;
  }

  if (origin === "pnpm" || origin === "bun" || origin === "yarn") {
    const npmCatalog = catalogForPlatform.find((m) => m.id === "npm");
    const parsedNpm = npmCatalog ? parseCatalogNpmCommand(npmCatalog.command, { appendLatest: true }) : null;
    const pkgWithTag = parsedNpm?.packageSpec ?? (npmCatalog ? extractNpmPackageWithLatest(npmCatalog.command) : null);
    if (pkgWithTag) {
      const resolved = resolveManager(origin);
      if (resolved.found) {
        return {
          method: "npm",
          command: buildExternalNodeManagerUpgradeCommand(
            origin,
            pkgWithTag,
            platform,
            parsedNpm?.extraFlags ?? [],
            resolved.managerPath,
          ),
          ...(resolved.managerPath ? { managerPath: resolved.managerPath } : {}),
          ...(resolved.managerBinDir ? { managerBinDir: resolved.managerBinDir } : {}),
        };
      }
    }
    // Never silently fall back from pnpm/bun/yarn to `npm install -g` (or native/script),
    // which would either fail or create a duplicate install in a different prefix.
    return null;
  }

  if (origin === "managed_npm") {
    const npmMethod = effectiveMethod("npm") ?? catalogForPlatform.find((m) => m.id === "npm");
    if (npmMethod) {
      const parsed = parseCatalogNpmCommand(npmMethod.command, { appendLatest: true });
      return {
        method: "npm",
        command: toNpmUpgradeCommand(npmMethod.command, platform),
        ...(parsed ? { managedNpm: parsed } : {}),
      };
    }
    return null;
  }

  if (origin === "npm") {
    const npmCatalog = catalogForPlatform.find((m) => m.id === "npm") ?? availableMethods.find((m) => m.id === "npm") ?? null;
    if (!npmCatalog) return null;
    const siblingNpmPath = options.hasExecutableFn
      ? undefined
      : findExternalNodeManager("npm", {
          program,
          resolvedProgram,
          platform,
          ...(options.env ? { env: options.env } : {}),
          siblingOnly: true,
        });
    if (options.externalNpmAvailable === false && !siblingNpmPath) {
      return null;
    }
    const resolvedNpm = siblingNpmPath
      ? { found: true, managerPath: siblingNpmPath, managerBinDir: managerBinDirOf(siblingNpmPath) }
      : resolveManager("npm");
    if (platform !== "windows" && options.externalNpmAvailable !== true && !resolvedNpm.found) {
      return null;
    }
    return {
      method: "npm",
      command: toNpmUpgradeCommand(npmCatalog.command, platform, resolvedNpm.managerPath),
      ...(resolvedNpm.managerPath ? { managerPath: resolvedNpm.managerPath } : {}),
      ...(resolvedNpm.managerBinDir ? { managerBinDir: resolvedNpm.managerBinDir } : {}),
    };
  }

  // Native self-updaters for non-package-manager installs.
  if (agent.id === "pi" && program) {
    const invoke =
      platform === "windows"
        ? `& ${shellQuote(program, "windows")} update --self`
        : `${shellQuote(program, platform)} update --self`;
    return {
      method: "native",
      command: invoke,
    };
  }
  if (
    (agent.id === "claude" ||
      agent.id === "codex" ||
      agent.id === "cursor" ||
      agent.id === "qoder" ||
      agent.id === "codebuddy" ||
      agent.id === "omp") &&
    program
  ) {
    const invoke =
      platform === "windows"
        ? `& ${shellQuote(program, "windows")} update`
        : `${shellQuote(program, platform)} update`;
    return {
      method: "native",
      command: invoke,
    };
  }

  // Script re-install (safe idempotent upgrade for pi, amp, copilot, opencode, qwen, kimi, minimax, goose).
  const scriptMethod = findMethod("script") ?? effectiveMethod("script");
  if (scriptMethod) {
    return {
      method: "script",
      command: scriptMethod.command,
    };
  }

  const npmMethod = findMethod("npm") ?? effectiveMethod("npm");
  if (npmMethod) {
    const resolved = resolveManager("npm");
    return {
      method: "npm",
      command: toNpmUpgradeCommand(npmMethod.command, platform, resolved.managerPath),
      ...(resolved.managerPath ? { managerPath: resolved.managerPath } : {}),
      ...(resolved.managerBinDir ? { managerBinDir: resolved.managerBinDir } : {}),
    };
  }

  const brewMethod = findMethod("brew") ?? effectiveMethod("brew");
  if (brewMethod) {
    return {
      method: "brew",
      command: toBrewUpgradeCommand(brewMethod.command, false),
    };
  }

  const wingetMethod = findMethod("winget") ?? effectiveMethod("winget");
  if (wingetMethod) {
    return {
      method: "winget",
      command: toWingetUpgradeCommand(wingetMethod.command),
    };
  }

  return null;
}

// ── Latest version fetching ────────────────────────────────────────────────────────────────────────────────────

function antigravityManifestPlatform(platform: AgentPlatform, arch: string): string | null {
  const mappedArch =
    arch === "x64" || arch === "amd64"
      ? "amd64"
      : arch === "arm64" || arch === "aarch64"
        ? "arm64"
        : null;
  if (!mappedArch) return null;
  if (platform === "macos") return `darwin_${mappedArch}`;
  if (platform === "windows") return `windows_${mappedArch}`;
  if (platform === "linux") {
    const isMusl =
      existsSync("/lib/libc.musl-x86_64.so.1") || existsSync("/lib/libc.musl-aarch64.so.1");
    return isMusl ? `linux_${mappedArch}_musl` : `linux_${mappedArch}`;
  }
  return null;
}

async function fetchText(
  url: string,
  fetchImpl: typeof fetch,
  accept: string,
  signal?: AbortSignal,
): Promise<string> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), CHECK_FETCH_TIMEOUT_MS);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, {
      headers: { accept },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

async function fetchNpmLatestVersion(
  pkg: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  const tryRegistry = async (base: string): Promise<string> => {
    const raw = await fetchText(`${base}/${pkg}/latest`, fetchImpl, "application/json", signal);
    const parsed = JSON.parse(raw) as { version?: unknown };
    const ver = typeof parsed.version === "string" ? extractAgentSemver(parsed.version) : null;
    if (!ver) throw new Error(`Invalid npm registry version for ${pkg}`);
    return ver;
  };
  try {
    return await tryRegistry(NPM_OFFICIAL_REGISTRY);
  } catch (primaryErr) {
    if (signal?.aborted) throw primaryErr;
    return await tryRegistry(NPM_MIRROR_REGISTRY);
  }
}

export function parseGitHubAtomLatestSemver(xml: string): string | null {
  const re = /\/releases\/tag\/([^"'<>\\/\s]+)/giu;
  let match: RegExpExecArray | null;
  const versions: string[] = [];
  while ((match = re.exec(xml)) !== null) {
    const rawTag = match[1]?.trim();
    if (!rawTag) continue;
    let decoded = rawTag;
    try {
      decoded = decodeURIComponent(rawTag);
    } catch {
      // keep raw tag
    }
    // Only match top-level release tags like `v1.63.0` or `1.63.0` (ignore prefixed sub-crate tags like `oi-kit-v0.1.0`).
    const exact = /^v?(\d+\.\d+\.\d+)$/u.exec(decoded);
    if (exact?.[1]) {
      versions.push(exact[1]);
    }
  }
  if (versions.length === 0) return null;
  versions.sort((a, b) => compareAgentVersions(b, a) ?? 0);
  return versions[0] ?? null;
}

const SEMVER_GLOBAL_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/gu;

function defaultExecCheckCommand(
  program: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform },
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const childEnv = inheritedEnv(options.env);
  const nodePlatform = options.platform ?? process.platform;
  return new Promise((resolve) => {
    let resolved: ReturnType<typeof resolveSpawnCommand>;
    try {
      resolved = resolveSpawnCommand(program, args, childEnv, nodePlatform);
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    try {
      execFile(
        resolved.file,
        resolved.args,
        {
          encoding: "utf8",
          timeout: options.timeoutMs,
          maxBuffer: 256 * 1024,
          windowsHide: true,
          env: childEnv,
          ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (err, stdout, stderr) => {
          if (err) {
            const code = typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number"
              ? Number((err as NodeJS.ErrnoException & { code?: unknown }).code)
              : null;
            resolve({ exitCode: code, stdout: stdout ?? "", stderr: stderr ?? "" });
            return;
          }
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
        },
      );
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export function parseCliUpdateCheckVersion(
  output: string,
  currentVersion: string | null,
): string | null {
  const clean = output.trim();
  if (!clean) return null;
  const matches = [...clean.matchAll(SEMVER_GLOBAL_RE)]
    .map((m) => m[1]!)
    .filter((v) => parseSemver(v) !== null);
  if (/already up to date|up-to-date/iu.test(clean)) {
    return matches[0] ?? currentVersion ?? null;
  }
  if (matches.length === 0) return null;
  const sorted = [...new Set(matches)].sort((a, b) => compareAgentVersions(b, a) ?? 0);
  const highest = sorted[0] ?? null;
  if (highest && currentVersion && compareAgentVersions(highest, currentVersion) === 1) {
    return highest;
  }
  if (/available|latest|new version|update to/iu.test(clean)) {
    return highest;
  }
  return null;
}

async function fetchLatestVersionForAgent(
  agentId: string,
  options: {
    fetchImpl: typeof fetch;
    platform: AgentPlatform;
    arch: string;
    program?: string | null;
    currentVersion?: string | null;
    env?: NodeJS.ProcessEnv;
    execCheckCommand?: AgentUpdateCheckExec;
    signal?: AbortSignal;
  },
): Promise<string> {
  const source = AGENT_UPDATE_SOURCES[agentId];
  if (!source) {
    throw new Error(`Update check is not supported for ${agentId}`);
  }
  const { fetchImpl, platform, arch, signal } = options;
  switch (source.kind) {
    case "claude_gcs_then_npm": {
      try {
        const text = await fetchText(source.gcsUrl, fetchImpl, "text/plain, */*", signal);
        const ver = extractAgentSemver(text);
        if (ver) return ver;
      } catch {
        // Fall through to npm mirror below.
      }
      return fetchNpmLatestVersion(source.npmPackage, fetchImpl, signal);
    }
    case "npm":
      return fetchNpmLatestVersion(source.npmPackage, fetchImpl, signal);
    case "antigravity_manifest": {
      const platformTag = antigravityManifestPlatform(platform, arch);
      if (!platformTag) {
        throw new Error(`Unsupported Antigravity platform: ${platform}/${arch}`);
      }
      const raw = await fetchText(
        `${source.baseUrl}/manifests/${platformTag}.json`,
        fetchImpl,
        "application/json",
        signal,
      );
      const parsed = JSON.parse(raw) as { version?: unknown };
      const ver = typeof parsed.version === "string" ? extractAgentSemver(parsed.version) : null;
      if (!ver) throw new Error("Invalid Antigravity release manifest");
      return ver;
    }
    case "github_atom": {
      const xml = await fetchText(
        `https://github.com/${source.owner}/${source.repo}/releases.atom`,
        fetchImpl,
        "application/atom+xml, application/xml, text/xml, */*",
        signal,
      );
      const latest = parseGitHubAtomLatestSemver(xml);
      if (!latest) throw new Error(`No semver release found for ${source.owner}/${source.repo}`);
      return latest;
    }
    case "cli_check_then_github_atom": {
      if (options.program) {
        try {
          const execFn = options.execCheckCommand ?? defaultExecCheckCommand;
          const res = await execFn(options.program, source.args, {
            timeoutMs: CHECK_FETCH_TIMEOUT_MS,
            ...(signal ? { signal } : {}),
            ...(options.env ? { env: options.env } : {}),
          });
          if (res.exitCode === 0) {
            const ver = parseCliUpdateCheckVersion(
              `${res.stdout}\n${res.stderr}`,
              options.currentVersion ?? null,
            );
            if (ver) return ver;
          }
        } catch {
          // Fall through to GitHub Releases Atom feed below.
        }
      }
      const xml = await fetchText(
        `https://github.com/${source.owner}/${source.repo}/releases.atom`,
        fetchImpl,
        "application/atom+xml, application/xml, text/xml, */*",
        signal,
      );
      const latest = parseGitHubAtomLatestSemver(xml);
      if (!latest) throw new Error(`No semver release found for ${source.owner}/${source.repo}`);
      return latest;
    }
    case "cursor_install_script": {
      const scriptText = await fetchText(source.url, fetchImpl, "text/plain, */*", signal);
      const match =
        /\$version\s*=\s*['"]([0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}-[0-9A-Za-z._-]+)['"]/u.exec(scriptText) ??
        /Installing Cursor CLI\s+([0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}-[0-9A-Za-z._-]+)/u.exec(scriptText) ??
        /\b([0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}-[0-9a-f]{6,12})\b/u.exec(scriptText);
      const ver = match?.[1] ? extractAgentSemver(match[1]) : null;
      if (!ver) throw new Error("Unable to parse latest Cursor CLI version from install script");
      return ver;
    }
  }
}

export interface CheckAgentUpdateOptions {
  agent: CatalogAgent | null;
  agentId: string;
  installedVersion: string | null;
  program: string | null;
  availableMethods: ReadonlyArray<{ id: AgentInstallMethod["id"]; command: string; available: boolean }>;
  platform: AgentPlatform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  externalNpmAvailable?: boolean;
  fetchImpl?: typeof fetch;
  execCheckCommand?: AgentUpdateCheckExec;
  realpathFn?: (p: string) => string;
  readTextFn?: (p: string) => string;
  hasExecutableFn?: (name: string) => boolean;
  inspectBinaryFn?: (filePath: string, platform: AgentPlatform) => { ok: true } | { ok: false; reason: string };
  signal?: AbortSignal;
  now?: () => number;
}

export async function checkAgentUpdate(options: CheckAgentUpdateOptions): Promise<AgentUpdateInfo> {
  const { agent, agentId, installedVersion, program, availableMethods, platform } = options;
  const now = options.now ?? Date.now;
  const currentVersion = extractAgentSemver(installedVersion);

  if (!agent || !supportsAgentUpdateCheck(agentId)) {
    return {
      agent_id: agentId,
      supported: false,
      status: "unsupported",
      current_version: currentVersion,
      latest_version: null,
      update_available: false,
      can_update: false,
      update_method: null,
      update_command: null,
      checked_at: null,
      cached: false,
      error: null,
    };
  }

  const checkedAt = new Date(now()).toISOString();
  const originInfo = resolveInstallOrigin(agentId, program, platform, options.realpathFn, options.readTextFn);
  if (originInfo.origin === "app_bundle" && originInfo.embeddedCodexApp) {
    // The CLI is bundled and updated by a desktop app (e.g. Codex inside ChatGPT.app / Codex.app). Its own
    // `update` command refuses to run and npm's latest version does not describe the app's bundled CLI, so
    // report the installation as app-managed instead of suggesting a doomed one-click update.
    return {
      agent_id: agentId,
      supported: false,
      status: "unsupported",
      current_version: currentVersion,
      latest_version: null,
      update_available: false,
      can_update: false,
      update_method: null,
      update_command: null,
      update_managed_by: originInfo.embeddedCodexApp,
      checked_at: checkedAt,
      cached: false,
      error: null,
    };
  }

  const plan = resolveAgentUpdatePlan({
    agent,
    program,
    platform,
    availableMethods,
    ...(options.env ? { env: options.env } : {}),
    ...(options.externalNpmAvailable !== undefined ? { externalNpmAvailable: options.externalNpmAvailable } : {}),
    ...(options.realpathFn ? { realpathFn: options.realpathFn } : {}),
    ...(options.readTextFn ? { readTextFn: options.readTextFn } : {}),
    ...(options.hasExecutableFn ? { hasExecutableFn: options.hasExecutableFn } : {}),
    ...(options.inspectBinaryFn ? { inspectBinaryFn: options.inspectBinaryFn } : {}),
  });

  try {
    const latestVersion = await fetchLatestVersionForAgent(agentId, {
      fetchImpl: options.fetchImpl ?? fetch,
      platform,
      arch: options.arch ?? process.arch,
      program,
      currentVersion,
      ...(options.env ? { env: options.env } : {}),
      ...(options.execCheckCommand ? { execCheckCommand: options.execCheckCommand } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!currentVersion) {
      return {
        agent_id: agentId,
        supported: true,
        status: "error",
        current_version: null,
        latest_version: latestVersion,
        update_available: false,
        can_update: Boolean(plan),
        update_method: plan?.method ?? null,
        update_command: plan?.command ?? null,
        checked_at: checkedAt,
        cached: false,
        error: "Unable to determine installed version",
      };
    }

    const cmp = compareAgentVersions(currentVersion, latestVersion);
    // Cursor uses date + short git hash (e.g. `2026.12.15-99da7c2`). Treat a different hash on the same
    // date (when latest !== current and date is not older) as an available update rather than lexicographic hash order.
    let updateAvailable = cmp === -1;
    if (agentId === "cursor" && currentVersion !== latestVersion) {
      const pa = parseSemver(currentVersion);
      const pb = parseSemver(latestVersion);
      if (pa && pb && pa.major === pb.major && pa.minor === pb.minor && pa.patch === pb.patch) {
        updateAvailable = true;
      }
    }
    return {
      agent_id: agentId,
      supported: true,
      status: updateAvailable ? "update_available" : "up_to_date",
      current_version: currentVersion,
      latest_version: latestVersion,
      update_available: updateAvailable,
      can_update: Boolean(plan),
      update_method: plan?.method ?? null,
      update_command: plan?.command ?? null,
      checked_at: checkedAt,
      cached: false,
      error: null,
    };
  } catch (err) {
    return {
      agent_id: agentId,
      supported: true,
      status: "error",
      current_version: currentVersion,
      latest_version: null,
      update_available: false,
      can_update: Boolean(plan),
      update_method: plan?.method ?? null,
      update_command: plan?.command ?? null,
      checked_at: checkedAt,
      cached: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── Post-update outcome classification ─────────────────────────────────────────────────────────────────────────

export interface ClassifyPostUpdateOutcomeInput {
  agentId: string;
  agentName: string;
  commandSucceeded: boolean;
  commandError: string | null;
  installed: boolean;
  binaryCorrupted: boolean;
  corruptedError: string | null;
  previousVersion: string | null;
  postVersion: string | null;
  knownLatestVersion: string | null;
}

export interface ClassifiedPostUpdateOutcome {
  state: "succeeded" | "failed";
  outcome: AgentUpdateOutcome;
  error: string | null;
}

/**
 * Single source of truth for interpreting post-update verification results honestly:
 * - `failed`: updater exited non-zero, executable disappeared, binary failed health checks,
 *   or confirmed SemVer downgrade (`post < previous`)
 * - `unchanged`: updater exited 0, binary exists, but version stayed strictly below known latest
 * - `unverified`: updater exited 0 and binary exists, but post version could not be read OR
 *   version stayed unchanged while target latest version is unknown
 * - `updated`: version advanced (or became readable at/above latest)
 * - `up_to_date`: version is confirmed at or above a known latest version
 */
export function classifyPostUpdateOutcome(input: ClassifyPostUpdateOutcomeInput): ClassifiedPostUpdateOutcome {
  if (!input.commandSucceeded) {
    return { state: "failed", outcome: "failed", error: input.commandError };
  }
  if (input.binaryCorrupted) {
    return { state: "failed", outcome: "failed", error: input.corruptedError };
  }
  if (!input.installed) {
    return {
      state: "failed",
      outcome: "failed",
      error: `${input.agentName} executable was not found after the update completed.`,
    };
  }

  const prevVer = extractAgentSemver(input.previousVersion);
  const postVer = extractAgentSemver(input.postVersion);
  const latestVer = extractAgentSemver(input.knownLatestVersion);

  if (postVer === null) {
    return { state: "succeeded", outcome: "unverified", error: null };
  }

  const isCursorSameDateAdvance = (a: string, b: string): boolean => {
    if (input.agentId !== "cursor" || a === b) return false;
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    return Boolean(pa && pb && pa.major === pb.major && pa.minor === pb.minor && pa.patch === pb.patch);
  };

  if (prevVer !== null) {
    const prevToPost = compareAgentVersions(prevVer, postVer);
    if (prevToPost === -1 || (isCursorSameDateAdvance(prevVer, postVer) && (latestVer === null || postVer === latestVer))) {
      return { state: "succeeded", outcome: "updated", error: null };
    }
    // Confirmed SemVer downgrade (`post < prev`) is ALWAYS a failure, never "up_to_date".
    if (prevToPost === 1 && !isCursorSameDateAdvance(prevVer, postVer)) {
      return {
        state: "failed",
        outcome: "failed",
        error: `${input.agentName} downgraded from ${prevVer} to ${postVer} after the update command finished.`,
      };
    }
    if (latestVer !== null) {
      const postToLatest = compareAgentVersions(postVer, latestVer);
      const stillBehind =
        postToLatest === -1 || (isCursorSameDateAdvance(postVer, latestVer) && postVer !== latestVer);
      if (stillBehind) {
        return {
          state: "failed",
          outcome: "unchanged",
          error: `${input.agentName} remained at ${postVer} after the update command finished (latest known: ${latestVer}).`,
        };
      }
      return { state: "succeeded", outcome: "up_to_date", error: null };
    }
    // Version is unchanged and target latest is unknown: cannot honestly claim up_to_date.
    return { state: "succeeded", outcome: "unverified", error: null };
  }

  if (latestVer !== null) {
    const postToLatest = compareAgentVersions(postVer, latestVer);
    if (postToLatest === -1) {
      return { state: "succeeded", outcome: "unverified", error: null };
    }
  }
  return { state: "succeeded", outcome: "updated", error: null };
}

// ── Update execution ───────────────────────────────────────────────────────────────────────────────────────────

export async function runAgentUpdatePlan(
  plan: AgentUpdatePlan,
  options: {
    runner: AgentUpdateRunner;
    timeoutMs: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    platform: AgentPlatform;
    inspectBinaryFn?: (filePath: string, platform: AgentPlatform) => { ok: true } | { ok: false; reason: string };
    verifyStagedBinary?: (binaryPath: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
    renameFn?: typeof renameSync;
  },
): Promise<AgentUpdateRunnerResult> {
  const nodePlat: NodeJS.Platform =
    options.platform === "windows" ? "win32" : options.platform === "macos" ? "darwin" : "linux";
  const effectiveEnv = plan.managerBinDir
    ? prependPathDirsEnv(options.env ?? inheritedEnv(), [plan.managerBinDir], nodePlat)
    : options.env;
  if (!plan.stagedBinary) {
    return options.runner(plan.command, {
      timeoutMs: options.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(effectiveEnv ? { env: effectiveEnv } : {}),
    });
  }

  const { targetPath, binaryName, buildCommand } = plan.stagedBinary;
  const inspectFn = options.inspectBinaryFn ?? inspectNativeBinaryFile;
  const doRename = options.renameFn ?? renameSync;
  const verifyFn =
    options.verifyStagedBinary ??
    ((binPath: string) =>
      verifyInstalledAgentBinary(binPath, {
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
        platform: nodePlat,
      }));

  // Defense-in-depth: refuse to overwrite a custom wrapper script or non-binary target on disk.
  if (existsSync(targetPath)) {
    const existingCheck = inspectFn(targetPath, options.platform);
    if (!existingCheck.ok) {
      return {
        exitCode: 1,
        output: "",
        error: `Refusing to overwrite non-binary target at ${targetPath} (${existingCheck.reason})`,
      };
    }
  }

  const parentDir = path.dirname(targetPath);
  const stagingDir = path.join(parentDir, `.aa-update-${randomBytes(6).toString("hex")}`);
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

  const backupPath = `${targetPath}.bak-${randomBytes(4).toString("hex")}`;
  let hasBackup = false;

  const restoreBackup = () => {
    if (!hasBackup || !existsSync(backupPath)) return;
    try {
      if (options.platform === "windows" && existsSync(targetPath)) {
        rmSync(targetPath, { force: true });
      }
      doRename(backupPath, targetPath);
      hasBackup = false;
    } catch {
      // Best-effort atomic rollback; if custom renameFn failed, fall back to native renameSync.
      try {
        if (options.platform === "windows" && existsSync(targetPath)) {
          rmSync(targetPath, { force: true });
        }
        renameSync(backupPath, targetPath);
        hasBackup = false;
      } catch {
        // rollback failed
      }
    }
  };

  try {
    const cmd = buildCommand(stagingDir);
    const runRes = await options.runner(cmd, {
      timeoutMs: options.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(effectiveEnv ? { env: effectiveEnv } : {}),
    });
    if (runRes.exitCode !== 0 || runRes.error) {
      return runRes;
    }

    const stagedBinaryPath = path.join(stagingDir, binaryName);
    if (!existsSync(stagedBinaryPath) || statSync(stagedBinaryPath).size === 0) {
      return {
        exitCode: 1,
        output: runRes.output,
        error: `Staged binary ${binaryName} was not produced by installer`,
      };
    }

    const stagedHeader = inspectFn(stagedBinaryPath, options.platform);
    if (!stagedHeader.ok) {
      return {
        exitCode: 1,
        output: runRes.output,
        error: `Staged binary ${binaryName} failed validation (${stagedHeader.reason})`,
      };
    }

    if (options.platform !== "windows") {
      try {
        chmodSync(stagedBinaryPath, 0o755);
      } catch {
        // ignore chmod error if filesystem does not support POSIX modes
      }
    }

    const preSwapCheck = await verifyFn(stagedBinaryPath);
    if (!preSwapCheck.ok) {
      return {
        exitCode: 1,
        output: runRes.output,
        error: `Staged binary ${binaryName} failed smoke check (${preSwapCheck.reason})`,
      };
    }

    // Keep a backup of the old binary on BOTH POSIX and Windows until post-swap verification succeeds.
    try {
      if (existsSync(targetPath)) {
        if (options.platform !== "windows") {
          try {
            linkSync(targetPath, backupPath);
          } catch {
            copyFileSync(targetPath, backupPath);
          }
          hasBackup = true;
        } else {
          doRename(targetPath, backupPath);
          hasBackup = true;
        }
      }
      doRename(stagedBinaryPath, targetPath);

      if (!existsSync(targetPath) || statSync(targetPath).size === 0) {
        throw new Error(`Replaced binary ${binaryName} is missing or empty after swap`);
      }
      const postSwapHeader = inspectFn(targetPath, options.platform);
      if (!postSwapHeader.ok) {
        throw new Error(`Post-swap binary validation failed (${postSwapHeader.reason})`);
      }
      const postSwapCheck = await verifyFn(targetPath);
      if (!postSwapCheck.ok) {
        throw new Error(`Post-swap smoke check failed (${postSwapCheck.reason})`);
      }

      if (hasBackup) {
        try {
          rmSync(backupPath, { force: true });
        } catch {
          // best-effort backup cleanup
        }
        hasBackup = false;
      }
      return runRes;
    } catch (swapErr) {
      restoreBackup();
      return {
        exitCode: 1,
        output: runRes.output,
        error: swapErr instanceof Error ? swapErr.message : String(swapErr),
      };
    }
  } finally {
    if (hasBackup && existsSync(backupPath) && existsSync(targetPath)) {
      try {
        rmSync(backupPath, { force: true });
      } catch {
        // best-effort backup cleanup
      }
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // best-effort staging cleanup
    }
  }
}
