# Agents Anywhere — Agent 工作指南

本文件写给在本仓库中工作的编码 Agent（Codex、Claude Code 等）。面向人的说明见 [docs/README.md](docs/README.md)；本文件只保留 Agent 做出正确修改所需的内容。

## 项目是什么

Agents Anywhere 是一个跨设备的 Agent 工作台。工作设备上的 **Connector** 连接并运行 Codex、Claude Code、DSH 等 Runtime；**Server** 负责账号、会话、Timeline 和转发；**Desktop / Web / Android / iOS** 客户端通过 Server 查看会话、回复审批、管理文件与终端。当前产品版本为 2.x，API namespace 为 `/api/v2`。

## 目录地图

| 目录 | 内容 | 技术栈 |
| --- | --- | --- |
| `server/` | API、实时通道、存储；分层规则见 [Server 架构](docs/server-architecture.md) | Python 3.12、FastAPI、PostgreSQL、Redis、Alembic、uv |
| `connector/` | 工作设备侧进程，连接 Server 并驱动 Runtime | Python、uv |
| `web-next/` | Web 客户端（另有自己的 [AGENTS.md](web-next/AGENTS.md)） | Next.js、TypeScript、Yarn |
| `desktop-workbench/` | **当前**桌面客户端，内含受管理的本机 Connector | Electron、TypeScript、Yarn |
| `android/` | Android 客户端，见 `android/ARCHITECTURE.md` | Kotlin、Gradle、JDK 17 |
| `ios/` | iOS / iPadOS 客户端，见 `ios/ARCHITECTURE.md` | Swift、Xcode |
| `dsh-bridge-next/` | **当前** DSH 插件（npm 包，也随 DSH Desktop 分发） | TypeScript、Yarn |
| `connector-v3/` | **v3 重写**的 Connector：MeshCall 服务、本机配对（SAS）、`serve --rpc` 与 CLI；契约由代码生成，见 [v3 架构提案](docs/v3/next-architecture-proposal.md)；接手 v3 工作先读[接手指南](docs/v3/agent-handoff.md) | TypeScript、Yarn、Node ≥ 22.5 |
| `server-v3/` | v3 控制面服务端：账号/OIDC、设备路由发票、云盘、APNs/JPush 推送与灵动岛更新；契约在 `server-v3/generated/` | Python 3.12、FastAPI、PostgreSQL、Redis、Alembic、uv |
| `web-v3/` | v3 Web 客户端，同时是 Desktop v3 与移动端 `out-mobile` 的静态导出源 | Next.js、TypeScript、Yarn |
| `desktop-v3/` | v3 桌面客户端，托管或接入本机 `connector-v3` | Electron、TypeScript、Yarn |
| `ios-v3/` | v3 原生 iOS / iPadOS / 折叠屏客户端（Liquid Glass 壳层、`AAClientCore`、灵动岛与推送扩展）；见 [ios-v3/README.md](ios-v3/README.md) | Swift 6、SwiftUI / UIKit、Xcode |
| `android-v3/` | v3 原生 Android 手机 / 平板 / 折叠屏客户端（Jetpack Compose + Liquid Glass 壳层、`:core`、实时通知与按需后台保活）；见 [android-v3/README.md](android-v3/README.md) | Kotlin、Jetpack Compose、Gradle、JDK 17 |
| `orches-cli/` | 原生 Go 编写的 `orches` CLI（零外部依赖、默认自然语言输出、本机回环直连快路径，并随 Desktop v3 打包分发） | Go ≥ 1.24（纯标准库） |
| `vendor/aap/` | 打包好的 `@anywhere-labs/aap` 与 `aap-adapter-acp`（只含编译产物；源码在 `anywhere-labs/anywhere-agent-protocol`），来源与校验见 [vendor/aap/README.md](vendor/aap/README.md) | tarball |
| `contracts/` | 跨端契约与 fixtures，按 `<name>/<version>/` 组织 | JSON Schema / 文档 |
| `docker/` | 自托管部署与本地数据库 compose | Docker Compose |
| `docs/` | 使用、开发、API、Runtime 协议、发布说明 | — |

