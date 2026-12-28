# Agents Anywhere Orches CLI & MCP Reference

## 1. Connecting with Orches CLI (Recommended)

`orches` (TypeScript CLI bundled with a shared Node runtime inside Agents Anywhere Desktop, or installed standalone via `anywhere-cli`) is a fast CLI proxy over Agents Anywhere MCP. It reuses your existing Agents Anywhere Connector credentials (`~/.agents-anywhere/connector-v3`, shared with Agents Anywhere Desktop and `anywhere-cli`), eliminating incompatible MCP client & OAuth setup across different coding agents.

By default, `orches` outputs **compact Natural Language** designed for both coding agents and humans (exact inline IDs/paths, explicit read-only/approval constraints, and CLI-native `Next:` hints). Pass `--json` whenever you want strict machine-readable JSON.

### Transport & Credential Resolution
1. **Smart `auto` routing (default)**:
   - When signed in with `full` access, reads the cached `aamcp_...` OAuth token directly from `<dataDir>/orches-mcp-auth.json` (mode `0600`) without spawning or polling Connector on hot-path calls, and transparently re-provisions via LocalAdmin HTTP + OAuth 2.1 PKCE on HTTP 401.
   - Whenever a target `device_id` matches this machine's running Local MCP (`<dataDir>/local-mcp.json`) on a non-Cloud-Drive / non-Group tool, `orches` automatically takes the **loopback `127.0.0.1` fast-path** (~10–25ms).
   - Cross-device queries, Cloud Drive tools, and Cloud Group tools route to `<server_url>/mcp`.
2. **Local mode (`--local` or automatic fallback when offline / `device`-only)**:
   - Reads `<dataDir>/local-mcp.json` (`http://127.0.0.1:<port>/mcp`) from a running local Connector (requires local MCP enabled; also works on an encrypted-mode machine if the owner explicitly enabled local loopback MCP, while Cloud `/mcp` stays disabled).
   - `device_id` is optional in local mode and automatically targets this machine.
   - Cloud Drive tools (`drive ls` / `drive save`) and Group tools (`group ls|status|members|read|catchup|reply|post|artifact`) require Cloud mode.
3. **Direct override**:
   - Pass `--endpoint <url> --token <bearer>` or set `ORCHES_MCP_URL` / `ORCHES_MCP_TOKEN`.

### Global CLI Flags
- `--json`: emit strict structured JSON (`{ "ok": true, "mode": "cloud"|"local"|"direct", "tool": "...", "data": ... }`) instead of default compact Natural Language
- `--cloud` / `--local`: force Cloud `/mcp` or Local Connector MCP
- `--data-dir <dir>`: override Connector data directory (default `~/.agents-anywhere/connector-v3`, or `AA_CONNECTOR_DATA_DIR`)
- `--scopes <s1,s2,...>`: override Cloud MCP scopes (default `devices:read,sessions:read,sessions:write,approvals:answer`, or `ORCHES_MCP_SCOPES`)
- `--non-interactive`: never block or prompt interactively

### Setup & Ergonomics Commands
- `orches status [--no-probe] [--json]` — show resolved mode, account, server URL, default device, local MCP status, and live tool count.
- `orches login [--server <url>] [--access-level full|device] [--wait] [--no-browser]` — sign in via device login (defaults to official cloud and `full` access for cross-device Cloud orchestration).
- `orches logout [--unbind] [--cache-only]` — clear cached MCP token (and sign out Connector unless `--cache-only`).
- `orches use [<device_name_or_id> | --clear]` — save or clear a default device (also settable via `ORCHES_DEVICE`; device names and ID prefixes resolve automatically).
- `orches skill status [--json]` — inspect where the `agents-anywhere` skill is installed.
- `orches skill print [--ref tools]` — print `SKILL.md` or `references/tools.md` to stdout.
- `orches skill install [--target all|agents|claude|codex|cursor|opencode|gemini|qwen|workbuddy|codebuddy|pi|omp|kimi|copilot] [--dir <path>] [--dry-run]` — install this skill for local coding agents.
- `orches completion <zsh|bash|fish>` — print shell tab-completion script.
- **Exit codes**: `0` ok, `1` runtime/tool error, `2` usage error, `3` not authenticated / Connector not running, `4` forbidden / read-only lock / encrypted mode, `124` timeout (`sessions wait` / `exec`).

---

## 2. Detailed Tool Contracts (30 MCP Tools)

