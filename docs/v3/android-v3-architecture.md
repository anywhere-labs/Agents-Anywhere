# Agents Anywhere v3 Android 客户端架构设计方案

> 状态：**架构定稿（M0 落地中）** · 2026-12-10
> 目标目录：仓库根目录新建独立 `android-v3/`（与 `ios-v3/`、`connector-v3/`、`server-v3/`、`web-v3/`、`desktop-v3/` 对齐，保留 `android/` 供 v2 维护）。
> 上游基线：`connector-v3`（AAP v0.1 + 7 业务服务 + Commit-Reveal SAS）、`server-v3`（Control + Push + Drive + Previews）、`web-v3`、`meshcall-jvm` v0.5.1、iOS 架构蓝图 [`docs/v3/ios-v3-architecture.md`](ios-v3-architecture.md)。

---

## 1. 设计目标与核心原则

1. **一眼看不出来是网页套出来的 App，且 Android 与 iOS 保持高度一致**：
   - 完整保留并升级 `feat/ios+apk+fe/v3-poc` 分支中专门为 Android 打磨的 **Liquid Glass 液态玻璃设计系统**与**卡片式左侧滑抽屉**（`design/Glass.kt`、`AATokens.kt`、`AAIcons.kt`、`AATheme.kt`、`AAShapes.kt`、`Sheet.kt`、`Menu.kt`、`Switch.kt`、`ui/SidebarDrawer.kt`、`ui/Composer.kt`、`ui/ApprovalDock.kt`、`ui/Root.kt`）：通过 `io.github.kyant0:backdrop`（硬件层 WebView 采样 + vibrancy + 动态模糊半径 + Android 13+ 透镜折射 + iOS 测量高光与外缘阴影）及 `io.github.kyant0:shapes`（连续曲率圆角）在 Android 上还原与 iOS 26 Liquid Glass 一致的视觉层次，同时在 Android 11 及以下、省电模式、高对比度或关闭玻璃开关时自动优雅降级为不透明语义色面。
   - **所有页面统一使用原生顶部液态玻璃导航栏**：无论是对话页、对话侧栏 Sheet，还是直接用 WebView 承载的**设备页、云盘页、长尾功能页**，顶部的菜单/返回钮、标题、状态/绿锁及右上角操作按钮**一律由原生 Jetpack Compose 液态玻璃组件渲染**（通过 `chrome.actions` 协议动态绑定），WebView 内容平滑滚过玻璃顶栏下方，绝不在页面内出现第二套 Web 顶栏。
   - **高频交互与安全/入口页全原生，重内容与长尾功能页复用本地 `web-v3`**：左侧滑菜单、设置、登录、Commit-Reveal 8 位 SAS 配对、新建对话 Sheet、顶栏、输入框 Composer、审批 Dock、回到底部胶囊、终端原生扩展键栏全部使用 Jetpack Compose 原生组件；对话消息流、对话侧栏内容、设备详情页、云盘页直接复用本地打包的 `web-v3` 嵌入静态包（`AA_MOBILE_EMBED=1`）。
2. **与 iOS v3、`web-v3` 视觉、信息架构和共享契约 100% 对齐**：
   - 原生左侧滑菜单与控件严格映射 `web-v3`（anywhere-ui）与 iOS v3 的语义色板、设备色标圆点、绿锁标识、连续圆角、字号层级、`设备 → 项目 (cwd) → 对话` 结构、置顶与 `recent`/`manual` 排序、中英双语，并保留 `tools/compare.sh` 与 `stress/` 压测工具用于同 iOS 逐屏像素对照与帧率核验。
3. **安全底座 100% 锁定在原生 Kotlin + Android Keystore（真绿锁 `verified_app`）**：
   - 账号 Refresh Token、客户端静态 X25519 私钥、TrustStore 设备公钥钉扎全部经 **Android Keystore AES-256-GCM**（独立 IV + key AAD 绑定、`allowBackup="false"`）加密落盘，**私钥与敏感凭证绝不进入 JS / WebView**。
   - 所有端到端加密（`Noise_IK_25519_AESGCM_SHA256`）握手、防降级守卫与 Commit-Reveal 8 位 Crockford Base32 SAS 核对码计算均由纯 Kotlin `:core` 模块执行。
   - 彻底废弃旧版 `aa-pair://v1` 二维码、`Noise_IKpsk2` 及相机扫码依赖（不再引入 CameraX / ML Kit 与 `CAMERA` 权限）。
4. **单连接复用、零重复胶水**：
   - 原生 `:core` 持有唯一一份 `ControlPlaneClient` 与 `DeviceTunnelPool`；原生控件与内嵌 WebView 共享同一条设备隧道与认证态，通过与 iOS 完全一致的 **`aa.native/3`**「高频推流 + 受控通用 RPC/HTTP 代理 + 原生浮层接管」协议桥接。
