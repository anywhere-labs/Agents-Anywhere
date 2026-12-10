# Agents Anywhere v3 — Android 客户端 (`android-v3`)

Agents Anywhere v3 Android 原生客户端，与 `ios-v3` 共享 **Liquid Glass 液态玻璃设计系统**、**MeshCall v0.5.1 + 第一方 AAP v0.1 + Commit-Reveal 8 位 SAS 端到端加密协议**，以及 **纯 Next.js 移动端静态导出嵌入包（`AA_MOBILE_EMBED=1` + `aa.native/3` 双向桥接）**。

> 完整架构设计与三端契约见：[docs/v3/android-v3-architecture.md](../docs/v3/android-v3-architecture.md)

## 模块结构

| 目录 / 模块 | 职责 |
| --- | --- |
| `core/` | 纯 JVM Kotlin 核心库（无 Android 依赖，可独立 `./gradlew :core:test`）：OIDC/Local 认证、`ControlPlaneClient`、`DeviceTunnelPool`（严格 E2EE 防降级 + 7 服务白名单）、`AapAgentsClient`/`AapSessionsClient`、Commit-Reveal 8 位 Crockford Base32 SAS 配对、`SessionMerge`、`PushCoordinator`、`LocalCache`、`aa.native/3` 协议与 `BridgeTransportDispatcher`（含终端双向流 `term.*`） |
| `core/.../generated/` | 由 `scripts/sync-contracts.sh` 从 `server-v3/generated/` 与 `connector-v3/generated/` 自动生成的强类型 Kotlin MeshCall 客户端（严禁手改） |
| `app/` | Jetpack Compose + Kyant Backdrop 液态玻璃原生外壳（`SidebarDrawer`、登录、SAS 配对、新建对话、设置、对话顶栏/审批 Dock/Composer、辅助懒加载 Sheet WebView + 终端扩展键栏、设备页/云盘通用原生液态玻璃外壳与原生浮层接管） |
| `scripts/` | `sync-contracts.sh`（契约代码生成与 `--check` 校验）、`sync-web-embed.sh`（将 `web-v3/out-mobile/` 同步至 `app/src/main/assets/web-embed/`） |

## 开发环境要求

- **JDK 17**（macOS Homebrew 示例）：
  ```bash
  export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home
  ```
- **Android SDK**：`compileSdk 37` / `minSdk 29` / `targetSdk 36`，本地创建 `android-v3/local.properties`（已 `.gitignore`，切勿提交）：
  ```properties
  sdk.dir=/Users/<you>/Library/Android/sdk
  ```
- **Sibling `meshcall-jvm` 0.5.1**：`settings.gradle.kts` 默认通过 `includeBuild("../../meshcall/meshcall-jvm")` 接入（也可用 `-PmeshcallJvmDir=/path/to/meshcall-jvm` 覆盖）。
- **网络与镜像**：`settings.gradle.kts` 已内置 Google Maven Central 镜像，`gradle.properties` 已固定 TLS 1.2，不提交 lockfile。

## 常用命令

```bash
cd android-v3
export JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home

# 1. 核对生成的 MeshCall Kotlin 契约（--check 用于 CI，不加参数重新生成）
./scripts/sync-contracts.sh --check

# 2. 运行 :core 全部纯 JVM 单测（含 SAS & SessionMerge 跨语言测试向量、桥接安全单测）
./gradlew :core:test

# 3. 同步纯 Next.js 移动端静态包（可选；未同步时自动回退内置占位壳页面）
./scripts/sync-web-embed.sh --build

# 4. 构建 Debug APK
./gradlew :app:assembleDebug
```

## 推送通知（JPush 极光推送）

- 应用启动时**绝不**在 `Application.onCreate()` 初始化极光 SDK。
- 仅在用户显式同意隐私政策、登录成功、且控制面 `GET /push/config` 返回 `android_route == "jpush"` 时，才通过 `AndroidJPushTokenProvider` 延迟初始化并上报 `PUT /push/token`（`platform: "android"`）。
- 构建带 JPush Key 的包时，可在 `local.properties` 或 Gradle 参数传入 `-PAA_JPUSH_APP_KEY=<your-app-key>`（未配置时自动降级为 NoOp）。

## 安全边界

- X25519 私钥、Refresh Token、设备 TrustStore 公钥钉扎存于 **Android Keystore (AES-256-GCM)**，`allowBackup="false"`，**绝不进入 WebView / JS**。
- WebView 托管在本地 `https://appassets.androidplatform.net/`（严格 CSP `connect-src 'none'`），所有业务 RPC 仅放行 7 个设备业务服务，HTTP 代理仅允许单 `/` 开头的相对路径。
- 端到端加密设备强制校验 `Noise_IK` 隧道与 TrustStore 指纹；服务端退回 `unencrypted` 或公钥变更时拒绝降级并引导重新 SAS 配对。
