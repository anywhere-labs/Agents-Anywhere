# Agents Anywhere v3 MCP 接入与编排指南

Agents Anywhere v3 提供统一的 **MCP（Model Context Protocol）** 编排接口，支持在 **云端跨设备（OAuth 2.1）** 与 **本机离线/局域网（Loopback HTTP / stdio）** 两种模式下调用统一的 **22 个工具**，涵盖跨设备 Agent 编排、设备文件读写、设备文件直传云盘、一次性 Shell 命令与持久交互式 PTY 终端。

> **隐私红线**：启用端到端加密（`encrypted` 模式）的设备**永远不会暴露给云端 `/mcp`**，也不会出现在云端 MCP 的设备列表或工具结果中。如高信任用户希望在本机使用 `orches` CLI 或本地 MCP 客户端，可在本机的 **设备设置 › 外部控制** 中独立开启「允许本机外部工具」（仅监听 `127.0.0.1` 回环），此时「允许云端外部工具」保持锁定关闭，不会向云端开放任何访问权限。

---

## 1. 两种接入方式

### 方式一：云端 MCP（跨设备，OAuth 2.1 + PKCE）

- **Streamable HTTP 端点**：`https://<你的域名>/mcp`（例如 `https://v3.agents-anywhere.com/mcp`）
- **自动发现**：支持 RFC 9728（`/.well-known/oauth-protected-resource`）、RFC 8414（`/.well-known/oauth-authorization-server`）与动态客户端注册（`POST /oauth/register`）
- **内置挂载**：在 Web / Desktop 的 **设置 › Orches** 中可一键挂载云端 `/mcp` 并选择授权设备与权限范围。
- **权限范围（Scopes）**（保持极简，仅需在设备本地开启「允许云端外部工具」或运行 `aa-connector mcp cloud on` 即可使用）：
  - `devices:read`：查看设备、可用 Agent、项目目录、设备文件读取/搜索、云盘列表、终端列表与终端输出读取
  - `sessions:read`：检索会话列表、读取历史记录、等待会话响应
  - `sessions:write`：新建会话、发送消息、停止回合、写入设备文件、转存文件到云盘、运行 Shell 与管理持久终端
  - `approvals:answer`：回复待确认审批或交互问题（**授权页默认不勾选**，需显式开启）

### 方式二：本机 Connector MCP（单机，支持完全离线）

在 Desktop（**设备设置 › 外部控制 › 允许本机外部工具**）或命令行（`aa-connector mcp local on`，云端开关为 `aa-connector mcp cloud on|off`）开启本机外部工具后，Connector 自动启动仅监听 `127.0.0.1` 的本机 MCP 服务并写入 `0600` 权限的 `local-mcp.json`（离线、标准保护及端到端加密模式下均可在本地独立开关，其中端到端加密模式仅允许本机回环访问，云端 `/mcp` 始终拒绝开启）：

- **Stdio 桥接**（推荐用于 Claude Desktop / Cursor / Codex CLI）：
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
- **Loopback HTTP**：`http://127.0.0.1:18940/mcp` + `Authorization: Bearer aamcp_local_...`（可在界面随时复制或轮换令牌）。
- 本机模式下所有单设备工具的 `device_id` 参数均为**可选**，省略时自动指向当前设备。

---

## 2. 工具清单（22 个统一工具）

所有工具均声明 MCP `annotations.readOnlyHint`，并且服务端会在 `initialize` 响应的 `instructions` 字段下发标准调用约定。

