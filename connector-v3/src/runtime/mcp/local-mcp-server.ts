/**
 * Local MCP Server (Streamable HTTP on 127.0.0.1 + stdio bridge for external MCP clients).
 *
 * Exposes the same Agents Anywhere device-orchestration tool surface as cloud `/mcp`
 * (`list_devices`, `list_agents`, `list_projects`, `list_sessions`, `read_session`, `wait_session`,
 * `create_session`, `send_message`, `stop_session`, `answer_approval`) directly from the local `ConnectorHost`,
 * allowing both Orches (offline or online) and external MCP clients (Claude Desktop, Cursor,
 * Codex, etc.) to orchestrate this machine's agents without requiring cloud enrollment.
 *
 * Security boundaries:
 *   - Binds strictly to `127.0.0.1` (never `0.0.0.0`).
 *   - Rejects non-loopback `Host` headers (DNS-rebinding defense).
 *   - Restricts CORS to explicit local origins (`app://aa`, loopback `http://127.0.0.1:*` / `localhost:*`).
 *   - Requires constant-time Bearer token auth (`aamcp_local_...`, stored in `state.db` & `0600` `local-mcp.json`).
 *   - Dynamically enforces `allowMcp` for loopback `127.0.0.1` access (in `encrypted` mode, Cloud MCP
 *     remains strictly blocked by `DeviceGate` while loopback Local MCP is independently controlled).
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import type { SelectionValue } from "@anywhere-labs/aap";
import {
  DEFAULT_APP_CHANNEL,
  getChannelProfile,
  resolveChannel,
  type ResolveChannelOptions,
} from "../../common/channel.js";
import { resolveAliasedIdempotencyKey } from "../../common/idempotency-cache.js";
import { writeAtomicFileSync } from "../../common/paths.js";
import type { DeviceMode } from "../../contracts/timeline-types.js";
import {
  devicePlatform,
  fsList,
  fsRead,
  fsSearch,
  fsWrite,
  type FsReadResult,
} from "../device/device-ops.js";
import type { MultiAgentAapHub } from "../agents/multi-agent-aap-hub.js";
import { execCommand } from "../terminal/exec-command.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type { StateDb } from "../../storage/state-db.js";

export const LOCAL_MCP_DISCOVERY_FILE = "local-mcp.json";
export const DEFAULT_LOCAL_MCP_PORT = getChannelProfile(DEFAULT_APP_CHANNEL).defaultLocalMcpPort;

export function resolveDefaultLocalMcpPort(opts?: ResolveChannelOptions): number {
  return getChannelProfile(resolveChannel(opts)).defaultLocalMcpPort;
}
export const MCP_PROTOCOL_VERSION = "2025-06-18";

export const LOCAL_MCP_SERVER_INSTRUCTIONS =
  "Agents Anywhere Local MCP orchestrates coding agents (Claude Code, Codex, DSH, etc.), files, shell commands, and persistent interactive terminals on this machine.\n" +
  "Workflow:\n" +
  "1. Discover first: call list_devices, list_agents, and list_projects before creating sessions or running commands—never guess agent ids or working directories.\n" +
  "2. Read bounded history: use list_sessions (filter by agent/cwd/query/state; paginate with offset/limit) and read_session (defaults to 6 recent turns within 24k chars; paginate older turns with before_turn_seq; keep include_tool_details=false unless deeper debugging is needed).\n" +
  "3. Run tasks end-to-end: create_session accepts an optional prompt to create and start the first turn in one call; after create_session or send_message, call wait_session (pass after_turn_seq when continuing an existing session) to wait for completion or pending interactions instead of tight polling loops.\n" +
  "4. Respect locks & approvals: if session.read_only is true (for example read_only_reason='locked_by_other_writer'), do not call send_message—report the read-only state or start a separate session. When pending_interactions is present, inspect its actions and respond via answer_approval (using action_id and optional answers/reason).\n" +
  "5. Files & Shell: use list_files/search_files/read_file/write_file for direct file inspection or edits. Prefer run_shell for one-shot non-interactive commands (builds, tests, git, probes); use open_terminal + terminal_write + terminal_read + close_terminal when you need a persistent interactive PTY (dev servers, REPLs, SSH, TUI). Cloud Drive tools (list_drive_files/save_to_drive) require online Cloud MCP.";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_BATCH_REQUESTS = 32;

const DEFAULT_DEVICES_LIMIT = 50;
const MAX_DEVICES_LIMIT = 200;
const DEFAULT_PROJECTS_LIMIT = 50;
const MAX_PROJECTS_LIMIT = 200;
const DEFAULT_SESSIONS_LIMIT = 20;
const MAX_SESSIONS_LIMIT = 100;
const DEFAULT_FILES_LIMIT = 100;
const MAX_FILES_LIMIT = 500;
const DEFAULT_SEARCH_FILES_LIMIT = 50;
const MAX_SEARCH_FILES_LIMIT = 200;
const DEFAULT_READ_FILE_BYTES = 32_768;
const MIN_READ_FILE_BYTES = 1_024;
const MAX_READ_FILE_BYTES = 262_144;
const DEFAULT_SHELL_TIMEOUT_SECONDS = 30;
const MAX_SHELL_TIMEOUT_SECONDS = 120;
const DEFAULT_SHELL_MAX_OUTPUT_CHARS = 16_000;
const MIN_SHELL_MAX_OUTPUT_CHARS = 512;
const MAX_SHELL_MAX_OUTPUT_CHARS = 128_000;
const DEFAULT_TERMINAL_MAX_CHARS = 16_000;
const MIN_TERMINAL_MAX_CHARS = 512;
const MAX_TERMINAL_MAX_CHARS = 64_000;
const DEFAULT_TERMINAL_WAIT_MS = 600;
const MAX_TERMINAL_WAIT_MS = 15_000;
const DEFAULT_READ_SESSION_TURNS = 6;
const MAX_READ_SESSION_TURNS = 50;
const DEFAULT_READ_SESSION_MAX_CHARS = 24_000;
const MIN_READ_SESSION_MAX_CHARS = 2_000;
const MAX_READ_SESSION_MAX_CHARS = 120_000;
const DEFAULT_WAIT_TIMEOUT_SECONDS = 25;
const MAX_WAIT_TIMEOUT_SECONDS = 90;
const SUMMARY_TOOL_PREVIEW_CHARS = 320;
const DETAIL_TOOL_PREVIEW_CHARS = 4_000;
const MAX_TEXT_ITEM_CHARS = 12_000;

export interface LocalMcpDiscovery {
  v: 1;
  pid: number;
  url: string;
  token: string;
  device_id: string;
  device_name: string;
  updated_at: string;
}

export interface LocalMcpToolDefinition {
  name: string;
  description: string;
  annotations: { readOnlyHint: boolean };
  inputSchema: Record<string, unknown>;
}

export const LOCAL_MCP_TOOLS: readonly LocalMcpToolDefinition[] = [
  {
    name: "list_devices",
    description:
      "List this local Agents Anywhere device, its mode, default working directory, and enabled agents. Supports optional search/pagination.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional case-insensitive filter matching device name, id, or platform." },
        presence: { type: "string", enum: ["online", "offline"] },
        limit: { type: "integer", minimum: 1, maximum: MAX_DEVICES_LIMIT, description: "Max devices to return (default 50)." },
        offset: { type: "integer", minimum: 0, description: "Zero-based pagination offset (default 0)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_agents",
    description:
      "List enabled coding agents on this local device, including ready/auth status and whether new sessions can be created.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device_id: { type: "string", description: "Optional local device id." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_projects",
    description:
      "List registered project directories and default_cwd on this local device. Call this before create_session to choose a valid cwd without guessing.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device_id: { type: "string", description: "Optional local device id." },
        query: { type: "string", description: "Optional case-insensitive substring matching project name or cwd." },
        include_archived: { type: "boolean", description: "Include archived projects (default false)." },
        limit: { type: "integer", minimum: 1, maximum: MAX_PROJECTS_LIMIT, description: "Max projects to return (default 50)." },
        offset: { type: "integer", minimum: 0, description: "Zero-based pagination offset (default 0)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_sessions",
    description:
      "List agent sessions on this local device with filtering and pagination (sorted by updated_at descending, default limit 20). Use offset/limit to paginate instead of dumping all sessions.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device_ids: { type: "array", items: { type: "string" } },
        agent: { type: "string", description: "Filter by agent id (case-insensitive, e.g. claude, codex, dsh)." },
        cwd: { type: "string", description: "Filter by working directory substring (case-insensitive)." },
        query: { type: "string", description: "Case-insensitive keyword matching title, id, cwd, or agent." },
        state: {
          type: "string",
          enum: ["idle", "running", "waiting", "error"],
          description: "Filter by normalized session state.",
        },
        updated_after: {
          type: "string",
          description: "Only include sessions updated at or after this ISO-8601 timestamp (or epoch ms).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SESSIONS_LIMIT,
          description: "Page size (default 20, max 100).",
        },
        offset: { type: "integer", minimum: 0, description: "Zero-based offset for pagination (default 0)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_session",
    description:
      "Read a bounded, context-safe slice of a session's recent turns (default 6 turns, <=24k chars, thinking & raw tool payloads summarized). Surfaces session.read_only / read_only_reason and pending_interactions. Pass before_turn_seq to paginate older turns.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
        max_turns: {
          type: "integer",
          minimum: 1,
          maximum: MAX_READ_SESSION_TURNS,
          description: "Number of turns to return (default 6, max 50).",
        },
        before_turn_seq: {
          type: "integer",
          minimum: 1,
          description: "Paginate older turns strictly before this turn seq (use next_before_turn_seq from the previous call).",
        },
        role: {
          type: "string",
          enum: ["all", "user", "assistant"],
          description: "Filter returned turn items by role (default all).",
        },
        include_thinking: {
          type: "boolean",
          description: "Include assistant thinking traces (default false to save context).",
        },
        include_tool_details: {
          type: "boolean",
          description: "Include fuller tool inputs/outputs instead of compact summaries (default false).",
        },
        max_chars: {
          type: "integer",
          minimum: MIN_READ_SESSION_MAX_CHARS,
          maximum: MAX_READ_SESSION_MAX_CHARS,
          description: "Hard character budget for returned turn content (default 24000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wait_session",
    description:
      "Wait (bounded, up to 90s) for a running session turn to settle into idle, waiting (pending interaction), error, or read_only, then return the latest turns and pending interactions. Pass after_turn_seq when waiting right after send_message on an existing session.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: MAX_WAIT_TIMEOUT_SECONDS,
          description: `Maximum seconds to wait before returning current progress (default ${DEFAULT_WAIT_TIMEOUT_SECONDS}, max ${MAX_WAIT_TIMEOUT_SECONDS}).`,
        },
        after_turn_seq: {
          type: "integer",
          minimum: 0,
          description:
            "Optional previous turn seq; wait until a turn with seq > after_turn_seq completes (or a pending interaction/error occurs).",
        },
        include_thinking: {
          type: "boolean",
          description: "Include assistant thinking traces in returned turns (default false).",
        },
        include_tool_details: {
          type: "boolean",
          description: "Include fuller tool inputs/outputs in returned turns (default false).",
        },
        max_chars: {
          type: "integer",
          minimum: MIN_READ_SESSION_MAX_CHARS,
          maximum: MAX_READ_SESSION_MAX_CHARS,
          description: "Hard character budget for returned turn content (default 24000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_session",
    description:
      "Create a new agent session on this local device. Optionally pass prompt to start the first turn immediately, and selections (e.g. model/mode). Omit cwd to use default_cwd or a temporary scratch workspace.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        device_id: { type: "string" },
        agent: { type: "string", description: "Agent id from list_agents (e.g. claude, codex, dsh)." },
        cwd: { type: "string", description: "Optional project directory from list_projects; omit to use default_cwd or a temporary scratch directory." },
        title: { type: "string", description: "Optional concise session title." },
        prompt: { type: "string", description: "Optional first user message to start the session immediately in one call." },
        selections: {
          type: "object",
          description: 'Optional agent selection overrides (e.g. {"model": "..."}).',
        },
        idempotency_key: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional caller-supplied idempotency key so retrying an uncertain create_session never creates a duplicate session.",
        },
        client_request_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Alias for idempotency_key.",
        },
        client_msg_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Alias for idempotency_key.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description:
      "Send a user message to an agent session on this local device. Pass client_msg_id (or idempotency_key) to deduplicate retries safely. Fails if the session is read-only (e.g. locked_by_other_writer).",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["session_id", "text"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
        text: { type: "string" },
        delivery: { type: "string", enum: ["auto", "steer", "queue"] },
        client_msg_id: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional idempotency key scoped to (session_id, client_msg_id); retries with the same key return the original outcome without sending twice.",
        },
        idempotency_key: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Alias for client_msg_id.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stop_session",
    description: "Interrupt an active turn in an agent session on this local device.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "answer_approval",
    description:
      "Respond to a pending interaction/approval in an agent session on this local device. Pass action_id matching pending_interactions[].actions[].id (or decision alias), plus answers for form questions or reason for text feedback.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["session_id", "approval_id"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
        approval_id: { type: "string", description: "Pending interaction id from read_session or wait_session." },
        action_id: { type: "string", description: "Exact action id from pending_interactions[].actions[].id (recommended)." },
        decision: { type: "string", description: "Alias for action_id (e.g. allow_once, reject_once)." },
        answers: {
          type: "object",
          description: "Structured key-value answers when replying to a form/question interaction.",
        },
        reason: { type: "string", description: "Optional text input or explanation." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description:
      "List files and subdirectories in a directory on this local device, with optional filtering and pagination.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        device_id: { type: "string" },
        path: {
          type: "string",
          description: "Directory path on this device (supports ~, absolute POSIX/Windows paths, and / for Windows drives root).",
        },
        show_hidden: { type: "boolean", description: "Include dotfiles/hidden entries (default false)." },
        query: { type: "string", description: "Optional case-insensitive substring matching entry name." },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_FILES_LIMIT,
          description: `Max entries to return (default ${DEFAULT_FILES_LIMIT}, max ${MAX_FILES_LIMIT}).`,
        },
        offset: { type: "integer", minimum: 0, description: "Zero-based pagination offset (default 0)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_files",
    description:
      "Search for files and folders by name substring under a directory on this local device (skips node_modules and .git).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["cwd", "query"],
      properties: {
        device_id: { type: "string" },
        cwd: { type: "string", description: "Root directory to search under." },
        query: { type: "string", description: "Case-insensitive filename substring to match." },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SEARCH_FILES_LIMIT,
          description: `Max matches to return (default ${DEFAULT_SEARCH_FILES_LIMIT}, max ${MAX_SEARCH_FILES_LIMIT}).`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      "Read a bounded UTF-8 text slice of a file on this local device (default 32 KiB, max 256 KiB; paginate with offset_bytes). Binary files return metadata only.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        device_id: { type: "string" },
        path: { type: "string", description: "File path on this device." },
        offset_bytes: {
          type: "integer",
          minimum: 0,
          description: "Byte offset to start reading from (default 0; use next_offset_bytes to paginate).",
        },
        max_bytes: {
          type: "integer",
          minimum: MIN_READ_FILE_BYTES,
          maximum: MAX_READ_FILE_BYTES,
          description: `Max bytes to read (default ${DEFAULT_READ_FILE_BYTES}, max ${MAX_READ_FILE_BYTES}).`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description:
      "Atomically write UTF-8 text (or base64 bytes) to a file path on this local device, creating parent directories if needed.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        device_id: { type: "string" },
        path: { type: "string", description: "Target file path on this device." },
        content: { type: "string", description: "Full file content to write." },
        encoding: { type: "string", enum: ["utf8", "base64"], description: "Content encoding (default utf8)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_drive_files",
    description:
      "List folders and files in Cloud Drive (requires online Cloud MCP; offline Local MCP returns an explicit unavailable error).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Drive folder path (default '/')." },
        query: { type: "string", description: "Optional case-insensitive substring matching folder or file name." },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "save_to_drive",
    description:
      "Transfer a file from a device into Cloud Drive (requires online Cloud MCP; offline Local MCP returns an explicit unavailable error).",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["file_path"],
      properties: {
        device_id: { type: "string" },
        file_path: { type: "string", description: "Source file path on the device." },
        drive_folder: { type: "string", description: "Optional destination folder in Cloud Drive." },
        filename: { type: "string", description: "Optional destination filename in Cloud Drive." },
        on_conflict: { type: "string", enum: ["rename", "replace", "fail"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "run_shell",
    description:
      "Execute a one-shot non-interactive shell command on this local device and return stdout, stderr, exit_code, and duration_ms. Use this for builds, tests, git, probes, or short scripts; use open_terminal for interactive or long-running processes.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["command"],
      properties: {
        device_id: { type: "string" },
        command: { type: "string", description: "Shell command line to run non-interactively." },
        cwd: { type: "string", description: "Optional working directory (defaults to home directory)." },
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SHELL_TIMEOUT_SECONDS,
          description: `Timeout before killing the process tree (default ${DEFAULT_SHELL_TIMEOUT_SECONDS}, max ${MAX_SHELL_TIMEOUT_SECONDS}).`,
        },
        max_output_chars: {
          type: "integer",
          minimum: MIN_SHELL_MAX_OUTPUT_CHARS,
          maximum: MAX_SHELL_MAX_OUTPUT_CHARS,
          description: `Hard cap for combined stdout+stderr (default ${DEFAULT_SHELL_MAX_OUTPUT_CHARS}, max ${MAX_SHELL_MAX_OUTPUT_CHARS}).`,
        },
        shell: { type: "string", description: "Optional shell executable override." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_terminals",
    description: "List active and recently exited persistent terminals on this local device.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "open_terminal",
    description:
      "Create a persistent interactive PTY terminal on this local device (also visible in the Desktop Workbench). Optionally pass command to run immediately.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      properties: {
        device_id: { type: "string" },
        cwd: { type: "string", description: "Optional starting working directory." },
        command: { type: "string", description: "Optional initial command to run right after opening." },
        title: { type: "string", description: "Optional short label shown in the Workbench terminal tab." },
        cols: { type: "integer", minimum: 20, maximum: 400, description: "Terminal width in columns (default 120)." },
        rows: { type: "integer", minimum: 10, maximum: 200, description: "Terminal height in rows (default 36)." },
        shell: { type: "string", description: "Optional shell program override." },
        wait_ms: {
          type: "integer",
          minimum: 0,
          maximum: MAX_TERMINAL_WAIT_MS,
          description: `Milliseconds to wait for initial prompt/output (default ${DEFAULT_TERMINAL_WAIT_MS}).`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "terminal_read",
    description:
      "Read clean plain-text output from a persistent terminal on this local device (rendered headless screen or ANSI-stripped delta since after_seq).",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["terminal_id"],
      properties: {
        device_id: { type: "string" },
        terminal_id: { type: "string", description: "Terminal id from open_terminal or list_terminals." },
        mode: { type: "string", enum: ["screen", "delta"], description: "Return rendered plain-text screen (default) or new output since after_seq." },
        after_seq: { type: "integer", minimum: 0, description: "Sequence cursor from previous terminal_read/terminal_write." },
        max_chars: {
          type: "integer",
          minimum: MIN_TERMINAL_MAX_CHARS,
          maximum: MAX_TERMINAL_MAX_CHARS,
          description: `Max output characters to return (default ${DEFAULT_TERMINAL_MAX_CHARS}).`,
        },
        wait_ms: {
          type: "integer",
          minimum: 0,
          maximum: MAX_TERMINAL_WAIT_MS,
          description: "Optional milliseconds to wait for new output or process exit (default 0, max 15000).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "terminal_write",
    description:
      "Send text or control keystrokes (such as '\\u0003' for Ctrl-C) to a running persistent terminal, optionally pressing Enter and waiting briefly to return updated screen and delta output.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["terminal_id", "data"],
      properties: {
        device_id: { type: "string" },
        terminal_id: { type: "string" },
        data: { type: "string", description: "Characters or escape/control bytes to send." },
        press_enter: { type: "boolean", description: "Append Enter ('\\r') after data (default false)." },
        wait_ms: {
          type: "integer",
          minimum: 0,
          maximum: MAX_TERMINAL_WAIT_MS,
          description: `Milliseconds to wait for output to settle before returning (default ${DEFAULT_TERMINAL_WAIT_MS}, max ${MAX_TERMINAL_WAIT_MS}).`,
        },
        max_chars: {
          type: "integer",
          minimum: MIN_TERMINAL_MAX_CHARS,
          maximum: MAX_TERMINAL_MAX_CHARS,
          description: `Max characters for returned screen/delta (default ${DEFAULT_TERMINAL_MAX_CHARS}).`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "close_terminal",
    description: "Terminate a persistent terminal and its process tree on this local device.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["terminal_id"],
      properties: {
        device_id: { type: "string" },
        terminal_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];

export interface LocalMcpContext {
  dataDir: string;
  connectorVersion: string;
  stateDb: StateDb;
  hub: MultiAgentAapHub;
  terminals?: TerminalManager;
  getDeviceId: () => string;
  getDeviceName: () => string;
  getMode: () => DeviceMode | null;
  isMcpAllowed: () => boolean;
  getToken: () => string;
  httpCorsOrigins?: readonly string[];
  preferredPort?: number;
  onLog?: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function rpcResult(id: string | number | null, result: Record<string, unknown>): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function constantTimeTokenEquals(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed === "127.0.0.1" || trimmed === "localhost" || trimmed === "[::1]") return true;
  if (/^127\.0\.0\.1:\d+$/.test(trimmed)) return true;
  if (/^localhost:\d+$/.test(trimmed)) return true;
  if (/^\[::1\]:\d+$/.test(trimmed)) return true;
  return false;
}

function isAllowedCorsOrigin(origin: string | undefined, extraOrigins?: readonly string[]): boolean {
  if (!origin) return false;
  if (origin === "app://aa") return true;
  if (extraOrigins?.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function localMcpDiscoveryPath(dataDir: string): string {
  return path.join(dataDir, LOCAL_MCP_DISCOVERY_FILE);
}

export function readLocalMcpDiscovery(dataDir: string): LocalMcpDiscovery | null {
  try {
    const raw = JSON.parse(readFileSync(localMcpDiscoveryPath(dataDir), "utf8")) as Partial<LocalMcpDiscovery>;
    if (
      raw.v === 1 &&
      typeof raw.url === "string" &&
      raw.url.startsWith("http://127.0.0.1:") &&
      typeof raw.token === "string" &&
      raw.token.length > 0 &&
      typeof raw.device_id === "string"
    ) {
      return raw as LocalMcpDiscovery;
    }
    return null;
  } catch {
    return null;
  }
}

/** Handles one JSON-RPC 2.0 MCP message against the local ConnectorHost. */
export async function handleLocalMcpJsonRpc(
  ctx: LocalMcpContext,
  request: JsonRpcRequest,
  signal?: AbortSignal,
): Promise<JsonRpcResponse | null> {
  const reqId = request.id ?? null;
  const method = request.method;
  const params = request.params && typeof request.params === "object" ? request.params : {};

  if (typeof method !== "string" || method.length === 0) {
    return rpcError(reqId, -32600, "Invalid Request: method is required");
  }

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  if (method === "ping") {
    return rpcResult(reqId, {});
  }

  if (method === "initialize") {
    const requestedVersion =
      typeof params.protocolVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(params.protocolVersion)
        ? params.protocolVersion
        : MCP_PROTOCOL_VERSION;
    return rpcResult(reqId, {
      protocolVersion: requestedVersion,
      capabilities: { tools: {} },
      serverInfo: {
        name: "agents-anywhere-local",
        version: ctx.connectorVersion,
      },
      instructions: LOCAL_MCP_SERVER_INSTRUCTIONS,
    });
  }

  // Enforce dynamic local MCP policy (`allow_mcp`) for every operational call.
  if (!ctx.isMcpAllowed()) {
    return rpcError(reqId, -32003, "MCP access is disabled on this device");
  }

  if (method === "tools/list") {
    return rpcResult(reqId, {
      tools: LOCAL_MCP_TOOLS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        annotations: tool.annotations,
        inputSchema: tool.inputSchema,
      })),
    });
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!toolName) {
      return rpcError(reqId, -32602, "tool name is required");
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return rpcError(reqId, -32602, "arguments must be an object");
    }
    try {
      const payload = await executeLocalMcpTool(ctx, toolName, args as Record<string, unknown>, signal);
      return rpcResult(reqId, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: false,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return rpcResult(reqId, {
        content: [{ type: "text", text: message }],
        isError: true,
      });
    }
  }

  return rpcError(reqId, -32601, `method not found: ${method}`);
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeSessionState(raw: unknown): "idle" | "running" | "waiting" | "error" {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "idle";
  if (s === "running" || s === "active" || s === "streaming" || s === "busy") return "running";
  if (s === "waiting" || s === "waiting_interaction" || s === "waiting_approval" || s === "paused") return "waiting";
  if (s === "error" || s === "failed") return "error";
  return "idle";
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 40) return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}… [truncated ${omitted} chars]`;
}

function stringifyCompactValue(val: unknown, maxChars: number): string {
  if (val === undefined || val === null) return "";
  const raw = typeof val === "string" ? val : JSON.stringify(val);
  return truncateText(raw ?? "", maxChars);
}

function compactContentParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (p.type === "text" && typeof p.text === "string") chunks.push(p.text);
    else if (p.type === "snippet" && typeof p.text === "string") {
      const lang = typeof p.language === "string" ? p.language : "";
      chunks.push(`\`\`\`${lang}\n${p.text}\n\`\`\``);
    } else if (p.type === "file_ref" && typeof p.path === "string") {
      chunks.push(`[file: ${p.path}]`);
    } else if (p.type === "attachment") {
      chunks.push(`[attachment: ${String(p.name ?? p.path ?? "file")}]`);
    }
  }
  return chunks.join("\n").trim();
}