5. **本期范围边界（与 iOS v3 一致）**：
   - **包含**：核心远程操控闭环（Local + OIDC Custom Tabs 登录、侧滑抽屉/设备/项目/会话、Commit-Reveal 8 位 SAS 配对、对话+审批+附件、终端+原生扩展键栏）、原生推送（JPush 极光推送 + `/push/config` 检测 + 深链直达）、设备页（概览/Agent 开关与 11 个 Agent 本地设置/Provider/用量/日志/端口预览/安全）、对话侧栏 Sheet（文件树/代码与 Markdown 与图片预览/PDF 系统 Intent 预览/Git Diff/xterm 终端/Slot）、云盘页（WebView 复用 + 原生上传下载）。
   - **本期不包含**：Orches 编排工作区（保持路由与侧栏入口隐藏，架构天然预留）。

---

## 2. 总体分层架构

```mermaid
flowchart TB
  subgraph NativeUI["原生表现层 (Jetpack Compose + Kyant Backdrop Liquid Glass, minSdk 29 / compileSdk 37)"]
    Shell["SidebarDrawer & Root<br/>卡片式左边缘滑开抽屉 (对齐 iOS 阴影/圆角/手势参数)"]
    Sidebar["原生左侧滑菜单 Sidebar<br/>搜索 / 新建对话 / 置顶 / 设备色标+绿锁 / 项目→对话 / recent|manual / 云盘与设置入口"]
    Chrome["原生高频控件层 (叠在 WebView 上方的兄弟层)<br/>液态玻璃顶栏 / Composer (附件+胶囊+排队/插话+停止) / ApprovalDock / 终端扩展键栏 / 回到底部胶囊"]
    NativePages["原生页面 & Sheet & 浮层接管<br/>登录 (Local+OIDC Custom Tabs) / SAS 8位配对 / 新建对话 / 设置 / 原生确认/菜单/输入/Toast/大图查看器"]
  end

  subgraph WebPool["双 Android System WebView 池 (纯 Next.js AA_MOBILE_EMBED=1 静态导出包 /embed)"]
    MainWV["主 WebView (常驻复用, 硬件层供 Backdrop 采样)<br/>SPA 内部 chrome.route 切换零白屏: 对话流 / 设备页 / 云盘页"]
    SheetWV["辅助 Sheet WebView (懒创建 + 关闭后无活跃终端定时回收)<br/>对话侧栏 & 复杂表单全高 Sheet: 文件树 / 预览 / Git Diff / xterm 终端 / Slot / Agent 设置"]
    CustomTabs["Chrome Custom Tabs & 系统 Intent<br/>OIDC 登录 / 端口预览隔离页 (__Host-aa_preview) / 外链 / PDF&Office 预览分享"]
  end

  subgraph Bridge["NativeWebBridge (共享协议 aa.native/3, 与 iOS 字节级对齐)"]
    StreamCh["高频推流通道 (16ms 合批, window.aa.receive)<br/>AAP watch 原始帧 / Terminal attach / Theme & Insets / Route / chrome.action_trigger"]
    ProxyCh["受控传输代理通道 (WebMessageListener 优先 + AndroidAA 回退, 白名单校验)<br/>rpc.unary / rpc.stream / http.request (仅相对路径) / ui.* / nav.open_sheet / chrome.actions"]
    Assets["WebViewAssetLoader (首帧 HTML 流动态注入主题/insets 零闪白)<br/>https://appassets.androidplatform.net/ → assets/web-embed/ (严格 CSP)"]
  end

  subgraph Core["Gradle 纯 Kotlin 模块 :core (可在 JVM 直接 ./gradlew :core:test)"]
    Auth["AuthSession & ControlHttpClient<br/>Local / OIDC / 单飞 Refresh / 相对路径代理"]
    Gen["Generated Kotlin Clients<br/>meshcall generate --language kotlin (6 个服务)"]
    Control["ControlPlaneClient (aa.v3.Control)<br/>watch_devices / list_sessions / open_tunnel / SAS 中转"]
    Pool["DeviceTunnelPool (meshcall-jvm v0.5.1)<br/>普通隧道 + Noise_IK E2E 隧道 + 严格防降级"]
    AAPMeta["轻量 AAP v0.1 客户端与元数据模型<br/>Session / Interaction / Selection / Queued / Load (正文 RawJson 透传)"]
    Sec["Security<br/>SecureStore 接口 / TrustStore / Commit-Reveal 8 位 SAS"]
    Merge["SessionMerge<br/>多设备合并与排序 (对齐 contracts/aa-v3/session-merge-vectors.json)"]
    Cache["LocalCache<br/>设备/会话列表 + 最近对话原始 AAP 快照 (离线只读)"]
    Push["PushCoordinator<br/>GET /push/config + JPushTransport 抽象 + 深链解析"]
    BridgeProto["BridgeProtocol (aa.native/3)<br/>编解码 / 16ms 合批 Outbox / RPC 白名单 / 相对路径校验"]
  end

  subgraph AndroidInfra["Android 平台适配 (:app/data & :app/push)"]
    Keystore["KeystoreSecureStore (AndroidKeyStore AES-256-GCM, 绝不进 JS)"]
    FileCache["FileCacheStore (应用私有目录原子落盘)"]
    JPush["JPushAdapter (极光 SDK 绑定 + aa_alerts / aa_activity 渠道)"]
  end

  subgraph Cloud["AA v3 后端与工作设备"]
    Server["server-v3 (HTTP + aa.v3.Control + Push + Drive)"]
    Router["云端边缘 Router (meshcall-jvm 0.5.1 自动故障转移)"]
    Conn["connector-v3 (7 业务服务: AAP + Agents/Device/Terminals/Logs/Previews)"]
  end

  Shell --- Sidebar
  Shell --- Chrome
  Shell --- MainWV
  Chrome -.->|"打开对话侧栏"| SheetWV
  Chrome -.->|"打开端口预览/外链/PDF"| CustomTabs
  NativePages --> Core
  Sidebar --> Core
  Chrome --> Core

  MainWV <--> Bridge
  SheetWV <--> Bridge
  Bridge <--> Core
  Core --- AndroidInfra

  Auth <--> Server
  Push <--> Server
  Control <--> Router
  Pool <--> Router
  Router <--> Server
  Router <-->|"普通 / Noise_IK E2E"| Conn
```

