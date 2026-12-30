/**
 * On-demand agent authentication status inspection and sign-out execution.
 *
 * Strictly read-only for status checks (never exposes tokens or secrets); only called on demand when opening an
 * agent's settings so `aa.v3.Agents/list` never spawns extra CLI processes.
 */

import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AgentDescriptor } from "@anywhere-labs/aap";
import { PI_ALL_PROVIDER_ENV_VARS } from "@anywhere-labs/aap-adapter-pi";
import { killChildProcessTree, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";

import { inheritedEnv } from "../../common/child-env.js";
import {
  parseOmpModelsYaml,
  readOmpSqliteAuthProviders,
  resolveOmpAgentDir,
} from "../agent-config/fs-utils.js";
import { agentCanSignOut, resolveCompanionExecutable, type CatalogAgent } from "./agent-catalog.js";
import { readSubscriptionUsage, type SubscriptionUsage } from "./subscription-usage.js";
import { readWorkBuddyAccountViaWbipc } from "./workbuddy/index.js";

const CODEBUDDY_AUTH_PROBE_PROGRAMS = ["codebuddy-acp-server"] as const;

export type AgentAuthState = "authenticated" | "unauthenticated" | "unknown";

export interface AgentAuthStatus {
  agent_id: string;
  status: AgentAuthState;
  account_label: string | null;
  auth_method: string | null;
  can_sign_in: boolean;
  can_sign_out: boolean;
  error: string | null;
}

export interface ExecCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export type AuthExecCommand = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
) => Promise<ExecCommandResult>;

export interface ActiveAgentProviderHint {
  name: string;
  hasKey: boolean;
  official: boolean;
}

export interface ReadAgentAuthStatusOptions {
  agentId: string;
  catalogAgent?: CatalogAgent | undefined;
  installed: boolean;
  program?: string | null | undefined;
  env?: Record<string, string> | undefined;
  /** Lightweight summary of the currently selected Model Credential profile (decoupled from store internals). */
  activeProvider?: ActiveAgentProviderHint | null | undefined;
  runtimeDescriptor?: AgentDescriptor | undefined;
  cachedUsage?: SubscriptionUsage | undefined;
  homeDir?: string | undefined;
  execCommand?: AuthExecCommand | undefined;
  readTextFile?: ((filePath: string) => Promise<string | undefined>) | undefined;
  readOmpDbProviders?: ((dbPath: string) => Array<{ provider: string; credentialType: string }>) | undefined;
  readUsage?: ((command?: string) => Promise<SubscriptionUsage>) | undefined;
  probeCodeBuddyAuthStatus?:
    | ((options: {
        command: string;
        env: NodeJS.ProcessEnv;
        timeoutMs: number;
        signal?: AbortSignal;
      }) => Promise<CodeBuddyAcpAuthStatus | null>)
    | undefined;
  signal?: AbortSignal | undefined;
}

export interface CodeBuddyAcpAuthStatus {
  state?: string;
  accounts?: Array<{
    name?: string | null;
    email?: string | null;
    organization?: string | null;
    type?: string | null;
    active?: boolean | null;
  }>;
  error?: string | null;
}

export interface RunAgentSignOutOptions {
  agentId: string;
  catalogAgent?: CatalogAgent | undefined;
  program?: string | null | undefined;
  env?: Record<string, string> | undefined;
  execCommand?: AuthExecCommand | undefined;
  acpLogout?: ((signal?: AbortSignal) => Promise<void>) | undefined;
  signal?: AbortSignal | undefined;
}

const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/gu;
const STATUS_TIMEOUT_MS = 6_000;
const LOGOUT_TIMEOUT_MS = 15_000;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

