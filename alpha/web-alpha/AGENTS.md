# Web 工作台开发指南

同一份前端供浏览器、Electron 静态导出和移动端 WebView 使用。先确认改动面向哪些宿主，优先复用现有页面、组件、路由和交互。以下路径和命令均相对本目录。改界面前读 [Anywhere UI](.agents/skills/anywhere-ui/SKILL.md)。

## 功能放在哪里

| 任务 | 从这里开始 |
| --- | --- |
| 连接、拓扑、会话订阅和恢复 | [Kernel 服务](lib/kernel/services/)。会话级任务跟随 [session-runtime](lib/kernel/services/session-runtime.ts) 的生命周期，切换或卸载时释放订阅、计时器和旧请求。 |
| 隧道协议、配对、设备 RPC | [tunnel](lib/mesh/tunnel/) 下按领域拆分的 API 和映射。浏览器只用 `meshcall/web` 或 `meshcall/cordis/web`。 |
| 导航、侧栏、对话、右侧面板 | [工作台](components/workbench/) 与[对话组件](components/conversation/)。新增页面先看已有的返回路径和面板布局，保留侧栏折叠、宽度记忆与快捷键。 |
| 桌面专属能力、宿主差异 | [宿主插件](lib/plugins/) 通过 [Slot 类型](lib/plugins/slot-contracts.ts) 提供扩展。Desktop 专属界面从 [desktop-host-plugin](lib/plugins/desktop-host-plugin.tsx) 接入，外壳不反向导入插件视图。 |
| 移动端嵌入页面 | [mobile-embed](components/mobile-embed/) 和对应宿主插件。不引入桌面、Vault 或 Orches 的宿主依赖。 |

- Kernel 不反向依赖页面、组件、插件和 `lib/state/`。除 Provider 装配入口外，界面通过领域 Hook 和 Store 取数据，不直接引用 Cordis、`useWebKernel()` 或注册 Slot。Service 子类用 TypeScript `private`，避免 ES `#private`。见[架构测试](tests/architecture-guard.test.ts)。
- Slot 用于导航、整块面板、对话工具卡和跨宿主扩展。`*SlotProps` 最多 8 个字段，不透传 `render*` 回调。高频列表行直接用稳定的 props 和独立组件。局部订阅可参考 [scoped-store-context](lib/kernel/scoped-store-context.tsx)，流式增量合并可参考 [stream-coalescer](lib/kernel/stream-coalescer.ts)。

## 设计与宿主差异

- 用真实数据状态和已有组件看效果。右侧面板复用 [Dock](components/workbench/dock.tsx)，窄窗口检查覆盖、关闭、焦点和返回路径。手机优先沿用已有的底部面板。只要求预览时不要改正式导航。
- 复用主题变量、两级圆角（`superellipse(1.35)` 与 `round`）和现有中西文字体（HarmonyOS Sans SC 仅覆盖中日韩字符），不在 TSX 里硬编码颜色（页面主题色配置除外）。提示用 `text-xs`，常规控件用 `text-sm`，对话正文用 `text-reading`，手机输入框用 `text-base` 避免 iOS 聚焦放大。次要信息用弱化色，保留可读字号。
- [多语言资源](lib/locales/) 的键和占位符保持一致（当前为 `en`、`zh-CN`、`pt-BR`）。权限和额度写成用户能理解的说明，不显示原始字段名。语言切换只放在「设置 › 通用」。侧栏品牌字不加悬停效果，移动端的侧栏按钮保留独立入口。界面改动检查深浅色、长文本、空状态和失败恢复。
- **WebView 专用修正**只放在 `components/mobile-embed/` 或 `app/globals.css` 的 `html[data-mobile-embed="true"]` 作用域，禁止写入 `components/ui/`。涉及键盘、安全区、滚动和嵌套面板时，按同通道 Android 指南验证多版本 WebView，报告实测设备、内核版本和缺口，并回看桌面与浏览器。
- Desktop 静态导出不能依赖服务端路由、中间件、Server Actions、`headers()` 或 `cookies()`。动态路由由布局的 `generateStaticParams` 返回 `exportPlaceholderParams`，配合 `PathKeyed` 和 `useRouteParams`。验证直接打开、刷新和切换会话。

## 身份与数据保护

Web 支持本地账号和 OAuth/OIDC 客户端登录，勿添加身份提供方管理功能。浏览器的加密设备显示灰锁（`web_browser`），仅已验证的桌面应用显示绿锁（`verified_app`），按[宿主判断](lib/platform/desktop.ts)处理。已要求端到端加密的设备不能退回明文。同步口令较短时给出提示，不新增长度限制。

## 验证

首次在本目录运行 `corepack yarn install`。服务契约变动后先用 `corepack yarn contracts:sync` 同步生成物。

```bash
corepack yarn test
corepack yarn typecheck
corepack yarn lint:arch
corepack yarn contracts:check
corepack yarn changelog:check
```

根据宿主验证产物。浏览器用 `corepack yarn build`，桌面用 `AA_DESKTOP_EXPORT=1 corepack yarn build`，移动端用 `AA_MOBILE_EMBED=1 corepack yarn mobile:build`。涉及交互时在对应宿主打开实际页面，静态导出成功只证明构建通过。

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
