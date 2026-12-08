---
name: agents-anywhere
description: |
  Orchestrate coding agents (Claude Code, Codex, DSH, and custom ACP/AAP agents), read/write device files, transfer files to Cloud Drive, run one-shot shell commands, and drive persistent interactive terminals across connected machines using the Orches CLI (`orches` / `aa-connector orches`) — a thin CLI proxy over Agents Anywhere MCP sharing Connector credentials — or native Agents Anywhere MCP. Use when the user asks to inspect connected devices, projects, files, terminals, or coding sessions, read or summarize agent history, dispatch tasks to remote or local agents, run commands or interactive shells on a device, transfer files to Cloud Drive, wait for agent runs to finish, stop running turns, or handle pending approvals/interactions.
---

# Agents Anywhere Orchestration (Orches CLI)

Use the **`orches`** CLI (also available as `aa-connector orches`) to orchestrate coding agents, files, Cloud Drive transfers, shell commands, and persistent terminals across connected machines.

`orches` is a **thin MCP proxy** that shares your local Agents Anywhere Connector credentials (`~/.agents-anywhere/connector-v3`):
- **Cloud mode (default when signed in with full access)**: proxies across all authorized normal-mode devices via Cloud `/mcp` (encrypted devices are excluded by design).
- **Local mode (automatic fallback when offline, or forced with `--local`)**: proxies to this machine's running Local Connector MCP.
- Always pass **`--json`** when you want structured machine-readable output (`{ "ok": true, "data": ... }`).

## 0. Preflight Check

Before acting, verify that `orches` is available and authenticated:

```bash
orches status --json
```

- If `orches` is not found in `PATH`, check `aa-connector orches status --json` or ask the user to install the CLI from **Agents Anywhere Desktop → Orches** (one-click install to PATH) or via `@anywhere-labs/aa-connector-v3`.
- If `mode` is `"unconfigured"` or `"local"` when the user needs cross-device access, ask the user to sign in via **Agents Anywhere Desktop** or run `orches login` (pass `--server <url>` for self-hosted deployments; signs in with `full` access and shares credentials with Connector).

## Core Principles

1. **Discover before acting — never guess IDs or paths.**
   - Run `orches devices --presence online --json` first to get authorized online `device_id`s.
   - Run `orches agents <device_id> --json` and `orches projects <device_id> --json` before creating sessions or running commands.
   - Encrypted (E2EE) devices are intentionally excluded from MCP/Orches and never appear; never claim access to them or ask for keys.

2. **Keep history reads context-safe.**
   - Filter `orches sessions` with `--agent`, `--cwd`, `--query`, `--state`, `--updated-after`, and `--limit` / `--offset` (default 20). Never dump every session at once.
   - Use `orches sessions read <device_id> <session_id> --json` with safe defaults (`--max-turns 6`, `--max-chars 24000`, tool details & thinking omitted).
   - Paginate older history with `--before-turn <next_before_turn_seq>`.
   - Only pass `--include-tool-details` (with a small `--max-turns`, e.g. 2–3) when diagnosing a specific failing command or patch.

3. **Dispatch and wait cleanly (no tight polling loops).**
   - Pass `--prompt "..."` directly to `orches sessions create` to create a session and start turn 1 in a single call. Omit `--cwd` only when the user wants a temporary scratch workspace.
   - After `sessions create --prompt` or `sessions send`, run `orches sessions wait <device_id> <session_id> --after-turn <seq> --timeout 30 --json` so you block cleanly until the turn settles (`idle`, `waiting`, `error`, or `read_only`).
   - If `wait` returns `timed_out: true`, either wait again or report intermediate progress — never spam `sessions read` in a tight loop.

4. **Respect read-only locks (`locked_by_other_writer`).**
   - Check `session.read_only` and `session.read_only_reason` from `sessions read` / `sessions wait`.
   - When `read_only_reason` is `"locked_by_other_writer"` (for example another Codex CLI/app process holds the writer lock), **do not run `sessions send`**. Report the read-only state, summarize the latest turns, and offer to open a fresh session.

