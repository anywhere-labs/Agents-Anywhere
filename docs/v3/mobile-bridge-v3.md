# AA v3 移动端嵌入式 WebView 桥接协议（`aa.native/3`）

> 状态：**v3 跨端唯一协议真相** · 2026-12-11
> 适用端：`web-v3`（纯 Next.js 16 静态导出 `AA_MOBILE_EMBED=1`，输出 `web-v3/out-mobile/`）、`ios-v3`（`AAClientCore/Bridge/NativeWebBridge.swift` + `WKWebView`）、`android-v3`（`:core` + `WebViewAssetLoader` + `WebMessageListener` / `@JavascriptInterface`）。
> 取代旧版 `aa.render/2`（`docs/v3/mobile-bridge.md` 与 Vite `web-v3/embed/`）。

---

## 1. 定位与边界

- **单一状态主脑（原生持凭证，WebView 零网零私钥）**：
  - 所有账号 Access/Refresh Token、设备 X25519 私钥、TrustStore 公钥钉扎、`Noise_IK` E2E 握手、Commit-Reveal SAS 配对与 MeshCall 隧道池全部驻留在原生层（iOS `AAClientCore` + Keychain / Android `:core` + AndroidKeyStore）。
  - WebView **绝不持有真 Token、绝不碰 IndexedDB 私钥、绝不直连 WebSocket 或 Control Server**，静态资源运行在严格 CSP（`connect-src 'none'`）下；所有设备 RPC、控制面相对路径 HTTP 与原生浮层交互均经 `aa.native/3` 双向通道完成。
- **双通道设计**：
  - **通道一（高频推流与原生外壳同步）**：主题与安全区（`chrome.theme`）、语言（`chrome.locale`）、零白屏 SPA 路由切换（`chrome.route`）、声明式原生顶栏按钮（`chrome.actions` / `chrome.action_trigger`）、原始 **AAP v0.1** 对话流透传（`aap.*`）、终端双向帧与扩展键（`term.*`）、滚动状态（`scroll` / `scroll_state`）、触感与剪贴板（`haptic` / `copy`）、原生导航（`nav.*`）。
  - **通道二（受控传输代理与原生浮层接管）**：白名单 RPC 代理（`rpc.unary` / `rpc.stream.*`）、仅相对路径 HTTP 代理（`http.request` / `http.response`）以及全套原生浮层接管（`ui.confirm` / `ui.menu` / `ui.prompt` / `ui.toast` / `ui.image_viewer` / `ui.result`）。

---

## 2. 传输通道与自动探测

Web 端（`web-v3/lib/mobile-embed/bridge.ts`）按以下优先级自动探测宿主传输通道：

| 优先级 | 宿主平台 | Web → 原生 | 原生 → Web | 静态资源载体 |
| --- | --- | --- | --- | --- |
| 1 | **iOS (`WKWebView`)** | `window.webkit.messageHandlers.aa.postMessage(obj)`（原生 JS 对象，不二次 `JSON.stringify`） | `evaluateJavaScript("window.aa && window.aa.receive(<json>);")`（转义 `U+2028` / `U+2029`） | `WKURLSchemeHandler` 托管 `aa-app://app/`，入口 `aa-app://app/index.html` |
| 2 | **Android（首选：`WebMessageListener`）** | `window.AndroidAAWebMsg.postMessage(JSON.stringify(obj))`（`WebViewCompat.addWebMessageListener` 注册对象名 `AndroidAAWebMsg`） | `evaluateJavascript("window.aa && window.aa.receive(<json>);", null)`（主线程）或经 `JavaScriptReplyProxy` 触发 `window.AndroidAAWebMsg.onmessage`（支持 string / parsed object） | `WebViewAssetLoader`（见 §8 路径约束） |
| 3 | **Android（回退：`@JavascriptInterface`）** | `window.AndroidAA.postMessage(JSON.stringify(obj))`（`@JavascriptInterface` 注册对象名 `AndroidAA`） | `evaluateJavascript("window.aa && window.aa.receive(<json>);", null)`（主线程） | `WebViewAssetLoader` |
| 4 | **浏览器调试 Harness（`iframe`）** | `window.parent.postMessage(obj, "*")` | `window.postMessage(obj, "*")` 或直接调用 `window.aa.receive(obj)` | `next dev` `/embed` 或本地静态服务器 `out-mobile/` |

