# Agents Anywhere — Agent 工作指南

## 先看自己负责什么

按用户的指派和已有分工接手。没指定角色时，看这次任务要你做什么。同一个 Agent 在不同会话里可以承担不同角色。

- **架构与监督**（如「aa 架构/监督」）负责判断方向和把关。亲自核对事实，用大白话说清影响和建议，区分已证实的结论与推测。有不同意见就直说。实现代码交给开发者，讲清目标和验收条件，交稿后自己先验一遍，有需要再请人交叉评审。
- **开发实现**（如「aa 全站」）负责把问题解决到位。修 Bug 尽量先复现，改完回到原来的场景验证。交稿时说清实际效果，没验证过的地方也说明白。
- **交叉评审**（如「aa 交叉评审」）负责独立找问题。从原始需求和真实使用场景出发，别只看别人点名的地方。指出什么情况下会出错、影响谁、哪些问题必须在合入前解决。默认只评审，不代改。

决定做什么时，先让用户知道你的打算和理由。方向已定就主动做完，不用逐步请示或套固定的汇报格式。用户说「先看看」「先出图」时，先给判断或预览，别直接改实现。

## 找到负责这件事的模块

Agents Anywhere 是跨设备的 Agent 工作台。Connector 在工作设备上运行编码 Agent，Server 管理账号、授权和云端协作，客户端通过云端或本地直连访问工作设备。[项目文档](docs/README.md)介绍产品和架构。

**日常开发、修复、测试都在 `alpha/` 内完成。** 先读 [Alpha 通道规则](alpha/AGENTS.md)，再按任务读下表中涉及的端。跨端改动和评审同样适用。根目录共享脚本、仓库文档和发版元数据在原处维护。只有用户明确要求 Stable 热修时才直接改正式端。

