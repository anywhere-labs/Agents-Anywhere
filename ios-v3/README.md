# Agents Anywhere v3 · iOS / iPadOS (`ios-v3`)

原生 SwiftUI / UIKit 液态玻璃外壳 + 本地签名 `web-v3` 嵌入内容视图的 iOS / iPadOS 客户端（iOS 18+，iOS 26 起启用系统 Liquid Glass）。完整架构设计见 [docs/v3/ios-v3-architecture.md](../docs/v3/ios-v3-architecture.md)。

## 架构概览

- **`Packages/AAClientCore/`**：纯 Swift 6 核心包（可在 macOS 独立跑 `swift test`）：
  - `Generated/`：由 `scripts/sync-contracts.sh` 从 `server-v3/generated/aa-v3-control.meshcall.json` 和 `connector-v3/generated/aa-v3-connector.meshcall.json` 生成的强类型 Swift MeshCall 客户端（禁止手改）；
  - `Auth/`：`local` + `oidc`（`ASWebAuthenticationSession`）认证、Keychain 持久化、单飞 Token 刷新与严格相对路径 HTTP 代理；
  - `AAP/`：第一方 AAP v0.1（`aap.v1.Agents` + `aap.v1.Sessions`）客户端与轻量元数据解码，原始流零损耗透传 WebView；
  - `Mesh/`：`ControlPlaneClient`、`DeviceTunnelPool`（纯 `Noise_IK` 端到端加密与防降级、7 业务服务白名单）、`SessionMerge`（已通过 `contracts/aa-v3/session-merge-vectors.json` 全量用例）；
  - `Security/`：Keychain `SecretStore`（`AfterFirstUnlockThisDeviceOnly`，不同步 iCloud）、`TrustStore`、Commit-Reveal 8 位 Crockford Base32 SAS 配对引擎（已通过 `contracts/aa-v3/sas-vectors.json` 字节级校验）；
  - `Push/`：APNs 直连 + JPush 双通道协调器（按 `GET /push/config` 自动匹配通道）；
  - `Cache/`：离线只读缓存（设备/会话列表与原始 AAP 快照）；
  - `Bridge/`：`aa.native/3` 双向桥接协议（16ms 合批、原生顶栏 `chrome.actions` 与原生浮层 `ui.*` 接管）。
- **`AgentsAnywhere/`**：App 宿主，保留 v2 标志性的 `ShellViewController` 卡片式左侧滑抽屉 + `AppGlassButton` 液态玻璃组件，所有页面（含设备页、云盘页等 WebView 功能页）统一使用原生液态玻璃顶部导航栏与 `setContentScrollView` 穿透效果。

## 准备与验证

```bash
cd ios-v3

# 1. 链接同级目录的 meshcall-swift v0.5.1+
./scripts/bootstrap.sh

# 2. 校验生成的 Swift MeshCall 客户端与上游契约一致
./scripts/sync-contracts.sh --check

# 3. 运行 AAClientCore Swift 6 单元测试（含 SAS 与 SessionMerge 跨语言向量）
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
(cd Packages/AAClientCore && swift test)

# 4. 编译 iOS Simulator App
xcodebuild -project AgentsAnywhere.xcodeproj -scheme AgentsAnywhere \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro' \
  CODE_SIGNING_ALLOWED=NO build
```
