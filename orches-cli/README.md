# Orches CLI (`orches`)

Zero-dependency native Go CLI for Agents Anywhere cross-device agent orchestration (thin MCP client sharing `~/.agents-anywhere/connector-v3` credentials). Shipped alongside `anywhere-cli` in npm and bundled inside Desktop v3.

> Full bilingual guide & 22-tool MCP reference: [Orches & MCP (EN)](../docs/en/orches-and-mcp.md) · [Orches 与 MCP（中文）](../docs/zh-CN/orches-and-mcp.md) · [MCP Guide](../docs/v3/mcp-guide.md)

## Why Go?

- **~5 ms startup** (vs ~170 ms launching Electron with `ELECTRON_RUN_AS_NODE=1`) and zero Chromium stderr noise.
- **Zero-WebSocket loopback hot path**: reads `local-mcp.json` (`127.0.0.1:18940`) and `orches-mcp-auth.json` directly, routes local-machine calls over `127.0.0.1` loopback automatically, and caches recent device/session lookups in `orches-cache.json`.
- **LLM-first output & ergonomics**: compact natural language default output to save context tokens (`--json` for scripts), stable short session handles (`s1`, `s2`), 1-based list-index & unique-title addressing, implicit last-session targeting, `--stdin` / `--prompt-file` input, automatic 15-minute idempotency keys (`--client-msg-id` / `--idempotency-key`), and ready-to-run `Next:` CLI hints.

## Source Layout

| Path | Responsibility |
| --- | --- |
| `cmd/orches/main.go` | Signal-aware binary entrypoint (`SIGINT`/`SIGTERM`, TTY detection, invokes `cli.Run`) |
| `internal/cli/app.go` | Top-level command routing (`status`, `login`, `logout`, `use`, `devices`, `agents`, `projects`, `sessions`, `files`, `drive`, `exec`, `term`, `tools`, `call`, `skill`, `completion`, `version`) |
| `internal/cli/args.go` | Zero-dep flag parser, `--` passthrough, typo suggestions, idempotency key validation/generation |
| `internal/cli/commands_sessions.go` | Session list/read/create/send/wait/stop/approve, 55s wait slicing, short-handle persistence, implicit target resolution, auto idempotency keys |
| `internal/cli/commands_io.go` | File list/search/read/write, Cloud Drive list/save, one-shot `exec`, persistent PTY `term`, raw `tools`/`call` |
| `internal/cli/resolver.go` | Zero-RPC-first device & session resolver (implicit last, short handle `s1`, row index `2`, prefix, unique title; strict write disambiguation) |
| `internal/config/` | Shared v1 JSON stores under `~/.agents-anywhere/connector-v3/` (`orches-config.json`, `orches-mcp-auth.json`, `orches-cache.json`, `local-mcp.json`, `local-admin.json`; `AA_CONNECTOR_DATA_DIR` override) |
| `internal/mcp/` | Streamable HTTP MCP transport (local loopback bearer token vs cloud OAuth 2.1 bearer token with automatic refresh) |
| `internal/format/` | Compact natural-language formatter + `--json` serializer |
| `internal/skill/` | Embedded Agent Skill text (synced from `skills/agents-anywhere/` via `connector-v3/scripts/sync-orches-skill.mjs`) |
| `internal/version/` | Synchronized by `scripts/bump-v3-version.mjs` |

## Common Commands

```bash
orches status                                   # Verify local loopback & cloud MCP reachability
orches devices                                  # Discover online normal-mode devices
orches agents [device]                          # List enabled agents & readiness
orches projects [device]                        # List registered project directories
orches sessions [--query <q>]                   # List sessions and assign short handles (s1, s2, ...)
orches sessions read s1 [--max-turns 6]         # Bounded read (also supports index `2` or title)
orches sessions create <dev> codex -C <dir> --prompt-file prompt.md
orches sessions send [s1] --stdin [--delivery auto|steer|queue] [--client-msg-id <key>]
orches sessions wait [s1] [--after-turn N]      # Wait for idle / waiting / error / read_only
orches sessions approve <session> --action <id> # Answer pending approval or structured prompt
orches files read [device] <path>               # Bounded text read (ls/search/write also supported)
orches exec [device] -C <dir> -- <cmd>          # One-shot command with exit-code propagation
orches term ls|open|read|write|close ...        # Persistent interactive PTYs
```

## Build, Test & Skill Sync

```bash
cd orches-cli
go vet ./...
go test -race ./...
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ./bin/orches ./cmd/orches

# After changing CLI commands, flags, or help text, keep Agent Skills synced:
cd ../connector-v3 && node scripts/sync-orches-skill.mjs generate
```