不在当前主线上开发的目录：

- `desktop-next/`、`dsh-bridge/`：已分别被 `desktop-workbench/`、`dsh-bridge-next/` 取代，除非任务明确要求，否则不要修改。
- `_deprecated/`、`_reference/`，以及各子项目内同名目录：历史代码或参考实现，不参与构建，不要从中导入。
- 旧 v3 实现（`_deprecated/` 下的 `connector-v3/`、`server-v3/`、`web-v3/`、`desktop-v3/`、`contracts/aa-v3/1.0/`、`docker/v3/` 与 `scripts/v3-*`）：2026-11-26 起停用，v3 按 [docs/v3/next-architecture-proposal.md](docs/v3/next-architecture-proposal.md) 干净重写。新实现已回到根目录的 `connector-v3/`、`server-v3/`、`web-v3/`、`desktop-v3/`、`ios-v3/`、`android-v3/`。要复用 `_deprecated/` 里的某个模块时，把它移回新项目并按新架构改写，不要从 `_deprecated/` 导入或在原处修改。
- `docs/` 中名字带 proposal、plan、target、gap 的文档，以及 `docs/migrations/`：描述设计或某个时间点的状态，使用前要和源码、契约核对。

## 开发与验证

完整说明见[开发指南](docs/development.md)，要点如下：

- 仓库根目录**没有**统一的构建命令，每个子项目单独安装依赖、单独检查。
- **不提交 lockfile**（`yarn.lock`、`uv.lock`、`package-lock.json` 等已被 `.gitignore` 忽略），不要把它们加回来。
- 只运行和修改有关的 headless 检查：
  - Server：`cd server && uv run ruff check . --exclude .venv && uv run pytest -q`（需要 `AGENT_SERVER_TEST_DB_URL`；`tests/test_connector_pipeline.py` 会导入 Connector 包，先执行一次 `uv pip install --python .venv/bin/python ../connector`）
  - Connector：`cd connector && uv run ruff check connector tests && uv run pytest -q`
  - Web：`cd web-next && yarn test && yarn typecheck && yarn protocol:check`
  - Desktop：`cd desktop-workbench && yarn test:main && yarn renderer:typecheck`
  - Connector v3：`cd connector-v3 && corepack yarn check`（类型检查、测试，并核对生成的契约；`yarn contracts:generate` 重新生成）
  - Server v3：`cd server-v3 && uv run ruff check aa_control tests && uv run pytest -q`（需要 `AA_CONTROL_TEST_DB_URL` 与 `AA_CONTROL_TEST_REDIS_URL`）
  - Web v3：`cd web-v3 && corepack yarn test && corepack yarn typecheck && corepack yarn contracts:check`（`yarn contracts:sync` 从 Connector 的契约同步客户端；打包移动端嵌入包用 `AA_MOBILE_EMBED=1 corepack yarn mobile:build`）
  - Desktop v3：`cd desktop-v3 && corepack yarn check`（测试会启动真实的 Connector，先在 `connector-v3` 里 `yarn install && yarn build`）
  - iOS v3：`./ios-v3/scripts/preflight-release.sh` 或 `cd ios-v3/Packages/AAClientCore && swift test`（首次运行先执行 `./ios-v3/scripts/bootstrap.sh --clone`；本地签名 Team ID 写在被 `.gitignore` 忽略的 `ios-v3/Config/LocalSigning.xcconfig`，勿提交进 `project.pbxproj`）
  - Android v3：`./android-v3/scripts/preflight-release.sh` 或 `cd android-v3 && ./gradlew :core:test :app:assembleDebug`（同步移动端嵌入包用 `./android-v3/scripts/sync-web-embed.sh --build`，同步 Kotlin 契约用 `./android-v3/scripts/sync-contracts.sh`；`local.properties`、`keystore.properties`、`*.jks`/`*.keystore` 与 `web-embed/` 均被忽略，勿提交）
  - Orches CLI：`cd orches-cli && go vet ./... && go test -race ./... && CGO_ENABLED=0 go build ./cmd/orches`（同步 Skill 文档用 `cd connector-v3 && node scripts/sync-orches-skill.mjs generate`）
  - DSH 插件：`cd dsh-bridge-next && corepack yarn check`（集成测试会在进程内拉起 Connector 探针和 Server，同样需要 `AGENT_SERVER_TEST_DB_URL`）