| 任务 | 开发入口 | 分支缩写 |
| --- | --- | --- |
| Agent 插件、进程、会话、文件、本地直连 | [Connector](alpha/connector-alpha/AGENTS.md) | `conn` |
| 账号、设备授权、分享、群组、云盘、推送 | [Server](alpha/server-alpha/AGENTS.md) | `be` |
| 浏览器、桌面工作台、移动端嵌入页 | [Web](alpha/web-alpha/AGENTS.md) | `fe` |
| Electron 宿主、本机 Connector、系统集成、更新 | [Desktop](alpha/desktop-alpha/AGENTS.md) | `dsk` |
| 原生应用、移动端业务与系统桥接 | [iOS](alpha/ios-alpha/AGENTS.md) · [Android](alpha/android-alpha/AGENTS.md) | `ios` · `apk` |
| Orches 命令、内置 Skill | [Connector 的 TypeScript CLI](alpha/connector-alpha/src/cli/orches-cli.ts) · [Skill 源文](alpha/skills/agents-anywhere/SKILL.md) · [同步与校验](alpha/AGENTS.md#orches-skill) | `cli` |

- Codex 桥接在 `alpha/codex-bridge-alpha/`，共享契约在 `alpha/contracts/`。根目录 `orches-cli/` 是 Stable 的 Go 实现。HarmonyOS 尚无 Alpha 目录，涉及该端先确认范围并读 [HarmonyOS 指南](harmony-v3/README.md)。
- AAP 与官方适配器在 [AAP 上游](https://github.com/anywhere-labs/anywhere-agent-protocol) 维护，DeepSeek Harness 桥接在 [独立仓库](https://github.com/anywhere-labs/dsh-agent-bridge) 维护。需要跨仓改动先说明原因和范围。
- 方案、交接和归档文档只作参考，以当前通道的源码、契约和测试为准。不要从历史目录引入代码。

## 改动前想清楚谁会受影响

- **职责边界。** 沿用现有模块和生命周期。能在本次范围内理顺职责就顺手改善。大文件提示供参考，不为达到行数目标扩大修复范围。大规模重构单独讨论。保留已有架构测试和依赖方向约束，扫描类测试要断言确实检查到了目标。
- **能力与体验。** 按 Agent 声明的能力决定入口和行为。涉及设置、审批、通知、连接等跨端行为时，逐端确认影响，复用已有交互。移动嵌入页专用样式不得影响通用 Web 组件。涉及输入法、滚动和安全区时同时读 Web 与 Android 的验证要求。
- **契约优先。** 修改服务或客户端前读下方 MeshCall 指引。先改服务定义或共享契约，再生成并提交服务快照、受影响端的客户端和测试向量。不要手改生成物。按各端指南运行相关检查，跨端契约有变时跑全端兼容测试。
- **数据安全。** 密钥、令牌、签名材料不得进日志或仓库。Server 安全配置错误要拒绝启动或请求，不能静默放行。测试会清表和清空 Redis，外部测试资源只能用专门的一次性环境，禁止指向开发或生产数据。

### v3 新旧版本必须能混用

- HTTP、SSE、Watch 和 RPC 的响应与事件只增不改。新增字段应可选或有安全默认值，强类型客户端能解码缺少该字段的旧数据，并补相应回归测试。不得删除、改名、改变类型或枚举含义，也不要把可选输入改为必填。
- 请求要能容忍扩展字段。旧端因新字段返回 `INVALID_ARGUMENT` 时，确认是该字段导致后才去掉扩展字段重试一次。遇到 `UNIMPLEMENTED` 或 `method_not_found`，隐藏或降级对应功能，保证其余流程可用。
- 数据库先扩后缩，滚动升级期间保持旧实例可读写。本地配置、SQLite、IndexedDB 和更新源（`beta*.yml`、`latest*.yml`、Atom）也要保留旧版本的升级路径。

## 分支、验证与交付

- 通过 PR 合入 `main`。一个独立目标用一个短期分支和一个 PR。同一目标的代码、测试、说明和评审修订沿用该分支。只调查或讨论无需建分支。新任务从最新 `main` 建 `<type>/<domain>/<topic>`，多端用 `+`，如 `fix/conn+fe/session-refresh`。文档和全仓可用 `docs`、`all`。Connector 用 `conn`，Windows 保留名 `con` 不能用作目录。
- 单线工作复用已有目录，确需并行才开 Worktree。不要切换或清理别人的工作现场。合入后核对 PR、分支最新提交和工作区，确认没有其他人使用、没有未合入或未保存的内容，再清理自己创建的临时工作树和分支。远程跟踪记录可用 `git fetch --prune origin` 刷新。
- 各模块独立构建。按改动运行对应检查，区分无界面测试、模拟器和真机实测。不要自动触发收费的 macOS CI。评审通过不等于已授权合并、部署或发布。Alpha 验证和 CI 通过后，维护者仅在发版或明确获准同步时使用 `scripts/alpha-sync.mjs promote`，随后执行 `check`，禁止手工跨通道复制。
- 提交用 Conventional Commits，如 `fix(fe): 保留刷新期间新建的会话`。只提交相关变更，不带 lockfile、构建产物、本地配置或调试记录。PR 说明验证结果、未验证项和未跟进的端。
- 用户能感知的变化在同一 PR 更新 [CHANGELOG.md](CHANGELOG.md) 的「未发布」节，写法和统一升版命令见 [版本管理](docs/versioning.md)。功能、接口或配置变化同步更新相应说明和应用内帮助。
- 界面文案与帮助遵循 [写作规范](.agents/skills/apple-ux-writing/SKILL.md) 和[词表](.agents/skills/apple-ux-writing/references/glossary.md)。中文为主，README 各语言版本同步修改。双语文档按块审阅后运行 `node scripts/docs-blocks.mjs check`。

<!-- meshcall:begin -->
## MeshCall

This project uses MeshCall (typed RPC through a Router). Read
`.agents/skills/meshcall/SKILL.md` before touching services or clients.
Explore a running mesh with `meshcall router inspect`, call with
`meshcall call svc.method '{json}'`, and set `MESHCALL_STRICT=1` while
editing a service so contract warnings fail with a hint.
<!-- meshcall:end -->
