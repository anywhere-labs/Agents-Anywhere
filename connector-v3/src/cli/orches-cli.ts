/**
 * Orches CLI (`orches` / `aa-connector orches`) — an ergonomic, agent- and human-optimized CLI
 * backed purely by Agents Anywhere MCP (`tools/list`, `tools/call`) sharing Connector credentials.
 *
 * Highlights:
 * - Zero duplicated orchestration logic: every resource command maps 1:1 to a standard MCP tool.
 * - Ergonomic CLI optimizations on top of MCP:
 *   - Default device (`orches use <name|id>` / `ORCHES_DEVICE`) + fuzzy device-name/prefix resolution
 *   - Single-device auto-selection when omitted
 *   - 1-arg or 2-arg session commands (`orches sessions read <sid>` resolves device automatically)
 *   - `--wait` on `sessions create` & `sessions send`, plus multi-slice bounded waiting beyond 55s
 *   - `orches call` supports raw JSON, `--stdin`/`-`, `--input/@file`, and `k=v` / `k:=json` pairs
 *   - `orches exec` streams remote stdout/stderr & propagates exit codes like `ssh`
 *   - `orches files read --all` / `--raw` / `-o <file>` auto-paginates byte slices
 *   - TTY + `NO_COLOR`-aware tables, transcript & approval views, "Did you mean?" suggestions,
 *     semantic exit codes (0/1/2/3/4/124), `orches skill`, and `orches completion zsh|bash|fish`.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import { EXIT_ERROR, EXIT_OK, EXIT_USAGE } from "../common/caller.js";
import { resolveDataDir } from "../common/paths.js";
import { CONNECTOR_VERSION } from "../common/version.js";
import {
  clearOrchesMcpCache,
  EXIT_ORCHES_TIMEOUT,
  inspectOrchesStatus,
  OrchesClientError,
  OrchesMcpClient,
  readOrchesConfig,
  writeOrchesConfig,
  type OrchesResolveOptions,
  type OrchesTransportPreference,
} from "./orches-client.js";
import {
  formatAgents,
  formatDevices,
  formatDriveList,
  formatFilesList,
  formatFilesSearch,
  formatProjects,
  formatSessions,
  formatSessionTranscript,
  formatSkillInstall,
  formatSkillStatus,
  formatStatus,
  formatTerminalsList,
  formatToolDetail,
  formatToolsList,
  paint,
  renderCompletionScript,
  resolveFormatStyle,
  suggestCommand,
  type FormatStyle,
} from "./orches-format.js";
import {
  getOrchesSkillContent,
  getOrchesSkillStatus,
  installOrchesSkill,
} from "./orches-skill.js";

export interface OrchesCliIo {
  stdout?: Pick<Writable, "write">;
  stderr?: Pick<Writable, "write">;
  stdin?: Readable;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  /** Callback to run base `aa-connector` commands (`login`, `logout`) sharing the exact same IO. */
  delegateConnectorCli?: (argv: readonly string[]) => Promise<number>;
}

class OrchesUsageError extends Error {
  readonly exitCode = EXIT_USAGE;
  readonly code = "invalid_usage";
  readonly hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = "OrchesUsageError";
    if (hint) this.hint = hint;
  }
}

interface ParsedOrchesArgs {
  positionals: string[];
  afterDoubleDash: string[];
  booleans: Set<string>;
  values: Map<string, string[]>;
}

const VALUE_FLAGS = new Set([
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
  "input",
  "target",
  "dir",
  "ref",
]);

