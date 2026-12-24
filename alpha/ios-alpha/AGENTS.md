# Agents Anywhere v3 iOS / iPadOS (`ios-v3`) — Agent Guidelines

`ios-v3/` 是原生 Swift 6 / SwiftUI + UIKit 客户端（最低部署目标 iOS / iPadOS 26.0+、原生 Liquid Glass 材质），由可独立 `swift test` 的纯核心包 `Packages/AAClientCore/` 与原生应用壳层 `AgentsAnywhere/`（含 `NotificationServiceExtension`、`LiveActivityExtension`）构成，底层接入 `server-v3`、`connector-v3`、AAP v0.1、`Noise_IK` E2EE、LAN 直连与 `web-v3` 移动端嵌入包（`aa.native/3`）。

## 目录职责地图

| 路径 | 职责与边界 |
| --- | --- |
| `Packages/AAClientCore/Sources/AAClientCore/Generated/` | 由 `scripts/sync-contracts.sh` 生成的 6 个强类型 MeshCall Swift 客户端（严禁手改）。 |
| `.../AAClientCore/{Auth,Security,Sharing}/` | `ControlHTTPClient`（严格相对路径代理防令牌外泄）、`AuthSession`（401 单飞刷新）、Keychain `SecretStore`、`TrustStore`（防降级钉扎）、`SASPairing` 与共享协作者模型。 |
| `.../AAClientCore/{Mesh,AAP,LAN}/` | `DeviceTunnelPool`（7 服务单隧道 + `Noise_IK` 防降级）、`SessionMerge`、`AttachmentTransfer`、AAP 原始帧透传与 7 文件 LAN 直连/探测/单跳中转模块。 |
| `.../AAClientCore/{Bridge,Composer,Push,Cache,Updates}/` | `aa.native/3` 协议与手势/底部安全区滚动规划、`ComposerMentions` / `ImageCompatibility`（HDR/HEIC/RAW 归一化）、推送策略与灵动岛模型、本地缓存与 App Store 合规更新检测。 |
| `AgentsAnywhere/App/` | 应用入口、`AppModel` 组合根与领域拆件（`AppModelTypes`、`AppModel+{Auth,TrustAndSharing,DevicesAndSessions,Watchers,WorkspaceMutations,LAN,Notifications,Updates,Telemetry}`）、`LiveActivityCoordinator`、`LocalNotificationDispatcher` 与 `JPushAdapter`。 |
| `AgentsAnywhere/{Shell,Conversation,Terminal,Views,LAN,Components}/` | 侧滑抽屉/iPad 分栏（`ShellViewController`）、单 WebView 主宿主（`EmbeddedWebPageViewController` 及 `+{NavigationBar,ConversationChrome,KeyboardAndInsets,ActionsAndSheets,Bridge}`、`EmbeddedWebChromeViews`）、原生侧栏、对话栏/Composer/ApprovalDock、终端双向流、设置/登录/配对视图、Bonjour 发现与共享 Liquid Glass 原语。 |
| `AgentsAnywhere/Web/` | `NativeWebViewHost`（`WebViewPool.swift` 配置/脚本注入 + `NativeWebViewHost+{BridgeTransport,ScrollSync,OlderHistoryDeferral}.swift`）、设置预热宿主（`PrewarmedSettingsWebHost.swift` / `PrewarmedSettingsSectionViewController.swift`）、`StaticBundleSchemeHandler.swift`（`aa-app://app/` + 严格 CSP）与 `NativeOverlayCoordinator.swift`（QuickLook / 10 MB 分段下载 / Toast）。 |
| `LiveActivityExtension/` & `NotificationServiceExtension/` | 灵动岛 Widget Extension 与推送通知服务扩展（与主 App 保持三目标版本一致）。 |

## 好例子与反例（先看邻居再动手）

新增能力或拆分大文件时，**优先照好例子把纯逻辑下沉到 `AAClientCore`，禁止继续向反例大文件里堆代码**：

- **好例子（照着写）**：
  - 纯规则 / 状态机 / 协议逻辑下沉至 `Packages/AAClientCore/`（零 UIKit 依赖，毫秒级 `swift test`）：
    - `Packages/AAClientCore/Sources/AAClientCore/Bridge/SidebarDrawerGesturePolicy.swift`（56 行）— 侧滑抽屉与嵌套横滚手势仲裁纯策略。
    - `Packages/AAClientCore/Sources/AAClientCore/Security/TrustStore.swift`（147 行）& `Packages/AAClientCore/Sources/AAClientCore/Security/SASPairing.swift`（411 行）— 设备公钥钉扎与 8 位 Commit-Reveal SAS 状态机。
    - `Packages/AAClientCore/Sources/AAClientCore/Push/SessionNotificationPolicy.swift`（211 行）& `Packages/AAClientCore/Sources/AAClientCore/LAN/LanEndpointProber.swift`（218 行）— 单一领域策略与探测逻辑。
    - `Packages/AAClientCore/Sources/AAClientCore/Bridge/DynamicBottomInsetScrollPlanner.swift`（285 行）— 底部栏与键盘变动时的滚动规划纯逻辑。
  - 原生壳层按职责拆成独立模块或 extension：
    - `AgentsAnywhere/Web/StaticBundleSchemeHandler.swift`（379 行）— `aa-app://app/` 本地资源服务与严格 CSP。
    - `AgentsAnywhere/Terminal/TerminalStreamBridge.swift`（301 行）— `aa.v3.Terminals/attach` 全双工流桥接。
    - `AgentsAnywhere/App/AppModel.swift`（组合根）+ `AppModelTypes.swift` / `AppModel+{Auth,TrustAndSharing,DevicesAndSessions,Watchers,WorkspaceMutations,LAN,Notifications,Updates,Telemetry}.swift` — 将全局状态、认证、E2EE 信任、设备/会话、实时流与更新按领域拆离为独立同级文件。
    - `AgentsAnywhere/Shell/EmbeddedWebPageViewController.swift` + `+{NavigationBar,ConversationChrome,KeyboardAndInsets,ActionsAndSheets,Bridge}.swift` / `EmbeddedWebChromeViews.swift` — 将导航栏、对话铬层、键盘安全区、动作弹窗与桥接分发解耦为内聚同级扩展。
    - `AgentsAnywhere/Web/WebViewPool.swift` + `NativeWebViewHost+{BridgeTransport,ScrollSync,OlderHistoryDeferral}.swift` / `PrewarmedSettingsWebHost.swift` / `PrewarmedSettingsSectionViewController.swift` — 将 WebView 配置、桥接传输与 Jetsam 恢复、键盘滚动同步、历史前插延迟和设置预热池各自独立。
