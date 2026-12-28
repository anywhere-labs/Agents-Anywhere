/**
 * Argument parser, flag specs, formatting helpers, call-arg parser, and help text for Orches CLI.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Readable } from "node:stream";

import { EXIT_USAGE } from "../common/caller.js";
import { getChannelProfile, type AppChannel } from "../common/channel.js";
import { resolveAliasedIdempotencyKey } from "../common/idempotency-cache.js";
import { CONNECTOR_VERSION } from "../common/version.js";
import { OrchesClientError } from "./orches-client.js";
import {
  paint,
  shortId,
  shortSessionId,
  suggestCommand,
  type FormatStyle,
} from "./orches-format.js";

export class OrchesUsageError extends Error {
  readonly exitCode = EXIT_USAGE;
  readonly code: string;
  readonly hint?: string;
  constructor(message: string, hint?: string, code = "invalid_usage") {
    super(message);
    this.name = "OrchesUsageError";
    this.code = code;
    if (hint) this.hint = hint;
  }
}

export interface ParsedOrchesArgs {
  positionals: string[];
  afterDoubleDash: string[];
  booleans: Set<string>;
  values: Map<string, string[]>;
}

export const VALUE_FLAGS = new Set([
  "data-dir",
  "endpoint",
  "token",
  "scopes",
  "server",
  "access-level",
  "device",
  "agent",
  "cwd",
  "query",
  "presence",
  "state",
  "updated-after",
  "limit",
  "offset",
  "max-turns",
  "before-turn",
  "after-turn",
  "role",
  "max-chars",
  "timeout",
  "title",
  "prompt",
  "prompt-file",
  "model",
  "mode",
  "selection",
  "text",
  "delivery",
  "client-msg-id",
  "client-artifact-id",
  "kind",
  "summary",
  "url",
  "repo",
  "number",
  "branch",
  "commit-sha",
  "drive-file",
  "cursor",
  "idempotency-key",
  "action",
  "decision",
  "answers",
  "reason",
  "max-results",
  "offset-bytes",
  "max-bytes",
  "max-total-bytes",
  "content",
  "from",
  "output",
  "encoding",
  "folder",
  "filename",
  "on-conflict",
  "max-output-chars",
  "shell",
  "command",
  "cols",
  "rows",
  "wait-ms",
  "after-seq",
  "before-seq",
  "as",
  "reply-to-seq",
  "reply-to-delivery-id",
  "input",
  "target",
  "dir",
  "ref",
]);

export const BOOLEAN_FLAGS = new Set([
  "alpha",
  "json",
  "raw",
  "local",
  "cloud",
  "non-interactive",
  "help",
  "version",
  "no-message",
  "no-probe",
  "no-browser",
  "probe",
  "wait",
  "unbind",
  "cache-only",
  "clear",
  "archived",
  "include-archived",
  "include-thinking",
  "include-tool-details",
  "hidden",
  "all",
  "stdin",
  "enter",
  "press-enter",
  "schema",
  "dry-run",
  "fail-on-nonzero",
]);

export const SHORT_FLAGS: Record<string, { name: string; takesValue: boolean }> = {
  h: { name: "help", takesValue: false },
  v: { name: "version", takesValue: false },
  j: { name: "json", takesValue: false },
  r: { name: "raw", takesValue: false },
  w: { name: "wait", takesValue: false },
  d: { name: "device", takesValue: true },
  a: { name: "agent", takesValue: true },
  q: { name: "query", takesValue: true },
  n: { name: "limit", takesValue: true },
  p: { name: "prompt", takesValue: true },
  t: { name: "title", takesValue: true },
  m: { name: "model", takesValue: true },
  C: { name: "cwd", takesValue: true },
  o: { name: "output", takesValue: true },
  f: { name: "from", takesValue: true },
};

export const TOP_LEVEL_COMMANDS = [
  "status",
  "login",
  "logout",
  "use",
  "devices",
  "agents",
  "projects",
  "sessions",
  "group",
  "files",
  "drive",
  "exec",
  "term",
  "tools",
  "call",
  "skill",
  "completion",
] as const;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const SESSION_HANDLE_RE = /^s[1-9][0-9]*$/iu;
export const GROUP_HANDLE_RE = /^g[1-9][0-9]*$/iu;
export const ROOM_ID_RE = /^rm_[a-zA-Z0-9_-]{6,}$/u;
export const LIST_INDEX_RE = /^[1-9][0-9]*$/u;
export const COMPOSITE_SESSION_ID_RE = /^[a-zA-Z0-9._-]+:[^\s]+$/u;
export const BARE_ID_PREFIX_RE = /^[0-9a-fA-F-]{6,}$/u;

export function resolveIdempotencyKeyFlags(parsed: ParsedOrchesArgs, prefix: string, flag = "client-msg-id"): string {
  const msgId = lastVal(parsed, flag);
  const idemKey = lastVal(parsed, "idempotency-key");
  try {
    const resolved = resolveAliasedIdempotencyKey([
      [`--${flag}`, msgId],
      ["--idempotency-key", idemKey],
    ]);
    return resolved ?? `${prefix}${randomUUID()}`;
  } catch (err) {
    throw new OrchesUsageError(err instanceof Error ? err.message : String(err));
  }
}

export function withRetryKeyHint(err: unknown, flagName: string, key: string, extra = ""): Error {
  const retryNote = `${extra ? `${extra} ` : ""}Retry safely with '--${flagName} ${key}' so this operation is not duplicated.`;
  if (err instanceof OrchesClientError) {
    return new OrchesClientError(err.code, err.message, {
      exitCode: err.exitCode,
      hint: err.hint ? `${err.hint} ${retryNote}` : retryNote,
      ...(err.details ? { details: err.details } : {}),
    });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new OrchesClientError("tool_error", msg, { hint: retryNote });
}

export function stripTrailingNewlines(text: string): string {
  return text.replace(/[\r\n]+$/u, "");
}

export function formatDeviceLabel(deviceId: string | undefined, deviceName: string | undefined): string {
  const short = deviceId ? shortId(deviceId) : "";
  if (deviceName && deviceName !== deviceId) {
    return short ? `${deviceName} (${short})` : deviceName;
  }
  return short || "local device";
}

export function formatSessionTarget(
  target: { sessionId: string; deviceId?: string; deviceName?: string; title?: string; handle?: string },
  style: FormatStyle,
): string {
  const shortSid = shortSessionId(target.sessionId);
  const idPart = target.handle
    ? `${paint.cyan(target.handle, style)} · ${shortSid}`
    : paint.cyan(target.sessionId, style);
  const devLabel = target.deviceName || (target.deviceId ? shortId(target.deviceId) : "local");
  const title = target.title?.trim() ?? "";
  if (title && title !== target.sessionId && title !== shortSid) {
    const clipped = title.length > 60 ? `${title.slice(0, 59)}…` : title;
    return `"${clipped}" (${idPart}) on ${devLabel}`;
  }
  return `session ${idPart} on ${devLabel}`;
}

export function parseOrchesArgs(argv: readonly string[]): ParsedOrchesArgs {
  const positionals: string[] = [];
  const afterDoubleDash: string[] = [];
  const booleans = new Set<string>();
  const values = new Map<string, string[]>();

  const pushValue = (key: string, val: string) => {
    const arr = values.get(key) ?? [];
    arr.push(val);
    values.set(key, arr);
  };

  let endOfFlags = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (endOfFlags) {
      afterDoubleDash.push(token);
      continue;
    }
    if (token === "--") {
      endOfFlags = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const inlineVal = eq >= 0 ? token.slice(eq + 1) : undefined;
      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineVal !== undefined) {
          if (inlineVal === "true" || inlineVal === "1") booleans.add(name);
          else if (inlineVal === "false" || inlineVal === "0") booleans.delete(name);
          else throw new OrchesUsageError(`Invalid boolean value for --${name}: ${inlineVal}`);
        } else {
          booleans.add(name);
        }
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        const val = inlineVal !== undefined ? inlineVal : argv[++i];
        if (val === undefined) throw new OrchesUsageError(`Flag --${name} requires a value`);
        pushValue(name, val);
        continue;
      }
      const suggestion = suggestCommand(name, [...VALUE_FLAGS, ...BOOLEAN_FLAGS]);
      throw new OrchesUsageError(
        `Unknown flag: --${name}`,
        suggestion ? `Did you mean --${suggestion}?` : "Run 'orches --help' to see available flags.",
      );
    }
    if (token.startsWith("-") && token.length === 2 && token !== "-") {
      const short = SHORT_FLAGS[token.slice(1)];
      if (!short) {
        throw new OrchesUsageError(`Unknown flag: ${token}`, "Run 'orches --help' to see available flags.");
      }
      if (short.takesValue) {
        const val = argv[++i];
        if (val === undefined) throw new OrchesUsageError(`Flag ${token} requires a value`);
        pushValue(short.name, val);
      } else {
        booleans.add(short.name);
      }
      continue;
    }
    positionals.push(token);
  }
  return { positionals, afterDoubleDash, booleans, values };
}

export function lastVal(parsed: ParsedOrchesArgs, name: string): string | undefined {
  const arr = parsed.values.get(name);
  return arr && arr.length > 0 ? arr[arr.length - 1] : undefined;
}

export function allVals(parsed: ParsedOrchesArgs, name: string): string[] {
  return parsed.values.get(name) ?? [];
}

export function parseIntFlag(raw: string | undefined, label: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new OrchesUsageError(`${label} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return n;
}

export async function readAllStdin(stdin: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ── Help texts ───────────────────────────────────────────────────────────────────────────────────────────────────

export function mainHelpText(channel?: AppChannel): string {
  const profile = getChannelProfile(channel);
  const [orchesCmd, cliCmd] = profile.cliCommandNames;
  return [
    `${orchesCmd} v${CONNECTOR_VERSION} — ${profile.cliManagedMarker} Orchestration CLI (thin MCP proxy)`,
    "",
    `Usage: ${orchesCmd} [global flags] <command> [args...]`,
    `Alias: ${cliCmd} orches [args...]`,
    "",
    "Global flags:",
    "  -j, --json               Machine-readable JSON output ({ ok, mode, tool, data })",
    "  -r, --raw                Raw text / stdout output without table formatting",
    "  --cloud                  Force Cloud /mcp (cross-device; requires full login)",
    "  --local                  Force Local Connector MCP (this machine only)",
    `  --data-dir <dir>         Override Connector data directory (~/${profile.dotDirName}/connector-v3)`,
    "  --alpha                  Use the isolated Alpha channel (~/.agents-anywhere-alpha/connector-v3)",
    "  --scopes <s1,s2,...>     Override Cloud MCP scopes",
    "  --endpoint <url>         Direct MCP endpoint override (pair with --token)",
    "  -v, --version            Print version",
    "  -h, --help               Show help (also works per subcommand: 'orches sessions --help')",
    "",
    "Setup & Account (shares Connector credentials):",
    "  status [--no-probe]      Show active mode (cloud/local), account & MCP tool count",
    "  login [--server URL] [--no-browser]  Sign in with full access (shared with Connector & Desktop)",
    "  logout [--cache-only]    Clear cached MCP token (and sign out Connector unless --cache-only)",
    "  use [<device>|--clear]   Show, set, or clear the default device (name or ID)",
    "  skill [status|print|install]  Inspect, print, or install the agents-anywhere agent Skill",
    "  completion <zsh|bash|fish>    Print shell tab-completion script",
    "",
    "Orchestration Commands (proxied to MCP tools):",
    "  devices                  List authorized normal-mode devices",
    "  agents [device]          List enabled coding agents on a device",
    "  projects [device]        List registered project directories on a device",
    "  sessions [ls|read|wait|create|send|stop|approve]   Manage & drive agent sessions",
    "  group [ls|status|members|read|catchup|reply|post|artifact]                Collaborate in cloud human+AI groups",
    "  files <ls|search|read|write>                       Browse, search, read & write files",
    "  drive <ls|save>                                    List Cloud Drive or export files to Drive",
    "  exec [device] -- <cmd>   Run a one-shot shell command (propagates stdout/stderr/exit code)",
    "  term <ls|open|read|write|close>                    Manage persistent interactive terminals",
    "  tools [tool_name]        List MCP tools or inspect one tool's parameter schema",
    "  call <tool> [json|k=v]   Call any MCP tool directly (JSON, k=v, k:=json, @file, or -)",
    "",
    "Examples:",
    "  orches status",
    "  orches devices --presence online",
    "  orches use macbook",
    "  orches sessions create macbook codex -C ~/repo -p \"Fix failing tests\" --wait",
    "  orches exec macbook -C ~/repo -- git status -sb",
    "  orches call list_devices presence=online limit:=10 --json",
    "  orches skill install",
    "",
  ].join("\n");
}

export function commandHelpText(command: string, channel?: AppChannel): string | null {
  const profile = getChannelProfile(channel);
  switch (command) {
    case "sessions":
      return [
        "Usage: orches sessions <subcommand> [args...]",
        "",
        "Subcommands:",
        "  list, ls [--device D]... [-a AGENT] [-C CWD] [-q QUERY] [--state idle|running|waiting|error] [-n LIMIT] [--offset N]",
        "  read [device] [session] [--max-turns N] [--before-turn SEQ] [--role all|user|assistant] [--include-thinking] [--include-tool-details] [--max-chars N]",
        "  wait [device] [session] [--timeout SEC] [--after-turn SEQ] [--include-thinking] [--include-tool-details]",
        "  create [device] <agent> [-C CWD] [-t TITLE] [-p PROMPT | --prompt-file F | --stdin] [-m MODEL] [--mode MODE] [--selection K=V]... [--idempotency-key KEY] [-w|--wait] [--timeout SEC]",
        "  send [device] [session] [text | -] [--text TEXT | --stdin] [--delivery auto|steer|queue] [--client-msg-id KEY] [-w|--wait] [--timeout SEC]",
        "  stop [device] [session]",
        "  approve [device] [session] <approval_id> (--action ID | --decision ID) [--answers JSON] [--reason TEXT]",
        "",
        "Session addressing ([session] is optional after read/wait/create/send and defaults to the last session):",
        "  s1, s2, ...             Stable short handle printed by 'orches sessions'",
        "  1, 2, ...               1-based index from the most recent 'orches sessions' list",
        "  <id-prefix> | <title>   Unique ID prefix (e.g. antigravity:d916ffa1 or d916ffa1) or title",
        "                          (write commands refuse ambiguous matches and echo the resolved target)",
        "",
        "Multi-line & retry-safe sending:",
        "  orches sessions send s1 - <<'EOF'        # Safe for quotes, backticks & multi-line text (or omit s1 for last session)",
        "  orches sessions create mac codex --prompt-file task.md --idempotency-key req_task_1",
        "  orches sessions send s1 --stdin --client-msg-id msg_...   # Retry with the printed key if delivery was uncertain",
        "",
      ].join("\n");
    case "group":
    case "groups":
      return [
        "Usage: orches group <subcommand> [args...]",
        "",
        "Subcommands (Cloud mode; requires full login via 'orches login'):",
        "  ls, list [--archived|--include-archived] [--json]   List groups with short handles (g1, g2, ...)",
        "  status [group] [--json]                             Show group orchestration config, paused state & members",
        "  members [group] [--json]                            List @handles, roles, devices, agents, cwds & activities",
        "  catchup [group] [--as HANDLE] [--limit N] [--json]   Pull and acknowledge new messages as an Agent (or set AA_GROUP_HANDLE)",
        "  reply <delivery_id> [text | -] [--text T | --stdin | --prompt-file F] [--client-msg-id KEY] [--json]",
        "                                                        Reply as the target Agent, independent of the last group",
        "  read [group] [--after-seq N] [--before-seq N] [-n LIMIT] [--json]",
        "                                                      Read uncollapsed atomic events (messages, private_chat notices, approvals, system)",
        "  artifact push <group> --kind drive_file|github_pr|github_issue|git_branch|link [--as HANDLE] [--title T] [--summary TEXT]",
        "    [--url URL] [--repo OWNER/REPO] [--number N] [--state STATE] [--branch NAME] [--commit-sha SHA] [--drive-file ID]",
        "    [--client-artifact-id KEY] [--no-message] [--json]   Publish to all members. --no-message skips the timeline.",
        "  artifact list <group> [--kind KIND] [--cursor ID] [-n LIMIT] [--json]",
        "  post [group] [text | -] [--text TEXT | --stdin | --prompt-file F] [--as <handle>] [--delivery auto|queue|defer|interrupt] [--reply-to-seq N] [--reply-to-delivery-id ID] [--client-msg-id KEY] [--json]",
        "                                                      Post a message as yourself or as an authorized Agent @handle",
        "",
        "Group addressing ([group] is optional and falls back to AA_GROUP_ID or the last group):",
        "  g1, g2, ...             Stable short handle printed by 'orches group ls'",
        "  rm_...                  Exact room ID or unique ID prefix / room title",
        "",
        "Environment fallbacks:",
        "  AA_GROUP_ID             Default room ID when [group] is omitted",
        "  AA_GROUP_HANDLE         Default --as @handle when posting from a group-bound Agent session (pass --as human|self|\"\" to post as human)",
        "",
        "Examples:",
        "  orches group ls",
        "  orches group artifact push g1 --kind github_pr --url https://github.com/org/repo/pull/42 --as coder",
        "  orches group catchup g1 --as coder",
        "  orches group reply dlv_... - <<'EOF'",
        "  Review complete.",
        "  EOF",
        "  orches group read g1 --after-seq 40 -n 50",
        "  orches group post g1 - --as coder <<'EOF'",
        "  @reviewer PR is ready for review.",
        "  EOF",
        "",
      ].join("\n").replace(/\borches (?=group|login)/g, profile.cliCommandNames[0]+" ");
    case "files":
      return [
        "Usage: orches files <subcommand> [args...]",
        "",
        "Subcommands:",
        "  ls [device] <path> [--hidden] [-q QUERY] [-n LIMIT] [--offset N]",
        "  search [device] <cwd> <query> [--max-results N]",
        "  read [device] <path> [--offset-bytes N] [--max-bytes N] [--all] [--raw] [-o LOCAL_FILE]",
        "  write [device] <path> (--content TEXT | -f LOCAL_FILE | --stdin) [--encoding utf8|base64]",
        "",
      ].join("\n");
    case "drive":
      return [
        "Usage: orches drive <subcommand> [args...]",
        "",
        "Subcommands (Cloud mode):",
        "  ls [folder] [-q QUERY] [-n LIMIT] [--offset N]",
        "  save [device] <file_path> [--folder DIR] [--filename NAME] [--on-conflict rename|replace|fail]",
        "",
      ].join("\n");
    case "exec":
      return [
        "Usage: orches exec [device] [-C CWD] [--timeout SEC] [--max-output-chars N] [--shell SH] [--] <command...>",
        "",
        "Runs a one-shot non-interactive shell command via MCP 'run_shell'.",
        "In default output mode, streams remote stdout/stderr and returns the remote exit code.",
        "",
        "Examples:",
        "  orches exec macbook -C ~/project -- yarn test",
        "  orches exec -d macbook \"git status -sb\" --json",
        "",
      ].join("\n");
    case "term":
      return [
        "Usage: orches term <subcommand> [args...]",
        "",
        "Subcommands:",
        "  ls [device]",
        "  open [device] [-C CWD] [--command CMD] [-t TITLE] [--cols N] [--rows N] [--shell SH] [--wait-ms N]",
        "  read [device] <terminal_id> [--mode screen|delta] [--after-seq N] [--max-chars N] [--wait-ms N]",
        "  write [device] <terminal_id> [data | -] [--enter] [--wait-ms N] [--max-chars N]",
        "  close [device] <terminal_id>",
        "",
      ].join("\n");
    case "call":
      return [
        "Usage: orches call <tool_name> [json_object | key=value | key:=json | @file | - | --input FILE | --stdin]",
        "",
        "Directly invokes any MCP tool via 'tools/call'.",
        "Examples:",
        "  orches call list_devices '{\"presence\":\"online\"}' --json",
        "  orches call list_devices presence=online limit:=5 --json",
        "  echo '{\"device_id\":\"...\"}' | orches call list_agents - --json",
        "",
      ].join("\n");
    case "skill":
      return [
        "Usage: orches skill <status|print|install> [flags]",
        "",
        "Subcommands:",
        "  status                             Check where the agents-anywhere Skill is installed",
        "  print [--ref skill|tools]          Print SKILL.md or references/tools.md to stdout",
        "  install [--target all|agents|claude|codex|cursor|opencode|gemini|qwen|workbuddy|codebuddy|pi|omp|kimi|copilot] [--dir PATH] [--dry-run]",
        "",
      ].join("\n");
    case "tools":
      return [
        "Usage: orches tools [tool_name] [--schema] [--json]",
        "",
        "Lists all exposed MCP tools, or prints detailed parameter schema & example for one tool.",
        "",
      ].join("\n");
    case "use":
      return [
        `Usage: ${profile.cliCommandNames[0]} use [<device_name_or_id> | --clear]`,
        "",
        `Show, set, or clear the default device saved in ~/${profile.dotDirName}/connector-v3/orches-config.json.`,
        "",
      ].join("\n");
    default:
      return null;
  }
}

// ── Call argument parser (JSON, @file, -, k=v, k:=json) ──────────────────────────────────────────────────────────

export async function parseCallArguments(
  tokens: readonly string[],
  inputFile: string | undefined,
  useStdin: boolean,
  stdin: Readable,
): Promise<Record<string, unknown>> {
  const parseJsonObject = (raw: string, source: string): Record<string, unknown> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new OrchesUsageError(`Invalid JSON from ${source}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new OrchesUsageError(`MCP tool arguments from ${source} must be a JSON object`);
    }
    return parsed as Record<string, unknown>;
  };

  if (useStdin || (tokens.length === 1 && tokens[0] === "-")) {
    const raw = (await readAllStdin(stdin)).trim();
    return raw ? parseJsonObject(raw, "stdin") : {};
  }
  if (inputFile) {
    return parseJsonObject(readFileSync(inputFile, "utf8"), inputFile);
  }
  if (tokens.length === 0) return {};

  if (tokens.length === 1) {
    const single = tokens[0]!;
    if (single.startsWith("@")) {
      const filePath = single.slice(1);
      return parseJsonObject(readFileSync(filePath, "utf8"), filePath);
    }
    if (single.trim().startsWith("{")) {
      return parseJsonObject(single, "argument");
    }
  }

  // Ergonomic `key=string` and `key:=json` pairs (e.g. `presence=online limit:=10`)
  const out: Record<string, unknown> = {};
  for (const tok of tokens) {
    const typedIdx = tok.indexOf(":=");
    const strIdx = tok.indexOf("=");
    if (typedIdx > 0 && (strIdx < 0 || typedIdx < strIdx)) {
      const key = tok.slice(0, typedIdx);
      const rawVal = tok.slice(typedIdx + 2);
      try {
        out[key] = JSON.parse(rawVal);
      } catch (err) {
        throw new OrchesUsageError(
          `Invalid JSON value for ${key}:=${rawVal} (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      continue;
    }
    if (strIdx > 0) {
      const key = tok.slice(0, strIdx);
      out[key] = tok.slice(strIdx + 1);
      continue;
    }
    throw new OrchesUsageError(
      `Invalid call argument "${tok}"`,
      "Pass a JSON object ('{\"key\":\"val\"}'), key=value, key:=json, @file, or '-'.",
    );
  }
  return out;
}
