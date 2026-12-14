/**
 * The agents Agents Anywhere knows: their own program (whether it is there says whether the agent is installed), how
 * it is started (as an ACP agent, or a native AAP child) and how it is installed. The catalog itself is data only;
 * the functions below look programs up, scan the device (with a 30s cache in `cache.db`) and resolve the command an
 * agent is started with from catalog → `agent_configs` / `custom_agents` → CC Switch provider.
 *
 * Install commands are the ones in each agent's own documentation. Commands only ever come from this catalog, never
 * from a client.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { inspectWindowsPeExecutable, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";

import type { AgentConfigRecord, AgyAppDataDir, CustomAgentRecord } from "../../storage/state-db.js";
import type { CacheDb } from "../../storage/cache-db.js";
import { inheritedEnv } from "../../common/child-env.js";
import { findExecutable, findExecutableAsync, type AsyncDirEntriesCache } from "../../common/executable.js";
import { DEFAULT_PROXY_CONFIG, type ProxyConfig } from "../../common/network-proxy.js";
import { resolveScratchDir } from "../../common/paths.js";
import { probeDshBridgeInstallation } from "./dsh-bridge.js";
import { MANAGED_TOOLS_CATALOG_FOLDERS } from "./managed-npm.js";
import { probeWorkBuddyInstallation } from "./workbuddy/index.js";

export type AgentPlatform = "macos" | "linux" | "windows";
export type AgentProtocol = "acp" | "aap";
/** First-party native AAP adapters that can drive an agent instead of the generic ACP adapter. */
export type NativeAdapterId = "agy" | "claude" | "codex" | "dsh" | "workbuddy";

export interface AgentInstallMethod {
  id: "script" | "npm" | "brew" | "winget" | "uv";
  platforms: readonly AgentPlatform[];
  command: string;
  /** The program the command needs. */
  needs?: string;
}

export interface CatalogAgent {
  id: string;
  name: string;
  website: string;
  protocol: AgentProtocol;
  /** Its own program, by the names it may have. */
  programs: readonly string[];
  /**
   * Optional companion ACP server binaries shipped alongside `programs` (e.g. `codebuddy-acp-server`).
   * `programs` stays the primary CLI for `--version`, updates, and terminal sign-in, while ACP sessions
   * spawn the companion server binary (resolved first from the same directory as `programs`).
   */
  serverPrograms?: readonly string[];
  /** Optional ACP protocol version pin when a server closes on v2 probe (defaults to `"auto"`). */
  acpPreferredVersion?: 1 | 2;
  /** Folders its installers use that are none of the usual ones (`~`: home). */
  folders?: readonly string[];
  /**
   * How it speaks ACP: its own program with `args`, or an adapter from npm (`npx -y <adapter> …args`), which runs the
   * program it brings along unless `programEnv` names another.
   */
  args?: readonly string[];
  adapter?: string;
  /** Driven by a first-party native AAP adapter in this process instead of the generic ACP adapter. */
  native?: NativeAdapterId;
  programEnv?: string;
  env?: Readonly<Record<string, string>>;
  /** What its own program is given to sign in, in a terminal. */
  login?: readonly string[];
  /** Non-interactive CLI arguments to sign out of the agent on this device. */
  logout?: readonly string[];
  /** Whether extra CLI arguments can be appended when launching this agent (defaults to true; false for Claude SDK). */
  supportsArgs?: boolean;
  /**
   * Subdirectories under the user's home folder where this agent stores temporary / no-project conversations
   * (`~` expands to `os.homedir()`). Sessions whose `cwd` falls inside these directories are shown under Recent
   * rather than Projects unless explicitly added as a project.
   */
  scratchDirs?: readonly string[];
  install: readonly AgentInstallMethod[];
}

const UNIX: readonly AgentPlatform[] = ["macos", "linux"];
const WINDOWS: readonly AgentPlatform[] = ["windows"];
const ALL: readonly AgentPlatform[] = ["macos", "linux", "windows"];

const script = (command: string): AgentInstallMethod => ({ id: "script", platforms: UNIX, command, needs: "curl" });
const powershell = (command: string): AgentInstallMethod => ({ id: "script", platforms: WINDOWS, command });
const npm = (name: string, flags = "", platforms = ALL): AgentInstallMethod => ({
  id: "npm",
  platforms,
  command: `npm install -g ${flags ? `${flags} ` : ""}${name}`,
  needs: "npm",
});
const brew = (name: string, platforms: readonly AgentPlatform[] = ["macos"]): AgentInstallMethod => ({
  id: "brew",
  platforms,
  command: `brew install ${name}`,
  needs: "brew",
});
const winget = (name: string): AgentInstallMethod => ({
  id: "winget",
  platforms: WINDOWS,
  command: `winget install ${name}`,
  needs: "winget",
});

