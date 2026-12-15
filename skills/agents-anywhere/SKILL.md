---
name: agents-anywhere
description: |
  Orchestrate coding agents (Claude Code, Codex, Antigravity, DSH, and custom ACP/AAP agents), read/write device files, transfer files to Cloud Drive, run one-shot shell commands, and drive persistent interactive terminals across connected machines using the native `orches` CLI (also available via `anywhere-cli orches`) — a fast, zero-dependency CLI proxy over Agents Anywhere MCP sharing Connector credentials — or native Agents Anywhere MCP. Use when the user asks to inspect connected devices, projects, files, terminals, or coding sessions, read or summarize agent history, dispatch tasks to remote or local agents, run commands or interactive shells on a device, transfer files to Cloud Drive, wait for agent runs to finish, stop running turns, or handle pending approvals/interactions.
---

# Agents Anywhere Orchestration (`orches` CLI)

Use the **`orches`** CLI (also available as `anywhere-cli orches`) to orchestrate coding agents, files, Cloud Drive transfers, shell commands, and persistent terminals across connected machines.

`orches` shares your local Agents Anywhere Connector credentials (`~/.agents-anywhere/connector-v3`):
- **Default Natural Language output (recommended for agents)**: concise, low-token summaries with exact inline IDs/paths, explicit read-only/approval constraints, and ready-to-run `Next:` CLI commands. Omit `--json` unless you explicitly need strict JSON for a shell pipeline (`jq`).
- **Smart transport routing (`auto`, default)**: routes local-machine calls directly over loopback `127.0.0.1` Local MCP (~10–25ms, also available on encrypted devices when local MCP is explicitly enabled on that machine) and cross-device / Cloud Drive calls over Cloud `/mcp` using cached OAuth tokens (encrypted devices are strictly excluded from Cloud `/mcp` by design). Force either channel with `--local` or `--cloud`.

## 0. Preflight Check

Before acting, verify that `orches` is available and authenticated:

```bash
orches status
```

- If `orches` is not found in `PATH`, check `anywhere-cli orches status` or ask the user to install the CLI from **Agents Anywhere Desktop → Orches** (one-click install to PATH) or via `npm install -g anywhere-cli`.
- If status reports `not signed in` or `local` only when cross-device access is needed, ask the user to sign in via **Agents Anywhere Desktop** or run `orches login` (pass `--server <url>` for self-hosted deployments; signs in with `full` access and shares credentials with Connector).

## Core Principles

1. **Discover before acting — never guess IDs or paths.**
   - Run `orches devices --presence online` first to get authorized online device names/IDs.
   - Run `orches agents <device>` and `orches projects <device>` before creating sessions or running commands.
   - Encrypted (E2EE) devices are intentionally excluded from Cloud `/mcp` and never appear in cross-device cloud listings; on the local machine itself, `--local` / loopback Local MCP works only if the owner explicitly enabled local MCP in Device Settings. Never ask for encryption keys.

2. **Prefer default Natural Language output and short session handles to keep context compact.**
   - Filter `orches sessions` with `--agent`, `--cwd`, `--query`, `--state`, `--updated-after`, and `-n/--limit` / `--offset` (default 20). Never dump every session at once.
   - `orches sessions` assigns stable short handles (`s1`, `s2`, …) and numbered indices (`1`, `2`, …) stored in `orches-cache.json`. You can address any session by:
     - **Implicit last session**: after `read`, `wait`, `create`, or `send`, omit `<session>` altogether (e.g. `orches sessions send --stdin` or `orches sessions wait`).
     - **Short handle**: `s1`, `s2`, … (recommended — stable across list refreshes).
     - **List index**: `1`, `2`, … from the most recent `orches sessions` output.
     - **ID prefix or title**: unique 8-char prefix (`antigravity:d916ffa1` or `d916ffa1`) or session title.
     - **Write safety**: write commands (`send`, `stop`, `approve`, `files write`, `term write`) reject ambiguous targets and always echo the resolved device name, session title, short handle, and short ID.
   - Use `orches sessions read [session]` with safe defaults (`--max-turns 6`, `--max-chars 24000`, tool details & thinking omitted). Paginate older history with `--before-turn <seq>`.
   - Only pass `--include-tool-details` (with a small `--max-turns`, e.g. 2–3) when diagnosing a specific failing command or patch.
   - Pass `--json` only when piping structured output into scripts or `jq` (`{ "ok": true, "data": ... }`; `--json` preserves full unshortened IDs).