export interface SessionWriteAccess {
  readOnly: boolean;
  readOnlyReason?: string;
  availableDeliveries: Array<"queue" | "steer">;
}

/**
 * Distinguish genuine read-only / writer-locked sessions (e.g. `locked_by_other_writer` with no
 * `queue`/`steer` path available) from sessions that are merely busy running a turn
 * (`send.available === false, reason === "turn_running"`).
 */
export function inspectSessionWriteAccess(session: Record<string, unknown> | undefined): SessionWriteAccess {
  const caps =
    session?.capabilities && typeof session.capabilities === "object"
      ? (session.capabilities as Record<string, unknown>)
      : null;
  const sendCap = caps?.send && typeof caps.send === "object" ? (caps.send as Record<string, unknown>) : null;
  const queueCap = caps?.queue && typeof caps.queue === "object" ? (caps.queue as Record<string, unknown>) : null;
  const steerCap = caps?.steer && typeof caps.steer === "object" ? (caps.steer as Record<string, unknown>) : null;

  const availableDeliveries: Array<"queue" | "steer"> = [];
  if (queueCap?.available === true) availableDeliveries.push("queue");
  if (steerCap?.available === true) availableDeliveries.push("steer");

  const sendReason =
    typeof sendCap?.reason === "string" && sendCap.reason.trim().length > 0 ? sendCap.reason.trim() : undefined;
  const readOnly = sendCap?.available === false && sendReason !== "turn_running" && availableDeliveries.length === 0;
  return {
    readOnly,
    ...(readOnly && sendReason ? { readOnlyReason: sendReason } : {}),
    availableDeliveries,
  };
}