/** In the order agents are offered for a new conversation. */
export const AGENT_CATALOG: readonly CatalogAgent[] = [
  {
    id: "claude",
    name: "Claude Code",
    website: "https://code.claude.com/docs/en/setup",
    protocol: "aap",
    programs: ["claude"],
    folders: ["~/.local/bin"],
    programEnv: "CLAUDE_CODE_EXECUTABLE",
    native: "claude",
    supportsArgs: false,
    login: ["auth", "login"],
    logout: ["auth", "logout"],
    scratchDirs: ["~/Documents/Claude", "~/.claude"],
    install: [
      script("curl -fsSL https://claude.ai/install.sh | bash"),
      powershell("irm https://claude.ai/install.ps1 | iex"),
      brew("--cask claude-code"),
      winget("Anthropic.ClaudeCode"),
      npm("@anthropic-ai/claude-code@latest"),
    ],
  },
  {
    id: "codex",
    name: "Codex",
    website: "https://learn.chatgpt.com/docs/codex/cli",
    protocol: "aap",
    programs: ["codex"],
    args: ["app-server"],
    programEnv: "CODEX_PATH",
    native: "codex",
    login: ["login"],
    logout: ["logout"],
    scratchDirs: ["~/Documents/Codex", "~/.codex"],
    install: [script("curl -fsSL https://chatgpt.com/codex/install.sh | sh"), npm("@openai/codex"), brew("--cask codex")],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    website: "https://antigravity.google/docs/getting-started?tab=cli",
    protocol: "acp",
    programs: ["agy"],
    folders: ["%LOCALAPPDATA%/agy/bin"],
    args: ["acp"],
    native: "agy",
    login: ["login"],
    scratchDirs: ["~/Documents/antigravity", "~/.gemini/antigravity"],
    install: [
      script("curl -fsSL https://antigravity.google/cli/install.sh | bash"),
      powershell("irm https://antigravity.google/cli/install.ps1 | iex"),
    ],
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    website: "https://github.com/anywhere-labs/dsh-agent-bridge",
    protocol: "aap",
    programs: ["dsh-agent-bridge"],
    folders: ["~/.agents-anywhere/dsh-agent-bridge/bin"],
    native: "dsh",
    scratchDirs: ["~/.dsh"],
    install: [],
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    website: "https://www.workbuddy.cn",
    protocol: "aap",
    programs: ["workbuddy"],
    native: "workbuddy",
    supportsArgs: false,
    scratchDirs: ["~/WorkBuddy", "~/.workbuddy", "~/.agents-anywhere/workbuddy-placeholder"],
    install: [],
  },
  {
    id: "pi",
    name: "Pi",
    website: "https://pi.dev",
    protocol: "acp",
    programs: ["pi"],
    folders: ["%PI_CODING_AGENT_DIR%/bin", "~/.pi/agent/bin"],
    adapter: "@openma/pi-acp",
    // Pi prints a banner as plain agent text right after session/new; it would land in the conversation as a reply.
    args: ["--quiet-startup"],
    login: [],
    scratchDirs: ["~/.pi"],
    install: [
      script("curl -fsSL https://pi.dev/install.sh | sh"),
      powershell("irm https://pi.dev/install.ps1 | iex"),
      npm("@earendil-works/pi-coding-agent", "--ignore-scripts"),
    ],
  },
  {
    id: "amp",
    name: "Amp",
    website: "https://ampcode.com/manual",
    protocol: "acp",
    programs: ["amp"],
    adapter: "amp-acp",
    login: ["login"],
    logout: ["logout"],
    scratchDirs: ["~/.amp"],
    install: [script("curl -fsSL https://ampcode.com/install.sh | bash")],
  },
  {
    id: "auggie",
    name: "Auggie",
    website: "https://docs.augmentcode.com/cli/overview",
    protocol: "acp",
    programs: ["auggie"],
    args: ["--acp"],
    env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" },
    login: ["auth", "login"],
    scratchDirs: ["~/.augment"],
    install: [npm("@augmentcode/auggie")],
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    website: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli",
    protocol: "acp",
    programs: ["copilot"],
    args: ["--acp"],
    login: ["login"],
    scratchDirs: ["~/.copilot"],
    install: [
      script("curl -fsSL https://gh.io/copilot-install | bash"),
      winget("GitHub.Copilot"),
      npm("@github/copilot"),
      brew("--cask copilot-cli", UNIX),
    ],
  },
  {
    id: "cursor",
    name: "Cursor",
    website: "https://cursor.com/docs/cli/installation",
    protocol: "acp",
    // It is also installed as `agent`, which other programs are called as well.
    programs: ["cursor-agent"],
    folders: ["%LOCALAPPDATA%/cursor-agent"],
    args: ["acp"],
    login: ["login"],
    logout: ["logout"],
    scratchDirs: ["~/.cursor"],
    install: [script("curl -fsSL https://cursor.com/install | bash"), powershell("irm 'https://cursor.com/install?win32=true' | iex")],
  },
  {
    id: "opencode",
    name: "OpenCode",
    website: "https://opencode.ai/docs",
    protocol: "acp",
    programs: ["opencode"],
    folders: ["~/.opencode/bin"],
    args: ["acp"],
    login: ["auth", "login"],
    scratchDirs: ["~/.opencode"],
    install: [
      script("curl -fsSL https://opencode.ai/v2/install | bash"),
      npm("@opencode/cli"),
      brew("anomalyco/tap/opencode-v2", UNIX),
    ],
  },
  {
    id: "qwen",
    name: "Qwen Code",
    website: "https://qwenlm.github.io/qwen-code-docs/en/users/quickstart/",
    protocol: "acp",
    programs: ["qwen"],
    args: ["--acp"],
    login: [],
    scratchDirs: ["~/.qwen"],
    install: [
      script("curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash"),
      powershell("irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex"),
      npm("@qwen-code/qwen-code@latest"),
      brew("qwen-code", UNIX),
    ],
  },
  {
    id: "kimi",
    name: "Kimi Code",
    website: "https://moonshotai.github.io/kimi-code/en/guides/getting-started.html",
    protocol: "acp",
    programs: ["kimi"],
    folders: ["~/.kimi-code/bin"],
    args: ["acp"],
    login: ["login"],
    scratchDirs: ["~/.kimi-code"],
    install: [
      script("curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash"),
      powershell("irm https://code.kimi.com/kimi-code/install.ps1 | iex"),
      npm("@moonshot-ai/kimi-code"),
    ],
  },
  {
    id: "minimax",
    name: "MiniMax Code",
    website: "https://github.com/MiniMax-AI/minimax-code",
    protocol: "acp",
    programs: ["mcode"],
    folders: ["%MCODE_INSTALL_DIR%/bin", "~/.minimax-code/bin", "~/.local/bin"],
    args: ["acp"],
    login: ["login"],
    logout: ["logout"],
    scratchDirs: ["~/.minimax"],
    install: [
      script("curl -fsSL https://filecdn.minimax.chat/public/install.sh | bash"),
      powershell("irm https://filecdn.minimax.chat/public/install.ps1 | iex"),
      npm("@minimax-ai/code", "--allow-scripts=@minimax-ai/code,better-sqlite3"),
    ],
  },
  {
    id: "goose",
    name: "goose",
    website: "https://goose-docs.ai/docs/getting-started/installation",
    protocol: "acp",
    programs: ["goose"],
    args: ["acp"],
    login: ["configure"],
    scratchDirs: ["~/.config/goose"],
    install: [
      script("curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash"),
      brew("block-goose-cli"),
    ],
  },
  {
    id: "kilo",
    name: "Kilo Code",
    website: "https://kilo.ai/docs/cli",
    protocol: "acp",
    programs: ["kilo"],
    args: ["acp"],
    login: ["auth", "login"],
    scratchDirs: ["~/.kilocode"],
    install: [npm("@kilocode/cli")],
  },
  {
    id: "qoder",
    name: "Qoder",
    website: "https://qoder.com/cli",
    protocol: "acp",
    programs: ["qodercli", "qoder"],
    folders: ["~/.local/bin", "~/.qoder/entry"],
    args: ["--acp"],
    login: ["login"],
    scratchDirs: ["~/.qoder"],
    install: [
      script("curl -fsSL https://qoder.com/install | bash"),
      powershell("irm https://qoder.com/install.ps1 | iex"),
      npm("@qoder-ai/qodercli"),
    ],
  },
  {
    id: "codebuddy",
    name: "CodeBuddy",
    website: "https://www.codebuddy.ai/cli",
    protocol: "acp",
    programs: ["codebuddy", "codebuddy-code", "cbc"],
    serverPrograms: ["codebuddy-acp-server"],
    acpPreferredVersion: 1,
    folders: ["~/.local/bin"],
    login: [],
    scratchDirs: ["~/.codebuddy"],
    install: [npm("@tencent-ai/codebuddy-code")],
  },
];