---

## 3. 三层页面形态与视觉对齐规范（100% 镜像 iOS v3）

### 3.1 页面与控件归属矩阵

| 层级 | 模块 / 页面 | 原生部分（Jetpack Compose + Liquid Glass） | WebView 部分（本地打包 `web-v3`） |
| --- | --- | --- | --- |
| **一层：全原生简洁/安全/入口页** | **左侧滑抽屉菜单**（`SidebarDrawer` + `Sidebar`） | 完整复用 `v3poc/android` 卡片侧滑手势、圆角与阴影（对齐 iOS 实测参数）；信息架构对齐 iOS 与 `web-v3`：搜索、新建对话、置顶、设备列表（8 色语义圆点 + 绿锁）、项目→对话、`recent`/`manual` 排序、云盘入口、设置入口 | 无 |
| | **设置 / 登录 / SAS 配对 / 新建对话** | 全原生 Compose 页面/Sheet：Local + OIDC Chrome Custom Tabs、大号 `XXXX-XXXX` Commit-Reveal SAS 配对页、选设备/Agent/项目新建对话 Sheet、账号/外观/玻璃模糊度/语言/推送/已配对设备/缓存清理设置页 | 无 |
| **二层：原生交互壳 + WebView 桥接页** | **对话页**（`ConversationPage`） | 原生液态玻璃顶栏（抽屉钮、标题、状态/绿锁、右侧栏钮、更多菜单）；底层全屏铺满硬件层 WebView（`layerBackdrop` 供液态玻璃采样）；底部原生兄弟层叠加 **审批 Dock**（固定在输入框上方）、原生 **输入框 Composer**（附件/相册、模型/推理/权限胶囊、排队/长按插话、停止）、**回到底部玻璃胶囊**，随 `imePadding()` 顺滑联动 | 全屏铺满的主 `WebView`（`WebViewAssetLoader`），渲染流式对话线程（AAP v0.1 → `timeline-adapter` → Markdown/Shiki/思考/工具/Diff/附件卡片/Slot 入口） |
| | **对话侧栏 / 复杂表单全高 Sheet**（`ConversationPanelSheet`） | 原生液态玻璃 Sheet 外壳（内层走实色不叠双层模糊）+ 原生顶栏（标题、标签切换、关闭钮）+ **终端原生扩展键栏**（Esc/Tab/Ctrl 锁存/方向键/控制权胶囊）；PDF/Office 下载到私有缓存后经 `FileProvider` 调系统 `Intent.ACTION_VIEW` 预览/分享 | 辅助 `WebView`（**懒创建 + 关闭后无活跃终端则定时回收**，控制中端机内存），直接渲染 `web-v3` 侧栏组件（文件树、代码/Markdown/HTML/图片预览、Git Status & Diff、xterm.js 终端、Slot）以及 11 个 Agent 复杂配置表单 / 云盘目录移动选择器等复杂子视图（杜绝 WebView 里弹居中小网页弹窗） |
| **三层：通用 WebView 功能页 + 原生液态玻璃顶栏** | **设备详情页**（`EmbeddedWebPage`） | 原生顶部液态玻璃导航栏（抽屉/返回钮、设备名 + 在线色点/绿锁、右上角原生玻璃操作钮：通过 `chrome.actions` 动态声明绑定） | 复用主 `WebView` 直接加载 `web-v3` `/embed/device`（隐藏 Web 顶栏与抽屉）：概览、Agent 开关与全部 11 个 Agent 本地设置/Provider/用量、日志流、端口预览列表、安全管理 |
| | **云盘页 / 其他长尾功能页**（同 `EmbeddedWebPage`） | 原生顶部液态玻璃导航栏（菜单/返回钮、页面标题/路径、右上角原生玻璃操作钮如「新建文件夹」「上传」）；上传/下载调用系统文件选择器与 OkHttp 流式直传 | 复用主 `WebView` 直接加载 `web-v3` `/embed/drive` 等主体；端口预览与外链打开走 **Chrome Custom Tabs**（保障 `__Host-aa_preview` Cookie 隔离与 HMR） |

