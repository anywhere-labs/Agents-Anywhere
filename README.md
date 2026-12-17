<!-- aa:block id="readme.hero" -->
<p align="center">
  <a href="https://www.agents-anywhere.com/download"><img src="docs/images/readme-hero-zh.webp" alt="Agents Anywhere：跨设备的开源 Agent 工作台，展示 MacBook Pro 三栏工作区与 iPhone Duo 折叠屏展开态，内置 19 款主流 Agent。" width="100%"></a>
</p>

<p align="center">
  <strong>连接工作设备，在桌面、手机、平板和 Web 管理你的所有 AI Agent。</strong>
</p>

<p align="center">
  <a href="https://www.agents-anywhere.com">官网</a> ·
  <a href="#下载与入口">下载客户端</a> ·
  <a href="https://v3.agents-anywhere.com">打开 Web</a> ·
  <a href="docs/zh-CN/README.md">开发与使用文档</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="docs/releases/3.0.0-beta.10.md"><img src="https://img.shields.io/badge/release-v3.0.0--beta.10-222222?style=flat" alt="Release v3.0.0-beta.10"></a>
  <a href="https://www.npmjs.com/package/anywhere-cli"><img src="https://img.shields.io/badge/npm-anywhere--cli-222222?style=flat" alt="npm anywhere-cli"></a>
  <a href="#开源许可"><img src="https://img.shields.io/badge/license-Apache--2.0-222222?style=flat" alt="Apache-2.0"></a>
  <a href="docker/README.md"><img src="https://img.shields.io/badge/self--hosted-Docker-222222?style=flat" alt="Self-host with Docker"></a>
</p>