Every `orches` resource command maps 1:1 to an underlying MCP tool (and can always be invoked directly via `orches call <tool_name> '<json>' --json`).

### `list_devices` (`devices:read`, read-only)
- **CLI**: `orches devices [--query Q] [--presence online|offline] [--limit N] [--offset N]`
- **Inputs**: `query?` (name/id/platform substring), `presence?` (`"online" | "offline"`), `limit?` (1–200, default 50), `offset?` (default 0).
- **Returns**: `{ devices: [{ id, name, platform, presence, summary?, default_cwd?, agents? }], total, offset, limit, has_more, next_offset? }`.

### `list_agents` (`devices:read`, read-only)
- **CLI**: `orches agents [device_id]`
- **Inputs**: `device_id` (required on cloud, optional on local).
- **Returns**: `{ device_id, agents: [{ id, name, status, auth_status?, can_create_session?, installed, enabled, error_message? }] }`.

### `list_projects` (`devices:read`, read-only)
- **CLI**: `orches projects [device_id] [--query Q] [--include-archived] [--limit N] [--offset N]`
- **Inputs**: `device_id` (required cloud, optional local), `query?`, `include_archived?` (default `false`), `limit?` (1–200, default 50), `offset?` (default 0).
- **Returns**: `{ device_id, default_cwd, projects: [{ id, name, cwd, pinned, archived?, updated_at? }], total, offset, limit, has_more, next_offset? }`.

### `list_sessions` (`sessions:read`, read-only)
- **CLI**: `orches sessions [ls|list] [--device ID]... [--agent A] [--cwd DIR] [--query Q] [--state idle|running|waiting|error] [--updated-after TS] [--limit N] [--offset N]`
- **Inputs**: `device_ids?`, `agent?`, `cwd?`, `query?`, `state?` (`"idle" | "running" | "waiting" | "error"`), `updated_after?` (ISO-8601 or epoch ms), `limit?` (1–100, default 20), `offset?` (default 0).
- **Returns**: `{ sessions: [{ id, handle?, title, agent, device_id, device_name, cwd, state, unread, pinned, updated_at }], total, offset, limit, has_more, next_offset?, devices? }`.
- **Short addressing**: `orches` caches stable handles (`s1`, `s2`, …), 1-based list indices (`1`, `2`, …), and `last_session` in `<dataDir>/orches-cache.json`. Natural-language output prints shortened 8-char ID prefixes while `--json` preserves full IDs.

### `read_session` (`sessions:read`, read-only)
- **CLI**: `orches sessions read [device] [session] [--max-turns N] [--before-turn N] [--role all|user|assistant] [--include-thinking] [--include-tool-details] [--max-chars N]` (omit `[session]` for last session, or pass `s1`, `1`, prefix, title, or full ID)
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `max_turns?` (1–50, default 6), `before_turn_seq?` (paginate older turns), `role?` (`"all" | "user" | "assistant"`), `include_thinking?` (default `false`), `include_tool_details?` (default `false`), `max_chars?` (2000–120000, default 24000).
- **Returns**:
  - `session`: `{ id, device_id, title, agent, cwd, branch?, status, turn_count?, read_only?, read_only_reason?, selections?, updated_at }`
  - `pending_interactions?`: pending approvals or form questions with `id` and `actions`
  - `turns`: compact chronological slice
  - `returned_turns`, `has_more`, `next_before_turn_seq?`, `truncated`, `char_count`, `max_chars`, `hint?`

### `wait_session` (`sessions:read`, read-only)
- **CLI**: `orches sessions wait [device] [session] [--timeout N] [--after-turn N] [--include-thinking] [--include-tool-details] [--max-chars N]`
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `timeout_seconds?` (default 25; max 55 cloud / 90 local), `after_turn_seq?` (integer >= 0), `include_thinking?`, `include_tool_details?`, `max_chars?`.
- **Settled conditions**:
  - `pending_interactions` non-empty or `status === "waiting"`
  - `status === "error"`
  - `session.read_only === true`
  - `status === "idle"` (and `latest_turn_seq > after_turn_seq` whenever `after_turn_seq` is specified)
- **Returns**: Same bounded payload as `read_session` plus `{ status, settled, timed_out, elapsed_ms, latest_turn_seq? }`.

