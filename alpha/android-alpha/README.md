# Agents Anywhere v3 — Android 客户端 (`android-v3`)

Agents Anywhere v3 Android 原生客户端，与 `ios-v3` 共享 **Liquid Glass 液态玻璃设计系统**、**MeshCall v0.5.1 + 第一方 AAP v0.1 + Commit-Reveal 8 位 SAS 端到端加密协议**，以及 **纯 Next.js 移动端静态导出嵌入包（`AA_MOBILE_EMBED=1` + `aa.native/3` 双向桥接）**。

> 完整架构设计与跨端契约见：[v3 全栈架构参考](../docs/zh-CN/architecture.md)（[English](../docs/en/architecture.md)）与 [移动端桥接协议 `aa.native/3`](../docs/v3/mobile-bridge-v3.md)

<a id="ios-parity"></a>

## 与 iOS 一致的液态玻璃体验

Android 客户端不是网页套壳，也刻意没有照搬千篇一律的默认控件模板——我们以 `ios-v3` 为基准做了像素级 1:1 校准，让手机、平板与折叠屏在双端保持同样顺滑的观感与手感：

- **硬件级 Liquid Glass 光学材质**：基于 Jetpack Compose 与 Kyant Backdrop / Shapes，在 Android 上实现实时底层内容采样、动态模糊半径、vibrancy 饱和度增强、Android 13+ 透镜折射、iOS 实测高光与连续曲率圆角（老版本系统、省电模式或高对比度下自动平滑降级为语义实色面）。
- **全原生高频交互与跟手手势**：左侧滑卡片抽屉、顶部液态玻璃导航栏、底部输入框 Composer（`@` 引用与排队/插话）、审批 Dock、回到底部胶囊与终端扩展键栏均由原生 Compose 渲染，阻尼曲线、圆角、阴影与双端对齐；同时提供 `tools/compare.sh` 与压测套件与 iOS 逐屏比对。
- **全形态自适应**：原生支持手机单栏、平板常驻分栏与折叠屏展开态无缝切换，底层与 `ios-v3` 共享同一套 `aa.native/3` 桥接协议与 Commit-Reveal 8 位安全码端到端加密。

## 模块结构

| 目录 / 模块 | 职责 |
| --- | --- |
| `core/` | 纯 JVM Kotlin 核心库（无 Android 依赖，可独立 `./gradlew :core:test`），按 13 个领域包组织：`auth/`、`security/`（`TrustStore` / `SasPairing`）、`mesh/`（`DeviceTunnelPool` / `AttachmentTransfer`）、`aap/`、`lan/`（8 文件防绕路/探测/单跳中转）、`merge/`（`SessionMerge` / `SidebarTree`）、`sync/`（`DeviceSync` / `BackgroundKeepAlivePolicy`）、`composer/`（`ComposerMentions` / `InteractionDockLogic`）、`bridge/`（`NativeBridgeProtocol` / `BridgeTransportDispatcher` / `SendFollowBottomController`）、`push/`（`PushCoordinator` / `NotificationPolicy`）、`cache/` 与 `update/` |
| `core/.../generated/` | 由 `scripts/sync-contracts.sh` 从 `server-v3/generated/` 与 `connector-v3/generated/` 自动生成的强类型 Kotlin MeshCall 客户端（严禁手改） |
| `app/` | Jetpack Compose + Kyant Backdrop 液态玻璃原生外壳，按 6 个包组织：`bridge/`（`NativeWebViewBridge` 含 M139+ `ImeFilteredWebView` / `ScrollStabilityPolicy` / `WebViewPool`）、`design/`（12 文件液态玻璃/Token/图标）、`ui/`（25 个 Compose 屏幕与弹窗）、`platform/`（`ExternalLaunchers` 10 MB 分段下载 / `LanNsdDiscovery` / `AppUpdateManager`）、`push/`（`LiveKeepAliveService` / `LiveUpdateManager` / `JPushAdapter`）与 `data/`（Keystore 存储） |
| `scripts/` | `sync-contracts.sh`（契约代码生成与 `--check` 校验）、`sync-web-embed.sh`（将 `web-v3/out-mobile/` 同步至 `app/src/main/assets/web-embed/`）、`preflight-release.sh`（发布前 6 阶段检查） |