export function compactSessionHeader(session: Record<string, unknown> | undefined, deviceId: string): Record<string, unknown> | undefined {
  if (!session) return undefined;
  const agent = session.agent && typeof session.agent === "object"
    ? (session.agent as Record<string, unknown>).id ?? session.agent
    : session.agent;
  const { readOnly, readOnlyReason, availableDeliveries } = inspectSessionWriteAccess(session);

  let compactSelections: Record<string, unknown> | undefined;
  if (Array.isArray(session.selections) && session.selections.length > 0) {
    const map: Record<string, unknown> = {};
    for (const sel of session.selections) {
      if (!sel || typeof sel !== "object") continue;
      const s = sel as Record<string, unknown>;
      if (typeof s.id !== "string" || !s.id) continue;
      const val = s.kind === "multi" ? s.values : s.value;
      if (val !== undefined && val !== null) map[s.id] = val;
    }
    if (Object.keys(map).length > 0) compactSelections = map;
  }

  return {
    id: session.id,
    device_id: deviceId,
    title: session.title,
    agent,
    cwd: session.cwd ?? "",
    ...(session.branch ? { branch: session.branch } : {}),
    status: session.status ?? "idle",
    ...(typeof session.turn_count === "number" ? { turn_count: session.turn_count } : {}),
    ...(readOnly ? { read_only: true } : {}),
    ...(readOnlyReason ? { read_only_reason: readOnlyReason } : {}),
    ...(!readOnly && availableDeliveries.length > 0 ? { available_deliveries: availableDeliveries } : {}),
    ...(compactSelections ? { selections: compactSelections } : {}),
    updated_at: session.updated_at ?? session.created_at,
  };
}

