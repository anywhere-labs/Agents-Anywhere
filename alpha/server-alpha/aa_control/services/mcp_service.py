"""Cloud Streamable HTTP MCP service (`/mcp`), OAuth client registration/consent/grants,
and tool routing (`devices`, `projects`, `sessions`, `files`, `drive`, `shell`, `terminals`).

Invariants:
- Encrypted devices are strictly excluded from Cloud MCP grants, device listings, and calls.
- `approvals:answer` scope is never pre-selected by default on the OAuth consent screen.
- Audit logs are strictly metadata-only: never log prompts, message content, or tool outputs.
- Write tools deduplicate via in-flight + Redis TTL (`MCP_IDEMPOTENCY_TTL_SECONDS = 900`)
  idempotency keys; `wait_session` caps each call at `MAX_WAIT_TIMEOUT_SECONDS = 55`.

Gotchas:
- Preserve backward compatibility across `SUPPORTED_MCP_PROTOCOL_VERSIONS`.
- Re-authorizing `(user, client_id)` revokes earlier grants so periodic `orches` refreshes
  do not accumulate unbounded grant records.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import mimetypes
import secrets
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from aa_control.core.auth import (
    generate_opaque_token,
    hash_secret_digest,
    verify_pkce_s256,
)
from aa_control.core.config import ControlSettings
from aa_control.core.errors import (
    DeviceOfflineError,
    ForbiddenError,
    NotFoundError,
    UnauthenticatedError,
    UpstreamUnavailableError,
    ValidationError,
)
from aa_control.core.models import (
    ALL_MCP_SCOPES,
    DEFAULT_CHECKED_MCP_SCOPES,
    CompleteDriveUploadRequest,
    CreateDriveUploadRequest,
    ListSessionsRequest,
)
from aa_control.core.oauth_redirect import MAX_MCP_REDIRECT_URIS, validate_mcp_redirect_uri
from aa_control.infra.db.repositories import ControlRepository, DeviceRow, McpClientRow, McpGrantRow
from aa_control.infra.redis_store import RedisControlStore
from aa_control.infra.router_pool import (
    AAP_AGENTS_SERVICE_NAME,
    AAP_SESSIONS_SERVICE_NAME,
    DEVICE_SERVICE_NAME,
    TERMINALS_SERVICE_NAME,
    RouterPoolPort,
)
from aa_control.services.chat_service import ChatService
from aa_control.services.drive_service import DriveCaller, DriveService
from aa_control.services.fanout_service import FanoutService
from aa_control.services.mcp_group_tools import (
    MCP_GROUP_TOOL_NAMES,
    MCP_GROUP_TOOLS_CATALOG,
    execute_mcp_group_tool,
)

MCP_PROTOCOL_VERSION = "2025-06-18"
SUPPORTED_MCP_PROTOCOL_VERSIONS = frozenset({"2025-06-18", "2025-03-26", "2024-11-05"})

MCP_SERVER_INSTRUCTIONS = (
    "Agents Anywhere MCP orchestrates coding agents (Claude Code, Codex, DSH, etc.), files, Cloud Drive transfers, "
    "shell commands, and persistent interactive terminals across authorized normal-mode devices (encrypted devices are "
    "excluded by design).\n"
    "Workflow:\n"
    "1. Discover first: call list_devices, then list_agents and list_projects on the target device before creating "
    "sessions or running commands—never guess agent ids or working directories.\n"
    "2. Read bounded history: use list_sessions (filter by agent/cwd/query/state; paginate with offset/limit) and "
    "read_session (defaults to 6 recent turns within 24k chars; paginate older turns with before_turn_seq; keep "
    "include_tool_details=false unless deeper debugging is needed).\n"
    "3. Run tasks end-to-end: create_session accepts an optional prompt to create and start the first turn in one call; "
    "after create_session or send_message, call wait_session (pass after_turn_seq when continuing an existing session) "
    "to wait for completion or pending interactions instead of tight polling loops.\n"
    "4. Respect locks & approvals: if session.read_only is true (for example read_only_reason='locked_by_other_writer'), "
    "do not call send_message—report the read-only state or start a separate session. When pending_interactions is "
    "present, inspect its actions and respond via answer_approval (using action_id and optional answers/reason) only when authorized.\n"
    "5. Files, Cloud Drive & Shell: use list_files/search_files/read_file/write_file for direct file inspection or edits, "
    "and save_to_drive/list_drive_files to transfer device files (especially binaries, logs, or artifacts) to Cloud Drive "
    "and share drive:/... references. Prefer run_shell for one-shot non-interactive commands (builds, tests, git, probes); "
    "use open_terminal + terminal_write + terminal_read + close_terminal only when you need a persistent interactive PTY "
    "(dev servers, REPLs, SSH, TUI, long-running watchers)."
)

DEFAULT_DEVICES_LIMIT = 50
MAX_DEVICES_LIMIT = 200
DEFAULT_PROJECTS_LIMIT = 50
MAX_PROJECTS_LIMIT = 200
DEFAULT_SESSIONS_LIMIT = 20
MAX_SESSIONS_LIMIT = 100
DEFAULT_FILES_LIMIT = 100
MAX_FILES_LIMIT = 500
DEFAULT_SEARCH_FILES_LIMIT = 50
MAX_SEARCH_FILES_LIMIT = 200
MAX_IDEMPOTENCY_KEY_LENGTH = 128
MCP_IDEMPOTENCY_TTL_SECONDS = 900


@dataclass
class _InFlightIdempotencyEntry:
    event: asyncio.Event = field(default_factory=asyncio.Event)
    result: dict[str, Any] | None = None
    error: BaseException | None = None
DEFAULT_READ_FILE_BYTES = 32_768
MIN_READ_FILE_BYTES = 1_024
MAX_READ_FILE_BYTES = 262_144
DEFAULT_DRIVE_LIST_LIMIT = 50
MAX_DRIVE_LIST_LIMIT = 200
DEFAULT_SHELL_TIMEOUT_SECONDS = 30
MAX_SHELL_TIMEOUT_SECONDS = 120
DEFAULT_SHELL_MAX_OUTPUT_CHARS = 16_000
MIN_SHELL_MAX_OUTPUT_CHARS = 512
MAX_SHELL_MAX_OUTPUT_CHARS = 128_000
DEFAULT_TERMINAL_MAX_CHARS = 16_000
MIN_TERMINAL_MAX_CHARS = 512
MAX_TERMINAL_MAX_CHARS = 64_000
DEFAULT_TERMINAL_WAIT_MS = 600
MAX_TERMINAL_WAIT_MS = 15_000
DEFAULT_READ_SESSION_TURNS = 6
MAX_READ_SESSION_TURNS = 50
DEFAULT_READ_SESSION_MAX_CHARS = 24_000
MIN_READ_SESSION_MAX_CHARS = 2_000
MAX_READ_SESSION_MAX_CHARS = 120_000
DEFAULT_WAIT_TIMEOUT_SECONDS = 25
MAX_WAIT_TIMEOUT_SECONDS = 55
SUMMARY_TOOL_PREVIEW_CHARS = 320
DETAIL_TOOL_PREVIEW_CHARS = 4_000
MAX_TEXT_ITEM_CHARS = 12_000

MCP_TOOLS_CATALOG: list[dict[str, Any]] = [
    {
        "name": "list_devices",
        "description": "List online and offline normal-mode devices authorized for this MCP grant (encrypted devices are excluded). Supports filtering and pagination.",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Optional case-insensitive filter matching device name, id, or platform."},
                "presence": {"type": "string", "enum": ["online", "offline"]},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_DEVICES_LIMIT, "description": "Max devices to return (default 50)."},
                "offset": {"type": "integer", "minimum": 0, "description": "Zero-based pagination offset (default 0)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_agents",
        "description": "List enabled coding agents on an authorized online normal-mode device, including ready/auth status and whether new sessions can be created.",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id"],
            "properties": {
                "device_id": {"type": "string", "description": "Target device id from list_devices."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_projects",
        "description": "List registered project directories and default_cwd on an authorized online normal-mode device. Call this before create_session to choose a valid cwd without guessing.",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id"],
            "properties": {
                "device_id": {"type": "string", "description": "Target device id from list_devices."},
                "query": {"type": "string", "description": "Optional case-insensitive substring matching project name or cwd."},
                "include_archived": {"type": "boolean", "description": "Include archived projects (default false)."},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_PROJECTS_LIMIT, "description": "Max projects to return (default 50)."},
                "offset": {"type": "integer", "minimum": 0, "description": "Zero-based pagination offset (default 0)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_sessions",
        "description": "List sessions across authorized online normal-mode devices with filtering and pagination (sorted by updated_at descending, default limit 20). Use offset/limit to paginate instead of dumping all sessions.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "properties": {
                "device_ids": {"type": "array", "items": {"type": "string"}},
                "agent": {"type": "string", "description": "Filter by agent id (case-insensitive, e.g. claude, codex, dsh)."},
                "cwd": {"type": "string", "description": "Filter by working directory substring (case-insensitive)."},
                "query": {"type": "string", "description": "Case-insensitive keyword matching title, id, cwd, or agent."},
                "state": {"type": "string", "enum": ["idle", "running", "waiting", "error"], "description": "Filter by normalized session state."},
                "updated_after": {"type": "string", "description": "Only include sessions updated at or after this ISO-8601 timestamp (or epoch ms)."},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_SESSIONS_LIMIT, "description": "Page size (default 20, max 100)."},
                "offset": {"type": "integer", "minimum": 0, "description": "Zero-based offset for pagination (default 0)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "read_session",
        "description": "Read a bounded, context-safe slice of a session's recent turns (default 6 turns, <=24k chars, thinking & raw tool payloads summarized). Surfaces session.read_only / read_only_reason and pending_interactions. Pass before_turn_seq to paginate older turns.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
                "max_turns": {"type": "integer", "minimum": 1, "maximum": MAX_READ_SESSION_TURNS, "description": "Number of turns to return (default 6, max 50)."},
                "before_turn_seq": {"type": "integer", "minimum": 1, "description": "Paginate older turns strictly before this turn seq (use next_before_turn_seq from the previous call)."},
                "role": {"type": "string", "enum": ["all", "user", "assistant"], "description": "Filter returned turn items by role (default all)."},
                "include_thinking": {"type": "boolean", "description": "Include assistant thinking traces (default false to save context)."},
                "include_tool_details": {"type": "boolean", "description": "Include fuller tool inputs/outputs instead of compact summaries (default false)."},
                "max_chars": {"type": "integer", "minimum": MIN_READ_SESSION_MAX_CHARS, "maximum": MAX_READ_SESSION_MAX_CHARS, "description": "Hard character budget for returned turn content (default 24000)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "wait_session",
        "description": "Wait (bounded, up to 55s) for a running session turn to settle into idle, waiting (pending interaction), error, or read_only, then return the latest turns and pending interactions. Pass after_turn_seq when waiting right after send_message on an existing session.",
        "required_scope": "sessions:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
                "timeout_seconds": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": MAX_WAIT_TIMEOUT_SECONDS,
                    "description": f"Maximum seconds to wait before returning current progress (default {DEFAULT_WAIT_TIMEOUT_SECONDS}, max {MAX_WAIT_TIMEOUT_SECONDS}).",
                },
                "after_turn_seq": {
                    "type": "integer",
                    "minimum": 0,
                    "description": "Optional previous turn seq; wait until a turn with seq > after_turn_seq completes (or a pending interaction/error occurs).",
                },
                "include_thinking": {"type": "boolean", "description": "Include assistant thinking traces in returned turns (default false)."},
                "include_tool_details": {"type": "boolean", "description": "Include fuller tool inputs/outputs in returned turns (default false)."},
                "max_chars": {"type": "integer", "minimum": MIN_READ_SESSION_MAX_CHARS, "maximum": MAX_READ_SESSION_MAX_CHARS, "description": "Hard character budget for returned turn content (default 24000)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "create_session",
        "description": "Create a new session on an authorized normal-mode device. Optionally pass prompt to start the first turn immediately, and selections (e.g. model/mode). Omit cwd to use a temporary scratch workspace.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "agent"],
            "properties": {
                "device_id": {"type": "string"},
                "agent": {"type": "string", "description": "Agent id from list_agents (e.g. claude, codex, dsh)."},
                "cwd": {"type": "string", "description": "Optional project directory from list_projects; omit to use a temporary scratch directory."},
                "title": {"type": "string", "description": "Optional concise session title."},
                "prompt": {"type": "string", "description": "Optional first user message to start the session immediately in one call."},
                "selections": {
                    "type": "object",
                    "description": "Optional agent selection overrides (e.g. {\"model\": \"...\"}).",
                },
                "idempotency_key": {
                    "type": "string",
                    "description": "Optional retry-safe idempotency key (max 128 chars). Retrying with the same key returns the original created session instead of creating a duplicate.",
                },
                "client_request_id": {
                    "type": "string",
                    "description": "Alias for idempotency_key.",
                },
                "client_msg_id": {
                    "type": "string",
                    "description": "Alias for idempotency_key.",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "send_message",
        "description": "Send a user message to a session on an authorized normal-mode device. Fails if the session is read-only (e.g. locked_by_other_writer). Pass client_msg_id (or idempotency_key) so retries after uncertain delivery do not send duplicates.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id", "text"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
                "text": {"type": "string"},
                "delivery": {"type": "string", "enum": ["auto", "steer", "queue"]},
                "client_msg_id": {
                    "type": "string",
                    "description": "Optional retry-safe idempotency key (max 128 chars). Retrying with the same key within TTL deduplicates instead of sending a second turn.",
                },
                "idempotency_key": {
                    "type": "string",
                    "description": "Alias for client_msg_id.",
                },
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "stop_session",
        "description": "Interrupt an active turn in a session on an authorized normal-mode device.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "answer_approval",
        "description": "Respond to a pending interaction/approval on an authorized normal-mode device (requires approvals:answer scope, unchecked by default). Pass action_id matching pending_interactions[].actions[].id (or decision alias), plus answers for form questions or reason for text feedback.",
        "required_scope": "approvals:answer",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "session_id", "approval_id"],
            "properties": {
                "device_id": {"type": "string"},
                "session_id": {"type": "string"},
                "approval_id": {"type": "string", "description": "Pending interaction id from read_session or wait_session."},
                "action_id": {"type": "string", "description": "Exact action id from pending_interactions[].actions[].id (recommended)."},
                "decision": {"type": "string", "description": "Alias for action_id (e.g. allow_once, reject_once)."},
                "answers": {
                    "type": "object",
                    "description": "Structured key-value answers when replying to a form/question interaction.",
                },
                "reason": {"type": "string", "description": "Optional text input or explanation."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_files",
        "description": "List files and subdirectories in a directory on an authorized online normal-mode device, with optional filtering and pagination.",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "path"],
            "properties": {
                "device_id": {"type": "string", "description": "Target device id from list_devices."},
                "path": {"type": "string", "description": "Directory path on the device (supports ~, absolute POSIX/Windows paths, and / for Windows drives root)."},
                "show_hidden": {"type": "boolean", "description": "Include dotfiles/hidden entries (default false)."},
                "query": {"type": "string", "description": "Optional case-insensitive substring matching entry name."},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_FILES_LIMIT, "description": f"Max entries to return (default {DEFAULT_FILES_LIMIT}, max {MAX_FILES_LIMIT})."},
                "offset": {"type": "integer", "minimum": 0, "description": "Zero-based pagination offset (default 0)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "search_files",
        "description": "Search for files and folders by name substring under a directory on an authorized online normal-mode device (automatically skips heavy folders such as node_modules and .git).",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "cwd", "query"],
            "properties": {
                "device_id": {"type": "string"},
                "cwd": {"type": "string", "description": "Root directory on the device to search under."},
                "query": {"type": "string", "description": "Case-insensitive filename substring to match."},
                "max_results": {"type": "integer", "minimum": 1, "maximum": MAX_SEARCH_FILES_LIMIT, "description": f"Max matches to return (default {DEFAULT_SEARCH_FILES_LIMIT}, max {MAX_SEARCH_FILES_LIMIT})."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "read_file",
        "description": "Read a bounded UTF-8 text slice of a file on an authorized online normal-mode device (default 32 KiB, max 256 KiB; paginate with offset_bytes). Binary files return metadata only—use save_to_drive to transfer binaries.",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "path"],
            "properties": {
                "device_id": {"type": "string"},
                "path": {"type": "string", "description": "File path on the device."},
                "offset_bytes": {"type": "integer", "minimum": 0, "description": "Byte offset to start reading from (default 0; use next_offset_bytes to paginate)."},
                "max_bytes": {"type": "integer", "minimum": MIN_READ_FILE_BYTES, "maximum": MAX_READ_FILE_BYTES, "description": f"Max bytes to read (default {DEFAULT_READ_FILE_BYTES}, max {MAX_READ_FILE_BYTES})."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "write_file",
        "description": "Atomically write UTF-8 text (or base64 bytes) to a file path on an authorized online normal-mode device, creating parent directories if needed.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "path", "content"],
            "properties": {
                "device_id": {"type": "string"},
                "path": {"type": "string", "description": "Target file path on the device."},
                "content": {"type": "string", "description": "Full file content to write."},
                "encoding": {"type": "string", "enum": ["utf8", "base64"], "description": "Content encoding (default utf8)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_drive_files",
        "description": "List folders and files in the user's Cloud Drive along with quota info and drive:/... references.",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "properties": {
                "folder": {"type": "string", "description": "Drive folder path (default '/')."},
                "query": {"type": "string", "description": "Optional case-insensitive substring matching folder or file name."},
                "limit": {"type": "integer", "minimum": 1, "maximum": MAX_DRIVE_LIST_LIMIT, "description": f"Max files to return (default {DEFAULT_DRIVE_LIST_LIMIT}, max {MAX_DRIVE_LIST_LIMIT})."},
                "offset": {"type": "integer", "minimum": 0, "description": "Zero-based pagination offset (default 0)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "save_to_drive",
        "description": "Transfer a file directly from an authorized online normal-mode device into the user's Cloud Drive and return its drive:/... reference (streams directly from Connector to storage, supporting large and binary files).",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "file_path"],
            "properties": {
                "device_id": {"type": "string"},
                "file_path": {"type": "string", "description": "Source file path on the device."},
                "drive_folder": {"type": "string", "description": "Optional destination folder in Cloud Drive (e.g. '/Exports'); omit to use the default transfers folder."},
                "filename": {"type": "string", "description": "Optional destination filename in Cloud Drive (defaults to the source basename)."},
                "on_conflict": {"type": "string", "enum": ["rename", "replace", "fail"], "description": "Behavior when a file with the same name exists (default rename)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "run_shell",
        "description": "Execute a one-shot non-interactive shell command on an authorized online normal-mode device and return stdout, stderr, exit_code, and duration_ms. Use this for builds, tests, git, probes, or short scripts; use open_terminal for interactive or long-running processes.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "command"],
            "properties": {
                "device_id": {"type": "string"},
                "command": {"type": "string", "description": "Shell command line to run non-interactively."},
                "cwd": {"type": "string", "description": "Optional working directory on the device (defaults to device home directory)."},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": MAX_SHELL_TIMEOUT_SECONDS, "description": f"Timeout before killing the process tree (default {DEFAULT_SHELL_TIMEOUT_SECONDS}, max {MAX_SHELL_TIMEOUT_SECONDS})."},
                "max_output_chars": {"type": "integer", "minimum": MIN_SHELL_MAX_OUTPUT_CHARS, "maximum": MAX_SHELL_MAX_OUTPUT_CHARS, "description": f"Hard cap for combined stdout+stderr (default {DEFAULT_SHELL_MAX_OUTPUT_CHARS}, max {MAX_SHELL_MAX_OUTPUT_CHARS})."},
                "shell": {"type": "string", "description": "Optional shell executable override (e.g. /bin/bash, pwsh)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "list_terminals",
        "description": "List active and recently exited persistent terminals on an authorized online normal-mode device.",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id"],
            "properties": {
                "device_id": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "open_terminal",
        "description": "Create a persistent interactive PTY terminal on an authorized online normal-mode device (also visible in the user's Workbench). Optionally pass command to run immediately inside the shell.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id"],
            "properties": {
                "device_id": {"type": "string"},
                "cwd": {"type": "string", "description": "Optional starting working directory."},
                "command": {"type": "string", "description": "Optional initial command to run in the persistent shell right after opening."},
                "title": {"type": "string", "description": "Optional short label shown in the Workbench terminal tab."},
                "cols": {"type": "integer", "minimum": 20, "maximum": 400, "description": "Terminal width in columns (default 120)."},
                "rows": {"type": "integer", "minimum": 10, "maximum": 200, "description": "Terminal height in rows (default 36)."},
                "shell": {"type": "string", "description": "Optional shell program override."},
                "wait_ms": {"type": "integer", "minimum": 0, "maximum": MAX_TERMINAL_WAIT_MS, "description": f"Milliseconds to wait for initial prompt/output (default {DEFAULT_TERMINAL_WAIT_MS})."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "terminal_read",
        "description": "Read clean plain-text output from a persistent terminal on an authorized online normal-mode device (rendered headless screen or ANSI-stripped delta since after_seq).",
        "required_scope": "devices:read",
        "annotations": {"readOnlyHint": True},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "terminal_id"],
            "properties": {
                "device_id": {"type": "string"},
                "terminal_id": {"type": "string", "description": "Terminal id from open_terminal or list_terminals."},
                "mode": {"type": "string", "enum": ["screen", "delta"], "description": "Return rendered plain-text screen (default) or new output since after_seq."},
                "after_seq": {"type": "integer", "minimum": 0, "description": "Sequence cursor from previous terminal_read/terminal_write (for mode='delta' or waiting for new output)."},
                "max_chars": {"type": "integer", "minimum": MIN_TERMINAL_MAX_CHARS, "maximum": MAX_TERMINAL_MAX_CHARS, "description": f"Max output characters to return (default {DEFAULT_TERMINAL_MAX_CHARS})."},
                "wait_ms": {"type": "integer", "minimum": 0, "maximum": MAX_TERMINAL_WAIT_MS, "description": "Optional milliseconds to wait for new output or process exit (default 0, max 15000)."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "terminal_write",
        "description": "Send text or control keystrokes (such as '\\u0003' for Ctrl-C) to a running persistent terminal, optionally pressing Enter and waiting briefly to return updated screen and delta output.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "terminal_id", "data"],
            "properties": {
                "device_id": {"type": "string"},
                "terminal_id": {"type": "string"},
                "data": {"type": "string", "description": "Characters or escape/control bytes to send (e.g. 'ls -la', '\\u0003' for Ctrl-C)."},
                "press_enter": {"type": "boolean", "description": "Append Enter ('\\r') after data (default false)."},
                "wait_ms": {"type": "integer", "minimum": 0, "maximum": MAX_TERMINAL_WAIT_MS, "description": f"Milliseconds to wait for output to settle before returning (default {DEFAULT_TERMINAL_WAIT_MS}, max {MAX_TERMINAL_WAIT_MS})."},
                "max_chars": {"type": "integer", "minimum": MIN_TERMINAL_MAX_CHARS, "maximum": MAX_TERMINAL_MAX_CHARS, "description": f"Max characters for returned screen/delta (default {DEFAULT_TERMINAL_MAX_CHARS})."},
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "close_terminal",
        "description": "Terminate a persistent terminal and its process tree on an authorized online normal-mode device.",
        "required_scope": "sessions:write",
        "annotations": {"readOnlyHint": False},
        "inputSchema": {
            "type": "object",
            "required": ["device_id", "terminal_id"],
            "properties": {
                "device_id": {"type": "string"},
                "terminal_id": {"type": "string"},
            },
            "additionalProperties": False,
        },
    },
    *MCP_GROUP_TOOLS_CATALOG,
]


class McpService:
    """OAuth 2.1 authorization server + MCP Streamable HTTP tool dispatcher over ``aap.v1.Sessions``."""

    def __init__(
        self,
        *,
        settings: ControlSettings,
        repo: ControlRepository,
        redis_store: RedisControlStore,
        router_pool: RouterPoolPort,
        fanout_service: FanoutService,
        drive_service: DriveService | None = None,
        chat_service: ChatService | None = None,
    ) -> None:
        self._settings = settings
        self._repo = repo
        self._redis = redis_store
        self._routers = router_pool
        self._fanout = fanout_service
        self._drive = drive_service
        self._chat = chat_service
        self._inflight_idempotency: dict[str, _InFlightIdempotencyEntry] = {}

    # ------------------------------------------------------------------
    # OAuth 2.1 Dynamic Client Registration & Authorization
    # ------------------------------------------------------------------

    def oauth_metadata(self, issuer: str) -> dict[str, Any]:
        base = issuer.rstrip("/")
        return {
            "issuer": base,
            "authorization_endpoint": self.authorization_endpoint(issuer),
            "token_endpoint": f"{base}/oauth/token",
            "registration_endpoint": f"{base}/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code"],
            "code_challenge_methods_supported": ["S256"],
            "scopes_supported": list(ALL_MCP_SCOPES),
            "token_endpoint_auth_methods_supported": ["none", "client_secret_post"],
        }

    def authorization_endpoint(self, issuer: str) -> str:
        base = (self._settings.web_origin or issuer).rstrip("/")
        return f"{base}/oauth/authorize"

    def consent_page_redirect(self, query: str) -> str | None:
        if not self._settings.web_origin:
            return None
        target = f"{self._settings.web_origin}/oauth/authorize"
        return f"{target}?{query}" if query else target

    def protected_resource_metadata(self, issuer: str) -> dict[str, Any]:
        base = issuer.rstrip("/")
        return {
            "resource": f"{base}/mcp",
            "authorization_servers": [base],
            "scopes_supported": list(ALL_MCP_SCOPES),
            "bearer_methods_supported": ["header"],
        }

    ORCHES_CLI_REDIRECT_URI = "https://agents-anywhere.local/orches-cli"
    LEGACY_GENERIC_ORCHES_CLIENT_NAME = "Orches CLI"

    async def register_client(
        self,
        *,
        client_name: str,
        redirect_uris: list[str],
    ) -> dict[str, Any]:
        normalized_name = client_name.strip()
        if not normalized_name:
            raise ValidationError("client_name is required", http_status=400)
        if not redirect_uris:
            raise ValidationError("at least one redirect_uri is required", code="invalid_redirect_uri", http_status=400)
        if len(redirect_uris) > MAX_MCP_REDIRECT_URIS:
            raise ValidationError(
                f"at most {MAX_MCP_REDIRECT_URIS} redirect_uris are permitted",
                code="invalid_redirect_uri",
                http_status=400,
            )
        validated_uris = [validate_mcp_redirect_uri(uri) for uri in redirect_uris]
        row: McpClientRow | None = None
        # Legacy Orches CLI binaries re-register with the generic "Orches CLI" name on every hourly
        # token refresh. Reuse one canonical OAuth client row to prevent unbounded DB table growth.
        if (
            normalized_name == self.LEGACY_GENERIC_ORCHES_CLIENT_NAME
            and validated_uris == [self.ORCHES_CLI_REDIRECT_URI]
        ):
            row = await self._repo.find_mcp_oauth_client_by_name_and_redirects(
                client_name=normalized_name,
                redirect_uris=validated_uris,
            )
        if row is None:
            row = await self._repo.create_mcp_oauth_client(
                client_name=normalized_name,
                redirect_uris=validated_uris,
            )
        return {
            "client_id": row.client_id,
            "client_name": row.client_name,
            "redirect_uris": row.redirect_uris,
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code"],
            "response_types": ["code"],
        }

    async def consent_preview(
        self,
        *,
        user_id: str,
        client_id: str,
        redirect_uri: str,
        requested_scopes: list[str],
    ) -> dict[str, Any]:
        client = await self._validate_client_redirect(client_id, redirect_uri)
        all_devices = await self._repo.list_devices_for_user(user_id)
        normal_devices = [
            {"id": d.id, "name": d.name, "platform": d.platform}
            for d in all_devices
            if d.mode_hint == "normal"
        ]
        requested = [s for s in requested_scopes if s in ALL_MCP_SCOPES] or list(DEFAULT_CHECKED_MCP_SCOPES)
        # Hard requirement: approvals:answer is NEVER pre-checked by default on consent screen.
        scopes_ui = [
            {
                "scope": s,
                "default_checked": s in DEFAULT_CHECKED_MCP_SCOPES and s in requested,
                "high_risk": s == "approvals:answer",
            }
            for s in ALL_MCP_SCOPES
        ]
        return {
            "client_id": client.client_id,
            "client_name": client.client_name,
            "redirect_uri": redirect_uri,
            "scopes": scopes_ui,
            "eligible_devices": normal_devices,
            "note": "Encrypted devices cannot be controlled via MCP and are not selectable.",
        }

    async def approve_authorization(
        self,
        *,
        user_id: str,
        client_id: str,
        redirect_uri: str,
        code_challenge: str,
        code_challenge_method: str,
        approved_scopes: list[str],
        device_ids: list[str],
    ) -> str:
        await self._validate_client_redirect(client_id, redirect_uri)
        if code_challenge_method != "S256" or len(code_challenge) < 43:
            raise ValidationError("valid S256 code_challenge is required")
        valid_scopes = [s for s in approved_scopes if s in ALL_MCP_SCOPES]
        if not valid_scopes:
            raise ValidationError("at least one valid MCP scope must be approved")

        # Validate device_ids: only user-owned normal-mode devices are allowed.
        user_devices = {d.id: d for d in await self._repo.list_devices_for_user(user_id)}
        filtered_devices: list[str] = []
        for did in device_ids:
            dev = user_devices.get(did)
            if dev is None:
                raise NotFoundError(f"device {did} not found")
            if dev.mode_hint == "encrypted":
                raise ForbiddenError(f"encrypted device {did} cannot be granted to MCP")
            filtered_devices.append(did)

        raw_code = generate_opaque_token("aamcpc_", 24)
        await self._repo.create_mcp_auth_code(
            code_hash=hash_secret_digest(raw_code),
            client_id=client_id,
            user_id=user_id,
            redirect_uri=redirect_uri,
            code_challenge=code_challenge,
            scopes=valid_scopes,
            device_ids=filtered_devices,
            expires_at=int(time.time()) + self._settings.mcp_auth_code_ttl_seconds,
        )
        return raw_code

    async def exchange_code(
        self,
        *,
        client_id: str,
        code: str,
        redirect_uri: str,
        code_verifier: str,
    ) -> dict[str, Any]:
        client = await self._validate_client_redirect(client_id, redirect_uri)
        consumed = await self._repo.consume_mcp_auth_code(hash_secret_digest(code))
        if consumed is None:
            raise UnauthenticatedError("invalid, expired, or already used authorization code")
        if consumed.client_id != client.client_id or consumed.redirect_uri != redirect_uri:
            raise UnauthenticatedError("authorization code client/redirect mismatch")
        if not verify_pkce_s256(code_verifier, consumed.code_challenge):
            raise UnauthenticatedError("PKCE code_verifier verification failed")

        raw_token = generate_opaque_token("aamcp_", 32)
        expires_in = self._settings.mcp_access_token_ttl_seconds
        grant = await self._repo.create_mcp_grant(
            user_id=consumed.user_id,
            client_id=client.client_id,
            client_name=client.client_name,
            scopes=consumed.scopes,
            device_ids=consumed.device_ids,
            access_token_hash=hash_secret_digest(raw_token),
            expires_at=int(time.time()) + expires_in,
        )
        # Per-machine Orches CLI installations reuse their own persisted client_id. Supersede
        # earlier active grants for the same (user, client_id) so hourly refreshes never pile up
        # duplicate entries, while leaving generic legacy multi-machine clients untouched to avoid
        # cross-machine 401 ping-pong.
        if (
            client.redirect_uris == [self.ORCHES_CLI_REDIRECT_URI]
            and client.client_name != self.LEGACY_GENERIC_ORCHES_CLIENT_NAME
        ):
            await self._repo.revoke_active_mcp_grants_for_client(
                user_id=consumed.user_id,
                client_id=client.client_id,
                exclude_grant_id=grant.id,
            )
        await self._repo.record_audit(
            user_id=consumed.user_id,
            actor=f"user:{consumed.user_id}",
            action="mcp.grant.create",
            metadata={
                "grant_id": grant.id,
                "client_id": client.client_id,
                "scopes": grant.scopes,
                "device_ids": grant.device_ids,
            },
        )
        return {
            "access_token": raw_token,
            "token_type": "Bearer",
            "expires_in": expires_in,
            "scope": " ".join(grant.scopes),
            "grant_id": grant.id,
        }

    async def authenticate_token(self, raw_token: str) -> McpGrantRow:
        grant = await self._repo.get_active_mcp_grant_by_token_hash(hash_secret_digest(raw_token))
        if grant is None:
            raise UnauthenticatedError("invalid, expired, or revoked MCP token")
        owner = await self._repo.get_user_by_id(grant.user_id)
        if owner is None or owner.disabled:
            raise UnauthenticatedError("account is unavailable")
        return grant

    async def list_grants(self, user_id: str) -> list[dict[str, Any]]:
        rows = await self._repo.list_mcp_grants_for_user(user_id)
        return [
            {
                "id": g.id,
                "client_id": g.client_id,
                "client_name": g.client_name,
                "scopes": g.scopes,
                "device_ids": g.device_ids,
                "expires_at": g.expires_at,
                "revoked_at": g.revoked_at,
                "created_at": g.created_at,
            }
            for g in rows
        ]

    async def revoke_grant(self, *, user_id: str, grant_id: str) -> bool:
        revoked = await self._repo.revoke_mcp_grant(user_id=user_id, grant_id=grant_id)
        if revoked:
            await self._repo.record_audit(
                user_id=user_id,
                actor=f"user:{user_id}",
                action="mcp.grant.revoke",
                metadata={"grant_id": grant_id},
            )
        return revoked

    # ------------------------------------------------------------------
    # MCP Streamable HTTP JSON-RPC 2.0 Handler
    # ------------------------------------------------------------------

    async def handle_jsonrpc(self, *, grant: McpGrantRow, request: dict[str, Any]) -> dict[str, Any] | None:
        req_id = request.get("id")
        method = request.get("method")
        params = request.get("params") or {}

        if method == "notifications/initialized":
            return None

        if method == "ping":
            return _rpc_result(req_id, {})

        if method == "initialize":
            requested_ver = params.get("protocolVersion")
            negotiated_ver = (
                requested_ver
                if isinstance(requested_ver, str) and requested_ver in SUPPORTED_MCP_PROTOCOL_VERSIONS
                else MCP_PROTOCOL_VERSION
            )
            return _rpc_result(
                req_id,
                {
                    "protocolVersion": negotiated_ver,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "agents-anywhere-v3", "version": "3.0.0"},
                    "instructions": MCP_SERVER_INSTRUCTIONS,
                },
            )

        if method == "tools/list":
            tools = [
                {
                    "name": t["name"],
                    "description": t["description"],
                    "annotations": t["annotations"],
                    "inputSchema": t["inputSchema"],
                }
                for t in MCP_TOOLS_CATALOG
                if t["required_scope"] in grant.scopes
            ]
            return _rpc_result(req_id, {"tools": tools})

        if method == "tools/call":
            tool_name = str(params.get("name") or "")
            arguments = params.get("arguments") or {}
            if not isinstance(arguments, dict):
                return _rpc_error(req_id, -32602, "arguments must be an object")
            try:
                result_payload = await self._execute_tool(
                    grant=grant,
                    tool_name=tool_name,
                    arguments=arguments,
                )
            except (ForbiddenError, UnauthenticatedError) as exc:
                return _rpc_error(req_id, -32003, exc.message)
            except (NotFoundError, ValidationError, DeviceOfflineError) as exc:
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": exc.message}],
                        "isError": True,
                    },
                )
            except Exception as exc:  # noqa: BLE001
                return _rpc_result(
                    req_id,
                    {
                        "content": [{"type": "text", "text": str(exc)}],
                        "isError": True,
                    },
                )
            return _rpc_result(
                req_id,
                {
                    "content": [{"type": "text", "text": json.dumps(result_payload, ensure_ascii=False)}],
                    "structuredContent": result_payload,
                    "isError": False,
                },
            )

        return _rpc_error(req_id, -32601, f"method not found: {method}")

    async def _execute_tool(
        self,
        *,
        grant: McpGrantRow,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        tool_spec = next((t for t in MCP_TOOLS_CATALOG if t["name"] == tool_name), None)
        if tool_spec is None:
            raise NotFoundError(f"unknown MCP tool: {tool_name}")

        required_scope = tool_spec["required_scope"]
        if required_scope not in grant.scopes:
            raise ForbiddenError(f"MCP grant lacks required scope '{required_scope}'")

        allowed_ids = set(grant.device_ids) if grant.device_ids else None
        actor = f"mcp:{grant.client_name}"

        if tool_name == "list_devices":
            all_devs = await self._repo.list_devices_for_user(grant.user_id)
            presences = await self._redis.get_presences([d.id for d in all_devs])
            query = str(arguments.get("query") or "").strip().lower()
            presence_filter = arguments.get("presence") if arguments.get("presence") in ("online", "offline") else None
            limit = _clamp_int(arguments.get("limit"), DEFAULT_DEVICES_LIMIT, 1, MAX_DEVICES_LIMIT)
            offset = _clamp_int(arguments.get("offset"), 0, 0, 100_000)
            visible: list[dict[str, Any]] = []
            for d in all_devs:
                if allowed_ids is not None and d.id not in allowed_ids:
                    continue
                pres = presences.get(d.id)
                mode = pres.mode_hint if pres is not None else d.mode_hint
                if mode == "encrypted":
                    continue
                presence_val = "online" if pres is not None else "offline"
                if presence_filter and presence_val != presence_filter:
                    continue
                platform_val = pres.platform if pres is not None else d.platform
                if query and query not in f"{d.id} {d.name} {platform_val}".lower():
                    continue
                visible.append(
                    {
                        "id": d.id,
                        "name": d.name,
                        "platform": platform_val,
                        "presence": presence_val,
                        "summary": pres.summary.model_dump() if (pres and pres.summary) else None,
                    }
                )
            page = visible[offset : offset + limit]
            has_more = offset + len(page) < len(visible)
            await self._repo.record_audit(user_id=grant.user_id, actor=actor, action="mcp.list_devices")
            out: dict[str, Any] = {
                "devices": page,
                "total": len(visible),
                "offset": offset,
                "limit": limit,
                "has_more": has_more,
            }
            if has_more:
                out["next_offset"] = offset + len(page)
            return out

        if tool_name == "list_sessions":
            limit = _clamp_int(
                arguments.get("limit") if arguments.get("limit") is not None else arguments.get("limit_per_device"),
                DEFAULT_SESSIONS_LIMIT,
                1,
                MAX_SESSIONS_LIMIT,
            )
            offset = _clamp_int(arguments.get("offset"), 0, 0, 100_000)
            agent_filter = str(arguments.get("agent") or "").strip().lower()
            cwd_filter = str(arguments.get("cwd") or "").strip().lower()
            query_filter = str(arguments.get("query") or "").strip().lower()
            state_filter = (
                str(arguments.get("state")).strip().lower()
                if arguments.get("state") in ("idle", "running", "waiting", "error")
                else ""
            )
            updated_after_ms = _parse_timestamp_ms(arguments.get("updated_after"))

            # Fetch enough per device to cover filters + offset cleanly without pulling unbounded history.
            has_filters = bool(agent_filter or cwd_filter or query_filter or state_filter or updated_after_ms is not None)
            fanout_limit = min(500, max(offset + limit, 100 if has_filters else offset + limit))
            req = ListSessionsRequest(
                device_ids=arguments.get("device_ids"),
                limit_per_device=fanout_limit,
            )
            resp = await self._fanout.list_sessions_once(
                user_id=grant.user_id,
                req=req,
                via="mcp",
                mcp_client=grant.client_name,
                allowed_device_ids=allowed_ids,
            )
            all_devs = await self._repo.list_devices_for_user(grant.user_id)
            dev_names = {d.id: d.name for d in all_devs}

            matched_sessions: list[dict[str, Any]] = []
            device_statuses: list[dict[str, Any]] = []
            for r in resp.results:
                dev_matched = 0
                if r.value and r.value.sessions:
                    for s in r.value.sessions:
                        norm_agent = s.agent
                        if norm_agent.startswith("{") and ":" in s.id:
                            norm_agent = s.id.split(":", 1)[0]
                        if agent_filter and norm_agent.lower() != agent_filter:
                            continue
                        if cwd_filter and cwd_filter not in s.cwd.lower():
                            continue
                        if state_filter and s.state.lower() != state_filter:
                            continue
                        if updated_after_ms is not None:
                            ts = _parse_timestamp_ms(s.updated_at)
                            if ts is None or ts < updated_after_ms:
                                continue
                        if query_filter:
                            hay = f"{s.title} {s.id} {s.cwd} {norm_agent}".lower()
                            if query_filter not in hay:
                                continue
                        dev_matched += 1
                        matched_sessions.append(
                            {
                                "id": s.id,
                                "title": s.title,
                                "agent": norm_agent,
                                "device_id": s.device_id,
                                "device_name": dev_names.get(s.device_id, s.device_id),
                                "cwd": s.cwd,
                                "state": s.state,
                                "unread": s.unread,
                                "pinned": s.pinned,
                                "updated_at": s.updated_at,
                            }
                        )
                status_entry: dict[str, Any] = {
                    "device_id": r.device_id,
                    "name": dev_names.get(r.device_id, r.device_id),
                    "status": r.status,
                    "matched_count": dev_matched,
                }
                if r.error:
                    status_entry["error"] = r.error.message
                device_statuses.append(status_entry)

            matched_sessions.sort(key=lambda item: _parse_timestamp_ms(item.get("updated_at")) or 0, reverse=True)
            page = matched_sessions[offset : offset + limit]
            has_more = offset + len(page) < len(matched_sessions)
            await self._repo.record_audit(user_id=grant.user_id, actor=actor, action="mcp.list_sessions")
            out_sessions: dict[str, Any] = {
                "sessions": page,
                "total": len(matched_sessions),
                "offset": offset,
                "limit": limit,
                "has_more": has_more,
                "devices": device_statuses,
            }
            if has_more:
                out_sessions["next_offset"] = offset + len(page)
            return out_sessions

        if tool_name == "list_drive_files":
            if self._drive is None or not self._drive.enabled:
                raise UpstreamUnavailableError(
                    "cloud drive is not configured on this server",
                    code="drive_not_configured",
                )
            folder = str(arguments.get("folder") or "/").strip() or "/"
            query = str(arguments.get("query") or "").strip().lower()
            limit = _clamp_int(arguments.get("limit"), DEFAULT_DRIVE_LIST_LIMIT, 1, MAX_DRIVE_LIST_LIMIT)
            offset = _clamp_int(arguments.get("offset"), 0, 0, 100_000)
            drive_caller = DriveCaller(user_id=grant.user_id, actor=actor)
            entries = await self._drive.list_entries(
                caller=drive_caller,
                path=folder,
                limit=1000 if query else limit,
                offset=0 if query else offset,
            )
            folders_list = [
                {
                    "id": f.id,
                    "name": f.name,
                    "path": f.path,
                    "ref": f.ref,
                    "updated_at": f.updated_at,
                }
                for f in entries.folders
                if not query or query in f.name.lower() or query in f.path.lower()
            ]
            files_all = [
                {
                    "id": f.id,
                    "name": f.name,
                    "path": f.path,
                    "ref": f.ref,
                    "filename": f.filename,
                    "mime_type": f.mime_type,
                    "size_bytes": f.size_bytes,
                    "source_device_id": f.source_device_id,
                    "created_at": f.created_at,
                    "expires_at": f.expires_at,
                }
                for f in entries.files
                if not query or query in f.name.lower() or query in f.path.lower()
            ]
            if query:
                files_page = files_all[offset : offset + limit]
                total_files = len(files_all)
                has_more = offset + len(files_page) < total_files
            else:
                files_page = files_all
                total_files = entries.total_files
                has_more = offset + len(files_page) < total_files
            await self._repo.record_audit(user_id=grant.user_id, actor=actor, action="mcp.list_drive_files")
            out_drive: dict[str, Any] = {
                "path": entries.path,
                "ref": entries.ref,
                "folders": folders_list,
                "files": files_page,
                "total_files": total_files,
                "offset": offset,
                "limit": limit,
                "has_more": has_more,
                "quota": {
                    "used_bytes": entries.quota.used_bytes,
                    "remaining_bytes": entries.quota.remaining_bytes,
                    "quota_bytes": entries.quota.quota_bytes,
                    "max_file_bytes": entries.quota.max_file_bytes,
                    "file_count": entries.quota.file_count,
                },
            }
            if has_more:
                out_drive["next_offset"] = offset + len(files_page)
            return out_drive

        if tool_name in MCP_GROUP_TOOL_NAMES:
            return await execute_mcp_group_tool(
                chat_service=self._chat,
                repo=self._repo,
                grant=grant,
                actor=actor,
                tool_name=tool_name,
                arguments=arguments,
            )

        # Single-device tools: enforce ownership, grant device scope, normal mode, online state.
        device_id = str(arguments.get("device_id") or "")
        if not device_id:
            raise ValidationError("device_id is required")
        dev = await self._require_mcp_normal_online_device(
            grant=grant,
            device_id=device_id,
            allowed_ids=allowed_ids,
        )

        if tool_name == "list_agents":
            raw_agents = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=AAP_AGENTS_SERVICE_NAME,
                method="get_agents",
                payload={},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=10.0,
            )
            agents_out = _normalize_mcp_agents(raw_agents)
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.list_agents",
                device_id=dev.id,
            )
            return {"device_id": dev.id, "agents": agents_out}

        if tool_name == "list_projects":
            include_archived = arguments.get("include_archived") is True
            projects_coro = self._routers.call_device_rpc(
                device_id=dev.id,
                service=DEVICE_SERVICE_NAME,
                method="list_projects",
                payload={"include_archived": include_archived},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=10.0,
            )
            info_coro = self._routers.call_device_rpc(
                device_id=dev.id,
                service=DEVICE_SERVICE_NAME,
                method="info",
                payload={},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=5.0,
            )
            raw_projects, raw_info = await asyncio.gather(projects_coro, info_coro, return_exceptions=True)
            if isinstance(raw_projects, BaseException):
                raise raw_projects
            default_cwd: str | None = None
            if isinstance(raw_info, dict):
                settings_obj = raw_info.get("settings")
                if isinstance(settings_obj, dict) and isinstance(settings_obj.get("default_cwd"), str):
                    default_cwd = settings_obj["default_cwd"]
            query = str(arguments.get("query") or "").strip().lower()
            limit = _clamp_int(arguments.get("limit"), DEFAULT_PROJECTS_LIMIT, 1, MAX_PROJECTS_LIMIT)
            offset = _clamp_int(arguments.get("offset"), 0, 0, 100_000)
            projects_norm = _normalize_mcp_projects(
                raw_projects,
                include_archived=include_archived,
                query=query,
            )
            page = projects_norm[offset : offset + limit]
            has_more = offset + len(page) < len(projects_norm)
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.list_projects",
                device_id=dev.id,
            )
            out_proj: dict[str, Any] = {
                "device_id": dev.id,
                "default_cwd": default_cwd,
                "projects": page,
                "total": len(projects_norm),
                "offset": offset,
                "limit": limit,
                "has_more": has_more,
            }
            if has_more:
                out_proj["next_offset"] = offset + len(page)
            return out_proj

        if tool_name == "wait_session":
            session_id = str(arguments.get("session_id") or "").strip()
            if not session_id:
                raise ValidationError("session_id is required")
            timeout_seconds = _clamp_int(
                arguments.get("timeout_seconds"),
                DEFAULT_WAIT_TIMEOUT_SECONDS,
                1,
                MAX_WAIT_TIMEOUT_SECONDS,
            )
            after_raw = arguments.get("after_turn_seq")
            after_turn_seq = (
                int(after_raw)
                if isinstance(after_raw, int) and not isinstance(after_raw, bool) and after_raw >= 0
                else None
            )
            res_wait = await self._wait_for_session(
                grant=grant,
                device_id=dev.id,
                session_id=session_id,
                timeout_seconds=timeout_seconds,
                after_turn_seq=after_turn_seq,
                arguments=arguments,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.wait_session",
                device_id=dev.id,
                session_id=session_id,
            )
            return res_wait

        if tool_name == "list_files":
            dir_path = str(arguments.get("path") or "").strip()
            if not dir_path:
                raise ValidationError("path is required")
            show_hidden = arguments.get("show_hidden") is True
            query = str(arguments.get("query") or "").strip().lower()
            limit = _clamp_int(arguments.get("limit"), DEFAULT_FILES_LIMIT, 1, MAX_FILES_LIMIT)
            offset = _clamp_int(arguments.get("offset"), 0, 0, 100_000)
            raw_list = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=DEVICE_SERVICE_NAME,
                method="fs_list",
                payload={"dir_path": dir_path, "show_hidden": show_hidden},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=15.0,
            )
            raw_entries = raw_list.get("entries") if isinstance(raw_list, dict) and isinstance(raw_list.get("entries"), list) else []
            filtered_entries = [
                e for e in raw_entries
                if isinstance(e, dict) and (not query or query in str(e.get("name") or "").lower())
            ]
            page = filtered_entries[offset : offset + limit]
            has_more = offset + len(page) < len(filtered_entries)
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.list_files",
                device_id=dev.id,
            )
            out_files: dict[str, Any] = {
                "device_id": dev.id,
                "path": raw_list.get("path") if isinstance(raw_list, dict) else dir_path,
                "parent": raw_list.get("parent") if isinstance(raw_list, dict) else None,
                "entries": page,
                "total": len(filtered_entries),
                "offset": offset,
                "limit": limit,
                "has_more": has_more,
                "source_truncated": bool(raw_list.get("truncated")) if isinstance(raw_list, dict) else False,
            }
            if has_more:
                out_files["next_offset"] = offset + len(page)
            return out_files

        if tool_name == "search_files":
            cwd = str(arguments.get("cwd") or "").strip()
            query = str(arguments.get("query") or "").strip()
            if not cwd:
                raise ValidationError("cwd is required")
            if not query:
                raise ValidationError("query is required")
            max_results = _clamp_int(arguments.get("max_results"), DEFAULT_SEARCH_FILES_LIMIT, 1, MAX_SEARCH_FILES_LIMIT)
            raw_search = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=DEVICE_SERVICE_NAME,
                method="fs_search",
                payload={"cwd": cwd, "query": query, "max_results": max_results},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=20.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.search_files",
                device_id=dev.id,
            )
            return {
                "device_id": dev.id,
                "root": raw_search.get("root") if isinstance(raw_search, dict) else cwd,
                "entries": raw_search.get("entries", []) if isinstance(raw_search, dict) else [],
                "truncated": bool(raw_search.get("truncated")) if isinstance(raw_search, dict) else False,
            }

        if tool_name == "read_file":
            file_path = str(arguments.get("path") or "").strip()
            if not file_path:
                raise ValidationError("path is required")
            offset_bytes = _clamp_int(arguments.get("offset_bytes"), 0, 0, 1_000_000_000)
            max_bytes = _clamp_int(arguments.get("max_bytes"), DEFAULT_READ_FILE_BYTES, MIN_READ_FILE_BYTES, MAX_READ_FILE_BYTES)
            raw_read = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=DEVICE_SERVICE_NAME,
                method="fs_read",
                payload={"file_path": file_path, "max_bytes": max_bytes, "offset_bytes": offset_bytes},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=15.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.read_file",
                device_id=dev.id,
            )
            return _format_mcp_read_file(dev.id, raw_read if isinstance(raw_read, dict) else {})

        if tool_name == "write_file":
            file_path = str(arguments.get("path") or "").strip()
            if not file_path:
                raise ValidationError("path is required")
            if not isinstance(arguments.get("content"), str):
                raise ValidationError("content must be a string")
            encoding = "base64" if arguments.get("encoding") == "base64" else "utf8"
            raw_write = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=DEVICE_SERVICE_NAME,
                method="fs_write",
                payload={"file_path": file_path, "content": arguments["content"], "encoding": encoding},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=20.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.write_file",
                device_id=dev.id,
            )
            return {
                "device_id": dev.id,
                **(raw_write if isinstance(raw_write, dict) else {}),
            }

        if tool_name == "save_to_drive":
            if self._drive is None or not self._drive.enabled:
                raise UpstreamUnavailableError(
                    "cloud drive is not configured on this server",
                    code="drive_not_configured",
                )
            file_path = str(arguments.get("file_path") or "").strip()
            if not file_path:
                raise ValidationError("file_path is required")
            drive_folder_raw = arguments.get("drive_folder")
            drive_folder = str(drive_folder_raw).strip() if isinstance(drive_folder_raw, str) and drive_folder_raw.strip() else None
            filename_raw = arguments.get("filename")
            custom_filename = str(filename_raw).strip() if isinstance(filename_raw, str) and filename_raw.strip() else None
            on_conflict_raw = arguments.get("on_conflict")
            on_conflict = on_conflict_raw if on_conflict_raw in ("rename", "replace", "fail") else "rename"

            stat_res = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=DEVICE_SERVICE_NAME,
                method="fs_stat",
                payload={"file_path": file_path, "include_sha256": True},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=120.0,
            )
            if not isinstance(stat_res, dict) or not stat_res.get("is_file"):
                raise ValidationError(f"path is not a regular file: {file_path}")
            resolved_path = str(stat_res.get("path") or file_path)
            size_bytes = int(stat_res.get("size_bytes") or 0)
            if size_bytes <= 0:
                raise ValidationError(f"cannot transfer an empty (0-byte) file to Cloud Drive: {resolved_path}")
            file_sha256 = str(stat_res.get("sha256") or "").strip().lower()
            if len(file_sha256) != 64:
                raise ValidationError("device did not return a valid SHA-256 digest for transfer")
            target_filename = custom_filename or str(stat_res.get("name") or "file")
            guessed_mime, _ = mimetypes.guess_type(target_filename)
            mime_type = guessed_mime or "application/octet-stream"

            drive_caller = DriveCaller(user_id=grant.user_id, actor=actor, device_id=dev.id)
            upload_req = CreateDriveUploadRequest(
                purpose="transfer",
                size_bytes=size_bytes,
                sha256=file_sha256,
                filename=target_filename,
                mime_type=mime_type,
                folder=drive_folder,
                on_conflict=on_conflict,  # type: ignore[arg-type]
                encryption_mode="none",
                source_kind="mcp",
                source_device_id=dev.id,
                source_device_name=dev.name,
                source_path=resolved_path,
            )
            created_upload = await self._drive.create_upload(caller=drive_caller, req=upload_req)
            file_id = created_upload.file.id
            try:
                push_res = await self._routers.call_device_rpc(
                    device_id=dev.id,
                    service=DEVICE_SERVICE_NAME,
                    method="push_drive_file",
                    payload={
                        "file_path": resolved_path,
                        "upload_url": created_upload.upload.url,
                        "headers": dict(created_upload.upload.headers),
                        "file_id": file_id,
                        "expected_sha256": file_sha256,
                    },
                    on_behalf_of=f"user:{grant.user_id}",
                    via="mcp",
                    mcp_client=grant.client_name,
                    timeout=max(120.0, min(1800.0, 120.0 + (size_bytes / (1024 * 1024)) * 2.0)),
                )
                etag = push_res.get("etag") if isinstance(push_res, dict) and isinstance(push_res.get("etag"), str) else None
                sha256 = push_res.get("sha256") if isinstance(push_res, dict) and isinstance(push_res.get("sha256"), str) else None
                completed = await self._drive.complete_upload(
                    caller=drive_caller,
                    file_id=file_id,
                    req=CompleteDriveUploadRequest(etag=etag, on_conflict=on_conflict),  # type: ignore[arg-type]
                )
            except BaseException as exc:
                try:
                    err_msg = str(exc).strip()[:400] or "upload failed"
                    await asyncio.shield(
                        self._drive.delete_file(
                            caller=drive_caller,
                            file_id=file_id,
                            reason="failed",
                            error=err_msg,
                        )
                    )
                except Exception:  # noqa: BLE001
                    pass
                raise

            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.save_to_drive",
                device_id=dev.id,
                metadata={"file_id": completed.id, "size_bytes": completed.size_bytes},
            )
            return {
                "device_id": dev.id,
                "source_path": resolved_path,
                "file": {
                    "id": completed.id,
                    "name": completed.name,
                    "path": completed.path,
                    "ref": completed.ref,
                    "filename": completed.filename,
                    "mime_type": completed.mime_type,
                    "size_bytes": completed.size_bytes,
                    "sha256": sha256 or completed.sha256,
                    "expires_at": completed.expires_at,
                },
            }

        if tool_name == "run_shell":
            command = str(arguments.get("command") or "")
            if not command.strip():
                raise ValidationError("command is required")
            timeout_seconds = _clamp_int(
                arguments.get("timeout_seconds"),
                DEFAULT_SHELL_TIMEOUT_SECONDS,
                1,
                MAX_SHELL_TIMEOUT_SECONDS,
            )
            max_output_chars = _clamp_int(
                arguments.get("max_output_chars"),
                DEFAULT_SHELL_MAX_OUTPUT_CHARS,
                MIN_SHELL_MAX_OUTPUT_CHARS,
                MAX_SHELL_MAX_OUTPUT_CHARS,
            )
            payload_exec: dict[str, Any] = {
                "command": command,
                "timeout_ms": timeout_seconds * 1000,
                "max_output_chars": max_output_chars,
            }
            if isinstance(arguments.get("cwd"), str) and arguments["cwd"].strip():
                payload_exec["cwd"] = arguments["cwd"].strip()
            if isinstance(arguments.get("shell"), str) and arguments["shell"].strip():
                payload_exec["shell"] = arguments["shell"].strip()
            exec_res = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=TERMINALS_SERVICE_NAME,
                method="exec_command",
                payload=payload_exec,
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=float(timeout_seconds) + 10.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.run_shell",
                device_id=dev.id,
            )
            return {
                "device_id": dev.id,
                **(exec_res if isinstance(exec_res, dict) else {}),
            }

        if tool_name == "list_terminals":
            raw_terms = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=TERMINALS_SERVICE_NAME,
                method="list",
                payload={},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=10.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.list_terminals",
                device_id=dev.id,
            )
            return {
                "device_id": dev.id,
                "terminals": raw_terms.get("terminals", []) if isinstance(raw_terms, dict) else [],
            }

        if tool_name == "open_terminal":
            payload_create: dict[str, Any] = {
                "cols": _clamp_int(arguments.get("cols"), 120, 20, 400),
                "rows": _clamp_int(arguments.get("rows"), 36, 10, 200),
                "owner": "user",
            }
            if isinstance(arguments.get("cwd"), str) and arguments["cwd"].strip():
                payload_create["cwd"] = arguments["cwd"].strip()
            if isinstance(arguments.get("title"), str) and arguments["title"].strip():
                payload_create["title"] = arguments["title"].strip()[:120]
            if isinstance(arguments.get("shell"), str) and arguments["shell"].strip():
                payload_create["shell"] = arguments["shell"].strip()
            wait_ms = _clamp_int(arguments.get("wait_ms"), DEFAULT_TERMINAL_WAIT_MS, 0, MAX_TERMINAL_WAIT_MS)
            initial_command = str(arguments.get("command") or "").strip()

            created_term = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=TERMINALS_SERVICE_NAME,
                method="create",
                payload=payload_create,
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=15.0,
            )
            term_id = str(created_term.get("id") or "") if isinstance(created_term, dict) else ""
            initial_output: dict[str, Any] | None = None
            if term_id and initial_command:
                initial_output = await self._routers.call_device_rpc(
                    device_id=dev.id,
                    service=TERMINALS_SERVICE_NAME,
                    method="write_input",
                    payload={
                        "terminal_id": term_id,
                        "data": initial_command,
                        "press_enter": True,
                        "wait_ms": wait_ms,
                        "max_chars": DEFAULT_TERMINAL_MAX_CHARS,
                    },
                    on_behalf_of=f"user:{grant.user_id}",
                    via="mcp",
                    mcp_client=grant.client_name,
                    timeout=(wait_ms / 1000.0) + 10.0,
                )
            elif term_id and wait_ms > 0:
                initial_output = await self._routers.call_device_rpc(
                    device_id=dev.id,
                    service=TERMINALS_SERVICE_NAME,
                    method="read_output",
                    payload={
                        "terminal_id": term_id,
                        "mode": "screen",
                        "wait_ms": min(wait_ms, 1_000),
                        "max_chars": DEFAULT_TERMINAL_MAX_CHARS,
                    },
                    on_behalf_of=f"user:{grant.user_id}",
                    via="mcp",
                    mcp_client=grant.client_name,
                    timeout=10.0,
                )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.open_terminal",
                device_id=dev.id,
            )
            out_open: dict[str, Any] = {
                "device_id": dev.id,
                "terminal_id": term_id,
                "terminal": created_term,
            }
            if isinstance(initial_output, dict):
                out_open["initial_output"] = initial_output
            return out_open

        if tool_name == "terminal_read":
            terminal_id = str(arguments.get("terminal_id") or "").strip()
            if not terminal_id:
                raise ValidationError("terminal_id is required")
            mode_val = "delta" if arguments.get("mode") == "delta" else "screen"
            max_chars = _clamp_int(arguments.get("max_chars"), DEFAULT_TERMINAL_MAX_CHARS, MIN_TERMINAL_MAX_CHARS, MAX_TERMINAL_MAX_CHARS)
            wait_ms = _clamp_int(arguments.get("wait_ms"), 0, 0, MAX_TERMINAL_WAIT_MS)
            payload_read: dict[str, Any] = {
                "terminal_id": terminal_id,
                "mode": mode_val,
                "max_chars": max_chars,
                "wait_ms": wait_ms,
            }
            after_raw = arguments.get("after_seq")
            if isinstance(after_raw, int) and not isinstance(after_raw, bool) and after_raw >= 0:
                payload_read["after_seq"] = after_raw
            read_res = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=TERMINALS_SERVICE_NAME,
                method="read_output",
                payload=payload_read,
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=(wait_ms / 1000.0) + 10.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.terminal_read",
                device_id=dev.id,
            )
            return {
                "device_id": dev.id,
                **(read_res if isinstance(read_res, dict) else {}),
            }

        if tool_name == "terminal_write":
            terminal_id = str(arguments.get("terminal_id") or "").strip()
            if not terminal_id:
                raise ValidationError("terminal_id is required")
            if not isinstance(arguments.get("data"), str):
                raise ValidationError("data must be a string")
            press_enter = arguments.get("press_enter") is True
            wait_ms = _clamp_int(arguments.get("wait_ms"), DEFAULT_TERMINAL_WAIT_MS, 0, MAX_TERMINAL_WAIT_MS)
            max_chars = _clamp_int(arguments.get("max_chars"), DEFAULT_TERMINAL_MAX_CHARS, MIN_TERMINAL_MAX_CHARS, MAX_TERMINAL_MAX_CHARS)
            write_res = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=TERMINALS_SERVICE_NAME,
                method="write_input",
                payload={
                    "terminal_id": terminal_id,
                    "data": arguments["data"],
                    "press_enter": press_enter,
                    "wait_ms": wait_ms,
                    "max_chars": max_chars,
                },
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=(wait_ms / 1000.0) + 10.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.terminal_write",
                device_id=dev.id,
            )
            return {
                "device_id": dev.id,
                **(write_res if isinstance(write_res, dict) else {}),
            }

        if tool_name == "close_terminal":
            terminal_id = str(arguments.get("terminal_id") or "").strip()
            if not terminal_id:
                raise ValidationError("terminal_id is required")
            close_res = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=TERMINALS_SERVICE_NAME,
                method="close",
                payload={"terminal_id": terminal_id},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=15.0,
            )
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action="mcp.close_terminal",
                device_id=dev.id,
            )
            return {
                "device_id": dev.id,
                **(close_res if isinstance(close_res, dict) else {"terminal_id": terminal_id, "closed": True}),
            }

        session_id = str(arguments.get("session_id") or "") or None
        caller_idem_key: str | None = None
        effective_idem_key: str | None = None
        if tool_name == "send_message":
            caller_idem_key = _resolve_aliased_idempotency_key(
                arguments,
                ("client_msg_id", "idempotency_key"),
            )
            effective_idem_key = caller_idem_key or f"mcp_{secrets.token_hex(12)}"
        elif tool_name == "create_session":
            caller_idem_key = _resolve_aliased_idempotency_key(
                arguments,
                ("idempotency_key", "client_request_id", "client_msg_id"),
            )
            effective_idem_key = caller_idem_key or f"mcp_{secrets.token_hex(12)}"

        rpc_method, rpc_payload = _map_tool_to_aap_sessions(
            tool_name,
            arguments,
            idempotency_key=effective_idem_key,
        )

        idem_scope: str | None = None
        inflight_leader: _InFlightIdempotencyEntry | None = None
        if caller_idem_key is not None and tool_name in ("send_message", "create_session"):
            target_scope = session_id or "" if tool_name == "send_message" else "create"
            idem_scope = _mcp_idempotency_scope(
                tool_name,
                grant.user_id,
                dev.id,
                target_scope,
                caller_idem_key,
            )
            cached = await self._redis.get_mcp_idempotency_result(idem_scope)
            if cached is not None:
                await self._repo.record_audit(
                    user_id=grant.user_id,
                    actor=actor,
                    action=f"mcp.{tool_name}",
                    device_id=dev.id,
                    session_id=session_id or _extract_session_id(cached),
                )
                return {**cached, "deduplicated": True}

            existing_inflight = self._inflight_idempotency.get(idem_scope)
            if existing_inflight is not None:
                await existing_inflight.event.wait()
                if existing_inflight.error is not None:
                    raise existing_inflight.error
                if existing_inflight.result is not None:
                    await self._repo.record_audit(
                        user_id=grant.user_id,
                        actor=actor,
                        action=f"mcp.{tool_name}",
                        device_id=dev.id,
                        session_id=session_id or _extract_session_id(existing_inflight.result),
                    )
                    return {**existing_inflight.result, "deduplicated": True}

            inflight_leader = _InFlightIdempotencyEntry()
            self._inflight_idempotency[idem_scope] = inflight_leader

        timeout_sec = 20.0 if tool_name == "send_message" or (tool_name == "create_session" and arguments.get("prompt")) else 10.0
        try:
            result = await self._routers.call_device_rpc(
                device_id=dev.id,
                service=AAP_SESSIONS_SERVICE_NAME,
                method=rpc_method,
                payload=rpc_payload,
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=timeout_sec,
            )
            # Metadata-only audit log: NEVER record message/prompt text or tool output!
            await self._repo.record_audit(
                user_id=grant.user_id,
                actor=actor,
                action=f"mcp.{tool_name}",
                device_id=dev.id,
                session_id=session_id or _extract_session_id(result),
            )
            if tool_name == "read_session" and isinstance(result, dict):
                return _compact_read_session_result(
                    device_id=dev.id,
                    session_id=session_id or str(arguments["session_id"]),
                    raw=result,
                    arguments=arguments,
                )
            if tool_name == "create_session":
                if isinstance(result, dict) and isinstance(result.get("session"), dict):
                    compact_sess = _compact_session_header(result["session"], dev.id)
                    out_create: dict[str, Any] = {
                        "device_id": dev.id,
                        "session_id": compact_sess.get("id") if compact_sess else _extract_session_id(result),
                        "session": compact_sess,
                        "idempotency_key": effective_idem_key,
                    }
                    if isinstance(result.get("send_result"), dict):
                        out_create["send_result"] = result["send_result"]
                    final_out: dict[str, Any] = out_create
                elif isinstance(result, dict):
                    final_out = {**result, "idempotency_key": effective_idem_key}
                else:
                    final_out = {"result": result, "idempotency_key": effective_idem_key}
                if idem_scope is not None:
                    cache_payload = {k: v for k, v in final_out.items() if k != "deduplicated"}
                    await self._redis.set_mcp_idempotency_result(
                        idem_scope,
                        cache_payload,
                        ttl_seconds=MCP_IDEMPOTENCY_TTL_SECONDS,
                    )
                    if inflight_leader is not None:
                        inflight_leader.result = cache_payload
                return final_out
            if tool_name == "send_message":
                out_send: dict[str, Any] = dict(result) if isinstance(result, dict) else {"result": result}
                out_send["client_msg_id"] = effective_idem_key
                if idem_scope is not None:
                    cache_payload = {k: v for k, v in out_send.items() if k != "deduplicated"}
                    await self._redis.set_mcp_idempotency_result(
                        idem_scope,
                        cache_payload,
                        ttl_seconds=MCP_IDEMPOTENCY_TTL_SECONDS,
                    )
                    if inflight_leader is not None:
                        inflight_leader.result = cache_payload
                return out_send
            return result
        except BaseException as exc:
            if inflight_leader is not None:
                inflight_leader.error = exc
            raise
        finally:
            if idem_scope is not None and inflight_leader is not None:
                if self._inflight_idempotency.get(idem_scope) is inflight_leader:
                    self._inflight_idempotency.pop(idem_scope, None)
                inflight_leader.event.set()

    async def _wait_for_session(
        self,
        *,
        grant: McpGrantRow,
        device_id: str,
        session_id: str,
        timeout_seconds: int,
        after_turn_seq: int | None,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        started = time.monotonic()
        deadline = started + timeout_seconds
        polls = 0
        last_raw: dict[str, Any] = {}
        settled = False
        status = "running"

        while True:
            polls += 1
            remaining_before_call = max(1.0, deadline - time.monotonic())
            raw = await self._routers.call_device_rpc(
                device_id=device_id,
                service=AAP_SESSIONS_SERVICE_NAME,
                method="get_snapshot",
                payload={"session_id": session_id, "max_turns": 3},
                on_behalf_of=f"user:{grant.user_id}",
                via="mcp",
                mcp_client=grant.client_name,
                timeout=min(10.0, remaining_before_call),
            )
            last_raw = raw if isinstance(raw, dict) else {}
            settled, status = _evaluate_wait_snapshot(last_raw, after_turn_seq=after_turn_seq)
            if settled:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            poll_interval = 0.6 if polls <= 3 else 1.2
            await asyncio.sleep(min(poll_interval, remaining))

        elapsed_ms = max(0, int((time.monotonic() - started) * 1000))
        compacted = _compact_read_session_result(
            device_id=device_id,
            session_id=session_id,
            raw=last_raw,
            arguments=arguments,
        )
        turns = compacted.get("turns") if isinstance(compacted.get("turns"), list) else []
        latest_turn = turns[-1] if turns else None
        latest_seq = latest_turn.get("seq") if isinstance(latest_turn, dict) and isinstance(latest_turn.get("seq"), int) else None
        timed_out = not settled

        wait_hints: list[str] = []
        if timed_out:
            wait_hints.append(
                "Session is still running; call wait_session again to continue waiting or stop_session to interrupt."
            )
        elif status == "waiting" and compacted.get("pending_interactions"):
            wait_hints.append(
                "Session is waiting for user interaction; inspect pending_interactions and call answer_approval if authorized."
            )
        elif isinstance(compacted.get("session"), dict) and compacted["session"].get("read_only"):
            wait_hints.append("Session is read-only and cannot accept messages.")
        existing_hint = compacted.get("hint")
        if isinstance(existing_hint, str) and existing_hint:
            wait_hints.append(existing_hint)

        out: dict[str, Any] = {
            **compacted,
            "status": status,
            "settled": settled,
            "timed_out": timed_out,
            "elapsed_ms": elapsed_ms,
        }
        if latest_seq is not None:
            out["latest_turn_seq"] = latest_seq
        if wait_hints:
            out["hint"] = " ".join(wait_hints)
        return out

    async def _require_mcp_normal_online_device(
        self,
        *,
        grant: McpGrantRow,
        device_id: str,
        allowed_ids: set[str] | None,
    ) -> DeviceRow:
        if allowed_ids is not None and device_id not in allowed_ids:
            raise ForbiddenError(f"device {device_id} is outside this MCP grant scope")
        dev = await self._repo.get_device(device_id)
        if dev is None or dev.user_id != grant.user_id:
            raise NotFoundError(f"device {device_id} not found")
        pres = await self._redis.get_presence(dev.id)
        effective_mode = pres.mode_hint if pres is not None else dev.mode_hint
        if effective_mode == "encrypted":
            raise ForbiddenError("encrypted devices cannot be accessed through MCP")
        if pres is None:
            raise DeviceOfflineError(f"device {dev.id} is offline")
        return dev

    async def _validate_client_redirect(self, client_id: str, redirect_uri: str) -> McpClientRow:
        validate_mcp_redirect_uri(redirect_uri)
        client = await self._repo.get_mcp_oauth_client(client_id)
        if client is None:
            raise NotFoundError(f"MCP OAuth client {client_id} not found")
        if redirect_uri not in client.redirect_uris:
            raise ValidationError("redirect_uri is not registered for this MCP client")
        return client


def _resolve_aliased_idempotency_key(arguments: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    chosen: tuple[str, str] | None = None
    for label in keys:
        if label not in arguments or arguments[label] is None:
            continue
        raw = arguments[label]
        if not isinstance(raw, str):
            raise ValidationError(f"{label} must be a non-empty string")
        cleaned = raw.strip()
        if not cleaned:
            raise ValidationError(f"{label} cannot be empty")
        if len(cleaned) > MAX_IDEMPOTENCY_KEY_LENGTH:
            raise ValidationError(f"{label} must be at most {MAX_IDEMPOTENCY_KEY_LENGTH} characters")
        if chosen is not None and chosen[1] != cleaned:
            raise ValidationError(f"conflicting idempotency keys: {chosen[0]} and {label} must match")
        chosen = (label, cleaned)
    return chosen[1] if chosen is not None else None


def _mcp_idempotency_scope(kind: str, user_id: str, device_id: str, target_id: str, key: str) -> str:
    raw = f"{kind}\0{user_id}\0{device_id}\0{target_id}\0{key}".encode()
    return hashlib.sha256(raw).hexdigest()


def _map_tool_to_aap_sessions(
    tool_name: str,
    arguments: dict[str, Any],
    *,
    idempotency_key: str | None = None,
) -> tuple[str, dict[str, Any]]:
    if tool_name == "read_session":
        max_turns = _clamp_int(
            arguments.get("max_turns") if arguments.get("max_turns") is not None else arguments.get("limit"),
            DEFAULT_READ_SESSION_TURNS,
            1,
            MAX_READ_SESSION_TURNS,
        )
        before_turn_seq = arguments.get("before_turn_seq")
        if isinstance(before_turn_seq, int) and not isinstance(before_turn_seq, bool) and before_turn_seq >= 1:
            return (
                "get_timeline",
                {
                    "session_id": str(arguments["session_id"]),
                    "before_turn_seq": before_turn_seq,
                    "max_turns": max_turns,
                },
            )
        return (
            "get_snapshot",
            {
                "session_id": str(arguments["session_id"]),
                "max_turns": max_turns,
            },
        )

    if tool_name == "create_session":
        agent = str(arguments.get("agent") or "").strip()
        if not agent:
            raise ValidationError("agent is required")
        effective_req_id = idempotency_key or f"mcp_{secrets.token_hex(12)}"
        payload: dict[str, Any] = {
            "agent": agent,
            "client_request_id": effective_req_id,
        }
        cwd = str(arguments.get("cwd") or "").strip()
        if cwd:
            payload["cwd"] = cwd
        title = str(arguments.get("title") or "").strip()
        if title:
            payload["title"] = title
        selections = arguments.get("selections")
        if isinstance(selections, dict) and selections:
            payload["selections"] = selections
        prompt = arguments.get("prompt")
        if isinstance(prompt, str) and prompt.strip():
            payload["initial_send"] = {
                "client_msg_id": f"{effective_req_id}:init",
                "parts": [{"type": "text", "text": prompt}],
            }
        return "create", payload

    if tool_name == "send_message":
        session_id = str(arguments.get("session_id") or "").strip()
        text = str(arguments.get("text") or "")
        if not session_id:
            raise ValidationError("session_id is required")
        if not text:
            raise ValidationError("text is required")
        payload = {
            "session_id": session_id,
            "client_msg_id": idempotency_key or f"mcp_{secrets.token_hex(12)}",
            "parts": [{"type": "text", "text": text}],
        }
        if arguments.get("delivery"):
            payload["delivery"] = str(arguments["delivery"])
        return "send", payload

    if tool_name == "stop_session":
        session_id = str(arguments.get("session_id") or "").strip()
        if not session_id:
            raise ValidationError("session_id is required")
        return "interrupt", {"session_id": session_id}

    if tool_name == "answer_approval":
        session_id = str(arguments.get("session_id") or "").strip()
        approval_id = str(arguments.get("approval_id") or "").strip()
        action_id = str(arguments.get("action_id") or arguments.get("decision") or "").strip()
        if not session_id:
            raise ValidationError("session_id is required")
        if not approval_id:
            raise ValidationError("approval_id is required")
        if not action_id:
            raise ValidationError("action_id (or decision) is required")
        payload = {
            "session_id": session_id,
            "interaction_id": approval_id,
            "action_id": action_id,
        }
        if isinstance(arguments.get("answers"), dict):
            payload["input"] = arguments["answers"]
        elif arguments.get("reason") is not None:
            payload["input"] = str(arguments["reason"])
        return "interact", payload

    raise NotFoundError(f"unknown MCP tool: {tool_name}")


def _clamp_int(raw: Any, fallback: int, lo: int, hi: int) -> int:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return fallback
    return max(lo, min(hi, int(raw)))


def _parse_timestamp_ms(raw: Any) -> int | None:
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return int(raw)
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.isdigit():
        return int(text)
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None


def _truncate_text(text: str, max_chars: int) -> str:
    if len(text) <= max_chars:
        return text
    if max_chars <= 40:
        return text[: max(0, max_chars - 1)] + "…"
    omitted = len(text) - max_chars
    return f"{text[:max_chars]}… [truncated {omitted} chars]"


def _stringify_compact(val: Any, max_chars: int) -> str:
    if val is None:
        return ""
    raw = val if isinstance(val, str) else json.dumps(val, ensure_ascii=False)
    return _truncate_text(raw, max_chars)


def _compact_content_parts(parts: Any) -> str:
    if not isinstance(parts, list):
        return ""
    chunks: list[str] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        ptype = part.get("type")
        if ptype == "text" and isinstance(part.get("text"), str):
            chunks.append(part["text"])
        elif ptype == "snippet" and isinstance(part.get("text"), str):
            lang = part.get("language") if isinstance(part.get("language"), str) else ""
            chunks.append(f"```{lang}\n{part['text']}\n```")
        elif ptype == "file_ref" and isinstance(part.get("path"), str):
            chunks.append(f"[file: {part['path']}]")
        elif ptype == "attachment":
            chunks.append(f"[attachment: {part.get('name') or part.get('path') or 'file'}]")
    return "\n".join(chunks).strip()


def _normalize_session_state(raw: Any) -> str:
    s = str(raw or "idle").strip().lower()
    if s in ("running", "active", "streaming", "busy"):
        return "running"
    if s in ("waiting", "waiting_interaction", "waiting_approval", "paused"):
        return "waiting"
    if s in ("error", "failed"):
        return "error"
    return "idle"


def _normalize_mcp_agents(raw: Any) -> list[dict[str, Any]]:
    raw_list = raw.get("agents") if isinstance(raw, dict) and isinstance(raw.get("agents"), list) else []
    out: list[dict[str, Any]] = []
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        aid = str(item.get("id") or item.get("agent_id") or "").strip()
        if not aid:
            continue
        ext = item.get("ext") if isinstance(item.get("ext"), dict) else {}
        auth = item.get("auth") if isinstance(item.get("auth"), dict) else {}
        caps = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
        create_cap = caps.get("create_session") if isinstance(caps.get("create_session"), dict) else {}
        status = str(item.get("status") or ext.get("aa/process_status") or "ready")
        entry: dict[str, Any] = {
            "id": aid,
            "name": str(item.get("title") or item.get("name") or aid),
            "status": status,
            "installed": True,
            "enabled": True,
        }
        if isinstance(auth.get("status"), str):
            entry["auth_status"] = auth["status"]
        if isinstance(create_cap.get("available"), bool):
            entry["can_create_session"] = create_cap["available"]
        if isinstance(item.get("error_message"), str) and item["error_message"]:
            entry["error_message"] = item["error_message"]
        out.append(entry)
    return out


def _normalize_mcp_projects(
    raw: Any,
    *,
    include_archived: bool,
    query: str,
) -> list[dict[str, Any]]:
    raw_list = raw.get("projects") if isinstance(raw, dict) and isinstance(raw.get("projects"), list) else []
    out: list[dict[str, Any]] = []
    for item in raw_list:
        if isinstance(item, str):
            cwd = item.strip()
            if not cwd:
                continue
            name = cwd.rstrip("/\\").split("/")[-1].split("\\")[-1] or cwd
            proj: dict[str, Any] = {"id": cwd, "name": name, "cwd": cwd, "pinned": False}
        elif isinstance(item, dict):
            archived = bool(item.get("archived"))
            if archived and not include_archived:
                continue
            cwd = str(item.get("cwd") or "").strip()
            if not cwd:
                continue
            name = str(item.get("name") or "").strip() or cwd.rstrip("/\\").split("/")[-1].split("\\")[-1] or cwd
            proj = {
                "id": str(item.get("id") or cwd),
                "name": name,
                "cwd": cwd,
                "pinned": bool(item.get("pinned")),
            }
            if archived:
                proj["archived"] = True
            if item.get("updated_at"):
                proj["updated_at"] = item["updated_at"]
        else:
            continue
        if query and query not in f"{proj['name']} {proj['cwd']}".lower():
            continue
        out.append(proj)
    return out


def _inspect_session_write_access(session: dict[str, Any] | None) -> tuple[bool, str | None, list[str]]:
    """Distinguish true read-only / writer-locked sessions from active turns (`turn_running`).

    AAP adapters report `send: { supported: True, available: False, reason: "turn_running" }`
    while a turn is actively running, even when `queue` / `steer` are available. A session is only
    read-only when direct `send` is unavailable for a non-transient reason AND neither `queue` nor
    `steer` is available.
    """
    caps = session.get("capabilities") if isinstance(session, dict) and isinstance(session.get("capabilities"), dict) else {}
    send_cap = caps.get("send") if isinstance(caps.get("send"), dict) else {}
    queue_cap = caps.get("queue") if isinstance(caps.get("queue"), dict) else {}
    steer_cap = caps.get("steer") if isinstance(caps.get("steer"), dict) else {}

    available_deliveries: list[str] = []
    if queue_cap.get("available") is True:
        available_deliveries.append("queue")
    if steer_cap.get("available") is True:
        available_deliveries.append("steer")

    raw_reason = send_cap.get("reason")
    send_reason = raw_reason.strip() if isinstance(raw_reason, str) and raw_reason.strip() else None
    read_only = (
        send_cap.get("available") is False
        and send_reason != "turn_running"
        and len(available_deliveries) == 0
    )
    return read_only, (send_reason if read_only else None), available_deliveries


def _evaluate_wait_snapshot(raw: dict[str, Any], *, after_turn_seq: int | None) -> tuple[bool, str]:
    session = raw.get("session") if isinstance(raw.get("session"), dict) else {}
    status = _normalize_session_state(session.get("status") or session.get("state"))
    interactions = raw.get("interactions")
    if isinstance(interactions, list) and any(
        not isinstance(item, dict) or item.get("blocking") is not False for item in interactions
    ):
        return True, "waiting"
    if status == "waiting":
        return True, "waiting"
    if status == "error":
        return True, "error"
    read_only, _, _ = _inspect_session_write_access(session)
    if read_only:
        return True, status
    turns = [t for t in (raw.get("turns") or []) if isinstance(t, dict)]
    latest_turn = turns[-1] if turns else None
    latest_turn_status = str(latest_turn.get("status") or "").lower() if isinstance(latest_turn, dict) else ""
    latest_turn_running = latest_turn_status in ("running", "in_progress")
    latest_seq = latest_turn.get("seq") if isinstance(latest_turn, dict) and isinstance(latest_turn.get("seq"), int) else None
    if status == "idle" and not latest_turn_running:
        if after_turn_seq is None:
            return True, "idle"
        if latest_seq is not None and latest_seq > after_turn_seq:
            return True, "idle"
        return False, "running"
    return False, "running"


def _compact_session_header(session: dict[str, Any] | None, device_id: str) -> dict[str, Any] | None:
    if not isinstance(session, dict):
        return None
    agent_raw = session.get("agent")
    agent = agent_raw.get("id") if isinstance(agent_raw, dict) else agent_raw
    out: dict[str, Any] = {
        "id": session.get("id"),
        "device_id": device_id,
        "title": session.get("title"),
        "agent": agent,
        "cwd": session.get("cwd") or "",
        "status": session.get("status") or "idle",
        "updated_at": session.get("updated_at") or session.get("created_at"),
    }
    if session.get("branch"):
        out["branch"] = session["branch"]
    if isinstance(session.get("turn_count"), int):
        out["turn_count"] = session["turn_count"]
    read_only, read_only_reason, available_deliveries = _inspect_session_write_access(session)
    if read_only:
        out["read_only"] = True
        if read_only_reason:
            out["read_only_reason"] = read_only_reason
    elif available_deliveries:
        out["available_deliveries"] = available_deliveries
    raw_selections = session.get("selections")
    if isinstance(raw_selections, list) and raw_selections:
        compact_sel: dict[str, Any] = {}
        for sel in raw_selections:
            if not isinstance(sel, dict) or not isinstance(sel.get("id"), str):
                continue
            val = sel.get("values") if sel.get("kind") == "multi" else sel.get("value")
            if val is not None:
                compact_sel[sel["id"]] = val
        if compact_sel:
            out["selections"] = compact_sel
    return out


def _compact_turn_for_mcp(
    turn: dict[str, Any],
    *,
    role: str,
    include_thinking: bool,
    include_tool_details: bool,
) -> dict[str, Any]:
    raw_items = turn.get("items") if isinstance(turn.get("items"), list) else []
    items: list[dict[str, Any]] = []
    tool_cap = DETAIL_TOOL_PREVIEW_CHARS if include_tool_details else SUMMARY_TOOL_PREVIEW_CHARS

    for item in raw_items:
        if not isinstance(item, dict):
            continue
        itype = item.get("type")
        if itype == "user":
            if role == "assistant":
                continue
            text = _compact_content_parts(item.get("parts"))
            cmd_obj = item.get("command")
            cmd = ""
            if isinstance(cmd_obj, dict) and cmd_obj.get("name"):
                cmd_args = f" {cmd_obj['args']}" if cmd_obj.get("args") else ""
                cmd = f"/{cmd_obj['name']}{cmd_args}"
            combined = "\n".join(p for p in (cmd, text) if p).strip()
            items.append({"type": "user", "text": _truncate_text(combined, MAX_TEXT_ITEM_CHARS)})
        elif itype == "message":
            if role == "user":
                continue
            text = _compact_content_parts(item.get("parts"))
            if text:
                items.append({"type": "assistant", "text": _truncate_text(text, MAX_TEXT_ITEM_CHARS)})
        elif itype == "thinking":
            if role == "user" or not include_thinking:
                continue
            text = item.get("text") if isinstance(item.get("text"), str) else ""
            if text.strip():
                items.append(
                    {
                        "type": "thinking",
                        "text": _truncate_text(text, DETAIL_TOOL_PREVIEW_CHARS if include_tool_details else 800),
                    }
                )
        elif itype == "tool":
            if role == "user":
                continue
            entry: dict[str, Any] = {
                "type": "tool",
                "title": item.get("title") or "tool",
                "kind": item.get("kind") or "other",
                "status": item.get("status") or "completed",
            }
            if "input" in item and item["input"] is not None:
                entry["input" if include_tool_details else "input_summary"] = _stringify_compact(
                    item["input"], tool_cap
                )
            if "output" in item and item["output"] is not None:
                entry["output" if include_tool_details else "output_preview"] = _stringify_compact(
                    item["output"], tool_cap
                )
            if isinstance(item.get("diffs"), list) and item["diffs"]:
                entry["changed_files"] = [
                    d["path"] for d in item["diffs"] if isinstance(d, dict) and isinstance(d.get("path"), str)
                ][:20]
            items.append(entry)
        elif itype == "notice":
            if role == "user":
                continue
            text = item.get("text") if isinstance(item.get("text"), str) else item.get("title")
            if isinstance(text, str) and text:
                items.append({"type": "notice", "kind": item.get("kind") or "info", "text": _truncate_text(text, 800)})

    out: dict[str, Any] = {
        "seq": turn.get("seq"),
        "id": turn.get("id"),
        "status": turn.get("status"),
        "items": items,
    }
    if turn.get("started_at"):
        out["started_at"] = turn["started_at"]
    if turn.get("ended_at"):
        out["ended_at"] = turn["ended_at"]
    return out


def _compact_read_session_result(
    *,
    device_id: str,
    session_id: str,
    raw: dict[str, Any],
    arguments: dict[str, Any],
) -> dict[str, Any]:
    role = arguments.get("role") if arguments.get("role") in ("user", "assistant") else "all"
    include_thinking = arguments.get("include_thinking") is True
    include_tool_details = arguments.get("include_tool_details") is True
    max_chars = _clamp_int(
        arguments.get("max_chars"),
        DEFAULT_READ_SESSION_MAX_CHARS,
        MIN_READ_SESSION_MAX_CHARS,
        MAX_READ_SESSION_MAX_CHARS,
    )

    raw_turns = [t for t in (raw.get("turns") or []) if isinstance(t, dict)]
    kept = [
        _compact_turn_for_mcp(
            t,
            role=role,
            include_thinking=include_thinking,
            include_tool_details=include_tool_details,
        )
        for t in raw_turns
    ]

    has_more = bool(raw.get("has_more"))
    truncated = False
    while len(kept) > 1 and len(json.dumps(kept, ensure_ascii=False)) > max_chars:
        kept = kept[1:]
        truncated = True
        has_more = True

    char_count = len(json.dumps(kept, ensure_ascii=False))
    if len(kept) == 1 and char_count > max_chars:
        single = dict(kept[0])
        raw_items = single.get("items") if isinstance(single.get("items"), list) else []
        per_item_cap = max(240, (max_chars - 400) // max(1, len(raw_items)))
        trimmed_items: list[dict[str, Any]] = []
        for it in raw_items:
            if not isinstance(it, dict):
                continue
            nxt = dict(it)
            for field_name in ("text", "input", "input_summary", "output", "output_preview"):
                if isinstance(nxt.get(field_name), str):
                    nxt[field_name] = _truncate_text(nxt[field_name], per_item_cap)
            trimmed_items.append(nxt)
        single["items"] = trimmed_items
        kept = [single]
        char_count = len(json.dumps(kept, ensure_ascii=False))
        truncated = True

    oldest_seq = kept[0].get("seq") if kept and isinstance(kept[0].get("seq"), int) else None
    hints: list[str] = []
    if has_more and oldest_seq is not None:
        hints.append(
            f"More older turns exist; call read_session with before_turn_seq={oldest_seq} to load earlier history."
        )
    if not include_tool_details:
        hints.append(
            "Tool payloads are summarized; pass include_tool_details=true with a smaller max_turns to inspect full output."
        )
    if truncated:
        hints.append(f"Response trimmed to stay within max_chars={max_chars}.")

    out: dict[str, Any] = {
        "device_id": device_id,
        "session_id": session_id,
        "turns": kept,
        "returned_turns": len(kept),
        "has_more": has_more,
        "truncated": truncated,
        "char_count": char_count,
        "max_chars": max_chars,
    }
    compact_sess = _compact_session_header(raw.get("session") if isinstance(raw.get("session"), dict) else None, device_id)
    if compact_sess is not None:
        out["session"] = compact_sess
        if compact_sess.get("read_only"):
            reason = compact_sess.get("read_only_reason")
            if reason == "locked_by_other_writer":
                hints.insert(
                    0,
                    "This session is currently locked by another active writer (read-only); do not call send_message until the lock clears.",
                )
            else:
                hints.insert(0, "This session is currently read-only and cannot accept new messages.")
        elif (
            _normalize_session_state(compact_sess.get("status")) == "running"
            and isinstance(compact_sess.get("available_deliveries"), list)
            and compact_sess["available_deliveries"]
        ):
            modes = " or ".join(f"'{m}'" for m in compact_sess["available_deliveries"])
            hints.insert(
                0,
                f"Session is currently running; call wait_session to wait for completion, or send_message with delivery={modes}.",
            )
    if isinstance(raw.get("interactions"), list) and raw["interactions"]:
        out["pending_interactions"] = raw["interactions"]
    if has_more and oldest_seq is not None:
        out["next_before_turn_seq"] = oldest_seq
    if hints:
        out["hint"] = " ".join(hints)
    return out


def _format_mcp_read_file(device_id: str, raw: dict[str, Any]) -> dict[str, Any]:
    path_str = str(raw.get("path") or "")
    encoding = str(raw.get("encoding") or "utf8")
    content = str(raw.get("content") or "")
    size_bytes = int(raw.get("size_bytes") or 0)
    offset_bytes = int(raw.get("offset_bytes") or 0)
    bytes_read = int(raw.get("bytes_read") or 0)
    eof = bool(raw.get("eof"))
    truncated = bool(raw.get("truncated"))
    mtime = raw.get("mtime")

    is_binary = False
    if encoding == "base64":
        try:
            decoded_bytes = base64.b64decode(content, validate=False)
        except Exception:  # noqa: BLE001
            decoded_bytes = b""
        if b"\x00" in decoded_bytes:
            is_binary = True
        elif offset_bytes > 0:
            # Chunk reads after byte 0 are returned as base64 by Device/fs_read even for UTF-8 text.
            try:
                content = decoded_bytes.decode("utf-8", errors="replace")
                encoding = "utf8"
            except Exception:  # noqa: BLE001
                is_binary = True
        else:
            is_binary = True

    if is_binary:
        return {
            "device_id": device_id,
            "path": path_str,
            "encoding": "binary",
            "is_binary": True,
            "content": "",
            "size_bytes": size_bytes,
            "offset_bytes": offset_bytes,
            "bytes_read": 0,
            "eof": True,
            "truncated": False,
            "mtime": mtime,
            "hint": "Binary file; raw bytes are omitted to protect context. Use save_to_drive to transfer this file to Cloud Drive.",
        }

    out: dict[str, Any] = {
        "device_id": device_id,
        "path": path_str,
        "encoding": "utf8",
        "is_binary": False,
        "content": content,
        "size_bytes": size_bytes,
        "offset_bytes": offset_bytes,
        "bytes_read": bytes_read,
        "eof": eof,
        "truncated": truncated,
        "mtime": mtime,
    }
    if not eof:
        next_offset = offset_bytes + bytes_read
        out["next_offset_bytes"] = next_offset
        out["hint"] = f"More content follows; call read_file with offset_bytes={next_offset} to read the next chunk."
    return out


def _extract_session_id(result: dict[str, Any]) -> str | None:
    if isinstance(result.get("session"), dict) and result["session"].get("id"):
        return str(result["session"]["id"])
    raw = result.get("session_id") or result.get("id")
    return str(raw) if raw else None


def _rpc_result(req_id: Any, result: dict[str, Any]) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _rpc_error(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}
