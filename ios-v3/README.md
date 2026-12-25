# Agents Anywhere v3 — iOS / iPadOS Client (`ios-v3/`)

原生 Swift 6 / SwiftUI + UIKit 客户端（最低部署目标 **iOS / iPadOS 26.0+**，原生 Liquid Glass 材质），完整接入 Agents Anywhere v3 架构（`server-v3` + `connector-v3` + AAP v0.1 + Commit-Reveal 8 位 SAS + 纯 `Noise_IK` E2EE + 本地直连 LAN 模式 + APNs/JPush 双通道推送 + 与 Android 共享的 `web-v3` 纯 Next.js 静态嵌入包）。

架构设计详见 [v3 全栈架构参考](../docs/zh-CN/architecture.md)（[English](../docs/en/architecture.md)），跨端桥接契约见 [docs/v3/mobile-bridge-v3.md](../docs/v3/mobile-bridge-v3.md)。

## 目录结构

- `Packages/AAClientCore/` — 纯 Swift 6 核心包（可独立 `swift test`）：
  - `Generated/`：由 `scripts/sync-contracts.sh` 从 `server-v3` / `connector-v3` 契约生成的 6 个强类型 MeshCall Swift 客户端（严禁手改）。
  - `Security/`：Keychain 存储（`AfterFirstUnlockThisDeviceOnly`，绝不进 iCloud）、客户端 X25519 身份密钥、`TrustStore`（`verified_app` 绿锁 + 公钥防篡改）、Commit-Reveal 8 位 Crockford Base32 SAS 配对状态机。
  - `Auth/`：Local 账号密码 + OIDC 授权码交换 + `/push/config` + `/push/token` + 严格相对路径 HTTP 代理（401 单飞刷新）。
  - `AAP/`：AAP v0.1 轻量原生元数据解码 + 原始 JSON 帧透传（`AAPRawWatchEnvelope`）。
  - `Mesh/`：Control Plane 自动换票、`DeviceTunnelPool`（每设备单隧道覆盖 7 个业务服务、纯 `Noise_IK` 防降级）、`SessionMerger`（`recent` / `manual`）、`AttachmentTransfer`（≤10 MiB 内联 + >10 MiB 云盘直传 + 一次性 AES-256-GCM 密封）。
  - `LAN/`：本地直连加密证明（`LanCrypto`）、端点并发探测（`LanEndpointProber`）、配对协调器、LAN 设备存储与严格单跳中转（`LanRelayRPC`）。
  - `Composer/`：`ComposerLogic`、`ComposerMentions`（跨端 `@` 引用与 `<aa-refs>`）、`ImageCompatibility`（HDR / >8-bit / HEIC / RAW 兼容归一化）与 `InteractionDockLogic`。
  - `Sharing/`、`Cache/`、`Updates/`：设备共享协作者模型、本地缓存与订阅额度存储、基于 GitHub Releases Atom + StoreKit 2 `AppTransaction` 的合规更新检查（`AppUpdateChecker`）。
  - `Push/`：`PushCoordinator`（按服务端 `/push/config` 动态在直连 APNs 与 JPush 间切换；加密设备推送强制剥离 `session_id`）、`SessionNotificationPolicy`（15s 手动打断抑制）与灵动岛模型。
  - `Bridge/`：`aa.native/3` 双向桥接协议、16ms 合批队列、精确错误码映射、`SidebarDrawerGesturePolicy` 与 `DynamicBottomInsetScrollPlanner`。