### `create_session` (`sessions:write`)
- **CLI**: `orches sessions create [device] <agent> [--cwd DIR] [--title T] [--prompt P | --prompt-file F | --stdin] [--model M] [--mode M] [--selection K=V]... [--idempotency-key KEY] [-w|--wait] [--timeout N]`
- **Inputs**: `device_id` (required cloud, optional local), `agent`, `cwd?` (omit for default/scratch workspace), `title?`, `prompt?` (initial message to start turn 1 immediately), `selections?` (e.g. `{"model": "..."}`), `idempotency_key?` (aliases `client_request_id`, `client_msg_id`; max 128 chars; auto-generated by `orches` CLI as `req_<uuid>` and deduplicated for 15 min across Cloud & Local MCP).
- **Returns**: `{ device_id, session_id, session, idempotency_key?, deduplicated?, send_result? }`.

### `send_message` (`sessions:write`)
- **CLI**: `orches sessions send [device] [session] [text | -] [--text T | --stdin] [--delivery auto|steer|queue] [--client-msg-id KEY] [-w|--wait] [--timeout N]`
  - Prefer `orches sessions send [s1] - <<'EOF' ... EOF` (or `--stdin`) for multi-line or quote/backtick-heavy prompts.
  - Write safety: refuses ambiguous prefix/title matches and always echoes resolved device name, session title, short handle, short ID, and `client_msg_id`.
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `text`, `delivery?` (`"auto" | "steer" | "queue"`), `client_msg_id?` (alias `idempotency_key`; max 128 chars; auto-generated by `orches` CLI as `msg_<uuid>` and deduplicated by `(session, key)` for 15 min).
- **Returns**: `{ device_id, session_id, client_msg_id?, deduplicated?, outcome, ... }`. Fails if the session is read-only (e.g. `locked_by_other_writer`).

### `stop_session` (`sessions:write`)
- **CLI**: `orches sessions stop [device] [session]`
- **Inputs**: `device_id` (required cloud, optional local), `session_id`.
- **Returns**: `{ device_id, session_id, ok: true }`.

### `answer_approval` (`approvals:answer`)
- **CLI**: `orches sessions approve [device] [session] <approval_id> [--action ID] [--decision ID] [--answers JSON] [--reason TEXT]`
- **Inputs**: `device_id` (required cloud, optional local), `session_id`, `approval_id`, `action_id?` (recommended — exact `actions[].id`), `decision?` (alias for `action_id`), `answers?` (object for structured `form` interactions), `reason?` (string for `text_input` or denial explanation). At least one of `action_id` or `decision` is required.
- **Returns**: `{ device_id, session_id, resolved: boolean }`.

### `list_groups` (`sessions:read`, read-only, Cloud MCP)
- **CLI**: `orches group ls [--archived|--include-archived] [--json]`
- **Inputs**: `include_archived?` (boolean, default `false`).
- **Returns**: `{ rooms: [{ room, handle?, unread_count, last_event_seq, last_event_preview?, last_event_at?, participant_count, active_agent_count, pending_interaction_count, read_cursor }] }`.
- **Short addressing**: `orches` caches stable handles (`g1`, `g2`, …) and `last_group` in `<dataDir>/orches-groups-cache.json`.

### `get_group_status` (`sessions:read`, read-only, Cloud MCP)
- **CLI**: `orches group status [group] [--json]`
- **Inputs**: `room_id` (`rm_...`; CLI resolves `g1`, prefix, title, `AA_GROUP_ID`, or last group).
- **Returns**: `{ room, participants, read_cursor, viewer_capabilities }`.

### `list_group_members` (`sessions:read`, read-only, Cloud MCP)
- **CLI**: `orches group members [group] [--json]`
- **Inputs**: `room_id`.
- **Returns**: `{ room_id, title, members: [{ id, kind, handle, display_name, role, is_leader, activity, device_id?, device_name?, session_id?, agent_id?, agent_name?, cwd?, user_id? }] }`.

### `read_group_messages` (`sessions:read`, read-only, Cloud MCP)
- **CLI**: `orches group read [group] [--after-seq N] [--before-seq N] [-n LIMIT] [--json]`
- **Inputs**: `room_id`, `after_seq?` (integer >= 0), `before_seq?` (integer >= 1), `limit?` (1–200, default 50).
- **Returns**: `{ room_id, events, deliveries, has_more }` (uncollapsed atomic stream including messages, `private_chat` notices, interaction cards, and system events).

