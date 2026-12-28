<!-- aa:block id="dev.toolchain" -->
# Agents Anywhere v3 开发与工程踩坑指南

> [English Version](../en/development.md) · 适用版本：v3 主线（`3.0.0-beta.9`）

### 环境要求与基本红线

- **工具链**：Node.js **≥ 22.5**（CI 固定 `22.23.2`，Corepack + Yarn 4）、Python **3.12+**（`uv`）、Go **≥ 1.24**、Docker Compose、Xcode **26+**（iOS）、JDK **17** + Android SDK `platforms;android-37.0` / `build-tools;36.0.0`（Android）。
- **无根目录统一构建命令**：各子项目独立安装依赖与检查。
- **严禁提交任何 lockfile**：`yarn.lock`、`uv.lock`、`package-lock.json` 均被 `.gitignore` 忽略。
- 日常开发和验证在 [Alpha](../../alpha/AGENTS.md) 完成。下文的正式版目录与命令供 Stable 维护参考。开发时进入同通道模块，按该端指南执行。
- 每个独立目标从最新 `main` 建一个短期分支，命名为 `<type>/<domain>/<topic>`。模块用 `fe` / `be` / `conn` / `dsk` / `apk` / `ios` / `cli` / `docs` / `all`，多端用 `+` 连接。Windows 保留名 `con` 不能作目录，Connector 分支用 `conn`。
- 同一目标的实现、测试、文档和评审修改用同一个 PR。提交遵循 Conventional Commits，用户可见改动同 PR 更新 [CHANGELOG.md](../../CHANGELOG.md)。仅在并行工作时使用独立工作树。合并后确认最新提交已合入且没有本地改动，再清理自己的临时工作树和分支。

### 本地基础设施（PostgreSQL 17 + Redis 8）

```bash
docker compose -f docker/docker-compose.local.yml up -d postgres redis

# 一次性创建 server-v3 专用测试库（pytest 会清空该库所有表，绝不可指向开发库或生产库！）
docker compose -f docker/docker-compose.local.yml exec postgres \
  psql -U agents_anywhere -c 'CREATE DATABASE agents_anywhere_v3_test'
```

> 注意：本地开发容器 [`docker/docker-compose.local.yml`](../../docker/docker-compose.local.yml) 的 PG 用户/端口是 `agents_anywhere` / `55432`；自托管生产模板 [`docker/v3/compose.yml`](../../docker/v3/compose.yml) 的 PG 用户/库名是 `aa` / `aa`，切勿混用。
<!-- /aa:block -->

<!-- aa:block id="dev.checks-matrix" -->
## 各子项目构建、本地运行与 Headless 检查

按改动范围只跑受影响的检查；修改文档时额外执行 `node scripts/docs-blocks.mjs check`。

| 子项目 | 安装 & 核心 Headless 检查 | 本地运行 / 打包 |
| --- | --- | --- |
| **`connector-v3/`** | `corepack yarn install && corepack yarn check`（`MESHCALL_STRICT=1` + 测试 + 契约校验） | `corepack yarn build`（`desktop-v3` 测试前必跑） |
| **`server-v3/`** | `uv sync --group dev && uv run ruff check aa_control migrations scripts tests && MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check && AA_CONTROL_TEST_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere_v3_test AA_CONTROL_TEST_REDIS_URL=redis://127.0.0.1:56379/15 MESHCALL_STRICT=1 uv run pytest -q` | `AA_CONTROL_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere uv run alembic upgrade head && uv run uvicorn aa_control.main:app --host 127.0.0.1 --port 8787 --reload` |
| **`web-v3/`** | `corepack yarn test && corepack yarn typecheck && corepack yarn contracts:check && corepack yarn changelog:check` | `AA_CONTROL_SERVER_URL=http://127.0.0.1:8787 corepack yarn dev`（`:3001`）<br>Desktop 导出：`AA_DESKTOP_EXPORT=1 corepack yarn build`<br>Mobile 嵌入包：`AA_MOBILE_EMBED=1 corepack yarn mobile:build` |
| **`desktop-v3/`** | `corepack yarn check`（需先构建 `connector-v3`） | `corepack yarn dev` · `dist:mac` / `dist:win` / `dist:linux` |
| **`orches-cli/`** | `go vet ./... && go test -race ./...` | `CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ./bin/orches ./cmd/orches` |
| **`ios-v3/`** | 首次 `./ios-v3/scripts/bootstrap.sh --clone`；核心测试 `cd ios-v3/Packages/AAClientCore && swift test` | `./ios-v3/scripts/preflight-release.sh`（本地签名写 `ios-v3/Config/LocalSigning.xcconfig`，勿入库） |
| **`android-v3/`** | `cd android-v3 && ./gradlew :core:test :app:testDebugUnitTest :app:assembleDebug` | `./android-v3/scripts/sync-web-embed.sh --build && ./android-v3/scripts/preflight-release.sh` |
| **文档与块校对** | `node scripts/docs-blocks.mjs check` | `node scripts/docs-blocks.mjs review --stale` · `lock` |
<!-- /aa:block -->

