/**
 * On-demand agent authentication status inspection and sign-out execution.
 *
 * Strictly read-only for status checks (never exposes tokens or secrets); only called on demand when opening an
 * agent's settings so `aa.v3.Agents/list` never spawns extra CLI processes.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AgentDescriptor } from "@anywhere-labs/aap";
import { resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";

import { inheritedEnv } from "../../common/child-env.js";
import { agentCanSignOut, type CatalogAgent } from "./agent-catalog.js";
import { readSubscriptionUsage, type SubscriptionUsage } from "./subscription-usage.js";
import { readWorkBuddyAccountViaWbipc } from "./workbuddy/index.js";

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

export interface ReadAgentAuthStatusOptions {
  agentId: string;
  catalogAgent?: CatalogAgent | undefined;
  installed: boolean;
  program?: string | null | undefined;
  env?: Record<string, string> | undefined;
  runtimeDescriptor?: AgentDescriptor | undefined;
  cachedUsage?: SubscriptionUsage | undefined;
  homeDir?: string | undefined;
  execCommand?: AuthExecCommand | undefined;
  readTextFile?: ((filePath: string) => Promise<string | undefined>) | undefined;
  readUsage?: ((command?: string) => Promise<SubscriptionUsage>) | undefined;
  signal?: AbortSignal | undefined;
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
  const active = lines.find((l) => l.startsWith("*"));
  if (active) {
    const clean = active.replace(/^\*\s*/u, "");
    const parts = clean.split(/\t+|\s{2,}/u).map((p) => p.trim()).filter(Boolean);
    const source = parts[0] ?? "minimax";
    const statusText = parts.slice(1).join(" ").toLowerCase();
    if (statusText.includes("no key") || statusText.includes("not logged") || statusText.includes("inactive")) {
      return { status: "unauthenticated", account_label: null, auth_method: null, error: null };
    }
    const label = source === "minimax_oauth" ? "MiniMax OAuth" : source === "minimax_api" ? "MiniMax API Key" : source;
    return { status: "authenticated", account_label: label, auth_method: source, error: null };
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

function formatProviderNames(keys: string[]): string {
  if (keys.length <= 3) return keys.join(", ");
  return `${keys.slice(0, 3).join(", ")} +${keys.length - 3}`;
}

export async function readAgentAuthStatus(options: ReadAgentAuthStatusOptions): Promise<AgentAuthStatus> {
  const { agentId, catalogAgent, installed, runtimeDescriptor } = options;
  const execCommand = options.execCommand ?? defaultExecCommand;
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const homeDir = options.homeDir ?? os.homedir();
  const env = mergedProcessEnv(options.env);
  const prog = effectiveProgram(catalogAgent, options.program);
  const runtimeAuth = runtimeDescriptor?.auth;
  const canSignIn = Boolean((catalogAgent?.login && catalogAgent.login.length > 0) || (runtimeAuth?.methods && runtimeAuth.methods.length > 0));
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

  if (agentId === "claude" && prog) {
    const res = await execCommand(prog, ["auth", "status"], { env, timeoutMs: STATUS_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
    const parsed = parseClaudeStatus(res);
    // If runtime descriptor has a richer email/org account_label, prefer it when authenticated.
    if (parsed.status === "authenticated" && runtimeAuth?.account_label && (!parsed.account_label || parsed.account_label === "Claude")) {
      return finish({ ...parsed, account_label: runtimeAuth.account_label });
    }
    return finish(parsed);
  }

  if (agentId === "codex" && prog) {
    const res = await execCommand(prog, ["login", "status"], { env, timeoutMs: STATUS_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}) });
    return finish(parseCodexStatus(res));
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

  if (agentId === "opencode") {
    const xdgData = nonEmptyString(env.XDG_DATA_HOME) ?? path.join(homeDir, ".local", "share");
    const raw = await readTextFile(path.join(xdgData, "opencode", "auth.json"));
    const json = raw ? parseJsonObject(raw) : undefined;
    const keys = json ? Object.keys(json).filter((k) => k.trim() !== "") : [];
    if (keys.length > 0) {
      return finish({ status: "authenticated", account_label: formatProviderNames(keys), auth_method: "auth.json", error: null });
    }
    return finish({ status: "unauthenticated", account_label: null, auth_method: null, error: null });
  }

  if (agentId === "pi") {
    const piDir = nonEmptyString(env.PI_CODING_AGENT_DIR) ?? path.join(homeDir, ".pi", "agent");
    const raw = await readTextFile(path.join(piDir, "auth.json"));
    const json = raw ? parseJsonObject(raw) : undefined;
    const keys = json ? Object.keys(json).filter((k) => k.trim() !== "") : [];
    if (keys.length > 0) {
      return finish({ status: "authenticated", account_label: formatProviderNames(keys), auth_method: "auth.json", error: null });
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