### `catchup_group` (`sessions:write`, Cloud MCP)
- `orches group catchup [group] [--as HANDLE] [--limit N] [--json]`. Supply `--as` or set `AA_GROUP_HANDLE`.
- Pass `room_id`, `as_handle` and optional `limit` (1–200, default 50). This advances the Agent cursor. Use `group read` for a non-consuming history query.
- Returns `events`, `artifacts`, optional `members`, `pending_deliveries`, `after_seq`, `read_seq` and `has_more`. Repeat while `has_more`. `pending_deliveries` lists the 20 most recent unexpired requests awaiting a reply, oldest first. It omits completed turns that produced no answer. Private notices only refer to sessions on the same device with the same owner.

### `post_group_message` (`sessions:write`, Cloud MCP)
- Reply directly via `orches group reply <delivery_id> [text | -] [--text T | --stdin | --prompt-file F] [--client-msg-id KEY] [--json]`. Pass `content` and `delivery_id` or `in_reply_to_delivery_ids` to MCP. The server resolves the room, Agent and thread and checks access. Retry with the same key.

- **CLI**: `orches group post [group] [text | -] [--text T | --stdin | --prompt-file F] [--as <handle>] [--delivery auto|queue|defer|interrupt] [--reply-to-seq N] [--reply-to-delivery-id ID] [--client-msg-id KEY] [--json]`
- **Inputs**: `room_id`, `content`, `as_handle?` (omit to post as authenticated human; falls back to `AA_GROUP_HANDLE` in CLI — pass `--as ""`, `--as human`, or `--as self` to override), `mentions?`, `delivery?` (`"queue" | "defer" | "interrupt"`; omit / `--delivery auto` for room default), `client_msg_id?`, `reply_to_seq?`, `in_reply_to_delivery_ids?` (repeat `--reply-to-delivery-id`), `mention_participant_ids?`. Use the channel named in the prompt, including `orches-alpha` for Alpha.
- **Returns**: `{ event, deliveries, deduplicated }`.

### `publish_group_artifact` (`sessions:write`, Cloud MCP)
- Run `orches group artifact push <group> --kind <kind> [--title T] [--summary TEXT] [--as HANDLE] [--client-artifact-id KEY] [--no-message] [--json]`. Use `orches-alpha` on Alpha.
- Pass `room_id`, `kind`, and `client_artifact_id` to MCP. Optional fields are `title`, `summary`, `as_handle`, and `post_message` (defaults to true). Reuse the key for retries. Returns `{ artifact, event?, deduplicated }`.
- For `github_pr` and `github_issue`, use `--url` to infer `repo` and `number`, or pass `--repo org/repo --number 42`. GitHub cards require HTTPS on `github.com` or `www.github.com`. Use `--kind link` for GitHub Enterprise and self-hosted Git URLs. Add `--state` to GitHub cards if known. For `git_branch`, provide `--repo` and `--branch`, optionally `--commit-sha` and `--url`. For `link`, provide an HTTP(S) URL.
- For `drive_file`, use `--drive-file` with the `file.id` from `save_to_drive` (MCP field `drive_file_id`). Only share your own unencrypted transfers intended for every current and future member.

### `list_group_artifacts` (`sessions:read`, Cloud MCP)
- Run `orches group artifact list <group> [--kind KIND] [--cursor ID] [--limit N] [--json]`.
- Pass `room_id`, optional `kind`, `cursor`, and `limit` (1–100). Returns active `artifacts` newest first, `archivable_artifact_ids`, and `next_cursor` for the same filter.

### `list_files` (`devices:read`, read-only)
- **CLI**: `orches files ls <device_id> <path> [--hidden] [--query Q] [--limit N] [--offset N]`
- **Inputs**: `device_id` (required cloud, optional local), `path` (supports `~`, POSIX/Windows paths, and `/` for Windows drives root), `show_hidden?` (default `false`), `query?`, `limit?` (1–500, default 100), `offset?` (default 0).
- **Returns**: `{ device_id, path, parent, entries: [{ name, path, kind, is_dir, is_symlink, size_bytes, mtime }], total, offset, limit, has_more, next_offset?, source_truncated }`.

### `search_files` (`devices:read`, read-only)
- **CLI**: `orches files search <device_id> <cwd> <query> [--max-results N]`
- **Inputs**: `device_id` (required cloud, optional local), `cwd`, `query`, `max_results?` (1–200, default 50).
- **Returns**: `{ device_id, root, entries, truncated }`.