export function findCatalogAgent(catalog: readonly CatalogAgent[], agentId: string): CatalogAgent | undefined {
  return catalog.find((agent) => agent.id === agentId);
}

/** Absent for agents that manage their own titles. */
export function agentAutoTitle(agent: CatalogAgent | undefined, config: AgentConfigRecord | null): boolean | undefined {
  return agent?.native === "codex" ? (config?.autoTitle ?? true) : undefined;
}

/** Resolved built-in temporary conversation subdirectories for a catalog agent (`[]` for unknown/custom). */
export function defaultScratchDirsForAgent(
  catalog: readonly CatalogAgent[],
  agentId: string,
  homeDir: string = os.homedir(),
): string[] {
  const dirs = findCatalogAgent(catalog, agentId)?.scratchDirs ?? [];
  const out: string[] = [];
  for (const raw of dirs) {
    try {
      const resolved = resolveScratchDir(raw, homeDir);
      if (!out.includes(resolved)) out.push(resolved);
    } catch {
      // ignore invalid catalog entries
    }
  }
  return out;
}

/** The ways to install it on a platform, the preferred one first. */
export function installMethods(agent: CatalogAgent, platform: AgentPlatform): AgentInstallMethod[] {
  return agent.install.filter((method) => method.platforms.includes(platform));
}

/** Whether an agent accepts extra CLI launch arguments (false for Claude Code SDK). */
export function agentSupportsArgs(
  catalog: readonly CatalogAgent[],
  agentId: string,
  custom: CustomAgentRecord | null = null,
): boolean {
  if (custom) return true;
  return findCatalogAgent(catalog, agentId)?.supportsArgs ?? true;
}

/** Built-in base arguments automatically passed before any user extra args (`[]` for custom agents and Claude). */
export function baseArgsForAgent(
  catalog: readonly CatalogAgent[],
  agentId: string,
  custom: CustomAgentRecord | null = null,
): string[] {
  if (custom) return [];
  const agent = findCatalogAgent(catalog, agentId);
  if (!agent) return [];
  const base = [...(agent.args ?? [])];
  if (agent.adapter !== undefined) return ["-y", agent.adapter, ...base];
  return base;
}

/** Appends user extra args after built-in base args without duplicating a legacy leading base-args prefix. */
export function mergeBuiltInArgs(baseArgs: readonly string[], extraArgs: readonly string[] | null | undefined): string[] {
  if (!extraArgs || extraArgs.length === 0) return [...baseArgs];
  if (baseArgs.length > 0 && extraArgs.length >= baseArgs.length && baseArgs.every((arg, i) => extraArgs[i] === arg)) {
    return [...extraArgs];
  }
  return [...baseArgs, ...extraArgs];
}

/** Whether a built-in agent can sign out non-interactively via CLI logout or ACP logout. */
export function agentCanSignOut(catalog: readonly CatalogAgent[], agentId: string): boolean {
  if (agentId === "antigravity") return true;
  const agent = findCatalogAgent(catalog, agentId);
  return Boolean(agent?.logout && agent.logout.length > 0);
}

/** Agent ids go into composite session ids (`<agent_id>:<native_session_id>`): no `:` and nothing exotic. */
export const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;