> [!NOTE]
> **Android 双通路兼容建议**：Android 宿主优先通过 `WebViewCompat.addWebMessageListener(webView, "AndroidAAWebMsg", allowedOrigins, listener)` 接入（避免 `@JavascriptInterface` 在旧 WebView 上的线程与序列化开销），同时可保留 `addJavascriptInterface(bridge, "AndroidAA")` 作为低版本回退；Web 端会自动探测并仅选用命中优先级最高的那一条，**不会重复发送**。

### 2.1 首帧注入脚本（零闪白约定）

宿主在页面首帧绘制前（iOS `WKUserScript(.atDocumentStart)` / Android `WebViewCompat.addDocumentStartJavaScript`）注入：
- `document.documentElement.classList.toggle("dark", isDark)` 与 `style.colorScheme`；
- `document.documentElement.dataset.mobileEmbed = "true"`；
- `window.aaNative = true`；
- 初始 `--aa-inset-top`、`--aa-inset-bottom`、`--aa-inset-left`、`--aa-inset-right`（单位 `px`）。

### 2.2 信封格式、握手与 16ms 合批

- **版本标记**：所有消息均携带 `"v": 3` 与 `"type": string`，字段名统一使用 `snake_case`，二进制字节流使用标准 Base64（`body_base64` / `data_base64`）。
- **`ready` 握手**：Web 端挂载 `window.aa = { receive }` 后立即发送 `ready`；原生层在收到 `ready` 前将所有出站消息缓存在 `BridgeOutboundQueue` 中，收到 `ready` 时一次性冲刷。
- **16ms 按帧合批**：收到 `ready` 后，原生层将约 16ms 窗口内的多条出站消息合批为单条 `batch` 信封（单条消息可直接发送不包 `batch`）：

```json
{
  "v": 3,
  "type": "batch",
  "messages": [
    { "v": 3, "type": "chrome.theme", "scheme": "dark", "insets": { "top": 98, "bottom": 84, "left": 0, "right": 0 }, "font_scale": 1.0, "reduce_motion": false, "high_contrast": false },
    { "v": 3, "type": "chrome.locale", "locale": "zh-CN" }
  ]
}
```

- Web 端 `window.aa.receive(msg)` 会忽略 `v !== 3` 的非法帧，递归展平 `type === "batch"`，并保证按顺序同步派发给订阅方。

---

