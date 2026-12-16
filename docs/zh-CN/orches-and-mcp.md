<!-- aa:block id="orches.transports" -->
# Orches 与 MCP 多 Agent 编排参考

> [English Version](../en/orches-and-mcp.md) · 适用版本：v3 主线（`3.0.0-beta.9`）

Agents Anywhere v3 提供统一的 **22 工具 MCP（Model Context Protocol）编排接口** 与零依赖原生 Go **`orches` CLI**，支持 **云端跨设备（OAuth 2.1 PKCE）** 与 **本机回环（完全离线可用）** 双通道。

> **端到端加密（E2EE）隐私红线**：开启 `encrypted` 模式的设备**永远不会暴露给云端 `/mcp`**。如需在本机使用 `orches` 或本地 MCP，可在该电脑的「设备设置 › 外部控制」单独开启「允许本机外部工具」（`anywhere-cli mcp local on`，仅监听 `127.0.0.1`），此时「允许云端外部工具」保持锁定关闭。

| 通道 | 端点 / 接入方式 | 鉴权与作用域 | 适用场景 |
| --- | --- | --- | --- |
| **云端 MCP（跨设备）** | Streamable HTTP `https://<domain>/mcp`；支持 RFC 9728/8414 自动发现与 `POST /oauth/register` | OAuth 2.1 + PKCE；Scopes：`devices:read`、`sessions:read`、`sessions:write`、`approvals:answer`（默认不勾选） | 跨多台标准保护（`normal` + `allow_mcp`）电脑编排与云盘中转 |
| **本机 MCP（HTTP）** | `http://127.0.0.1:18940/mcp`（读 `local-mcp.json`） | `Authorization: Bearer aamcp_local_...`（可随时轮换） | `orches` 毫秒级本机直连、离线或 E2EE 本机编排；`device_id` 可省略 |
| **本机 MCP（stdio）** | `anywhere-cli mcp serve` | 自动读取本机 `local-mcp.json` | 直接接入 Claude Desktop / Cursor / Codex CLI 的 `mcpServers` 配置 |
<!-- /aa:block -->

<!-- aa:block id="orches.tools" -->
## 22 个统一 MCP 工具清单

所有工具均声明 `annotations.readOnlyHint`，并在 `initialize.instructions` 中下发统一编排约定：

| 分组 | 工具（Scope · 只读） | 核心语义与边界 |
| --- | --- | --- |
| **发现** | `list_devices` (`devices:read`, R)<br>`list_agents` (`devices:read`, R)<br>`list_projects` (`devices:read`, R) | 发现已授权 `normal` 设备、已启用 Agent 能力与已注册项目及 `default_cwd`（先发现、不猜路径） |
| **会话读写与等待** | `list_sessions` (`sessions:read`, R)<br>`read_session` (`sessions:read`, R)<br>`wait_session` (`sessions:read`, R) | 分页列表（默认 20）；有界读取（默认最近 6 轮、≤24k 字符、`before_turn_seq` 翻页，返回 `read_only`/`read_only_reason`/`pending_interactions`）；有界等待终态（`idle`/`waiting`/`error`/`read_only`，云端 ≤55s、本机 ≤90s，需传 `after_turn_seq`） |
| **会话控制与审批** | `create_session` (`sessions:write`, W)<br>`send_message` (`sessions:write`, W)<br>`stop_session` (`sessions:write`, W)<br>`answer_approval` (`approvals:answer`, W) | `create_session` 支持可选 `prompt` 一步建聊+发送；`send_message` 支持 `delivery: auto\|steer\|queue` 与 15 分钟幂等去重，只读锁定时报错拒绝；`answer_approval` 传 `action_id` + `answers`/`reason` |
| **设备文件与云盘** | `list_files` / `search_files` / `read_file` (`devices:read`, R)<br>`write_file` (`sessions:write`, W)<br>`list_drive_files` (`devices:read`, R)<br>`save_to_drive` (`sessions:write`, W) | `read_file` 有界分块（默认 32KB、上限 256KB、二进制不灌 base64）；`write_file` 原子写并自动建父目录；`save_to_drive` 由 Connector 直传 S3 返回 `drive:/...` 引用（云端 MCP） |
| **Shell 与持久 PTY** | `run_shell` (`sessions:write`, W)<br>`list_terminals` / `terminal_read` (`devices:read`, R)<br>`open_terminal` / `terminal_write` / `close_terminal` (`sessions:write`, W) | `run_shell` 一次性非交互命令（超时强杀进程树）；持久 PTY 实时同步到桌面/Web 侧栏，`terminal_read` 返回 `@xterm/headless` 纯文本快照或自 `after_seq` 起的去 ANSI 增量 |
<!-- /aa:block -->

