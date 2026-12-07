---
name: agents-anywhere
description: |
  Orchestrate coding agents (Claude Code, Codex, DSH, and custom ACP/AAP agents), read/write device files, transfer files to Cloud Drive, run one-shot shell commands, and drive persistent interactive terminals across connected machines using Agents Anywhere MCP (Cloud OAuth `/mcp` or Local Connector MCP). Use when the user asks to inspect connected devices, projects, files, terminals, or coding sessions, read or summarize agent history, dispatch tasks to remote or local agents, run commands or interactive shells on a device, transfer files to Cloud Drive, wait for agent runs to finish, stop running turns, or handle pending approvals/interactions.
---

# Agents Anywhere MCP Orchestration

Use this skill when connected to an **Agents Anywhere** MCP server (either Cloud `/mcp` over OAuth 2.1 or Local Connector `http://127.0.0.1:<port>/mcp` / `aa-connector mcp serve` stdio bridge).

## Core Principles

1. **Discover before acting — never guess IDs or paths.**
   - Call `list_devices` first to see authorized online devices.
   - Call `list_agents` and `list_projects` on the target device before calling `create_session`.
   - Encrypted (E2EE) devices are intentionally excluded from MCP and never appear; do not claim access to them or ask for keys.

2. **Keep history reads context-safe.**
   - Use `list_sessions` with `agent`, `cwd`, `query`, or `state` filters and `offset`/`limit` pagination (default 20). Never dump every session at once.
   - Use `read_session` with its safe defaults (`max_turns=6`, `max_chars=24000`, `include_tool_details=false`, `include_thinking=false`).
   - Load older history incrementally with `before_turn_seq` using `next_before_turn_seq` from the prior call.
   - Only pass `include_tool_details=true` (with a small `max_turns`, e.g. 2–3) when diagnosing a specific failing command or patch.

