# Agents Anywhere v3 Android (`android-v3`) — Agent Guidelines

`android-v3/` 是原生 Kotlin + Jetpack Compose（自研 `:ui-kit` v2 场景中心液态玻璃管线，零 `kyant:backdrop` 依赖）客户端（`compileSdk 37` / `minSdk 29` / `targetSdk 36`，JDK 17），分为无 Android 依赖的纯 JVM 核心库 `:core`（`core/`）、零业务依赖的 iOS 26 语义液态玻璃组件与布局模板库 `:ui-kit`（`ui-kit/`，`dev.anywherelabs.uikit`，详见 [ui-kit/README.md](ui-kit/README.md)）、零 AA 依赖的独立校验示例 `:ui-kit-sample`（`ui-kit-sample/`）与 Compose 原生业务外壳 `:app`（`app/`），共享 `aa.native/3` 双向桥接协议、`Noise_IK` E2EE、8 位 SAS 配对与 `web-v3` 移动端静态嵌入包。

## 目录职责地图

| 路径 | 职责与边界 |
| --- | --- |
| `core/.../generated/` | 由 `scripts/sync-contracts.sh` 生成的 6 个强类型 Kotlin MeshCall 客户端（严禁手改）。 |
| `core/.../{auth,security,mesh,aap}/` | `ControlHttpClient` / `AuthSession`、Keystore `TrustStore` 与 `SasPairing`、`DeviceTunnelPool`（`Noise_IK` 防降级 + 7 服务白名单 + 单飞去重）、`AttachmentTransfer` 与 AAP 客户端。 |
| `core/.../{lan,merge,sync,composer}/` | LAN 防绕路（`LanAntiDetour`）、端点探测与单跳中转、`SessionMerge` / `SidebarTree`、`DeviceSync` / `BackgroundKeepAlivePolicy`、`ComposerMentions` 与交互 Dock 逻辑。 |
| `core/.../scope/` | `cordis-lite` Kotlin 结构化生命周期与词法 DI 微内核（`Scope`、`ServiceKey`、`whenReady`、同步触发 `disposeAsync()`，驱动 `appScope -> accountScope -> conversationScope` 三级树）。 |
| `core/.../{bridge,push,cache,update}/` | `aa.native/3` 协议（`NativeBridgeProtocol`）、`BridgeTransportDispatcher`、发送跟底控制器、通知与 15s 手动打断抑制策略、`LocalCache` 与版本更新检查。 |
| `app/.../{App,AppState,AppUiModels,MainActivity}.kt` | 应用入口与顶层状态协调器（严格延迟初始化 JPush，持有 `appScope -> accountScope` 根树）。 |
| `app/.../session/` | 活跃对话运行时控制器（`ConversationRuntimeController` 持有 `conversationScope`、AAP 流监听/重连与 3 阶段同步胶囊）与会话操作执行器（`ConversationActionExecutor`）。 |
| `app/.../topology/` | LAN 直连/1-Hop 中继拓扑控制器（`LanTopologyController` 为每个直连 peer 分配 `lanPeerScope` 替代裸 `Job` Map、`ScopedLanDeviceRouteResolver` 按 `boundAccountScope` 隔离旧池回调）与云端设备生命周期/元数据协调器（`DeviceTopologyCoordinator`）。 |
| `app/.../sync/` | Per-Device 后台监听与工作区同步控制器（`WorkspaceSyncController` 直接挂载至 `DeviceTopologyService` 唯一权威 `device:$id` Scope 的 `WorkspaceSyncService` 槽位）、侧边栏投影/操作控制器（`SidebarProjectionController`）与无状态设备/云盘 RPC 辅助（`DeviceRpcActions`）。 |
| `app/.../push/` | 通知偏好、JPush 延迟隐私合规注册与多任务 Live Updates 协调器（`NotificationAndLiveUpdateCoordinator`）、按需后台 FGS 保活协调器（`BackgroundKeepAliveCoordinator`）、`LiveKeepAliveService` / `LiveUpdateManager` / `JPushAdapter`。 |
| `app/.../settings/` | 本地外观/字体/排序/Composer 偏好、云盘配额/MCP 授权与 Agent 订阅用量协调器（`SettingsPreferencesCoordinator`）。 |
| `app/.../security/` | Commit-Reveal 8 位 SAS 配对（`sasPairingScope`）、隧道吊销响应、E2EE 信任清盘/降级确认与设备共享控制器（`DeviceTrustAndShareController`）。 |
| `app/.../debug/` | Debug 专属可视化演示数据构造与注入器（`DebugDemoSeeder` / `DebugDemoFixtures`，Release 构建严格 no-op）。 |
| `app/.../bridge/` | `AppBridgeCoordinator`（`aa.native/3` 双向消息路由、主/Sheet `BridgeTransportDispatcher` 挂在 `accountScope.effect` 与文件预览/下载）、`NativeWebViewBridge`（含 `ImeFilteredWebView` 应对 M139+ IME 视口双扣）、`WebViewPool`、`MobileEmbedAssets` 与 `ScrollStabilityPolicy`。 |
| `ui-kit/` | 零业务依赖的 `:ui-kit` v2 框架（`UIKitRoot` + `SurfaceState`、`GlassStage` + 按需条带金字塔、`Modifier.Node` 单 Pass 玻璃与柔边、`ModalSheet`、`NavigationStack`、`AdaptiveSplitShell` 等）。 |
| `app/.../{design,ui,platform,data}/` | AA 品牌主题注入（`AATheme` / 图标 / Token）、25 个 Compose 页面与 Sheet、系统能力（`ExternalLaunchers` 10 MB 分段下载、`LanNsdDiscovery`、`AppUpdateCoordinator` / `AppUpdateManager`）与本地 Keystore 存储。 |