// ── Scan ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AgentScanEntry {
  agent_id: string;
  name: string;
  kind: "builtin" | "custom";
  protocol: AgentProtocol;
  installed: boolean;
  /** Where its own program was found. */
  program: string | null;
  /** Required launcher missing on PATH even though the agent binary itself is installed (e.g. `npx`). */
  missing: string | null;
  version: string | null;
  website: string | null;
  login: string[] | null;
  install_methods: Array<{ id: AgentInstallMethod["id"]; command: string; needs: string | null; available: boolean }>;
}

export interface ProbeResult {
  path: string | undefined;
  version?: string | null;
}

export type ProbeBinary = (
  programs: readonly string[],
  options: { folders: readonly string[]; env: NodeJS.ProcessEnv },
) => Promise<ProbeResult>;

export type ProbeTool = (tool: string, options: { env: NodeJS.ProcessEnv }) => Promise<boolean>;

/** How long a scan is served from `cache.db` before it is made again. */
export const AGENTS_SCAN_TTL_MS = 30_000;

export interface ScanAgentsOptions {
  catalog: readonly CatalogAgent[];
  customAgents: readonly CustomAgentRecord[];
  cacheDb: CacheDb;
  forceRefresh?: boolean;
  env?: NodeJS.ProcessEnv;
  probeBinary?: ProbeBinary;
  probeTool?: ProbeTool;
  platform?: AgentPlatform;
  now?: () => number;
}

