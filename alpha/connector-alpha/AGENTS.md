# Agents Anywhere v3 Connector (`connector-v3`) — Agent Guidelines

`connector-v3/` 是工作设备侧主机与统一命令行工具 `anywhere-cli`（TypeScript、Node ≥ 22.5、Yarn），承载 MeshCall 服务、LAN 直连与 8 位 SAS 配对、19 款内置 Agent 适配（原生 AAP + ACP）以及自研原生模型网关配置引擎。

## 目录职责地图

| 目录 | 职责与边界 |
| --- | --- |
| `src/host/` | 宿主总装配（`connector-host.ts`）、嵌入式本机 Router（`local-router-host.ts`）与控制面 HTTP / Device Flow 客户端（`cloud-client.ts`）。 |
| `src/services/` | 7 个 MeshCall 服务契约与处理器：`LocalAdmin`（仅 `LocalMesh`）、`DeviceAdmin`（仅 `RemoteMesh`）、`Agents`（薄门面 + `agents/{schemas,install-runner,install-update-controller,auth-controller,providers-controller,config-and-integrations,usage-controller}.ts`）、`Device`（含单跳 LAN 中转）、`Terminals`、`Logs`、`Previews`。 |
| `src/runtime/agents/` | `multi-agent-aap-hub.ts`（薄编排门面 + `hub/{types,runtime-supervisor,sidecar-projector,notification-router,session-mutations,watch-streams}.ts`）、`stream-coalescer.ts`（50ms 前置节流）、`timeline-budget.ts`（首帧/翻页字节预算）、`compact-diff.ts`、安装/更新/鉴权、原生 AAP 驱动与 `workbuddy/`（7 文件 WorkBuddy IPC/JSONL 适配器）。 |
| `src/runtime/agent-config/` | 零守护进程原生直写模型配置引擎（`engine.ts`、`backup-store.ts`、`profile-store.ts`、`vendor-models.ts`）与已抽离的 `vendor-drivers/`（15 文件，覆盖 13 可写 + 7 只读驱动）。 |
| `src/runtime/lan/` | `LanMesh` 单端口网关、mDNS 广播/发现、Happy Eyeballs 探测、ECDH+HMAC 隧道证明与严格单跳中转。 |
| `src/runtime/mcp/` | 本机回环 MCP HTTP 服务（`127.0.0.1:18940`）与 `anywhere-cli mcp serve` stdio 桥接。 |
| `src/runtime/{device,terminal,preview}/` | 文件系统/Git/附件与云盘流转、PTY + `@xterm/headless` 屏幕快照与单控者锁、FRP 端口预览隧道。 |
| `src/security/` | `device-gate.ts`（三层 Mesh 隔离、`Noise_IK` 强门禁、协作者 ACL 与即时撤销）、`sas-pairing.ts`（Commit-Reveal 8 位安全码状态机）。 |
| `src/storage/` | 双 SQLite 分离：`state-db.ts`（`state.db` 不可重建权威状态，SSOT 禁用正文键）与 `cache-db.ts`（`cache/cache.db` 可自愈重建缓存），以及单写者锁 `lock.ts`（`connector.lock` + `local-admin.json`）。 |
| `src/common/` & `src/contracts/` | 跨平台子进程卫生（`child-env.ts`、`executable.ts` Windows `.cmd` 解包）、`crockford`、`fractional-index`、`idempotency-cache`、`network-proxy`、`paths` 与 `timeline-types.ts`。 |
| `src/cli/` | `anywhere-cli` 子命令入口（`cli-runner.ts` 运行时走本地 RPC、`offline-ops.ts` 离线直操作）及 TS `orches` 回退/Skill 同步脚本。 |

## 好例子与反例（先看邻居再动手）

新增功能或扩展模块时，**按好例子照猫画虎，禁止继续往反例大文件里堆代码**：

