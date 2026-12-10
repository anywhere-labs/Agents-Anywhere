# 结构化更新日志（编译期内置）

本目录用于存放每个发行版本的结构化更新日志，会在编译 Web 与 Desktop 客户端时自动打包进「设置 › 更新日志」页面。

## 目录结构

每个版本占一个独立目录，目录名必须为合法的语义化版本号（SemVer），不包含前缀 `v`：

```text
changelog/
├── README.md
├── 3.0.0-beta.4/
│   ├── changelog.md         # 默认正文（必填）
│   └── changelog.en.md      # 英文正文（可选，未提供时回退到 changelog.md）
└── 3.0.0/
    └── changelog.md
```

## 文件格式

`changelog.md` 支持可选的顶部 YAML Frontmatter，正文使用标准 Markdown：

```markdown
---
date: 2026-12-15
title: 可选版本副标题
---

### 功能

- 新增……

### 细节

- 优化……

### 性能

- 提升……
```

字段说明：

- `date`（可选）：发布日期，推荐 `YYYY-MM-DD`。
- `title`（可选）：版本副标题，会展示在版本号右侧。

## 编译期过滤规则

执行 `cd web-v3 && corepack yarn build`（或 `corepack yarn changelog:generate`）时：

1. 自动读取 `web-v3/package.json` 中的 `version` 作为当前构建版本。
2. 仅编译版本号 **小于或等于当前构建版本** 的 `changelog/<version>/changelog.md`，按 SemVer 从新到旧排序。
3. 尚未发布的更高版本目录不会被打入旧版本产物。
4. 生成产物位于 `web-v3/lib/generated/changelog.ts`，CI 通过 `corepack yarn changelog:check` 校验同步状态。