- **反例（历史大文件，禁止继续膨胀）**：
  - `AgentsAnywhere/Views/AccountSettingsSheet.swift`（2725 行）
  - `AgentsAnywhere/Shell/SidebarView.swift`（2116 行）
  - `AgentsAnywhere/Views/NewSessionView.swift`（1850 行）
  - `AgentsAnywhere/Views/DeviceSettingsSheet.swift`（1690 行）
  - `AgentsAnywhere/Conversation/ApprovalDock.swift`（1689 行）
  - `Packages/AAClientCore/Sources/AAClientCore/Composer/ComposerMentions.swift`（1660 行）
  - `AgentsAnywhere/Conversation/ConversationChrome.swift`（1555 行）

## 代码落点与「碰了就搬一块」

- **纯逻辑进 `AAClientCore`**：协议解码、加密/配对、会话合并、手势/滚动策略、通知过滤、更新版本解析等不直接依赖 UIKit/SwiftUI 的逻辑，统一落入 `Packages/AAClientCore/Sources/AAClientCore/<Domain>/`，并补充 `Packages/AAClientCore/Tests/AAClientCoreTests/` 单元测试。
- **壳层按特性拆同级文件**：修改上述 `>1500` 行壳层文件超过 50 行时，顺手把本次涉及的子视图、Coordinator 或特性 extension（如 `Type+Feature.swift`）迁入同级独立 `.swift` 文件。`AgentsAnywhere.xcodeproj` 使用 `PBXFileSystemSynchronizedRootGroup`，新增在对应源码目录下的 `.swift` 文件会自动进入构建目标。
- **契约生成物与向后兼容**：`Packages/AAClientCore/Sources/AAClientCore/Generated/` 由 `./ios-v3/scripts/sync-contracts.sh` 生成，严禁手改；所有 `Codable` 响应模型对新增协议字段必须按可选解码，避免连接稍旧端时报 `keyNotFound`。

## 关键平台约束

- **严禁把签名 Team ID 提交进 `project.pbxproj`**：本地真机签名 `DEVELOPMENT_TEAM`（及可选 `AA_BUNDLE_ID_PREFIX`）只能写在被 `.gitignore` 忽略的 `ios-v3/Config/LocalSigning.xcconfig`；App Store Connect API Key 凭据仅放仓库根 `.env.release.local`。
- **Keychain 与 E2EE 安全红线**：X25519 私钥、Refresh Token 与 `TrustStore` 仅存 Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`），**绝不同步 iCloud、绝不传入 `WKWebView` / JS**；加密设备强制纯 `Noise_IK`，严禁静默降级为明文隧道；加密设备推送强制剥离 `session_id`。
- **WebView CSP 与发版一致性**：嵌入包运行在 `aa-app://app/` + `connect-src 'none'` CSP 下；Release / Archive 强校验 `web-v3/out-mobile/index.html` 与 `_next/` 已就绪；主应用与两个扩展目标的 `MARKETING_VERSION`、`CURRENT_PROJECT_VERSION` 及 `PrivacyInfo.xcprivacy` 必须一致。

## 验证命令

```bash
# 首次运行链接或拉取 meshcall-swift (v0.5.1)
./ios-v3/scripts/bootstrap.sh --clone

# 纯 Swift 核心包单元测试（无需模拟器）
(cd ios-v3/Packages/AAClientCore && swift test)

# 校验生成的 MeshCall Swift 契约（同步重生成去掉 --check）
./ios-v3/scripts/sync-contracts.sh --check

# 发布前全量自检（MeshCall 链接、web-v3 嵌入包、10 份 plist/PrivacyInfo、三目标版本一致性、swift test、契约）
./ios-v3/scripts/preflight-release.sh

# 模拟器 Debug 构建（免签名）
xcodebuild -project ios-v3/AgentsAnywhere.xcodeproj \
  -scheme AgentsAnywhere -configuration Debug -sdk iphonesimulator \
  CODE_SIGN_IDENTITY="-" DEVELOPMENT_TEAM="" PROVISIONING_PROFILE_SPECIFIER="" build
```