### 3.2 消除「网页套壳感」的 8 项精修铁律（与 iOS 对齐）

1. **零白屏、零闪底、零首帧闪烁**：
   - `WebView.setBackgroundColor(Color.TRANSPARENT)` + `LAYER_TYPE_HARDWARE` + `offscreenPreRaster = true`，背景完全承接 Compose `AA.colors.background`；
   - 通过 `WebViewAssetLoader` 拦截 `/embed` HTML 响应流，在 `<head>` 首行直接动态注入当前亮/暗色类名、`--aa-inset-top/bottom` 与 `window.aaNative = true`（比仅靠 `DOCUMENT_START_SCRIPT` 兼容更老的 Android System WebView，全版本零闪白）；
   - 对话页 / 设备页 / 云盘页切换一律走 SPA 内部 `chrome.route`，绝不重载网页。
2. **单滚动器原生阻尼、液态玻璃穿透与内存节制**：
   - 嵌入态 WebView 严禁嵌套全屏 `overflow-y: auto` 滚动盒，统一走文档主滚动器；
   - 主 WebView 通过 `layerBackdrop` 录制硬件层供上方液态玻璃顶栏、审批区、Composer 实时模糊与折射采样，内容通过 `--aa-inset-top` / `--aa-inset-bottom` 避让，绝不缩小 WebView 视口裁切玻璃穿透；
   - 辅助 `SheetWV` 采用**懒加载 + 关闭后无活跃终端定时回收（默认 45 秒）**，且 Sheet 内部关闭 `LocalWebBackdrop` 走语义实色，防止中端 Android 机双 WebView 触发 LMKD 杀渲染进程。
3. **一切浮层归原生（简单浮层走原生组件、复杂表单走原生全高 Sheet）**：
   - 简单浮层（确认弹窗、三点菜单、单行输入、Toast、图片大图）经 `ui.confirm` / `ui.menu` / `ui.prompt` / `ui.toast` / `ui.image_viewer` 桥接给原生 Jetpack Compose 液态玻璃组件；
   - 复杂多字段表单（11 个 Agent 本地设置、添加/安装 Agent、云盘目录移动选择器）经 `nav.open_sheet` 交给原生全高液态玻璃 `AASheet` 承载对应 Web 子视图（带原生顶栏与关闭钮），彻底杜绝 WebView 里弹网页居中小弹窗的套壳感；
   - 同时在 `WebChromeClient` 兜底拦截 `onJsAlert` / `onJsConfirm` / `onJsPrompt`，杜绝系统丑陋 JS 对话框。
4. **字体、色阶与亮暗主题像素级对齐**：
   - 严格对齐 `AATokens.kt` 与 `web-v3` 语义色板；同步系统 `fontScale`、深浅色模式、`reduce_motion`（系统动画时长缩放为 0）与高对比度模式。
5. **清除一切 Web 触摸露馅痕迹**：
   - 注入 `-webkit-tap-highlight-color: transparent`、`-webkit-touch-callout: none`；
   - 非文本区域严格 `user-select: none`，仅对话正文、代码块、日志允许选择复制；屏蔽触摸屏 `:hover` 粘滞与非预期双指缩放（`setSupportZoom(false)`）。
6. **手势所有权隔离 + 全链路原生触感**：
   - 复用 `v3poc/android` 的 `SidebarDrawer` 边缘手势隔离机制，确保 WebView 内代码块/表格/Diff 横向滚动与左侧滑抽屉 100% 零打架；
   - 关键交互经 `haptic` 映射 `HapticFeedbackConstants`（selection / light / success / warning / error）。
7. **表单键盘防放大与原生化**：
   - 聊天主输入 100% 原生 Compose Composer；WebView 功能页 `<input>` / `<textarea>` 强制 `font-size >= 16px`，简单输入优先走 `ui.prompt`。
8. **媒体、文档与外链走系统级原生容器**：
   - PDF / Office 文档下载到私有缓存后通过 `FileProvider` + `Intent.ACTION_VIEW` / `ACTION_SEND` 预览或分享；
   - 端口预览与外链一律走 Chrome Custom Tabs，App 内部 WebView 在 `shouldOverrideUrlLoading` 中严禁跳离本地静态 origin。