function platformOf(): AgentPlatform {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

function nodePlatformOf(platform: AgentPlatform): NodeJS.Platform {
  if (platform === "macos") return "darwin";
  if (platform === "windows") return "win32";
  return "linux";
}

/** Finds a program by name on `PATH` and in the agents' own installer folders. */
export function findProgram(
  names: readonly string[],
  options: { folders?: readonly string[]; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): string | undefined {
  return findExecutable(names, options);
}

interface BadExecutableRecord {
  mtimeMs: number;
  size: number;
  reason: string;
}

const badExecutableCache = new Map<string, BadExecutableRecord>();

/** Clears the stat-keyed cache of known-corrupted agent binaries (called before post-install/update rescans). */
export function clearBadExecutableCache(): void {
  badExecutableCache.clear();
}

export function isCorruptedExecutableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as NodeJS.ErrnoException;
  if (err.code === "ENOEXEC" || err.errno === 193 || err.errno === -4042) return true;
  const msg = typeof err.message === "string" ? err.message : "";
  return /not a valid Win32 application|ENOEXEC|Exec format error|ERROR_BAD_EXE_FORMAT/iu.test(msg);
}

function safeFileStamp(filePath: string): { mtimeMs: number; size: number } | null {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/**
 * Checks whether a resolved executable on Windows has a corrupted or truncated PE image before
 * spawning it. Returns `{ ok: true }` on non-Windows platforms, non-`.exe` targets, or missing files.
 */
export function verifyExecutableHealth(
  program: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): { ok: true; resolvedCommand: string } | { ok: false; resolvedCommand: string; reason: string } {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const resolved = resolveWindowsSpawnCommand(program, ["--version"], { env, platform });
  if (platform === "win32" && /\.exe$/iu.test(resolved.command) && existsSync(resolved.command)) {
    const pe = inspectWindowsPeExecutable(resolved.command);
    if (!pe.valid) {
      return { ok: false, resolvedCommand: resolved.command, reason: pe.reason };
    }
  }
  return { ok: true, resolvedCommand: resolved.command };
}

function recordBadExecutable(targetPath: string, reason: string): void {
  const stamp = safeFileStamp(targetPath);
  if (!stamp) return;
  badExecutableCache.set(targetPath, { ...stamp, reason });
}

function getCachedBadExecutable(targetPath: string): string | null {
  const cached = badExecutableCache.get(targetPath);
  if (!cached) return null;
  const current = safeFileStamp(targetPath);
  if (!current || current.mtimeMs !== cached.mtimeMs || current.size !== cached.size) {
    badExecutableCache.delete(targetPath);
    return null;
  }
  return cached.reason;
}

/**
 * Verifies that an installed/updated agent executable is not corrupted (e.g. truncated Windows PE
 * download or `ENOEXEC` / Win32 Error 193). Healthy binaries that simply exit non-zero on `--version`
 * still pass.
 */
export async function verifyInstalledAgentBinary(
  program: string,
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const platform = options.platform ?? process.platform;
  const childEnv = inheritedEnv(options.env ?? process.env);
  const health = verifyExecutableHealth(program, { env: childEnv, platform });
  if (!health.ok) {
    recordBadExecutable(health.resolvedCommand, health.reason);
    return { ok: false, reason: health.reason };
  }
  if (platform !== process.platform || !existsSync(health.resolvedCommand)) {
    return { ok: true };
  }
  const resolved = resolveWindowsSpawnCommand(program, ["--version"], { env: childEnv, platform });
  return new Promise((resolve) => {
    try {
      execFile(
        resolved.command,
        resolved.args,
        {
          timeout: 3000,
          env: childEnv,
          windowsHide: true,
          ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
        (error) => {
          if (error && isCorruptedExecutableError(error)) {
            const reason = error.message || "invalid executable format";
            recordBadExecutable(resolved.command, reason);
            resolve({ ok: false, reason });
            return;
          }
          resolve({ ok: true });
        },
      );
    } catch (err) {
      if (isCorruptedExecutableError(err)) {
        const reason = err instanceof Error ? err.message : String(err);
        recordBadExecutable(resolved.command, reason);
        resolve({ ok: false, reason });
        return;
      }
      resolve({ ok: true });
    }
  });
}

function probeVersion(program: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    const childEnv = inheritedEnv(env);
    const resolved = resolveWindowsSpawnCommand(program, ["--version"], { env: childEnv });
    if (getCachedBadExecutable(resolved.command) !== null) {
      resolve(null);
      return;
    }
    const health = verifyExecutableHealth(program, { env: childEnv });
    if (!health.ok) {
      recordBadExecutable(health.resolvedCommand, health.reason);
      resolve(null);
      return;
    }
    try {
      execFile(
        resolved.command,
        resolved.args,
        {
          timeout: 3000,
          env: childEnv,
          windowsHide: true,
          ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
        (error, stdout) => {
          if (error) {
            if (isCorruptedExecutableError(error)) {
              recordBadExecutable(resolved.command, error.message || "invalid executable format");
            }
            resolve(null);
            return;
          }
          const line = stdout.split(/\r?\n/u).find((l) => l.trim() !== "");
          resolve(line ? line.trim().slice(0, 120) : null);
        },
      );
    } catch (err) {
      if (isCorruptedExecutableError(err)) {
        recordBadExecutable(resolved.command, err instanceof Error ? err.message : String(err));
      }
      resolve(null);
    }
  });
}

/** Default probe: the program on PATH / installer folders, and what it says for `--version`. */
export const defaultProbeBinary: ProbeBinary = async (programs, { folders, env }) => {
  const found = await findExecutableAsync(programs, { folders, env });
  if (found === undefined) return { path: undefined, version: null };
  return { path: found, version: await probeVersion(found, env).catch(() => null) };
};

function createCachedDefaultProbe(dirCache: AsyncDirEntriesCache): ProbeBinary {
  return async (programs, { folders, env }) => {
    const found = await findExecutableAsync(programs, { folders, env, dirCache });
    if (found === undefined) return { path: undefined, version: null };
    return { path: found, version: await probeVersion(found, env).catch(() => null) };
  };
}

function siblingDirsOfProgram(program: string | null | undefined): string[] {
  if (!program || !path.isAbsolute(program)) return [];
  const dirs = new Set<string>([path.dirname(program)]);
  try {
    const resolved = realpathSync(program);
    if (resolved !== program) dirs.add(path.dirname(resolved));
  } catch {
    // keep original path when the launcher is synthetic or unreadable
  }
  return [...dirs];
}

/**
 * Resolves a companion executable (such as `codebuddy-acp-server`) preferring the same bin directory as the
 * detected main CLI `program`, then `folders` and `PATH`.
 */
export function resolveCompanionExecutable(
  names: readonly string[],
  options: {
    program?: string | null;
    folders?: readonly string[];
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): string | undefined {
  const siblingDirs = siblingDirsOfProgram(options.program);
  if (siblingDirs.length > 0) {
    const sibling = findExecutable(names, {
      folders: siblingDirs,
      env: { ...options.env, PATH: "", Path: "" },
      ...(options.platform ? { platform: options.platform } : {}),
    });
    if (sibling) return sibling;
  }
  return findExecutable(names, {
    ...(options.folders ? { folders: options.folders } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  });
}

async function resolveCompanionExecutableAsync(
  names: readonly string[],
  options: {
    program?: string | null;
    folders?: readonly string[];
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    dirCache?: AsyncDirEntriesCache;
  } = {},
): Promise<string | undefined> {
  const siblingDirs = siblingDirsOfProgram(options.program);
  if (siblingDirs.length > 0) {
    const sibling = await findExecutableAsync(names, {
      folders: siblingDirs,
      env: { ...options.env, PATH: "", Path: "" },
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.dirCache ? { dirCache: options.dirCache } : {}),
    });
    if (sibling) return sibling;
  }
  return findExecutableAsync(names, {
    ...(options.folders ? { folders: options.folders } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.dirCache ? { dirCache: options.dirCache } : {}),
  });
}

function scanEntryOfCatalog(
  agent: CatalogAgent,
  probe: ProbeResult,
  platform: AgentPlatform,
  toolAvail: ReadonlyMap<string, boolean>,
  missingServerProgram?: string | null,
): AgentScanEntry {
  const installed = probe.path !== undefined;
  const missing =
    installed && agent.adapter !== undefined && toolAvail.get("npx") === false
      ? "npx"
      : installed && missingServerProgram
        ? missingServerProgram
        : null;
  return {
    agent_id: agent.id,
    name: agent.name,
    kind: "builtin",
    protocol: agent.protocol,
    installed,
    program: probe.path ?? null,
    missing,
    version: probe.version ?? null,
    website: agent.website,
    login: agent.login ? [...agent.login] : null,
    install_methods: installMethods(agent, platform).map((m) => ({
      id: m.id,
      command: m.command,
      needs: m.needs ?? null,
      available: m.needs ? (toolAvail.get(m.needs) ?? false) : true,
    })),
  };
}

function scanEntryOfCustom(agent: CustomAgentRecord, probe: ProbeResult): AgentScanEntry {
  return {
    agent_id: agent.agentId,
    name: agent.name,
    kind: "custom",
    protocol: agent.protocol,
    installed: probe.path !== undefined,
    program: probe.path ?? null,
    missing: null,
    version: probe.version ?? null,
    website: null,
    login: null,
    install_methods: [],
  };
}

function isFreshScanSchema(entry: AgentScanEntry): boolean {
  if (!("missing" in entry)) return false;
  return entry.install_methods.every((m) => typeof m.available === "boolean");
}

/**
 * Scans the device for the catalog's agents and the user's custom agents. Served from `cache.db` for 30s; a stale
 * cache (or `forceRefresh`) scans again. Never launches an agent, only looks for (and asks `--version` of) programs.
 */
export async function scanAgents(options: ScanAgentsOptions): Promise<AgentScanEntry[]> {
  const now = options.now ?? Date.now;
  const env = inheritedEnv(options.env ?? process.env);
  const dirCache: AsyncDirEntriesCache = new Map();
  const probe = options.probeBinary ?? createCachedDefaultProbe(dirCache);
  const probeTool: ProbeTool =
    options.probeTool ??
    (async (tool, { env: e }) => {
      // Built-in managed npm runtime handles `npm` installs into `~/.agents-anywhere/tools/` even without system Node/npm.
      if (tool === "npm") return true;
      return (await findExecutableAsync([tool], { env: e, dirCache })) !== undefined;
    });
  const platform = options.platform ?? platformOf();
  // Built-in catalog entries take precedence if a legacy `custom_agents` row shares an ID that was later promoted to built-in.
  const catalogIds = new Set(options.catalog.map((a) => a.id));
  const customAgents = options.customAgents.filter((a) => !catalogIds.has(a.agentId));
  const expectedIds = [...options.catalog.map((a) => a.id), ...customAgents.map((a) => a.agentId)];

  if (!options.forceRefresh) {
    const cached = options.cacheDb.getAgentsScan<AgentScanEntry>();
    if (
      cached.size > 0 &&
      expectedIds.every((id) => {
        const row = cached.get(id);
        return row !== undefined && isFreshScanSchema(row.data);
      })
    ) {
      const oldest = Math.min(...[...cached.values()].map((e) => Date.parse(e.updatedAt)));
      if (Number.isFinite(oldest) && now() - oldest < AGENTS_SCAN_TTL_MS) {
        return expectedIds.map((id) => cached.get(id)!.data);
      }
    }
  }

  const toolsToProbe = new Set<string>();
  for (const agent of options.catalog) {
    if (agent.adapter !== undefined) toolsToProbe.add("npx");
    for (const m of installMethods(agent, platform)) {
      if (m.needs) toolsToProbe.add(m.needs);
    }
  }
  const toolEntries = await Promise.all(
    [...toolsToProbe].map(async (tool) => [tool, await probeTool(tool, { env }).catch(() => false)] as const),
  );
  const toolAvail = new Map<string, boolean>(toolEntries);

  const entries = await Promise.all([
    ...options.catalog.map(async (agent) => {
      const agentFolders = [...(agent.folders ?? []), ...MANAGED_TOOLS_CATALOG_FOLDERS];
      const probed =
        !options.probeBinary && agent.native === "dsh"
          ? await probeDshBridgeInstallation({
              env,
              platform: nodePlatformOf(platform),
              dirCache,
            }).catch(() => ({ path: undefined, version: null }))
          : !options.probeBinary && agent.native === "workbuddy"
            ? await probeWorkBuddyInstallation({
                env,
                platform: nodePlatformOf(platform),
              }).catch(() => ({ path: undefined, version: null }))
            : await probe(agent.programs, { folders: agentFolders, env }).catch(() => ({ path: undefined }));
      let missingServerProgram: string | null = null;
      if (!options.probeBinary && probed.path !== undefined && agent.serverPrograms && agent.serverPrograms.length > 0) {
        const companion = await resolveCompanionExecutableAsync(agent.serverPrograms, {
          program: probed.path,
          folders: agentFolders,
          env,
          platform: nodePlatformOf(platform),
          dirCache,
        }).catch(() => undefined);
        if (companion === undefined) {
          missingServerProgram = agent.serverPrograms[0] ?? null;
        }
      }
      return scanEntryOfCatalog(agent, probed, platform, toolAvail, missingServerProgram);
    }),
    ...customAgents.map(async (agent) =>
      scanEntryOfCustom(agent, await probe([agent.command], { folders: [], env }).catch(() => ({ path: undefined }))),
    ),
  ]);
  options.cacheDb.setAgentsScan(entries.map((data) => ({ agentId: data.agent_id, data })));
  return entries;
}

// ── Launch spec ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface AgentLaunchSpec {
  agentId: string;
  name: string;
  protocol: AgentProtocol;
  /** Set when a first-party native AAP adapter drives the agent instead of the generic ACP/stdio path. */
  native: NativeAdapterId | null;
  /** Optional ACP protocol version pin when an agent only speaks v1 or v2 on stdio. */
  acpPreferredVersion?: 1 | 2;
  command: string;
  args: string[];
  /** Overlay on the connector's own environment. Contains secrets: never log the values. */
  env: Record<string, string>;
  /** Per-agent outbound proxy configuration (isolated from Connector's service proxy). */
  proxy?: ProxyConfig;
  /** Antigravity only: directory for newly created sessions (live-updatable, excluded from restart fingerprint). */
  agyAppDataDir?: AgyAppDataDir | null;
  /** Fingerprint of everything that, when changed, requires a restart (no secrets). */
  fingerprint: string;
}

export type AgentLaunchResolution = { ok: true; spec: AgentLaunchSpec } | { ok: false; error: string };

export interface ResolveAgentLaunchOptions {
  agentId: string;
  catalog: readonly CatalogAgent[];
  config: AgentConfigRecord | null;
  custom: CustomAgentRecord | null;
  /** Where the agent's own program was found (from the scan). */
  program?: string | null;
  /** Whether the scan found the agent's own program on this device. */
  installed?: boolean;
  platform?: AgentPlatform;
  env?: NodeJS.ProcessEnv;
  /** Optional launch env injected by an env-backed active model provider (e.g. Copilot / Qwen / Goose). */
  providerEnv?: Record<string, string>;
}

const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

function envValue(env: Record<string, string>, key: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

function isPiPackageDir(packageDir: string): boolean {
  try {
    const raw = readFileSync(path.join(packageDir, "package.json"), "utf8").replace(/^\uFEFF/u, "");
    const manifest = JSON.parse(raw) as { name?: string } | null;
    return manifest?.name === PI_PACKAGE_NAME;
  } catch {
    return false;
  }
}

function compareReleaseNamesDesc(a: string, b: string): number {
  const semverRe = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/u;
  const ma = semverRe.exec(a);
  const mb = semverRe.exec(b);
  if (ma && mb) {
    for (let i = 1; i <= 3; i += 1) {
      const diff = Number(mb[i]) - Number(ma[i]);
      if (diff !== 0) return diff;
    }
    const preA = ma[4];
    const preB = mb[4];
    if (preA === undefined && preB !== undefined) return -1;
    if (preA !== undefined && preB === undefined) return 1;
    if (preA !== undefined && preB !== undefined) return preB.localeCompare(preA);
  } else if (ma) {
    return -1;
  } else if (mb) {
    return 1;
  }
  return b.localeCompare(a);
}

/**
 * Resolves `@earendil-works/pi-coding-agent` inside Pi's official managed installer root (`<agentDir>/install`):
 * - Preferred: `<installRoot>/current-version` → `<installRoot>/releases/<version>/node_modules/@earendil-works/pi-coding-agent`
 * - Fallbacks: `<installRoot>/current/node_modules/...`, then the newest valid release under `<installRoot>/releases/*`.
 */
function managedPiPackageDirFromInstallRoot(installRoot: string): string | undefined {
  const pkgPathOf = (releaseDir: string) => path.join(releaseDir, "node_modules", ...PI_PACKAGE_NAME.split("/"));

  try {
    const version = readFileSync(path.join(installRoot, "current-version"), "utf8").replace(/^\uFEFF/u, "").trim();
    if (version && !/[/\\]/u.test(version) && version !== "." && version !== "..") {
      const currentReleasePkg = pkgPathOf(path.join(installRoot, "releases", version));
      if (isPiPackageDir(currentReleasePkg)) return currentReleasePkg;
    }
  } catch {
    // fall through to symlink / releases scan
  }

  const currentSymlinkPkg = pkgPathOf(path.join(installRoot, "current"));
  if (isPiPackageDir(currentSymlinkPkg)) return currentSymlinkPkg;

  try {
    const releasesDir = path.join(installRoot, "releases");
    const entries = readdirSync(releasesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort(compareReleaseNamesDesc);
    for (const entry of entries) {
      const candidate = pkgPathOf(path.join(releasesDir, entry));
      if (isPiPackageDir(candidate)) return candidate;
    }
  } catch {
    // no managed releases directory
  }
  return undefined;
}

function windowsNpmPiPackageDir(program: string): string | undefined {
  if (!path.isAbsolute(program) || !/^pi(?:\.(?:cmd|bat|ps1))?$/iu.test(path.basename(program))) return undefined;

  const shimDir = path.dirname(program);
  const nodeModules = path.basename(shimDir).toLowerCase() === ".bin" ? path.dirname(shimDir) : path.join(shimDir, "node_modules");
  const packageDir = path.join(nodeModules, ...PI_PACKAGE_NAME.split("/"));
  return isPiPackageDir(packageDir) ? packageDir : undefined;
}

function managedPiPackageDirFromProgram(program: string): string | undefined {
  if (!path.isAbsolute(program)) return undefined;
  const candidates = [program];
  try {
    const resolved = realpathSync(program);
    if (resolved !== program) candidates.push(resolved);
  } catch {
    // keep original path when the launcher is synthetic or unreadable
  }
  for (const candidate of candidates) {
    if (!/^pi(?:\.(?:cmd|bat|ps1|exe))?$/iu.test(path.basename(candidate))) continue;
    // Managed installs place launchers in `<agentDir>/bin/pi[.cmd]` beside `<agentDir>/install/`.
    const agentDir = path.dirname(path.dirname(candidate));
    const found = managedPiPackageDirFromInstallRoot(path.join(agentDir, "install"));
    if (found) return found;
  }
  return undefined;
}

function resolvePiPackageDir(options: {
  program: string | null;
  platform: AgentPlatform;
  env: Record<string, string>;
  allowDefaultHome: boolean;
}): string | undefined {
  const { program, platform, env, allowDefaultHome } = options;
  const isWindows = platform === "windows";

  if (program) {
    if (isWindows) {
      const npmPkg = windowsNpmPiPackageDir(program);
      if (npmPkg) return npmPkg;
    }
    const managedFromProgram = managedPiPackageDirFromProgram(program);
    if (managedFromProgram) return managedFromProgram;
  }

  // Fallback to Pi's managed installer roots (handles launchers moved onto PATH or missing `program`).
  const roots: string[] = [];
  const explicitRoot = envValue(env, "PI_MANAGED_INSTALL_ROOT", isWindows);
  if (explicitRoot) roots.push(explicitRoot);
  const agentDir = envValue(env, "PI_CODING_AGENT_DIR", isWindows);
  if (agentDir) roots.push(path.join(agentDir, "install"));
  const home =
    (isWindows ? envValue(env, "USERPROFILE", true) : undefined) ??
    envValue(env, "HOME", isWindows) ??
    (allowDefaultHome ? os.homedir() : undefined);
  if (home) roots.push(path.join(home, ".pi", "agent", "install"));

  for (const root of roots) {
    const found = managedPiPackageDirFromInstallRoot(root);
    if (found) return found;
  }
  return undefined;
}

function windowsNpxLaunch(env: NodeJS.ProcessEnv): { command: string; entry: string } | undefined {
  const shim = findExecutable(["npx.cmd"], { env, platform: "win32" });
  if (!shim) return undefined;

  // npm's Windows wrapper references npm-prefix.js before npx-cli.js. Use the actual CLI entry.
  const shimDir = path.dirname(shim);
  const entry = path.join(shimDir, "node_modules", "npm", "bin", "npx-cli.js");
  if (!existsSync(entry)) return undefined;
  const command = findExecutable([path.join(shimDir, "node.exe"), "node.exe"], { env, platform: "win32" });
  return command ? { command, entry } : undefined;
}

/** catalog → `agent_configs` / `custom_agents`. Global providers live in native config via CC Switch. */
export function resolveAgentLaunchSpec(options: ResolveAgentLaunchOptions): AgentLaunchResolution {
  const { agentId, config } = options;
  const catalogAgent = findCatalogAgent(options.catalog, agentId);
  const custom = catalogAgent ? null : options.custom;

  let name: string;
  let protocol: AgentProtocol;
  let native: NativeAdapterId | null = null;
  let acpPreferredVersion: 1 | 2 | undefined;
  let command: string;
  let args: string[];
  let env: Record<string, string> = {};

  if (custom) {
    name = custom.name;
    protocol = custom.protocol;
    command = custom.command;
    args = [...custom.args];
    env = { ...custom.env };
  } else if (catalogAgent) {
    name = catalogAgent.name;
    protocol = catalogAgent.protocol;
    native = catalogAgent.native ?? null;
    acpPreferredVersion = catalogAgent.acpPreferredVersion;
    if (options.installed === false && !config?.command) {
      return { ok: false, error: `${name} is not installed on this device` };
    }
    const own = options.program ?? catalogAgent.programs[0]!;
    const baseArgs = [...(catalogAgent.args ?? [])];
    const supportsArgs = catalogAgent.supportsArgs ?? true;
    if (catalogAgent.adapter !== undefined) {
      if (config?.command) {
        // Explicit command override on an npm-adapter agent replaces the adapter launcher directly.
        command = config.command;
        args = config.args ? [...config.args] : [];
      } else {
        command = "npx";
        args = mergeBuiltInArgs(["-y", catalogAgent.adapter, ...baseArgs], config?.args);
        if (catalogAgent.programEnv !== undefined && options.program) env[catalogAgent.programEnv] = options.program;
      }
    } else if (catalogAgent.serverPrograms && catalogAgent.serverPrograms.length > 0 && !config?.command) {
      const platform = options.platform ?? platformOf();
      const searchEnv = options.env ?? process.env;
      const companion = resolveCompanionExecutable(catalogAgent.serverPrograms, {
        program: options.program ?? null,
        folders: catalogAgent.folders ?? [],
        env: searchEnv,
        platform: nodePlatformOf(platform),
      });
      command = companion ?? catalogAgent.serverPrograms[0]!;
      args = supportsArgs ? mergeBuiltInArgs(baseArgs, config?.args) : [];
      if (catalogAgent.programEnv !== undefined && options.program) {
        env[catalogAgent.programEnv] = options.program;
      }
    } else {
      command = config?.command ?? own;
      args = supportsArgs ? mergeBuiltInArgs(baseArgs, config?.args) : [];
      const effectiveProgram = config?.command ?? options.program ?? undefined;
      if (catalogAgent.programEnv !== undefined && effectiveProgram) {
        env[catalogAgent.programEnv] = effectiveProgram;
      }
    }
    env = { ...(catalogAgent.env ?? {}), ...(options.providerEnv ?? {}), ...env };
    if (config?.env) env = { ...env, ...config.env };
    if (catalogAgent.adapter === "@openma/pi-acp" && !config?.command) {
      const platform = options.platform ?? platformOf();
      const childEnv = { ...inheritedEnv(options.env), ...env };
      if (platform === "windows") {
        const npx = windowsNpxLaunch(childEnv);
        if (npx) {
          command = npx.command;
          args = [npx.entry, ...args];
        }
      }
      // npx prepends its own .bin to PATH, and Pi's managed launcher scripts (`~/.pi/agent/bin/pi[.cmd]`) do not
      // contain the package name, so `@openma/pi-acp` cannot reliably resolve Pi from PATH alone.
      const envKey = "PI_ACP_PI_PACKAGE_DIR";
      if (envValue(childEnv, envKey, platform === "windows") === undefined) {
        const packageDir = resolvePiPackageDir({
          program: options.program ?? null,
          platform,
          env: childEnv,
          allowDefaultHome: options.env === undefined,
        });
        if (packageDir) env[envKey] = packageDir;
      }
    }
  } else {
    return { ok: false, error: `unknown agent: ${agentId}` };
  }

  if (custom) {
    // custom agents carry everything themselves; `agent_configs` may still override (never required)
    if (config?.command) command = config.command;
    if (config?.args) args = [...config.args];
    if (config?.env) env = { ...env, ...config.env };
  }

  if (!command || command.trim() === "") return { ok: false, error: `${name} has no command to start` };

  const agyAppDataDir = native === "agy" ? (config?.agyAppDataDir ?? null) : null;
  const proxy: ProxyConfig = custom
    ? (config?.proxy ?? custom.proxy ?? { ...DEFAULT_PROXY_CONFIG })
    : (config?.proxy ?? { ...DEFAULT_PROXY_CONFIG });
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        command,
        args,
        env: Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
        proxy,
        protocol,
        ...(acpPreferredVersion ? { acpPreferredVersion } : {}),
      }),
    )
    .digest("hex");
  return {
    ok: true,
    spec: {
      agentId,
      name,
      protocol,
      native,
      ...(acpPreferredVersion ? { acpPreferredVersion } : {}),
      command,
      args,
      env,
      proxy,
      ...(agyAppDataDir ? { agyAppDataDir } : {}),
      fingerprint,
    },
  };
}
