# iOS 与 iPadOS 开发指南

先在现有导航中走一遍操作，看看用户从哪里进入、完成后回到哪里。优先复用系统控件、手势和已有组件。业务语义与 Android 一致，窗口布局、键盘和返回方式遵循 Apple 平台习惯。下文路径和命令均相对本目录。

## 先找状态的所有者

- **跨页面、跨设备的行为**放在 [AAClientCore](Packages/AAClientCore/Sources/AAClientCore/)。[AppKernel](Packages/AAClientCore/Sources/AAClientCore/Kernel/AppKernel.swift) 负责作用域、服务和账号资源的生命周期。业务规则应能注入内存替身，在没有界面的环境运行。不要把 UIKit、SwiftUI 或系统通知直接引进内核。
- **应用装配**由 [AppShellAssembly](AgentsAnywhere/App/AppShellAssembly.swift) 连接系统能力和内核。视图按需观察导航、工作区、设置或对话的 [Store](AgentsAnywhere/Stores/)。不要让装配对象转发所有属性和业务方法。退出账号或切换工作区时释放旧订阅和任务。
- **以局域网连接为例**，发现能力看 [LanDiscoveryService](Packages/AAClientCore/Sources/AAClientCore/Services/LanDiscoveryService.swift)，设备操作看 [WorkspaceStore 的 LAN 扩展](Packages/AAClientCore/Sources/AAClientCore/Stores/WorkspaceStore+LanActions.swift)，网络路径判断看 [LanTopologyEngine](Packages/AAClientCore/Sources/AAClientCore/Topology/LanTopologyEngine.swift)。避免视图再维护一份连接状态。

## 原生与嵌入页的分工

- 导航和侧栏看 [Shell](AgentsAnywhere/Shell/)，输入、附件和审批看 [Conversation](AgentsAnywhere/Conversation/)。已有的跨端内容页优先复用，平台手势、键盘、通知和系统授权留在原生侧。
- 嵌入页问题先区分 [宿主视口和手势](AgentsAnywhere/Shell/EmbeddedWebPageViewController.swift)、[WebView 复用](AgentsAnywhere/Web/WebViewPool.swift) 和网页布局。避免两层重复补偿键盘或安全区。验证切换会话后焦点、草稿、滚动位置和回退路径。
- 保持 `aa-app://app/` 的本地资源边界与 `connect-src 'none'`。私钥、刷新令牌和设备信任记录只存本机 Keychain（`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`），不进 iCloud、WebView 或 JS。已加密设备强制 `Noise_IK`，不能降级到明文，推送剥离 `session_id`。

## 按影响验证

首次在本目录运行 `./scripts/bootstrap.sh --clone`。协议变化时用 `./scripts/sync-contracts.sh` 生成 Swift 客户端，新增响应字段可选解码，覆盖旧端缺字段的情况。

```bash
./scripts/sync-contracts.sh --check
(cd Packages/AAClientCore && swift test)
```

- 生命周期测试可参考 [AppKernelIntegrationTests](Packages/AAClientCore/Tests/AAClientCoreTests/AppKernelIntegrationTests.swift)。连接变更要验证断网重连、后台恢复和设备切换。
- 界面变更按影响检查 iPhone、iPad 分屏或窗口缩放、深浅色、大字号与键盘。推送、灵动岛和真实后台行为注明真机覆盖情况。嵌入页需重新导出同通道 Web 包，确认实际加载了新资源。
- 发布前检查主应用和扩展的版本、构建号、隐私清单和嵌入包。使用[发布预检](scripts/preflight-release.sh)前核对当前通道的 Web 目录。签名 Team ID 和本地 Bundle 前缀只放在忽略的 `Config/LocalSigning.xcconfig`，不要写入项目文件或提交签名凭据。
