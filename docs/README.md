# Agents Anywhere Documentation / 文档总入口

Current main line / 当前主线：**Agents Anywhere v3**（`v3.0.0-beta.11`，见 [发布说明](releases/3.0.0-beta.11.md) 与 [CHANGELOG.md](../CHANGELOG.md)）。

仓库文档默认面向**有一定经验的开发者与 AI 编程工具**，提供完整中英双语版本，并通过 `scripts/docs-blocks.mjs` 实现跨文件、跨语言的**按块（Block）精准校对**。面向最终用户的通俗说明内置于客户端「帮助中心」（`/help`，遵循 `apple-ux-writing` 规范）。

| Language / 语言 | Documentation Hub / 文档目录 |
| --- | --- |
| **简体中文（`zh-CN`）** | **[中文开发者文档总目录 →](zh-CN/README.md)** · [全栈架构](zh-CN/architecture.md) · [微观设计决策](zh-CN/design-decisions.md) · [协议与契约](zh-CN/protocols-and-contracts.md) · [开发与排坑](zh-CN/development.md) · [环境变量与端口](zh-CN/env-and-ports.md) · [Orches 与 MCP](zh-CN/orches-and-mcp.md) |
| **English (`en`)** | **[English Developer Docs Hub →](en/README.md)** · [Architecture](en/architecture.md) · [Design Decisions](en/design-decisions.md) · [Protocols & Contracts](en/protocols-and-contracts.md) · [Development](en/development.md) · [Env Vars & Ports](en/env-and-ports.md) · [Orches & MCP](en/orches-and-mcp.md) |

## Block-Aligned Bilingual Proofreading / 双语按块校对

```bash
node scripts/docs-blocks.mjs check           # CI 门禁：校验双语块映射、锁哈希、断链、镜像与版本号
node scripts/docs-blocks.mjs map             # 查看全部 block_id 在中英文文档中的精确文件与行号映射
node scripts/docs-blocks.mjs review --stale  # 仅输出发生变更/待校对的 block 中英对照
node scripts/docs-blocks.mjs lock            # 校对完成后更新 docs/blocks.lock.json
```

> 历史 v2.x 源码与文档归档于 [`_deprecated/v2/`](../_deprecated/v2/)；已被现行实现取代的早期 v3 提案归档于 [`docs/_deprecated/v3/`](_deprecated/v3/)，均不参与构建与 CI。