5. **Handle pending approvals and questions safely.**
   - When `pending_interactions` is non-empty, inspect each interaction's title, summary, and `actions`.
   - Unless the user explicitly pre-authorized answering approvals, summarize the pending request and confirm with the user before running `orches sessions approve`.
   - Pass `--action <actions[].id>` (exact ID from `pending_interactions[].actions[].id`). For structured form questions pass `--answers '{"field":"value"}'`; for text feedback or denial explanation pass `--reason "..."`.

6. **Choose the right file, Cloud Drive, shell, or terminal command.**
   - Direct file work: `orches files ls`, `orches files search`, `orches files read` (bounded UTF-8 chunks; paginate via `--offset-bytes`), and `orches files write`.
   - Binary files return metadata only in `files read`. Use `orches drive save <device_id> <file_path> --json` (Cloud mode) to stream binaries, archives, screenshots, or reports directly to Cloud Drive and return a `drive:/...` reference.
   - One-shot non-interactive commands (builds, tests, `git`, probes): prefer `orches exec <device_id> --cwd <dir> -- <command>`.
   - Persistent interactive PTYs (dev servers, REPLs, SSH, TUI, or inspecting an existing user terminal): use `orches term ls/open/read/write/close`. Close temporary terminals you opened when finished unless the user wants them left running.

## Playbooks

### A. Summarize Recent Activity Across Devices / Projects
```bash
orches devices --presence online --json
# Optional: save a default device (name or ID prefix) so you can omit <device> on later commands
orches use macbook
orches sessions --query "<keyword>" --limit 20 --json
# Supports both 2-arg (<device> <sid>) and 1-arg (<sid>) auto-lookup:
orches sessions read <session_id> --max-turns 6 --json
```
Synthesize outcomes in plain language (refer to devices, projects, and session titles rather than dumping raw IDs).

### B. Delegate a Coding Task End-to-End
```bash
orches devices --presence online --json
orches agents <device> --json
orches projects <device> --query "<repo>" --json
# Pass --wait (-w) to create, start turn 1, and wait cleanly until settled (auto-slices >55s waits):
orches sessions create <device> <agent> \
  -C "<project_cwd>" \
  -t "<concise title>" \
  -p "<clear task instructions>" \
  --wait --timeout 120 --json
```
Handle the settled status:
- `idle`: summarize the agent's result.
- `waiting` (`pending_interactions`): ask the user how to respond (or run `orches sessions approve` if pre-authorized), then run `orches sessions wait <device> <session_id> --json` again.
- `timed_out: true` (exit code `124`): either wait again or ask the user whether to keep waiting or run `orches sessions stop <device> <session_id>`.

### C. Follow Up on an Existing Session
```bash
orches sessions read <session_id> --max-turns 4 --json
# Check session.read_only, pending_interactions, and latest turns[-1].seq
orches sessions send <session_id> "<follow-up message>" --delivery auto --wait --timeout 120 --json
```

### D. Inspect/Edit Files or Export Artifacts to Cloud Drive
```bash
orches files ls <device> "<path>" --json
orches files search <device> "<cwd>" "<query>" --json
orches files read <device> "<path>" --offset-bytes 0 --max-bytes 32768 --json
# Download a full text file cleanly with auto-pagination:
orches files read <device> "<path>" --all -o ./downloaded.txt
orches files write <device> "<path>" --from ./local-file.txt --json
orches drive save <device> "<file_path>" --folder "/Exports" --json
orches drive ls "/Exports" --json
```