function defaultExecCommand(
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<ExecCommandResult> {
  return new Promise((resolve) => {
    const resolved = resolveWindowsSpawnCommand(command, [...args], { env: options.env });
    try {
      execFile(
        resolved.command,
        resolved.args,
        {
          timeout: options.timeoutMs,
          maxBuffer: 512 * 1024,
          env: options.env,
          windowsHide: true,
          ...(options.signal ? { signal: options.signal } : {}),
          ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        },
        (error, stdout, stderr) => {
          const exitCode =
            error === null
              ? 0
              : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
                ? Number((error as { code?: number }).code)
                : null;
          resolve({
            exitCode,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            ...(error ? { error: error.message } : {}),
          });
        },
      );
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: "",
        stderr: "",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

async function defaultReadTextFile(filePath: string): Promise<string | undefined> {
  return readFile(filePath, "utf8").catch(() => undefined);
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const cleaned = stripAnsi(raw).trim();
  const start = cleaned.indexOf("{");
  if (start === -1) return undefined;
  try {
    const parsed: unknown = JSON.parse(cleaned.slice(start));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function mergedProcessEnv(overlay?: Record<string, string>): NodeJS.ProcessEnv {
  return { ...inheritedEnv(), ...(overlay ?? {}) };
}

function effectiveProgram(catalogAgent: CatalogAgent | undefined, program?: string | null): string | null {
  if (program && program.trim()) return program.trim();
  return catalogAgent?.programs[0] ?? null;
}

function parseClaudeStatus(res: ExecCommandResult): Pick<AgentAuthStatus, "status" | "account_label" | "auth_method" | "error"> {
  const json = parseJsonObject(res.stdout) ?? parseJsonObject(res.stderr);
  if (json && typeof json.loggedIn === "boolean") {
    if (!json.loggedIn) {
      return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
    }
    const authMethod = nonEmptyString(json.authMethod);
    // Reject expired OAuth sessions when `loginExpiresAt` is explicitly in the past and auth is not an API key.
    if (authMethod !== "api_key" && typeof json.loginExpiresAt === "string" && json.loginExpiresAt.trim() !== "") {
      const expiresMs = Date.parse(json.loginExpiresAt);
      if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
        return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
      }
    }
    const label =
      nonEmptyString(json.email) ??
      nonEmptyString(json.accountEmail) ??
      nonEmptyString(json.orgName) ??
      nonEmptyString(json.organization) ??
      (authMethod === "oauth_token" || authMethod === "claude.ai"
        ? "Claude"
        : authMethod === "api_key"
          ? "API Key"
          : authMethod);
    return { status: "authenticated", account_label: label, auth_method: authMethod, error: null };
  }
  const combined = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  if (/not logged in|logged out|unauthenticated/iu.test(combined)) {
    return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
  }
  return { status: "unknown", account_label: null, auth_method: null, error: res.error ?? (combined || null) };
}

function parseCodexStatus(res: ExecCommandResult): Pick<AgentAuthStatus, "status" | "account_label" | "auth_method" | "error"> {
  const text = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  if (/not logged in|logged out/iu.test(text)) {
    return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
  }
  const usingMatch = /logged in(?:\s+using|\s+with|\s+as)?\s+(.+)/iu.exec(text);
  if (usingMatch) {
    const rawDetail = usingMatch[1]!.split(/\r?\n/u)[0]!.trim();
    const lower = rawDetail.toLowerCase();
    const authMethod = lower.includes("chatgpt")
      ? "chatgpt"
      : lower.includes("api key")
        ? "api_key"
        : rawDetail || null;
    return {
      status: "authenticated",
      account_label: rawDetail || "Codex",
      auth_method: authMethod,
      error: null,
    };
  }
  if (res.exitCode === 0 && text) {
    return { status: "authenticated", account_label: text.split(/\r?\n/u)[0]!.trim().slice(0, 80), auth_method: null, error: null };
  }
  return { status: "unknown", account_label: null, auth_method: null, error: res.error ?? (text || null) };
}

function parseCursorStatus(res: ExecCommandResult): Pick<AgentAuthStatus, "status" | "account_label" | "auth_method" | "error"> {
  const text = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  if (/not logged in|logged out|unauthenticated/iu.test(text)) {
    return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
  }
  const asMatch = /logged in as\s+([^\r\n]+)/iu.exec(text);
  if (asMatch) {
    return { status: "authenticated", account_label: asMatch[1]!.trim(), auth_method: "cursor", error: null };
  }
  if (/logged in|authenticated/iu.test(text) && res.exitCode === 0) {
    return { status: "authenticated", account_label: "Cursor", auth_method: "cursor", error: null };
  }
  return { status: "unknown", account_label: null, auth_method: null, error: res.error ?? (text || null) };
}

function parseMinimaxStatus(res: ExecCommandResult): Pick<AgentAuthStatus, "status" | "account_label" | "auth_method" | "error"> {
  const text = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  const lines = text.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  const footerNotLoggedIn = lines.some((l) =>
    /^(?:status\s*:\s*)?(?:not logged in|logged out|unauthenticated)\b/iu.test(l) ||
    /\b(?:not logged in|logged out|unauthenticated)\b/iu.test(l) && !l.startsWith("*"),
  );
  const active = lines.find((l) => l.startsWith("*"));
  if (active) {
    const clean = active.replace(/^\*\s*/u, "");
    const parts = clean.split(/\t+|\s{2,}/u).map((p) => p.trim()).filter(Boolean);
    const source = parts[0] ?? "minimax";
    const statusText = parts.slice(1).join(" ").toLowerCase();
    if (
      statusText.includes("no key") ||
      statusText.includes("not logged") ||
      statusText.includes("unauthenticated") ||
      statusText.includes("inactive") ||
      (footerNotLoggedIn && !statusText.includes("logged in") && !statusText.includes("active") && !statusText.includes("configured"))
    ) {
      return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
    }
    const label = source === "minimax_oauth" ? "MiniMax OAuth" : source === "minimax_api" ? "MiniMax API Key" : source;
    return { status: "authenticated", account_label: label, auth_method: source, error: null };
  }
  if (footerNotLoggedIn) {
    return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
  }
  if (res.exitCode === 0 && lines.length > 0) {
    return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
  }
  return { status: "unknown", account_label: null, auth_method: null, error: res.error ?? (text || null) };
}

function parseQoderStatus(
  res: ExecCommandResult,
  env: NodeJS.ProcessEnv,
): Pick<AgentAuthStatus, "status" | "account_label" | "auth_method" | "error"> {
  const hasPat = Boolean(nonEmptyString(env.QODER_PERSONAL_ACCESS_TOKEN));
  const rawStdout = stripAnsi(res.stdout).trim();
  const rawAll = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  const parsed =
    parseJsonObject(rawStdout) ??
    (() => {
      const start = rawStdout.indexOf("{");
      const end = rawStdout.lastIndexOf("}");
      return start >= 0 && end > start ? parseJsonObject(rawStdout.slice(start, end + 1)) : undefined;
    })();
  if (parsed) {
    const loggedIn = parsed.logged_in === true || parsed.loggedIn === true;
    const explicitlyLoggedOut = parsed.logged_in === false || parsed.loggedIn === false;
    if (loggedIn) {
      const userObj =
        typeof parsed.user === "object" && parsed.user !== null && !Array.isArray(parsed.user)
          ? (parsed.user as Record<string, unknown>)
          : undefined;
      const accountObj =
        typeof parsed.account === "object" && parsed.account !== null && !Array.isArray(parsed.account)
          ? (parsed.account as Record<string, unknown>)
          : undefined;
      const label =
        nonEmptyString(parsed.email) ??
        nonEmptyString(userObj?.email) ??
        nonEmptyString(accountObj?.email) ??
        nonEmptyString(parsed.name) ??
        nonEmptyString(userObj?.name) ??
        nonEmptyString(parsed.username) ??
        nonEmptyString(userObj?.username) ??
        nonEmptyString(parsed.organizationName) ??
        nonEmptyString(parsed.organization) ??
        nonEmptyString(parsed.subscriptionType) ??
        nonEmptyString(parsed.subscription_type) ??
        "Qoder";
      const authMethod =
        nonEmptyString(parsed.auth_method) ??
        nonEmptyString(parsed.authMethod) ??
        (hasPat ? "pat" : "qoder");
      return { status: "authenticated", account_label: label, auth_method: authMethod, error: null };
    }
    if (explicitlyLoggedOut) {
      if (hasPat) {
        return { status: "authenticated", account_label: "Personal Access Token", auth_method: "pat", error: null };
      }
      return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
    }
  }
  if (/not logged in|logged out|unauthenticated/iu.test(rawAll)) {
    if (hasPat) {
      return { status: "authenticated", account_label: "Personal Access Token", auth_method: "pat", error: null };
    }
    return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
  }
  if (hasPat) {
    return { status: "authenticated", account_label: "Personal Access Token", auth_method: "pat", error: null };
  }
  return { status: "unknown", account_label: null, auth_method: null, error: res.error ?? (rawAll || null) };
}

function parseCodeBuddyAcpAuthStatus(
  res: CodeBuddyAcpAuthStatus | null,
): Pick<AgentAuthStatus, "status" | "account_label" | "auth_method" | "error"> {
  if (!res) {
    return { status: "unknown", account_label: null, auth_method: null, error: null };
  }
  if (res.state === "authenticated") {
    const accounts = Array.isArray(res.accounts) ? res.accounts : [];
    const active = accounts.find((a) => a?.active) ?? accounts[0];
    const label =
      nonEmptyString(active?.email) ??
      nonEmptyString(active?.name) ??
      nonEmptyString(active?.organization) ??
      "CodeBuddy";
    const method = nonEmptyString(active?.type) ?? "codebuddy";
    return { status: "authenticated", account_label: label, auth_method: method, error: null };
  }
  if (res.state === "unauthenticated") {
    return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
  }
  return { status: "unknown", account_label: null, auth_method: null, error: nonEmptyString(res.error) };
}

function defaultProbeCodeBuddyAuthStatus(options: {
  command: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<CodeBuddyAcpAuthStatus | null> {
  return new Promise((resolve) => {
    const resolved = resolveWindowsSpawnCommand(options.command, [], { env: options.env });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolved.command, resolved.args, {
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      resolve({ error: err instanceof Error ? err.message : String(err) });
      return;
    }

    let settled = false;
    let buf = "";
    let stderr = "";
    const finish = (value: CodeBuddyAcpAuthStatus | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      try {
        killChildProcessTree(child, { signal: "SIGTERM" });
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      resolve(value);
    };

    const onAbort = () => finish(null);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish({ error: "Timed out querying CodeBuddy auth/status" }), options.timeoutMs);
    timer.unref?.();

    const send = (payload: Record<string, unknown>) => {
      try {
        child.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish(null);
      }
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });

    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/u);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let msg: { id?: unknown; result?: unknown; error?: { message?: unknown } };
        try {
          msg = JSON.parse(trimmed) as { id?: unknown; result?: unknown; error?: { message?: unknown } };
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            finish({ error: nonEmptyString(msg.error.message) ?? "CodeBuddy initialize failed" });
            return;
          }
          send({ jsonrpc: "2.0", id: 2, method: "auth/status", params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            finish({ error: nonEmptyString(msg.error.message) ?? "CodeBuddy auth/status failed" });
            return;
          }
          const result =
            msg.result && typeof msg.result === "object" && !Array.isArray(msg.result)
              ? (msg.result as CodeBuddyAcpAuthStatus)
              : null;
          finish(result);
          return;
        }
      }
    });

    child.on("error", (err) => finish({ error: err.message }));
    child.on("exit", () => finish(stderr.trim() ? { error: stderr.trim().slice(0, 200) } : null));

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: { name: "agents-anywhere", version: "3.0" },
        clientCapabilities: {
          auth: { terminal: true },
          elicitation: { form: {}, url: {} },
        },
      },
    });
  });
}

