<!-- aa:block id="orches.transports" -->
# Orches & MCP Multi-Agent Orchestration Reference

> [简体中文版本](../zh-CN/orches-and-mcp.md) · Applies to: v3 mainline (`3.0.0-beta.9`)

Agents Anywhere v3 exposes a unified **22-tool MCP (Model Context Protocol)** orchestration interface alongside the zero-dependency native Go **`orches` CLI**, operating over both **Cloud Cross-Device (OAuth 2.1 PKCE)** and **Local Loopback (fully offline)** transports.

> **End-to-End Encryption Privacy Redline**: Devices in `encrypted` mode are **never exposed to Cloud `/mcp`**. High-trust users who want local `orches` or local MCP automation on an encrypted computer can independently enable **Allow local external tools** (`anywhere-cli mcp local on`, strictly bound to `127.0.0.1`), while **Allow cloud external tools** stays locked off.

| Transport | Endpoint / Invocation | Auth & Scopes | Best For |
| --- | --- | --- | --- |
| **Cloud MCP (Cross-Device)** | Streamable HTTP `https://<domain>/mcp`; RFC 9728/8414 auto-discovery & `POST /oauth/register` | OAuth 2.1 + PKCE; scopes: `devices:read`, `sessions:read`, `sessions:write`, `approvals:answer` (unchecked by default) | Cross-device orchestration across `normal` + `allow_mcp` machines and Cloud Drive transfers |
| **Local MCP (Loopback HTTP)** | `http://127.0.0.1:18940/mcp` (reads `local-mcp.json`) | `Authorization: Bearer aamcp_local_...` (rotatable anytime) | Millisecond `orches` fast-path, offline or encrypted single-machine automation (`device_id` optional) |
| **Local MCP (stdio)** | `anywhere-cli mcp serve` | Auto-reads local `local-mcp.json` | Drop-in `mcpServers` entry for Claude Desktop, Cursor, or Codex CLI |
<!-- /aa:block -->

<!-- aa:block id="orches.tools" -->
## The 22 Unified MCP Tools

Every tool declares MCP `annotations.readOnlyHint`, and `initialize.instructions` delivers canonical calling conventions:

| Group | Tools (Scope · Read/Write) | Semantics & Bounds |
| --- | --- | --- |
| **Discovery** | `list_devices` (`devices:read`, R)<br>`list_agents` (`devices:read`, R)<br>`list_projects` (`devices:read`, R) | Discover authorized `normal` machines, enabled agent capabilities, and registered project directories with `default_cwd` (never guess paths) |
| **Session Read & Wait** | `list_sessions` (`sessions:read`, R)<br>`read_session` (`sessions:read`, R)<br>`wait_session` (`sessions:read`, R) | Paginated listing (default 20); bounded history read (default 6 turns, ≤24k chars, `before_turn_seq` paging, surfaces `read_only`/`read_only_reason`/`pending_interactions`); bounded wait to terminal state (`idle`/`waiting`/`error`/`read_only`, ≤55s cloud / ≤90s local; pass `after_turn_seq`) |
| **Session Control & Approvals** | `create_session` (`sessions:write`, W)<br>`send_message` (`sessions:write`, W)<br>`stop_session` (`sessions:write`, W)<br>`answer_approval` (`approvals:answer`, W) | `create_session` supports one-step optional `prompt`; `send_message` supports `delivery: auto\|steer\|queue` and 15-min idempotency deduplication, rejecting read-only locked threads; `answer_approval` takes `action_id` + `answers`/`reason` |
| **Device Files & Drive** | `list_files` / `search_files` / `read_file` (`devices:read`, R)<br>`write_file` (`sessions:write`, W)<br>`list_drive_files` (`devices:read`, R)<br>`save_to_drive` (`sessions:write`, W) | `read_file` is bounded/chunked (32 KB default, 256 KB cap; binary files return metadata only, never base64); `write_file` writes atomically with parent creation; `save_to_drive` uploads directly from Connector to S3 returning `drive:/...` (Cloud MCP) |
| **Shell & Persistent PTY** | `run_shell` (`sessions:write`, W)<br>`list_terminals` / `terminal_read` (`devices:read`, R)<br>`open_terminal` / `terminal_write` / `close_terminal` (`sessions:write`, W) | `run_shell` runs one-shot non-interactive commands (process-tree kill on timeout); persistent PTYs appear live in Desktop/Web sidebars; `terminal_read` returns `@xterm/headless` plain-text snapshots or ANSI-stripped deltas from `after_seq` |
<!-- /aa:block -->