## 3. 原生 → Web 消息清单

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `batch` | `messages: NativeToWebMessage[]` | 16ms 合批信封，Web 端按序展平处理 |
| `chrome.theme` | `scheme: "light" \| "dark"`, `insets: { top, bottom, left, right }`, `font_scale: number`, `reduce_motion: boolean`, `high_contrast: boolean`, `host_capabilities?: string[]` | 同步明暗主题、原生顶栏/底栏/键盘遮挡安全区（映射 `--aa-inset-*` px）、系统字体缩放、减弱动态效果、增强对比度，以及原生宿主支持的可选桥接能力（如 `["nav.open_route"]`，缺失时 Web 端对旧版原生壳优雅提示升级） |
| `chrome.locale` | `locale: "zh-CN" \| "en"` | 同步界面语言并更新 `<html lang>` |
| `chrome.route` | `kind: "chat" \| "device" \| "device_settings" \| "drive" \| "orches" \| "panel" \| "providers"`, `device_id?`, `session_id?`, `tab?`, `path?`, `slot_id?`, `terminal_id?`, `readonly?`, `encrypted?`, `paired?`, `me?`, `user_id?`, `is_shared?`, `shared_owner_name?`, `devices?`, `paired_device_ids?` | 无白屏 SPA 视图切换。`panel` 的 `tab` 支持 `"files" \| "diff" \| "terminal" \| "file" \| "subagent" \| "blank"`；`device` 的 `tab` 支持 `"overview" \| "conversations" \| "terminals" \| "files" \| "previews" \| "logs"`（`agents` 映射至 `overview`，`sessions` 映射至 `conversations`），`paired: false` 表示加密设备未配对；`drive` 的 `path` 为云盘路径（默认 `"/"`），也支持 `tab: "files" \| "transfers"`；`orches` 渲染移动端 Orches 引导与远程一键安装页，由原生侧下发全量 `devices` 与已配对加密设备 ID 列表 `paired_device_ids` |
| `chrome.action_trigger` | `action_id: string` | 用户点击原生液态玻璃顶栏按钮（由 Web 先前通过 `chrome.actions` 声明）时回发 |
| `aap.snapshot` | `device_id: string`, `session_id: string`, `snapshot: AapSnapshot` | 透传 `aap.v1.Sessions/watch` 原始 AAP v0.1 `Snapshot`；Web 经 `timeline-adapter.ts` 归约渲染 |
| `aap.event` | `device_id: string`, `session_id: string`, `event: AapWatchEvent` | 透传 `aap.v1.Sessions/watch` 原始 AAP v0.1 `WatchEvent`（`snapshot` / `session_upsert` / `load_upsert` / `turn_upsert` / `item_upsert` / `queued_upsert` / `interactions_upsert` / `slot_summary_upsert` / `slot_deleted` / `session_deleted`） |
| `aap.older` | `device_id: string`, `session_id: string`, `slice: TimelineSlice` | 回应 `aap.load_older` 的 AAP v0.1 `TimelineSlice`（含 `epoch`、`turns`、`has_more`） |
| `aap.cached` | `device_id: string`, `session_id: string`, `snapshot: AapSnapshot`, `stale: true` | 离线只读缓存快照；Web 展示离线横幅并禁用内联交互/向上翻页 |
| `scroll` | `to: "bottom" \| "top"` | 原生「回到底部」胶囊或状态栏回顶触发文档滚动 |
| `term.key` | `key: string`, `ctrl?: boolean`, `alt?: boolean`, `shift?: boolean` | 原生终端扩展键栏按键，Web 经 `lib/terminal/keys.ts` 映射为 VT 序列再经 `term.input` 发回 |
| `term.snapshot` / `term.output` / `term.control` / `term.rejected` / `term.exit` / `term.closed` | `terminal_id?: string`（或 `id?: string`）及对应 `TerminalOutputFrame` 字段；`term.closed` 含 `fatal?: boolean`, `snapshot_next?: boolean` | 终端双向流下行帧（`data` 为 base64 字节） |
| `rpc.unary.result` | `req_id: string`, `ok: boolean`, `data?: unknown`, `error_code?: string`, `error_message?: string` | 回应 `rpc.unary` |
| `rpc.stream.frame` | `stream_id: string`, `item: unknown` | 服务端流单条推送帧 |
| `rpc.stream.close` | `stream_id: string`, `error_code?: string`, `error_message?: string` | 服务端流结束（无 `error_code` 表示正常结束，否则以对应错误码终止） |
| `http.response` | `req_id: string`, `status: number`, `headers: Record<string, string>`, `body_base64: string`, `error?: string` | 回应 `http.request`；网络级错误时 `status: 0` 且填 `error` |
| `ui.result` | `req_id: string`, `result: object` | 回应 `ui.confirm` / `ui.menu` / `ui.prompt`，负载结构见 §5 |

---