export function evaluateWaitSnapshot(
  raw: Record<string, unknown>,
  afterTurnSeq: number | undefined,
): { settled: boolean; status: "idle" | "running" | "waiting" | "error" } {
  const session = raw.session && typeof raw.session === "object" ? (raw.session as Record<string, unknown>) : {};
  const status = normalizeSessionState(session.status ?? session.state);
  if (Array.isArray(raw.interactions) && raw.interactions.some((i) => i?.blocking !== false)) {
    return { settled: true, status: "waiting" };
  }
  if (status === "waiting") return { settled: true, status: "waiting" };
  if (status === "error") return { settled: true, status: "error" };
  if (inspectSessionWriteAccess(session).readOnly) {
    return { settled: true, status };
  }
  const turns = Array.isArray(raw.turns) ? (raw.turns as Record<string, unknown>[]) : [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : undefined;
  const latestTurnStatus = typeof latestTurn?.status === "string" ? latestTurn.status.toLowerCase() : "";
  const latestTurnRunning = latestTurnStatus === "running" || latestTurnStatus === "in_progress";
  const latestSeq = typeof latestTurn?.seq === "number" ? latestTurn.seq : undefined;
  if (status === "idle" && !latestTurnRunning) {
    if (afterTurnSeq === undefined) return { settled: true, status: "idle" };
    if (latestSeq !== undefined && latestSeq > afterTurnSeq) return { settled: true, status: "idle" };
    return { settled: false, status: "running" };
  }
  return { settled: false, status: "running" };
}

function armMonotonicAbort(controller: AbortController, deadlineMs: number): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    const remaining = deadlineMs - performance.now();
    if (remaining <= 0) {
      controller.abort();
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      if (controller.signal.aborted) return;
      if (performance.now() < deadlineMs) {
        schedule();
        return;
      }
      controller.abort();
    }, Math.ceil(remaining));
    timer.unref?.();
  };
  schedule();
  return () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

function compactTurnForMcp(
  turn: Record<string, unknown>,
  opts: {
    role: "all" | "user" | "assistant";
    includeThinking: boolean;
    includeToolDetails: boolean;
  },
): Record<string, unknown> {
  const rawItems = Array.isArray(turn.items) ? (turn.items as Record<string, unknown>[]) : [];
  const items: Record<string, unknown>[] = [];
  const toolCap = opts.includeToolDetails ? DETAIL_TOOL_PREVIEW_CHARS : SUMMARY_TOOL_PREVIEW_CHARS;

  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const kind = typeof item.type === "string" ? item.type : "";
    if (kind === "user") {
      if (opts.role === "assistant") continue;
      const text = compactContentParts(item.parts);
      const cmd = item.command && typeof item.command === "object"
        ? `/${String((item.command as Record<string, unknown>).name ?? "")}${
            (item.command as Record<string, unknown>).args ? ` ${String((item.command as Record<string, unknown>).args)}` : ""
          }`
        : "";
      const combined = [cmd, text].filter(Boolean).join("\n").trim();
      items.push({
        type: "user",
        text: truncateText(combined, MAX_TEXT_ITEM_CHARS),
      });
    } else if (kind === "message") {
      if (opts.role === "user") continue;
      const text = compactContentParts(item.parts);
      if (!text) continue;
      items.push({
        type: "assistant",
        text: truncateText(text, MAX_TEXT_ITEM_CHARS),
      });
    } else if (kind === "thinking") {
      if (opts.role === "user" || !opts.includeThinking) continue;
      const text = typeof item.text === "string" ? item.text : "";
      if (!text.trim()) continue;
      items.push({
        type: "thinking",
        text: truncateText(text, opts.includeToolDetails ? DETAIL_TOOL_PREVIEW_CHARS : 800),
      });
    } else if (kind === "tool") {
      if (opts.role === "user") continue;
      const compactTool: Record<string, unknown> = {
        type: "tool",
        title: item.title ?? "tool",
        kind: item.kind ?? "other",
        status: item.status ?? "completed",
      };
      if (item.input !== undefined) {
        compactTool[opts.includeToolDetails ? "input" : "input_summary"] = stringifyCompactValue(item.input, toolCap);
      }
      if (item.output !== undefined) {
        compactTool[opts.includeToolDetails ? "output" : "output_preview"] = stringifyCompactValue(item.output, toolCap);
      }
      if (Array.isArray(item.diffs) && item.diffs.length > 0) {
        compactTool.changed_files = (item.diffs as Array<{ path?: string }>)
          .map((d) => d.path)
          .filter((p): p is string => typeof p === "string")
          .slice(0, 20);
      }
      items.push(compactTool);
    } else if (kind === "notice") {
      if (opts.role === "user") continue;
      const text = typeof item.text === "string" ? item.text : typeof item.title === "string" ? item.title : "";
      if (text) {
        items.push({
          type: "notice",
          kind: item.kind ?? "info",
          text: truncateText(text, 800),
        });
      }
    }
  }

  return {
    seq: turn.seq,
    id: turn.id,
    status: turn.status,
    ...(turn.started_at ? { started_at: turn.started_at } : {}),
    ...(turn.ended_at ? { ended_at: turn.ended_at } : {}),
    items,
  };
}

function fitTurnsToBudget(
  turns: Record<string, unknown>[],
  maxChars: number,
  initialHasMore: boolean,
): {
  turns: Record<string, unknown>[];
  hasMore: boolean;
  truncated: boolean;
  charCount: number;
} {
  let kept = turns.slice();
  let truncated = false;
  let hasMore = initialHasMore;

  // Drop oldest turns first until the serialized turns fit inside `maxChars`.
  while (kept.length > 1 && JSON.stringify(kept).length > maxChars) {
    kept = kept.slice(1);
    truncated = true;
    hasMore = true;
  }

  let charCount = JSON.stringify(kept).length;
  if (kept.length === 1 && charCount > maxChars) {
    // Even a single turn exceeds the budget: trim text fields inside that turn proportionally.
    const single = { ...kept[0]! };
    const rawItems = Array.isArray(single.items) ? (single.items as Record<string, unknown>[]) : [];
    const perItemCap = Math.max(240, Math.floor((maxChars - 400) / Math.max(1, rawItems.length)));
    single.items = rawItems.map((it) => {
      const next = { ...it };
      for (const field of ["text", "input", "input_summary", "output", "output_preview"]) {
        if (typeof next[field] === "string") {
          next[field] = truncateText(next[field] as string, perItemCap);
        }
      }
      return next;
    });
    kept = [single];
    charCount = JSON.stringify(kept).length;
    truncated = true;
  }

  return { turns: kept, hasMore, truncated, charCount };
}

function assertOptionalLocalDeviceId(ctx: LocalMcpContext, rawDeviceId: unknown): string {
  const localId = ctx.getDeviceId();
  if (rawDeviceId === undefined || rawDeviceId === null || rawDeviceId === "") {
    return localId;
  }
  const requested = String(rawDeviceId);
  const machineId = ctx.stateDb.getMachineId();
  if (requested !== localId && requested !== machineId) {
    throw new Error(`device ${requested} not found on this local MCP endpoint (local device id: ${localId})`);
  }
  return localId;
}

