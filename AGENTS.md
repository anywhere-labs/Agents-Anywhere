# Agents Anywhere — Agent 工作指南

## 先看自己负责什么

按用户的指派和已有分工接手。没指定角色时，看这次任务要你做什么。同一个 Agent 在不同会话里可以承担不同角色。

- **架构与监督**（如「aa 架构/监督」）负责判断方向和把关。亲自核对事实，用大白话说清影响、判断和建议，分清哪些有证据、哪些还在猜。有不同意见就直说。代码交给实现者，讲清怎样算做好，交稿后自己先验一遍，有需要再请人交叉评审。
- **开发实现**（如「aa 全站」）负责把问题解决到位。修 Bug 尽量先复现，改完回到原来的场景验证。交稿时说清实际效果，没验证过的地方也说明白。
- **交叉评审**（如「aa 交叉评审」）负责独立找问题。从原始需求和真实使用场景出发，别只看别人点名的地方。指出什么情况下会出错、影响谁、哪些问题必须在合入前解决。默认只评审，不代改。

决定做什么时，先让用户知道你的打算和理由。方向已定就主动做完，不用逐步请示或套固定的汇报格式。用户说「先看看」「先出图」时，先给判断或预览，别直接改实现。

面向人的说明见 [docs/README.md](docs/README.md)。

## 项目是什么

Agents Anywhere 是一个跨设备的开源 Agent 工作台（当前主线为 **v3**）。工作设备上的 **Connector v3**（`anywhere-cli` / Desktop 内嵌主机）连接并驱动 19 款内置编码 Agent（含原生 AAP 与 ACP v1/v2）及自定义 Agent；**Server v3** 负责账号/OIDC、设备路由发票、云盘、分享、端口预览与移动端推送/灵动岛；**Desktop / Web / iOS / Android** 客户端支持云端访问（标准保护或端到端加密）以及同一 Wi-Fi / Tailscale 下的 **本地直连（LAN Mode + 严格单跳中转）**。

## 默认工作区规则：Alpha-First 开发工作流（强制）

- **日常一切开发操作一律基于 `alpha/` 进行**：除用户明确要求对 Stable 线上热修，或改动仅存在于根目录的共享脚本、仓库级文档与发版元数据外，所有新功能开发、Bug 修复、架构重构、契约调整、测试与本地验证都**必须直接在 `alpha/` 对应子目录内完成**（`alpha/connector-alpha/`、`alpha/server-alpha/`、`alpha/web-alpha/`、`alpha/desktop-alpha/`、`alpha/ios-alpha/`、`alpha/android-alpha/`、`alpha/orches-cli-alpha/`、`alpha/codex-bridge-alpha/`、`alpha/contracts/`），禁止绕过 `alpha/` 直接编辑根目录 Stable 代码。
- **仅在发布或合并回 Stable 之前才同步到 `alpha/` 外**：改动先在 `alpha/` 中开发、提交并跑通 `.github/workflows/alpha-ci.yml`；只有在准备发版或用户明确指示合并回 Stable 时，才使用 `node scripts/alpha-sync.mjs promote` 三方同步到根目录 Stable，并执行 `node scripts/alpha-sync.mjs check` 守卫通道身份零泄漏（禁止手动跨目录复制文件）。
- 完整 Alpha 通道隔离规格、身份文件清单与本地并存命令见 [alpha/AGENTS.md](alpha/AGENTS.md)。

## 目录地图

