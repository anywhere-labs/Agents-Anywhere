# Agents Anywhere 文档

选择要完成的任务，查看对应指南。首次使用可从安装客户端、登录和连接工作设备开始。

| 目标 | 文档 |
| --- | --- |
| 安装客户端、登录、连接设备 | [安装与首次使用](getting-started.md) |
| 查看每个版本改了什么 | [更新日志](../CHANGELOG.md) |
| 查看版本发布说明与接口变化 | **v3 预发布**：[3.0.0-alpha.1 发布说明](releases/3.0.0-alpha.1.md)（架构重写）；**v2 稳定线**：[2.2.0](releases/2.2.0.md)、[2.1.0](releases/2.1.0.md)、[2.0.3](releases/2.0.3.md)、[2.0.0](releases/2.0.0.md) |
| 部署自己的服务 | [Docker](../docker/README.md)、[Server](../server/README.md) |
| 升级已有部署或从 v1 迁移 | [升级指南](upgrading.md) |
| 版本号含义与发版规则 | [版本号规则](versioning.md) |
| 源码运行与 headless 验证 | [开发指南](development.md) |
| Desktop 开发、打包、签名 | [Desktop Workbench](../desktop-workbench/README.md) |
| Desktop 环境准备与故障恢复 | [Connector 环境](desktop-connector-environment.md) |
| Connector 走哪条网络、代理与证书排查 | [Connector 网络](connector-network.md) |
| 接入无图形界面的机器 | [Connector](../connector/README.md) |
| Android 构建 | [Android](../android/README.md) |
| 架构和 API | [Server 架构](server-architecture.md)、[API](api/README.md) |
| AA NEXT（V3）方案评估 | [方案草稿（T48）](aa-next/architecture-proposal.md)、[MeshCall 与守护进程复用评估（T81）](aa-next/meshcall-daemon-evaluation.md)（待定稿） |
| AA NEXT 直接复用与旧数据处置 | [Effi Cloud 复用与 AA 差异](aa-next/effi-cloud-reuse.md)、[设备双模式与信任](aa-next/device-trust.md)、[配对握手草案](aa-next/e2ee-protocol-draft.md)、[数据保留、自助删除与旧版切换](aa-next/data-retention-and-cutover.md)、[数据格式升级与维护窗口](aa-next/data-upgrades.md)（T48 待定稿） |
| 使用统一原生 Plan、流式卡片和执行确认 | [Plan 使用与 API](api/planning.md)；[设计与实施计划](runtime-protocol/unified-plan-implementation-plan.md) |
| 使用 Codex、Claude Code 目标模式 | [Goal 使用、API 与持久化](api/goals.md) |
| DSH 大历史内存 | [实现与验证](dsh-snapshot-uploads.md) |
| DSH 慢速历史上传 | [实现与验证](dsh-slow-upload.md)、[2.1.0 发布说明](releases/2.1.0.md) |
| 长会话流式更新卡顿 | [客户端优化方案与验证](performance/streaming-timeline-83.md) |
| Runtime 和本机协议 | [Runtime protocol](runtime-protocol/README.md)、[Timeline 工具身份](runtime-protocol/timeline-identity.md)、[本机协议](../contracts/local-machine/2.0/README.md)、[Codex IPC 接管](codex-ipc-takeover.md) |

当前开发版本为 2.2，开发主线为 `main`。API 路径使用 `/api/v2`，数据库修订号独立管理，版本号含义见[版本号规则](versioning.md)。已发布安装包的功能范围见发布说明。

`docs/migrations/main-to-v2/` 保留早期迁移设计与历史基线。其旧版本号、移动端完成度和 Redis 策略不能替代当前升级指南。带 proposal、plan、target、gap 的文档描述设计或特定时间点的差距，使用前应与源码和契约核对。
