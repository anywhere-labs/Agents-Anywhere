# 贡献指南 / Contributing to Agents Anywhere

欢迎为 Agents Anywhere 贡献代码、文档、测试或问题反馈！

本地开发环境搭建与各端构建、测试命令请查阅：[中文开发指南](../docs/zh-CN/development.md)（英文版见 [English Development Guide](../docs/en/development.md)）。

## 核心约定

1. **分支与 PR 范围**：从最新的 `main` 创建分支，命名为 `<type>/<domain>/<topic>`（如 `feat/conn+fe/topic`、`fix/ios/topic`）。注意分支名中的 Connector 缩写请使用 `conn` 而非 `con`（`con` 是 Windows 保留设备名）。每个 PR 聚焦解决一件事。
2. **提交信息**：遵循 Conventional Commits 并带上作用域，例如 `fix(fe): ...`、`feat(con): ...`、`docs(all): ...`。
3. **不要提交无关产物与敏感信息**：切勿提交任何 lockfile（`yarn.lock`、`uv.lock`、`package-lock.json` 等已被 `.gitignore` 忽略），也切勿提交凭据、签名证书、`.env` 文件或生产密钥。安全漏洞请通过 [SECURITY.md](../SECURITY.md) 私密上报。
4. **向后兼容与更新日志**：涉及 v3 跨端协议或契约的改动必须保持向后兼容（新增字段设为可选），并同步更新对应生成物；用户可感知的功能或修复请同步更新根目录 [CHANGELOG.md](../CHANGELOG.md)。
5. **AI 辅助与 Bot 披露**：如果你是自动化 Agent / Bot，或在编写、调试 PR 时使用了 AI 编程工具，请在 PR 描述的「AI 工具与模型披露」一节中如实注明所使用的工具与具体模型。

---

## English

Thanks for your interest in contributing to Agents Anywhere!

For local environment setup, build steps, and per-package test commands, please see the [Development Guide](../docs/en/development.md) ([中文开发指南](../docs/zh-CN/development.md)).

### Core Guidelines

1. **Branches & PR scope**: Branch from the latest `main` using `<type>/<domain>/<topic>` (e.g., `feat/conn+fe/topic`, `fix/ios/topic`). Use `conn` instead of `con` for Connector in branch names (`con` is a reserved device name on Windows). Keep each PR focused on one change.
2. **Commit messages**: Follow Conventional Commits with a scope, such as `fix(fe): ...`, `feat(con): ...`, or `docs(all): ...`.
3. **No lockfiles or secrets**: Do not commit lockfiles (`yarn.lock`, `uv.lock`, `package-lock.json`, etc.) or any credentials, signing material, `.env` files, or production keys. Please report security vulnerabilities privately via [SECURITY.md](../SECURITY.md).
4. **Backward compatibility & changelog**: Protocol and contract changes must remain v3 backward-compatible (new fields optional) with generated clients synced. Update the root [CHANGELOG.md](../CHANGELOG.md) for user-visible changes.
5. **AI & bot disclosure**: If you are an automated bot/agent or used AI coding tools while preparing the PR, please report the tool and specific model(s) used in the PR description's AI Disclosure section.