### E. One-Shot Shell vs Persistent Interactive Terminals
```bash
# One-shot non-interactive command (streams stdout/stderr and propagates exit code by default)
orches exec <device> -C "<cwd>" --timeout 30 -- git status -sb

# Persistent interactive PTY (also visible in Workbench)
orches term open <device> -C "<cwd>" -t "dev-server" --command "yarn dev" --json
orches term read <device> <terminal_id> --mode screen --wait-ms 1000 --json
orches term write <device> <terminal_id> "help" --enter --wait-ms 600 --json
# Send Ctrl-C via generic call or escaped control byte:
orches call terminal_write '{"device_id":"<id>","terminal_id":"<tid>","data":"\u0003","wait_ms":600}' --json
orches term close <device> <terminal_id> --json
```

### F. Generic MCP Passthrough (Any Current or Future Tool)
Because `orches` is a direct MCP proxy, you can inspect any tool's live schema and call it with JSON, `key=value` / `key:=json` pairs, `@file`, or stdin (`-`):
```bash
orches tools --json
orches tools create_session
orches call list_devices presence=online limit:=10 --json
orches call <tool_name> '{"device_id":"..."}' --json
echo '{"device_id":"..."}' | orches call <tool_name> - --json
```

## CLI ↔ MCP Quick Reference

| Orches CLI Command | Underlying MCP Tool | Mode | Purpose |
| --- | --- | --- | --- |
| `orches devices` | `list_devices` | Read | List authorized normal-mode devices (excludes encrypted) |
| `orches agents <dev>` | `list_agents` | Read | List enabled coding agents & ready/auth status |
| `orches projects <dev>` | `list_projects` | Read | List registered project directories & `default_cwd` |
| `orches sessions` | `list_sessions` | Read | Filter & paginate sessions across online devices |
| `orches sessions read <dev> <sid>` | `read_session` | Read | Context-bounded recent turns, lock state & approvals |
| `orches sessions wait <dev> <sid>` | `wait_session` | Read | Bounded wait until a running turn settles |
| `orches sessions create <dev> <agent>` | `create_session` | Write | Create a session (supports `--prompt`, `--cwd`, `--model`) |
| `orches sessions send <dev> <sid> <text>` | `send_message` | Write | Send a user message (`auto` / `steer` / `queue`) |
| `orches sessions stop <dev> <sid>` | `stop_session` | Write | Interrupt an active turn |
| `orches sessions approve <dev> <sid> <aid>` | `answer_approval` | Write | Respond to pending approvals or form questions |
| `orches files ls <dev> <path>` | `list_files` | Read | List directory entries on a device |
| `orches files search <dev> <cwd> <query>` | `search_files` | Read | Search files by name (skips `node_modules`/`.git`) |
| `orches files read <dev> <path>` | `read_file` | Read | Read bounded UTF-8 text slices (metadata for binary) |
| `orches files write <dev> <path>` | `write_file` | Write | Atomically write UTF-8 or base64 file content |
| `orches drive ls [folder]` | `list_drive_files` | Read | List Cloud Drive folders/files & quota (Cloud) |
| `orches drive save <dev> <file>` | `save_to_drive` | Write | Stream a device file to Cloud Drive (`drive:/...`) (Cloud) |
| `orches exec <dev> -- <cmd>` | `run_shell` | Write | Run a one-shot non-interactive shell command |
| `orches term ls <dev>` | `list_terminals` | Read | List active & recently exited persistent terminals |
| `orches term open <dev>` | `open_terminal` | Write | Create a persistent interactive PTY terminal |
| `orches term read <dev> <tid>` | `terminal_read` | Read | Read rendered screen text or ANSI-stripped delta |
| `orches term write <dev> <tid> <data>` | `terminal_write` | Write | Send text or control keys to a persistent terminal |
| `orches term close <dev> <tid>` | `close_terminal` | Write | Terminate a persistent terminal and its process tree |
| `orches tools` / `orches call <tool> <json>` | `tools/list` / `tools/call` | Any | Direct MCP discovery and raw JSON tool passthrough |

For full parameter schemas, response shapes, and native MCP (Cloud OAuth 2.1 / Local Connector stdio) fallback configuration, read [references/tools.md](references/tools.md).