---

## 4. 共享桥接协议：`aa.native/3`（Android ↔ iOS 字节级一致）

与 iOS 完全共享同一套 **纯 Next.js 移动端静态导出包**（`AA_MOBILE_EMBED=1`，`output: "export"`，单静态路由 `/embed` + `next/dynamic` 按视图拆 chunk，无 Vite 第二套构建工具，彻底淘汰旧 `web-v3/embed`）与 `aa.native/3` JSON 信令格式（`v: 3`、16ms 按帧合批 `batch`、`ready` 握手前排队，字段名与 `ios-v3` `NativeWebBridge.swift` 及 `docs/v3/mobile-bridge-v3.md` 字节级一致）。

### 4.1 平台载体映射（Android vs iOS）

| 能力 | iOS (`ios-v3`) | Android (`android-v3`) |
| --- | --- | --- |
| 本地静态资源托管 | `WKURLSchemeHandler` (`aa-app://app/`) | `WebViewAssetLoader`（根路径 `/` → `assets/web-embed/`，入口 `https://appassets.androidplatform.net/index.html`） |
| 首帧注入脚本 | `WKUserScript(.atDocumentStart)` | `WebViewAssetLoader` 拦截 HTML 响应流首行注入 `data-mobile-embed="true"`、`colorScheme`、`--aa-inset-*`（全版本 WebView 零闪白） |
| Web → 原生通道 | `window.webkit.messageHandlers.aa.postMessage(obj)` | 优先 `WebViewCompat.addWebMessageListener("AndroidAAWebMsg", setOf(ORIGIN))`；旧版 WebView 回退 `@JavascriptInterface window.AndroidAA.postMessage(JSON.stringify(obj))` |
| 原生 → Web 通道 | `evaluateJavaScript("window.aa && window.aa.receive(<json>);")` | `evaluateJavascript("window.aa && window.aa.receive(<json>);", null)`（强制主线程投递，转义 `\u2028`/`\u2029`） |
| 崩溃自愈 | `webViewWebContentProcessDidTerminate` | `WebViewClient.onRenderProcessGone`（重建 WebView 并由原生重推当前路由与快照） |

### 4.2 通道一（高频推流与原生外壳）与通道二（受控通用代理）

消息类型与字段语义与 [`ios-v3-architecture.md §4.2`](ios-v3-architecture.md) 100% 一致：
- **高频推流**：`chrome.theme` / `chrome.locale` / `chrome.route` / `chrome.actions` / `chrome.action_trigger`、`aap.snapshot` / `aap.event` / `aap.older` / `aap.cached` / `aap.load_older` / `aap.interact` / `aap.open_slot`、`term.*`、`scroll` / `scroll_state`、`ready` / `haptic` / `copy`、`nav.open_file` / `nav.open_panel` / `nav.open_preview` / `nav.open_link` / `nav.open_drive`。
- **受控通用代理**：
  - `rpc.unary` / `rpc.unary.result`、`rpc.stream.open` / `rpc.stream.frame` / `rpc.stream.close` / `rpc.stream.cancel`：严格白名单校验，**仅允许 7 个设备业务服务**（`aap.v1.Agents`、`aap.v1.Sessions`、`aa.v3.Agents`、`aa.v3.Device`、`aa.v3.Terminals`、`aa.v3.Logs`、`aa.v3.Previews`），拒绝 `aa.v3.LocalAdmin`、`aa.v3.DeviceAdmin`、`aa.v3.Control` 或任意未注册服务；
  - `http.request` / `http.response`：**严格仅允许以 `/` 开头的相对路径**（拒绝 `http://`、`https://`、`//`、`..` 路径穿越或含控制字符路径），由原生 `ControlHttpClient` 拼接当前 `serverUrl` 并注入 Access Token + 401 单飞刷新；
  - `ui.confirm` / `ui.menu` / `ui.prompt` / `ui.toast` / `ui.image_viewer`：原生浮层接管与异步回调；
  - `file.pick` / `file.upload_drive` / `file.download`：原生文件/媒体选择器 + OkHttp 预签名直传（支持加密设备一次性 256-bit `file_key` 加密）。

---

## 5. `:core` 核心模块与关键协议设计

`:core` 是纯 Kotlin JVM 模块（无 Android Framework 依赖，Java 17 编译，可直接在宿主机执行 `./gradlew :core:test`）：

### 5.1 契约驱动的 Kotlin 代码生成