## 开发环境要求

- **JDK 17**（macOS Homebrew 示例）：
  ```bash
  export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
  ```
- **Android SDK**：`compileSdk 37` / `minSdk 29` / `targetSdk 36`（AGP 9.5.1）。
  - Linux CI 无需 `local.properties`，只需设置 `ANDROID_HOME` 并通过 `sdkmanager` 安装以下精确组件：
    ```bash
    sdkmanager "platforms;android-37.0" "build-tools;36.0.0" "platform-tools"
    ```
  - 本地开发如未设置 `ANDROID_HOME`，也可创建 `android-v3/local.properties`（已 `.gitignore`，切勿提交）：
    ```properties
    sdk.dir=/Users/<you>/Library/Android/sdk
    ```
- **Sibling `meshcall-jvm` 0.5.1**：`settings.gradle.kts` 查找顺序为 `MESHCALL_JVM_DIR` 环境变量 → `-Paa.meshcallJvmDir` → `local.properties` `meshcall.jvm.dir` → `../../meshcall/meshcall-jvm` → `mavenLocal()`。
- **网络与镜像**：`settings.gradle.kts` 已内置 Google Maven Central 镜像，`gradle.properties` 已固定 TLS 1.2，不提交 lockfile。

## 原生界面语言（中文 / 巴西葡萄牙语）

原生 Android 界面默认使用中文。系统语言偏好中首个受支持语言为葡萄牙语（`pt`、`pt-BR`、`pt-PT` 等）时，应用自动显示巴西葡萄牙语（`pt-BR`）文案，无需在应用内手动切换；中文和其他未支持的语言继续回退中文。`App` 与 `MainActivity` 在启动及 `onConfigurationChanged` 时把 `resources.configuration.locales` 同步到 `NativeLocale`，Compose 文本读取该快照状态后自动刷新；WebView 仍由 `Root` 把系统语言标签传给嵌入页。

- 文案入口：`app/src/main/java/dev/agentsanywhere/v3/i18n/NativeLocale.kt` 的 `l10n("中文原文", 参数…)`。中文原文作为目录键，`{0}`、`{1}` 等是位置占位符；巴西葡萄牙语译文位于 `PtBrCatalogGenerated.kt`，缺少条目时回退中文原文。
- 纯 JVM `core` 模块通过 `core/src/main/kotlin/dev/agentsanywhere/v3/core/i18n/CoreLocale.kt` 的 `l10n(…)` 输出输入框占位（`@… /…`）、会话同步状态、通知、LAN/更新错误等 191 条文案；`NativeLocale` 更新语言时同步 `CoreLocale`。`core/src/test/kotlin/dev/agentsanywhere/v3/core/i18n/CoreLocaleTest.kt` 覆盖语言解析、目录完整性以及聊天占位与同步状态文案。
- 原生模块中所有包含中文的字符串字面量（界面、通知、错误、无障碍文本和调试文案）都通过 `l10n` 输出，因此测试版在 `pt-BR` 下不会夹杂中文原文。注释和仅开发者可见的标识不参与翻译。
- 单测 `app/src/test/java/dev/agentsanywhere/v3/i18n/NativeLocaleTest.kt` 覆盖语言解析、目录完整性（1.193 条）、占位符一致性和中葡切换。新增或修改源文案时，请同步更新目录条目和测试中的数量。
- WebView 嵌入页：`Root` 调用 `WebViewPool.setLocale` 保存当前语言并同步到 `main` 与所有已创建的 sheet；按需新建的 sheet（例如「模型网关」「同步加密」设置页）在 `acquireSheet` 时继承该语言，`NativeWebViewBridge.setLocale` 把 `pt*` 归一为 `pt-BR`；`alpha/web-alpha` 的 `chrome.locale`、`detectLocale` 与 `LOCALES` 同步支持 `pt-BR`。Debug APK 需先运行 `./scripts/sync-web-embed.sh --build` 再执行 `:app:assembleDebug`，才会带上完整的设备页/项目/对话/文件 Web 资源；未同步时回退到已本地化的 `mobile-embed-placeholder.html`。

## 常用开发命令

