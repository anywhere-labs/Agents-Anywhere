# 安装与首次使用（v3）

连接运行 Agent 的工作设备后，你可以在 macOS、Windows、Linux、iPhone、iPad、Android 与 Web 之间随时查看对话、审阅计划、审批操作、浏览文件与运行终端。以下步骤介绍如何快速上手 **Agents Anywhere v3**。

> 桌面端与网页端内置完整的双语「帮助中心」（在左下角菜单打开或访问 `/help`），涵盖设置分工、网络代理、本地直连、加密与数据边界以及每个内置 Agent 的专项说明。

## 1. 获取客户端

从 [README 下载表](../README.md#下载与入口) 获取对应平台客户端：

- **macOS**：安装 Universal DMG（支持 Apple Silicon 与 Intel），已签名公证并支持静默自动更新。
- **Windows**：安装 x64 桌面端安装包，支持静默原位更新与自动重启。
- **Linux 桌面**：安装 AppImage 或 `.deb`。
- **无界面 Linux 服务器**：运行 `npm install -g anywhere-cli`（同时安装 `anywhere-cli` 与 `orches`）。
- **iOS / iPadOS**：推荐通过 [TestFlight（3.0 最新版）](https://testflight.apple.com/join/GKGaut99) 安装，适配 iPhone、iPad 与 iPhone Duo 折叠屏（iOS / iPadOS 26+）；[App Store](https://apps.apple.com/cn/app/agents-anywhere/id6787125178) 当前仍为旧版 v2，暂不支持连接 3.0。
- **Android**：安装官方 APK（Android 10+ / API 29+），适配手机、平板与折叠屏并支持应用内更新。
- **Web**：直接打开 [v3.agents-anywhere.com](https://v3.agents-anywhere.com)。

## 2. 登录服务并连接工作电脑

推荐登录官方云端服务（或你自己的 Docker 自托管实例），以获得完整的跨设备体验：随时随地远程访问、任务推送与灵动岛实时活动、跨设备同步模型网关配置、云盘大文件传输、端口预览与设备共享。

### 在桌面电脑上开始

1. 打开 **Agents Anywhere Desktop**，首次引导会自动扫描电脑上已安装的编码 Agent，并提供一键托管安装主力 Agent。
2. 点击登录账号（或进入左下角菜单 › **登录**），选择官方云端服务或填入你的自托管服务器地址。
3. 首次将电脑上线时，选择这台电脑的保护级别（随时可在 **设备设置 › 远程与加密** 中切换）：
   - **标准保护**：传输全程加密，云端不保存对话正文与代码文件，仅临时保留会话标题、设备名、Agent 名称与待办进度，换设备登录即用。
   - **端到端加密**：只有经你核对 8 位安全码批准的设备才能连接，服务器无法获取会话标题、目录名与对话内容。

### 在无界面 Linux 服务器上接入

```bash
npm install -g anywhere-cli
anywhere-cli login
anywhere-cli serve
# 首次上线选择保护级别（normal 或 encrypted）：
anywhere-cli online --mode normal
```

可通过 `systemd`、`tmux` 或 `screen` 保持 `anywhere-cli serve` 在后台运行，并用 `anywhere-cli config` 在命令行直接管理本机 Agent 的模型配置。

### 手机与平板快速接续

- **扫码快速登录（需 3.0.0 及以上版本）**：在已登录的桌面端或网页端打开左侧栏 **手机连接 › 已下载，扫码登录**（或左下角账号菜单 › **手机扫码登录**），用 **3.0.0 及以上版本**的 iOS / Android 客户端里的「扫码登录」扫描二维码并在桌面端点击 **批准登录** 即可免输地址与密码。如手机尚未安装或装的是旧版（v2），点击弹窗中的 **下载最新版（3.0.0+）** 后用**手机自带相机**扫下载二维码安装，装完点 **我已下载** 即可直接继续扫码登录。
- **本地直连（同一 Wi-Fi / Tailscale 内网）**：如果设备处于同一局域网或 Tailscale 等虚拟内网，也可在电脑的 **设备设置 › 本地直连** 开启「允许局域网连接」并扫码配对（离线模式同样可用，全程强制端到端加密，并支持单跳中转访问同网其他工作站）。

## 3. 接入内置编码 Agent 与自定义 ACP / AAP Agent

Agents Anywhere v3 内置 **19 款**编码 Agent 的自动发现、一键安装与版本更新：

- **原生 AAP 深度适配（5 款）**：Claude Code、Codex、DeepSeek Harness（DSH）、WorkBuddy、Pi
- **内置 ACP 目录（14 款）**：Antigravity、Oh My Pi（`omp`）、OpenCode、Cursor、GitHub Copilot、Qoder、CodeBuddy、Qwen Code、Kimi Code、MiniMax Code、Kilo Code、Goose、Amp、Auggie
- **更多外部 Agent**：可在设备页添加任意兼容 **ACP（Agent Client Protocol）** 或开源 **[AAP（Anywhere Agent Protocol）](https://github.com/anywhere-labs/anywhere-agent-protocol)** 的自定义命令行 Agent。

### 连接 DeepSeek Harness（DSH）

- **DSH Next**：已内置 Agents Anywhere 插件，在 DSH Next 插件页面启用开关后，再在 Agents Anywhere 设备页打开 DeepSeek Harness 开关即可同步。
- **官方 DSH 桌面版**：请前往独立的 DSH 桥接插件仓库 **[`anywhere-labs/dsh-agent-bridge`](https://github.com/anywhere-labs/dsh-agent-bridge)**（npm 包 `@agents-anywhere/dsh-agent-bridge`）按说明安装启用。

### 配置模型来源

每个 Agent 可自由使用其官方账号订阅，或在 **设置（⌘,）› 账号与云端 › 模型网关** 中集中配置 Tokens Anywhere 或自定义多协议供应商，直接以原生格式写入 **13 款**支持自定义网关的 Agent 配置文件（零后台本地代理、首次接管前自动保存不可覆盖的原始备份，随时一键恢复）。

## 4. 常见问题排查

- **手机扫码登录报错或毫无反应（旧版 v2 升级排查）**：
  - **提示「不是 Agents Anywhere 移动端登录二维码」/「无效二维码」**（常见于旧版 v2 iOS，含 App Store 旧版）或 **提示「请求失败 / 404」且电脑一直没反应**（常见于旧版 v2 Android）：说明手机端仍是 2.x 旧版。请点弹窗里的 **下载最新版（3.0.0+）**，用**手机自带相机**（不要在旧版 App 里扫）扫描下载二维码前往官网安装（iPhone / iPad 通过 **TestFlight** 安装 3.0，Android 下载最新 APK 覆盖安装），装完点 **我已下载** 再用新版 App 扫码。
  - **拿手机自带相机或微信扫了登录二维码，只看到一串文字**：登录二维码必须用 **Agents Anywhere 3.0 App 内的「扫码登录」**来扫；下载二维码才用系统相机扫。
  - **电脑登录提示账号不对或「忘记密码」收不到验证码邮件**：3.0 使用全新账号体系，2026 年 12 月前注册的旧版账号已停用，请直接使用手机号 / 第三方一键登录或重新注册新账号。
  - **二维码提示过期 / 想免登录局域网直连**：过期请点 **刷新二维码**；免登录局域网请改扫电脑 **设备设置 › 本地直连** 的局域网配对码（详见应用内帮助中心 `/help/mobile#troubleshooting`）。
- **电脑在手机或网页端显示离线**：确认工作电脑未进入系统休眠、网络连接正常且桌面端（或 `anywhere-cli serve`）仍在运行；可在 **设备设置 › 通用** 调大「空闲休眠」时长或设为永不休眠。
- **开启 VPN / 代理后软件或某个 Agent 连不上**：软件内三处网络代理彼此完全隔离——软件自身连接在 **设置 › 此应用 › 通用 › 网络代理**；交互终端在 **设备设置 › 通用 › 终端代理**；单个 Agent 调用模型在 **Agent 设置 › 通用 › 网络代理**（修改后点击重启生效）。
- **已配对的加密设备出现黄色「连接已暂停」告警**：说明客户端曾以端到端加密记住该设备，但服务端当前报告它变为标准保护。请先到该电脑本机的 **设备设置 › 远程与加密** 核实是否为你本人修改。
- **自托管服务健康检查**：访问 `https://<你的域名>/api/control/healthz`，正常应返回 HTTP 200 JSON。

更多排障与产品细节请见应用内帮助中心（`/help`）或通过 [GitHub Issues](https://github.com/anywhere-labs/Agents-Anywhere/issues) 反馈（提交日志前请务必移除个人令牌与密钥）。