## 好例子与反例（先看邻居再动手）

新增逻辑或重构模块时，**优先照好例子把纯逻辑下沉至 `:core` 或拆进独立平台/桥接类，禁止继续往 `AppState.kt` 等反例大文件里堆代码**：

- **好例子（照着写）**：
  - 纯 JVM 核心模块落入 `:core`（无 Android 依赖，`./gradlew :core:test` 秒级回归）：
    - `core/src/main/kotlin/dev/agentsanywhere/v3/core/security/TrustStore.kt`（120 行）& `core/src/main/kotlin/dev/agentsanywhere/v3/core/security/SasPairing.kt`（344 行）— 公钥钉扎（带内存无锁缓存）与 Commit-Reveal 8 位 SAS 配对状态机。
    - `core/src/main/kotlin/dev/agentsanywhere/v3/core/bridge/SendFollowBottomController.kt`（118 行）& `core/src/main/kotlin/dev/agentsanywhere/v3/core/bridge/TerminalWireFrameMapper.kt`（176 行）— 单一职责桥接状态机与终端帧映射。
    - `core/src/main/kotlin/dev/agentsanywhere/v3/core/lan/LanAntiDetour.kt`（148 行）& `core/src/main/kotlin/dev/agentsanywhere/v3/core/lan/LanEndpointProber.kt`（198 行）— 单一领域 LAN 规则与端点探测。
    - `core/src/main/kotlin/dev/agentsanywhere/v3/core/sync/BackgroundKeepAlivePolicy.kt`（72 行）— 按需后台保活纯策略。
  - Android 平台能力与桥接策略独立建类：
    - `app/src/main/java/dev/agentsanywhere/v3/bridge/ScrollStabilityPolicy.kt`（549 行）— 底部安全区计算与防闪烁「到底部」状态机，与 View 解耦可纯单测。
    - `app/src/main/java/dev/agentsanywhere/v3/platform/LanNsdDiscovery.kt`（295 行）& `app/src/main/java/dev/agentsanywhere/v3/platform/AppUpdateManager.kt`（272 行）— 系统能力封装与 `AppState.kt` 解耦。