## 4. Web → 原生消息清单

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `ready` | `version: string`, `protocol: "aa.native/3"`, `capabilities: string[]` | 握手就绪信号；原生收到后冲刷排队消息 |
| `scroll_state` | `at_bottom: boolean`, `distance: number` | 当前文档距底部像素与是否贴底，原生用于显隐「回到底部」玻璃胶囊 |
| `haptic` | `kind: "light" \| "medium" \| "selection" \| "success" \| "warning" \| "error"` | 触发原生触感反馈 |
| `copy` | `text: string` | 写入系统剪贴板并触发成功触感 |
| `chrome.actions` | `title?: string`, `subtitle?: string`, `actions: NativeBarAction[]` | 声明当前视图/子 Tab 需要的原生顶部导航栏标题与右上角液态玻璃按钮 |
| `aap.load_older` | `device_id: string`, `session_id: string`, `before_turn_seq?: number`, `epoch?: string` | 滚近顶部或点击加载更多时请求更早一页历史 |
| `aap.interact` | `device_id: string`, `session_id: string`, `interaction_id: string`, `action_id: string`, `input?: unknown` | 消息流内交互/审批卡片点击（与原生审批 Dock 等价） |
| `aap.open_slot` | `device_id: string`, `session_id: string`, `slot_id: string` | 点击子 Agent / 计划 / 清单 Slot 入口，通知原生打开辅助 Sheet |
| `nav.open_file` | `device_id: string`, `path: string`, `line?: number` | 打开设备文件（代码/文本进辅助 Panel Sheet；PDF/Office 由原生下载后调 iOS `QLPreviewController` / Android `Intent.ACTION_VIEW`） |
| `nav.download_file` | `device_id: string`, `path: string`, `filename?: string` | 通过原生设备隧道分段下载文件（10 MB 上限）并呼起系统分享/保存面板（替代移动端 WebView 中无效的 blob 锚点下载） |
| `nav.open_panel` | `tab: string`, `path?: string`, `slot_id?: string`, `terminal_id?: string` | 请求原生打开对话侧栏 Sheet 并定位到指定标签 |
| `nav.open_preview` | `url: string` | 打开端口预览 URL（iOS `SFSafariViewController` / Android Chrome Custom Tabs，隔离 `__Host-aa_preview` Cookie） |
| `nav.open_link` | `url: string` | 打开外部 http(s) 链接（系统浏览器容器） |
| `nav.open_drive` | `ref?: string`, `path?: string` | 跳转到原生云盘视图（`drive:/…` 引用传 `ref`，普通目录传 `path`；原生解析 `ref ?? path ?? "/"`） |
| `nav.open_session` | `device_id: string`, `session_id: string` | 从设备页打开指定会话，原生切换至对应对话视图 |
| `nav.open_new_session` | `device_id?: string`, `agent_id?: string`, `cwd?: string` | 从设备页或项目卡片唤起原生新建对话流程（可预填设备、Agent 与工作目录） |
| `nav.open_device_settings` | `device_id: string`, `section?: "general" \| "lan" \| "permissions" \| "encryption" \| "sharing" \| "hidden"` | 唤起原生设备设置 Sheet（可定位至常规/本地直连/权限/加密/分享/已隐藏分区） |
| `nav.pair_device` | `device_id: string` | 唤起原生端到端加密 SAS 配对流程 |
| `nav.open_route` | `kind: "device" \| "orches" \| "settings" \| "help"`, `device_id?: string`, `tab?: string`, `section?: string`, `slug?: string`, `canonical_url?: string` | 处理对话/文档中的 `aa://` 应用内导航链接（切换设备及标签、打开 Orches、唤起原生设置或帮助中心） |
| `ui.confirm` | `req_id: string`, `title: string`, `message?: string`, `confirm_label: string`, `cancel_label?: string`, `destructive: boolean` | 呼起原生确认弹窗（ActionSheet / AlertDialog） |
| `ui.menu` | `req_id: string`, `title?: string`, `options: NativeMenuOption[]` | 呼起原生上下文/三点菜单 |
| `ui.prompt` | `req_id: string`, `title: string`, `message?: string`, `placeholder?: string`, `initial_value?: string`, `confirm_label?: string` | 呼起原生单行文本输入弹窗（新建文件夹、重命名等） |
| `ui.toast` | `message: string`, `tone: "default" \| "success" \| "info" \| "warning" \| "error"` | 展示原生悬浮胶囊 Toast + 对应触感 |
| `ui.image_viewer` | `title?: string`, `data_base64?: string`, `path?: string`, `device_id?: string` | 唤起原生全屏图片查看器（支持捏合缩放、下拉关闭、分享保存） |
| `rpc.unary` | `req_id: string`, `device_id: string`, `service: string`, `method: string`, `payload: object` | 经原生设备隧道发起一元 RPC（受 7 服务白名单约束） |
| `rpc.stream.open` | `stream_id: string`, `device_id: string`, `service: string`, `method: string`, `payload: object` | 经原生设备隧道打开服务端流（日志流、预览流、Agent 状态流、Slot 流等） |
| `rpc.stream.cancel` | `stream_id: string` | 取消指定服务端流并释放原生 Task/Job |
| `http.request` | `req_id: string`, `method: string`, `path: string`, `headers: Record<string, string>`, `body_base64?: string` | 经原生 `ControlHTTPClient` 发起控制面相对路径请求（自动注入 Token 与 401 单飞刷新） |
| `term.attach` / `term.detach` / `term.input` / `term.resize` / `term.claim` / `term.release` | `terminal_id: string`, `device_id?: string` 及对应 `TerminalAttachRequest` / `TerminalInputFrame` 字段 | 终端双向流上行帧 |