- **好例子（照着写）**：
  - 新建 MeshCall 服务 → 照 `src/services/previews-service.ts`（359 行）或 `src/services/logs-service.ts`（167 行）写：单一领域边界、清晰 Zod 契约、依赖通过构造函数显式注入。
  - 服务领域控制器拆分 → 照 `src/services/agents/`（`schemas`、`install-update-controller`、`auth-controller`、`providers-controller`、`config-and-integrations`、`usage-controller`）与 `src/runtime/agents/hub/`（`types`、`runtime-supervisor`、`sidecar-projector`、`notification-router`、`session-mutations`、`watch-streams`）写：服务/Hub 主文件仅保留薄装配与契约入口，领域逻辑落各自控制器。
  - 纯配置 / 存储 / 规则模块 → 照 `src/runtime/agent-config/backup-store.ts`、`src/runtime/agent-config/vendor-models.ts` 写：与宿主解耦、易于纯单测覆盖。
  - 新增或维护 Agent 原生配置驱动 → 照 `src/runtime/agent-config/vendor-drivers/`（如 `claude.ts`、`codex.ts`、`omp.ts`、`opencode.ts`、`readonly.ts`）写：单 Agent 或紧密家族独立成文件，`src/runtime/agent-config/drivers.ts` 仅保留薄注册表门面。
- **反例（历史大文件，禁止继续膨胀）**：
  - `src/host/connector-host.ts`（3238 行）
  - `src/storage/state-db.ts`（2684 行）

## 预置抽屉与「碰了就搬一块」

- **已落位抽屉**：
  - `src/services/agents/`：`aa.v3.Agents` 的 Schema、安装/更新、鉴权、Provider、原生配置、桌面集成与用量控制器；新增 Agent RPC 子域直接落独立控制器并在 `agents-service.ts` 挂薄装饰器。
  - `src/runtime/agents/hub/`：`MultiAgentAapHub` 的类型、进程/扫描/休眠监管、Sidecar 投影、通知路由、会话写操作幂等与流式 Watch 生成器。
  - `src/runtime/agent-config/vendor-drivers/`：全部内置 Agent 的原生配置驱动均已迁入 `vendor-drivers/<agent>.ts`，`drivers.ts` 仅作为薄注册表门面。
- **脚手架优先（W3）**：新建 MeshCall 服务或 Agent 驱动直接跑 `corepack yarn new:service <name>` / `corepack yarn new:agent <id>`（支持 `--readonly`、`--dry-run`），自动生成骨架、单测与注册指引。
- **碰了就搬一块**：任何 PR 若在 `>1500` 行的文件里新增或修改超过 50 行，顺手把这段职责迁入独立子模块（可直接用 `node scripts/extract-module.mjs --from <src> --symbols <a,b> --to <dst>` 自动搬运声明并同步 import），不在原文件继续横向堆叠。

## 关键工程约束

- **契约优先**：修改 `src/services/*` 的 RPC 方法或 Zod Schema 后，必须运行 `corepack yarn contracts:generate` 同步生成物（并同步上下游客户端），严禁手改 `generated/`。
- **跨平台与进程卫生**：
  - 派生外部 CLI / 终端进程必须使用 `inheritedEnv`（剥离 `ELECTRON_RUN_AS_NODE` 等宿主变量）。
  - Windows 上启动 `.cmd` / npm 封装 CLI 必须经 `resolveWindowsSpawnCommand` 解包，禁止直接 `execFile` 调 `.cmd`（Node 20.12+ / 24 会同步抛 `EINVAL`）。
  - 墙钟过期定时器必须复核 `Date.now()` 并在早于截止时间时重新挂载（re-arm）。
  - 凭据与配置文件统一通过原子写 + `0600` 权限落盘，绝不在日志中打印明文密钥。
- **不提交 lockfile**：禁止提交 `yarn.lock`。

## 验证命令

```bash
corepack yarn check   # 类型检查 + 全量单测 + 契约一致性校验
corepack yarn build   # 生成 dist/（desktop-v3 检查前需先执行）
```
