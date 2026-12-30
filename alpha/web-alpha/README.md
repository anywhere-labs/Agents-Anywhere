# Agents Anywhere v3 Web Workbench (`web-v3`)

Agents Anywhere v3 的新一代跨端工作台前端，基于 **Next.js 16 (App Router) + React 19 + TypeScript + Anywhere UI + MeshCall v0.5 (`meshcall/web`) + 第一方 AAP v0.1 (`@anywhere-labs/aap`) + Orches (`@earendil-works/pi-agent-core` / `@earendil-works/pi-ai`)** 构建。同一套源码同时以 **Web Standalone**（灰锁 `web_browser`）和 **Desktop 静态导出**（`AA_DESKTOP_EXPORT=1`，`app://aa/`，绿锁 `verified_app`）双形态运行。

## 快速运行

```bash
cd alpha/web-alpha
corepack yarn install
corepack yarn contracts:sync
# 指定 server-v3 控制面地址（通过 Next.js /api/control 代理转发，避免本地 CORS 问题）
AA_CONTROL_SERVER_URL=http://127.0.0.1:8787 corepack yarn dev
```

默认监听 `http://127.0.0.1:3001`。也可直接通过 `NEXT_PUBLIC_AA_CONTROL_URL` 指定浏览器直连的控制面 URL，或在 `/sign-in` 页面手动切换控制面地址。

## 已实现功能

- **桌面端离线支持与宿主桥接（`lib/platform/desktop.ts`）**：
  - 在 `desktop-v3`（Electron `app://aa/`）内运行时，支持直接通过本机 `LocalRouter`（`127.0.0.1` 普通隧道 `mtun_...`，免配对）访问本机全部 7 个业务服务，并支持在「设备设置 › 本地直连」开启同一 Wi-Fi / Tailscale 局域网端到端直连与严格单跳中转。
  - 「这台电脑」卡片（`components/desktop/this-computer.tsx`）：展示托管 / 附着外部 Connector / 锁冲突状态、RFC 8628 Device Flow 单点登录、首次上线显式无默认二选一（`encrypted` 端到端加密 vs `normal` 标准云端模式）、上线/离线切换、模式切换、MCP 开关与已配对客户端管理。
  - 全局 SAS 审批弹窗（`components/desktop/sas-approval-dialog.tsx`）：远端客户端请求配对时在 Desktop 内任意页面弹出，展示大号 8 位核对码 `XXXX-XXXX` 与同意/拒绝操作。
- **第一方 AAP v0.1 + 7 个 Connector 业务服务（`lib/aap/`、`lib/mesh/device-tunnel.ts`、`lib/mesh/tunnel/`、`lib/generated/`）**：
  - `aap.v1.Agents` + `aap.v1.Sessions`：经浏览器安全适配层 `connectAapWeb` 连接，支持多 Agent 复合会话 ID（`<agent_id>:<native_session_id>`）、首帧完整快照 + 整项幂等更新、向上翻页、审批/表单交互、排队/插话/分叉/撤回与上下文压缩。
  - Web 和桌面端新建对话时不传标题。首句只在本地预览，Agent 命名后列表和对话页同步更新。在工作设备的「Codex › 通用 › 自动生成对话标题」中可关闭自动命名。该选项默认开启，首轮完成后会额外调用一次当前模型，所有连接这台工作设备的客户端共用此设置。
  - `aa.v3.Agents`：设备级 19 款内置 Agent 自动发现、安装/更新、启用/禁用/重启、本地覆盖设置、自定义 Agent（`acp` / `aap`）、原生直连模型网关配置与订阅额度读取。
  - `aa.v3.Device`：设备信息与设置、持久化项目实体、会话置顶/排序/未读、对称 FS 浏览/读写、Git status/diff、附件直传与云盘密文中转。
  - `aa.v3.Terminals`：屏幕快照首帧 + `seq` 断线续传、单控制者多旁观者与触屏扩展键栏。
  - `aa.v3.Logs`：设备页「日志」页签（`components/workbench/device-logs-panel.tsx`），支持日志级别与来源筛选、历史翻页与实时跟踪。
  - `aa.v3.Previews`：设备页「预览」页签（`components/workbench/device-previews-panel.tsx`）与管理后台 `/admin/previews`，支持私密/公开端口预览开关与加密设备安全提示。
- **跨设备 Commit-Reveal SAS 配对与设备认领**：
  - 废除 `aa-pair://v1` 与 `Noise_IKpsk2`；改用 Commit-Reveal + 8 位 Crockford Base32 安全核对码（`XXXX-XXXX`，已通过 `contracts/aa-v3/sas-vectors.json` 全量跨语言向量校验），确认一致后直接建立 `Noise_IK_25519_AESGCM_SHA256` 双向认证隧道。
  - 顶层静态路由 `/claim` 支持 `?code=XXXX-XXXX` 预填与手输，清晰区分 `full`（Desktop 完整用户权限）与 `device`（CLI 设备业务权限）。