async function executeLocalMcpTool(
  ctx: LocalMcpContext,
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const deviceId = ctx.getDeviceId();
  const deviceName = ctx.getDeviceName();

  switch (toolName) {
    case "list_devices": {
      const settings = ctx.stateDb.getSettings();
      const { agents } = await ctx.hub.getAgents({}, {});
      const mode = ctx.getMode();
      const allDevices = [
        {
          id: deviceId,
          name: deviceName,
          platform: devicePlatform(),
          presence: "online" as const,
          mode: mode ?? "local",
          is_local: true,
          default_cwd: settings.defaultCwd,
          agents: agents.map((a) => ({ id: a.id, name: a.title })),
        },
      ];
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const presenceFilter = args.presence === "online" || args.presence === "offline" ? args.presence : null;
      const filtered = allDevices.filter((d) => {
        if (presenceFilter && d.presence !== presenceFilter) return false;
        if (query) {
          const hay = `${d.id} ${d.name} ${d.platform}`.toLowerCase();
          if (!hay.includes(query)) return false;
        }
        return true;
      });
      const limit = clampInt(args.limit, DEFAULT_DEVICES_LIMIT, 1, MAX_DEVICES_LIMIT);
      const offset = clampInt(args.offset, 0, 0, 100_000);
      const page = filtered.slice(offset, offset + limit);
      const hasMore = offset + page.length < filtered.length;
      return {
        devices: page,
        total: filtered.length,
        offset,
        limit,
        has_more: hasMore,
        ...(hasMore ? { next_offset: offset + page.length } : {}),
      };
    }

    case "list_agents": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const { agents } = await ctx.hub.getAgents({}, {});
      const runtimes = ctx.hub.listRuntimeInfo();
      const rtById = new Map(runtimes.map((r) => [r.agent_id, r]));
      return {
        device_id: deviceId,
        agents: agents.map((a) => {
          const rt = rtById.get(a.id);
          return {
            id: a.id,
            name: a.title,
            status: a.status ?? rt?.status ?? "stopped",
            auth_status: a.auth?.status,
            can_create_session: a.capabilities?.create_session?.available ?? true,
            installed: true,
            enabled: true,
            ...(a.error_message ? { error_message: a.error_message } : {}),
          };
        }),
      };
    }

    case "list_projects": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const includeArchived = args.include_archived === true;
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const limit = clampInt(args.limit, DEFAULT_PROJECTS_LIMIT, 1, MAX_PROJECTS_LIMIT);
      const offset = clampInt(args.offset, 0, 0, 100_000);
      const settings = ctx.stateDb.getSettings();
      const rawProjects = ctx.stateDb.listProjects({ includeArchived });
      const filtered = rawProjects
        .filter((p) => {
          if (!query) return true;
          return `${p.name} ${p.cwd}`.toLowerCase().includes(query);
        })
        .map((p) => ({
          id: p.id,
          name: p.name,
          cwd: p.cwd,
          pinned: p.pinned,
          ...(p.archived ? { archived: true } : {}),
          updated_at: p.updated_at,
        }));
      const page = filtered.slice(offset, offset + limit);
      const hasMore = offset + page.length < filtered.length;
      return {
        device_id: deviceId,
        default_cwd: settings.defaultCwd,
        projects: page,
        total: filtered.length,
        offset,
        limit,
        has_more: hasMore,
        ...(hasMore ? { next_offset: offset + page.length } : {}),
      };
    }

    case "list_sessions": {
      const limit = clampInt(args.limit ?? args.limit_per_device, DEFAULT_SESSIONS_LIMIT, 1, MAX_SESSIONS_LIMIT);
      const offset = clampInt(args.offset, 0, 0, 100_000);
      const rawIds = args.device_ids;
      if (Array.isArray(rawIds) && rawIds.length > 0) {
        const machineId = ctx.stateDb.getMachineId();
        const matchesLocal = rawIds.some((id) => String(id) === deviceId || String(id) === machineId);
        if (!matchesLocal) {
          return { sessions: [], total: 0, offset, limit, has_more: false };
        }
      }
      const agentFilter = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : undefined;
      const cwdFilter = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
      const queryFilter = typeof args.query === "string" && args.query.trim() ? args.query.trim().toLowerCase() : undefined;
      const stateFilter =
        args.state === "idle" || args.state === "running" || args.state === "waiting" || args.state === "error"
          ? args.state
          : undefined;
      const updatedAfterMs = parseTimestampMs(args.updated_after);

      const res = await ctx.hub.getSessions(
        {
          ...(agentFilter ? { agent: agentFilter } : {}),
        },
        {},
      );
      const normalized = res.sessions
        .map((s) => {
          const raw = s as unknown as Record<string, unknown>;
          const ext = raw.ext && typeof raw.ext === "object" ? (raw.ext as Record<string, unknown>) : {};
          const agentObj = raw.agent && typeof raw.agent === "object" ? (raw.agent as Record<string, unknown>) : null;
          const agentId =
            typeof agentObj?.id === "string"
              ? agentObj.id
              : typeof raw.agent === "string"
                ? raw.agent
                : String(s.id).split(":")[0] ?? "agent";
          const cwd = typeof raw.cwd === "string" ? raw.cwd : "";
          const state = normalizeSessionState(raw.status ?? raw.state);
          const updatedAt = String(raw.updated_at ?? raw.created_at ?? "");
          return {
            id: s.id,
            title: String(raw.title ?? s.id),
            agent: agentId,
            device_id: deviceId,
            device_name: deviceName,
            cwd,
            state,
            unread: Boolean(raw.unread ?? ext["aa/unread"]),
            pinned: Boolean(raw.pinned ?? ext["aa/pinned"]),
            updated_at: updatedAt,
          };
        })
        .filter((s) => {
          if (agentFilter && s.agent.toLowerCase() !== agentFilter.toLowerCase()) return false;
          if (cwdFilter && !s.cwd.toLowerCase().includes(cwdFilter.toLowerCase())) return false;
          if (stateFilter && s.state !== stateFilter) return false;
          if (updatedAfterMs !== null) {
            const ts = parseTimestampMs(s.updated_at);
            if (ts === null || ts < updatedAfterMs) return false;
          }
          if (queryFilter) {
            const hay = `${s.title} ${s.id} ${s.cwd} ${s.agent}`.toLowerCase();
            if (!hay.includes(queryFilter)) return false;
          }
          return true;
        })
        .sort((a, b) => (parseTimestampMs(b.updated_at) ?? 0) - (parseTimestampMs(a.updated_at) ?? 0));

      const page = normalized.slice(offset, offset + limit);
      const hasMore = offset + page.length < normalized.length;
      return {
        sessions: page,
        total: normalized.length,
        offset,
        limit,
        has_more: hasMore,
        ...(hasMore ? { next_offset: offset + page.length } : {}),
      };
    }

    case "read_session": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) throw new Error("session_id is required");
      const maxTurns = clampInt(args.max_turns ?? args.limit, DEFAULT_READ_SESSION_TURNS, 1, MAX_READ_SESSION_TURNS);
      const beforeTurnSeq =
        typeof args.before_turn_seq === "number" && Number.isFinite(args.before_turn_seq) && args.before_turn_seq >= 1
          ? Math.floor(args.before_turn_seq)
          : undefined;
      const role = args.role === "user" || args.role === "assistant" ? args.role : "all";
      const includeThinking = args.include_thinking === true;
      const includeToolDetails = args.include_tool_details === true;
      const maxChars = clampInt(
        args.max_chars,
        DEFAULT_READ_SESSION_MAX_CHARS,
        MIN_READ_SESSION_MAX_CHARS,
        MAX_READ_SESSION_MAX_CHARS,
      );

      let rawTurns: Record<string, unknown>[];
      let initialHasMore = false;
      let compactSession: Record<string, unknown> | undefined;
      let pendingInteractions: unknown[] | undefined;

      if (beforeTurnSeq !== undefined) {
        const slice = await ctx.hub.getTimeline(
          { session_id: sessionId, before_turn_seq: beforeTurnSeq, max_turns: maxTurns },
          {},
        );
        rawTurns = (slice.turns ?? []) as unknown as Record<string, unknown>[];
        initialHasMore = Boolean(slice.has_more);
      } else {
        const snap = await ctx.hub.getSnapshot({ session_id: sessionId, max_turns: maxTurns }, {});
        const rawSnap = snap as unknown as Record<string, unknown>;
        compactSession = compactSessionHeader(rawSnap.session as Record<string, unknown> | undefined, deviceId);
        rawTurns = (rawSnap.turns ?? []) as Record<string, unknown>[];
        initialHasMore = Boolean(rawSnap.has_more);
        if (Array.isArray(rawSnap.interactions) && rawSnap.interactions.length > 0) {
          pendingInteractions = rawSnap.interactions;
        }
      }

      const compactedTurns = rawTurns.map((t) =>
        compactTurnForMcp(t, { role, includeThinking, includeToolDetails }),
      );
      const fitted = fitTurnsToBudget(compactedTurns, maxChars, initialHasMore);
      const oldestSeq =
        fitted.turns.length > 0 && typeof fitted.turns[0]?.seq === "number"
          ? (fitted.turns[0].seq as number)
          : undefined;

      const hints: string[] = [];
      if (compactSession?.read_only === true) {
        if (compactSession.read_only_reason === "locked_by_other_writer") {
          hints.push(
            "This session is currently locked by another active writer (read-only); do not call send_message until the lock clears.",
          );
        } else {
          hints.push("This session is currently read-only and cannot accept new messages.");
        }
      } else if (
        normalizeSessionState(compactSession?.status) === "running" &&
        Array.isArray(compactSession?.available_deliveries) &&
        compactSession.available_deliveries.length > 0
      ) {
        const modes = (compactSession.available_deliveries as string[]).map((m) => `'${m}'`).join(" or ");
        hints.push(
          `Session is currently running; call wait_session to wait for completion, or send_message with delivery=${modes}.`,
        );
      }
      if (fitted.hasMore && oldestSeq !== undefined) {
        hints.push(`More older turns exist; call read_session with before_turn_seq=${oldestSeq} to load earlier history.`);
      }
      if (!includeToolDetails) {
        hints.push("Tool payloads are summarized; pass include_tool_details=true with a smaller max_turns to inspect full output.");
      }
      if (fitted.truncated) {
        hints.push(`Response trimmed to stay within max_chars=${maxChars}.`);
      }

      return {
        device_id: deviceId,
        session_id: sessionId,
        ...(compactSession ? { session: compactSession } : {}),
        ...(pendingInteractions ? { pending_interactions: pendingInteractions } : {}),
        turns: fitted.turns,
        returned_turns: fitted.turns.length,
        has_more: fitted.hasMore,
        ...(fitted.hasMore && oldestSeq !== undefined ? { next_before_turn_seq: oldestSeq } : {}),
        truncated: fitted.truncated,
        char_count: fitted.charCount,
        max_chars: maxChars,
        ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
      };
    }

    case "wait_session": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) throw new Error("session_id is required");
      const timeoutSeconds = clampInt(args.timeout_seconds, DEFAULT_WAIT_TIMEOUT_SECONDS, 1, MAX_WAIT_TIMEOUT_SECONDS);
      const afterTurnSeq =
        typeof args.after_turn_seq === "number" && Number.isFinite(args.after_turn_seq) && args.after_turn_seq >= 0
          ? Math.floor(args.after_turn_seq)
          : undefined;
      const includeThinking = args.include_thinking === true;
      const includeToolDetails = args.include_tool_details === true;
      const maxChars = clampInt(
        args.max_chars,
        DEFAULT_READ_SESSION_MAX_CHARS,
        MIN_READ_SESSION_MAX_CHARS,
        MAX_READ_SESSION_MAX_CHARS,
      );

      const startedAt = performance.now();
      const deadlineMs = startedAt + timeoutSeconds * 1000;
      const ac = new AbortController();
      const onCallerAbort = () => ac.abort();
      if (signal?.aborted) ac.abort();
      else signal?.addEventListener("abort", onCallerAbort, { once: true });
      const clearDeadline = armMonotonicAbort(ac, deadlineMs);

      let latestSession: Record<string, unknown> | undefined;
      let latestTurns: Record<string, unknown>[] = [];
      let latestInteractions: unknown[] = [];
      let latestHasMore = false;
      let settled = false;
      let status: "idle" | "running" | "waiting" | "error" = "running";

      try {
        for await (const ev of ctx.hub.watchSession({ session_id: sessionId, max_turns: 3 }, { signal: ac.signal })) {
          const rawEv = ev as unknown as Record<string, unknown>;
          if (rawEv.type === "snapshot" && rawEv.snapshot && typeof rawEv.snapshot === "object") {
            const snap = rawEv.snapshot as Record<string, unknown>;
            latestSession = snap.session as Record<string, unknown> | undefined;
            latestTurns = Array.isArray(snap.turns) ? (snap.turns as Record<string, unknown>[]) : [];
            latestInteractions = Array.isArray(snap.interactions) ? snap.interactions : [];
            latestHasMore = Boolean(snap.has_more);
          } else if (rawEv.type === "session_upsert" && rawEv.session && typeof rawEv.session === "object") {
            latestSession = rawEv.session as Record<string, unknown>;
          } else if (rawEv.type === "interactions_upsert" && Array.isArray(rawEv.interactions)) {
            latestInteractions = rawEv.interactions;
          } else if (rawEv.type === "turn_upsert" && rawEv.turn && typeof rawEv.turn === "object") {
            const turn = rawEv.turn as Record<string, unknown>;
            const idx = latestTurns.findIndex((t) => t.id === turn.id || (typeof turn.seq === "number" && t.seq === turn.seq));
            if (idx >= 0) latestTurns[idx] = turn;
            else latestTurns = [...latestTurns, turn].slice(-3);
          }
          const check = evaluateWaitSnapshot(
            {
              session: latestSession,
              turns: latestTurns,
              interactions: latestInteractions,
            },
            afterTurnSeq,
          );
          settled = check.settled;
          status = check.status;
          if (settled) {
            ac.abort();
            break;
          }
        }
      } catch (err) {
        if (!ac.signal.aborted) throw err;
      } finally {
        clearDeadline();
        signal?.removeEventListener("abort", onCallerAbort);
      }

      // Fetch one clean final snapshot so turn items & interactions are complete.
      try {
        const finalSnap = (await ctx.hub.getSnapshot({ session_id: sessionId, max_turns: 3 }, {})) as unknown as Record<
          string,
          unknown
        >;
        latestSession = (finalSnap.session as Record<string, unknown> | undefined) ?? latestSession;
        latestTurns = Array.isArray(finalSnap.turns) ? (finalSnap.turns as Record<string, unknown>[]) : latestTurns;
        latestInteractions = Array.isArray(finalSnap.interactions) ? finalSnap.interactions : latestInteractions;
        latestHasMore = Boolean(finalSnap.has_more);
        const recheck = evaluateWaitSnapshot(finalSnap, afterTurnSeq);
        settled = recheck.settled;
        status = recheck.status;
      } catch {
        // Keep the latest state captured from the watch stream.
      }

      const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
      const compactSession = compactSessionHeader(latestSession, deviceId);
      const compactedTurns = latestTurns.map((t) =>
        compactTurnForMcp(t, { role: "all", includeThinking, includeToolDetails }),
      );
      const fitted = fitTurnsToBudget(compactedTurns, maxChars, latestHasMore);
      const oldestSeq =
        fitted.turns.length > 0 && typeof fitted.turns[0]?.seq === "number"
          ? (fitted.turns[0].seq as number)
          : undefined;
      const latestSeq =
        fitted.turns.length > 0 && typeof fitted.turns[fitted.turns.length - 1]?.seq === "number"
          ? (fitted.turns[fitted.turns.length - 1]!.seq as number)
          : undefined;
      const timedOut = !settled;

      const hints: string[] = [];
      if (timedOut) {
        hints.push(
          "Session is still running; call wait_session again to continue waiting or stop_session to interrupt.",
        );
      } else if (status === "waiting" && latestInteractions.length > 0) {
        hints.push(
          "Session is waiting for user interaction; inspect pending_interactions and call answer_approval if authorized.",
        );
      } else if (compactSession?.read_only === true) {
        hints.push(
          compactSession.read_only_reason === "locked_by_other_writer"
            ? "This session is currently locked by another active writer (read-only); do not call send_message until the lock clears."
            : "This session is currently read-only and cannot accept new messages.",
        );
      }
      if (!includeToolDetails) {
        hints.push("Tool payloads are summarized; pass include_tool_details=true to inspect full output.");
      }

      return {
        device_id: deviceId,
        session_id: sessionId,
        status,
        settled,
        timed_out: timedOut,
        elapsed_ms: elapsedMs,
        ...(latestSeq !== undefined ? { latest_turn_seq: latestSeq } : {}),
        ...(compactSession ? { session: compactSession } : {}),
        ...(latestInteractions.length > 0 ? { pending_interactions: latestInteractions } : {}),
        turns: fitted.turns,
        returned_turns: fitted.turns.length,
        has_more: fitted.hasMore,
        ...(fitted.hasMore && oldestSeq !== undefined ? { next_before_turn_seq: oldestSeq } : {}),
        truncated: fitted.truncated,
        char_count: fitted.charCount,
        max_chars: maxChars,
        ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
      };
    }

    case "create_session": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const agent = typeof args.agent === "string" ? args.agent.trim() : "";
      if (!agent) throw new Error("agent is required");
      const cwd =
        typeof args.cwd === "string" && args.cwd.trim()
          ? args.cwd.trim()
          : ctx.stateDb.getSettings().defaultCwd ?? undefined;
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const prompt = typeof args.prompt === "string" && args.prompt.trim() ? args.prompt : undefined;
      const selections =
        args.selections && typeof args.selections === "object" && !Array.isArray(args.selections)
          ? (args.selections as Record<string, SelectionValue>)
          : undefined;
      const idempotencyKey =
        resolveAliasedIdempotencyKey([
          ["idempotency_key", args.idempotency_key],
          ["client_request_id", args.client_request_id],
          ["client_msg_id", args.client_msg_id],
        ]) ?? `mcp_${randomBytes(12).toString("hex")}`;
      const { response: created, deduplicated } = await ctx.hub.createSessionWithDedup(
        {
          agent,
          ...(cwd ? { cwd } : {}),
          ...(title ? { title } : {}),
          ...(selections ? { selections } : {}),
          ...(prompt
            ? {
                initial_send: {
                  client_msg_id: `${idempotencyKey}:init`,
                  parts: [{ type: "text", text: prompt }],
                },
              }
            : {}),
          client_request_id: idempotencyKey,
        },
        {},
      );
      let session = created.session;
      if (!deduplicated && title && session.title !== title) {
        try {
          const renamed = await ctx.hub.renameSession({ session_id: session.id, title }, {});
          session = renamed.session;
        } catch {
          // Best-effort title; session was already created.
        }
      }
      return {
        device_id: deviceId,
        session_id: session.id,
        id: session.id,
        idempotency_key: idempotencyKey,
        ...(deduplicated ? { deduplicated: true } : {}),
        session: compactSessionHeader(session as unknown as Record<string, unknown>, deviceId),
        ...(created.send_result ? { send_result: created.send_result } : {}),
      };
    }

    case "send_message": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) throw new Error("session_id is required");
      const text = typeof args.text === "string" ? args.text : "";
      if (!text) throw new Error("text is required");
      const delivery =
        args.delivery === "auto" || args.delivery === "steer" || args.delivery === "queue"
          ? args.delivery
          : undefined;
      const clientMsgId =
        resolveAliasedIdempotencyKey([
          ["client_msg_id", args.client_msg_id],
          ["idempotency_key", args.idempotency_key],
        ]) ?? `mcp_${randomBytes(12).toString("hex")}`;
      const { result: res, deduplicated } = await ctx.hub.sendWithDedup(
        {
          session_id: sessionId,
          client_msg_id: clientMsgId,
          parts: [{ type: "text", text }],
          ...(delivery ? { delivery } : {}),
        },
        {},
      );
      return {
        device_id: deviceId,
        session_id: sessionId,
        client_msg_id: clientMsgId,
        ...(deduplicated ? { deduplicated: true } : {}),
        ...res,
      };
    }

    case "stop_session": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) throw new Error("session_id is required");
      const res = await ctx.hub.interrupt({ session_id: sessionId }, {});
      return {
        device_id: deviceId,
        session_id: sessionId,
        ...res,
      };
    }

    case "answer_approval": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      const approvalId = typeof args.approval_id === "string" ? args.approval_id.trim() : "";
      const actionId =
        typeof args.action_id === "string" && args.action_id.trim()
          ? args.action_id.trim()
          : typeof args.decision === "string"
            ? args.decision.trim()
            : "";
      if (!sessionId) throw new Error("session_id is required");
      if (!approvalId) throw new Error("approval_id is required");
      if (!actionId) throw new Error("action_id (or decision) is required");
      const answers =
        args.answers && typeof args.answers === "object" && !Array.isArray(args.answers)
          ? (args.answers as Record<string, unknown>)
          : undefined;
      const reason = typeof args.reason === "string" ? args.reason : undefined;
      const inputVal = answers !== undefined ? answers : reason;
      const res = await ctx.hub.interact(
        {
          session_id: sessionId,
          interaction_id: approvalId,
          action_id: actionId,
          ...(inputVal !== undefined ? { input: inputVal } : {}),
        },
        {},
      );
      return {
        device_id: deviceId,
        session_id: sessionId,
        ...res,
      };
    }

    case "list_files": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const dirPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!dirPath) throw new Error("path is required");
      const showHidden = args.show_hidden === true;
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const limit = clampInt(args.limit, DEFAULT_FILES_LIMIT, 1, MAX_FILES_LIMIT);
      const offset = clampInt(args.offset, 0, 0, 100_000);
      const listed = await fsList(dirPath, { showHidden });
      const filtered = query
        ? listed.entries.filter((e) => e.name.toLowerCase().includes(query))
        : listed.entries;
      const page = filtered.slice(offset, offset + limit);
      const hasMore = offset + page.length < filtered.length;
      return {
        device_id: deviceId,
        path: listed.path,
        parent: listed.parent,
        entries: page,
        total: filtered.length,
        offset,
        limit,
        has_more: hasMore,
        ...(hasMore ? { next_offset: offset + page.length } : {}),
        source_truncated: listed.truncated,
      };
    }

    case "search_files": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const cwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!cwd) throw new Error("cwd is required");
      if (!query) throw new Error("query is required");
      const maxResults = clampInt(args.max_results, DEFAULT_SEARCH_FILES_LIMIT, 1, MAX_SEARCH_FILES_LIMIT);
      const searched = await fsSearch(cwd, query, { maxResults });
      return {
        device_id: deviceId,
        root: searched.root,
        entries: searched.entries,
        truncated: searched.truncated,
      };
    }

    case "read_file": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const filePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!filePath) throw new Error("path is required");
      const offsetBytes = clampInt(args.offset_bytes, 0, 0, 1_000_000_000);
      const maxBytes = clampInt(args.max_bytes, DEFAULT_READ_FILE_BYTES, MIN_READ_FILE_BYTES, MAX_READ_FILE_BYTES);
      const readRes = await fsRead(filePath, maxBytes, offsetBytes);
      return formatLocalReadFile(deviceId, readRes);
    }

    case "write_file": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const filePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!filePath) throw new Error("path is required");
      if (typeof args.content !== "string") throw new Error("content must be a string");
      const encoding = args.encoding === "base64" ? "base64" : "utf8";
      const written = await fsWrite(filePath, args.content, encoding);
      return {
        device_id: deviceId,
        ...written,
      };
    }

    case "list_drive_files": {
      throw new Error("Cloud Drive is only available via online Cloud MCP (this is the offline Local MCP server).");
    }

    case "save_to_drive": {
      throw new Error("Cloud Drive transfer is only available via online Cloud MCP (this is the offline Local MCP server).");
    }

    case "run_shell": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) throw new Error("command is required");
      const timeoutSeconds = clampInt(args.timeout_seconds, DEFAULT_SHELL_TIMEOUT_SECONDS, 1, MAX_SHELL_TIMEOUT_SECONDS);
      const maxOutputChars = clampInt(
        args.max_output_chars,
        DEFAULT_SHELL_MAX_OUTPUT_CHARS,
        MIN_SHELL_MAX_OUTPUT_CHARS,
        MAX_SHELL_MAX_OUTPUT_CHARS,
      );
      const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
      const shell = typeof args.shell === "string" && args.shell.trim() ? args.shell.trim() : undefined;
      const res = await execCommand({
        command,
        ...(cwd ? { cwd } : {}),
        ...(shell ? { shell } : {}),
        timeoutMs: timeoutSeconds * 1000,
        maxOutputChars,
        ...(signal ? { signal } : {}),
      });
      return {
        device_id: deviceId,
        ...res,
      };
    }

    case "list_terminals": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      if (!ctx.terminals) throw new Error("Terminal manager is unavailable on this local host");
      return {
        device_id: deviceId,
        terminals: ctx.terminals.list(),
      };
    }

    case "open_terminal": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      if (!ctx.terminals) throw new Error("Terminal manager is unavailable on this local host");
      const cols = clampInt(args.cols, 120, 20, 400);
      const rows = clampInt(args.rows, 36, 10, 200);
      const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
      const title = typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 120) : undefined;
      const shell = typeof args.shell === "string" && args.shell.trim() ? args.shell.trim() : undefined;
      const command = typeof args.command === "string" && args.command.trim() ? args.command.trim() : undefined;
      const waitMs = clampInt(args.wait_ms, DEFAULT_TERMINAL_WAIT_MS, 0, MAX_TERMINAL_WAIT_MS);
      const created = await ctx.terminals.create({
        cols,
        rows,
        owner: "user",
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        ...(shell ? { shell } : {}),
      });
      let initialOutput: Record<string, unknown> | undefined;
      if (command) {
        initialOutput = (await ctx.terminals.writeInput(created.id, {
          data: command,
          pressEnter: true,
          waitMs,
          maxChars: DEFAULT_TERMINAL_MAX_CHARS,
          ...(signal ? { signal } : {}),
        })) as unknown as Record<string, unknown>;
      } else if (waitMs > 0) {
        initialOutput = (await ctx.terminals.readOutput(created.id, {
          mode: "screen",
          waitMs: Math.min(waitMs, 1_000),
          maxChars: DEFAULT_TERMINAL_MAX_CHARS,
          ...(signal ? { signal } : {}),
        })) as unknown as Record<string, unknown>;
      }
      return {
        device_id: deviceId,
        terminal_id: created.id,
        terminal: created,
        ...(initialOutput ? { initial_output: initialOutput } : {}),
      };
    }

    case "terminal_read": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      if (!ctx.terminals) throw new Error("Terminal manager is unavailable on this local host");
      const terminalId = typeof args.terminal_id === "string" ? args.terminal_id.trim() : "";
      if (!terminalId) throw new Error("terminal_id is required");
      const mode = args.mode === "delta" ? "delta" : "screen";
      const afterSeq =
        typeof args.after_seq === "number" && Number.isFinite(args.after_seq) && args.after_seq >= 0
          ? Math.floor(args.after_seq)
          : undefined;
      const maxChars = clampInt(args.max_chars, DEFAULT_TERMINAL_MAX_CHARS, MIN_TERMINAL_MAX_CHARS, MAX_TERMINAL_MAX_CHARS);
      const waitMs = clampInt(args.wait_ms, 0, 0, MAX_TERMINAL_WAIT_MS);
      const res = await ctx.terminals.readOutput(terminalId, {
        mode,
        ...(afterSeq !== undefined ? { afterSeq } : {}),
        maxChars,
        waitMs,
        ...(signal ? { signal } : {}),
      });
      return {
        device_id: deviceId,
        ...res,
      };
    }

    case "terminal_write": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      if (!ctx.terminals) throw new Error("Terminal manager is unavailable on this local host");
      const terminalId = typeof args.terminal_id === "string" ? args.terminal_id.trim() : "";
      if (!terminalId) throw new Error("terminal_id is required");
      if (typeof args.data !== "string") throw new Error("data must be a string");
      const pressEnter = args.press_enter === true;
      const waitMs = clampInt(args.wait_ms, DEFAULT_TERMINAL_WAIT_MS, 0, MAX_TERMINAL_WAIT_MS);
      const maxChars = clampInt(args.max_chars, DEFAULT_TERMINAL_MAX_CHARS, MIN_TERMINAL_MAX_CHARS, MAX_TERMINAL_MAX_CHARS);
      const res = await ctx.terminals.writeInput(terminalId, {
        data: args.data,
        pressEnter,
        waitMs,
        maxChars,
        ...(signal ? { signal } : {}),
      });
      return {
        device_id: deviceId,
        ...res,
      };
    }

    case "close_terminal": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      if (!ctx.terminals) throw new Error("Terminal manager is unavailable on this local host");
      const terminalId = typeof args.terminal_id === "string" ? args.terminal_id.trim() : "";
      if (!terminalId) throw new Error("terminal_id is required");
      await ctx.terminals.close(terminalId);
      return {
        device_id: deviceId,
        terminal_id: terminalId,
        closed: true,
      };
    }

    default:
      throw new Error(`unknown MCP tool: ${toolName}`);
  }
}