function formatProviderNames(keys: string[]): string {
  if (keys.length <= 3) return keys.join(", ");
  return `${keys.slice(0, 3).join(", ")} +${keys.length - 3}`;
}

function firstNonEmptyEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = nonEmptyString(env[key]);
    if (val) return key;
  }
  return null;
}

const AGENT_API_KEY_ENV_NAMES: Readonly<Record<string, readonly string[]>> = {
  claude: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  opencode: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY"],
  pi: PI_ALL_PROVIDER_ENV_VARS,
  omp: PI_ALL_PROVIDER_ENV_VARS,
  qwen: ["DASHSCOPE_API_KEY", "OPENAI_API_KEY", "QWEN_API_KEY"],
  kimi: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
  copilot: ["GITHUB_TOKEN", "GH_TOKEN", "COPILOT_GITHUB_TOKEN"],
  goose: ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY"],
  kilo: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "KILOCODE_API_KEY"],
  amp: ["AMP_API_KEY"],
  auggie: ["AUGMENT_API_TOKEN", "AUGMENT_SESSION_AUTH"],
};

async function detectNativeClaudeCredential(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  readTextFile: (filePath: string) => Promise<string | undefined>,
): Promise<boolean> {
  if (firstNonEmptyEnv(env, AGENT_API_KEY_ENV_NAMES.claude!)) return true;
  const claudeDir = nonEmptyString(env.CLAUDE_CONFIG_DIR) ?? path.join(homeDir, ".claude");
  const raw = await readTextFile(path.join(claudeDir, "settings.json"));
  const json = raw ? parseJsonObject(raw) : undefined;
  const settingsEnv =
    json && typeof json.env === "object" && json.env !== null && !Array.isArray(json.env)
      ? (json.env as Record<string, unknown>)
      : undefined;
  if (!settingsEnv) return false;
  return Boolean(
    nonEmptyString(settingsEnv.ANTHROPIC_AUTH_TOKEN) ||
      nonEmptyString(settingsEnv.ANTHROPIC_API_KEY) ||
      nonEmptyString(settingsEnv.CLAUDE_CODE_OAUTH_TOKEN),
  );
}