- **Orches 编排子产品与双工作台模式**：
  - 在普通对话中用 `@` 引用资源，或将设备上的对话加入群聊前，请先在这台设备上安装 Orches CLI。自有设备在线时可直接点「安装」，共享设备需要由拥有者安装。内置 Orches 助手可直接引用资源。
  - 群聊发给成员的通知在单聊中默认折叠。点群名可查看完整原文。
  - 独立路由 `/orches`（兼容 `/assistant`），经典模式下侧栏点击 Orches 向左翻页钻入，实验性 Orches 模式下点击设备向右翻页钻入，双向对称；`⌘J` / `Ctrl+J` 跳转到 `/orches`（再按一次返回原页面）。
  - 支持 Tokens Anywhere OAuth PKCE 托管 Key（Desktop 通过 `dev.agentsanywhere.desktop.v3://` Deep Link 回调）、BYOK 端侧加密同步、Cloud VFS 与 QuickJS-WASM 沙箱。
- **移动端嵌入包（`AA_MOBILE_EMBED=1` + `aa.native/3`）**：由纯 Next.js 16 静态导出生成 `out-mobile/`，复用于 iOS / Android 原生 WebView（`AA_MOBILE_EMBED=1 corepack yarn mobile:build`，协议见 [docs/v3/mobile-bridge-v3.md](../docs/v3/mobile-bridge-v3.md)）。历史 Vite 渲染包 `embed/`（`aa.render/2`）已废弃。

## 对话侧栏

- 新标签页显示当前计划、子代理、后台任务和这段对话改过的文件。点当前步骤查看完整计划，点后台任务查看输出。设备支持停止时，详情里会显示「停止」。对话空闲且有可预览的成果时，可直接打开成果。
- 在新标签页或文件列表按 `/` 查找文件，按 `Esc` 返回。文件搜索结果在同一行显示文件名和相对目录。文件树标注项目里的 Git 状态。
- 在「改动」页查看本次对话的编辑记录，或切到「工作区」分别查看已暂存、未暂存和未跟踪的文件。对话里的增删行数按编辑次数累计。打开文件后，点文件名可切换同一路径的比较范围。拉宽侧栏可并排对照，选中工作区的新行可跳到源文件。
- 浏览器支持网址、端口和本地 HTML。打开远程设备上尚未共享的端口前，需要先确认开启私密预览。查看本地 HTML 不会开启端口。在「预览」和「源码」之间切换会保留页面状态。
- HTML 在独立沙箱里显示。客户端只读取同目录中明确引用的普通样式、脚本、图片和字体文件，最多读取 24 次，每个资源不超过 1 MiB，内嵌资源预算为 6 MiB。依赖子目录、网络请求或动态加载的页面可能显示不全，可通过项目已有的开发服务器预览。
- 文件预览支持从上方的目录名返回文件夹。Markdown、SVG 和 HTML 可以切换预览与源码，JSON 和 CSV 可以切换结构或表格与源码。PDF 的打开和下载操作位于同一行。插件可以按文件类型注册 `file.viewer`，没有匹配项时使用内置查看器。

## 群聊协同

在侧边栏「群聊」旁点「+」新建群聊，也可以从单聊的更多菜单开始。添加 Agent 时，可以搜索在线云端设备上尚未加入本群的对话，或选择设备、Agent 和群内昵称来新建对话。所选对话使用同一项目时，会优先选中该项目。你也可以选「不选择项目」或新建项目。在通用设置中打开「在侧边栏二级页面中显示群聊」，即可单独浏览群列表。

- 群聊仅支持云端标准保护。使用同步加密 PIN、端到端加密设备或本地直连时，无法将对话加入群聊。
- 输入 `@` 后，可按群内昵称或成员标识查找成员。点击群头像打开成员面板，点击面板顶部群名进入群设置。群主可以邀请他人或指定组长。如果当前账号的邮箱与邀请不符，可切换账号后继续加入。受邀成员可以查看完整群历史，入群不会授予设备访问或审批权限。
- 有设备权限的成员可以在标签页中与 Agent 单聊，或在群消息中点「查看详情」，直接在输入栏上方处理审批。在成员标签页中打开文件、改动、子 Agent 或终端时，会转到完整单聊。私聊正文不会自动发到群里。确认转发后，所有群成员都能看到你转发的内容。
- 服务器支持交付物时，点按文件气泡即可打开交付物列表。可以按类型筛选、下载不超过 128 MB 的云盘文件、打开链接和复制分支名。旧服务器仍可正常使用群聊。