function formatLocalReadFile(deviceId: string, raw: FsReadResult): Record<string, unknown> {
  let encoding: "utf8" | "binary" = raw.encoding === "utf8" ? "utf8" : "binary";
  let content = raw.content;
  let isBinary = false;

  if (raw.encoding === "base64") {
    const decoded = Buffer.from(raw.content, "base64");
    if (decoded.includes(0)) {
      isBinary = true;
    } else if (raw.offset_bytes > 0) {
      content = decoded.toString("utf8");
      encoding = "utf8";
    } else {
      isBinary = true;
    }
  }

  if (isBinary) {
    return {
      device_id: deviceId,
      path: raw.path,
      encoding: "binary",
      is_binary: true,
      content: "",
      size_bytes: raw.size_bytes,
      offset_bytes: raw.offset_bytes,
      bytes_read: 0,
      eof: true,
      truncated: false,
      mtime: raw.mtime,
      hint: "Binary file; raw bytes are omitted to protect context. Use save_to_drive (via online Cloud MCP) to transfer binary files.",
    };
  }

  const nextOffset = raw.offset_bytes + raw.bytes_read;
  return {
    device_id: deviceId,
    path: raw.path,
    encoding,
    is_binary: false,
    content,
    size_bytes: raw.size_bytes,
    offset_bytes: raw.offset_bytes,
    bytes_read: raw.bytes_read,
    eof: raw.eof,
    truncated: raw.truncated,
    mtime: raw.mtime,
    ...(!raw.eof
      ? {
          next_offset_bytes: nextOffset,
          hint: `More content follows; call read_file with offset_bytes=${nextOffset} to read the next chunk.`,
        }
      : {}),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listenOnPort(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address() as AddressInfo | null;
      resolve(addr?.port ?? port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/** Loopback-only Streamable HTTP MCP server hosted inside `ConnectorHost`. */
export class LocalMcpHttpServer {
  readonly #ctx: LocalMcpContext;
  #server: http.Server | null = null;
  #url: string | null = null;
  #started = false;

  constructor(ctx: LocalMcpContext) {
    this.#ctx = ctx;
  }

  get isRunning(): boolean {
    return this.#started && this.#server !== null;
  }

  get url(): string | null {
    return this.#url;
  }

  async start(): Promise<string> {
    if (this.#started && this.#url) {
      this.refreshDiscovery();
      return this.#url;
    }

    const server = http.createServer((req, res) => {
      void this.#handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rpcError(null, -32603, err instanceof Error ? err.message : String(err))));
        }
      });
    });

    const preferred = this.#ctx.preferredPort ?? 0;
    let boundPort: number;
    try {
      boundPort = await listenOnPort(server, preferred);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (preferred !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
        boundPort = await listenOnPort(server, 0);
      } else {
        throw err;
      }
    }

    this.#server = server;
    this.#url = `http://127.0.0.1:${boundPort}/mcp`;
    this.#started = true;
    this.refreshDiscovery();
    this.#ctx.onLog?.("info", "local MCP server listening", { url: this.#url });
    return this.#url;
  }

  refreshDiscovery(): void {
    if (!this.#started || !this.#url) return;
    const payload: LocalMcpDiscovery = {
      v: 1,
      pid: process.pid,
      url: this.#url,
      token: this.#ctx.getToken(),
      device_id: this.#ctx.getDeviceId(),
      device_name: this.#ctx.getDeviceName(),
      updated_at: new Date().toISOString(),
    };
    try {
      writeAtomicFileSync(localMcpDiscoveryPath(this.#ctx.dataDir), `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    } catch (err) {
      this.#ctx.onLog?.("warn", `failed to write ${LOCAL_MCP_DISCOVERY_FILE}: ${String(err)}`);
    }
  }

  async stop(): Promise<void> {
    const server = this.#server;
    const prevUrl = this.#url;
    this.#server = null;
    this.#url = null;
    this.#started = false;

    this.#removeDiscoveryIfOwned(prevUrl);

    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  #removeDiscoveryIfOwned(prevUrl: string | null): void {
    const existing = readLocalMcpDiscovery(this.#ctx.dataDir);
    if (!existing) return;
    if (existing.pid !== process.pid && (!prevUrl || existing.url !== prevUrl)) return;
    try {
      unlinkSync(localMcpDiscoveryPath(this.#ctx.dataDir));
    } catch {
      // already removed
    }
  }

  #applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && isAllowedCorsOrigin(origin, this.#ctx.httpCorsOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
      res.setHeader("Access-Control-Max-Age", "600");
    }
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. DNS-rebinding defense: only accept loopback Host headers.
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32003, "Forbidden Host header")));
      return;
    }

    this.#applyCors(req, res);

    // 2. CORS preflight.
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath !== "/mcp" && urlPath !== "/mcp/") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, OPTIONS" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }

    // 3. Bearer token authentication.
    const authHeader = req.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const expectedToken = this.#ctx.getToken();
    if (!match || !expectedToken || !constantTimeTokenEquals(match[1]!.trim(), expectedToken)) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="agents-anywhere-local-mcp"',
      });
      res.end(JSON.stringify(rpcError(null, -32001, "Unauthorized: valid Bearer token required")));
      return;
    }

    // 4. Parse JSON-RPC body.
    let rawBody: string;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32700, err instanceof Error ? err.message : "Failed to read body")));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32700, "Parse error: invalid JSON")));
      return;
    }

    // Support both single JSON-RPC request and bounded batch array, aborting in-flight work if client disconnects.
    const reqAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) reqAbort.abort();
    };
    res.on("close", onClose);
    try {
      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rpcError(null, -32600, "Invalid Request: empty batch")));
          return;
        }
        if (parsed.length > MAX_BATCH_REQUESTS) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(
              rpcError(null, -32600, `Invalid Request: batch exceeds max size ${MAX_BATCH_REQUESTS}`),
            ),
          );
          return;
        }
        const replies: JsonRpcResponse[] = [];
        for (const item of parsed) {
          if (reqAbort.signal.aborted) return;
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            replies.push(rpcError(null, -32600, "Invalid Request"));
            continue;
          }
          const reply = await handleLocalMcpJsonRpc(
            this.#ctx,
            item as JsonRpcRequest,
            reqAbort.signal,
          );
          if (reply !== null) replies.push(reply);
        }
        if (reqAbort.signal.aborted || res.writableEnded) return;
        if (replies.length === 0) {
          res.writeHead(202);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(replies));
        return;
      }

      if (!parsed || typeof parsed !== "object") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rpcError(null, -32600, "Invalid Request")));
        return;
      }

      const reply = await handleLocalMcpJsonRpc(
        this.#ctx,
        parsed as JsonRpcRequest,
        reqAbort.signal,
      );
      if (reqAbort.signal.aborted || res.writableEnded) return;
      if (reply === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(reply));
    } finally {
      res.off("close", onClose);
    }
  }
}

