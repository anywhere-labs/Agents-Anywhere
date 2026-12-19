# Agents Anywhere — HarmonyOS v3 (`harmony-v3`)

原生纯血鸿蒙（HarmonyOS 7 / ArkTS + ArkUI + `ArkWeb`，API 26）客户端，以 `ios-v3/` 与 `android-v3/ui-kit/` 为像素与交互基准对齐。

## 架构分层

- **`core/`（`@aa/core` HAR）**：纯原生控制面与设备隧道核心（绝不暴露给 `ArkWeb`）
  - 6 个由 `meshcall` 代码生成器生成的严格 ArkTS 强类型客户端（`ControlClient`、`DeviceClient`、`AgentsClient`、`TerminalsClient`、`LogsClient`、`PreviewsClient`）
  - `ControlHttpClient` + `AuthSession`（支持云端/自托管自动 `/api/control` 探测、OIDC RFC 8628 Device Flow、本地登录注册、移动端扫码登录、单飞 Token 续期、X25519 本机身份密钥对、受控 HTTP 代理）
  - `ControlPlaneClient` + `DeviceTunnelPool`（7 个业务服务白名单 + 严格 `Noise_IK` E2EE，零明文降级）
  - `SasProtocol`（Commit-Reveal 8 位 Crockford Base32 安全码，与 `contracts/aa-v3/sas-vectors.json` 字节级对齐）与 `TrustStore`
  - `NativeBridgeProtocol`（`aa.native/3` 双向批处理队列与错误码映射）与 `DevicePalette`（16 色设备色板）
- **`entry/`（HAP，`dev.agentsanywhere.v3`，`compatibleSdkVersion: 26.0.0`, `targetSdkVersion: 26.0.1`）**：
  - **`uikit/`**：原生 HarmonyOS 7 UIKit 原语层，与 `ios-v3/Components` / `android-v3/ui-kit` 1:1 对齐
    - `GlassMaterial`：真机启用原生 `uiMaterial.ImmersiveMaterial`（`ohos.arkui.UIMaterial.state = enable`），模拟器（`express_display` 无写回）与 `SMOOTH` 档位自动切换为硬件 GPU `backgroundEffect` + 高光描边 + 软阴影
    - `GlassButtons`（`AppGlassButton`、`AppGlassCircleButton`、`GlassCapsule`）与 `GlassToolbarGroup`
    - `SoftEdgeOverlay`（硬件 `linearGradientBlur` + 余弦 S 曲线渐进柔边，对齐 iOS `.scrollEdgeEffectStyle(.soft)`）
    - `InsetGroupedList`（`.insetGrouped` 分组卡片、缩进分割线、原生黑白 `Toggle`）
    - `PillStopSlider`（同心胶囊分段滑条 + 触感震动反馈）与 `GlassToast`
  - **共享图标库（153 个矢量 SVG）**：由 `scripts/sync-symbols.mjs` 从 `ios-v3/Design/Symbols.json` 与 `web-v3/components/workbench/agent-marks.ts` 自动同步 144 个语义 Lucide 图标 + 27 个 Agent 品牌标志（`AppSymbol` / `SessionAgentIcon`）
  - **页面与壳层**（单实例 `ArkWeb` + `HarmonyAA` JSProxy + `onInterceptRequest` + `connect-src 'none'` 严格 CSP）：
    - Page 1：`SignInPage`（欢迎页、`Caveat` 字标、手动登录/设备流/本地账号/成功页、扫码登录、局域网入口、隐私政策）
    - Page 2：`MainShellPage` + `SidebarView`（手机跟手拖拽 `44vp` 圆角卡片侧滑抽屉 / 折叠屏与平板 `312vp` 双栏分屏、加密设备二阶横滑钻入、原生 `Menu`、底部悬浮 `[✏ 新对话]` + 圆形 `[头像]` 玻璃栏）
    - Page 3：`EmbeddedWebHost` + `FloatingTopBar`（含合并 `GlassToolbarGroup`）+ `FloatingChatComposer`
    - Page 4：`NewSessionView`（居中「新对话」+ 带真实设备/Agent/文件夹矢量图标的线框胶囊 + 原生底部选择面板 + 底部悬浮输入框）
    - Page 5：`SasPairingSheet` + `AddDeviceGuideSheet`（端到端加密 8 位安全码配对与实连校验）
    - Page 6：`AccountSettingsSheet`（原生 `Navigation(NavPathStack)` 推页转场 + `.insetGrouped` 分组卡片 + 原生黑白 `Toggle` + `PillStopSlider`）+ `DeviceSettingsSheet`（改名 + 16 色板）

## 本地开发与模拟器运行

前置条件：已安装 macOS DevEco Studio（含 HarmonyOS API 26 SDK、`ohpm`、`hvigorw`、`hdc`），并在同级目录检出 `meshcall`（含 `meshcall-arkts`）。

```bash
# 1. 同步本地 meshcall-arkts 模块到被忽略的 vendor/
./harmony-v3/scripts/bootstrap.sh

# 2. 同步 152 个跨端 Lucide 与 Agent 矢量图标（校验加 --check）
node ./harmony-v3/scripts/sync-symbols.mjs

# 3. 重新生成 6 个强类型 ArkTS 契约客户端（如有服务变更）
./harmony-v3/scripts/sync-contracts.sh

# 4. 构建并同步 web-v3 移动端嵌入包到 rawfile/web-embed/
./harmony-v3/scripts/sync-web-embed.sh --build

# 5. 编译、离线签名、安装并启动到已连接的 HarmonyOS 模拟器（可选 --screenshot 输出截图）
node ./harmony-v3/scripts/run-emulator.mjs
```

> 调试预览模式（无需登录服务器即可预览工作台 UI，支持 `--ps debugTheme light|dark`）：
> `hdc shell aa start -a EntryAbility -b dev.agentsanywhere.v3 --ps debugPreview 1 --ps debugTheme dark`