### `read_file` (`devices:read`, read-only)
- **CLI**: `orches files read <device_id> <path> [--offset-bytes N] [--max-bytes N]`
- **Inputs**: `device_id` (required cloud, optional local), `path`, `offset_bytes?` (default 0), `max_bytes?` (1024–262144, default 32768).
- **Returns**: `{ device_id, path, encoding: "utf8" | "binary", is_binary, content, size_bytes, offset_bytes, bytes_read, eof, truncated, next_offset_bytes?, mtime, hint? }`. Binary files omit raw bytes and suggest `save_to_drive`.

### `write_file` (`sessions:write`)
- **CLI**: `orches files write <device_id> <path> [--content TEXT | --from LOCAL_FILE | --stdin] [--encoding utf8|base64]`
- **Inputs**: `device_id` (required cloud, optional local), `path`, `content`, `encoding?` (`"utf8" | "base64"`, default `"utf8"`).
- **Returns**: `{ device_id, path, size_bytes, mtime, sha256 }`.

### `list_drive_files` (`devices:read`, read-only, Cloud MCP)
- The default table shows each file’s `drv_…` in the `ID` column. Pass that ID to `group artifact push <group> --kind drive_file --drive-file <id>`.
- **CLI**: `orches drive ls [folder] [--query Q] [--limit N] [--offset N]`
- **Inputs**: `folder?` (default `"/"`), `query?`, `limit?` (1–200, default 50), `offset?` (default 0).
- **Returns**: `{ path, ref, folders, files: [{ id, name, path, ref, filename, mime_type, size_bytes, source_device_id, created_at, expires_at }], total_files, offset, limit, has_more, next_offset?, quota }`.

### `save_to_drive` (`sessions:write`, Cloud MCP)
- Default output includes the Cloud Drive reference and `file.id` in parentheses. Use the `drv_…` ID for `--drive-file`.
- **CLI**: `orches drive save <device_id> <file_path> [--folder DIR] [--filename NAME] [--on-conflict rename|replace|fail]`
- **Inputs**: `device_id`, `file_path`, `drive_folder?`, `filename?`, `on_conflict?` (`"rename" | "replace" | "fail"`, default `"rename"`).
- **Returns**: `{ device_id, source_path, file: { id, name, path, ref, filename, mime_type, size_bytes, sha256, expires_at } }`. Streams directly from Connector to Cloud Drive object storage.

### `run_shell` (`sessions:write`)
- **CLI**: `orches exec <device_id> [--cwd DIR] [--timeout N] [--max-output-chars N] [--shell SH] -- <command...>`
- **Inputs**: `device_id` (required cloud, optional local), `command`, `cwd?`, `timeout_seconds?` (1–120, default 30), `max_output_chars?` (512–128000, default 16000), `shell?`.
- **Returns**: `{ device_id, command, cwd, exit_code, signal, timed_out, stdout, stderr, truncated, duration_ms }`.

### `list_terminals` (`devices:read`, read-only)
- **CLI**: `orches term ls <device_id>`
- **Inputs**: `device_id` (required cloud, optional local).
- **Returns**: `{ device_id, terminals: [{ id, title, cwd, shell, cols, rows, created_at, running, exit_code, signal, exited_at, pid, mode, owner, ... }] }`.

### `open_terminal` (`sessions:write`)
- **CLI**: `orches term open <device_id> [--cwd DIR] [--command CMD] [--title T] [--cols N] [--rows N] [--shell SH] [--wait-ms N]`
- **Inputs**: `device_id` (required cloud, optional local), `cwd?`, `command?`, `title?`, `cols?` (default 120), `rows?` (default 36), `shell?`, `wait_ms?` (0–15000, default 600).
- **Returns**: `{ device_id, terminal_id, terminal, initial_output? }`.

### `terminal_read` (`devices:read`, read-only)
- **CLI**: `orches term read <device_id> <terminal_id> [--mode screen|delta] [--after-seq N] [--max-chars N] [--wait-ms N]`
- **Inputs**: `device_id` (required cloud, optional local), `terminal_id`, `mode?` (`"screen" | "delta"`, default `"screen"`), `after_seq?`, `max_chars?` (512–64000, default 16000), `wait_ms?` (0–15000, default 0).
- **Returns**: `{ device_id, terminal_id, running, exit_code, signal, mode, resumed, text, next_seq, truncated, cols, rows, cursor, alt_screen }`.