- 依赖 `io.github.t4wefan:meshcall:0.5.1`（通过 `settings.gradle.kts` 的 `includeBuild("../../meshcall/meshcall-jvm")` 接入，同时支持 `MESHCALL_JVM_DIR` / `local.properties` / `mavenLocal()` 回退）。
- 生成脚本 `android-v3/scripts/sync-contracts.sh`（支持 `--check` 供 CI 校验漂移），调用 `meshcall generate --language kotlin --package-name dev.agentsanywhere.v3.core.generated --single-file` 生成 6 个强类型客户端（禁止手改）：
  - `server-v3/generated/aa-v3-control.meshcall.json` → `ControlClient.kt`（`aa.v3.Control`）
  - `connector-v3/generated/aa-v3-connector.meshcall.json` → `DeviceClient.kt`、`AgentsClient.kt`、`TerminalsClient.kt`、`LogsClient.kt`、`PreviewsClient.kt`
- **第一方 AAP v0.1（`aap.v1.Agents` + `aap.v1.Sessions`）**：
  - `AapClient.kt` 通过 `MeshCallRpc` 调用 `aap.v1.Agents` 与 `aap.v1.Sessions`（所有调用均带 `instance = deviceId`，`send` / `create` 自动附加幂等键 `client_msg_id` / `client_request_id`）；
  - `watchRaw(...)` 产出原始 `JsonElement` 帧（直接按 16ms 合批透传给 WebView 的 `timeline-adapter.ts`），同时在 Kotlin 侧轻量解码元数据（`AapSession`、`AapInteraction`、`AapSelection`、`AapQueuedMessage`、`AapLoadState`、`AapSlotSummary`）驱动原生侧栏、审批 Dock 与 Composer。

### 5.2 认证、OIDC 与多服务器管理

- `ControlHttpClient` 与 `AuthSession`（基于 Kotlin Coroutines `Mutex` 实现单飞刷新）：
  1. `GET /auth/config` 探测 `auth_mode`（`local` | `oidc`）和 OAuth 配置；
  2. `local` 模式调用 `POST /auth/login`（带持久化 `client_id` 与 `client_platform = "android"`）；
  3. `oidc` 模式调用 `GET /auth/oauth/start?redirect_uri=agents-anywhere://auth/callback`，App 拉起 Chrome Custom Tabs 完成授权，回调捕获后调 `POST /auth/oauth/callback`（带 `client_platform = "android"`）换取双 Token；
  4. `access_token` 仅存内存，`refresh_token` 与 `client_id` 按 `server_url` 隔离存于 `KeystoreSecureStore`；
  5. 仅在服务端明确返回 401/吊销时退回登录态，网络超时或 5xx 抖动绝不误踢下线。

### 5.3 E2EE 绿锁与 Commit-Reveal 8 位 SAS 配对

严格实现 [`next-architecture-proposal.md §1.9`](next-architecture-proposal.md) 并通过 `contracts/aa-v3/sas-vectors.json` 全部跨语言测试向量：
- `SasCrypto`：
  - `uint32be(utf8_byte_len) || utf8_bytes` 变长字段帧编码 + 32 字节定长原始公钥/随机数拼接；
  - `computeCommit`（domain tag `"aa-v3/sas/commit"`）返回 32 字节 SHA-256 及无填充 base64url；
  - `computeSasCode`（domain tag `"aa-v3/sas/code"`）取前 40 bit 编码为 8 位 Crockford Base32 `XXXX-XXXX`（含大小写与 `O→0`、`I/L→1` 归一化）。
- `SasPairingCoordinator`：
  - Stage 1：`pairing_start` 发送承诺，本地暂存单次 `nonce_c`（不外发）；
  - Stages 2–4：轮询 `pairing_status`，收到 `pending_reveal` 后校验 `d_pub` 格式与防篡改（若本地已钉扎不同公钥立报 `device_pub_mismatch`），执行单次 `pairing_reveal(nonce_c)` 并本地计算 `XXXX-XXXX` 核对码与公钥指纹；
  - Stages 5–6：仅当用户明确点击「核对一致」后写入 `TrustStore`（`requireE2ee = true`、`trustTier = "verified_app"`），并发起 `Noise_IK_25519_AESGCM_SHA256` 握手验证 `Device/info`；若握手失败自动回滚 `TrustStore`。
- **防降级铁律（`DeviceTunnelPool`）**：
  - 本地 `TrustStore` 钉扎为 E2EE 或 `mode_hint == "encrypted"` 的设备：未配对抛 `e2e_not_paired`；服务端返回 `mode_hint == "normal"` 或下发非 `mtun_e2e.` 凭据抛 `e2e_required_locally`；公钥不匹配抛 `device_pub_mismatch`；绝不静默降级明文。

### 5.4 原生推送（JPush 极光推送 + `/push/config` + 隐私延迟初始化）