- `AgentsAnywhere/` — iOS / iPadOS 原生壳层：
  - `App/`：`AgentsAnywhereApp`、`AppDelegate`、`AppModel` / `AppModel+LAN`、`LiveActivityCoordinator`、`LocalNotificationDispatcher`、`JPushAdapter`。
  - `Shell/`：标志性卡片式侧滑抽屉（`ShellViewController`，iPad 自动切换分栏；手势隔离绝不抢占 WebView 横滚）、原生液态玻璃侧边栏（`SidebarView`）、通用嵌入页容器（`EmbeddedWebPageViewController`）。
  - `Conversation/`（含 `Composer/`）：原生 `ApprovalDock`、IME 安全的 `NativeComposerEditor`（`UITextView`）+ `ChatComposer`、`DocumentPickerView`、`ChromeLayerView`、`ConversationPanelSheet`（懒加载辅助 `WKWebView` + 终端扩展键栏 + QuickLook）。
  - `Terminal/`：`TerminalStreamBridge`（真 `aa.v3.Terminals/attach` 全双工流）与 `TerminalExtraKeysBar`。
  - `Views/`、`LAN/`、`Components/`、`Resources/`：原生登录/配对/设置/新建对话/图片查看器、`LanBonjourBrowser`、共享液态玻璃原语组件与静态资源。
  - `Web/`：`WebViewPool.swift`（含防套壳 `NativeWebViewHost` 与 Jetsam 恢复）、`StaticBundleSchemeHandler`（`aa-app://app/` + 严格 `connect-src 'none'` CSP）、`NativeOverlayCoordinator`（原生接管 confirm/menu/prompt/toast/QuickLook/10 MB 分段下载/Safari）。
- `LiveActivityExtension/` & `NotificationServiceExtension/` — 灵动岛与推送通知扩展目标。

## 环境准备与运行

1. **链接本地 `meshcall-swift` 依赖**（只需执行一次；若同级目录未克隆 `meshcall`，直接加 `--clone` 自动拉取 `v0.5.1`）：

```bash
cd ios-v3
./scripts/bootstrap.sh          # 复用同级 ../meshcall/meshcall-swift
./scripts/bootstrap.sh --clone  # 干净环境自动浅克隆 t4wefan/meshcall (v0.5.1)
```

2. **配置本地签名（真机 / Archive 必做，绝不污染 `project.pbxproj`）**：

```bash
cp ios-v3/Config/LocalSigning.xcconfig.example ios-v3/Config/LocalSigning.xcconfig
# 在 LocalSigning.xcconfig 中填入 DEVELOPMENT_TEAM（以及可选的 AA_BUNDLE_ID_PREFIX）
```

3. **同步 MeshCall Swift 契约客户端**（修改 `server-v3` 或 `connector-v3` 服务签名后）：

```bash
./scripts/sync-contracts.sh          # 重新生成
./scripts/sync-contracts.sh --check  # 仅校验无漂移
```

4. **打包 `web-v3` 移动端纯 Next.js 静态嵌入包**（Debug 未构建时回退到 `Resources/WebFallback/`；**Release / Archive 强校验存在 `web-v3/out-mobile/index.html` 与 `_next/`**）：

```bash
cd ../web-v3
AA_MOBILE_EMBED=1 corepack yarn mobile:build
# 构建时可通过 AA_WEB_BUNDLE_DIR=/path/to/web-v3/out-mobile 覆盖默认查找路径
```

5. **运行发布前一键自检 / 核心包单元测试**：

```bash
# 完整自检（含 MeshCall 链接、web-v3 嵌入包新鲜度、10 份 plist/PrivacyInfo 校验、三目标版本一致性、AAClientCore 单测与契约检查）
./ios-v3/scripts/preflight-release.sh

# 仅运行核心包单元测试（Swift 6 / macOS + iOS 通用）
cd ios-v3/Packages/AAClientCore && swift test
```

6. **构建并运行到 iOS 模拟器**：

```bash
xcodebuild -project ios-v3/AgentsAnywhere.xcodeproj \
  -scheme AgentsAnywhere \
  -configuration Debug \
  -sdk iphonesimulator \
  CODE_SIGN_IDENTITY="-" DEVELOPMENT_TEAM="" PROVISIONING_PROFILE_SPECIFIER="" \
  build
```

7. **本地一键发布 TestFlight / App Store（不走 CI）**：

默认包名与已上架 v2 保持一致（`AA_BUNDLE_ID_PREFIX = com.agentsanywhere.app`，三个目标分别为 `com.agentsanywhere.app`、`.notification-service`、`.live-activity`；若本地开发需与 App Store v2 并存，可在被 `.gitignore` 忽略的 `ios-v3/Config/LocalSigning.xcconfig` 中覆盖 `AA_BUNDLE_ID_PREFIX = dev.agentsanywhere.v3`）。

