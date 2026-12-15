# Agents Anywhere 文档

当前主线 `main` 为 **Agents Anywhere v3**（最新预发布见 [3.0.0-beta.8 发布说明](releases/3.0.0-beta.8.md)）。当前 v2 为旧版本，官网目前仍以 v2 为主；全新 v3 即将正式发布，可先前往 [GitHub Releases](https://github.com/anywhere-labs/Agents-Anywhere/releases) 提前下载体验。日常使用也可直接打开应用内「帮助中心」（`/help`）或查阅以下核心文档。

## v3 核心文档

| 目标 | 文档 |
| --- | --- |
| 首次使用与快速上手 | [安装与首次使用](getting-started.md) |
| 查看每个版本改了什么 | [更新日志](../CHANGELOG.md) |
| 查看 v3 发布说明与升级须知 | [3.0.0-beta.8](releases/3.0.0-beta.8.md) · [beta.7](releases/3.0.0-beta.7.md) · [beta.6](releases/3.0.0-beta.6.md) · [beta.5](releases/3.0.0-beta.5.md) · [beta.4](releases/3.0.0-beta.4.md) · [alpha.1](releases/3.0.0-alpha.1.md) |
| 自托管部署与升级（Docker Compose） | [Docker 部署指南](../docker/README.md) · [进阶功能（对象存储 / FRP / 通知）](../docker/ADVANCED_FEATURES.md) · [升级与迁移指南](upgrading.md) · [泛域名预览 TLS](../docker/v3/PREVIEW_WILDCARD_TLS.md) |
| 工作设备端、`anywhere-cli` 与模型网关 CLI | [Connector v3](../connector-v3/README.md) |
| 控制面服务端与数据库迁移 | [Server v3](../server-v3/README.md) |
| Web 与桌面客户端 | [Web v3](../web-v3/README.md) · [Desktop v3](../desktop-v3/README.md) · [桌面安装发现契约](v3/desktop-install.md) |
| 原生移动客户端 | [iOS / iPadOS v3](../ios-v3/README.md) · [Android v3](../android-v3/README.md) · [iOS 架构](v3/ios-v3-architecture.md) · [Android 架构](v3/android-v3-architecture.md) · [移动端桥接协议](v3/mobile-bridge-v3.md) |
| Orches CLI 与 MCP 多 Agent 编排 | [Orches CLI](../orches-cli/README.md) · [MCP 与 Orches 指南](v3/mcp-guide.md) |
| DeepSeek Harness 桥接插件（独立仓库） | [`anywhere-labs/dsh-agent-bridge`](https://github.com/anywhere-labs/dsh-agent-bridge)（`@agents-anywhere/dsh-agent-bridge`） |
| 开源统一 Agent 协议（AAP） | [`anywhere-labs/anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol) |
| 架构设计、协议契约与发版流水线 | [v3 全栈架构提案](v3/next-architecture-proposal.md) · [CI/CD 发布指南](v3/release-cicd.md) · [共享 SSOT 契约](../contracts/aa-v3/README.md) · [会话标题规范](v3/session-titles.md) |
| 源码开发与贡献规范 | [Agent 开发指南](../AGENTS.md) · [开发指南](development.md) · [版本号规则](versioning.md) |
| README 展示图来源与离线复现 | [README 展示图说明](readme-artwork/README.md) |

## 历史 v2.x 归档说明

> 历史 v2.x 代码、脚本、部署模板、契约与文档已统一归档至仓库根目录 [`_deprecated/v2/`](../_deprecated/v2/)，不再参与主线构建与维护。历史发布说明保留在 [`docs/releases/`](releases/)（[2.2.0](releases/2.2.0.md) · [2.1.0](releases/2.1.0.md) · [2.0.3](releases/2.0.3.md) · [2.0.0](releases/2.0.0.md)）。
>
> 提示：名字含 `proposal`、`plan`、`target`、`gap` 的文档描述特定阶段的设计与演进，动手修改前请以当前源码与 `contracts/aa-v3/` 中的契约为准。