在工作电脑上安装桌面端或运行 `anywhere-cli`，即可在 macOS、Windows、Linux、iOS、iPadOS、Android 与 Web 统一驱动你的编码 Agent，随时审阅计划、审批操作、浏览工作区与终端。所有任务均在你自己的设备上本地执行，详见 [安全与隐私](#安全与隐私)。

> [!NOTE]
> **v3 即将正式发布**：当前 v2 为旧版本，官网目前仍以 v2 为主。如需抢先体验全新 **v3**（桌面端安装包、Android APK 与 CLI），请先前往 [**GitHub Releases**](https://github.com/anywhere-labs/Agents-Anywhere/releases) 下载最新预发布版本（iOS / iPadOS 可通过 [TestFlight](https://testflight.apple.com/join/GKGaut99) 体验，Web 端可直接访问 [v3.agents-anywhere.com](https://v3.agents-anywhere.com)）。
<!-- /aa:block -->

<!-- aa:block id="readme.agents" -->
## 一个工作台，驱动全部编码 Agent

<p align="center">
  <img src="docs/images/readme-agents-zh.webp" alt="Agents Anywhere 内置兼容的 19 款主流编码 Agent 图标阵列（Claude Code、Codex、Antigravity、DeepSeek Harness、Pi、WorkBuddy、Oh My Pi、OpenCode、Cursor、GitHub Copilot、Qoder、CodeBuddy、Qwen Code、Kimi Code、MiniMax Code、Kilo Code、Goose、Amp、Auggie），并兼容更多 ACP v1 / v2 Agent 与 AAP 协议。" width="100%">
</p>

Agents Anywhere 基于我们开源的 **AAP（Anywhere Agent Protocol）**——面向跨设备、多客户端工作台设计的统一协议，覆盖会话历史、实时流式时间线、高风险审批、计划审阅、子代理与能力协商，并内置 **ACP v1 / v2** 桥接。任何遵循 ACP 或 AAP 的外部 Agent 都可以直接接入；欢迎开发者参考与构建：[**`anywhere-labs/anywhere-agent-protocol` →**](https://github.com/anywhere-labs/anywhere-agent-protocol)

<details>
<summary>查看全部 19 款内置 Agent 清单（协议 · 一键安装 · 原生模型网关）</summary>

| Agent | 接入协议 | 一键托管安装 | 原生模型网关直写 |
| --- | --- | --- | --- |
| **Claude Code** | 原生 AAP | ✅ | ✅ |
| **Codex** | 原生 AAP | ✅ | ✅ |
| **DeepSeek Harness** | 原生 AAP | 桌面端 / 桥接插件 | 自有账号（只读诊断） |
| **Pi** | 原生 AAP | ✅ | ✅ |
| **WorkBuddy** | 原生 AAP | 桌面端自动发现 | 自有账号（只读诊断） |
| **Antigravity** | ACP | ✅ | ✅ |
| **Oh My Pi (`omp`)** | ACP | ✅ | ✅ |
| **OpenCode** | ACP | ✅ | ✅ |
| **Cursor** | ACP | ✅ | 自有账号（只读诊断） |
| **GitHub Copilot** | ACP | ✅ | ✅ |
| **Qoder** | ACP | ✅ | 自有账号（只读诊断） |
| **CodeBuddy** | ACP | ✅ | 自有账号（只读诊断） |
| **Qwen Code** | ACP | ✅ | ✅ |
| **Kimi Code** | ACP | ✅ | ✅ |
| **MiniMax Code** | ACP | ✅ | ✅ |
| **Kilo Code** | ACP | ✅ | ✅ |
| **Goose** | ACP | ✅ | ✅ |
| **Amp** | ACP | ✅ | 自有账号（只读诊断） |
| **Auggie** | ACP | ✅ | 自有账号（只读诊断） |

> 原生模型网关同时支持 `Gemini CLI` 直写，共计 **13 款**；各 Agent 能力按协议动态呈现，模型账号与计费遵循对应工具规则。[DeepSeek Harness 桥接插件仓库（`dsh-agent-bridge`）→](https://github.com/anywhere-labs/dsh-agent-bridge)

</details>
<!-- /aa:block -->

<!-- aa:block id="readme.mobile" -->
## 移动端：iOS、iPadOS 与 Android

<p align="center">
  <img src="docs/images/readme-mobile.webp" alt="iPhone、Android 手机、iPad、iPhone Duo 折叠屏与 Android 平板原生客户端真实截图：覆盖对话、高风险命令审批卡片与跨设备 Agent 管理。" width="100%">
</p>

离开工位后，通过 **iOS 灵动岛实时进度**与**高风险审批即时推送**第一时间跟进任务、批准命令或审阅计划；在 iPad、**iPhone Duo** 折叠屏或 **Android 平板**分栏工作区对照日志与管理设备，回到电脑无缝接着做。在同一 Wi-Fi 或 Tailscale 内网下，还可开启免云端中转的**本地直连**（离线亦可直接配对使用）。**手机负责控制，工作电脑负责执行。**

> 也许你发现了，我们的 Android 和 iOS 看起来「一模一样」，了解更多请见 [Android 客户端说明](android-v3/README.md#ios-parity)。
<!-- /aa:block -->

<!-- aa:block id="readme.orches" -->
## Orches 多 Agent 编排与 `@` 跨设备协同

<p align="center">
  <img src="docs/images/readme-orches-zh.webp" alt="Orches 多 Agent 编排与 @ 跨设备协同：左侧介绍 @ 跨对话引用、跨设备分工与测试、CLI 与 MCP 即装即用，右侧展示 iPhone 端 @ 资源引用选择器。" width="100%">
</p>

比如在 Mac 的 Claude Code 对话里直接 `@windows-pc` 或 `@ios-重构对话`，即可让另一台机器上的 Agent 接力跑完构建测试、回传日志，或把刚写好的方案转给 Codex 互审，全程无需手动切窗口复制上下文。底层由纯 Go 零依赖的 **`orches` CLI** 驱动，本机调用走回环毫秒级直连，默认以极简自然语言返回以节省上下文 Token——详见 [Orches CLI 文档](orches-cli/README.md) 与 [Orches 与 MCP 指南](docs/zh-CN/orches-and-mcp.md)。
<!-- /aa:block -->

<!-- aa:block id="readme.capabilities" -->
---

<a id="可以做什么"></a>

## 核心能力一览

| 你想做的事 | 在 Agents Anywhere v3 中 |
| --- | --- |
| **统一驱动 19+ 款 Agent** | **自动发现、内置运行时择优镜像一键安装与检查更新**；同时兼容任意外部 ACP v1 / v2 与自定义 AAP Agent（[查看 19 款清单](#一个工作台驱动全部编码-agent)）。 |
| **审阅计划与远程审批** | 统一呈现思考过程、文件 Diff、**高风险命令审批与交互式计划审阅卡片**；支持运行中排队、插话引导、上下文压缩进度与订阅用量查询。 |
| **原生直连模型网关** | **零本地代理进程、原子写入 13 款 Agent 原生配置（退出应用后终端照常可用）**；首次接管前自动无损备份，支持跨设备一键应用矩阵与 `anywhere-cli config`。 |
| **本地直连与单跳中转** | 同一 Wi-Fi 或 Tailscale 内网下**免云端端到端直连（离线亦可）**，支持扫码一步配对或 8 位安全码核验；桌面端可按设备开关开启严格单跳安全中转。 |
| **工作区、终端与预览** | 跨设备浏览文件树与 Git 改动、富格式预览、持久交互终端、**带鉴权的本机端口 HTTPS 预览**，以及云盘转存与可撤销短下载链接。 |
| **跨账号分享设备** | 生成可复用分享链接，把工作电脑按需分享给协作者使用对话、文件与终端；实时查看在线状态，**随时一键撤销并立即断开通道**。 |
| **Orches CLI 与 MCP** | 桌面端一键安装并同步 Agent Skill；支持**本机回环快路径与跨设备云端 MCP**、短会话句柄、幂等发送键与多行输入。 |
<!-- /aa:block -->

<!-- aa:block id="readme.downloads" -->
## 下载与入口

登录官方云端服务（或你的自托管实例），即可在桌面、手机、平板与 Web 间随时无缝接续，并享受推送提醒、灵动岛实时活动、模型网关多端同步、云盘传输与设备共享；桌面端同样支持离线本机工作，以及在同一 Wi-Fi / Tailscale 内网下通过 **本地直连** 配对使用。

**直接使用 Web：** 打开 [v3.agents-anywhere.com](https://v3.agents-anywhere.com)（当前官网下载页仍提供旧版 v2；如需提前体验 **v3** 桌面端或 Android 安装包，请优先前往 [**GitHub Releases**](https://github.com/anywhere-labs/Agents-Anywhere/releases) 下载，iOS / iPadOS 通过 [TestFlight](https://testflight.apple.com/join/GKGaut99) 获取）。

| 平台 | 获取客户端 |
| --- | --- |
| **macOS** | [GitHub Releases（Apple Silicon / Intel）](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [官网下载页](https://www.agents-anywhere.com/download) |
| **Windows** | [GitHub Releases（x64 安装包）](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [官网下载页](https://www.agents-anywhere.com/download) |
| **Linux** | [GitHub Releases（x64 / arm64）](https://github.com/anywhere-labs/Agents-Anywhere/releases) |
| **iOS / iPadOS** | [App Store](https://apps.apple.com/cn/app/agents-anywhere/id6787125178) · [TestFlight（v3 测试版）](https://testflight.apple.com/join/GKGaut99) |
| **Android** | [GitHub Releases（APK）](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [官网下载页](https://www.agents-anywhere.com/download) |
| **Web** | [立即打开 Web（v3）](https://v3.agents-anywhere.com) |
| **CLI / 无界面服务器** | `npm install -g anywhere-cli@beta`（含 `anywhere-cli` 与 `orches`，详见 [Connector v3 文档](connector-v3/README.md)） |

**无界面服务器 / CLI 快速接入**（Node.js ≥ 22.5）：

```bash
npm install -g anywhere-cli@beta
anywhere-cli login          # 扫码或浏览器登录（自托管实例可加 --server https://<你的域名>）
anywhere-cli serve          # 将当前主机接入工作台；详见 connector-v3/README.md
anywhere-cli service install   # Linux：改为后台常驻，开机无需登录即在线（会请求一次 sudo 密码）
```

> 如需在自有服务器上私有化部署整套控制面与中继服务，请查阅 [Docker 自托管部署指南](docker/README.md)（含 [对象存储 / FRP 预览 / 推送进阶配置](docker/ADVANCED_FEATURES.md)，支持直接交由 AI 助手协助完成部署）。

<details>
<summary>平台要求、自动更新与 v2.x 历史归档说明</summary>

- **macOS**：Apple Silicon / Intel，已签名并公证；支持应用内静默更新。
- **Windows**：x64 桌面工作台（内含托管 Connector 与 `anywhere-cli` / `orches` 一键安装到 PATH）；支持静默原位更新重启。
- **Linux / 无界面服务器**：Node.js ≥ 22.5，运行 `npm install -g anywhere-cli@beta` 后执行 `anywhere-cli serve` 接入设备。
- **iOS / iPadOS**：原生 SwiftUI 液态玻璃客户端，全面适配 iPhone、iPad 与 **iPhone Duo** 折叠屏（支持灵动岛与实时推送），iOS / iPadOS 26+；v3 测试版可通过 TestFlight 抢先体验。
- **Android**：原生 Jetpack Compose 客户端，适配手机、平板与折叠屏（Android 10+ / API 29+），支持应用内更新检测与校验覆盖安装。
- **版本说明与历史归档**：当前 `main` 为 v3 主线，最新预发布为 [v3.0.0-beta.10](docs/releases/3.0.0-beta.10.md)（完整改动见 [CHANGELOG.md](CHANGELOG.md)）。历史 v2.x 代码与文档已归档至 `_deprecated/v2/`；如需查阅历史 v2.x 发布说明，见 [2.2.0 发布说明](docs/releases/2.2.0.md)、[2.0.3 发布说明](docs/releases/2.0.3.md) 与 [升级指南](docs/upgrading.md)。

</details>
<!-- /aa:block -->

<!-- aa:block id="readme.sponsors" -->
<details open>
<summary>❤️ 赞助商</summary>

| Logo | 简介 |
| --- | --- |
| <a href="https://dshdesktop.cn/sponsors/wuying"><img src="docs/images/sponsors/wuying-cloud-computer-logo.png" alt="阿里云无影云电脑" width="96"></a> | [**阿里云 · 无影云电脑**](https://dshdesktop.cn/sponsors/wuying)<br>感谢 **阿里云** 无影云电脑赞助本项目！无影云电脑个人版面向个人用户提供云上电脑服务，将计算、存储和桌面环境放在云端，支持在多类终端上接入使用，并可按需选择不同规格，适合远程办公、学习、开发和轻量创作等场景。<br><br>[**打开微信注册 →**](https://dshdesktop.cn/sponsors/wuying) |
| <a href="https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/sponsors/modelgo-logo-dark.svg"><source media="(prefers-color-scheme: light)" srcset="docs/images/sponsors/modelgo-logo-light.svg"><img src="docs/images/sponsors/modelgo-logo-light.svg" alt="ModelGo" width="120"></picture></a> | [**ModelGo**](https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme)<br>感谢 **ModelGo** 赞助本项目！ModelGo 是面向开发者、团队和企业的一站式 AI 模型聚合平台，提供 Claude、GPT、Gemini、DeepSeek 等热门模型和图片、语音、视频最新多模态模型。兼容 OpenAI 和 Anthropic 协议，服务可用性 99.99%，并提供 7×24 小时技术支持。调用费用逐笔可查，提供可视化看板，支持预算与消费上限管理。**注册即享[6 折 DeepSeek V4.1 Flash](https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme)，首次充值最高可享 25 美元奖励。** |
| <a href="https://88api.net/sign-up?aff=vQMT"><img src="docs/images/sponsors/88api-logo.png" alt="88API" width="120"></a> | [**88API Token 聚合平台**](https://88api.net/sign-up?aff=vQMT)<br><br>🧠 聚合 GPT、Claude、Gemini、Grok、DeepSeek、Kimi、GLM 等语言与编程模型；<br>🎨 图片模型：GPT-Image、Gemini、Grok 等；<br>🎬 视频模型：Seedance、Veo、MiniMax H3、Kling、Grok 等；<br>🎙️ 语音能力：Whisper、TTS 等。从文案、出图、改图，到视频生成与配音<br>🎁新用户注册送体验额度，可以检测模型能力。站内有人工客服值守！<br>👉香港正规企业运营 稳定供应 全绿满血 不降智 提供发票<br><br>[**立即注册 →**](https://88api.net/sign-up?aff=vQMT) |
| <a href="https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme"><img src="docs/images/sponsors/qiniu-logo.png" alt="七牛云" width="96"></a> | [**七牛云**](https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme)<br>感谢 **七牛云** 赞助本项目！七牛云（02567.HK）旗下企业级 MaaS 平台，一站式调用全球 150+ 主流模型，兼容全球主流模型厂商协议，覆盖文本、图像、音频、视频、文件处理等全模态处理能力，服务超过 180 万企业级开发者用户。**企业新用户免费领 2000 万 token；年终回馈，新用户[最高免费享 10 亿 Token/日](https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme)** |
| <a href="https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme"><img src="docs/images/sponsors/fenno-logo.png" alt="Fenno.ai" width="96"></a> | [**Fenno.ai**](https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme)<br>感谢 **Fenno.ai** 赞助了本项目！Fenno.ai 是面向编程场景的 API 中转服务商，主营 Codex 中转，把 GPT、Claude、Grok 等编程模型统一到一个 API Key 下，兼容 OpenAI 与 Anthropic 双协议，可直连 Codex、Claude Code、Cline、OpenCode 等主流编程工具，支持国内及海外主体公对公结算与开票。**新用户[1.99 美元体验 50 美元额度](https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme)；邀请好友最高 20% 返佣，多邀多得。** |

</details>
<!-- /aa:block -->

<!-- aa:block id="readme.security" -->
## 安全与隐私

Agent 始终运行在你自己的工作设备上，使用本机工作区与权限。每台电脑都可以独立选择保护级别，并可随时在 **设备设置 › 远程与加密** 中切换：

```mermaid
flowchart LR
    Clients["macOS · Windows · Linux<br/>iOS · iPadOS · Android · Web"] <-->|"加密连接<br/>（标准保护 / 端到端加密）"| Server["控制面与转发服务<br/>（官方云服务或私有部署）"]
    Clients <-.->|"本地直连（同 Wi-Fi / Tailscale）<br/>默认端到端加密"| Connector
    Server <-->|"设备连接通道"| Connector["工作设备 · anywhere-cli / Desktop"]
    Connector <--> Agents["19 款内置 Agent + 任意 ACP / AAP"]
    Connector <--> Workspace["本地工作区 · 文件 · 终端 · 端口预览"]
```

- **标准保护**：采用传输层加密，云端负责转发与路由，**不保存对话正文与代码文件**；仅临时保留会话标题、设备名、Agent 名称与待办进度，用于跨设备会话列表、推送通知与灵动岛。
- **端到端加密（8 位安全码配对）**：客户端与工作设备之间建立端到端加密通道，首次配对需在两台设备上核对 8 位安全码并由你批准；**服务器无法获取会话标题、目录名与对话内容**，并默认隔离云端外部工具访问。
- **本地直连（局域网 / 虚拟内网）**：在同一 Wi-Fi 或 Tailscale 等虚拟内网下，手机、平板与另一台电脑可直接点对点连接工作设备（离线亦可），全程强制端到端加密，并支持严格单跳的安全中转。
- **同步加密（PIN）**：可选为跨设备同步的模型网关配置与密钥叠加仅由你持有口令的端到端密文保护。

如需私有化部署到自己的服务器，请查阅完整的 [**Docker 自托管部署指南**](docker/README.md)（及 [对象存储 S3/MinIO、FRP 预览与离线推送进阶配置](docker/ADVANCED_FEATURES.md)）——你也可以直接把这两份文档交给自己的 AI 编程助手（如 Claude Code、Codex、Antigravity 等），由它协助完成环境检查、密钥生成与一键部署。
<!-- /aa:block -->

<!-- aa:block id="readme.developers" -->
<a id="架构与源码"></a>

## 开发与贡献

开发环境使用 **Node.js ≥ 22.5（Corepack + Yarn 4）、Python 3.12+（`uv`）、Go ≥ 1.24、Xcode 26+（iOS）、JDK 17（Android）**。各子项目独立安装依赖与检查，详情见 [v3 开发指南](docs/zh-CN/development.md)、[全栈架构参考](docs/zh-CN/architecture.md) 与 [AGENTS.md](AGENTS.md)。

| 想了解什么 | 从这里开始 |
| --- | --- |
| 工作设备端与 `anywhere-cli` | [Connector v3](connector-v3/README.md) |
| 控制面服务端 | [Server v3](server-v3/README.md) |
| Web 与桌面客户端 | [Web v3](web-v3/README.md) · [Desktop v3](desktop-v3/README.md) |
| 原生移动客户端 | [iOS / iPadOS v3](ios-v3/README.md) · [Android v3](android-v3/README.md) |
| 多 Agent 编排 CLI（Go） | [Orches CLI](orches-cli/README.md) |
| 架构、契约、端口与文档索引 | [文档目录（中文）](docs/zh-CN/README.md) · [协议与契约速查](docs/zh-CN/protocols-and-contracts.md) · [环境变量与端口](docs/zh-CN/env-and-ports.md) · [AAP 开源协议](https://github.com/anywhere-labs/anywhere-agent-protocol) · [更新日志](CHANGELOG.md) |

欢迎通过 [Issues](https://github.com/anywhere-labs/Agents-Anywhere/issues) 反馈问题，或通过 [Pull Requests](https://github.com/anywhere-labs/Agents-Anywhere/pulls) 参与贡献。提交问题时，请附上客户端版本、操作系统、Agent 类型与复现步骤，并务必移除日志中的密钥或个人凭据。
<!-- /aa:block -->

<!-- aa:block id="readme.community" -->
<a id="申请内测与联系方式"></a>

## 交流与反馈

欢迎加入社区，分享使用体验、反馈问题或参与开发。扫码加入微信群或 QQ 群参与交流。

| 微信群 | QQ 群 |
| --- | --- |
| <img src="docs/contact/wechat-beta.png" alt="微信群二维码" width="160"> | <img src="docs/contact/qq-beta.png" alt="QQ 群二维码" width="160"> |
<!-- /aa:block -->

<!-- aa:block id="readme.license" -->
## 开源许可

本项目以 [Apache License 2.0](LICENSE) 发布，此前以 MIT 声明发布的代码，其声明保留在 [NOTICE](NOTICE) 中。提交贡献即表示你同意以相同许可证授权你的贡献。仓库内的第三方代码与素材遵循各自的许可和条款；README 中的产品截图与品牌素材说明见[图片来源与复现方式](docs/readme-artwork/README.md)。
<!-- /aa:block -->