客户端根据 [群聊契约](../contracts/aa-chat-v1/README.md) 归并实时消息与历史记录。运行 `corepack yarn contracts:sync` 从 `../server-alpha/generated/aa-chat-v1.meshcall.json` 生成 `lib/generated/chat.ts`。在工作设备上直接读取和处理审批及单聊回复，群服务只收到确认转发的文本和来源回执 ID。

## Desktop 静态导出

[`desktop-v3`](../desktop-v3/README.md) 通过 `corepack yarn build:web` 调用本应用静态导出并打包到 `desktop-v3/build/web/`：

```bash
AA_DESKTOP_EXPORT=1 corepack yarn build   # 静态产物输出到 .next-desktop/，不影响 next dev
```

## 源码目录地图

| 目录 | 职责与边界 |
| --- | --- |
| `app/(workbench)/` & `app/embed/` | 工作台主路由（共享 `WorkbenchShell` 0ms 切换，含 `/sessions`、`/devices`、`/drive`、`/orches`、`/settings`）与移动端 `AA_MOBILE_EMBED=1` 嵌入页入口。 |
| `lib/mesh/` & `lib/mesh/tunnel/` | 控制面 MeshCall 客户端、`DeviceTunnelManager`、以及已抽离的隧道子模块（`types`、`lan-relay`、`mappers`、`sas-pairing`、`sessions-api`、`device-api`、`agents-api`）。 |
| `lib/aap/` & `lib/timeline/` | AAP v0.1 浏览器适配层（`web-client`、`timeline-adapter`、`interactions`、`parts`、`use-slot-watch`）与时间线状态/自动续页。 |
| `lib/state/` & `lib/workbench/` | 顶层工作台与 Orches 状态提供者（`workbench-provider`、`assistant-context`），以及跨设备侧栏分组、排序（Fractional Indexing）、`@` 引用、文件引用与统一 Diff 解析。 |
| `lib/mobile-embed/` & `components/mobile-embed/` | 移动端 `aa.native/3` 双向桥接协议、横向手势锁（`gesture-lock.ts`）与移动端专用嵌入视图（严格隔离于通用 `components/ui/*`）。 |
| `lib/assistant/` & `lib/providers/` | Orches 便携助手（KEK/DEK 加密、Cloud VFS、QuickJS-WASM 沙箱）与原生模型网关同步。 |
| `lib/notifications/` & `lib/attachments/` & `lib/drive/` | 实时通知策略与 15s 手动打断抑制、直连/云盘混合附件传输、云盘路径与预签名上传。 |
| `lib/platform/` & `lib/storage/` & `lib/generated/` | Desktop `window.aaDesktop` 桥接与静态导出路由参数、IndexedDB `aa-v3-vault` 与同步生成的强类型 MeshCall 客户端。 |
| `components/{workbench,conversation,terminal,drive,desktop,ui}/` | 工作台壳层、对话时间线/Composer、xterm.js 终端、云盘、桌面卡片与 Anywhere UI 基础原语。 |

## 注意事项

- 遵循仓库规范：**不提交 `yarn.lock`**、`.next*`、`out/` 与 `tsconfig.tsbuildinfo`。
- `lib/generated/*.ts` 由 `scripts/sync-contracts.mjs` 同步生成，禁止手工修改。
- 严格遵守 `AGENTS.md` 与 `tests/design-discipline.test.ts`（禁止在 TSX 中硬编码十六进制色值、保持 G2 圆角与 `en`/`zh-CN`/`pt-BR` i18n 键 100% 对齐）。

## 开发与验证命令

```bash
cd alpha/web-alpha
corepack yarn contracts:check
corepack yarn typecheck
corepack yarn lint
corepack yarn lint:arch
corepack yarn test
corepack yarn i18n:check
corepack yarn build
corepack yarn build:desktop
corepack yarn mobile:build
```

## 相关文档索引

- 全栈 v3 架构参考：[docs/zh-CN/architecture.md](../docs/zh-CN/architecture.md) · [English](../docs/en/architecture.md)
- 协议、RPC 与契约速查：[docs/zh-CN/protocols-and-contracts.md](../docs/zh-CN/protocols-and-contracts.md) · [contracts/aa-v3/](../contracts/aa-v3/README.md)
- Desktop 宿主说明：[desktop-v3/README.md](../desktop-v3/README.md)
- Connector 说明：[connector-v3/README.md](../connector-v3/README.md)
- Agent 协作与设计系统护栏：[AGENTS.md](./AGENTS.md)
