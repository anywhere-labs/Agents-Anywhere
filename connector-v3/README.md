# Agents Anywhere v3 Connector（`connector-v3`）

`connector-v3` 是 Agents Anywhere v3 架构的第一层（工作设备侧主机进程）：基于 TypeScript / Node.js 22+、`meshcall@0.5.0`、第一方 AAP v0.1（`@anywhere-labs/aap` + `@anywhere-labs/aap-adapter-acp`）与内置 `node:sqlite` 双库底座构建。

## 核心能力（已实现）

- **双 Mesh 物理隔离与 9 个服务**：
  - `LocalMesh`（本机嵌入式 `meshcall-router`，仅监听 `127.0.0.1`，无匿名用户）：`aa.v3.LocalAdmin` 独立常驻 Mesh + 7 个业务服务（`aap.v1.Agents`、`aap.v1.Sessions`、`aa.v3.Agents`、`aa.v3.Terminals`、`aa.v3.Device`、`aa.v3.Logs`、`aa.v3.Previews`），本机免配对。
  - `RemoteMesh`（云端边缘 Router，仅显式上线后连接）：`aa.v3.DeviceAdmin` + 7 个业务服务，由 `DeviceGate` 强制执行 `encrypted`（仅已配对 `Noise_IK` 密封隧道 + 实时吊销）/ `normal`（客户端隧道 + 可选 `allow_mcp`）安全边界。
- **第一方 AAP v0.1 多 Agent 中枢与原生直连模型网关**：统一驱动 19 款内置 Agent（含 Claude Code、Codex、Antigravity、DeepSeek Harness、WorkBuddy、Pi、Oh My Pi 等）及任意自定义 ACP v1/v2 或 AAP Agent（复合会话 ID `<agent_id>:<native_session_id>`、`ext["aa/*"]` 置顶/排序/归属叠加、10 分钟无侵入会话列表刷新、全局闲置休眠与自动唤醒、订阅用量查询）；内置原生直连模型配置读写引擎（`src/runtime/agent-config/`），零代理端口直写 13 款支持自定义网关的 Agent 真实配置文件并保留首次接管前无损备份。
- Codex 异步提问可以选择选项、填写自己的答案或跳过，等待回答期间仍可继续发消息。回答会发给正在运行的任务，任务已结束时会开始新一轮。重新打开会话后仍可回答未处理的问题，已回答或跳过的表单不会重复出现。
- 新建对话时，Connector 不给任何 Agent 预设标题，反重力、DSH 等可自行命名。Codex 默认在首轮成功后额外调用一次当前模型生成标题。关闭、生成失败或本机 Codex 不支持时保留预览。手动命名的对话和已有对话不受影响。详见[会话标题设置](../docs/v3/session-titles.md)。
- **SQLite 双库物理分离（`0600` + WAL）**：`state.db` 仅保存不可重建真相与 Sidecar（严禁写入消息正文）；`cache/cache.db` 保存可随时清空重建的扫描/能力/会话列表缓存。
- **跨设备 Commit-Reveal SAS 配对**：8 位 Crockford Base32 核对码（仅设备侧可见）、防暴力枚举退避锁、实时吊销立即中止在途 RPC / 流。
- **双接口与单实例互斥**：`anywhere-cli serve --rpc [--shutdown-on-stdin-close]`（单行 `ready` JSON 握手，日志不污染 stdio）与单写入者 CLI（npm 包 `anywhere-cli`，随包提供 `anywhere-cli` 与 `orches` 命令）；按 `dataDir` 使用原子 `wx` 锁 + `LocalAdmin/status` 活体探活互斥。
- **代码即契约**：`generated/aa-v3-connector.meshcall.json` 与 `generated/clients/*.ts` 由 `meshcall generate` 自动生成并随 CI 校验防漂移。

## 构建、校验与运行

环境要求：Node.js `>= 22.5.0`，Corepack / Yarn 4。

```bash
cd connector-v3

# 全量检查（MESHCALL_STRICT=1 类型检查 + 全部单测与集成测试 + 契约防漂移校验）
corepack yarn check

# 单独构建 / 类型检查 / 重新生成契约与客户端
corepack yarn build
corepack yarn typecheck
corepack yarn contracts:generate
corepack yarn contracts:check
```

### 宿主模式（供 Desktop 等拉起）

```bash
node dist/src/cli.js serve --rpc --shutdown-on-stdin-close [--data-dir <dir>]
```

就绪后仅向 `stdout` 输出单行 `{ v: 1, event: "ready", router_url, http_url, admin_token, local_tunnel, ... }`，之后所有控制操作通过本机 Router 调用 `aa.v3.LocalAdmin` 与业务 7 服务。

### 全局安装与常用 CLI 命令