const BOOLEAN_FLAGS = new Set([
  "json",
  "raw",
  "local",
  "cloud",
  "non-interactive",
  "help",
  "version",
  "no-probe",
  "no-browser",
  "probe",
  "wait",
  "unbind",
  "cache-only",
  "clear",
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

const SHORT_FLAGS: Record<string, { name: string; takesValue: boolean }> = {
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

const TOP_LEVEL_COMMANDS = [
  "status",
  "login",
  "logout",
  "use",
  "devices",
  "agents",
  "projects",
  "sessions",
  "files",
  "drive",
  "exec",
  "term",
  "tools",
  "call",
  "skill",
  "completion",
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function parseOrchesArgs(argv: readonly string[]): ParsedOrchesArgs {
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

function lastVal(parsed: ParsedOrchesArgs, name: string): string | undefined {
  const arr = parsed.values.get(name);
  return arr && arr.length > 0 ? arr[arr.length - 1] : undefined;
}

function allVals(parsed: ParsedOrchesArgs, name: string): string[] {
  return parsed.values.get(name) ?? [];
}

function parseIntFlag(raw: string | undefined, label: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new OrchesUsageError(`${label} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return n;
}

async function readAllStdin(stdin: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ── Help texts ───────────────────────────────────────────────────────────────────────────────────────────────────

function mainHelpText(): string {
  return [
    `orches v${CONNECTOR_VERSION} — Agents Anywhere Orchestration CLI (thin MCP proxy)`,
    "",
    "Usage: orches [global flags] <command> [args...]",
    "Alias: aa-connector orches [args...]",
    "",
    "Global flags:",
    "  -j, --json               Machine-readable JSON output ({ ok, mode, tool, data })",
    "  -r, --raw                Raw text / stdout output without table formatting",
    "  --cloud                  Force Cloud /mcp (cross-device; requires full login)",
    "  --local                  Force Local Connector MCP (this machine only)",
    "  --data-dir <dir>         Override Connector data directory (~/.agents-anywhere/connector-v3)",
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

function commandHelpText(command: string): string | null {
  switch (command) {
    case "sessions":
      return [
        "Usage: orches sessions <subcommand> [args...]",
        "",
        "Subcommands:",
        "  list, ls [--device D]... [-a AGENT] [-C CWD] [-q QUERY] [--state idle|running|waiting|error] [-n LIMIT] [--offset N]",
        "  read [device] <session_id> [--max-turns N] [--before-turn SEQ] [--role all|user|assistant] [--include-thinking] [--include-tool-details] [--max-chars N]",
        "  wait [device] <session_id> [--timeout SEC] [--after-turn SEQ] [--include-thinking] [--include-tool-details]",
        "  create [device] <agent> [-C CWD] [-t TITLE] [-p PROMPT | --prompt-file F] [-m MODEL] [--mode MODE] [--selection K=V]... [-w|--wait] [--timeout SEC]",
        "  send [device] <session_id> [text | -] [--text TEXT | --stdin] [--delivery auto|steer|queue] [-w|--wait] [--timeout SEC]",
        "  stop [device] <session_id>",
        "  approve [device] <session_id> <approval_id> (--action ID | --decision ID) [--answers JSON] [--reason TEXT]",
        "",
        "Tips:",
        "  - Pass a device name, ID prefix, or omit device after 'orches use <name>' (or let single-session lookup find it).",
        "  - Use --wait (-w) on 'create' or 'send' to block cleanly until the turn settles or needs approval.",
        "",
      ].join("\n");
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
        "  install [--target all|agents|claude|codex|cursor|opencode] [--dir PATH] [--dry-run]",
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
        "Usage: orches use [<device_name_or_id> | --clear]",
        "",
        "Show, set, or clear the default device saved in ~/.agents-anywhere/connector-v3/orches-config.json.",
        "",
      ].join("\n");
    default:
      return null;
  }
}

// ── Smart device & session resolvers ─────────────────────────────────────────────────────────────────────────────

interface DeviceEntry {
  id: string;
  name: string;
  presence?: string;
}

class SmartResolver {
  #client: OrchesMcpClient;
  #dataDir: string;
  #env: NodeJS.ProcessEnv;
  #cachedDevices: DeviceEntry[] | null = null;

  constructor(client: OrchesMcpClient, dataDir: string, env: NodeJS.ProcessEnv) {
    this.#client = client;
    this.#dataDir = dataDir;
    this.#env = env;
  }

  async #listDevices(): Promise<DeviceEntry[]> {
    if (this.#cachedDevices) return this.#cachedDevices;
    const out = await this.#client.callTool("list_devices", { limit: 200 });
    const rec = asRecord(out.data);
    const list = Array.isArray(rec.devices) ? rec.devices.map(asRecord) : [];
    this.#cachedDevices = list
      .filter((d) => typeof d.id === "string")
      .map((d) => ({
        id: String(d.id),
        name: String(d.name ?? d.id),
        ...(typeof d.presence === "string" ? { presence: d.presence } : {}),
      }));
    return this.#cachedDevices;
  }

  getSavedDefaultDevice(): string | undefined {
    const fromEnv = this.#env.ORCHES_DEVICE?.trim();
    if (fromEnv) return fromEnv;
    return readOrchesConfig(this.#dataDir).default_device;
  }

  /**
   * Resolves a human device name, ID prefix, explicit ID, or default device to a canonical `device_id`.
   * Returns `undefined` ONLY in local mode when no device was specified (Local MCP auto-targets local machine).
   */
  async resolveDevice(candidate?: string): Promise<string | undefined> {
    const endpoint = await this.#client.resolveEndpoint();
    const raw = candidate?.trim() || this.getSavedDefaultDevice();

    if (!raw) {
      if (endpoint.mode === "local") return undefined;
      // Cloud mode with no device specified: auto-pick if exactly 1 online device exists.
      const devices = await this.#listDevices();
      const online = devices.filter((d) => d.presence === "online");
      if (online.length === 1) return online[0]!.id;
      if (devices.length === 1) return devices[0]!.id;
      const names = (online.length > 0 ? online : devices)
        .slice(0, 5)
        .map((d) => `${d.name} (${d.id})`)
        .join(", ");
      throw new OrchesUsageError(
        "Multiple devices available; specify <device> or -d <device>.",
        names
          ? `Available: ${names}. Set a default with 'orches use <name>'.`
          : "Run 'orches devices' to list authorized normal-mode devices.",
      );
    }

    // Fast path: full UUID avoids an extra `list_devices` roundtrip.
    if (UUID_RE.test(raw)) return raw;

    // Resolve name or ID prefix against `list_devices`.
    const devices = await this.#listDevices();
    if (devices.length === 0) return raw; // Let the target MCP tool emit its canonical error.

    const lower = raw.toLowerCase();
    const exactId = devices.find((d) => d.id === raw);
    if (exactId) return exactId.id;

    const exactName = devices.filter((d) => d.name.toLowerCase() === lower);
    if (exactName.length === 1) return exactName[0]!.id;

    const idPrefix = devices.filter((d) => d.id.toLowerCase().startsWith(lower));
    if (idPrefix.length === 1) return idPrefix[0]!.id;

    const nameSub = devices.filter((d) => d.name.toLowerCase().includes(lower));
    if (nameSub.length === 1) return nameSub[0]!.id;

    const ambiguous = exactName.length > 1 ? exactName : idPrefix.length > 1 ? idPrefix : nameSub.length > 1 ? nameSub : null;
    if (ambiguous) {
      const choices = ambiguous.map((d) => `${d.name} (${d.id})`).join(", ");
      throw new OrchesUsageError(`Ambiguous device "${raw}" matches multiple devices: ${choices}`);
    }

    // If in local mode and user passed a custom local id string, pass it through; otherwise give helpful list.
    if (endpoint.mode === "local") return raw;
    const avail = devices.slice(0, 6).map((d) => `${d.name} (${d.id})`).join(", ");
    throw new OrchesClientError("device_not_found", `No authorized normal-mode device matches "${raw}".`, {
      hint: avail ? `Available devices: ${avail}` : "Run 'orches devices' to inspect devices.",
    });
  }

  /**
   * Resolves `[device] <session_id>` supporting both 2-arg (`<dev> <sid>`) and ergonomic 1-arg (`<sid>`).
   */
  async resolveSessionTarget(
    explicitDeviceFlag: string | undefined,
    arg1: string | undefined,
    arg2: string | undefined,
  ): Promise<{ deviceId?: string; sessionId: string }> {
    if (explicitDeviceFlag) {
      if (!arg1) throw new OrchesUsageError("Missing <session_id>");
      const deviceId = await this.resolveDevice(explicitDeviceFlag);
      return { ...(deviceId ? { deviceId } : {}), sessionId: arg1 };
    }
    if (arg1 && arg2) {
      const deviceId = await this.resolveDevice(arg1);
      return { ...(deviceId ? { deviceId } : {}), sessionId: arg2 };
    }
    if (!arg1) {
      throw new OrchesUsageError("Missing <session_id>");
    }

    // 1-arg form: `orches sessions read <session_id>`
    const endpoint = await this.#client.resolveEndpoint();
    if (endpoint.mode === "local") {
      return { sessionId: arg1 };
    }

    // Try finding the session across online devices first (works even without default_device!).
    const listed = await this.#client.callTool("list_sessions", { query: arg1, limit: 20 });
    const sessions = Array.isArray(asRecord(listed.data).sessions)
      ? (asRecord(listed.data).sessions as unknown[]).map(asRecord)
      : [];
    const exact = sessions.filter((s) => String(s.id ?? "") === arg1);
    if (exact.length === 1 && typeof exact[0]!.device_id === "string") {
      return { deviceId: String(exact[0]!.device_id), sessionId: String(exact[0]!.id) };
    }
    const prefix = sessions.filter((s) => String(s.id ?? "").startsWith(arg1));
    if (prefix.length === 1 && typeof prefix[0]!.device_id === "string") {
      return { deviceId: String(prefix[0]!.device_id), sessionId: String(prefix[0]!.id) };
    }
    if (prefix.length > 1) {
      const matches = prefix
        .slice(0, 5)
        .map((s) => `${String(s.id)} on ${String(s.device_name || s.device_id)}`)
        .join(", ");
      throw new OrchesUsageError(
        `Session prefix "${arg1}" matched multiple sessions: ${matches}`,
        "Pass an explicit <device> <session_id>.",
      );
    }

    // Fallback to saved default device / single online device
    const fallbackDev = await this.resolveDevice(undefined);
    return { ...(fallbackDev ? { deviceId: fallbackDev } : {}), sessionId: arg1 };
  }
}

// ── Call argument parser (JSON, @file, -, k=v, k:=json) ──────────────────────────────────────────────────────────

async function parseCallArguments(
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

// ── Multi-slice bounded wait helper ──────────────────────────────────────────────────────────────────────────────

async function waitForSessionBounded(params: {
  client: OrchesMcpClient;
  deviceId?: string;
  sessionId: string;
  totalTimeoutSeconds: number;
  afterTurnSeq?: number;
  includeThinking?: boolean;
  includeToolDetails?: boolean;
  maxChars?: number;
  stderr: Pick<Writable, "write">;
  showProgress: boolean;
}): Promise<{ mode: "cloud" | "local" | "direct"; data: Record<string, unknown> }> {
  const endpoint = await params.client.resolveEndpoint();
  const maxSlice = endpoint.mode === "local" ? 90 : 55;
  const startedAt = Date.now();
  const deadlineMs = startedAt + params.totalTimeoutSeconds * 1000;
  let sliceCount = 0;

  while (true) {
    const remainingSec = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
    const sliceSec = Math.min(remainingSec, maxSlice);
    if (params.showProgress && sliceCount > 0) {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      params.stderr.write(`Waiting for session ${params.sessionId} (${elapsedSec}s elapsed)...\n`);
    }
    sliceCount += 1;

    const args: Record<string, unknown> = {
      ...(params.deviceId ? { device_id: params.deviceId } : {}),
      session_id: params.sessionId,
      timeout_seconds: sliceSec,
      ...(params.afterTurnSeq !== undefined ? { after_turn_seq: params.afterTurnSeq } : {}),
      ...(params.includeThinking ? { include_thinking: true } : {}),
      ...(params.includeToolDetails ? { include_tool_details: true } : {}),
      ...(params.maxChars !== undefined ? { max_chars: params.maxChars } : {}),
    };

    const res = await params.client.callTool("wait_session", args);
    const data = asRecord(res.data);
    const settled = Boolean(data.settled);
    const timedOut = Boolean(data.timed_out);
    const now = Date.now();
    if (settled || !timedOut || now >= deadlineMs - 500) {
      return {
        mode: res.mode,
        data: {
          ...data,
          elapsed_ms: now - startedAt,
        },
      };
    }
  }
}

// ── Main entry point ─────────────────────────────────────────────────────────────────────────────────────────────

export async function runOrchesCli(argv: readonly string[], rawIo: OrchesCliIo = {}): Promise<number> {
  const stdout = rawIo.stdout ?? process.stdout;
  const stderr = rawIo.stderr ?? process.stderr;
  const stdin = rawIo.stdin ?? process.stdin;
  const env = rawIo.env ?? process.env;
  const isTTY = rawIo.isTTY ?? Boolean(process.stdout.isTTY && process.stdin.isTTY);
  const style: FormatStyle = resolveFormatStyle(isTTY, env);

  const wantsJsonEarly = argv.includes("--json") || argv.includes("-j");

  let parsed: ParsedOrchesArgs;
  try {
    parsed = parseOrchesArgs(argv);
  } catch (err) {
    return emitError(err, wantsJsonEarly, stdout, stderr, style);
  }

  const isJson = parsed.booleans.has("json");
  const isRaw = parsed.booleans.has("raw");

  if (parsed.booleans.has("version")) {
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { version: CONNECTOR_VERSION } })}\n`);
    else stdout.write(`${CONNECTOR_VERSION}\n`);
    return EXIT_OK;
  }

  const [command, ...rest] = parsed.positionals;
  if (!command || (parsed.booleans.has("help") && !command)) {
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { usage: mainHelpText() } })}\n`);
    else stdout.write(mainHelpText());
    return EXIT_OK;
  }

  if (parsed.booleans.has("help")) {
    const help = commandHelpText(command) ?? mainHelpText();
    if (isJson) stdout.write(`${JSON.stringify({ ok: true, data: { usage: help } })}\n`);
    else stdout.write(help);
    return EXIT_OK;
  }

  if (parsed.booleans.has("cloud") && parsed.booleans.has("local")) {
    return emitError(
      new OrchesUsageError("Cannot pass both --cloud and --local"),
      isJson,
      stdout,
      stderr,
      style,
    );
  }

  const dataDir = resolveDataDir(lastVal(parsed, "data-dir"), env);
  const preference: OrchesTransportPreference | undefined = parsed.booleans.has("local")
    ? "local"
    : parsed.booleans.has("cloud")
      ? "cloud"
      : undefined;
  const scopesRaw = lastVal(parsed, "scopes");
  const scopes = scopesRaw ? scopesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const resolveOpts: OrchesResolveOptions = {
    dataDir,
    env,
    ...(preference ? { preference } : {}),
    ...(lastVal(parsed, "endpoint") ? { endpointOverride: lastVal(parsed, "endpoint") } : {}),
    ...(lastVal(parsed, "token") ? { tokenOverride: lastVal(parsed, "token") } : {}),
    ...(scopes && scopes.length > 0 ? { scopes } : {}),
    ...(rawIo.fetchImpl ? { fetchImpl: rawIo.fetchImpl } : {}),
  };

  const emitJson = (payload: { mode?: string; tool?: string; data: unknown }) => {
    stdout.write(
      `${JSON.stringify({
        ok: true,
        ...(payload.mode ? { mode: payload.mode } : {}),
        ...(payload.tool ? { tool: payload.tool } : {}),
        data: payload.data,
      })}\n`,
    );
  };

  try {
    // ── Local-only & delegated commands (no MCP call required) ──────────────────
    switch (command) {
      case "completion": {
        const shell = rest[0] ?? "zsh";
        const script = renderCompletionScript(shell);
        if (isJson) emitJson({ data: { shell, script } });
        else stdout.write(script);
        return EXIT_OK;
      }

      case "skill": {
        const sub = rest[0] ?? "status";
        if (sub === "status") {
          const statuses = getOrchesSkillStatus({ ...(rawIo.homeDir ? { homeDir: rawIo.homeDir } : {}) });
          if (isJson) emitJson({ data: { targets: statuses } });
          else stdout.write(formatSkillStatus(statuses, style));
          return EXIT_OK;
        }
        if (sub === "print") {
          const content = getOrchesSkillContent(lastVal(parsed, "ref") ?? rest[1]);
          if (isJson) emitJson({ data: { content } });
          else stdout.write(content);
          return EXIT_OK;
        }
        if (sub === "install") {
          const result = installOrchesSkill({
            ...(rawIo.homeDir ? { homeDir: rawIo.homeDir } : {}),
            targets: allVals(parsed, "target"),
            customDirs: allVals(parsed, "dir"),
            dryRun: parsed.booleans.has("dry-run"),
          });
          if (isJson) emitJson({ data: result });
          else stdout.write(formatSkillInstall(result, style));
          return EXIT_OK;
        }
        throw new OrchesUsageError(`Unknown skill subcommand: ${sub} (expected status|print|install)`);
      }

      case "login": {
        if (!rawIo.delegateConnectorCli) {
          throw new OrchesClientError("not_supported", "Connector login delegate is not wired");
        }
        clearOrchesMcpCache(dataDir);
        const loginArgv: string[] = [];
        if (lastVal(parsed, "data-dir")) loginArgv.push("--data-dir", lastVal(parsed, "data-dir")!);
        if (isJson) loginArgv.push("--json");
        if (parsed.booleans.has("non-interactive")) loginArgv.push("--non-interactive");
        loginArgv.push("login");
        if (rest[0]) loginArgv.push(rest[0]);
        if (lastVal(parsed, "server")) loginArgv.push("--server", lastVal(parsed, "server")!);
        // Default `orches login` to `full` access so Cloud /mcp works immediately!
        const accessLevel = lastVal(parsed, "access-level") ?? "full";
        if (!rest[0] || rest[0] === "start") {
          loginArgv.push("--access-level", accessLevel);
        }
        if (parsed.booleans.has("wait")) loginArgv.push("--wait");
        if (parsed.booleans.has("no-browser")) loginArgv.push("--no-browser");
        return await rawIo.delegateConnectorCli(loginArgv);
      }

      case "logout": {
        const cacheCleared = clearOrchesMcpCache(dataDir);
        if (parsed.booleans.has("cache-only")) {
          const res = { mcp_cache_cleared: cacheCleared, logged_out: false };
          if (isJson) emitJson({ data: res });
          else stdout.write(cacheCleared ? "Cleared cached Orches MCP token.\n" : "No cached Orches MCP token found.\n");
          return EXIT_OK;
        }
        if (!rawIo.delegateConnectorCli) {
          throw new OrchesClientError("not_supported", "Connector logout delegate is not wired");
        }
        const logoutArgv: string[] = [];
        if (lastVal(parsed, "data-dir")) logoutArgv.push("--data-dir", lastVal(parsed, "data-dir")!);
        if (isJson) logoutArgv.push("--json");
        if (parsed.booleans.has("non-interactive")) logoutArgv.push("--non-interactive");
        logoutArgv.push("logout");
        if (parsed.booleans.has("unbind")) logoutArgv.push("--unbind");
        return await rawIo.delegateConnectorCli(logoutArgv);
      }

      case "use": {
        if (parsed.booleans.has("clear") || rest[0] === "none" || rest[0] === "-") {
          const cfg = writeOrchesConfig(dataDir, { default_device: null });
          if (isJson) emitJson({ data: { default_device: cfg.default_device ?? null } });
          else stdout.write("Cleared default device.\n");
          return EXIT_OK;
        }
        const target = rest[0] ?? lastVal(parsed, "device");
        if (!target) {
          const cfg = readOrchesConfig(dataDir);
          const effective = env.ORCHES_DEVICE?.trim() || cfg.default_device || null;
          if (isJson) {
            emitJson({
              data: {
                default_device: effective,
                source: env.ORCHES_DEVICE?.trim() ? "env" : cfg.default_device ? "config" : null,
              },
            });
          } else if (effective) {
            stdout.write(`${effective}\n`);
          } else {
            stdout.write(`${paint.dim("No default device set. Run 'orches use <name|id>'.", style)}\n`);
          }
          return EXIT_OK;
        }
        // Validate against live MCP if reachable so typos are caught right away.
        let resolvedId = target;
        try {
          const client = new OrchesMcpClient(resolveOpts);
          const resolver = new SmartResolver(client, dataDir, env);
          resolvedId = (await resolver.resolveDevice(target)) ?? target;
        } catch (err) {
          if (err instanceof OrchesUsageError || (err instanceof OrchesClientError && err.code === "device_not_found")) {
            throw err;
          }
          // Offline / not yet signed in: still allow saving the name/id.
        }
        writeOrchesConfig(dataDir, { default_device: resolvedId });
        if (isJson) emitJson({ data: { default_device: resolvedId } });
        else stdout.write(`Default device set to ${paint.cyan(resolvedId, style)}\n`);
        return EXIT_OK;
      }

      case "status": {
        const snap = await inspectOrchesStatus({
          ...resolveOpts,
          probe: !parsed.booleans.has("no-probe"),
        });
        const defaultDev = env.ORCHES_DEVICE?.trim() || readOrchesConfig(dataDir).default_device;
        if (isJson) {
          emitJson({
            mode: snap.mode,
            data: { ...snap, ...(defaultDev ? { default_device: defaultDev } : {}) },
          });
        } else {
          stdout.write(formatStatus(snap, defaultDev, style));
        }
        return snap.ready ? EXIT_OK : EXIT_ERROR;
      }

      default:
        break;
    }

    // ── MCP-backed commands ─────────────────────────────────────────────────────
    const client = new OrchesMcpClient(resolveOpts);
    const resolver = new SmartResolver(client, dataDir, env);
    const savedDefault = resolver.getSavedDefaultDevice();

    switch (command) {
      case "tools": {
        const { endpoint, tools } = await client.listTools();
        const filterName = rest[0];
        if (filterName) {
          const tool = tools.find((t) => t.name === filterName);
          if (!tool) {
            const sug = suggestCommand(filterName, tools.map((t) => t.name));
            throw new OrchesClientError("tool_not_found", `Unknown MCP tool "${filterName}".`, {
              ...(sug ? { hint: `Did you mean '${sug}'?` } : {}),
            });
          }
          if (isJson) emitJson({ mode: endpoint.mode, tool: "tools/list", data: tool });
          else stdout.write(formatToolDetail(tool, style));
          return EXIT_OK;
        }
        if (isJson) {
          const out = parsed.booleans.has("schema")
            ? tools
            : tools.map((t) => ({ name: t.name, description: t.description, annotations: t.annotations }));
          emitJson({ mode: endpoint.mode, tool: "tools/list", data: { tools: out } });
        } else if (parsed.booleans.has("schema")) {
          stdout.write(`${JSON.stringify(tools, null, 2)}\n`);
        } else {
          stdout.write(formatToolsList(tools, style));
        }
        return EXIT_OK;
      }

      case "call": {
        const toolName = rest[0];
        if (!toolName) {
          throw new OrchesUsageError("call requires <tool_name>", "Run 'orches tools' to list available MCP tools.");
        }
        const callTokens = [...rest.slice(1), ...parsed.afterDoubleDash];
        const args = await parseCallArguments(
          callTokens,
          lastVal(parsed, "input") ?? lastVal(parsed, "from"),
          parsed.booleans.has("stdin"),
          stdin,
        );
        const res = await client.callTool(toolName, args);
        if (isJson) {
          emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        } else if (isRaw && typeof res.data === "string") {
          stdout.write(res.data.endsWith("\n") ? res.data : `${res.data}\n`);
        } else {
          stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
        }
        return EXIT_OK;
      }

      case "devices": {
        const presence = lastVal(parsed, "presence");
        if (presence !== undefined && presence !== "online" && presence !== "offline") {
          throw new OrchesUsageError(`Invalid --presence "${presence}" (expected online|offline)`);
        }
        const args: Record<string, unknown> = {};
        const query = lastVal(parsed, "query");
        if (query !== undefined) args.query = query;
        if (presence !== undefined) args.presence = presence;
        const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);
        if (limit !== undefined) args.limit = limit;
        const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
        if (offset !== undefined) args.offset = offset;

        const res = await client.callTool("list_devices", args);
        if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        else stdout.write(formatDevices(res.data, savedDefault, style));
        return EXIT_OK;
      }

      case "agents": {
        const deviceId = await resolver.resolveDevice(lastVal(parsed, "device") ?? rest[0]);
        const res = await client.callTool("list_agents", deviceId ? { device_id: deviceId } : {});
        if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        else stdout.write(formatAgents(res.data, style));
        return EXIT_OK;
      }

      case "projects": {
        const deviceId = await resolver.resolveDevice(lastVal(parsed, "device") ?? rest[0]);
        const args: Record<string, unknown> = { ...(deviceId ? { device_id: deviceId } : {}) };
        if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
        if (parsed.booleans.has("include-archived")) args.include_archived = true;
        const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);
        if (limit !== undefined) args.limit = limit;
        const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
        if (offset !== undefined) args.offset = offset;

        const res = await client.callTool("list_projects", args);
        if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
        else stdout.write(formatProjects(res.data, style));
        return EXIT_OK;
      }

      case "sessions": {
        const sub = rest[0] ?? "list";
        if (sub === "list" || sub === "ls") {
          const rawDevs = allVals(parsed, "device");
          const resolvedDevs: string[] = [];
          for (const d of rawDevs) {
            const id = await resolver.resolveDevice(d);
            if (id) resolvedDevs.push(id);
          }
          const state = lastVal(parsed, "state");
          if (state !== undefined && !["idle", "running", "waiting", "error"].includes(state)) {
            throw new OrchesUsageError(`Invalid --state "${state}" (expected idle|running|waiting|error)`);
          }
          const args: Record<string, unknown> = {};
          if (resolvedDevs.length > 0) args.device_ids = resolvedDevs;
          if (lastVal(parsed, "agent") !== undefined) args.agent = lastVal(parsed, "agent");
          if (lastVal(parsed, "cwd") !== undefined) args.cwd = lastVal(parsed, "cwd");
          if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
          if (state !== undefined) args.state = state;
          if (lastVal(parsed, "updated-after") !== undefined) args.updated_after = lastVal(parsed, "updated-after");
          const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 100);
          if (limit !== undefined) args.limit = limit;
          const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
          if (offset !== undefined) args.offset = offset;

          const res = await client.callTool("list_sessions", args);
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(formatSessions(res.data, style));
          return EXIT_OK;
        }

        if (sub === "read") {
          const target = await resolver.resolveSessionTarget(lastVal(parsed, "device"), rest[1], rest[2]);
          const role = lastVal(parsed, "role");
          if (role !== undefined && !["all", "user", "assistant"].includes(role)) {
            throw new OrchesUsageError(`Invalid --role "${role}" (expected all|user|assistant)`);
          }
          const args: Record<string, unknown> = {
            ...(target.deviceId ? { device_id: target.deviceId } : {}),
            session_id: target.sessionId,
          };
          const maxTurns = parseIntFlag(lastVal(parsed, "max-turns"), "--max-turns", 1, 50);
          if (maxTurns !== undefined) args.max_turns = maxTurns;
          const beforeTurn = parseIntFlag(lastVal(parsed, "before-turn"), "--before-turn", 1, 1_000_000);
          if (beforeTurn !== undefined) args.before_turn_seq = beforeTurn;
          if (role !== undefined) args.role = role;
          if (parsed.booleans.has("include-thinking")) args.include_thinking = true;
          if (parsed.booleans.has("include-tool-details")) args.include_tool_details = true;
          const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 2000, 120_000);
          if (maxChars !== undefined) args.max_chars = maxChars;

          const res = await client.callTool("read_session", args);
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(formatSessionTranscript(res.data, style));
          return EXIT_OK;
        }

        if (sub === "wait") {
          const target = await resolver.resolveSessionTarget(lastVal(parsed, "device"), rest[1], rest[2]);
          const timeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 3600) ?? 25;
          const afterTurn = parseIntFlag(lastVal(parsed, "after-turn"), "--after-turn", 0, 1_000_000);
          const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 2000, 120_000);
          const waited = await waitForSessionBounded({
            client,
            ...(target.deviceId ? { deviceId: target.deviceId } : {}),
            sessionId: target.sessionId,
            totalTimeoutSeconds: timeoutSec,
            ...(afterTurn !== undefined ? { afterTurnSeq: afterTurn } : {}),
            includeThinking: parsed.booleans.has("include-thinking"),
            includeToolDetails: parsed.booleans.has("include-tool-details"),
            ...(maxChars !== undefined ? { maxChars } : {}),
            stderr,
            showProgress: isTTY && !isJson,
          });
          if (isJson) emitJson({ mode: waited.mode, tool: "wait_session", data: waited.data });
          else stdout.write(formatSessionTranscript(waited.data, style));
          return waited.data.timed_out === true && !waited.data.settled ? EXIT_ORCHES_TIMEOUT : EXIT_OK;
        }

        if (sub === "create") {
          const devFlag = lastVal(parsed, "device");
          const agentFlag = lastVal(parsed, "agent");
          let deviceArg: string | undefined = devFlag;
          let agentArg: string | undefined = agentFlag;
          if (!deviceArg && !agentArg) {
            if (rest.length >= 3) {
              deviceArg = rest[1];
              agentArg = rest[2];
            } else if (rest.length === 2) {
              // Ergonomic 1-arg form when default device is set or local mode: `orches sessions create codex`
              agentArg = rest[1];
            }
          } else if (deviceArg && !agentArg) {
            agentArg = rest[1];
          } else if (!deviceArg && agentArg) {
            deviceArg = rest[1];
          }
          if (!agentArg) {
            throw new OrchesUsageError("sessions create requires [device] <agent>");
          }
          const deviceId = await resolver.resolveDevice(deviceArg);

          let prompt = lastVal(parsed, "prompt");
          const promptFile = lastVal(parsed, "prompt-file");
          if (promptFile) {
            prompt = readFileSync(promptFile, "utf8");
          } else if (prompt === "-" || parsed.booleans.has("stdin")) {
            prompt = await readAllStdin(stdin);
          }

          const selections: Record<string, unknown> = {};
          const model = lastVal(parsed, "model");
          if (model !== undefined) selections.model = model;
          const modeVal = lastVal(parsed, "mode");
          if (modeVal !== undefined) selections.mode = modeVal;
          for (const kv of allVals(parsed, "selection")) {
            const eq = kv.indexOf("=");
            if (eq <= 0) throw new OrchesUsageError(`Invalid --selection "${kv}" (expected key=value)`);
            selections[kv.slice(0, eq)] = kv.slice(eq + 1);
          }

          const args: Record<string, unknown> = {
            ...(deviceId ? { device_id: deviceId } : {}),
            agent: agentArg,
            ...(lastVal(parsed, "cwd") !== undefined ? { cwd: lastVal(parsed, "cwd") } : {}),
            ...(lastVal(parsed, "title") !== undefined ? { title: lastVal(parsed, "title") } : {}),
            ...(prompt !== undefined ? { prompt } : {}),
            ...(Object.keys(selections).length > 0 ? { selections } : {}),
          };

          const created = await client.callTool("create_session", args);
          const createdObj = asRecord(created.data);
          const createdSessionId = String(createdObj.session_id ?? asRecord(createdObj.session).id ?? "");
          const createdDeviceId = String(createdObj.device_id ?? deviceId ?? "");

          if (parsed.booleans.has("wait") && prompt !== undefined && createdSessionId) {
            const timeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 3600) ?? 60;
            const waited = await waitForSessionBounded({
              client,
              ...(createdDeviceId ? { deviceId: createdDeviceId } : {}),
              sessionId: createdSessionId,
              totalTimeoutSeconds: timeoutSec,
              afterTurnSeq: 0,
              includeThinking: parsed.booleans.has("include-thinking"),
              includeToolDetails: parsed.booleans.has("include-tool-details"),
              stderr,
              showProgress: isTTY && !isJson,
            });
            if (isJson) {
              emitJson({
                mode: waited.mode,
                tool: "create_session",
                data: { ...createdObj, wait_result: waited.data },
              });
            } else {
              stdout.write(formatSessionTranscript(waited.data, style));
            }
            return waited.data.timed_out === true && !waited.data.settled ? EXIT_ORCHES_TIMEOUT : EXIT_OK;
          }

          if (isJson) emitJson({ mode: created.mode, tool: created.tool, data: created.data });
          else {
            stdout.write(
              `Created session ${paint.bold(createdSessionId || "(unknown)", style)}` +
                (createdDeviceId ? ` on ${paint.cyan(createdDeviceId, style)}` : "") +
                (prompt ? " (first turn started)" : "") +
                "\n",
            );
          }
          return EXIT_OK;
        }

        if (sub === "send") {
          const devFlag = lastVal(parsed, "device");
          const textFlag = lastVal(parsed, "text");
          const fromFile = lastVal(parsed, "from");
          const useStdin = parsed.booleans.has("stdin");

          let target: { deviceId?: string; sessionId: string };
          let text: string | undefined = textFlag;
          if (fromFile) {
            text = readFileSync(fromFile, "utf8");
          }

          if (text !== undefined || useStdin) {
            target = await resolver.resolveSessionTarget(devFlag, rest[1], rest[2]);
            if (useStdin) text = await readAllStdin(stdin);
          } else if (devFlag) {
            target = await resolver.resolveSessionTarget(devFlag, rest[1], undefined);
            text = rest.slice(2).join(" ");
          } else if (rest.length >= 4) {
            target = await resolver.resolveSessionTarget(undefined, rest[1], rest[2]);
            text = rest.slice(3).join(" ");
          } else if (rest.length === 3) {
            // Ergonomic 1-arg session + message: `orches sessions send <sid> "hello"`
            target = await resolver.resolveSessionTarget(undefined, rest[1], undefined);
            text = rest[2];
          } else {
            throw new OrchesUsageError("sessions send requires [device] <session_id> <text> (or --stdin / --text)");
          }

          if (text === "-") text = await readAllStdin(stdin);
          if (!text || text.trim() === "") {
            throw new OrchesUsageError("Message text cannot be empty");
          }

          const delivery = lastVal(parsed, "delivery");
          if (delivery !== undefined && !["auto", "steer", "queue"].includes(delivery)) {
            throw new OrchesUsageError(`Invalid --delivery "${delivery}" (expected auto|steer|queue)`);
          }

          // When --wait is enabled, capture current turn seq before sending so wait_session waits for the NEW turn.
          let afterTurnSeq = parseIntFlag(lastVal(parsed, "after-turn"), "--after-turn", 0, 1_000_000);
          if (parsed.booleans.has("wait") && afterTurnSeq === undefined) {
            try {
              const before = await client.callTool("read_session", {
                ...(target.deviceId ? { device_id: target.deviceId } : {}),
                session_id: target.sessionId,
                max_turns: 1,
              });
              const turns = Array.isArray(asRecord(before.data).turns)
                ? (asRecord(before.data).turns as unknown[]).map(asRecord)
                : [];
              const lastSeq = turns.length > 0 ? Number(turns[turns.length - 1]!.seq) : 0;
              afterTurnSeq = Number.isFinite(lastSeq) ? lastSeq : 0;
            } catch {
              afterTurnSeq = 0;
            }
          }

          const sent = await client.callTool("send_message", {
            ...(target.deviceId ? { device_id: target.deviceId } : {}),
            session_id: target.sessionId,
            text,
            ...(delivery ? { delivery } : {}),
          });

          if (parsed.booleans.has("wait")) {
            const timeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 3600) ?? 60;
            const waited = await waitForSessionBounded({
              client,
              ...(target.deviceId ? { deviceId: target.deviceId } : {}),
              sessionId: target.sessionId,
              totalTimeoutSeconds: timeoutSec,
              ...(afterTurnSeq !== undefined ? { afterTurnSeq } : {}),
              includeThinking: parsed.booleans.has("include-thinking"),
              includeToolDetails: parsed.booleans.has("include-tool-details"),
              stderr,
              showProgress: isTTY && !isJson,
            });
            if (isJson) {
              emitJson({
                mode: waited.mode,
                tool: "send_message",
                data: { send_result: sent.data, wait_result: waited.data },
              });
            } else {
              stdout.write(formatSessionTranscript(waited.data, style));
            }
            return waited.data.timed_out === true && !waited.data.settled ? EXIT_ORCHES_TIMEOUT : EXIT_OK;
          }

          if (isJson) emitJson({ mode: sent.mode, tool: sent.tool, data: sent.data });
          else {
            const outcome = String(asRecord(sent.data).outcome ?? "sent");
            stdout.write(`Message delivered (${outcome}) to session ${paint.bold(target.sessionId, style)}.\n`);
          }
          return EXIT_OK;
        }

        if (sub === "stop") {
          const target = await resolver.resolveSessionTarget(lastVal(parsed, "device"), rest[1], rest[2]);
          const res = await client.callTool("stop_session", {
            ...(target.deviceId ? { device_id: target.deviceId } : {}),
            session_id: target.sessionId,
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(`Stopped active turn in session ${paint.bold(target.sessionId, style)}.\n`);
          return EXIT_OK;
        }

        if (sub === "approve") {
          const devFlag = lastVal(parsed, "device");
          let target: { deviceId?: string; sessionId: string };
          let approvalId: string | undefined;
          if (devFlag) {
            target = await resolver.resolveSessionTarget(devFlag, rest[1], undefined);
            approvalId = rest[2];
          } else if (rest.length >= 4) {
            target = await resolver.resolveSessionTarget(undefined, rest[1], rest[2]);
            approvalId = rest[3];
          } else {
            target = await resolver.resolveSessionTarget(undefined, rest[1], undefined);
            approvalId = rest[2];
          }
          if (!approvalId) {
            throw new OrchesUsageError("sessions approve requires [device] <session_id> <approval_id> --action <id>");
          }
          const actionId = lastVal(parsed, "action");
          const decision = lastVal(parsed, "decision");
          if (!actionId && !decision) {
            throw new OrchesUsageError("sessions approve requires --action <action_id> (or --decision <id>)");
          }
          let answersObj: Record<string, unknown> | undefined;
          const answersRaw = lastVal(parsed, "answers");
          if (answersRaw !== undefined) {
            try {
              const parsedAns = JSON.parse(answersRaw) as unknown;
              if (!parsedAns || typeof parsedAns !== "object" || Array.isArray(parsedAns)) {
                throw new Error("must be a JSON object");
              }
              answersObj = parsedAns as Record<string, unknown>;
            } catch (err) {
              throw new OrchesUsageError(`Invalid --answers JSON: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          const res = await client.callTool("answer_approval", {
            ...(target.deviceId ? { device_id: target.deviceId } : {}),
            session_id: target.sessionId,
            approval_id: approvalId,
            ...(actionId ? { action_id: actionId } : {}),
            ...(decision ? { decision } : {}),
            ...(answersObj ? { answers: answersObj } : {}),
            ...(lastVal(parsed, "reason") !== undefined ? { reason: lastVal(parsed, "reason") } : {}),
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(`Approval ${paint.bold(approvalId, style)} answered (${actionId ?? decision}).\n`);
          return EXIT_OK;
        }

        const sug = suggestCommand(sub, ["list", "ls", "read", "wait", "create", "send", "stop", "approve"]);
        throw new OrchesUsageError(
          `Unknown sessions subcommand: ${sub}`,
          sug ? `Did you mean 'orches sessions ${sug}'?` : "Run 'orches sessions --help'.",
        );
      }

      case "files": {
        const sub = rest[0];
        if (!sub) throw new OrchesUsageError("files requires a subcommand (ls|search|read|write)");

        const devFlag = lastVal(parsed, "device");

        if (sub === "ls" || sub === "list") {
          let deviceArg: string | undefined = devFlag;
          let targetPath: string | undefined;
          if (devFlag) {
            targetPath = rest[1] ?? ".";
          } else if (rest.length >= 3) {
            deviceArg = rest[1];
            targetPath = rest[2];
          } else {
            targetPath = rest[1] ?? "~";
          }
          const deviceId = await resolver.resolveDevice(deviceArg);
          const args: Record<string, unknown> = {
            ...(deviceId ? { device_id: deviceId } : {}),
            path: targetPath,
          };
          if (parsed.booleans.has("hidden")) args.show_hidden = true;
          if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
          const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 500);
          if (limit !== undefined) args.limit = limit;
          const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
          if (offset !== undefined) args.offset = offset;

          const res = await client.callTool("list_files", args);
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(formatFilesList(res.data, style));
          return EXIT_OK;
        }

        if (sub === "search") {
          let deviceArg: string | undefined = devFlag;
          let cwd: string | undefined;
          let query: string | undefined;
          if (devFlag) {
            cwd = rest[1];
            query = rest[2];
          } else if (rest.length >= 4) {
            deviceArg = rest[1];
            cwd = rest[2];
            query = rest[3];
          } else {
            cwd = rest[1];
            query = rest[2];
          }
          if (!cwd || !query) throw new OrchesUsageError("files search requires [device] <cwd> <query>");
          const deviceId = await resolver.resolveDevice(deviceArg);
          const maxResults = parseIntFlag(lastVal(parsed, "max-results") ?? lastVal(parsed, "limit"), "--max-results", 1, 200);
          const res = await client.callTool("search_files", {
            ...(deviceId ? { device_id: deviceId } : {}),
            cwd,
            query,
            ...(maxResults !== undefined ? { max_results: maxResults } : {}),
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(formatFilesSearch(res.data, style));
          return EXIT_OK;
        }

        if (sub === "read") {
          let deviceArg: string | undefined = devFlag;
          let filePath: string | undefined;
          if (devFlag) {
            filePath = rest[1];
          } else if (rest.length >= 3) {
            deviceArg = rest[1];
            filePath = rest[2];
          } else {
            filePath = rest[1];
          }
          if (!filePath) throw new OrchesUsageError("files read requires [device] <path>");
          const deviceId = await resolver.resolveDevice(deviceArg);
          const startOffset = parseIntFlag(lastVal(parsed, "offset-bytes"), "--offset-bytes", 0, Number.MAX_SAFE_INTEGER) ?? 0;
          const chunkBytes = parseIntFlag(lastVal(parsed, "max-bytes"), "--max-bytes", 1024, 262_144);
          const readAll = parsed.booleans.has("all") || lastVal(parsed, "output") !== undefined;
          const maxTotalBytes = parseIntFlag(lastVal(parsed, "max-total-bytes"), "--max-total-bytes", 1024, 50 * 1024 * 1024) ?? 10 * 1024 * 1024;

          let offset = startOffset;
          let combined = "";
          let totalRead = 0;
          let lastPayload: Record<string, unknown> = {};
          let resMode: "cloud" | "local" | "direct" = "cloud";

          while (true) {
            const perCallMax = readAll
              ? Math.max(1024, Math.min(chunkBytes ?? 262_144, maxTotalBytes - totalRead))
              : chunkBytes;
            const res = await client.callTool("read_file", {
              ...(deviceId ? { device_id: deviceId } : {}),
              path: filePath,
              ...(offset > 0 ? { offset_bytes: offset } : {}),
              ...(perCallMax !== undefined ? { max_bytes: perCallMax } : {}),
            });
            resMode = res.mode;
            lastPayload = asRecord(res.data);
            if (lastPayload.is_binary) break;
            if (typeof lastPayload.content === "string") combined += lastPayload.content;
            const bytesRead = typeof lastPayload.bytes_read === "number" ? lastPayload.bytes_read : 0;
            totalRead += bytesRead;
            if (!readAll || lastPayload.eof === true || typeof lastPayload.next_offset_bytes !== "number" || bytesRead <= 0) {
              break;
            }
            if (totalRead >= maxTotalBytes) {
              lastPayload = { ...lastPayload, truncated: true };
              break;
            }
            offset = lastPayload.next_offset_bytes;
          }

          const finalData = readAll && !lastPayload.is_binary
            ? {
                ...lastPayload,
                offset_bytes: startOffset,
                bytes_read: totalRead,
                content: combined,
              }
            : lastPayload;

          const outFile = lastVal(parsed, "output");
          if (outFile && !finalData.is_binary) {
            mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
            writeFileSync(outFile, String(finalData.content ?? ""), "utf8");
            if (isJson) {
              emitJson({
                mode: resMode,
                tool: "read_file",
                data: { saved_to: path.resolve(outFile), bytes_read: totalRead, eof: finalData.eof },
              });
            } else {
              stdout.write(`Saved ${totalRead} bytes to ${outFile}\n`);
            }
            return EXIT_OK;
          }

          if (isJson) {
            emitJson({ mode: resMode, tool: "read_file", data: finalData });
          } else if (finalData.is_binary) {
            stdout.write(
              `Binary file (${String(finalData.size_bytes ?? "?")} bytes): ${String(finalData.path ?? filePath)}\n` +
                paint.dim(
                  `Use 'orches drive save ${String(finalData.device_id ?? deviceId ?? "<device>")} ${filePath}' to export binary files.\n`,
                  style,
                ),
            );
          } else {
            const text = String(finalData.content ?? "");
            stdout.write(text);
            if (!isRaw && text.length > 0 && !text.endsWith("\n")) stdout.write("\n");
            if (!isRaw && finalData.eof === false && typeof finalData.next_offset_bytes === "number") {
              stderr.write(
                paint.dim(
                  `[truncated at ${finalData.next_offset_bytes}/${String(finalData.size_bytes ?? "?")} bytes; pass --all or --offset-bytes ${finalData.next_offset_bytes}]\n`,
                  style,
                ),
              );
            }
          }
          return EXIT_OK;
        }

        if (sub === "write") {
          let deviceArg: string | undefined = devFlag;
          let filePath: string | undefined;
          if (devFlag) {
            filePath = rest[1];
          } else if (rest.length >= 3) {
            deviceArg = rest[1];
            filePath = rest[2];
          } else {
            filePath = rest[1];
          }
          if (!filePath) throw new OrchesUsageError("files write requires [device] <path> (--content|--from|--stdin)");
          const deviceId = await resolver.resolveDevice(deviceArg);

          const encodingRaw = lastVal(parsed, "encoding") ?? "utf8";
          if (encodingRaw !== "utf8" && encodingRaw !== "base64") {
            throw new OrchesUsageError(`Invalid --encoding "${encodingRaw}" (expected utf8|base64)`);
          }
          let content = lastVal(parsed, "content");
          const fromFile = lastVal(parsed, "from");
          if (fromFile) {
            const buf = readFileSync(fromFile);
            content = encodingRaw === "base64" ? buf.toString("base64") : buf.toString("utf8");
          } else if (parsed.booleans.has("stdin") || content === "-") {
            content = await readAllStdin(stdin);
          }
          if (content === undefined) {
            throw new OrchesUsageError("files write requires --content <text>, --from <local_file>, or --stdin");
          }

          const res = await client.callTool("write_file", {
            ...(deviceId ? { device_id: deviceId } : {}),
            path: filePath,
            content,
            ...(encodingRaw !== "utf8" ? { encoding: encodingRaw } : {}),
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else {
            const d = asRecord(res.data);
            stdout.write(`Wrote ${String(d.size_bytes ?? content.length)} bytes to ${String(d.path ?? filePath)}\n`);
          }
          return EXIT_OK;
        }

        const sug = suggestCommand(sub, ["ls", "list", "search", "read", "write"]);
        throw new OrchesUsageError(
          `Unknown files subcommand: ${sub}`,
          sug ? `Did you mean 'orches files ${sug}'?` : "Run 'orches files --help'.",
        );
      }

      case "drive": {
        const sub = rest[0] ?? "ls";
        if (sub === "ls" || sub === "list") {
          const args: Record<string, unknown> = {};
          const folder = rest[1] ?? lastVal(parsed, "folder");
          if (folder !== undefined) args.folder = folder;
          if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
          const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);
          if (limit !== undefined) args.limit = limit;
          const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
          if (offset !== undefined) args.offset = offset;

          const res = await client.callTool("list_drive_files", args);
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(formatDriveList(res.data, style));
          return EXIT_OK;
        }

        if (sub === "save") {
          const devFlag = lastVal(parsed, "device");
          let deviceArg: string | undefined = devFlag;
          let filePath: string | undefined;
          if (devFlag) {
            filePath = rest[1];
          } else if (rest.length >= 3) {
            deviceArg = rest[1];
            filePath = rest[2];
          } else {
            filePath = rest[1];
          }
          if (!filePath) throw new OrchesUsageError("drive save requires [device] <file_path>");
          const deviceId = await resolver.resolveDevice(deviceArg);
          const onConflict = lastVal(parsed, "on-conflict");
          if (onConflict !== undefined && !["rename", "replace", "fail"].includes(onConflict)) {
            throw new OrchesUsageError(`Invalid --on-conflict "${onConflict}" (expected rename|replace|fail)`);
          }
          const res = await client.callTool("save_to_drive", {
            ...(deviceId ? { device_id: deviceId } : {}),
            file_path: filePath,
            ...(lastVal(parsed, "folder") !== undefined ? { drive_folder: lastVal(parsed, "folder") } : {}),
            ...(lastVal(parsed, "filename") !== undefined ? { filename: lastVal(parsed, "filename") } : {}),
            ...(onConflict !== undefined ? { on_conflict: onConflict } : {}),
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else {
            const fileObj = asRecord(asRecord(res.data).file);
            stdout.write(`Saved to Cloud Drive: ${paint.cyan(String(fileObj.ref ?? fileObj.path ?? "(ok)"), style)}\n`);
          }
          return EXIT_OK;
        }

        throw new OrchesUsageError(`Unknown drive subcommand: ${sub} (expected ls|save)`);
      }

      case "exec": {
        const devFlag = lastVal(parsed, "device");
        let deviceArg: string | undefined = devFlag;
        let cmdStr: string;

        if (parsed.afterDoubleDash.length > 0) {
          if (!devFlag && rest.length >= 1) deviceArg = rest[0];
          cmdStr = parsed.afterDoubleDash.join(" ");
        } else if (devFlag) {
          cmdStr = rest.join(" ");
        } else if (rest.length >= 2) {
          deviceArg = rest[0];
          cmdStr = rest.slice(1).join(" ");
        } else if (rest.length === 1) {
          cmdStr = rest[0]!;
        } else {
          throw new OrchesUsageError("exec requires a command, e.g. 'orches exec <device> -- git status'");
        }

        if (!cmdStr.trim()) {
          throw new OrchesUsageError("exec command cannot be empty");
        }
        const deviceId = await resolver.resolveDevice(deviceArg);
        const timeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 120);
        const maxOut = parseIntFlag(lastVal(parsed, "max-output-chars"), "--max-output-chars", 512, 128_000);

        const res = await client.callTool("run_shell", {
          ...(deviceId ? { device_id: deviceId } : {}),
          command: cmdStr,
          ...(lastVal(parsed, "cwd") !== undefined ? { cwd: lastVal(parsed, "cwd") } : {}),
          ...(timeoutSec !== undefined ? { timeout_seconds: timeoutSec } : {}),
          ...(maxOut !== undefined ? { max_output_chars: maxOut } : {}),
          ...(lastVal(parsed, "shell") !== undefined ? { shell: lastVal(parsed, "shell") } : {}),
        });

        const payload = asRecord(res.data);
        const exitCode = typeof payload.exit_code === "number" ? payload.exit_code : 0;
        const timedOut = Boolean(payload.timed_out);

        if (isJson) {
          emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          if (parsed.booleans.has("fail-on-nonzero")) {
            return timedOut ? EXIT_ORCHES_TIMEOUT : exitCode;
          }
          return EXIT_OK;
        }

        if (typeof payload.stdout === "string" && payload.stdout.length > 0) {
          stdout.write(payload.stdout);
        }
        if (typeof payload.stderr === "string" && payload.stderr.length > 0) {
          stderr.write(payload.stderr);
        }
        if (timedOut) {
          stderr.write(`${paint.red("Command timed out.", style)}\n`);
          return EXIT_ORCHES_TIMEOUT;
        }
        return exitCode;
      }

      case "term": {
        const sub = rest[0] ?? "ls";
        const devFlag = lastVal(parsed, "device");

        if (sub === "ls" || sub === "list") {
          const deviceId = await resolver.resolveDevice(devFlag ?? rest[1]);
          const res = await client.callTool("list_terminals", deviceId ? { device_id: deviceId } : {});
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(formatTerminalsList(res.data, style));
          return EXIT_OK;
        }

        if (sub === "open") {
          const deviceId = await resolver.resolveDevice(devFlag ?? rest[1]);
          const cols = parseIntFlag(lastVal(parsed, "cols"), "--cols", 20, 400);
          const rows = parseIntFlag(lastVal(parsed, "rows"), "--rows", 10, 200);
          const waitMs = parseIntFlag(lastVal(parsed, "wait-ms"), "--wait-ms", 0, 15_000);
          const res = await client.callTool("open_terminal", {
            ...(deviceId ? { device_id: deviceId } : {}),
            ...(lastVal(parsed, "cwd") !== undefined ? { cwd: lastVal(parsed, "cwd") } : {}),
            ...(lastVal(parsed, "command") !== undefined ? { command: lastVal(parsed, "command") } : {}),
            ...(lastVal(parsed, "title") !== undefined ? { title: lastVal(parsed, "title") } : {}),
            ...(cols !== undefined ? { cols } : {}),
            ...(rows !== undefined ? { rows } : {}),
            ...(lastVal(parsed, "shell") !== undefined ? { shell: lastVal(parsed, "shell") } : {}),
            ...(waitMs !== undefined ? { wait_ms: waitMs } : {}),
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else {
            const d = asRecord(res.data);
            stdout.write(`Opened terminal ${paint.bold(String(d.terminal_id ?? ""), style)}\n`);
            if (typeof d.initial_output === "string" && d.initial_output.trim()) {
              stdout.write(`${d.initial_output}\n`);
            }
          }
          return EXIT_OK;
        }

        if (sub === "read") {
          let deviceArg: string | undefined = devFlag;
          let termId: string | undefined;
          if (devFlag) {
            termId = rest[1];
          } else if (rest.length >= 3) {
            deviceArg = rest[1];
            termId = rest[2];
          } else {
            termId = rest[1];
          }
          if (!termId) throw new OrchesUsageError("term read requires [device] <terminal_id>");
          const deviceId = await resolver.resolveDevice(deviceArg);
          const modeVal = lastVal(parsed, "mode");
          if (modeVal !== undefined && modeVal !== "screen" && modeVal !== "delta") {
            throw new OrchesUsageError(`Invalid --mode "${modeVal}" (expected screen|delta)`);
          }
          const afterSeq = parseIntFlag(lastVal(parsed, "after-seq"), "--after-seq", 0, Number.MAX_SAFE_INTEGER);
          const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 512, 64_000);
          const waitMs = parseIntFlag(lastVal(parsed, "wait-ms"), "--wait-ms", 0, 15_000);

          const res = await client.callTool("terminal_read", {
            ...(deviceId ? { device_id: deviceId } : {}),
            terminal_id: termId,
            ...(modeVal ? { mode: modeVal } : {}),
            ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
            ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
            ...(waitMs !== undefined ? { wait_ms: waitMs } : {}),
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else {
            const d = asRecord(res.data);
            const text = String(d.text ?? "");
            stdout.write(text);
            if (!isRaw && text.length > 0 && !text.endsWith("\n")) stdout.write("\n");
          }
          return EXIT_OK;
        }

        if (sub === "write") {
          let deviceArg: string | undefined = devFlag;
          let termId: string | undefined;
          let data: string | undefined;
          if (devFlag) {
            termId = rest[1];
            data = rest.slice(2).join(" ");
          } else if (rest.length >= 4) {
            deviceArg = rest[1];
            termId = rest[2];
            data = rest.slice(3).join(" ");
          } else {
            termId = rest[1];
            data = rest.slice(2).join(" ");
          }
          if (parsed.booleans.has("stdin") || data === "-") {
            data = await readAllStdin(stdin);
          }
          if (!termId) throw new OrchesUsageError("term write requires [device] <terminal_id> <data>");
          if (data === undefined) data = "";
          const deviceId = await resolver.resolveDevice(deviceArg);
          const waitMs = parseIntFlag(lastVal(parsed, "wait-ms"), "--wait-ms", 0, 15_000);
          const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 512, 64_000);
          const pressEnter = parsed.booleans.has("enter") || parsed.booleans.has("press-enter");

          const res = await client.callTool("terminal_write", {
            ...(deviceId ? { device_id: deviceId } : {}),
            terminal_id: termId,
            data,
            ...(pressEnter ? { press_enter: true } : {}),
            ...(waitMs !== undefined ? { wait_ms: waitMs } : {}),
            ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else {
            const d = asRecord(res.data);
            const delta = typeof d.delta_text === "string" && d.delta_text ? d.delta_text : String(d.text ?? "");
            if (delta) {
              stdout.write(delta);
              if (!isRaw && !delta.endsWith("\n")) stdout.write("\n");
            }
          }
          return EXIT_OK;
        }

        if (sub === "close") {
          let deviceArg: string | undefined = devFlag;
          let termId: string | undefined;
          if (devFlag) {
            termId = rest[1];
          } else if (rest.length >= 3) {
            deviceArg = rest[1];
            termId = rest[2];
          } else {
            termId = rest[1];
          }
          if (!termId) throw new OrchesUsageError("term close requires [device] <terminal_id>");
          const deviceId = await resolver.resolveDevice(deviceArg);
          const res = await client.callTool("close_terminal", {
            ...(deviceId ? { device_id: deviceId } : {}),
            terminal_id: termId,
          });
          if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
          else stdout.write(`Closed terminal ${paint.bold(termId, style)}.\n`);
          return EXIT_OK;
        }

        const sug = suggestCommand(sub, ["ls", "list", "open", "read", "write", "close"]);
        throw new OrchesUsageError(
          `Unknown term subcommand: ${sub}`,
          sug ? `Did you mean 'orches term ${sug}'?` : "Run 'orches term --help'.",
        );
      }

      default: {
        const sug = suggestCommand(command, TOP_LEVEL_COMMANDS);
        throw new OrchesUsageError(
          `Unknown command: ${command}`,
          sug ? `Did you mean 'orches ${sug}'?` : "Run 'orches --help' to see available commands.",
        );
      }
    }
  } catch (err) {
    return emitError(err, isJson, stdout, stderr, style);
  }
}

function emitError(
  err: unknown,
  isJson: boolean,
  stdout: Pick<Writable, "write">,
  stderr: Pick<Writable, "write">,
  style: FormatStyle,
): number {
  let exitCode = EXIT_ERROR;
  let code = "error";
  let message = err instanceof Error ? err.message : String(err);
  let hint: string | undefined;
  let details: Record<string, unknown> | undefined;

  if (err instanceof OrchesUsageError) {
    exitCode = err.exitCode;
    code = err.code;
    message = err.message;
    hint = err.hint;
  } else if (err instanceof OrchesClientError) {
    exitCode = err.exitCode;
    code = err.code;
    message = err.message;
    hint = err.hint;
    details = err.details;
  }

  if (isJson) {
    stdout.write(
      `${JSON.stringify({
        ok: false,
        error: {
          code,
          message,
          ...(hint ? { hint } : {}),
          ...(details ? { details } : {}),
        },
      })}\n`,
    );
  } else {
    stderr.write(`${paint.red(`Error [${code}]:`, style)} ${message}\n`);
    if (hint) stderr.write(`${paint.yellow("Hint:", style)} ${hint}\n`);
  }
  return exitCode;
}