---

## 5. 共享结构体与 `ui.result` 约定

### 5.1 `NativeBarAction` 与 `NativeMenuOption`

```ts
export interface NativeBarAction {
  id: string
  label: string
  /** 语义图标名（兼容 iOS SF Symbol，Android 侧按映射表转矢量图标） */
  symbol: string
  destructive?: boolean
  disabled?: boolean
}

export interface NativeMenuOption {
  id: string
  label: string
  symbol?: string
  destructive?: boolean
  disabled?: boolean
}
```

常用 `symbol` 约定（iOS 可直接用于 `UIImage(systemName:)`，Android 建立对应映射表）：
- `arrow.clockwise`（刷新）、`gearshape`（设备设置）、`folder.badge.plus`（新建文件夹）、`arrow.up.doc`（上传）、`terminal`（新建终端）、`plus`（新建标签/项）、`doc.on.doc`（复制）、`pencil`（重命名）、`folder`（移动/打开）、`arrow.down.circle`（下载）、`link`（复制链接/引用）、`trash`（删除）、`ellipsis.circle`（更多）。

### 5.2 `ui.result` 响应负载

- **`ui.confirm` 回包**：
  - 确认：`{ "confirmed": true }`
  - 取消：`{ "confirmed": false }`
- **`ui.menu` 回包**：
  - 选中：`{ "selected_id": "<option.id>" }`
  - 取消：`{ "selected_id": null }`
- **`ui.prompt` 回包**：
  - 提交：`{ "cancelled": false, "value": "<text>" }`
  - 取消：`{ "cancelled": true }`

---

## 6. 安全边界与错误码

### 6.1 RPC 白名单（双端强制校验）

`rpc.unary` 与 `rpc.stream.open` **仅放行以下 7 个设备业务服务**，Web 端与原生端均执行严格白名单校验：
1. `aap.v1.Agents`
2. `aap.v1.Sessions`
3. `aa.v3.Agents`
4. `aa.v3.Device`
5. `aa.v3.Terminals`
6. `aa.v3.Logs`
7. `aa.v3.Previews`

任何对 `aa.v3.Control`、`aa.v3.LocalAdmin`、`aa.v3.DeviceAdmin` 或未注册服务的调用一律返回 `error_code: "permission_denied"`。

### 6.2 HTTP 相对路径守卫

- `http.request.path` 必须以单个 `/` 开头，严禁 `//`、`http://`、`https://`、`..` 路径段及任意 ASCII 控制字符（`< 0x20` 或 `0x7F`）。
- 请求方法仅允许 `GET`、`POST`、`PUT`、`PATCH`、`DELETE`、`HEAD`。
- WebView 传入的 `Authorization`、`Host`、`Cookie` 请求头一律被忽略并由原生层接管。

### 6.3 错误码映射

`rpc.unary.result`（`ok: false`）与 `rpc.stream.close` 的 `error_code` 与 MeshCall / E2EE 配对错误码对齐：
- 标准 MeshCall 错误码：`invalid_argument`、`not_found`、`permission_denied`、`unauthenticated`、`unavailable`、`deadline_exceeded`、`resource_exhausted`、`method_not_found`、`cancelled`、`internal`。
- E2EE 防降级错误码：`e2e_not_paired`、`e2e_required_locally`、`device_pub_mismatch`、`e2e_handshake_failed`、`tunnel_revoked`（Web 端 `MobileTunnelAdapter` 自动还原为 `PairingError`）。