### `terminal_write` (`sessions:write`)
- **CLI**: `orches term write <device_id> <terminal_id> <data> [--enter] [--wait-ms N] [--max-chars N]`
- **Inputs**: `device_id` (required cloud, optional local), `terminal_id`, `data`, `press_enter?` (default `false`), `wait_ms?` (0–15000, default 600), `max_chars?` (512–64000, default 16000).
- **Returns**: `{ device_id, terminal_id, written_bytes, running, exit_code, signal, text, delta_text, next_seq, truncated }`.

### `close_terminal` (`sessions:write`)
- **CLI**: `orches term close <device_id> <terminal_id>`
- **Inputs**: `device_id` (required cloud, optional local), `terminal_id`.
- **Returns**: `{ device_id, terminal_id, closed: true }`.

---

## 3. Clickable In-App Navigation Links (`aa://`)

Agents Anywhere Web, Desktop, iOS, and Android render canonical `aa://` Markdown links (as well as allowlisted app-relative links) as clickable navigation controls so users can jump straight to a conversation, group room, device tab, new-session composer, Cloud Drive folder, Orches, Settings section, or Help guide.

`orches` CLI automatically emits ready-to-paste `Link: aa://...` lines on `devices`, `sessions`, `sessions create`, `sessions read`, `sessions wait`, `sessions send`, and `group ls|status|read|catchup|reply|post`.

| Destination | Canonical `aa://` Format | Notes |
| --- | --- | --- |
| Conversation | `[Title](aa://sessions/<device_id>/<session_id>)` | Percent-encode `:` as `%3A` (both encoded and unencoded `:` are accepted) |
| Collaboration Group | `[Group Title](aa://groups/<room_id>)` | Jumps straight to the group room on Web, Desktop, iOS, and Android |
| Device (or specific tab) | `[MacBook](aa://devices/<device_id>)` or `aa://devices/<device_id>?tab=<tab>` | Allowed `tab`: `overview`, `conversations`, `terminals`, `files`, `previews`, `logs` |
| Device settings | `aa://devices/<device_id>?settings=<section>` | Allowed `settings`: `general`, `lan`, `permissions`, `encryption`, `sharing`, `hidden` |
| New conversation | `aa://new?device=<device_id>&agent=<agent>&cwd=<encoded_cwd>` | All query params optional; percent-encode spaces/paths |
| Cloud Drive | `aa://drive` or `aa://drive/<encoded/path>` (or `drive:/...` for file refs) | Uses `drive:/...` directly for `save_to_drive` refs |
| Orches | `aa://orches` or `aa://orches/<conversation_id>` | Opens Orches page (or specific Orches thread on Web/Desktop) |
| Settings | `aa://settings` or `aa://settings/<section>` | Allowed sections: `account`, `providers`, `cloudServices`, `orches`, `apps`, `syncPin`, `general`, `notifications`, `advanced`, `developer`, `about` |
| Help Center | `aa://help` or `aa://help/<slug>` | Lowercase kebab-case slug, 1–2 segments (e.g. `orches`, `local-direct`, `agents/codex`) |

- **Security boundary**: Auth/OAuth/admin/claim/share paths (`/admin`, `/auth/*`, `/oauth/*`, `/claim`, `/share/*`), path traversal (`..`), control chars, and arbitrary POSIX paths (`/Users/...`) are never treated as `aa://` app routes (POSIX file paths continue to open in the file preview panel as usual).

---

## 4. Appendix: Native MCP Setup (Optional Fallback)

If a client prefers native MCP instead of `orches`:

### Option A: Cloud MCP (Cross-Device, OAuth 2.1 + PKCE)
- **Endpoint**: `https://<your-domain>/mcp` (e.g. `https://v3.agents-anywhere.com/mcp`)
- **Discovery**:
  - `GET /.well-known/oauth-protected-resource`
  - `GET /.well-known/oauth-authorization-server`
  - Dynamic Client Registration: `POST /oauth/register`
- **Scopes**: `devices:read`, `sessions:read`, `sessions:write`, `approvals:answer` (unchecked by default on consent screen).

### Option B: Local Connector MCP (Single Machine, Offline-Capable)
- **Loopback Streamable HTTP**: `http://127.0.0.1:18940/mcp` (Bearer token in `<dataDir>/local-mcp.json`, mode `0600`).
- **Stdio Bridge**:
  ```json
  {
    "mcpServers": {
      "agents-anywhere": {
        "command": "anywhere-cli",
        "args": ["mcp", "serve"]
      }
    }
  }
  ```