- 本地联调用 `./local-up.sh`（Server + Web，可加 `--with-connector`）或 `./desktop-local-up.sh`。**不要**使用 `--reset-data`，除非用户明确要求，因为它会删除本地数据库。
- Server 测试需要 PostgreSQL：通过 `AGENT_SERVER_TEST_DB_URL` 指向一个名字含 `test` 的一次性数据库（本地用 `docker/docker-compose.local.yml` 的 postgres，建库和环境变量见[开发指南](docs/development.md)）；测试会清空该库的所有表，绝不能指向开发库或生产库，也不要把生产 URL 带进测试进程。
- Headless 检查通过，不等于真实安装、OAuth 回调或远程 Runtime 会话已经验证。汇报时要说明哪些验证没有做。
- v3 的 CI 包含独立任务：`connector-v3/` 或 `vendor/aap/` 的改动会触发 Connector/Web/Desktop v3（修改 `connector-v3/generated/` 或 `server-v3/generated/` 也会触发 `ios-v3` 契约与 `AAClientCore` 校验）；同步上游 AAP 统一运行 `scripts/sync-vendor-aap.sh <anywhere-agent-protocol 检出路径>`（自动构建、打包 5 个 tarball、更新 `vendor/aap/README.md` SHA-256、执行 `scripts/verify-vendor-aap.sh` 并重装依赖）；升级 v3 版本统一运行 `node scripts/bump-v3-version.mjs <version>`（并用 `--check` 校验全端一致）。生成的契约和客户端（`connector-v3/generated/`、`server-v3/generated/`、`web-v3/lib/generated/`、`ios-v3/Packages/AAClientCore/Sources/AAClientCore/Generated/`、`android-v3/core/src/main/kotlin/dev/agentsanywhere/v3/core/generated/`）以及 `contracts/aa-v3/` 中的共享 SSOT 契约（`collaborator-acl.json`、`device-palette.json`、`sas-vectors.json`、`session-merge-vectors.json`）一起提交，改了服务签名或共享规则就要同步更新并跑全端测试。
- `web-v3` 移动端 WebView 隔离红线：只针对移动端嵌入页的样式或降级补丁必须严格限定在 `app/globals.css` 的 `html[data-mobile-embed="true"]` 作用域或 `components/mobile-embed/*` 内，**禁止**写进通用基础原语（`web-v3/components/ui/*`）以免误伤桌面端与 Web 端体验（由 `web-v3/tests/design-discipline.test.ts` 强制守护）。
- CI（`.github/workflows/ci.yml`）按改动路径运行 Connector、Server、Web、Desktop 的 headless 检查和 DSH 插件检查：`connector/` 的改动会连带触发 Server 与插件，`server/` 的改动会连带触发插件，`contracts/aa-v3/*` 仅触发全量 v3 检查（不触发历史 v2 检查），其余 `contracts/`、主 CI 与未知工作流触发全部；`setup-yarn` 仅触发 Web、Desktop 和插件，独立工作流按各自范围验证。ACP/Pi 验证脚本仅触发对应验证，Connector 通用代码仍触发三平台 ACP。CI 不跑 ruff（仓库里还有历史 lint 问题），也不覆盖 Android / iOS，这些要靠本地检查。

## 跨端修改的规则

