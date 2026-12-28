# Android 开发指南

先看手机、平板和折叠屏在当前窗口宽度下如何完成同一件事。复用现有 Compose 组件和系统返回行为，保持与 iOS 一致的业务语义。路径和命令均相对本目录。

## 先判断改哪一层

| 任务 | 入口与边界 |
| --- | --- |
| 会话合并、协议、设备状态、同步策略 | [纯 Kotlin Core](core/src/main/kotlin/dev/agentsanywhere/v3/core/)。[AppKernel](core/src/main/kotlin/dev/agentsanywhere/v3/core/kernel/AppKernel.kt) 管理作用域和服务，规则能在纯 JVM 验证，不引入 Android SDK、Compose 或实际文件与网络操作。 |
| 系统能力和应用生命周期 | [AppShellAssembly](app/src/main/java/dev/agentsanywhere/v3/AppShellAssembly.kt) 装配内核与平台实现。推送、权限、保活和系统回调放到平台侧，账号切换和退出时释放旧资源。 |
| 界面、输入框、面板 | [界面](app/src/main/java/dev/agentsanywhere/v3/ui/) 按需订阅[独立 Store](app/src/main/java/dev/agentsanywhere/v3/stores/)。导航、工作区、设置、对话各管自己的状态。不要把可观察状态集中到装配对象或在重组时重复启动任务。 |
| 原生与嵌入页衔接 | [桥接与 WebView 池](app/src/main/java/dev/agentsanywhere/v3/bridge/)。复用页面前检查当前账号、会话、焦点和旧回调。网页自身的展示问题回到同通道 Web 嵌入页处理。 |

## 键盘和滚动要看实际 WebView

先用 `adb shell dumpsys webviewupdate` 确认内核版本。系统版本相同的两台设备也可能使用不同的 WebView。

- 改 WebView 宿主、输入法跟滚、安全区、`AASheet` 嵌套滚动或移动端嵌入 CSS 时，尽量覆盖旧版（≤ M138）和新版（≥ M139，特别是 ≥ M144）。M139 起重点检查视口是否已被 IME 缩小，避免原生和网页各扣一次键盘高度。M144 起检查 `overflow: hidden` 上的 `overscroll-behavior` 是否截断滚动链。
- 在长对话末尾和已上滑阅读时分别开合键盘，再试面板里的列表滚动、返回和旋转。检查最后一条消息能否看全、输入框是否跳动、阅读位置是否被抢走。汇报设备、实测 WebView 版本及未覆盖的版本。

## 隐私与兼容

- 私钥、刷新令牌和信任记录使用 Android Keystore 保护的加密存储，保持 `allowBackup="false"`，不能传到 WebView 或 JS。加密设备强制 `Noise_IK`，不允许明文回退。
- 不在 `Application.onCreate()` 初始化 JPush。仅在用户同意隐私政策、登录成功且 `/push/config` 返回 `android_route == "jpush"` 时初始化。
- [共享 JSON 配置](core/src/main/kotlin/dev/agentsanywhere/v3/core/Json.kt) 保持 `ignoreUnknownKeys = true`，新增字段提供安全默认值并验证旧数据。契约用 `./scripts/sync-contracts.sh` 生成，不手改生成物。

## 按影响验证

用 JDK 17。纯业务逻辑先跑 `./gradlew :core:test`，生命周期可参考 [AppKernelIntegrationTest](core/src/test/kotlin/dev/agentsanywhere/v3/core/kernel/AppKernelIntegrationTest.kt)。嵌入页变化后先运行 `./scripts/sync-web-embed.sh --build`，确认 APK 用的是这次构建的页面。

```bash
./scripts/sync-contracts.sh --check
./gradlew :core:test :ui-kit:testDebugUnitTest :app:testDebugUnitTest :app:assembleDebug
```

改组件库时补跑 `./gradlew :ui-kit:assembleDebug :ui-kit-sample:assembleDebug`。推送与保活需验证通知权限、后台恢复与目标厂商真机表现。发布前运行 `./scripts/preflight-release.sh`，检查嵌入包和签名。Release 禁止回退到 Debug 签名，勿提交 `local.properties`、`keystore.properties`、密钥库或 `web-embed/`。