<!-- aa:block id="orches.cli-architecture" -->
## `orches` Go CLI 设计与高频用法

源码：[`orches-cli/`](../../orches-cli/README.md)（零外部依赖纯 Go 标准库，随 npm `anywhere-cli` 与 Desktop v3 一并分发）。

- **为什么独立用 Go 写**：~5 ms 冷启动（对比 `ELECTRON_RUN_AS_NODE=1` 约 170 ms），零 Chromium stderr 噪声。
- **自动回环快路径**：调用本机设备时自动直连 `local-mcp.json`（`127.0.0.1:18940`），跨设备调用走 `orches-mcp-auth.json` 云端 OAuth 2.1，结果元数据缓存在 `orches-cache.json`。
- **面向 LLM 省 Token 与防错特性**：
  - 默认输出极简自然语言（脚本可用 `--json` 获取全量结构化输出），并在末尾给出可直接执行的 `Next:` 提示。
  - `orches sessions list` 自动分配稳定短句柄（`s1`、`s2`）与行号，支持按短句柄、序号、前缀或唯一标题寻址；执行过读取/发送后省略会话 ID 默认沿用上次会话。
  - 多行长提示词支持 `--stdin`（或 `-`）与 `create --prompt-file <file>`；`send` / `create -p` 默认自动生成 15 分钟 TTL 幂等键（支持显式 `--client-msg-id` / `--idempotency-key`）。
<!-- /aa:block -->

<!-- aa:block id="orches.workflow" -->
## 推荐编排工作流与边界处理

1. **先发现，再操作**：`orches status` → `list_devices` → `list_agents` + `list_projects`，绝不盲猜目录路径或 Agent 名称。
2. **有界读历史，按需展开工具细节**：`read_session` 默认最近 6 轮；仅在排障时传 `include_tool_details=true`。
3. **一步派发 + 显式 `after_turn_seq` 等待**：`create_session(..., prompt)` 后用 `wait_session(after_turn_seq=0)`；续发前记录上一轮 `turn_seq` 防止把旧回合的 `idle` 误判为新回合完成。
4. **正确处理只读写锁与非阻塞提问**：
   - 遇到 `read_only: true` 且 `read_only_reason: "locked_by_other_writer"`（例如本地终端正打开同一条 Codex 对话）时，停止重试 `send_message`，向用户说明或新建会话。
   - `pending_interactions` 中 `blocking: false` 的异步提问不会阻断回合完成，`wait_session` 会继续等到任务结束；仅阻塞式审批/提问会让会话进入 `waiting`。
<!-- /aa:block -->

<!-- aa:block id="orches.skill-sync" -->
## 官方 Agent Skill 安装与源码同步

官方 Skill 定义位于 [`skills/agents-anywhere/SKILL.md`](../../skills/agents-anywhere/SKILL.md) 与 [`references/tools.md`](../../skills/agents-anywhere/references/tools.md)：

```bash
# 供外部 Agent 客户端安装
npx skills add anywhere-labs/Agents-Anywhere --skill agents-anywhere
# 或桌面端在「设置 › 账号与云端 › Orches 编排」一键安装并同步到本机各 Agent

# 修改 CLI 或 Skill 后，必须同步到 connector-v3 / web-v3 / orches-cli 内嵌资源：
(cd connector-v3 && node scripts/sync-orches-skill.mjs generate)
```

> 内置实验性 Orches 助手的系统提示词由 [`web-v3/lib/assistant/system-prompt.ts`](../../web-v3/lib/assistant/system-prompt.ts) 根据当前挂载的本机/云端 MCP、Cloud VFS 与 `js_run` 状态动态装配。
<!-- /aa:block -->