- **契约优先**：修改 API 字段、实时事件或 Runtime 协议时，先更新 `contracts/` 或 `docs/api/`，再同步修改 Server、Connector 和所有受影响的客户端。Web / Desktop 的 `protocol:check` 用来发现契约偏差。
- **能力驱动**：各 Runtime 支持的功能不同，客户端应当根据有效能力（见 [capabilities](docs/api/capabilities.md)）显示或隐藏功能，不要按 provider 名称写死判断。
- **Server 分层**：`core` 不能导入外层；`services` 不能导入 FastAPI、API 模块或具体的 `Store`。这些规则由 `server/tests/test_architecture_boundaries.py` 强制检查。
- **数据库**：schema 变化需要新增 Alembic 迁移 `server/migrations/versions/v2_N.py`，编号接着现有最大值递增，不要修改已发布的迁移。并行 PR 撞号时，后合入的 PR 改号，步骤见[开发指南](docs/development.md#并行-pr-的数据库迁移)。
- 多端功能（例如排队消息、计划审阅）通常要同时修改 Web、Desktop、Android、iOS。如果只修改了其中一部分，要在 PR 中写明哪些端还没有跟进。

### v3 向后兼容与演进红线（强约束）

v3 已进入多端生产运行期（Desktop / Web / Connector / Server / iOS / Android 可能长期处于不同次版本混跑状态），所有改动必须保证「稍旧版本不会因升级而崩溃或失灵」：

- **响应与事件只增不改，新增字段一律可选**：向任何 HTTP JSON 响应、SSE/Watch 事件或 MeshCall RPC 返回体新增字段时，Zod/Pydantic 契约必须标记 `.optional()` 或提供安全默认值；强类型客户端（Swift `Codable`、Kotlin `kotlinx.serialization`，且保持 `ignoreUnknownKeys = true`）必须按可选解码并在缺失时自然降级，绝不把新字段设为必填导致连接旧端时报 `keyNotFound`。
- **请求体向前容错与旧端降级**：控制面与设备端 RPC/HTTP 入参模型避免对新版本扩展字段硬性拒绝（或新版客户端发送扩展字段遇到旧端 `INVALID_ARGUMENT` 时自动剥离新字段重试一次）；新版客户端调用旧端尚不存在的新 RPC 方法时，必须捕获 `UNIMPLEMENTED` / `method_not_found` 并优雅隐藏或降级功能，不得阻断页面。
- **严禁破坏性字段变更**：禁止直接删除、重命名、更改已有协议字段类型/枚举语义，或把既有可选入参收紧为必填。
- **数据库迁移严格 Expand-First（先扩后缩）**：`server-v3/migrations/versions/v3_N.py` 仅允许新增表或可空 / 带默认值的列，保证滚动发布与旧实例平滑过渡。
- **更新链路与本地状态前向兼容**：保持 `beta*.yml` / `latest*.yml` / Atom Feed 及本地配置文件、SQLite/IndexedDB 缓存前向兼容，确保旧版客户端随时可平滑检出并升级到新版。
- **兼容回归单测**：每次向跨端协议新增可选字段时，补充一条「旧版缺失该字段的 payload 仍能正常解码/工作」的单测。

## 版本号

遵循[版本号规则](docs/versioning.md)：`2.0.x` 是各端独立的小版本更新，`2.x.0` 是接口更新，`x.0.0` 是架构变更。只有 PATCH 允许各端不同；修改跨端接口时不能只升 PATCH，并且升 MINOR 或 MAJOR 时要更新**所有端**的版本号（文件位置见该文档）。

## 更新日志

根目录的 [CHANGELOG.md](CHANGELOG.md) 写给用户和部署者，记录每个版本里他们能感知到的变化。`docs/releases/<版本>.md` 是发布说明，记录接口变化、各端最低配套版本、数据库迁移、已知限制和安装包记录。两份文档分工不同：一个改动可以同时出现在两边，但写法不同，不要互相照抄。

**什么时候更新**

- 改动本身的 PR 里就更新 CHANGELOG.md，不要留到发版时再补。只有用户感知不到的改动可以不写：测试、CI、重构、版本号、只面向开发者的文档，以及被同一版本后续提交撤销的方案。
- 同一个未发布版本里，后面的 PR 修正、扩展或推翻了已有条目时，直接改那一条并补上新的 PR 号，让它描述最终行为，不要另起一条「修复上一条」。被撤销的方案要从 CHANGELOG 里删掉。
- PR 合并前，如果 main 上又合入了别的条目，按 main 的版本解决冲突，保留双方的条目。
- 发版时，把「未发布」标题改成 `## x.y.z（YYYY-MM-DD）`，用 `git log v<上一版本>..main --no-merges` 核对有没有漏掉的用户可见改动，再在最上面新建下一个版本的「未发布」节。

**写在哪里**

- 写进最上面的「未发布」版本节，放到对应分类下：升级须知、会话创建与消息交付、Codex 与 Claude、DSH 同步、Desktop、本机连接、所有权与日志、Web 与 Desktop 界面、Android、iOS、文档。现有分类都不合适时再新增；不要新建只有一条的分类。
- 需要用户或部署者动手的变化写进「升级须知」，并在发布说明里写清楚细节。例如：必须一起升级的端、数据库迁移、删除的接口或配置、提高的最低版本。
- 一个 PR 涉及多个分类时，每个分类各写一句与该分类有关的内容；只影响某一端的改动放进那一端的分类。

**怎么写**

- 每项一句话，用中文写用户看到的结果或修好的现象，不写实现方式。修 bug 写「修复……」或「……不再……」，新功能写用户现在能做什么。
- 主语是功能或用户。不出现函数名、文件路径、内部类型或协议字段；用户能直接用到的命令、设置项、界面文字和环境变量可以写，用反引号括起来，界面文字用「」。
- 同一功能的多个 PR 合成一条。要点实在多时用子列表，PR 链接单独放在子列表后面一行。
- 每项末尾用全角括号附 PR 链接，例如 `（[#452](https://github.com/anywhere-labs/Agents-Anywhere/pull/452)）`，多个 PR 用「、」分隔；没有 PR 的直接提交，用 8 位提交哈希链接代替。
- 示例：
  - 好：「依赖下载失败时，可以在启动弹窗里切换 PyPI 镜像或清空缓存重试。」
  - 不好：「`acquireOwnership` 失败时附加 `OwnershipRecovery`，renderer 渲染 MirrorChoices。」（写的是实现）
  - 不好：「优化 Desktop 启动。」（看不出变化了什么）

## 提交与 PR

- 从最新的 `main` 创建分支，分支名为 `<type>/<domain>/<topic>`：type 与提交信息的类型一致（`feat`、`fix`、`docs`、`chore`、`refactor` 等）；domain 用缩写：`fe`（Web）、`be`（Server）、`con`（Connector）、`dsk`（Desktop）、`apk`（Android）、`ios`、`dsh`、`docs`，同时涉及多个 domain 时用 `+` 连接。例如 `feat/con/codex-ipc-takeover`、`fix/ios/testflight-entry`、`feat/con+be/runtime-phase`。
- 提交信息使用 Conventional Commits，并带上作用域，例如 `fix(dsh): ...`、`feat(android): ...`、`docs(ios): ...`。正文可以用中文或英文。
- 用户能感知到的改动，要在同一个 PR 里更新 [CHANGELOG.md](CHANGELOG.md)，规则见上一节。
- 一个 PR 只做一件事。不要顺手提交与任务无关的本地改动、部署检查点或调试产物（`.local-dev/`、截图、日志）。
- 不要提交凭据、签名证书、`.env` 文件或生产地址中的密钥。签名、公证和发布流程见各子项目的 README。

## 文档

- 面向用户的文档以中文为主；README 有中英两个版本（`README.md` / `README.en.md` / `README.zh-CN.md`），修改其中一个时要同步其他版本。
- 功能或接口变化后，更新对应的 README、`docs/` 页面、发布说明或 CHANGELOG.md，不要让文档描述已经不存在的行为。

<!-- meshcall:begin -->
## MeshCall

This project uses MeshCall (typed RPC through a Router). Read
`.agents/skills/meshcall/SKILL.md` before touching services or clients.
Explore a running mesh with `meshcall router inspect`, call with
`meshcall call svc.method '{json}'`, and set `MESHCALL_STRICT=1` while
editing a service so contract warnings fail with a hint.
<!-- meshcall:end -->