```bash
cd android-v3
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 1. 核对生成的 MeshCall Kotlin 契约（--check 用于 CI，不加参数重新生成）
./scripts/sync-contracts.sh --check

# 2. 运行 :core 全部纯 JVM 单测
./gradlew :core:test

# 3. 构建并同步纯 Next.js 移动端静态包（Release 强制校验；Debug 未同步时回退内置占位页）
./scripts/sync-web-embed.sh --build

# 4. 运行发布前 6 阶段检查 + Debug APK 构建
./scripts/preflight-release.sh
```

## 多版本 Android System WebView 兼容性测试

Android 真机的 **Android System WebView** 会通过商店独立升级，版本跨度极大；而 Android SDK 模拟器镜像自带的 WebView 往往长期停留在旧版（例如 M133），与线上真机（M139+ / M144+）存在显著的行为分水岭。因此凡涉及 **WebView 宿主、输入法（IME）跟滚与安全区、底部 Sheet 嵌套滚动、或 `web-v3` 移动端嵌入样式/滚动逻辑** 的改动，**切勿只测单一版本模拟器**，请务必覆盖多个 WebView 版本区间并在提测/汇报时注明实测的 WebView 版本号：

| WebView 版本区间 | 关键行为差异 | 必测场景 |
| --- | --- | --- |
| **旧版（`≤ M138`，如典型 AVD 自带 M133）** | WebView 不处理 `WindowInsets.Type.ime()`，视口高度保持不变；`overscroll-behavior` 仅对实际可滚容器生效 | 对话页底部与历史位开/合输入法、终端扩展键栏、侧栏面板滚动、网页表单输入 |
| **M139+（含 M144+ 全非全屏 WebView）** | Chromium `AwDisplayCutoutController` 开始拦截 `Type.ime()` 并自动缩放视口（配合 `interactive-widget=resizes-content` 会同步收缩布局视口），若原生同时将键盘高度计入 `--aa-inset-bottom` 会造成双重扣除 | 对话页底部开/合输入法（正文紧贴输入框上方，无顶部大面积纯黑空白）、终端面板开键盘不压扁、切至云盘/设备设置网页 `<input>` 仍可正常避让键盘 |
| **M144+** | CSS `overscroll-behavior` 开始对非滚动 `overflow: hidden` 元素生效（如 `.truncate` 文件名），通配声明会锁死触摸滚动链 | 对话侧边面板（文件树、Git 改动、代码预览）直接按住截断文字垂直拖动、横向代码块滚动、Sheet 拖拽关闭不冲突 |

### 查看与多版本测试建议

```bash
# 查看当前模拟器或真机实际生效的 Android System WebView 版本
adb shell dumpsys webviewupdate | grep -E "Current WebView package|Preferred WebView package"
```

- **优先方案**：至少在 **旧版 WebView（`≤ M138`）** 与 **最新正式版 WebView（`≥ M144`）** 两套环境各跑一遍核心链路（可在另一台 AVD 上升级 Android System WebView，或在真机上安装最新正式版 WebView 实测）。
- **补充方案**：若本地仅有一套旧版模拟器，对纯 Web 嵌入层的 CSS / 触摸滚动链改动可同步使用高版本 Chromium（如 Playwright 真触摸模式）做对照实测，并在交付说明中明确列出已测 WebView 版本与仍待真机新版 WebView 复核的项。

## CI 正式签名与发布配置

Release 构建（`:app:assembleRelease` / `:app:bundleRelease`）**严禁静默回退到 debug 签名**，同时会强制校验 `app/src/main/assets/web-embed/index.html` 与 `_next/static/` 已就绪。

### 环境变量与 Gradle 参数一览

