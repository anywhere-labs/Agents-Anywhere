# Agents Anywhere 文档

当前主线 `main` 为 **Agents Anywhere v3**（最新预发布见 [3.0.0-beta.8 发布说明](releases/3.0.0-beta.8.md)）。首次使用可直接从桌面端首次引导或应用内「帮助中心」（`/help`）开始。

## v3 核心文档

| 目标 | 文档 |
| --- | --- |
| 查看每个版本改了什么 | [更新日志](../CHANGELOG.md) |
| 查看 v3 发布说明与升级须知 | [3.0.0-beta.8](releases/3.0.0-beta.8.md) · [beta.7](releases/3.0.0-beta.7.md) · [beta.6](releases/3.0.0-beta.6.md) · [beta.5](releases/3.0.0-beta.5.md) · [beta.4](releases/3.0.0-beta.4.md) · [alpha.1](releases/3.0.0-alpha.1.md) |
| 自托管部署 v3（Docker Compose） | [Docker 部署指南](../docker/README.md) · [docker/v3/compose.yml](../docker/v3/compose.yml) · [泛域名预览 TLS](../docker/v3/PREVIEW_WILDCARD_TLS.md) |
| 无界面接入、`anywhere-cli` 与模型网关 CLI | [Connector v3](../connector-v3/README.md) |
| 控制面服务端与迁移 | [Server v3](../server-v3/README.md) |
| Web 与桌面客户端 | [Web v3](../web-v3/README.md) · [Desktop v3](../desktop-v3/README.md) · [桌面安装说明](v3/desktop-install.md) |
| 原生移动客户端 | [iOS / iPadOS v3](../ios-v3/README.md) · [Android v3](../android-v3/README.md) · [iOS 架构](v3/ios-v3-architecture.md) · [Android 架构](v3/android-v3-architecture.md) · [移动端桥接协议](v3/mobile-bridge-v3.md) |
| Orches CLI 与 MCP 多 Agent 编排 | [Orches CLI](../orches-cli/README.md) · [MCP 与 Orches 指南](v3/mcp-guide.md) |
| 架构设计、协议契约与发版流水线 | [v3 全栈架构提案](v3/next-architecture-proposal.md) · [CI/CD 发布指南](v3/release-cicd.md) · [共享 SSOT 契约](../contracts/aa-v3/README.md) · [会话标题规范](api/v3-session-titles.md) |
| 源码运行与贡献规范 | [Agent 开发指南](../AGENTS.md) · [开发指南](development.md) · [版本号规则](versioning.md) |
| README 展示图来源与离线复现 | [README 展示图说明](readme-artwork/README.md) |

## v2.x 稳定线与历史参考文档

<details>
<summary>展开 v2.x 维护文档与历史架构说明</summary>

| 目标 | 文档 |
| --- | --- |
| v2 首次使用与升级 | [安装与首次使用](getting-started.md) · [升级指南](upgrading.md) |
| v2 发布说明 | [2.2.0](releases/2.2.0.md) · [2.1.0](releases/2.1.0.md) · [2.0.3](releases/2.0.3.md) · [2.0.0](releases/2.0.0.md) |
| v2 各子项目 | [Server](../server/README.md) · [Connector](../connector/README.md) · [Desktop Workbench](../desktop-workbench/README.md) · [Android v2](../android/README.md) · [DSH Bridge Next](../dsh-bridge-next/README.md) |
| v2 架构、Runtime 与排障 | [Server 架构](server-architecture.md) · [API](api/README.md) · [Runtime 协议](runtime-protocol/README.md) · [Connector 环境](desktop-connector-environment.md) · [Connector 网络](connector-network.md) · [Codex IPC 接管](codex-ipc-takeover.md) |

</details>

> 提示：名字含 `proposal`、`plan`、`target`、`gap` 的文档以及 `docs/migrations/` 描述特定阶段的设计与演进，动手修改前请以当前源码与 `contracts/` 中的契约为准。