<!-- aa:block id="dev.source-map" -->
## 全仓库关键源码地图（定位入口）

| 子项目 | 关键路径与职责 |
| --- | --- |
| **`connector-v3/src/`** | `host/connector-host.ts`（总装配）、`host/local-router-host.ts`（`LocalMesh`）、`host/cloud-client.ts`（控制面 HTTP/Device Flow）、`services/*.ts`（Zod RPC 契约）、`runtime/agents/multi-agent-aap-hub.ts`（19 Agent 中枢）、`runtime/agent-config/`（13 Agent 原生模型网关）、`runtime/lan/`（`LanMesh` 单端口与 1-hop 中转）、`runtime/mcp/`（本机 MCP）、`security/{device-gate,sas-pairing}.ts`、`storage/`（`state.db` / `cache.db`） |
| **`server-v3/aa_control/`** | 严格分层（`tests/test_architecture.py` 强检：`api/` & `rpc/` → `services/` → `core/` & `infra/`）：`api/`（95 路径）、`rpc/`（`aa.v3.Control` 18 方法）、`services/`（鉴权/隧道/ACL/云盘/Orches/预览/推送）、`core/config.py`（181 配置项）、`infra/`（PG/Redis/S3/APNs/JPush/MeshCall） |
| **`web-v3/`** | `lib/mesh/{control-client,device-tunnel,pairing,session-merge}.ts`、`lib/aap/timeline-adapter.ts`、`lib/state/workbench-context.tsx`、`lib/platform/desktop.ts`、`app/embed/` + `lib/mobile-embed/`（`aa.native/3`）、`lib/help/`（19 篇帮助中心 + `apple-ux-writing` 单测）、`lib/locales/`（双语 UI 词典） |
| **`desktop-v3/src/`** | `main/connector-supervisor.ts`（托管/附着/冲突）、`main/app-protocol.ts`（`app://aa/` 静态协议 + 控制面反代）、`main/secure-store.ts`（OS Keychain）、`main/deep-link.ts`、`main/machine-state.ts`（`desktop-v3.json`）、`preload/preload.cts` |
| **`ios-v3/`** | `Packages/AAClientCore/Sources/AAClientCore/{Generated,Security,Auth,AAP,Mesh,Push,Bridge}/` + `AgentsAnywhere/{Shell,Conversation,Terminal,Views,Web}/` |
| **`android-v3/`** | `core/src/main/kotlin/.../{generated,*}`（纯 JVM 核心库）+ `app/`（Jetpack Compose + Kyant Backdrop Liquid Glass 原生壳） |
| **`orches-cli/`** | `cmd/orches/main.go`、`internal/cli/{app,commands_sessions,commands_io,resolver}.go`、`internal/config/`、`internal/mcp/`、`internal/format/`、`internal/skill/` |
<!-- /aa:block -->

<!-- aa:block id="dev.sync-chains" -->
## 跨端同步工具链（契约 / AAP / Skill / 版本 / 更新日志）

1. **修改 MeshCall 服务签名或 Schema**：
   ```bash
   (cd connector-v3 && corepack yarn contracts:generate)          # 若改 connector-v3
   (cd server-v3 && MESHCALL_STRICT=1 uv run python scripts/export_contracts.py)  # 若改 server-v3
   (cd web-v3 && corepack yarn contracts:sync)
   (cd desktop-v3 && corepack yarn contracts:generate)
   ./ios-v3/scripts/sync-contracts.sh
   ./android-v3/scripts/sync-contracts.sh
   ```
2. **同步与构建上游 AAP Submodule（`vendor/aap` / `alpha/vendor/aap`）**：
   ```bash
   git submodule update --init --recursive
   node scripts/build-aap.mjs all
   ```
3. **修改 `orches-cli` 或 Agent Skill（`skills/agents-anywhere/`）**：
   ```bash
   (cd connector-v3 && node scripts/sync-orches-skill.mjs generate)
   ```