| 用途 | 环境变量 | Gradle 属性（优先级更高） | 说明 |
| --- | --- | --- | --- |
| Keystore 路径 | `ANDROID_KEYSTORE_PATH` | `-Paa.keystorePath` | 正式签名 `.jks` / `.keystore` 文件路径（绝对路径或相对 `android-v3/`） |
| Keystore 密码 | `ANDROID_KEYSTORE_PASSWORD` | `-Paa.keystorePassword` | Keystore 密码 |
| Key Alias | `ANDROID_KEY_ALIAS` | `-Paa.keyAlias` | 签名密钥别名 |
| Key 密码 | `ANDROID_KEY_PASSWORD` | `-Paa.keyPassword` | 私钥密码 |
| 允许未签名 Dry-Run | `AA_ALLOW_UNSIGNED_RELEASE=1` | `-Paa.allowUnsignedRelease=true` | 仅限未配置任何正式签名变量时的 CI dry-run；缺签名且未显式允许时构建直接失败 |
| 版本名 | `AA_ANDROID_VERSION_NAME` | `-Paa.versionName` | 默认由 `bump-v3-version.mjs` 同步（当前 `3.0.0-beta.9`） |
| 版本号 | `AA_ANDROID_VERSION_CODE` | `-Paa.versionCode` | 正整数（按 SemVer 自动派生，当前 `300002009`），供 CI 覆写 |
| JPush AppKey | `AA_JPUSH_APP_KEY` | `-Paa.jpushAppKey` | 可选；未配置时推送自动降级为 NoOp |
| MeshCall JVM 源码目录 | `MESHCALL_JVM_DIR` | `-Paa.meshcallJvmDir` | Linux CI 检出 `meshcall-jvm` 0.5.1 的路径 |

> `.gitignore` 已屏蔽 `local.properties`、`keystore.properties`、`*.jks`、`*.keystore`、`*.p12`，`preflight-release.sh` 也会拦截任何被误跟踪的密钥文件。

### Linux CI 无 `local.properties` 正式发布命令示例

```bash
export JAVA_HOME=/path/to/jdk-17
export ANDROID_HOME=/path/to/android-sdk
export MESHCALL_JVM_DIR=/path/to/meshcall-jvm

# 1. 构建并同步纯 Next.js 移动端嵌入包
./android-v3/scripts/sync-web-embed.sh --build

# 2. 跑纯 JVM 单测
(cd android-v3 && ./gradlew :core:test)

# 3. 正式签名构建 Release APK / AAB（注入版本号与可选 JPush Key）
(cd android-v3 && \
  ANDROID_KEYSTORE_PATH="$RUNNER_TEMP/release.jks" \
  ANDROID_KEYSTORE_PASSWORD="$ANDROID_KEYSTORE_PASSWORD" \
  ANDROID_KEY_ALIAS="$ANDROID_KEY_ALIAS" \
  ANDROID_KEY_PASSWORD="$ANDROID_KEY_PASSWORD" \
  AA_ANDROID_VERSION_NAME="3.0.0" \
  AA_ANDROID_VERSION_CODE="30000" \
  AA_JPUSH_APP_KEY="${AA_JPUSH_APP_KEY:-}" \
  ./gradlew :app:assembleRelease :app:bundleRelease)
```

未配置签名凭据时若只需跑 CI dry-run（产出 `app-release-unsigned.apk`）：

```bash
(cd android-v3 && ./gradlew :app:assembleRelease -Paa.allowUnsignedRelease=true)
```

## 推送通知（JPush 极光推送）

- 应用启动时**绝不**在 `Application.onCreate()` 初始化极光 SDK。
- 仅在用户显式同意隐私政策、登录成功、且控制面 `GET /push/config` 返回 `android_route == "jpush"` 时，才通过 `AndroidJPushTokenProvider` 延迟初始化并上报 `PUT /push/token`（`platform: "android"`）。
- 构建带 JPush Key 的包时，通过 `AA_JPUSH_APP_KEY` 或 `-Paa.jpushAppKey=<your-app-key>` 传入（未配置时自动降级为 NoOp）。

## 安全边界

- X25519 私钥、Refresh Token、设备 TrustStore 公钥钉扎存于 **Android Keystore (AES-256-GCM)**，`allowBackup="false"`，**绝不进入 WebView / JS**。
- WebView 托管在本地 `https://appassets.androidplatform.net/`（严格 CSP 屏蔽外网），所有业务 RPC 仅放行 7 个设备业务服务，HTTP 代理仅允许单 `/` 开头的相对路径。
- 端到端加密设备强制校验 `Noise_IK` 隧道与 TrustStore 指纹；服务端退回 `normal` 或公钥变更时拒绝静默降级并弹出显式确认或引导重新 SAS 配对；退出共享或被远端撤销时自动清除本地信任记录。