在仓库根目录 `.env.release.local`（已被 `.gitignore` 忽略）配置 App Store Connect API Key（`App Manager` 权限）：

```bash
ASC_KEY_ID=<10位KeyID>
ASC_ISSUER_ID=<IssuerUUID>
ASC_PRIVATE_KEY_PATH=~/.appstoreconnect/private_keys/AuthKey_<10位KeyID>.p8
DEVELOPMENT_TEAM=<10位TeamID>
AA_IOS_TESTFLIGHT_GROUPS=Public Beta
```

一键执行本地检查、归档、上传与自动分发（零第三方依赖，不依赖 fastlane）：

```bash
# 1. 验证 ASC API Key 并查看当前 App、历史 Build 与 TestFlight 测试组/公开链接
node ios-v3/scripts/release-ios-local.mjs --check-asc

# 2. 仅本地校验配置与版本号（不打包不上传）
node ios-v3/scripts/release-ios-local.mjs --dry-run

# 3. 本地全流程：构建最新 out-mobile -> preflight -> Release Archive -> 自动签名上传 TestFlight -> 等待处理完成 -> 自动写中英测试说明并分发至测试组
node ios-v3/scripts/release-ios-local.mjs --upload --wait --auto-bump-build --distribute "Public Beta"

# 4. 准备 App Store 正式版本（自动创建/定位待提交版本、挂载 Build 并同步中英更新日志；显式加 --submit-appstore 才会直接提审）
node ios-v3/scripts/release-ios-local.mjs --upload --wait --auto-bump-build --prepare-appstore
```

> 三个目标（`AgentsAnywhere`、`AgentsAnywhereNotificationService`、`AgentsAnywhereLiveActivity`）及 `AAClientCore` 均已内置 `PrivacyInfo.xcprivacy`（声明 `UserDefaults` `CA92.1` 与文件时间戳 `C617.1`、`NSPrivacyTracking = false`）。
> 首次上传 TestFlight 时，请注意在 App Store Connect 中按实申报加密合规（本应用使用 `Noise_IK` + `AES-GCM` 端到端加密）。

## 推送配置（APNs 直连 / JPush 双通道）

- 默认构建即支持直连 APNs；客户端登录后自动调用 `GET /push/config`，按服务端 `ios_route` 决定上报 `apns` 还是 `jpush` 令牌。
- 若需构建带极光推送（JPush）的国内渠道包，将 JPush iOS SDK 链接至主目标并在 `Info.plist` 中配置 `AAJPushAppKey`（及可选 `AAJPushChannel`），`JPushAdapter.swift` 会自动启用并转发设备令牌与 `registrationID`。

## Debug 启动自动化（仅 `DEBUG` 构建生效）

在模拟器调试或自动化回归时，可通过 `xcrun simctl launch` 配合 `SIMCTL_CHILD_*` 传入：
- `AA_DEBUG_SERVER_URL` / `AA_DEBUG_EMAIL` / `AA_DEBUG_PASSWORD`：启动时自动执行真实登录；
- `AA_DEBUG_ROUTE`：自动跳转初始路由（`drive`、`device:<deviceID>`、`chat:<deviceID>:<sessionID>`）；
- `AA_DEBUG_OPEN_SIDEBAR=1`：启动后展开侧滑抽屉；
- `AA_DEBUG_OPEN_SETTINGS=1`：启动后打开设置页。

## 安全不变量

- 私钥（X25519）、账号 Refresh Token 与 `TrustStore` 仅存于 Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`），**绝不同步 iCloud、绝不进入 `WKWebView` / JS**。
- 加密设备强制纯 `Noise_IK` 双向认证，严禁静默降级为明文隧道。
- WebView 静态资源严格运行在 `connect-src 'none'` CSP 下；所有设备 RPC 仅放行 7 个业务服务白名单，HTTP 代理仅放行控制面相对路径。