| 目录 | 内容 | 技术栈 |
| --- | --- | --- |
| `connector-v3/` | 工作设备侧主机与 `anywhere-cli`（另有自己的 [connector-v3/AGENTS.md](connector-v3/AGENTS.md)）：三层 MeshCall 服务（Local / Remote / LAN）、本地直连、8 位安全码配对（SAS）、原生直连模型网关、`serve --rpc` 与 CLI；契约由代码生成，见 [v3 全栈架构参考](docs/zh-CN/architecture.md)（[English](docs/en/architecture.md)） | TypeScript、Yarn、Node ≥ 22.5 |
| `server-v3/` | 控制面服务端（另有自己的 [server-v3/AGENTS.md](server-v3/AGENTS.md)）：账号/OIDC、设备路由发票、云盘与短链、分享、APNs/JPush 推送与灵动岛更新；契约在 `server-v3/generated/` | Python 3.12、FastAPI、PostgreSQL、Redis、Alembic、uv |
| `web-v3/` | Web 客户端（另有自己的 [web-v3/AGENTS.md](web-v3/AGENTS.md)），同时是 Desktop v3 与移动端 `out-mobile` 的静态导出源 | Next.js 16、React 19、TypeScript、Yarn |
| `desktop-v3/` | 桌面客户端（Electron，另有自己的 [desktop-v3/AGENTS.md](desktop-v3/AGENTS.md)），托管或附着本机 `connector-v3` | Electron、TypeScript、Yarn |
| `ios-v3/` | 原生 iOS / iPadOS / iPhone Duo 折叠屏客户端（Liquid Glass 壳层、`AAClientCore`、灵动岛与推送扩展，另有自己的 [ios-v3/AGENTS.md](ios-v3/AGENTS.md)）；见 [ios-v3/README.md](ios-v3/README.md) | Swift 6、SwiftUI / UIKit、Xcode 26+ |
| `android-v3/` | 原生 Android 手机 / 平板 / 折叠屏客户端（Jetpack Compose + Liquid Glass 壳层、`:core`、实时通知与按需后台保活，另有自己的 [android-v3/AGENTS.md](android-v3/AGENTS.md)）；见 [android-v3/README.md](android-v3/README.md) | Kotlin、Jetpack Compose、Gradle、JDK 17 |
| `harmony-v3/` | 原生纯血鸿蒙（HarmonyOS 7 / API 26）客户端（`@aa/core` HAR + `entry` HAP + `uikit/` + `ArkWeb`，以 `ios-v3` / `android-v3` 为对齐基准，目前尚未纳入 `alpha/` 沙箱或 GitHub Actions CI）；见 [harmony-v3/README.md](harmony-v3/README.md) | ArkTS、ArkUI、ArkWeb、DevEco Studio（API 26） |
| `orches-cli/` | 原生 Go 编写的 `orches` CLI（零外部依赖、短句柄与隐式上次会话、幂等发送、本机回环直连快路径，并随 Desktop v3 打包分发） | Go ≥ 1.24（纯标准库） |
| `alpha/` | 全栈独立 Alpha 实验沙箱（含 `connector-alpha`、`server-alpha`、`web-alpha`、`desktop-alpha`、`ios-alpha`、`android-alpha`、`codex-bridge-alpha`、`contracts`、独立 `vendor/aap` Submodule 与 `docker/`，面向 `alpha.agents-anywhere.com`，与 Stable 100% 并存隔离；详见 [alpha/AGENTS.md](alpha/AGENTS.md)） | 与对应 Stable 模块一致 |
| `vendor/aap/` | Stable 通道的 [`anywhere-labs/anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol) Git Submodule（提供 `@anywhere-labs/aap` 与 5 个官方适配器源码；Alpha 通道独立挂载于 `alpha/vendor/aap/`） | Git Submodule |
| `contracts/aa-v3/` | 跨端共享 SSOT 契约与确定性测试向量（SAS、会话合并、协作者 ACL、16 色板、`@` 引用胶囊、LAN 隧道证明） | JSON / 文档 |
| `docker/` | v3 自托管 Compose（`docker/v3/`）与本地开发测试 Postgres/Redis（`docker/docker-compose.local.yml`） | Docker Compose |
| `changelog/` | 应用内「关于 › 更新日志」的双语版本数据源（由 `web-v3` 编译为 `lib/generated/changelog.ts`） | JSON / Markdown |
| `skills/` | 官方 Agent Skill（`skills/agents-anywhere/`），供 `orches` 与外部 Agent 安装使用 | Markdown |
| `docs/` | v3 使用、开发、升级、部署、发布说明与 README 展示图离线渲染脚本 | Markdown / TS |

> **独立仓库组件**：DeepSeek Harness 桥接插件（`@agents-anywhere/dsh-agent-bridge`）已在独立仓库 [`anywhere-labs/dsh-agent-bridge`](https://github.com/anywhere-labs/dsh-agent-bridge) 维护，不再在本仓库内开发。

不在当前主线上开发的目录：

- 历史 v2.x 与早期原型代码（原根目录 `_deprecated/`，含 v2 源码、脚本、契约、文档及旧版 `dsh-bridge*`）已归档至 Git 标签 `archive/deprecated-final`，不参与构建或 CI。
- `_reference/` 以及 `docs/_deprecated/`：历史参考与已被现行实现取代的早期设计提案，不参与构建。
- `docs/` 中名字带 `proposal`、`plan`、`target`、`gap` 的文档：描述特定阶段的设计或状态，动手前要与当前源码和契约核对。

## 开发与验证

完整说明见[开发指南](docs/development.md)，要点如下：

- 仓库根目录**没有**统一的构建命令，每个子项目单独安装依赖、单独检查。
- **不提交 lockfile**（`yarn.lock`、`uv.lock`、`package-lock.json` 等已被 `.gitignore` 忽略），不要把它们加回来。
- 只运行和修改有关的 headless 检查：
  - Connector v3：`cd connector-v3 && corepack yarn check`（类型检查、测试，并核对生成的契约；`corepack yarn contracts:generate` 重新生成；构建用 `corepack yarn build`）
  - Server v3：`cd server-v3 && uv run ruff check aa_control migrations scripts tests && MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check && MESHCALL_STRICT=1 uv run pytest -q`（需要 `AA_CONTROL_TEST_DB_URL` 与 `AA_CONTROL_TEST_REDIS_URL`，本地用 `docker/docker-compose.local.yml`）
  - Web v3：`cd web-v3 && corepack yarn test && corepack yarn typecheck && corepack yarn contracts:check && corepack yarn changelog:check`（`corepack yarn contracts:sync` 同步客户端；桌面导出 `AA_DESKTOP_EXPORT=1 corepack yarn build`；移动端嵌入包 `AA_MOBILE_EMBED=1 corepack yarn mobile:build`）
  - Desktop v3：`cd desktop-v3 && corepack yarn check`（测试会启动真实的 Connector，先在 `connector-v3` 执行 `corepack yarn install && corepack yarn build`）
  - iOS v3：`./ios-v3/scripts/preflight-release.sh` 或 `cd ios-v3/Packages/AAClientCore && swift test`（首次运行先执行 `./ios-v3/scripts/bootstrap.sh --clone`；本地签名 Team ID 写在被 `.gitignore` 忽略的 `ios-v3/Config/LocalSigning.xcconfig`，勿提交进 `project.pbxproj`）
  - Android v3：`./android-v3/scripts/preflight-release.sh` 或 `cd android-v3 && ./gradlew :core:test :app:testDebugUnitTest :app:assembleDebug`（同步移动端嵌入包用 `./android-v3/scripts/sync-web-embed.sh --build`，同步 Kotlin 契约用 `./android-v3/scripts/sync-contracts.sh`；`local.properties`、`keystore.properties`、`*.jks`/`*.keystore` 与 `web-embed/` 均被忽略，勿提交）
  - HarmonyOS v3（本地 macOS DevEco Studio 验证）：`./harmony-v3/scripts/bootstrap.sh && node ./harmony-v3/scripts/sync-symbols.mjs --check`；签名与模拟器冒烟用 `node ./harmony-v3/scripts/run-emulator.mjs`（暂未接入云端 CI 或 `alpha/` 沙箱）
  - Orches CLI：`cd orches-cli && go vet ./... && go test -race ./... && CGO_ENABLED=0 go build ./cmd/orches`（同步 Skill 文档用 `cd connector-v3 && node scripts/sync-orches-skill.mjs generate`）
- Server 测试需要 PostgreSQL 与 Redis：通过 `AA_CONTROL_TEST_DB_URL` 指向一个名字含 `test` 的一次性数据库（本地用 `docker/docker-compose.local.yml`），测试会清空该库的所有表，绝不能指向开发库或生产库，也不要把生产 URL 带进测试进程。
- Headless 检查通过，不等于真实安装、OAuth 回调或远程 Agent 会话已经验证。汇报时要如实区分「已实测项」与「未实测项」。
- 跨端同步工具：
  - 构建与同步上游 AAP Submodule：首次克隆需运行 `git submodule update --init --recursive`；使用 `node scripts/build-aap.mjs stable|alpha|all [--web-only] [--force] [--reinstall]` 构建对应通道的 `vendor/aap` 或 `alpha/vendor/aap`（支持按 commit SHA 缓存跳过；升级上游 commit 时只需在对应 submodule 目录 `git checkout` 新 commit 后执行 `build-aap.mjs <channel> --reinstall`）；
  - 升级 v3 版本：`node scripts/bump-v3-version.mjs <version>`（并用 `--check` 校验全端一致）；
  - 双语文档按块校对：`node scripts/docs-blocks.mjs check`（校验 `zh-CN` / `en` 块映射与 `docs/blocks.lock.json` 防漂移、断链与版本号一致；逐块审阅用 `review --stale`，校对后执行 `lock`）；
  - Alpha 双向同步与本地并存开发：`node scripts/alpha-sync.mjs status|diff|promote|pull|check`（维护 Stable 与 `alpha/` 的三方合并并守卫通道身份零泄漏）以及 `node scripts/alpha-dev.mjs connector|desktop|web|server|orches|android|ios`（一键隔离启动 Alpha 各端）；
  - 生成的契约和客户端（`connector-v3/generated/`、`server-v3/generated/`、`web-v3/lib/generated/`、`desktop-v3/src/generated/`、`ios-v3/Packages/AAClientCore/Sources/AAClientCore/Generated/`、`android-v3/core/src/main/kotlin/dev/agentsanywhere/v3/core/generated/`）以及 `contracts/aa-v3/` 中的共享 SSOT 契约一起提交，改了服务签名或共享规则就要同步更新并跑全端测试。
- `web-v3` 移动端 WebView 隔离红线：只针对移动端嵌入页的样式或降级补丁必须严格限定在 `app/globals.css` 的 `html[data-mobile-embed="true"]` 作用域或 `components/mobile-embed/*` 内，**禁止**写进通用基础原语（`web-v3/components/ui/*`）以免误伤桌面端与 Web 端体验（由 `web-v3/tests/design-discipline.test.ts` 强制守护）。
- **Android 多版本 System WebView 验证要求**：Android 真机上的 System WebView 独立于系统版本持续升级（常见 M139+ / M144+），而本地模拟器镜像自带的 WebView 往往偏旧（如 M133），不同里程碑在 `WindowInsets.Type.ime()` 视口缩放（M139+）与 `overflow: hidden` 上的 `overscroll-behavior` 滚动链行为（M144+）存在破坏性差异。凡改动 Android WebView 宿主、输入法跟滚、安全区、`AASheet` 嵌入面板或 `web-v3` 移动端嵌入 CSS/滚动逻辑时，**务必尽量覆盖多个 WebView 版本区间（旧版 `≤ M138` 与新版 `≥ M139 / ≥ M144`）**，并在验证汇报中写明实测设备/模拟器的具体 WebView 版本与未覆盖版本；详见 [android-v3/README.md](android-v3/README.md#多版本-android-system-webview-兼容性测试)。
- CI（`.github/workflows/ci.yml` 与 `.github/workflows/alpha-ci.yml`）按改动路径在 `ubuntu-latest` 自动运行 `connector`、`server`（统一 `ruff check aa_control migrations scripts tests` + `MESHCALL_STRICT=1 export_contracts.py --check` + `pytest`）、`web`（Alpha 含 `lint:arch` 架构门禁）、`desktop`、`android`（纯 JVM `:core:test`）、`orches-cli`、`codex-bridge` 与 `docs` 检查；`contracts/aa-v3/`、`vendor/aap`（仅触发 Stable）、`alpha/vendor/aap`（仅触发 Alpha）或公共 workflow 改动会连带触发关联检查。为控制 macOS runner 成本，`ios-v3` / `ios-alpha`（`AAClientCore` + `plutil` + Swift 契约校验）仅在手动触发 `workflow_dispatch`（`scope=ios-*` 或 `include_ios=true`）时运行；Android 完整 APK/AAB 编译、iOS Xcode 真机归档与 `harmony-v3` 均依靠本地检查与 `release-v3.yml`。

- **跨端修改的规则与结构演进工具**：6 个主要子目录均已有自己的 `AGENTS.md`（`connector-v3/`、`server-v3/`、`web-v3/`、`desktop-v3/`、`ios-v3/`、`android-v3/`），动手前先读对应目录的好例子、反例与已落位/预置抽屉；新建 Connector 服务或 Agent 驱动优先用 `corepack yarn new:service <name>` / `corepack yarn new:agent <id>`，拆分 TS 大文件可用 `node scripts/extract-module.mjs`；任何 PR 若修改 `>1500` 行文件超过 50 行，遵循「碰了就搬一块」并由非阻塞的 `pr-structure-advisor` workflow 温和提示。全仓只保留两条硬墙（① 服务端安全默认值配错即拒绝/启动失败；② 严禁恒真空转的守护测试），其余结构优化通过正面引导推进。

## 跨端修改的规则

- **契约优先**：修改服务方法、HTTP API 或跨端共享规则时，先更新源码服务定义或 `contracts/aa-v3/`，再执行代码生成与契约同步并提交全部生成物。
- **能力驱动**：各 Agent 支持的功能不同，客户端应当根据 Agent 声明的有效能力显示或隐藏功能，不要按 Agent 名称写死判断。
- **多端同步**：影响多端的功能（如设置项、审批、通知、本地直连）通常需同步 Web、Desktop、iOS 与 Android；如仅改动部分端，须在 PR 中明确列出未跟进的端。
- **Alpha-First 隔离区与非成员 PR 门禁**：日常开发默认在 `alpha/**` 内完成（详见上文「Alpha-First 开发工作流」与 [alpha/AGENTS.md](alpha/AGENTS.md)），非仓库成员的社区 PR 同时受 [`.github/workflows/alpha-pr-gate.yml`](.github/workflows/alpha-pr-gate.yml) 约束仅允许修改 `alpha/**`；仅在发版或合并回 Stable 之前，由维护者使用 `node scripts/alpha-sync.mjs promote` 将已验证的改动三方合入 Stable，并始终保持通道身份配置仅留在各端单一身份文件中（由 `node scripts/alpha-sync.mjs check` 守护）。

### v3 向后兼容与演进红线（强约束）

v3 已进入多端生产运行期（Desktop / Web / Connector / Server / iOS / Android 可能长期处于不同次版本混跑状态），所有改动必须保证「稍旧版本不会因升级而崩溃或失灵」：

- **响应与事件只增不改，新增字段一律可选**：向任何 HTTP JSON 响应、SSE/Watch 事件或 MeshCall RPC 返回体新增字段时，Zod/Pydantic 契约必须标记 `.optional()` 或提供安全默认值；强类型客户端（Swift `Codable`、Kotlin `kotlinx.serialization`，且保持 `ignoreUnknownKeys = true`）必须按可选解码并在缺失时自然降级，绝不把新字段设为必填导致连接旧端时报 `keyNotFound`。
- **请求体向前容错与旧端降级**：控制面与设备端 RPC/HTTP 入参模型避免对新版本扩展字段硬性拒绝（或新版客户端发送扩展字段遇到旧端 `INVALID_ARGUMENT` 时自动剥离新字段重试一次）；新版客户端调用旧端尚不存在的新 RPC 方法时，必须捕获 `UNIMPLEMENTED` / `method_not_found` 并优雅隐藏或降级功能，不得阻断页面。
- **严禁破坏性字段变更**：禁止直接删除、重命名、更改已有协议字段类型/枚举语义，或把既有可选入参收紧为必填。
- **数据库迁移严格 Expand-First（先扩后缩）**：`server-v3/migrations/versions/v3_N.py` 仅允许新增表或可空 / 带默认值的列，保证滚动发布与旧实例平滑过渡；并行 PR 撞号处理见[开发指南](docs/development.md#并行-pr-的数据库迁移server-v3)。
- **更新链路与本地状态前向兼容**：保持 `beta*.yml` / `latest*.yml` / Atom Feed 及本地配置文件、SQLite/IndexedDB 缓存前向兼容，确保旧版客户端随时可平滑检出并升级到新版。
- **兼容回归单测**：每次向跨端协议新增可选字段时，补充一条「旧版缺失该字段的 payload 仍能正常解码/工作」的单测。

## 版本号

遵循[版本号规则](docs/versioning.md)，统一使用 `node scripts/bump-v3-version.mjs <version>` 同步全部 v3 子项目版本号，并用 `--check` 核验一致。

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

## 提交与 PR

- 从最新的 `main` 创建分支，分支名为 `<type>/<domain>/<topic>`：type 与提交信息的类型一致（`feat`、`fix`、`docs`、`chore`、`refactor` 等）；domain 用缩写：`fe`（Web）、`be`（Server）、`conn`（Connector）、`dsk`（Desktop）、`apk`（Android）、`ios`、`cli`（Orches CLI）、`docs`、`all`，同时涉及多个 domain 时用 `+` 连接。例如 `feat/conn+fe/oh-my-pi-support`、`fix/ios/lan-pairing`。分支名中 Connector 用 `conn` 而不是 `con`：`con` 是 Windows 的保留设备名，`feat/con/<topic>` 这类分支在 Windows 检出上建不出来（提交信息的 Conventional Commits 作用域如 `fix(con):` 不涉及文件路径，不受影响）。
- 提交信息使用 Conventional Commits，并带上作用域，例如 `fix(fe): ...`、`feat(android): ...`、`docs(all): ...`。正文可以用中文或英文。
- 用户能感知到的改动，要在同一个 PR 里更新 [CHANGELOG.md](CHANGELOG.md)，规则见上一节。
- 一个 PR 只做一件事。不要顺手提交与任务无关的本地改动、部署检查点或调试产物（`.local-dev/`、截图、日志）。
- 不要提交凭据、签名证书、`.env` 文件或生产地址中的密钥。签名、公证和发布流程见各子项目的 README 与 [docs/v3/release-cicd.md](docs/v3/release-cicd.md)。

## 文档与界面文案规范

- 面向用户的界面文案与帮助文档严格遵循 [`.agents/skills/apple-ux-writing/SKILL.md`](.agents/skills/apple-ux-writing/SKILL.md) 与词表 [`.agents/skills/apple-ux-writing/references/glossary.md`](.agents/skills/apple-ux-writing/references/glossary.md)。
- 面向用户的文档以中文为主；README 有中英版本（`README.md` / `README.zh-CN.md` / `README.en.md`），修改其中一个时必须同步其他版本。
- 功能或接口变化后，同步更新对应的 README、`docs/`、应用内帮助中心（`web-v3/lib/help/`）或 `CHANGELOG.md`。

<!-- meshcall:begin -->
## MeshCall

This project uses MeshCall (typed RPC through a Router). Read
`.agents/skills/meshcall/SKILL.md` before touching services or clients.
Explore a running mesh with `meshcall router inspect`, call with
`meshcall call svc.method '{json}'`, and set `MESHCALL_STRICT=1` while
editing a service so contract warnings fail with a hint.
<!-- meshcall:end -->
