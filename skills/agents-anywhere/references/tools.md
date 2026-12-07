# Agents Anywhere MCP Reference

## 1. Connecting to Agents Anywhere MCP

Agents Anywhere exposes a unified 22-tool MCP surface in two modes:

### Option A: Cloud MCP (Cross-Device, OAuth 2.1 + PKCE)
- **Endpoint**: `https://<your-domain>/mcp` (e.g. `https://v3.agents-anywhere.com/mcp`)
- **Discovery**:
  - `GET /.well-known/oauth-protected-resource`
  - `GET /.well-known/oauth-authorization-server`
  - Dynamic Client Registration: `POST /oauth/register`
- **Scopes** (kept minimal — no extra scope sprawl):
  - `devices:read` — `list_devices`, `list_agents`, `list_projects`, `list_files`, `search_files`, `read_file`, `list_drive_files`, `list_terminals`, `terminal_read`
  - `sessions:read` — `list_sessions`, `read_session`, `wait_session`
  - `sessions:write` — `create_session`, `send_message`, `stop_session`, `write_file`, `save_to_drive`, `run_shell`, `open_terminal`, `terminal_write`, `close_terminal`
  - `approvals:answer` — `answer_approval` (**unchecked by default** on the OAuth consent screen)
- **Device Scope**: Grants can be restricted to specific normal-mode `device_ids` (each device also enforces its own local `allow_mcp` switch). Encrypted devices can never be selected or accessed via MCP.
- **`device_id` parameter**: Required on single-device tools; omitted on account-wide tools (`list_devices`, `list_sessions`, `list_drive_files`).

### Option B: Local Connector MCP (Single Machine, Offline-Capable)
- **Loopback Streamable HTTP**: `http://127.0.0.1:18940/mcp` (Bearer token stored in `<dataDir>/local-mcp.json` with `0600` permissions; visible in Desktop **Settings › Local** or **Device Settings › Permissions**).
- **Stdio Bridge** (for Claude Desktop / Cursor / Codex):
  ```json
  {
    "mcpServers": {
      "agents-anywhere": {
        "command": "aa-connector",
        "args": ["mcp", "serve"]
      }
    }
  }
  ```
- **`device_id` parameter**: Optional on local MCP (automatically targets the local machine when omitted).
- **Security**: Disabled automatically in `encrypted` mode; can be toggled or token-rotated anytime in Desktop or CLI (`aa-connector mcp ...`).

---

## 2. Detailed Tool Contracts

### `list_devices` (`devices:read`, read-only)
- **Inputs**: `query?` (name/id/platform substring), `presence?` (`"online" | "offline"`), `limit?` (1–200, default 50), `offset?` (default 0).
- **Returns**: `{ devices: [{ id, name, platform, presence, summary?, default_cwd?, agents? }], total, offset, limit, has_more, next_offset? }`.

### `list_agents` (`devices:read`, read-only)
- **Inputs**: `device_id` (required on cloud, optional on local).
- **Returns**: `{ device_id, agents: [{ id, name, status, auth_status?, can_create_session?, installed, enabled, error_message? }] }`.

### `list_projects` (`devices:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local), `query?`, `include_archived?` (default `false`), `limit?` (1–200, default 50), `offset?` (default 0).
- **Returns**: `{ device_id, default_cwd, projects: [{ id, name, cwd, pinned, archived?, updated_at? }], total, offset, limit, has_more, next_offset? }`.

### `list_sessions` (`sessions:read`, read-only)
- **Inputs**: `device_ids?`, `agent?`, `cwd?`, `query?`, `state?` (`"idle" | "running" | "waiting" | "error"`), `updated_after?` (ISO-8601 or epoch ms), `limit?` (1–100, default 20), `offset?` (default 0).
- **Returns**: `{ sessions: [{ id, title, agent, device_id, device_name, cwd, state, unread, pinned, updated_at }], total, offset, limit, has_more, next_offset?, devices? }`.

### `read_session` (`sessions:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `max_turns?` (1–50, default 6), `before_turn_seq?` (paginate older turns), `role?` (`"all" | "user" | "assistant"`), `include_thinking?` (default `false`), `include_tool_details?` (default `false`), `max_chars?` (2000–120000, default 24000).
- **Returns**:
  - `session`: `{ id, device_id, title, agent, cwd, branch?, status, turn_count?, read_only?, read_only_reason?, selections?, updated_at }`
  - `pending_interactions?`: pending approvals or form questions with `id` and `actions`
  - `turns`: compact chronological slice
  - `returned_turns`, `has_more`, `next_before_turn_seq?`, `truncated`, `char_count`, `max_chars`, `hint?`

### `wait_session` (`sessions:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `timeout_seconds?` (default 25; max 55 cloud / 90 local), `after_turn_seq?` (integer >= 0), `include_thinking?`, `include_tool_details?`, `max_chars?`.
- **Settled conditions**:
  - `pending_interactions` non-empty or `status === "waiting"`
  - `status === "error"`
  - `session.read_only === true`
  - `status === "idle"` (and `latest_turn_seq > after_turn_seq` whenever `after_turn_seq` is specified)