<!-- aa:block id="orches.cli-architecture" -->
## `orches` Go CLI Design & Ergonomics

Source: [`orches-cli/`](../../orches-cli/README.md) (pure Go standard library with zero external dependencies, shipped with `anywhere-cli` on npm and bundled inside Desktop v3).

- **Why Go**: ~5 ms cold start (vs. ~170 ms spawning Electron with `ELECTRON_RUN_AS_NODE=1`) and zero Chromium stderr noise.
- **Automatic Loopback Fast-Path**: Local-machine operations connect straight to `local-mcp.json` (`127.0.0.1:18940`), while remote devices use `orches-mcp-auth.json` Cloud OAuth 2.1; recent device/session metadata caches in `orches-cache.json`.
- **LLM Token-Efficiency & Safety Features**:
  - Compact natural-language output by default (`--json` available for scripts) with copy-pasteable `Next:` command hints.
  - `orches sessions list` assigns stable short handles (`s1`, `s2`) and 1-based row numbers; subsequent commands accept handle, index, prefix, or unique title, and omit the session ID to reuse the last active target.
  - Multiline prompts accept `--stdin` (or `-`) and `create --prompt-file <file>`; `send` and `create -p` auto-generate 15-minute idempotency keys (or accept explicit `--client-msg-id` / `--idempotency-key`).
<!-- /aa:block -->

<!-- aa:block id="orches.workflow" -->
## Recommended Orchestration Workflow & Edge Cases

1. **Discover first, never guess**: `orches status` → `list_devices` → `list_agents` + `list_projects` before targeting paths or agents.
2. **Bounded history reads**: `read_session` defaults to the latest 6 turns; pass `include_tool_details=true` only when diagnosing tool failures.
3. **One-step dispatch + explicit `after_turn_seq`**: After `create_session(..., prompt)`, call `wait_session(after_turn_seq=0)`; on follow-ups, pass the prior `turn_seq` so an earlier `idle` state is never mistaken for completion.
4. **Handle writer locks and non-blocking questions properly**:
   - When `read_only: true` with `read_only_reason: "locked_by_other_writer"` (e.g., another local terminal owns that Codex session), stop retrying `send_message`—inform the user or start a fresh session.
   - `pending_interactions` marked `blocking: false` do not stall completion (`wait_session` continues until the turn finishes); only blocking approvals/prompts put a session into `waiting`.
<!-- /aa:block -->

<!-- aa:block id="orches.skill-sync" -->
## Official Agent Skill Installation & Sync

Canonical Agent Skill sources live at [`skills/agents-anywhere/SKILL.md`](../../skills/agents-anywhere/SKILL.md) and [`references/tools.md`](../../skills/agents-anywhere/references/tools.md):

```bash
# Install into external agent clients
npx skills add anywhere-labs/Agents-Anywhere --skill agents-anywhere
# Or use one-click install inside Desktop: Settings › Account & Cloud › Orches

# After editing orches-cli or Skill docs, sync embedded assets across connector-v3 / web-v3 / orches-cli:
(cd connector-v3 && node scripts/sync-orches-skill.mjs generate)
```

> The experimental built-in Orches Assistant dynamically assembles its matching system prompt in [`web-v3/lib/assistant/system-prompt.ts`](../../web-v3/lib/assistant/system-prompt.ts) based on mounted local/cloud MCP, Cloud VFS, and `js_run` capabilities.
<!-- /aa:block -->
