# Orches CLI (`orches-cli/`) — Agent 工作指南

本文件补充根目录 [AGENTS.md](../AGENTS.md)，聚焦原生 Go 编排工具 `orches` 的工程约束与模块边界。

## 定位与硬约束

- **零外部依赖纯 Go 标准库**：`go.mod` 声明 `go 1.24`，**严禁引入任何第三方 Go 模块**（无 `require`、无 `go.sum`），保证 `CGO_ENABLED=0` 静态单文件交叉编译（随 Desktop v3 打包分发，启动耗时 ~5ms）。
- **默认自然语言输出（LLM-First）**：面向编码 Agent 默认输出低 Token、带精确 ID 与 `Next:` 提示的自然语言摘要；仅在显式传 `--json`/`-j` 时向 `stdout` 输出严格结构化 JSON（诊断信息仅走 `stderr` 或 JSON 错误包络）。
- **共享 Connector 凭据与只读发现**：复用 `~/.agents-anywhere/connector-v3`（`--data-dir` / `AA_CONNECTOR_DATA_DIR`）下的 `local-admin.json` / `local-mcp.json`，登录态经本地 `aa.v3.LocalAdmin` 委托管理，不额外保存独立用户刷新令牌；凭据文件写入强制 `0600` 原子 rename。
- **不碰端到端加密设备**：加密（E2EE）设备按设计排除在 MCP / Orches 之外，绝不尝试绕过或索要密钥。

## 目录职责地图

| 路径 | 职责与关键不变量 |
| --- | --- |
| `cmd/orches/main.go` | 信号感知入口（`SIGINT`/`SIGTERM`）、TTY 检测，注入 `cli.IO` 调用 `cli.Run`（保证全流程进程内可测）。 |
| `internal/cli/app.go` | 顶层命令路由（`status` / `login` / `logout` / `use` / `devices` / `agents` / `projects` / `sessions` / `files` / `drive` / `exec` / `term` / `tools` / `call` / `skill` / `completion` / `version`）、全局 flag 与确定性语义退出码（`0` 正常、`1` 通用错误、`2` 用法错误、`3` 未登录/过期、`4` 权限不足、`124` 超时）。 |
| `internal/cli/args.go` | 零依赖命令行解析器（长短参数、`--` 透传、拼写建议、`--idempotency-key` / `--client-msg-id` 最长 128 字符校验与 UUIDv4 自动生成）。 |
| `internal/cli/commands_sessions.go` | 会话全生命周期命令：`sessions [ls\|read\|wait\|create\|send\|stop\|approve]`；长等待按 `maxWaitSliceSec = 55s` 自动分片；`send --wait` 发送前先记录 `prevSeq` 防误命中旧回合；写失败时随错误输出生成的幂等键供安全重试。 |
| `internal/cli/commands_io.go` | 设备文件（`files ls\|search\|read\|write`，支持 `--all` 分片读取与二进制 base64 写入）、云盘（`drive ls\|save`，强制走云端）、单次命令（`exec [device] -- <cmd>` 透传远端退出码）、交互终端（`term ls\|open\|read\|write\|close`）及原始 `tools`/`call`。 |
| `internal/cli/resolver.go` | 零 RPC 优先的目标解析器（`smartResolver`）：设备支持 UUID / 名称 / 唯一前缀 / `use` 默认设备 / 单在线设备自动推断；会话按 7 级确定性顺序解析（隐式 `last_session` → 稳定短句柄 `s1`/`s2` → 1-based 列表序号 → 缓存精确 ID → 仅读场景前缀/标题 → 实况 `list_sessions` 校验 → 复合 `<agent>:<id>` 字面回退）；**写操作遇模糊匹配一律拒绝并列出候选**。 |
| `internal/config/paths.go`、`store.go` | 数据目录解析与共享 v1 JSON 存储：`orches-config.json`（默认设备、每服务端复用 `client_id`）、`orches-mcp-auth.json`（缓存 Cloud MCP 令牌）、`orches-lookup-cache.json`（设备缓存 30s、会话与稳定短句柄 `sN` 缓存 30m 上限 200、列表序号 15m）以及 `local-mcp.json`/`local-admin.json` 只读发现。 |
| `internal/mcp/client.go` | Streamable HTTP JSON-RPC 2.0 MCP 客户端（`ProtocolVersion = "2025-06-18"`，兼容 JSON 与 SSE）。路由优先级：`--endpoint`/`ORCHES_MCP_URL` → `--local` → 缓存 `orches-mcp-auth.json`（零 LocalAdmin RPC 热路径）→ 冷启动/401 单次刷新 → 自动回退本地 MCP。`auto` 模式下对本机设备的非云盘工具走 `127.0.0.1` 回环快路径（`CloudOnlyTools`：`list_drive_files`、`save_to_drive` 永不走本地），连接失败或 401 静默回退云端。 |
| `internal/mcp/local_admin.go`、`oauth.go` | `LocalAdmin` 回环 HTTP 客户端（兼容 `AllowLocalMcp` 与旧字段 `AllowMcp`）及无浏览器 Cloud OAuth 2.1 + PKCE S256 令牌签发器（复用持久化 `client_id`，失效时仅动态重注册一次）。 |
| `internal/format/` | LLM 友好自然语言渲染（`natural.go`，短 ID 展示与 `Next:` 建议）、终端配色/TTY 与 `NO_COLOR`（`style.go`）、Shell 补全（`completion.go`）与 Levenshtein 拼写纠错（`suggest.go`）。 |
| `internal/skill/` | `//go:embed` 内嵌官方 Agent Skill 文档（`assets/SKILL.md`、`assets/references/tools.md`）及多工具安装逻辑（`agents` / `claude` / `codex` / `cursor` / `opencode`）。 |
| `internal/version/version.go` | 版本常量（由根目录 `scripts/bump-v3-version.mjs` 统一同步，支持 `-ldflags` 覆盖）。 |

## 修改与验证

- 改动命令、参数或帮助文案后，同步重新生成 Skill 资产：
  ```bash
  cd ../connector-v3 && node scripts/sync-orches-skill.mjs generate
  ```
- 修改完成必跑：
  ```bash
  cd orches-cli
  go vet ./...
  go test -race ./...
  CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /tmp/orches ./cmd/orches
  ```
- 禁止把编译产物提交进仓库；变更 `LocalAdminDiscovery` / `LocalMcpDiscovery` 字段时必须同步核对 `connector-v3/src/storage/lock.ts` 并保持向后兼容。
