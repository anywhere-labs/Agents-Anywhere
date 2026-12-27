# 版本号规则

Agents Anywhere 的产品版本遵循 `MAJOR.MINOR.PATCH`（预发布后缀如 `-alpha.N`、`-beta.N`、`-rc.N`）：

| 段 | 示例 | 含义 | 兼容性承诺 |
| --- | --- | --- | --- |
| `PATCH` | `3.0.0` → `3.0.1` | 单端或多端的修复、体验优化与兼容增量改进 | 不破坏跨端契约；同 `MAJOR.MINOR` 下任意端的 PATCH 版本可混跑 |
| `MINOR` | `3.0.x` → `3.1.0` | 跨端新增可选协议字段、新 RPC 方法或重要跨端能力 | 严格遵循 v3 向后兼容红线（新增字段可选、旧端优雅降级、DB 迁移 Expand-First） |
| `MAJOR` | `2.x.x` → `3.0.0` | 架构级演进（如 v2 → v3 重写） | 不保证跨大版本原地兼容，需提供[升级指南](upgrading.md) |

## v3 统一升版脚本（推荐）

v3 各端版本号由仓库根目录脚本 [`scripts/bump-v3-version.mjs`](../scripts/bump-v3-version.mjs) 统一同步与校验（CI `release-v3.yml` 也会执行 `--check`）：

```bash
# 将全部 v3 子项目同步到指定版本
node scripts/bump-v3-version.mjs 3.0.0-beta.9

# 仅校验各端版本号是否一致
node scripts/bump-v3-version.mjs --check
```

## v3 各端版本号所在位置

| 端 | 文件 | 说明 |
| --- | --- | --- |
| **Connector v3 (`anywhere-cli`)** | `connector-v3/package.json`、`connector-v3/src/common/version.ts` | npm 包与 `anywhere-cli --version` |
| **Desktop v3** | `desktop-v3/package.json`、`desktop-v3/src/main/connector-supervisor.ts` | 应用版本与 `EXPECTED_CONNECTOR_VERSION` |
| **Web v3** | `web-v3/package.json` | Web 工作台与嵌入包版本 |
| **Server v3** | `server-v3/pyproject.toml` | Python PEP 440 版本（如 `3.0.0` 或 `3.0.0b9`） |
| **Orches CLI** | `orches-cli/internal/version/version.go` | Go CLI `orches --version` |
| **iOS / iPadOS v3** | `ios-v3/Info.plist`、`ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj` | `AADisplayVersion`、三目标统一的 `MARKETING_VERSION` 与 `CURRENT_PROJECT_VERSION` |
| **Android v3** | `android-v3/app/build.gradle.kts` | `resolvedVersionName` 与按 SemVer 自动派生的递增 `resolvedVersionCode` |

> **独立仓库组件**：
> - **DeepSeek Harness 桥接插件（`@agents-anywhere/dsh-agent-bridge`）** 独立发版于 [`anywhere-labs/dsh-agent-bridge`](https://github.com/anywhere-labs/dsh-agent-bridge)。
> - **AAP 协议包（`@anywhere-labs/aap` / 官方适配器）** 独立发版于 [`anywhere-labs/anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol)，分别以独立 Git Submodule 挂载于 `vendor/aap`（Stable）与 `alpha/vendor/aap`（Alpha），由 `node scripts/build-aap.mjs` 构建。

## 独立编号的其他版本

以下编号不与产品版本号耦合，不能用来推断兼容性：

| 编号 | 位置 | 规则 |
| --- | --- | --- |
| 数据库迁移 revision | `server-v3/migrations/versions/v3_N.py` | 线性递增，严格 Expand-First |
| 共享契约向量 | `contracts/aa-v3/*.json` | 随协议演进，全端单测锁死一致 |
| 移动端构建号 | iOS `CURRENT_PROJECT_VERSION` / Android `versionCode` | 每次发布商店或直装包必须严格递增 |

## 更新日志与发布说明

- 用户可感知的改动在对应 PR 内同步写入根目录 [`CHANGELOG.md`](../CHANGELOG.md) 的「未发布」节；发版时改为 `## x.y.z（YYYY-MM-DD）` 并在 `docs/releases/<版本>.md` 记录接口变化、数据库迁移与安装包清单。
- 应用内「关于 › 更新日志」的数据源位于 `changelog/`，修改后运行 `cd web-v3 && corepack yarn changelog:generate` 同步生成物。