---

## 7. 消除「网页套壳感」的布局与样式契约

1. **文档级单滚动器**：`/embed` 根容器严禁使用 `h-dvh overflow-hidden` 锁死外层滚动，统一使用文档主滚动器，靠 `--aa-inset-top`、`--aa-inset-bottom`、`--aa-inset-left`、`--aa-inset-right` 避让原生液态玻璃顶栏与底部控件，保证 120Hz 原生弹性与 Scroll Edge 玻璃穿透。
2. **透明底色 + 系统字体**：`html[data-mobile-embed="true"]` 下 `html, body` 背景为 `transparent`，覆盖 `--font-sans` / `--font-display` 为系统字体（iOS `-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC"` / Android `Roboto, "Noto Sans CJK SC"`），不下载额外 WebFont。
3. **触摸去 Web 痕迹**：关闭 `-webkit-tap-highlight-color`、`-webkit-touch-callout`，非正文区域 `user-select: none`（对话正文、代码块、日志保留选中复制），在 `@media (hover: none)` 下避免 `:hover` 粘滞，表单输入强制 `font-size: max(16px, 1em)` 防止 iOS 自动放大视口。
4. **原生浮层接管**：`sonner` `toast` → `ui.toast`，`ConfirmDialog` → `ui.confirm`，右键及三点菜单 → `ui.menu`，简单重命名/新建文件夹 → `ui.prompt`，图片大图 → `ui.image_viewer`，外链/端口预览 → `nav.open_link` / `nav.open_preview`，PDF/Office → `nav.open_file`。

---

## 8. 静态包产物结构与原生托管约定

执行构建命令：

```bash
cd web-v3
AA_MOBILE_EMBED=1 corepack yarn mobile:build
```

脚本 `web-v3/scripts/export-mobile-embed.mjs` 从 Next.js 静态导出（`distDir: ".next-mobile"`）中**仅提取 `/embed` 及其依赖的 `_next/static/` 资源**（剔除 `/admin`、`/orches`、`QuickJS-WASM`、`Pi-Agent-Core` 等无关页面与字体子集）输出到 `web-v3/out-mobile/`：

```text
web-v3/out-mobile/
├── index.html          # /embed 静态入口页（自带 pathname 归一化，兼容从 /index.html 加载）
├── embed.html          # /embed 别名副本
├── embed.txt           # /embed RSC flight payload
├── embed/index.html    # /embed/ 目录入口别名
├── manifest.json       # 产物清单（协议版本、文件数、总字节数）
└── _next/static/       # 仅含 /embed 及 4 个懒加载视图（chat/panel/device/drive）引用的 JS/CSS 静态块
```

### 原生端托管要求

- **iOS (`StaticBundleSchemeHandler.swift`)**：
  - 将 `web-v3/out-mobile/` 拷入 App Bundle `WebBundle/`，以 `aa-app://app/` 托管，入口 `aa-app://app/index.html`。
  - CSP：`default-src 'self' aa-app:; img-src 'self' aa-app: data: blob:; font-src 'self' aa-app: data:; style-src 'self' aa-app: 'unsafe-inline'; script-src 'self' aa-app: 'unsafe-inline'; connect-src 'none';`（`BridgeMeshRpc` 不调用 Ajv `new Function`，无需 `'unsafe-eval'`）。
- **Android (`WebViewAssetLoader`)**：
  - 将 `web-v3/out-mobile/` 拷入 `app/src/main/assets/web-embed/`。
  - 推荐注册自定义 `PathHandler` 将根路径 `/` 直接映射到 `assets/web-embed/`（加载 `https://appassets.androidplatform.net/index.html`），确保 `/_next/static/...` 绝对路径零改造命中；若入口保持 `/assets/web-embed/index.html`，需同时将 `/_next/` 映射到 `assets/web-embed/_next/`。
