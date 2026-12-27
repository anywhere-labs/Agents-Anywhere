<!-- aa:block id="docs-index.header" -->
# Agents Anywhere v3 开发者与 AI 编程工具文档（中文）

> [English Documentation](../en/README.md) · 当前主线版本：**`3.0.1`**（[发布说明](../releases/3.0.1.md) · [更新日志](../../CHANGELOG.md)）

本套文档面向**有经验的开发者与 AI 编程工具**编写：强调事实密度、架构边界、契约索引、源码定位与工程红线，避免需要通读整个仓库才能定位问题。面向普通用户的界面与操作说明位于应用内帮助中心（`/help`，源码在 `web-v3/lib/help/`）。
<!-- /aa:block -->

<!-- aa:block id="docs-index.role-map" -->
## 按角色快速定位

| 你是谁 / 要做什么 | 必读顺序 |
| --- | --- |
| **首次接手的工程师 / AI 编码代理** | 1. [AGENTS.md](../../AGENTS.md)（仓库红线与向后兼容约束）<br>2. [全栈架构参考](architecture.md)（3-Mesh、认证/E2EE、19 款 Agent、模型网关、跨端矩阵）<br>3. [微观设计决策与工程不变量](design-decisions.md)（双 SQLite、直写模型配置、E2EE 零明文、大会话流稳态、Desktop 安全与 WebView M139/M144）<br>4. [协议与契约速查](protocols-and-contracts.md)（145+18 RPC、95 HTTP、6 份 SSOT 向量、迁移链）<br>5. [开发与工程踩坑指南](development.md)（源码地图、构建测试命令、跨端同步链与已知陷阱） |
| **需要查环境变量、端口、本地路径** | [环境变量、端口与本机产物总表](env-and-ports.md) |
| **接入 Orches / MCP 自动化编排** | [Orches 与 MCP 编排参考](orches-and-mcp.md) · [Orches CLI](../../orches-cli/README.md) |
| **开发或调试局域网直连 / 移动端桥接 / 桌面发现** | [本地直连协议规范](../v3/lan-mode-spec.md) · [移动端桥接 `aa.native/3`](../v3/mobile-bridge-v3.md) · [桌面安装发现契约](../v3/desktop-install.md) · [会话标题规则](../v3/session-titles.md) |
| **自托管部署与日常升级** | [Docker 自托管指南](../../docker/README.md) · [进阶功能（S3 / FRP / 推送）](../../docker/ADVANCED_FEATURES.md) · [泛域名 TLS](../../docker/v3/PREVIEW_WILDCARD_TLS.md) · [升级与迁移指南](../upgrading.md) |
| **版本升级与多端发版** | [版本号规则](../versioning.md) · [CI/CD 编译与发布指南](../v3/release-cicd.md) |
<!-- /aa:block -->

<!-- aa:block id="docs-index.subprojects" -->
## 子项目与外部仓库索引

| 目录 / 仓库 | 定位 | 入口文档 |
| --- | --- | --- |
| `connector-v3/` | 工作设备主机进程 + `anywhere-cli`（TS / Node ≥ 22.5 / SQLite / 3-Mesh） | [connector-v3/README.md](../../connector-v3/README.md) · [AGENTS.md](../../connector-v3/AGENTS.md) |
| `server-v3/` | 控制面服务端（Python 3.12 / FastAPI / PostgreSQL / Redis / Alembic） | [server-v3/README.md](../../server-v3/README.md) · [AGENTS.md](../../server-v3/AGENTS.md) |
| `web-v3/` | 跨端工作台前端 + Desktop 静态导出 + Mobile 嵌入包（Next.js 16 / React 19） | [web-v3/README.md](../../web-v3/README.md) · [AGENTS.md](../../web-v3/AGENTS.md) |
| `desktop-v3/` | Electron 桌面宿主壳（Connector 托管/附着、Keychain、`app://aa/`、Deep Link） | [desktop-v3/README.md](../../desktop-v3/README.md) · [AGENTS.md](../../desktop-v3/AGENTS.md) |
| `ios-v3/` | 原生 Swift 6 / SwiftUI 液态玻璃客户端（iOS / iPadOS 26.0+、`AAClientCore`） | [ios-v3/README.md](../../ios-v3/README.md) · [AGENTS.md](../../ios-v3/AGENTS.md) |
| `android-v3/` | 原生 Kotlin / Jetpack Compose 液态玻璃客户端（Android 10+ / `:core`） | [android-v3/README.md](../../android-v3/README.md) · [AGENTS.md](../../android-v3/AGENTS.md) |
| `orches-cli/` | 零依赖原生 Go 编排 CLI（毫秒级回环快路径、短句柄、幂等发送） | [orches-cli/README.md](../../orches-cli/README.md) · [AGENTS.md](../../orches-cli/AGENTS.md) |
| `contracts/aa-v3/` | 6 份跨端共享 SSOT 契约与确定性测试向量 | [contracts/aa-v3/README.md](../../contracts/aa-v3/README.md) |
| `vendor/aap/` & `alpha/vendor/aap/` | Stable 与 Alpha 各自独立锁定的上游 AAP / 适配器 Git Submodule（由 `scripts/build-aap.mjs` 构建） | [`anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol) |
| 独立仓库 | 开源统一 Agent 协议 / DeepSeek Harness 桥接插件 | [`anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol) · [`dsh-agent-bridge`](https://github.com/anywhere-labs/dsh-agent-bridge) |
<!-- /aa:block -->

<!-- aa:block id="docs-index.block-workflow" -->
## 双语按块（Block）校对机制

所有纳入受管清单（[`docs/blocks.config.json`](../blocks.config.json)）的双语 Markdown 文档都拆分为带全局唯一 ID 的语义块：

```markdown
<!-- aa:block id="arch.three-meshes" -->
...该块的 Markdown 正文...
<!-- /aa:block -->
```

- **跨文件、任意顺序精准映射**：块按全局 `id` 配对而非按文件名或行号死绑。同一个 `block_id` 可以位于中文的某个文档前半段，同时对应英文另一篇文档的不同章节。
- **防漂移校对锁（[`docs/blocks.lock.json`](../blocks.lock.json)）**：记录每个块上次双语对齐时的内容哈希（规范化行尾后 SHA-256）。修改任意一侧语言后未同步另一侧，CI 的 `docs` 任务会立刻指出具体漂移的 `block_id`。
- **常用命令**：
  ```bash
  node scripts/docs-blocks.mjs check                # CI 全量校验（块配对、锁哈希、断链、file:///、镜像、版本）
  node scripts/docs-blocks.mjs map                  # 输出全部 block_id -> 中英文文件:行号映射表
  node scripts/docs-blocks.mjs review --stale       # 逐块打印已变更待校对的中英对照文本
  node scripts/docs-blocks.mjs review arch.topology # 查看指定 block 的双语对照
  node scripts/docs-blocks.mjs lock [block_id ...]  # 完成双语校对后签收更新 blocks.lock.json
  ```

> **历史归档边界**：历史 v2.x 与早期原型代码已归档至 Git 标签 `archive/deprecated-final`；早期已被当前实现取代的 v3 设计提案归档在 [`docs/_deprecated/v3/`](../_deprecated/v3/)。活跃文档禁止引用归档路径作为现行契约。
<!-- /aa:block -->