```bash
npm install -g anywhere-cli@beta
```

默认数据目录为 `~/.agents-anywhere/connector-v3`（可通过 `--data-dir` 或 `AA_CONNECTOR_DATA_DIR` 覆盖）；添加 `--json` 输出机器可读 `{ ok, data | error }` / NDJSON。源码调试时可用 `node dist/src/cli.js` 替代 `anywhere-cli`：

```bash
anywhere-cli serve [--replace]
anywhere-cli stop
anywhere-cli status [--watch] [--json]
anywhere-cli login [start|poll|status] [--server <url>] [--access-level device|full] [--no-browser]
anywhere-cli online --mode <encrypted|normal>
anywhere-cli offline
anywhere-cli mode [encrypted|normal]
anywhere-cli mcp [local|cloud] [on|off]
anywhere-cli lan [status|enable|disable|qr|clients|peers] ...
anywhere-cli agents [list|enable|disable|restart|settings] ...
anywhere-cli agents settings codex --auto-title on|off
anywhere-cli config [status|apply|set|diff|restore] ...
anywhere-cli profile [list|add|show|remove] ...
anywhere-cli pair [list [--all] | watch | allow [id] [--wait] | approve [id] --code XXXX-XXXX | reject [id]]
anywhere-cli clients [list|add|revoke] ...
anywhere-cli previews [list|open|update|close] ...
anywhere-cli logs [--lines N] [--follow]
anywhere-cli cache clear
anywhere-cli local-token [--scopes s1,s2] [--tunnel]
anywhere-cli service install [--replace]
anywhere-cli service [status|start|stop|restart|uninstall]
```

### 后台服务（Linux）

`anywhere-cli service install` 与发行版守护进程（如 sshd）相同：生成 systemd **系统级**服务 `/etc/systemd/system/agents-anywhere-connector-<user>.service`，挂在 `multi-user.target` 下开机即启动、无需任何人登录，并以 `User=<安装用户>` 运行 `anywhere-cli serve --data-dir <dataDir>`（Connector 从不以 root 运行）。

- 以目标用户本人身份运行（不要加 `sudo`，以 root 运行会被拒绝并返回 `run_as_root`）；写入 unit 与 `systemctl daemon-reload / enable / restart` 合并为一次 `sudo` 调用，只输入一次密码。`--json` / 非交互模式使用 `sudo -n`，无缓存凭据时直接返回 `sudo_failed`，不会挂起。
- 每个用户一个 unit，同一台机器上的多个账号互不影响。
- 已有服务以外的 Connector 在运行时默认拒绝安装（退出码 `4`），`--replace` 会先优雅停止它再交给服务。安装完成后等待 Connector 就绪才返回，启动失败时附带最近的服务日志。
- unit 以 `Restart=on-failure` 运行：崩溃自动重启，`anywhere-cli stop` 等正常退出则保持停止直到下次开机或 `service start`；`RestartPreventExitStatus=4` 避免与其他 Connector 争锁时反复重启。
- unit 只固化安装时的 `PATH`（去掉 fnm 等每个 shell 独有的临时目录）、语言与代理变量（白名单），不会写入其他环境变量；Node 或 `anywhere-cli` 路径失效时 `service status` 会提示重新安装。安装信息记录在 `<dataDir>/service.json`。
- `service status` 不需要 sudo；`start` / `stop` / `restart` / `uninstall` 需要。日志：`journalctl -u agents-anywhere-connector-<user>.service -e`（不在 `adm` / `systemd-journal` 组时加 sudo）。
- 服务进程不在登录会话内，没有 `XDG_RUNTIME_DIR` 与用户级 D-Bus，依赖桌面密钥环的工具可能需要登录后才能使用。
- macOS 与 Windows 暂不支持，返回 `unsupported_platform`。

## 注意事项

- **单写入者原则**：当 `serve` 正在运行时，所有 CLI 子命令一律走本机 `LocalAdmin` / 业务 RPC，绝不绕过进程直改 SQLite；若已有活体实例在跑，第二次 `serve` 默认以退出码 `4`（`already_running`）退出，仅显式传 `--replace` 时优雅替换。
- **不提交 lockfile 与产物**：`yarn.lock`、`dist/`、`*.db` 均被 `.gitignore` 忽略，请勿手动加入版本控制。
- **在线/离线双模式配置命令**：`anywhere-cli config` 与 `anywhere-cli profile` 在守护进程运行时走本机 RPC，未启动时自动切入离线直读直写模式。

## 相关文档

- [AA v3 新版全栈架构整理方案](../docs/v3/next-architecture-proposal.md)
- [v3 CI/CD 编译与发布指南](../docs/v3/release-cicd.md)
- [跨语言 SAS 测试向量](../contracts/aa-v3/sas-vectors.json)