- 遵循 `server-v3` 契约（`PUT /push/token`、`DELETE /push/token?client_id=...` 及 `GET /push/config`）：
  - **隐私合规延迟初始化**：绝不在 `Application.onCreate()` 无条件初始化 JPush SDK；仅在用户明确同意隐私政策、已登录且 `GET /push/config` 返回 `android_route == "jpush"` 时才激活 `PushTokenProvider`（可插拔 `JPushAdapter`，未配置 `JPUSH_APP_KEY` 时优雅降级为 `NoOpPushAdapter` 不阻塞本地构建）；
  - `PushCoordinator` 登录成功后查询 `GET /push/config`（若连接旧服务端 404 则回退到构建期配置的默认策略）：
    - `android_route == "jpush"`：获取 `registration_id` 并调用 `PUT /push/token { client_id, platform: "android", push_token: registrationId, label }`；
    - `android_route == "disabled"`：不上报并在设置页展示服务端未启用推送；
  - 退出登录或用户关闭推送时调用 `DELETE /push/token?client_id=<id>`。
- **Android 通知渠道与深链路由**：
  - 预注册服务端 `payload.py` 对应的两条通知渠道：`aa_alerts`（高优先级：审批与错误）与 `aa_activity`（默认优先级：活动更新）；
  - `PushPayloadParser` 同时兼容 JPush `aa_*` 前缀字段（`aa_v`、`aa_event_type`、`aa_device_id`、`aa_session_id`、`aa_encrypted`）与无前缀/嵌套 `aa` 结构：普通设备直达 `(deviceId, sessionId)` 并高亮审批区；加密设备严格无正文，点击跳转到设备视图并由本地 `Noise_IK` 隧道拉取真实待审批内容。

### 5.5 生命周期、离线只读缓存与韧性

- `ProcessLifecycleOwner`（前后台切换）：退后台延迟 10 秒取消活跃 `watch` / `attach` 流并释放空闲隧道（**绝不发送 `interrupt`**）；回前台结合 `ConnectivityManager` 调用 `mesh.checkConnection()` 快速探测死链并重订当前会话快照。
- `LocalCache`：原子写入应用私有目录（不进入系统备份），缓存设备列表、每台设备的项目与会话摘要列表、以及最近打开 N 个会话的原始 AAP 快照（带条目上限与一键清空），断网时向 WebView 推送 `aap.cached` 显示只读横幅。

---

## 6. 目录结构与资产复用计划

```text
android-v3/
├── settings.gradle.kts                 # Google Maven Central 镜像 + includeBuild(meshcall-jvm) + :core, :app
├── build.gradle.kts                    # AGP 9.5.1 / Kotlin 2.4.21 / Compose / Serialization
├── gradle.properties                   # TLS 1.2 固定 + UTF-8 + AndroidX
├── gradle/wrapper/                     # Gradle 9.9.1 wrapper (与 v3poc/android 一致)
├── scripts/
│   ├── sync-contracts.sh               # meshcall generate --language kotlin (--check 供 CI 校验)
│   └── build-web-bundle.sh             # [M1] 构建并拷贝 web-v3 移动端静态包到 app assets
├── core/                               # 纯 Kotlin JVM 核心模块 (./gradlew :core:test)
│   ├── build.gradle.kts
│   └── src/
│       ├── main/kotlin/dev/agentsanywhere/v3/core/
│       │   ├── Json.kt                 # 统一 kotlinx.serialization 配置
│       │   ├── generated/              # meshcall generate --language kotlin 生成的 6 个客户端 (禁止手改)
│       │   ├── auth/                   # AuthModels / ControlHttpClient / AuthSession (Local+OIDC+单飞Refresh)
│       │   ├── security/               # SecureStore / TrustStore / Base64Url / SasCrypto / SasPairingCoordinator
│       │   ├── mesh/                   # ControlPlaneClient / DeviceTunnelPool (Noise_IK + 防降级)
│       │   ├── aap/                    # AapModels (轻量元数据) / AapClient (raw + typed)
│       │   ├── merge/                  # SessionMerge (严格对齐 session-merge-vectors.json)
│       │   ├── push/                   # PushModels / PushCoordinator / PushPayloadParser (JPush)
│       │   ├── cache/                  # CacheStore / LocalCache (设备/会话/原始 AAP 快照)
│       │   └── bridge/                 # NativeBridgeProtocol (aa.native/3 编解码 + 16ms 合批 + 白名单路由)
│       └── test/kotlin/dev/agentsanywhere/v3/core/
│           ├── SasVectorsTest.kt       # contracts/aa-v3/sas-vectors.json 100% 字节级断言
│           ├── SessionMergeVectorsTest.kt # contracts/aa-v3/session-merge-vectors.json 全量用例
│           ├── AuthAndHttpTest.kt      # Local/OIDC/单飞 Refresh/相对路径校验 MockWebServer 单测
│           ├── BridgeProtocolTest.kt   # aa.native/3 白名单/相对路径/合批/ready 队列单测
│           ├── PushCoordinatorTest.kt  # /push/config 路由、注册/注销、JPush 深链解析单测
│           ├── SecurityAndCacheTest.kt # TrustStore 防降级、LocalCache 离线快照与上限单测
│           └── TunnelPoolTest.kt       # E2EE 强制门控、防降级错误码单测
├── app/                                # Android App 模块 (Jetpack Compose + Liquid Glass + WebView)
│   ├── build.gradle.kts
│   └── src/main/
│       ├── AndroidManifest.xml         # allowBackup=false, agents-anywhere://auth/callback, FileProvider
│       ├── res/                        # themes, strings (zh-CN + en), network_security_config, xml/file_paths
│       └── java/dev/agentsanywhere/v3/
│           ├── App.kt                  # Application + 核心依赖组装 + 通知渠道注册
│           ├── MainActivity.kt         # Edge-to-Edge + OIDC Custom Tabs 回调 + 深链入口
│           ├── data/                   # KeystoreSecureStore (AndroidKeyStore AES-256-GCM) / FileCacheStore
│           ├── design/                 # 复用自 v3poc/android: AATokens / AATheme / AAShapes / AAIcons / Glass / GlassSettings / Sheet / Menu / Switch
│           ├── push/                   # JPushAdapter & 通知渠道
│           ├── bridge/                 # [M1] WebViewPool / WebViewAssetLoader / NativeBridgeHost
│           └── ui/                     # [M1+] SidebarDrawer / Sidebar / ConversationPage / EmbeddedWebPage / Composer / ApprovalDock / SignIn / SasPairing / Settings
├── tools/                              # [M1+] 复用自 v3poc/android: deploy.sh / shot.sh / compare.sh
└── stress/                             # [M1+] 复用自 v3poc/android: 帧率与手势压测脚本
```