- **反例（历史大文件，禁止继续膨胀，已由 `core/.../ArchitectureRatchetTest.kt` 在 CI 强制锁定天花板）**：
  - `app/src/main/java/dev/agentsanywhere/v3/AppState.kt`（已完成 4 阶段 `cordis-lite` 拆解：7,480 → 5,900 → 4,680 → 2,950 → 1,960 行薄门面上限；严禁继续往 `AppState.kt` 回填业务逻辑）
  - `app/src/main/java/dev/agentsanywhere/v3/ui/SettingsSheet.kt`（2506 行）
  - `app/src/main/java/dev/agentsanywhere/v3/ui/Sidebar.kt`（2230 行）
  - `app/src/main/java/dev/agentsanywhere/v3/ui/DeviceSettingsSheet.kt`（2130 行）
  - `app/src/main/java/dev/agentsanywhere/v3/ui/AddLanDeviceSheet.kt`（1607 行）
  - `app/src/main/java/dev/agentsanywhere/v3/ui/NewSessionScreen.kt`（1546 行）
  - `app/src/main/java/dev/agentsanywhere/v3/ui/ComposerSheets.kt`（1519 行）
  - `app/src/main/java/dev/agentsanywhere/v3/ui/Composer.kt`（1503 行）

## 代码落点与「碰了就搬一块」

- **纯逻辑优先进 `android-v3/core/`**：不依赖 Android Framework 的协议模型、状态机、加密、会话合并、排序与策略判定统一放在 `core/src/main/kotlin/dev/agentsanywhere/v3/core/<domain>/`，并配齐 `core/src/test/kotlin/` 纯 JVM 单测。
- **平台 / 桥接 / UI 拆进对应目录**：修改 `AppState.kt` 或任何 `>1500` 行界面文件超过 50 行时，顺手把本次涉及的完整职责迁入 `app/src/main/java/dev/agentsanywhere/v3/{platform,bridge,ui}/` 下的独立文件，不再往 `AppState.kt` 横向追加方法。
- **契约生成物与向后兼容**：`core/src/main/kotlin/dev/agentsanywhere/v3/core/generated/` 由 `./android-v3/scripts/sync-contracts.sh` 生成，严禁手改；`kotlinx.serialization` 保持 `ignoreUnknownKeys = true`，新增协议字段一律带默认值或可空以兼容旧端。

## 关键平台约束

- **多版本 Android System WebView 兼容性测试（强约束）**：真机 System WebView 独立于系统升级，与典型 AVD 自带旧版（如 M133）存在破坏性差异——**M139+** 开始拦截 `WindowInsets.Type.ime()` 自动缩放视口（叠加原生键盘安全区会导致双重扣除），**M144+** 的 `overscroll-behavior` 会对 `overflow: hidden` 容器生效（通配声明会锁死触摸滚动链）。凡改动 WebView 宿主、IME 跟滚、安全区、`AASheet` 嵌套滚动或 `web-v3` 移动端嵌入 CSS/滚动逻辑，必须覆盖 **旧版（`≤ M138`）与新版（`≥ M139 / ≥ M144`）** 两类环境，并在验证汇报中写明实测 WebView 版本（`adb shell dumpsys webviewupdate`）与未覆盖版本。
- **安全与隐私红线**：
  - X25519 私钥、Refresh Token 与 `TrustStore` 仅存于 Android Keystore（AES-256-GCM、`allowBackup="false"`），**绝不进入 WebView / JS**；加密设备强制 `Noise_IK`，严禁静默降级为明文隧道。
  - **严禁在 `Application.onCreate()` 初始化极光推送（JPush）SDK**：仅在用户显式同意隐私政策、登录成功且 `/push/config` 返回 `android_route == "jpush"` 时才延迟初始化。
- **签名与禁止提交物**：Release 构建严禁静默回退 debug 签名并强校验 `web-embed/` 已同步；严禁提交 `local.properties`、`keystore.properties`、`*.jks`、`*.keystore`、`app/src/main/assets/web-embed/`。

## 验证命令

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 校验生成的 MeshCall Kotlin 契约（重新生成去掉 --check）
./android-v3/scripts/sync-contracts.sh --check

# 构建并同步 web-v3 移动端嵌入包（改动 web-v3 移动端后执行）
./android-v3/scripts/sync-web-embed.sh --build

# 纯 JVM 单测 + 组件库单测 + 独立示例编译 + app 单测 + Debug APK 编译
(cd android-v3 && ./gradlew :core:test :ui-kit:assembleDebug :ui-kit:testDebugUnitTest :ui-kit-sample:assembleDebug :app:testDebugUnitTest :app:assembleDebug)

# 发布前 6 阶段全量自检
./android-v3/scripts/preflight-release.sh
```