async function detectNativeCodexCredential(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  readTextFile: (filePath: string) => Promise<string | undefined>,
): Promise<boolean> {
  if (firstNonEmptyEnv(env, AGENT_API_KEY_ENV_NAMES.codex!)) return true;
  const codexHome = nonEmptyString(env.CODEX_HOME) ?? path.join(homeDir, ".codex");
  const raw = await readTextFile(path.join(codexHome, "auth.json"));
  const json = raw ? parseJsonObject(raw) : undefined;
  if (json) {
    if (nonEmptyString(json.OPENAI_API_KEY)) return true;
    const tokens =
      typeof json.tokens === "object" && json.tokens !== null && !Array.isArray(json.tokens)
        ? (json.tokens as Record<string, unknown>)
        : undefined;
    if (Boolean(nonEmptyString(tokens?.access_token) || nonEmptyString(tokens?.refresh_token))) {
      return true;
    }
  }
  // Also recognize BYOK credentials configured in `~/.codex/config.toml` (e.g. `experimental_bearer_token`
  // or `env_key` under the active `[model_providers.<provider>]` section).
  const rawToml = await readTextFile(path.join(codexHome, "config.toml"));
  if (rawToml) {
    const providerMatch = /^\s*model_provider\s*=\s*["']([^"']+)["']/mu.exec(rawToml);
    const activeProviderKey = providerMatch?.[1]?.trim();
    if (activeProviderKey) {
      const targetHeader = `[model_providers.${activeProviderKey}]`;
      let inSection = false;
      for (const rawLine of rawToml.split(/\r?\n/u)) {
        const line = rawLine.trim();
        if (line.startsWith("[")) {
          inSection = line === targetHeader;
          continue;
        }
        if (!inSection) continue;
        if (/^experimental_bearer_token\s*=\s*["'][^"']+["']/u.test(line)) {
          return true;
        }
        const envKeyMatch = /^env_key\s*=\s*["']([^"']+)["']/u.exec(line);
        if (envKeyMatch?.[1] && nonEmptyString(env[envKeyMatch[1].trim()])) {
          return true;
        }
      }
    }
  }
  return false;
}