3. **Dispatch safely: use `--stdin` / `-` / `--prompt-file` for rich text, reuse idempotency keys on retry, and wait cleanly.**
   - **Multi-line / quoted text**: NEVER stuff multi-line text, quotes, apostrophes, or backticks into shell arguments or `$(cat ...)`! Pipe a single-quoted heredoc via **`--stdin` or `-`** (`orches sessions send s1 - <<'EOF' ... EOF`, or omit `s1` for the last session), or pass **`--prompt-file <path>`** on `sessions create`.
   - **Idempotent retries**: `sessions send` and `sessions create` automatically generate and print an idempotency key (`client_msg_id: msg_...` / `idempotency_key: req_...`). If a send or create call is interrupted or times out with uncertain delivery, inspect or retry with the **same** `--client-msg-id <key>` / `--idempotency-key <key>` — the server and Connector deduplicate within 15 minutes instead of creating duplicate turns or sessions.
   - Pass `-p/--prompt "..."` (or `--prompt-file <path>` / `--stdin`) to `orches sessions create` to create a session and start turn 1 in a single call. Omit `-C/--cwd` only when the user wants a temporary scratch workspace.
   - Pass `-w/--wait --timeout 120` on `sessions create` or `sessions send` (or call `orches sessions wait [session] --after-turn <seq> --timeout 30`) so you block cleanly until the turn settles (`idle`, `waiting`, `error`, or `read_only`).
   - If `wait` exits with code `124` (timed out), either wait again or report intermediate progress — never spam `sessions read` in a tight loop.

4. **Respect read-only locks (`locked_by_other_writer`).**
   - When `sessions read` / `sessions wait` reports `Constraint: Read-only (locked_by_other_writer)` (for example another Codex CLI/app process holds the writer lock), **do not run `sessions send`**. Report the read-only state, summarize the latest turns, and offer to open a fresh session.