4. **修改应用内更新日志（`changelog/`）**：
   ```bash
   (cd web-v3 && corepack yarn changelog:generate && corepack yarn changelog:check)
   ```
5. **统一升级全部 v3 版本号（10 处版本声明 + Android `versionCode` + iOS Build）**：
   ```bash
   node scripts/bump-v3-version.mjs 3.0.0-beta.10
   node scripts/bump-v3-version.mjs --check
   ```
<!-- /aa:block -->

<!-- aa:block id="dev.migration-conflicts" -->
## 并行 PR 的数据库迁移冲突处理（`server-v3`）

当两个并行 PR 同时占用同一个 `server-v3/migrations/versions/v3_N.py` 编号时，先合入 `main` 的保留编号，后合入的按以下步骤改号：

1. 合并最新 `main`，保留 `main` 的 `v3_N.py`，严禁混并两份迁移。
2. 将自己的迁移重命名为 `v3_(N+1).py`，同步更新文件内 `revision`、`down_revision` 与模块注释。
3. 在一次性本地测试库执行 `uv run alembic upgrade head` 与 `uv run pytest -q`，验证升级链路无断裂。
4. 同步更新 `CHANGELOG.md`「升级须知」与 [`protocols-and-contracts.md`](protocols-and-contracts.md) 中的迁移表。
<!-- /aa:block -->

<!-- aa:block id="dev.gotchas" -->
## 已知工程陷阱与踩坑清单（Hard-Won Gotchas）

以下问题曾多次在真实环境或 CI 引发隐蔽故障，动手前务必核对：

1. **本地联调务必隔离数据目录**：Desktop 与 `anywhere-cli` 默认共用 `~/.agents-anywhere/connector-v3`（含用户真实登录态、配对白名单与模型网关原始备份）。实验或自动化测试时必须传 `--data-dir <临时目录>` / `AA_CONNECTOR_DATA_DIR`（Desktop 传 `--user-data-dir`）。
2. **Node 22（CI）vs Node 24（本地）`unref()` 定时器差异**：CI 运行 `Node 22.23.2`，若测试中仅靠未清理的 `unref()` 定时器或挂起句柄，Node 22 与 24 的退出/报错语义不同；关键测试务必在 Node 22 下复验。
3. **单调时钟 vs 墙钟（Timer Re-Arm）**：`setTimeout` 使用单调时钟，而业务过期时间（`Date.now()`）使用墙钟。休眠唤醒或时钟微调后回调可能早于截止时间触发，必须在回调内复核 `Date.now() < deadline` 并按剩余毫秒重新挂载。
4. **Electron 子进程必须剥离 `ELECTRON_RUN_AS_NODE`**：宿主拉起外部 CLI / Agent / 终端时必须删除 `ELECTRON_RUN_AS_NODE`，否则子进程会以 Node 模式错乱启动 Electron 二进制（见 `desktop-v3/scripts/bundle-connector.mjs`）。
5. **Next.js Desktop 静态导出动态路由约束**：`AA_DESKTOP_EXPORT=1` 会将动态路由预渲染为占位符 `_`；新增动态路由必须提供 `generateStaticParams() { return exportPlaceholderParams(...) }` + `PathKeyed`，页面读取参数必须用 `useRouteParams` 而非 `useParams`，且严禁引入 Server Actions / Route Handlers / `cookies()`。
6. **移动端 WebView CSS 隔离红线**：任何针对移动端嵌入页的样式补丁只能写在 `web-v3/app/globals.css` 的 `html[data-mobile-embed="true"]` 作用域或 `components/mobile-embed/*`，禁止污染通用 `components/ui/*`（`tests/design-discipline.test.ts` 强制拦截）。
7. **Server v3 `WorkerLoop` 跨循环桥接**：`server-v3` 的 MeshCall 服务端回调跑在独立工作循环中，访问主 FastAPI 异步数据库/Redis 资源必须走统一的 `_on_app_loop` 桥接，切勿跨事件循环复用 `AsyncSession`。
8. **CI 路径过滤说明**：[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 按变更路径精准触发 `connector-v3`、`server-v3`、`web-v3`、`desktop-v3`、`orches-cli`、`ios-v3` 与 `docs` 检查；改动 `contracts/aa-v3/` 会触发全量检查。Android 完整构建与 iOS 真机 Archive 在本地 `preflight-release.sh` 与 `release-v3.yml` 中验证。
<!-- /aa:block -->