export interface StdioMcpBridgeOptions {
  dataDir: string;
  connectorVersion: string;
  stdin: Readable;
  stdout: Pick<Writable, "write">;
  stderr?: Pick<Writable, "write">;
  fetchImpl?: typeof fetch;
}

/**
 * Stdio MCP bridge (`anywhere-cli mcp serve`) for external MCP clients (Claude Desktop, Cursor, Codex).
 * Reads newline-delimited JSON-RPC 2.0 on `stdin`, handles handshake/ping locally, and forwards
 * `tools/list` + `tools/call` dynamically to the running local Connector's `local-mcp.json` endpoint.
 */
export async function runStdioMcpBridge(options: StdioMcpBridgeOptions): Promise<void> {
  const fetcher = options.fetchImpl ?? globalThis.fetch;
  const writeLine = (msg: JsonRpcResponse) => {
    options.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const forwardToLocalHttp = async (request: JsonRpcRequest): Promise<JsonRpcResponse> => {
    const reqId = request.id ?? null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const discovery = readLocalMcpDiscovery(options.dataDir);
      if (!discovery) {
        return rpcError(
          reqId,
          -32003,
          "Agents Anywhere Connector is not running or local MCP is disabled. Start Agents Anywhere and enable MCP.",
        );
      }
      try {
        const res = await fetcher(discovery.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${discovery.token}`,
            "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
          },
          body: JSON.stringify(request),
        });
        if (res.status === 401 && attempt === 0) {
          // Token may have rotated; re-read discovery file once.
          continue;
        }
        const text = await res.text();
        try {
          const parsed = JSON.parse(text) as JsonRpcResponse;
          if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
            return { ...parsed, id: reqId };
          }
        } catch {
          // fall through
        }
        return rpcError(reqId, -32603, `Local MCP server returned HTTP ${res.status}: ${text.slice(0, 200)}`);
      } catch (err) {
        if (attempt === 0) continue;
        return rpcError(
          reqId,
          -32003,
          `Failed to reach local Agents Anywhere MCP server (${err instanceof Error ? err.message : String(err)}). Ensure Agents Anywhere is running and MCP is enabled.`,
        );
      }
    }
    return rpcError(reqId, -32003, "Local Agents Anywhere MCP server is unreachable");
  };

  const rl = readline.createInterface({
    input: options.stdin,
    crlfDelay: Infinity,
  });

  // Process lines sequentially so responses never interleave out of order or race teardown.
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeLine(rpcError(null, -32700, "Parse error: invalid JSON"));
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeLine(rpcError(null, -32600, "Invalid Request"));
      continue;
    }

    const request = parsed as JsonRpcRequest;
    const reqId = request.id ?? null;
    const method = request.method;

    if (typeof method !== "string" || method.length === 0) {
      writeLine(rpcError(reqId, -32600, "Invalid Request: method is required"));
      continue;
    }

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      continue;
    }

    if (method === "ping") {
      writeLine(rpcResult(reqId, {}));
      continue;
    }

    if (method === "initialize") {
      const requestedVersion =
        request.params &&
        typeof request.params.protocolVersion === "string" &&
        SUPPORTED_PROTOCOL_VERSIONS.has(request.params.protocolVersion)
          ? request.params.protocolVersion
          : MCP_PROTOCOL_VERSION;
      writeLine(
        rpcResult(reqId, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: "agents-anywhere-local",
            version: options.connectorVersion,
          },
        }),
      );
      continue;
    }

    const reply = await forwardToLocalHttp(request);
    writeLine(reply);
  }
}