- **Returns**: Same bounded payload as `read_session` plus `{ status, settled, timed_out, elapsed_ms, latest_turn_seq? }`.

### `create_session` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `agent`, `cwd?` (omit for default/scratch workspace), `title?`, `prompt?` (initial message to start turn 1 immediately), `selections?` (e.g. `{"model": "..."}`).
- **Returns**: `{ device_id, session_id, session, send_result? }`.

### `send_message` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `text`, `delivery?` (`"auto" | "steer" | "queue"`).
- **Returns**: `{ device_id, session_id, outcome, ... }`. Fails if the session is read-only (e.g. `locked_by_other_writer`).

### `stop_session` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `session_id`.
- **Returns**: `{ device_id, session_id, ok: true }`.

### `answer_approval` (`approvals:answer`)
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `approval_id`, `action_id?` (recommended — exact `actions[].id`), `decision?` (alias for `action_id`), `answers?` (object for structured `form` interactions), `reason?` (string for `text_input` or denial explanation). At least one of `action_id` or `decision` is required.
- **Returns**: `{ device_id, session_id, resolved: boolean }`.

### `list_files` (`devices:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local), `path` (supports `~`, POSIX/Windows paths, and `/` for Windows drives root), `show_hidden?` (default `false`), `query?`, `limit?` (1–500, default 100), `offset?` (default 0).
- **Returns**: `{ device_id, path, parent, entries: [{ name, path, kind, is_dir, is_symlink, size_bytes, mtime }], total, offset, limit, has_more, next_offset?, source_truncated }`.

### `search_files` (`devices:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local), `cwd`, `query`, `max_results?` (1–200, default 50).
- **Returns**: `{ device_id, root, entries, truncated }`.

### `read_file` (`devices:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local), `path`, `offset_bytes?` (default 0), `max_bytes?` (1024–262144, default 32768).
- **Returns**: `{ device_id, path, encoding: "utf8" | "binary", is_binary, content, size_bytes, offset_bytes, bytes_read, eof, truncated, next_offset_bytes?, mtime, hint? }`. Binary files omit raw bytes and suggest `save_to_drive`.

### `write_file` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `path`, `content`, `encoding?` (`"utf8" | "base64"`, default `"utf8"`).
- **Returns**: `{ device_id, path, size_bytes, mtime, sha256 }`.

### `list_drive_files` (`devices:read`, read-only, Cloud MCP)
- **Inputs**: `folder?` (default `"/"`), `query?`, `limit?` (1–200, default 50), `offset?` (default 0).
- **Returns**: `{ path, ref, folders, files: [{ id, name, path, ref, filename, mime_type, size_bytes, source_device_id, created_at, expires_at }], total_files, offset, limit, has_more, next_offset?, quota }`.

### `save_to_drive` (`sessions:write`, Cloud MCP)
- **Inputs**: `device_id`, `file_path`, `drive_folder?`, `filename?`, `on_conflict?` (`"rename" | "replace" | "fail"`, default `"rename"`).
- **Returns**: `{ device_id, source_path, file: { id, name, path, ref, filename, mime_type, size_bytes, sha256, expires_at } }`. Streams directly from Connector to Cloud Drive object storage.

### `run_shell` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `command`, `cwd?`, `timeout_seconds?` (1–120, default 30), `max_output_chars?` (512–128000, default 16000), `shell?`.
- **Returns**: `{ device_id, command, cwd, exit_code, signal, timed_out, stdout, stderr, truncated, duration_ms }`.

### `list_terminals` (`devices:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local).
- **Returns**: `{ device_id, terminals: [{ id, title, cwd, shell, cols, rows, created_at, running, exit_code, signal, exited_at, pid, mode, owner, ... }] }`.

### `open_terminal` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `cwd?`, `command?`, `title?`, `cols?` (default 120), `rows?` (default 36), `shell?`, `wait_ms?` (0–15000, default 600).
- **Returns**: `{ device_id, terminal_id, terminal, initial_output? }`.

### `terminal_read` (`devices:read`, read-only)
- **Inputs**: `device_id` (required cloud, optional local), `terminal_id`, `mode?` (`"screen" | "delta"`, default `"screen"`), `after_seq?`, `max_chars?` (512–64000, default 16000), `wait_ms?` (0–15000, default 0).
- **Returns**: `{ device_id, terminal_id, running, exit_code, signal, mode, resumed, text, next_seq, truncated, cols, rows, cursor, alt_screen }`.

### `terminal_write` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `terminal_id`, `data`, `press_enter?` (default `false`), `wait_ms?` (0–15000, default 600), `max_chars?` (512–64000, default 16000).
- **Returns**: `{ device_id, terminal_id, written_bytes, running, exit_code, signal, text, delta_text, next_seq, truncated }`.

### `close_terminal` (`sessions:write`)
- **Inputs**: `device_id` (required cloud, optional local), `terminal_id`.
- **Returns**: `{ device_id, terminal_id, closed: true }`.
