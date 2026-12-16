# Agents Anywhere v3 Connector (`connector-v3`) — Agent Guidelines

`connector-v3/` 是工作设备侧主机与统一命令行工具 `anywhere-cli`（TypeScript、Node ≥ 22.5、Yarn），承载 MeshCall 服务、LAN 直连与 8 位 SAS 配对、19 款内置 Agent 适配（原生 AAP + ACP）以及自研原生模型网关配置引擎。

## 好例子与反例（先看邻居再动手）

新增功能或扩展模块时，**按好例子照猫画虎，禁止继续往反例大文件里堆代码**：

- **好例子（照着写）**：
  - 新建 MeshCall 服务 → 照 `src/services/previews-service.ts`（359 行）或 `src/services/logs-service.ts`（167 行）写：单一领域边界、清晰 Zod 契约、依赖通过构造函数显式注入。
  - 纯配置 / 存储 / 规则模块 → 照 `src/runtime/agent-config/backup-store.ts`、`src/runtime/agent-config/vendor-models.ts` 写：与宿主解耦、易于纯单测覆盖。
  - 新增或维护 Agent 原生配置驱动 → 照 `src/runtime/agent-config/vendor-drivers/`（如 `claude.ts`、`codex.ts`、`omp.ts`、`opencode.ts`、`readonly.ts`）写：单 Agent 或紧密家族独立成文件，`src/runtime/agent-config/drivers.ts` 仅保留薄注册表门面。
- **反例（历史大文件，禁止继续膨胀）**：
  - `src/services/agents-service.ts`（3064 行）
  - `src/runtime/agents/multi-agent-aap-hub.ts`（3180 行）
  - `src/host/connector-host.ts`（3208 行）

## 预置抽屉与「碰了就搬一块」

- **已落位抽屉**：`src/runtime/agent-config/vendor-drivers/`
  - 全部内置 Agent 的原生配置驱动均已迁入 `src/runtime/agent-config/vendor-drivers/<agent>.ts`，`drivers.ts` 仅作为薄注册表门面。新增或修改单个 Agent 配置驱动时，直接在该目录下新增或编辑对应文件并在 `vendor-drivers/index.ts` 与 `drivers.ts` 注册。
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
