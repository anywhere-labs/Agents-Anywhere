# Agents Anywhere — HarmonyOS v3 (`harmony-v3`)

原生纯血鸿蒙（HarmonyOS NEXT / ArkTS + ArkUI + `ArkWeb`，API 12+）客户端，以 `ios-v3/` 为视觉与交互基准对齐。

## 架构分层

- **`core/`（`@aa/core` HAR）**：纯原生控制面与设备隧道核心（绝不暴露给 `ArkWeb`）
  - 6 个由 `meshcall` 代码生成器生成的严格 ArkTS 强类型客户端（`ControlClient`、`DeviceClient`、`AgentsClient`、`TerminalsClient`、`LogsClient`、`PreviewsClient`）
  - `ControlHttpClient` + `AuthSession`（支持云端/自托管自动 `/api/control` 探测、OIDC RFC 8628 Device Flow、本地登录注册、移动端扫码登录、单飞 Token 续期、X25519 本机身份密钥对、受控 HTTP 代理）
  - `ControlPlaneClient` + `DeviceTunnelPool`（7 个业务服务白名单 + 严格 `Noise_IK` E2EE，零明文降级）
  - `SasProtocol`（Commit-Reveal 8 位 Crockford Base32 安全码，与 `contracts/aa-v3/sas-vectors.json` 字节级对齐）与 `TrustStore`
  - `NativeBridgeProtocol`（`aa.native/3` 双向批处理队列与错误码映射）与 `DevicePalette`（16 色设备色板）
- **`entry/`（HAP，`dev.agentsanywhere.v3`）**：原生 ArkUI 壳层 + 单实例 `ArkWeb`（`HarmonyAA` JSProxy + `onInterceptRequest` + `connect-src 'none'` 严格 CSP）
  - Page 1：`SignInPage`（欢迎页、`Caveat` 品牌字标、手动登录云端/自托管/浏览器设备流/本地账号/成功结果页、扫码登录、局域网入口、隐私政策）
  - Page 2：`MainShellPage` + `SidebarView`（手机侧滑抽屉 / 折叠屏与平板双栏分屏、`+ 新对话` / `云盘` / `工作设备` / `置顶` / `最近` + 底部悬浮毛玻璃账号设置栏）
  - Page 3：`EmbeddedWebHost` + `FloatingTopBar` + `FloatingChatComposer`（托管 `web-v3/out-mobile` 静态包与 `aa.native/3` 桥接）
  - Page 4：`NewSessionView`（居中「新对话」+ 线框胶囊选择设备/Agent/工作目录 + 底部悬浮输入框）
  - Page 5：`SasPairingSheet` + `AddDeviceGuideSheet`（端到端加密 8 位安全码配对与实连校验）
  - Page 6：`AccountSettingsSheet` + `DeviceSettingsSheet`（外观跟随系统/浅色/深色、语言、信任列表、设备改名与 16 色板、退出登录）

## 本地开发与模拟器运行

前置条件：已安装 macOS DevEco Studio（含 ArkTS SDK、`ohpm`、`hvigorw`、`hdc`），并在同级目录检出 `meshcall`（含 `meshcall-arkts`）。

```bash
# 1. 同步本地 meshcall-arkts 模块到被忽略的 vendor/
./harmony-v3/scripts/bootstrap.sh

# 2. 重新生成 6 个强类型 ArkTS 契约客户端（如有服务变更）
./harmony-v3/scripts/sync-contracts.sh

# 3. 构建并同步 web-v3 移动端嵌入包到 rawfile/web-embed/
./harmony-v3/scripts/sync-web-embed.sh --build

# 4. 编译、离线签名、安装并启动到已连接的 HarmonyOS 模拟器（可选 --screenshot 输出截图）
node ./harmony-v3/scripts/run-emulator.mjs
```

> 调试预览模式（无需登录服务器即可预览工作台 UI）：
> `hdc shell aa start -a EntryAbility -b dev.agentsanywhere.v3 --ps debugPreview 1`
