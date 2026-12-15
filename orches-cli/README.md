# Orches CLI (`orches`)

Zero-dependency native Go CLI for Agents Anywhere orchestration (thin MCP proxy sharing `~/.agents-anywhere/connector-v3` credentials).

## Why Go?

- **~5ms startup** (vs ~170ms launching Electron with `ELECTRON_RUN_AS_NODE=1`) and zero Chromium stderr noise.
- **Zero-WebSocket hot path**: reads `local-mcp.json` and `orches-mcp-auth.json` directly, routes local-machine calls over `127.0.0.1` loopback automatically, and caches recent device/session lookups (`orches-cache.json`).
- **Compact Natural Language default output & short handles**: designed for LLM agents and humans alike — low token footprint, stable short session handles (`s1` / `s2`), list-index & unique-title addressing, implicit last-session targeting, `--stdin` / `--prompt-file` input, automatic idempotency keys (`--client-msg-id` / `--idempotency-key`), explicit read-only/approval constraints, and ready-to-run `Next:` CLI hints (`--json` remains available for scripts).

## Build & Test

```bash
cd orches-cli
go test ./...
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ./bin/orches ./cmd/orches
```