export async function readAgentAuthStatus(options: ReadAgentAuthStatusOptions): Promise<AgentAuthStatus> {
  const { agentId, catalogAgent, installed, runtimeDescriptor, activeProvider } = options;
  const execCommand = options.execCommand ?? defaultExecCommand;
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const homeDir = options.homeDir ?? os.homedir();
  const env = mergedProcessEnv(options.env);
  const prog = effectiveProgram(catalogAgent, options.program);
  const runtimeAuth = runtimeDescriptor?.auth;
  const canSignIn = Boolean(catalogAgent?.login !== undefined || (runtimeAuth?.methods && runtimeAuth.methods.length > 0));
  const canSignOut = installed && agentCanSignOut(catalogAgent ? [catalogAgent] : [], agentId);

  const finish = (partial: Pick<AgentAuthStatus, "status" | "account_label" | "auth_method" | "error">): AgentAuthStatus => ({
    agent_id: agentId,
    ...partial,
    can_sign_in: canSignIn,
    can_sign_out: canSignOut,
  });

  if (!installed) {
    return finish({ status: "unknown", account_label: null, auth_method: null, error: null });
  }

  // Dual Path A (configured Model Credential profile): active non-official provider with a key is ready to run.
  if (activeProvider && activeProvider.hasKey && !activeProvider.official) {
    return finish({
      status: "authenticated",
      account_label: nonEmptyString(activeProvider.name) ?? "API Key",
      auth_method: "provider",
      error: null,
    });
  }

  if (agentId === "claude" && prog) {
    const res = await execCommand(prog, ["auth", "status"], { env, timeoutMs: STATUS_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
    const parsed = parseClaudeStatus(res);
    // If runtime descriptor has a richer email/org account_label, prefer it when authenticated.
    if (parsed.status === "authenticated") {
      if (runtimeAuth?.account_label && (!parsed.account_label || parsed.account_label === "Claude")) {
        return finish({ ...parsed, account_label: runtimeAuth.account_label });
      }
      return finish(parsed);
    }
    if (await detectNativeClaudeCredential(env, homeDir, readTextFile)) {
      return finish({ status: "authenticated", account_label: "API Key", auth_method: "api_key", error: null });
    }
    return finish(parsed.status === "unknown" ? { ...parsed, status: "unauthenticated" } : parsed);
  }

  if (agentId === "codex" && prog) {
    const res = await execCommand(prog, ["login", "status"], { env, timeoutMs: STATUS_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
    const parsed = parseCodexStatus(res);
    if (parsed.status === "authenticated") {
      return finish(parsed);
    }
    if (await detectNativeCodexCredential(env, homeDir, readTextFile)) {
      return finish({ status: "authenticated", account_label: "API Key", auth_method: "api_key", error: null });
    }
    return finish(parsed.status === "unknown" ? { ...parsed, status: "unauthenticated" } : parsed);
  }

  if (agentId === "antigravity") {
    if (runtimeAuth?.status === "unauthenticated") {
      return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
    }
    if (runtimeAuth?.status === "authenticated" && runtimeAuth.account_label) {
      return finish({ status: "authenticated", account_label: runtimeAuth.account_label, auth_method: "google", error: null });
    }
    const usage =
      options.cachedUsage ??
      (await (options.readUsage
        ? options.readUsage(prog ?? undefined)
        : readSubscriptionUsage("antigravity", prog ? { agyCommand: prog, timeoutMs: STATUS_TIMEOUT_MS } : { timeoutMs: STATUS_TIMEOUT_MS })));
    if (usage.status === "ok") {
      return finish({
        status: "authenticated",
        account_label: usage.plan ?? runtimeAuth?.account_label ?? "Antigravity",
        auth_method: "google",
        error: null,
      });
    }
    if (usage.status === "signed_out" || usage.status === "expired") {
      return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
    }
    return finish({ status: "unknown", account_label: runtimeAuth?.account_label ?? null, auth_method: null, error: usage.error ?? null });
  }

  if (agentId === "cursor" && prog) {
    const res = await execCommand(prog, ["status"], { env, timeoutMs: STATUS_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
    return finish(parseCursorStatus(res));
  }

  if (agentId === "minimax" && prog) {
    const res = await execCommand(prog, ["provider", "list"], { env, timeoutMs: STATUS_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
    return finish(parseMinimaxStatus(res));
  }

  if (agentId === "qoder" && prog) {
    const res = await execCommand(prog, ["status", "-o", "json"], { env, timeoutMs: STATUS_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
    return finish(parseQoderStatus(res, env));
  }

  if (agentId === "codebuddy") {
    if (nonEmptyString(env.CODEBUDDY_AUTH_TOKEN)) {
      return finish({ status: "authenticated", account_label: "OAuth Token", auth_method: "auth_token", error: null });
    }
    if (nonEmptyString(env.CODEBUDDY_API_KEY)) {
      return finish({ status: "authenticated", account_label: "API Key", auth_method: "api_key", error: null });
    }
    // Optional companion ACP server used only for the live `auth/status` probe: the official
    // `codebuddy --acp` entry does not implement `auth/status`, while `codebuddy-acp-server` does.
    const serverCmd = resolveCompanionExecutable(CODEBUDDY_AUTH_PROBE_PROGRAMS, {
      program: prog,
      folders: catalogAgent?.folders ?? [],
      env,
    });
    const probeTarget =
      serverCmd ?? (options.probeCodeBuddyAuthStatus ? CODEBUDDY_AUTH_PROBE_PROGRAMS[0] : undefined);
    // Prefer authoritative live ACP `auth/status` probe (or running runtimeAuth) so all CodeBuddy status
    // surfaces stay consistent instead of disagreeing between runtime descriptor and cold probe.
    if (probeTarget) {
      const probeFn = options.probeCodeBuddyAuthStatus ?? defaultProbeCodeBuddyAuthStatus;
      const result = await probeFn({
        command: probeTarget,
        env,
        timeoutMs: STATUS_TIMEOUT_MS,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const parsed = parseCodeBuddyAcpAuthStatus(result);
      if (parsed.status !== "unknown") {
        return finish(parsed);
      }
    }
    if (runtimeAuth?.status === "authenticated" && runtimeAuth.account_label) {
      return finish({ status: "authenticated", account_label: runtimeAuth.account_label, auth_method: "codebuddy", error: null });
    }
    if (runtimeAuth?.status === "unauthenticated") {
      return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
    }
    return finish({ status: "unknown", account_label: null, auth_method: null, error: null });
  }

  if (agentId === "opencode") {
    const xdgData = nonEmptyString(env.XDG_DATA_HOME) ?? path.join(homeDir, ".local", "share");
    const raw = await readTextFile(path.join(xdgData, "opencode", "auth.json"));
    const json = raw ? parseJsonObject(raw) : undefined;
    const keys = json ? Object.keys(json).filter((k) => k.trim() !== "") : [];
    if (keys.length > 0) {
      return finish({ status: "authenticated", account_label: formatProviderNames(keys), auth_method: "auth.json", error: null });
    }
    // Also recognize API-key providers configured directly in `opencode.json` (e.g. BYOK / native model config).
    const xdgConfig = nonEmptyString(env.XDG_CONFIG_HOME) ?? path.join(homeDir, ".config");
    const rawCfg = await readTextFile(path.join(xdgConfig, "opencode", "opencode.json"));
    const cfgJson = rawCfg ? parseJsonObject(rawCfg) : undefined;
    const cfgProviders =
      cfgJson && typeof cfgJson.provider === "object" && cfgJson.provider !== null && !Array.isArray(cfgJson.provider)
        ? (cfgJson.provider as Record<string, unknown>)
        : undefined;
    if (cfgProviders) {
      const configuredKeys: string[] = [];
      for (const [provKey, rawProv] of Object.entries(cfgProviders)) {
        if (!provKey.trim() || typeof rawProv !== "object" || rawProv === null || Array.isArray(rawProv)) continue;
        const prov = rawProv as Record<string, unknown>;
        const opts =
          typeof prov.options === "object" && prov.options !== null && !Array.isArray(prov.options)
            ? (prov.options as Record<string, unknown>)
            : undefined;
        if (nonEmptyString(opts?.apiKey)) {
          configuredKeys.push(provKey.trim());
        }
      }
      if (configuredKeys.length > 0) {
        return finish({
          status: "authenticated",
          account_label: formatProviderNames(configuredKeys),
          auth_method: "opencode.json",
          error: null,
        });
      }
    }
    if (firstNonEmptyEnv(env, AGENT_API_KEY_ENV_NAMES.opencode!)) {
      return finish({ status: "authenticated", account_label: "API Key", auth_method: "api_key", error: null });
    }
    return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
  }

  if (agentId === "pi") {
    const piDir = nonEmptyString(env.PI_CODING_AGENT_DIR) ?? path.join(homeDir, ".pi", "agent");
    const activeProviders: string[] = [];
    let hasAuthJsonProvider = false;
    let sawExpiredOAuth = false;

    const rawAuth = await readTextFile(path.join(piDir, "auth.json"));
    const authJson = rawAuth ? parseJsonObject(rawAuth) : undefined;
    if (authJson) {
      const now = Date.now();
      for (const [provider, rawCred] of Object.entries(authJson)) {
        if (!provider.trim()) continue;
        if (typeof rawCred === "object" && rawCred !== null && !Array.isArray(rawCred)) {
          const cred = rawCred as Record<string, unknown>;
          if (cred.type === "oauth") {
            const access = nonEmptyString(cred.access);
            const refresh = nonEmptyString(cred.refresh);
            const expires = typeof cred.expires === "number" ? cred.expires : undefined;
            if (expires !== undefined && expires < now && !refresh) {
              sawExpiredOAuth = true;
              continue;
            }
            if (access || refresh) {
              activeProviders.push(provider);
              hasAuthJsonProvider = true;
            }
            continue;
          }
          if (nonEmptyString(cred.key) || Object.keys(cred).length > 0) {
            activeProviders.push(provider);
            hasAuthJsonProvider = true;
          }
        } else if (rawCred) {
          activeProviders.push(provider);
          hasAuthJsonProvider = true;
        }
      }
    }

    const rawModels = await readTextFile(path.join(piDir, "models.json"));
    const modelsJson = rawModels ? parseJsonObject(rawModels) : undefined;
    const providersMap =
      modelsJson && typeof modelsJson.providers === "object" && modelsJson.providers !== null && !Array.isArray(modelsJson.providers)
        ? (modelsJson.providers as Record<string, unknown>)
        : undefined;
    if (providersMap) {
      for (const [providerId, rawProv] of Object.entries(providersMap)) {
        if (typeof rawProv !== "object" || rawProv === null || Array.isArray(rawProv)) continue;
        const prov = rawProv as Record<string, unknown>;
        const hasKey = Boolean(nonEmptyString(prov.apiKey));
        const headers =
          typeof prov.headers === "object" && prov.headers !== null && !Array.isArray(prov.headers)
            ? (prov.headers as Record<string, unknown>)
            : undefined;
        const hasAuthHeader =
          headers !== undefined &&
          Object.keys(headers).some((k) => {
            const lower = k.toLowerCase();
            return (lower === "authorization" || lower === "x-api-key") && Boolean(nonEmptyString(headers[k]));
          });
        if ((hasKey || hasAuthHeader) && !activeProviders.includes(providerId)) {
          activeProviders.push(providerId);
        }
      }
    }

    if (activeProviders.length > 0) {
      return finish({
        status: "authenticated",
        account_label: formatProviderNames(activeProviders),
        auth_method: hasAuthJsonProvider ? "auth.json" : "models.json",
        error: null,
      });
    }
    if (firstNonEmptyEnv(env, AGENT_API_KEY_ENV_NAMES.pi!)) {
      return finish({ status: "authenticated", account_label: "API Key", auth_method: "api_key", error: null });
    }
    if (sawExpiredOAuth) {
      return finish({ status: "unauthenticated", account_label: null, auth_method: "oauth_expired", error: null });
    }
    return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
  }

  if (agentId === "omp") {
    const ompDir = resolveOmpAgentDir(homeDir, env);
    const activeProviders: string[] = [];
    let authMethod: string | null = null;
    let sawExpiredOAuth = false;

    const readDbProviders = options.readOmpDbProviders ?? readOmpSqliteAuthProviders;
    const dbCreds = readDbProviders(path.join(ompDir, "agent.db"));
    for (const cred of dbCreds) {
      if (!activeProviders.includes(cred.provider)) {
        activeProviders.push(cred.provider);
      }
      if (!authMethod) {
        authMethod = cred.credentialType === "oauth" ? "oauth" : "agent.db";
      }
    }

    const rawAuth = await readTextFile(path.join(ompDir, "auth.json"));
    const authJson = rawAuth ? parseJsonObject(rawAuth) : undefined;
    if (authJson) {
      const now = Date.now();
      for (const [provider, rawCred] of Object.entries(authJson)) {
        if (!provider.trim()) continue;
        if (typeof rawCred === "object" && rawCred !== null && !Array.isArray(rawCred)) {
          const cred = rawCred as Record<string, unknown>;
          if (cred.type === "oauth") {
            const access = nonEmptyString(cred.access);
            const refresh = nonEmptyString(cred.refresh);
            const expires = typeof cred.expires === "number" ? cred.expires : undefined;
            if (expires !== undefined && expires < now && !refresh) {
              sawExpiredOAuth = true;
              continue;
            }
            if (access || refresh) {
              if (!activeProviders.includes(provider)) activeProviders.push(provider);
              authMethod ??= "auth.json";
            }
            continue;
          }
          if (nonEmptyString(cred.key) || Object.keys(cred).length > 0) {
            if (!activeProviders.includes(provider)) activeProviders.push(provider);
            authMethod ??= "auth.json";
          }
        } else if (rawCred) {
          if (!activeProviders.includes(provider)) activeProviders.push(provider);
          authMethod ??= "auth.json";
        }
      }
    }

    const rawModelsYml = await readTextFile(path.join(ompDir, "models.yml"));
    if (rawModelsYml !== undefined) {
      const providersMap = parseOmpModelsYaml(rawModelsYml);
      for (const [providerId, prov] of Object.entries(providersMap)) {
        const hasKey = Boolean(nonEmptyString(prov.apiKey));
        const hasAuthHeader =
          prov.headers !== undefined &&
          Object.keys(prov.headers).some((k) => {
            const lower = k.toLowerCase();
            return (lower === "authorization" || lower === "x-api-key") && Boolean(nonEmptyString(prov.headers?.[k]));
          });
        if ((hasKey || hasAuthHeader) && !activeProviders.includes(providerId)) {
          activeProviders.push(providerId);
          authMethod ??= "models.yml";
        }
      }
    } else {
      const rawModelsJson = await readTextFile(path.join(ompDir, "models.json"));
      const modelsJson = rawModelsJson ? parseJsonObject(rawModelsJson) : undefined;
      const providersMap =
        modelsJson && typeof modelsJson.providers === "object" && modelsJson.providers !== null && !Array.isArray(modelsJson.providers)
          ? (modelsJson.providers as Record<string, unknown>)
          : undefined;
      if (providersMap) {
        for (const [providerId, rawProv] of Object.entries(providersMap)) {
          if (typeof rawProv !== "object" || rawProv === null || Array.isArray(rawProv)) continue;
          const prov = rawProv as Record<string, unknown>;
          const hasKey = Boolean(nonEmptyString(prov.apiKey));
          const headers =
            typeof prov.headers === "object" && prov.headers !== null && !Array.isArray(prov.headers)
              ? (prov.headers as Record<string, unknown>)
              : undefined;
          const hasAuthHeader =
            headers !== undefined &&
            Object.keys(headers).some((k) => {
              const lower = k.toLowerCase();
              return (lower === "authorization" || lower === "x-api-key") && Boolean(nonEmptyString(headers[k]));
            });
          if ((hasKey || hasAuthHeader) && !activeProviders.includes(providerId)) {
            activeProviders.push(providerId);
            authMethod ??= "models.json";
          }
        }
      }
    }

    if (activeProviders.length > 0) {
      return finish({
        status: "authenticated",
        account_label: formatProviderNames(activeProviders),
        auth_method: authMethod ?? "models.yml",
        error: null,
      });
    }
    if (firstNonEmptyEnv(env, AGENT_API_KEY_ENV_NAMES.omp!)) {
      return finish({ status: "authenticated", account_label: "API Key", auth_method: "api_key", error: null });
    }
    if (sawExpiredOAuth) {
      return finish({ status: "unauthenticated", account_label: null, auth_method: "oauth_expired", error: null });
    }
    return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
  }

  if (agentId === "dsh") {
    if (runtimeAuth?.status === "authenticated" && runtimeAuth.account_label) {
      return finish({ status: "authenticated", account_label: runtimeAuth.account_label, auth_method: "dsh", error: null });
    }
    if (runtimeAuth?.status === "unauthenticated") {
      return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
    }
    const dshDir = nonEmptyString(env.DSH_HOME) ?? path.join(homeDir, ".dsh");
    const credsText = (await readTextFile(path.join(dshDir, "credentials"))) ?? (await readTextFile(path.join(dshDir, "credentials.yaml"))) ?? "";
    if (credsText.includes("deepseek-account-platform/") || credsText.includes("tokens-anywhere/account")) {
      return finish({ status: "authenticated", account_label: "DeepSeek Harness", auth_method: "dsh", error: null });
    }
    return finish({ status: "unknown", account_label: null, auth_method: null, error: null });
  }

  if (agentId === "workbuddy") {
    if (runtimeAuth?.status === "authenticated" && runtimeAuth.account_label) {
      return finish({ status: "authenticated", account_label: runtimeAuth.account_label, auth_method: "workbuddy_desktop", error: null });
    }
    const wb = await readWorkBuddyAccountViaWbipc({
      env,
      timeoutMs: STATUS_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (wb.status === "authenticated") {
      return finish({ status: "authenticated", account_label: wb.accountLabel, auth_method: "workbuddy_desktop", error: null });
    }
    if (wb.status === "unauthenticated") {
      return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: wb.error });
    }
    return finish({ status: "unknown", account_label: null, auth_method: null, error: wb.error });
  }

  const envKeyNames = AGENT_API_KEY_ENV_NAMES[agentId];
  if (envKeyNames && firstNonEmptyEnv(env, envKeyNames)) {
    return finish({ status: "authenticated", account_label: "API Key", auth_method: "api_key", error: null });
  }

  if (runtimeAuth) {
    if (runtimeAuth.status === "unauthenticated") {
      return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
    }
    if (runtimeAuth.status === "authenticated" && runtimeAuth.account_label) {
      return finish({ status: "authenticated", account_label: runtimeAuth.account_label, auth_method: null, error: null });
    }
  }
  return finish({ status: "unknown", account_label: null, auth_method: null, error: null });
}

export async function runAgentSignOut(options: RunAgentSignOutOptions): Promise<{ message: string | null }> {
  const { agentId, catalogAgent } = options;
  if (agentId === "antigravity") {
    if (!options.acpLogout) {
      throw new Error("Antigravity sign-out handler is not configured");
    }
    await options.acpLogout(options.signal);
    return { message: null };
  }

  const logoutArgs = catalogAgent?.logout;
  if (!logoutArgs || logoutArgs.length === 0) {
    throw Object.assign(new Error(`${agentId} does not support sign-out`), { reason: "sign_out_unsupported" });
  }
  const prog = effectiveProgram(catalogAgent, options.program);
  if (!prog) {
    throw Object.assign(new Error(`${agentId} program is not installed`), { reason: "program_not_found" });
  }
  const execCommand = options.execCommand ?? defaultExecCommand;
  const env = mergedProcessEnv(options.env);
  const res = await execCommand(prog, logoutArgs, {
    env,
    timeoutMs: LOGOUT_TIMEOUT_MS,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const combined = stripAnsi(`${res.stdout}\n${res.stderr}`).trim();
  if (res.exitCode !== 0) {
    throw new Error(combined || res.error || `${prog} ${logoutArgs.join(" ")} exited with code ${res.exitCode ?? "?"}`);
  }
  return { message: combined ? combined.split(/\r?\n/u)[0]!.trim().slice(0, 160) : null };
}
