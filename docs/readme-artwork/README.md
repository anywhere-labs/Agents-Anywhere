# README 图片

README 使用统一的纯色暗黑画布（`#080808`）与 Agents Anywhere v3 真实产品截图，针对 GitHub 正文宽度离线排版为 1800px 宽的轻量 WebP 展图，保持原始界面内容，不篡改或虚构产品界面。

## 品牌与构图规则

- **Wordmark 表示 Agents Anywhere 品牌与项目。** 使用 Caveat、500 字重、原始字距，保持完整名称，不做拉伸或重新描绘。
- **Icon 只在明确指代 App 时使用。** 不作为项目名称前的装饰，不与 wordmark 组合或并排出现。
- README 主视觉只有 wordmark，没有额外 App icon。截图里原本存在的 App 图标属于真实界面，保持原样。
- 正文使用普通文本书写产品名称；不要把每次品牌提及都替换成图片，也不在下载表的每一行重复放 icon。
- 历史 `docs/brand/agents-anywhere-wordmark-*.png` 实际包含 icon 与文字组合，不用于本次 README 或新的品牌展示。
- **真实边框与克制构图**：Apple 设备（MacBook Pro、iPhone、iPad Pro、iPhone Duo）使用 Apple Design Resources 官方硬件边框合成后的成品图（不旋转、不拼贴虚构边框）；非 Apple 设备（Android 手机与平板）直接以干净原图呈现，不强加仿制外框；整体坚持无多余嵌套边框的极简排版，除 Apple 经典设备家族组合（MacBook Pro + iPhone Duo）外，各元素彼此留白、不互相遮挡。

## 文件与来源

| 输出 | 内容 |
| --- | --- |
| `../images/readme-hero-zh.webp` / `readme-hero-en.webp` | 独立 Caveat wordmark、双语主标题、6 款主力 Agent 标识矩阵（含 19 款内置 Agent 说明）与「立即下载」官网引导按钮，搭配 MacBook Pro 14"（完整 macOS 桌面与三栏工作区）与浅色 Star White iPhone Duo 展开态的 Apple 设备家族组合。 |
| `../images/readme-agents-zh.webp` / `readme-agents-en.webp` | 无边框极简左右构图：左侧 5×4 均匀排布 19 款内置 Agent 图标与「•••」省略号，右侧配双语大标题与 ACP v1 / v2、AAP 协议兼容说明。 |
| `../images/readme-mobile.webp` | 两行五设备零遮挡矩阵：第一行为官方 iPhone + 无框 Android 手机并排对照 + 官方 iPad Pro 11"（高风险命令审批卡片）；第二行为官方 iPhone Duo 展开态（Star White 边框）+ 无框 Android 平板（多 Agent 设备管理页）。 |
| `../images/readme-orches-zh.webp` / `readme-orches-en.webp` | 无边框极简左右构图：左侧呈现双语大标题、简介与三栏协同要点（`@` 跨对话引用、跨设备分工与测试、CLI 与 MCP），右侧呈现官方 iPhone `@` 资源选择器浮层。 |

所有原始输入与 SHA-256 校验均保留在 `sources/` 与 `provenance.json` 中，复现不依赖外部仓库或本机路径。Apple 硬件外框（MacBook Pro (M5) 14" Space Black、iPhone 17 Black、iPad Pro (M5) 11" Space Black Landscape、iPhone Duo Star White Inner Open Landscape）源自 [Apple Design Resources](https://developer.apple.com/design/resources/)，仅作为包含真实产品界面的成品展示图提交，仓库不分发独立的原始 Apple 边框模板库。Caveat 字体及其 SIL Open Font License 保留在 `sources/`；Agent 单色标识取自本仓库 `web-v3/components/workbench/agent-marks.ts` 与既有 `sources/agents/`，名称与图形归各自权利人所有。

## 离线渲染

需要 Node.js ≥ 22.5、Chromium（macOS 自动识别 `/Applications/Google Chrome.app`，或通过 `CHROME_PATH` 指定）以及 `sharp` 或 `cwebp`。渲染阶段完全离线，屏蔽一切外网请求：

```bash
# 方式 1：使用本仓库已有的 web-v3 playwright-core + 系统 cwebp（无需额外安装）
node --experimental-strip-types docs/readme-artwork/render.ts

# 方式 2：在当前目录独立运行
cd docs/readme-artwork
corepack yarn install
corepack yarn render
```

输出直接写入 `docs/images/`。单张图为 1800 像素宽，正文以 `width="100%"` 显示，GitHub 浅色与深色主题共享同一深色画布。可查看被 Git 忽略的 `preview/` HTML，提交前请逐张核验视觉构图、留白与文件体积。