| 工具 | 权限 Scope | 只读 | 说明 |
| --- | --- | --- | --- |
| `list_devices` | `devices:read` | 是 | 列出已授权的普通模式设备（支持 `query`、`presence`、`limit`、`offset`） |
| `list_agents` | `devices:read` | 是 | 列出目标设备上已启用的 Agent 及其就绪状态、鉴权状态和可创建能力 |
| `list_projects` | `devices:read` | 是 | 列出目标设备上已注册的项目目录和 `default_cwd`，避免猜测路径 |
| `list_sessions` | `sessions:read` | 是 | 按设备/Agent/目录/关键词/状态/时间筛选并分页列出对话（默认 20 条） |
| `read_session` | `sessions:read` | 是 | 有界读取对话历史（默认最近 6 轮、<= 24k 字符，支持 `before_turn_seq` 向前翻页），并显式返回 `session.read_only` / `read_only_reason` 与 `pending_interactions` |
| `wait_session` | `sessions:read` | 是 | 有界等待运行中的对话进入终态（`idle` / `waiting` / `error` / `read_only`，云端最长 55s，本机最长 90s），支持 `after_turn_seq` 防止旧回合误判 |
| `create_session` | `sessions:write` | 否 | 创建新对话；支持可选 `prompt` 一步创建并发送首条消息、`selections` 指定模型/模式，省略 `cwd` 时自动使用默认或临时工作区 |
| `send_message` | `sessions:write` | 否 | 向已有对话发送消息（支持 `delivery`: `auto` / `steer` / `queue`）；只读锁定时报错拒绝 |
| `stop_session` | `sessions:write` | 否 | 中断当前正在执行的回合 |
| `answer_approval` | `approvals:answer` | 否 | 回复待处理审批或结构化表单问题：传 `action_id`（或兼容别名 `decision`），表单传 `answers` 对象，文本说明传 `reason` |
| `list_files` | `devices:read` | 是 | 有界列出设备目录（支持 `show_hidden`、`query` 与分页；Windows 支持 `/` 盘符根） |
| `search_files` | `devices:read` | 是 | 按文件名关键词搜索设备文件（自动跳过 `node_modules` / `.git`） |
| `read_file` | `devices:read` | 是 | 有界读取设备文本文件（默认 32KB / 上限 256KB，支持 `offset_bytes` 分页；二进制文件仅返元信息不灌 base64） |
| `write_file` | `sessions:write` | 否 | 原子写入设备文件（支持 `utf8` / `base64`，自动创建父目录） |
| `list_drive_files` | `devices:read` | 是 | 列出云盘目录、文件、`drive:/...` 引用与配额信息（云端 MCP） |
| `save_to_drive` | `sessions:write` | 否 | 由 Connector 直传 S3 将设备文件转存到云盘并返回 `drive:/...` 引用（云端 MCP，支持大文件与二进制） |
| `run_shell` | `sessions:write` | 否 | 运行一次性非交互式 Shell 命令（支持 `cwd`、超时强杀进程树、输出预算截断） |
| `list_terminals` | `devices:read` | 是 | 列出设备上活跃及近期退出的持久交互式终端 |
| `open_terminal` | `sessions:write` | 否 | 创建持久交互式 PTY 终端（支持可选初始 `command`，并在桌面/Web 侧边栏实时可见） |
| `terminal_read` | `devices:read` | 是 | 读取持久终端的 `@xterm/headless` 纯文本屏幕快照或自 `after_seq` 起的去 ANSI 增量输出 |
| `terminal_write` | `sessions:write` | 否 | 向持久终端发送文本或控制键（如 `\u0003` Ctrl-C），可选回车并短暂等待后回传最新屏幕与增量输出 |
| `close_terminal` | `sessions:write` | 否 | 终止持久终端及其进程树 |

---

## 3. 推荐编排工作流

1. **先发现，不猜路径**：`list_devices` → `list_agents(device_id)` + `list_projects(device_id)`。
2. **有界读取历史**：`list_sessions(agent/cwd/query/state)` → `read_session(max_turns=6)`；只在排错时按需开启 `include_tool_details=true`。
3. **一步派发 + 有界等待**：`create_session(..., prompt="...")` → `wait_session(after_turn_seq=0)`；或在已有会话上先确认非只读后 `send_message` → `wait_session(after_turn_seq=<上一轮 seq>)`。
4. **正确处理锁与审批**：
   - 遇到 `session.read_only: true` 且 `read_only_reason: "locked_by_other_writer"`（例如该 Codex 对话正被终端里的另一个 Codex 进程占用）时，不要重复调用 `send_message`，应向用户说明当前为只读状态或新建会话。
   - `pending_interactions` 中标有 `blocking: false` 的问题可以稍后回答，`wait_session` 会继续等待当前任务完成；只有阻塞式请求才让会话进入 `waiting`。回答前先向用户确认，或按已有授权传入精确的 `action_id` 与 `answers`/`reason`。

---

## 4. 安装官方 Agent Skill

本仓库在 [`skills/agents-anywhere/SKILL.md`](../../skills/agents-anywhere/SKILL.md) 提供了符合 Agent Skills 规范的官方 Skill（含 [`references/tools.md`](../../skills/agents-anywhere/references/tools.md) 详细契约参考），可直接安装到 Claude Code、Codex、Cursor、Antigravity 等支持 Skill 的客户端中：

```bash
# 使用 skills CLI 安装（仓库公开发布后）
npx skills add anywhere-labs/Agents-Anywhere --skill agents-anywhere

# 或在本地直接复制 / 链接到客户端 skills 目录
ln -s /path/to/Agents-Anywhere/skills/agents-anywhere ~/.agents/skills/agents-anywhere
```

内置编排助手 **Orches** 已在 [`web-v3/lib/assistant/system-prompt.ts`](../../web-v3/lib/assistant/system-prompt.ts) 自动装配了与本指南一致的动态系统提示词，会根据当前是否挂载本机/云端 MCP、Cloud VFS、`js_run` 与审批模式自动调整行为。