3. **Dispatch and wait cleanly (no tight polling loops).**
   - For a new task, pass `prompt` directly to `create_session` so session creation and the initial message happen in one call. Omit `cwd` only when the user wants a temporary scratch workspace.
   - After `create_session` (with `prompt`) or `send_message`, call `wait_session` to wait for the turn to settle (`idle`, `waiting`, `error`, or `read_only`).
   - When continuing an existing session, pass `after_turn_seq` (the last completed turn's `seq`) to `wait_session` so it waits for the *new* turn instead of returning immediately on the previous idle turn.
   - If `wait_session` returns `timed_out: true`, either call `wait_session` again or report intermediate progress—never spam `read_session` in a tight loop.

4. **Respect read-only locks (`locked_by_other_writer`).**
   - Check `session.read_only` and `session.read_only_reason` returned by `read_session` / `wait_session`.
   - When `read_only_reason` is `"locked_by_other_writer"` (e.g. another Codex CLI/app process holds the thread's writer lock), **do not call `send_message`**. Report the read-only state, summarize the latest turns, and offer to open a fresh session if the user wants to continue work.

5. **Handle pending approvals and questions safely.**
   - When `pending_interactions` is non-empty, inspect each interaction's title, summary, and `actions`.
   - Unless the user explicitly pre-authorized answering approvals, summarize the pending request and confirm with the user before calling `answer_approval`.
   - Pass `action_id` matching `pending_interactions[].actions[].id`. For structured form/question prompts (such as multi-choice questions), pass `answers` (key-value object); for text input or denial feedback, pass `reason`.

6. **Use direct file, Cloud Drive, and shell/terminal tools purposefully.**
   - Use `list_files`, `search_files`, `read_file` (bounded UTF-8 chunks; paginate via `offset_bytes`), and `write_file` when inspecting or making targeted file edits directly on a device.
   - Binary files return metadata only in `read_file` (to avoid blowing up context with base64). Use `save_to_drive` (Cloud MCP) to transfer binary files, archives, screenshots, or reports straight from the device to Cloud Drive and return a `drive:/...` reference.
   - Prefer `run_shell` for non-interactive one-shot commands (builds, tests, `git`, diagnostics). Use `open_terminal` + `terminal_write` + `terminal_read` + `close_terminal` only when you need a persistent interactive PTY (dev servers, REPLs, SSH, TUI, or checking an existing user terminal via `list_terminals`). Close temporary terminals you opened when finished unless the user wants them left running.

## Playbooks

### A. Summarize Recent Activity Across Devices / Projects
1. `list_devices(presence="online")`
2. `list_sessions(query=..., cwd=..., agent=..., updated_after=..., limit=20)`
3. For each relevant session, call `read_session(device_id, session_id, max_turns=6)`
4. Synthesize outcomes in plain language (refer to devices, projects, and session titles rather than dumping raw IDs).

### B. Delegate a Coding Task End-to-End
1. `list_devices(presence="online")` → pick target `device_id`.
2. `list_agents(device_id)` + `list_projects(device_id, query=...)` → pick a ready `agent` and exact `cwd`.
3. `create_session(device_id, agent, cwd, title=..., prompt=...)` → creates and starts the first turn.
4. `wait_session(device_id, session_id, after_turn_seq=0, timeout_seconds=30)`.
5. Handle the settled status:
   - `idle`: summarize the agent's result.
   - `waiting` (`pending_interactions`): ask the user how to respond (or answer via `answer_approval` if authorized), then `wait_session` again.
   - `timed_out: true`: either call `wait_session` again or ask the user whether to keep waiting or call `stop_session`.

### C. Follow Up on an Existing Session
1. `read_session(device_id, session_id, max_turns=4)` → inspect `session.read_only`, `pending_interactions`, and the latest `turns[-1].seq`.
2. If `session.read_only` is true, stop and inform the user.
3. Otherwise `send_message(device_id, session_id, text=..., delivery="auto")`.
4. `wait_session(device_id, session_id, after_turn_seq=<previous_seq>, timeout_seconds=30)`.

### D. Inspect/Edit Files or Export Artifacts to Cloud Drive
1. `list_files(device_id, path)` or `search_files(device_id, cwd, query)` to locate the exact path.
2. `read_file(device_id, path)` (paginate with `next_offset_bytes` if `eof: false`) or `write_file(device_id, path, content)`.
3. For deliverables or binaries, call `save_to_drive(device_id, file_path, drive_folder=...)` and report the returned `drive:/...` reference (verify existing files anytime with `list_drive_files`).

### E. Run Shell Commands vs Persistent Interactive Terminals
- **One-shot command**: `run_shell(device_id, command="...", cwd=..., timeout_seconds=30)` → returns clean `stdout`, `stderr`, `exit_code`, `duration_ms`.
- **Interactive / persistent PTY**:
  1. `open_terminal(device_id, cwd=..., command=..., title=...)` → creates a live PTY (also visible in Workbench) and returns `terminal_id` + `initial_output`.
  2. `terminal_write(device_id, terminal_id, data="...", press_enter=true, wait_ms=600)` → sends text or control keys (e.g. `"\u0003"` for Ctrl-C) and returns updated plain-text screen + `delta_text` + `next_seq`.
  3. `terminal_read(device_id, terminal_id, mode="screen" | "delta", after_seq=..., wait_ms=...)` → reads clean headless screen text or delta output.
  4. `close_terminal(device_id, terminal_id)` when finished.

## Tool Quick Reference

| Tool | Scope | Mode | Purpose |
| --- | --- | --- | --- |
| `list_devices` | `devices:read` | Read | List authorized normal-mode devices (excludes encrypted devices) |
| `list_agents` | `devices:read` | Read | List enabled coding agents & ready/auth status on a device |
| `list_projects` | `devices:read` | Read | List registered project directories and `default_cwd` on a device |
| `list_sessions` | `sessions:read` | Read | Filter & paginate sessions across online devices |
| `read_session` | `sessions:read` | Read | Context-bounded recent turns, lock state & pending interactions |
| `wait_session` | `sessions:read` | Read | Bounded wait until a running turn settles or needs interaction |
| `create_session` | `sessions:write` | Write | Create a session (supports `prompt` + `selections`, optional `cwd`) |
| `send_message` | `sessions:write` | Write | Send a user message (`auto` / `steer` / `queue`) |
| `stop_session` | `sessions:write` | Write | Interrupt an active turn |
| `answer_approval` | `approvals:answer` | Write (opt-in) | Respond to pending approvals or structured form questions |
| `list_files` | `devices:read` | Read | List directory entries on a device (supports `query` + pagination) |
| `search_files` | `devices:read` | Read | Search files by name under a directory (skips `node_modules`/`.git`) |
| `read_file` | `devices:read` | Read | Read bounded UTF-8 text slices (metadata-only for binary files) |
| `write_file` | `sessions:write` | Write | Atomically write UTF-8 or base64 content to a device file |
| `list_drive_files` | `devices:read` | Read | List Cloud Drive folders/files and quota info (Cloud MCP) |
| `save_to_drive` | `sessions:write` | Write | Stream a device file straight to Cloud Drive and return `drive:/...` (Cloud MCP) |
| `run_shell` | `sessions:write` | Write | Execute a one-shot non-interactive shell command with timeout & tree kill |
| `list_terminals` | `devices:read` | Read | List active and recently exited persistent terminals on a device |
| `open_terminal` | `sessions:write` | Write | Create a persistent interactive PTY terminal (optional initial `command`) |
| `terminal_read` | `devices:read` | Read | Read clean headless screen text or ANSI-stripped delta since `after_seq` |
| `terminal_write` | `sessions:write` | Write | Send text or control keys (e.g. Ctrl-C) and return updated output |
| `close_terminal` | `sessions:write` | Write | Terminate a persistent terminal and its process tree |

For full parameter schemas, response shapes, OAuth 2.1 vs Local Connector setup snippets, and error handling details, read [references/tools.md](references/tools.md).