---

## 7. 分阶段落地路线图（与 iOS v3 5 个里程碑同步推进）

| 阶段 | 核心交付 | 必须通过的真实闭环验证 |
| --- | --- | --- |
| **M0：底座与契约打通（当前）** | `android-v3/` 多模块骨架、`meshcall-jvm 0.5.1` `includeBuild`、`sync-contracts.sh`（Kotlin 6 客户端生成）、`:core` 全套核心模块（Auth/OIDC + Control + DeviceTunnelPool + AAP v0.1 + Commit-Reveal SAS + SessionMerge + PushCoordinator + LocalCache + `aa.native/3` Bridge）与 `:app` Keystore + Liquid Glass 设计底座 | `sync-contracts.sh --check` 通过；`./gradlew :core:test` 全绿（含 `sas-vectors.json` 与 `session-merge-vectors.json` 全部向量）；`./gradlew :app:assembleDebug` 成功出包 |
| **M1：核心对话与原生壳闭环** | 接入 `web-v3` `AA_MOBILE_EMBED=1` 嵌入静态包与 `WebViewAssetLoader`；`aa.native/3` Android Bridge 宿主；完整复用 `v3poc/android` 的 `SidebarDrawer` + Liquid Glass 顶栏 + Composer + ApprovalDock + 登录/SAS 配对/新建对话页 | Android 模拟器/真机连本地真实 `server-v3` + `connector-v3`：登录 → 侧栏选设备/项目/对话 → 流式对话 → 原生审批通过 → 加密设备 8 位 SAS 配对拿绿锁 |
| **M2：侧栏 Sheet、设备页、终端与附件** | 双常驻 WebView 池（主视图 + 辅助 Sheet）；`EmbeddedWebPage`（设备页 + 原生液态玻璃顶栏与 `chrome.actions`）；对话侧栏（文件树/预览/Git Diff/xterm 终端 + 原生扩展键栏）；≤8 MiB & >8 MiB 云盘附件 + PDF Intent 预览 + Chrome Custom Tabs 端口预览 | 实测设备页启停 Agent、查看日志、打开端口预览、对话侧栏看 Diff 与敲终端命令、从相册/文件上传大小附件并被 Agent 读取 |
| **M3：云盘集成、JPush 真机推送与离线韧性** | 云盘页（`EmbeddedWebPage` + 原生上传下载）；JPush Android SDK 正式接入与深链直达（普通/加密设备）；离线只读缓存、前后台 10 秒缓冲断流重连、`onRenderProcessGone` 自动恢复 | 真机实测 JPush 审批推送点击直达；断网切离线只读缓存再联网无缝恢复；WebView 进程崩溃自动恢复 |
| **M4：双端像素对齐、压测与发布打包** | 通过 `tools/compare.sh` 与 iOS 逐屏并排对照校准亮暗色板、Liquid Glass 层次与间距；补齐中英双语资源；运行 `stress/` 手势与帧率压测；R8 Release 构建与签名验证 | 亮/暗/大字号/省电降级多态截图对照、与 iOS 并排核验通过、Release APK 安装冷启动走通 |