5. **Handle pending approvals and questions safely.**
   - When `Action required` lists pending approvals/questions, inspect each interaction's title, summary, and options.
   - Unless the user explicitly pre-authorized answering approvals, summarize the pending request and confirm with the user before running `orches sessions approve`.
   - Pass `--action <option_id>` (exact ID from the pending interaction's actions). For structured form questions pass `--answers '{"field":"value"}'`; for text feedback or denial explanation pass `--reason "..."`.

6. **Choose the right file, Cloud Drive, shell, or terminal command.**
   - Direct file work: `orches files ls`, `orches files search`, `orches files read` (bounded UTF-8 chunks; paginate via `--offset-bytes`, or `--all -o <local>`), and `orches files write`.
   - Binary files return metadata only in `files read`. Use `orches drive save <device> <file_path>` (Cloud mode) to stream binaries, archives, screenshots, or reports directly to Cloud Drive and return a `drive:/...` reference.
   - One-shot non-interactive commands (builds, tests, `git`, probes): prefer `orches exec <device> -C <dir> -- <command>`.
   - Persistent interactive PTYs (dev servers, REPLs, SSH, TUI, or inspecting an existing user terminal): use `orches term ls/open/read/write/close`. Close temporary terminals you opened when finished unless the user wants them left running.

## Playbooks

### A. Summarize Recent Activity Across Devices / Projects
```bash
orches devices --presence online
# Optional: save a default device (name or ID prefix) so you can omit <device> on later commands
orches use macbook
orches sessions --query "<keyword>" -n 20
# Address by stable handle (s1), list index (1), ID prefix, or unique title:
orches sessions read s1 --max-turns 6
```
Synthesize outcomes in plain language (refer to devices, projects, and session titles rather than dumping raw IDs).

### B. Delegate a Coding Task End-to-End
```bash
orches devices --presence online
orches agents <device>
orches projects <device> --query "<repo>"
# Short prompt inline, or use --prompt-file task.md / --stdin for multi-line prompts:
orches sessions create <device> <agent> \
  -C "<project_cwd>" \
  -t "<concise title>" \
  --prompt-file ./task.md \
  --wait --timeout 120
# If interrupted with uncertain delivery, retry with the printed --idempotency-key req_...
```
Handle the settled status:
- `idle`: summarize the agent's result.
- `waiting` (`Action required`): ask the user how to respond (or run `orches sessions approve` if pre-authorized), then run `orches sessions wait` (defaults to the last session).
- Timed out (exit code `124`): either wait again or ask the user whether to keep waiting or run `orches sessions stop`.

### C. Follow Up on an Existing Session
```bash
orches sessions read s1 --max-turns 4
# Check read-only constraints, pending interactions, and latest turn number.
# Preferred for multi-line / quoted text (bash 3.2 safe; omit s1 to target the session you just read):
orches sessions send - --delivery auto --wait --timeout 120 <<'EOF'
Please check the failing test and keep quotes/`backticks` intact.
EOF
# If delivery is uncertain (network drop / timeout), retry safely with the printed key:
orches sessions send s1 --client-msg-id msg_... --stdin <<'EOF'
...
EOF
```

### D. Inspect/Edit Files or Export Artifacts to Cloud Drive
```bash
orches files ls <device> "<path>"
orches files search <device> "<cwd>" "<query>"
orches files read <device> "<path>" --offset-bytes 0 --max-bytes 32768
# Download a full text file cleanly with auto-pagination:
orches files read <device> "<path>" --all -o ./downloaded.txt
orches files write <device> "<path>" --from ./local-file.txt
orches drive save <device> "<file_path>" --folder "/Exports"
orches drive ls "/Exports"
```

### E. One-Shot Shell vs Persistent Interactive Terminals
```bash
# One-shot non-interactive command (streams stdout/stderr and propagates exit code by default)
orches exec <device> -C "<cwd>" --timeout 30 -- git status -sb

# Persistent interactive PTY (also visible in Workbench)
orches term open <device> -C "<cwd>" -t "dev-server" --command "yarn dev"
orches term read <device> <terminal_id> --mode screen --wait-ms 1000
orches term write <device> <terminal_id> "help" --enter --wait-ms 600
# Send Ctrl-C via generic call or escaped control byte:
orches call terminal_write '{"device_id":"<id>","terminal_id":"<tid>","data":"\u0003","wait_ms":600}'
orches term close <device> <terminal_id>
```

### F. Generic MCP Passthrough (Any Current or Future Tool)
Because `orches` is a direct MCP proxy, you can inspect any tool's live schema and call it with JSON, `key=value` / `key:=json` pairs, `@file`, or stdin (`-`):
```bash
orches tools
orches tools create_session
orches call list_devices presence=online limit:=10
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
| `orches sessions read [dev] [session]` | `read_session` | Read | Context-bounded recent turns, lock state & approvals (accepts `s1`, `1`, prefix, title, or omit for last session) |
| `orches sessions wait [dev] [session]` | `wait_session` | Read | Bounded wait until a running turn settles |
| `orches sessions create [dev] <agent>` | `create_session` | Write | Create a session (`-p`, `--prompt-file`, `--stdin`, `--idempotency-key`, `--wait`) |
| `orches sessions send [dev] [session] [text\|-]` | `send_message` | Write | Send a user message (`--stdin`/`-`, `--delivery`, `--client-msg-id`, `--wait`) |
| `orches sessions stop [dev] [session]` | `stop_session` | Write | Interrupt an active turn |
| `orches sessions approve [dev] [session] <aid>` | `answer_approval` | Write | Respond to pending approvals or form questions |
| `orches files ls <dev> <path>` | `list_files` | Read | List directory entries on a device |
| `orches files search <dev> <cwd> <query>` | `search_files` | Read | Search files by name (skips `node_modules`/`.git`) |
| `orches files read <dev> <path>` | `read_file` | Read | Read bounded UTF-8 text slices (metadata for binary; `--all -o`) |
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
