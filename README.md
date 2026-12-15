<p align="center">
  <a href="https://www.agents-anywhere.com"><img src="docs/images/readme-hero-zh.webp" alt="Agents Anywhere：跨设备的开源 Agent 工作台，展示 MacBook Pro 三栏工作区与 iPhone Duo 折叠屏展开态，内置 19 款主流 Agent。" width="100%"></a>
</p>

<p align="center">
  <strong>连接工作设备，在桌面、手机、平板和 Web 管理你的所有 AI Agent。</strong><br>
  开源 · 19 款内置 Agent · 本地执行与可选端到端加密 · 本地直连 · Orches 多 Agent 协同 · 原生模型网关 · 自托管
</p>

<p align="center">
  <a href="https://www.agents-anywhere.com">官网</a> ·
  <a href="#下载与入口">下载客户端</a> ·
  <a href="https://v3.agents-anywhere.com">打开 Web</a> ·
  <a href="docs/README.md">使用文档</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="docs/releases/3.0.0-beta.8.md"><img src="https://img.shields.io/badge/release-v3.0.0--beta.8-222222?style=flat" alt="Release v3.0.0-beta.8"></a>
  <a href="https://www.npmjs.com/package/anywhere-cli"><img src="https://img.shields.io/badge/npm-anywhere--cli-222222?style=flat" alt="npm anywhere-cli"></a>
  <a href="#开源许可"><img src="https://img.shields.io/badge/license-Apache--2.0-222222?style=flat" alt="Apache-2.0"></a>
  <a href="#使用-docker-自托管-v3"><img src="https://img.shields.io/badge/self--hosted-Docker-222222?style=flat" alt="Self-host with Docker"></a>
</p>

**Agents Anywhere** 是跨设备的开源 Agent 工作台。在工作电脑上安装桌面端或运行 `anywhere-cli`，即可在 macOS、Windows、Linux、iOS、iPadOS、Android 与 Web 统一驱动你的所有编码 Agent，随时查看对话、审阅计划、审批操作、浏览文件与终端。所有任务均在你自己的工作设备上执行。

## 一个工作台，驱动全部编码 Agent

<p align="center">
  <img src="docs/images/readme-agents-zh.webp" alt="Agents Anywhere 内置兼容的 19 款主流编码 Agent 图标阵列（Claude Code、Codex、Antigravity、DeepSeek Harness、Pi、WorkBuddy、Oh My Pi、OpenCode、Cursor、GitHub Copilot、Qoder、CodeBuddy、Qwen Code、Kimi Code、MiniMax Code、Kilo Code、Goose、Amp、Auggie），并兼容更多 ACP v1 / v2 Agent 与 AAP 协议。" width="100%">
</p>

开箱内置兼容 **19 款**主流编码 Agent（自动发现、一键托管安装与检查更新），并兼容更多支持 **ACP v1 与 v2（Agent Client Protocol）** 的外部 Agent。

Agents Anywhere 原生基于并兼容我们开源的 **AAP（Anywhere Agent Protocol）**——一套面向跨设备、多客户端场景设计的统一 Agent 交互协议，用于标准化会话历史、实时流式时间线、审批与计划审阅、子代理以及能力协商，并内置对 ACP v1 / v2 的桥接能力。欢迎开发者参考与使用：[**`anywhere-labs/anywhere-agent-protocol` →**](https://github.com/anywhere-labs/anywhere-agent-protocol)

## 移动端：iOS、iPadOS 与 Android

<p align="center">
  <img src="docs/images/readme-mobile.webp" alt="iPhone、Android 手机、iPad、iPhone Duo 折叠屏与 Android 平板原生客户端真实截图：覆盖对话、高风险命令审批卡片与跨设备 Agent 管理。" width="100%">
</p>

离开工位后用手机跟进进度、批准命令或审阅实现计划，在 iPad、**iPhone Duo** 折叠屏或 **Android 平板**分栏工作区对照日志与管理设备 Agent，回到电脑继续接着做。**手机负责控制，工作电脑负责执行。**

> 也许你发现了，我们的 Android 和 iOS 看起来「一模一样」，了解更多请见 [Android 客户端说明](android-v3/README.md#ios-parity)。

## Orches 多 Agent 编排与 `@` 跨设备协同

<p align="center">
  <img src="docs/images/readme-orches-zh.webp" alt="Orches 多 Agent 编排与 @ 跨设备协同：左侧介绍 @ 跨对话引用、跨设备分工与测试、CLI 与 MCP 即装即用，右侧展示 iPhone 端 @ 资源引用选择器。" width="100%">
</p>

在任意对话中输入 `@` 即可引用其他会话、项目目录、Agent、设备或文件，配合零依赖 `orches` CLI 与 MCP，让多台设备上的编码 Agent 自动分工、接力与互审。

---

<a id="可以做什么"></a>

## 核心能力一览

| 你想做的事 | 在 Agents Anywhere v3 中 |
| --- | --- |
| **统一驱动 19+ 款 Agent** | 内置发现、一键托管安装（内置运行时与国内镜像择优）与版本一键更新：**Claude Code、Codex、Antigravity、DeepSeek Harness、WorkBuddy、Pi、Oh My Pi、OpenCode、CodeBuddy、Qoder、Cursor、GitHub Copilot、Kimi Code、Qwen Code、MiniMax Code、Goose、Kilo Code、Amp、Auggie**，并兼容更多 ACP v1 / v2 与 AAP Agent。 |
| **审阅计划与远程审批** | 统一呈现思考过程、工具调用、文件 Diff、高风险命令审批、多步提问表单与实现计划审阅卡片；支持运行中排队消息、插话引导、上下文压缩进度与订阅用量查询。 |
| **原生直连模型网关** | 零本地代理进程、零端口占用——按各 Agent 原生协议将筛选后的模型、自定义名称与思考强度原子写入真实配置文件（支持 **13 款**自定义网关 Agent），退出应用后在外部终端照常直连可用；支持首次接管前自动无损备份与跨设备一键应用矩阵（`anywhere-cli config` / `profile` 同步支持命令行）。 |
| **本地直连与单跳中转** | 在同一 Wi-Fi、公司局域网或 Tailscale 等虚拟内网下，桌面端与移动端均可直接通过端到端加密连接本机（支持扫码一步配对或附近发现核对 8 位安全码）；桌面端还可添加内网工作站并按设备开关允许由本机安全中转远程控制。 |
| **工作区、终端与预览** | 跨设备浏览工作区与 Git 改动、在线代码与 Markdown/图片/HTML/PDF 预览、持久化交互终端、带鉴权的本机网页端口预览，以及云盘转存与可撤销短下载链接。 |
| **跨账号分享设备** | 生成可复用分享链接，把工作电脑按需分享给协作者使用对话、文件与终端；实时展示协作者在线连接状态，随时移除并立即断开通道。 |
| **Orches CLI 与 MCP** | 桌面端一键安装 `orches` 并自动同步 Agent Skill；支持本机直连毫秒级快路径与跨设备云端 MCP、短会话句柄、幂等发送键以及多行标准输入。 |

模型账号与调用费用遵循你所使用的 Agent 或模型服务规则；各 Agent 的能力按协议动态呈现，具体选项以界面显示为准。[DeepSeek Harness 桥接插件仓库（`dsh-agent-bridge`）→](https://github.com/anywhere-labs/dsh-agent-bridge)

## 下载与入口

登录官方云端服务（或你的自托管实例），即可在桌面、手机、平板与 Web 间随时无缝接续，并享受推送提醒、灵动岛实时活动、模型网关多端同步、云盘传输与设备共享；桌面端同样支持离线本机工作，以及在同一 Wi-Fi / Tailscale 内网下通过 **本地直连** 配对使用。

**直接使用 Web：** 打开 [v3.agents-anywhere.com](https://v3.agents-anywhere.com)（或访问 [官网下载页](https://www.agents-anywhere.com/download) 获取各端安装包）。

| 平台 | 获取客户端 |
| --- | --- |
| **macOS** | [GitHub Releases（Apple Silicon / Intel）](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [官网下载页](https://www.agents-anywhere.com/download) |
| **Windows** | [GitHub Releases（x64 安装包）](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [官网下载页](https://www.agents-anywhere.com/download) |
| **Linux** | [GitHub Releases（x64 / arm64）](https://github.com/anywhere-labs/Agents-Anywhere/releases) |
| **iOS / iPadOS** | [App Store](https://apps.apple.com/cn/app/agents-anywhere/id6787125178) · [TestFlight（v3 测试版）](https://testflight.apple.com/join/GKGaut99) |
| **Android** | [GitHub Releases（APK）](https://github.com/anywhere-labs/Agents-Anywhere/releases) · [官网下载页](https://www.agents-anywhere.com/download) |
| **Web** | [立即打开 Web（v3）](https://v3.agents-anywhere.com) |
| **CLI / 无界面服务器** | `npm install -g anywhere-cli@beta`（含 `anywhere-cli` 与 `orches`，详见 [Connector v3 文档](connector-v3/README.md)） |

<details>
<summary>平台要求、自动更新与 v2.x 历史归档说明</summary>

- **macOS**：Apple Silicon / Intel，已签名并公证；支持应用内静默更新。
- **Windows**：x64 桌面工作台（内含托管 Connector 与 `anywhere-cli` / `orches` 一键安装到 PATH）；支持静默原位更新重启。
- **Linux / 无界面服务器**：Node.js ≥ 22.5，运行 `npm install -g anywhere-cli@beta` 后执行 `anywhere-cli serve` 接入设备。
- **iOS / iPadOS**：原生 SwiftUI 液态玻璃客户端，全面适配 iPhone、iPad 与 **iPhone Duo** 折叠屏（支持灵动岛与实时推送），iOS / iPadOS 26+；v3 测试版可通过 TestFlight 抢先体验。
- **Android**：原生 Jetpack Compose 客户端，适配手机、平板与折叠屏（Android 10+ / API 29+），支持应用内更新检测与校验覆盖安装。
- **版本说明与历史归档**：当前 `main` 为 v3 主线，最新预发布为 [v3.0.0-beta.8](docs/releases/3.0.0-beta.8.md)（完整改动见 [CHANGELOG.md](CHANGELOG.md)）。历史 v2.x 代码与文档已归档至 `_deprecated/v2/`；如需查阅历史 v2.x 发布说明，见 [2.2.0 发布说明](docs/releases/2.2.0.md)、[2.0.3 发布说明](docs/releases/2.0.3.md) 与 [升级指南](docs/upgrading.md)。

</details>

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

## 安全模型与自托管

Agent 始终运行在你自己的工作设备上，使用本机工作区与权限。每台电脑都可以独立选择保护级别，并可随时在 **设备设置 › 远程与加密** 中切换：

```mermaid
flowchart LR
    Clients["macOS · Windows · Linux<br/>iOS · iPadOS · Android · Web"] <-->|"加密连接<br/>（标准保护 / 端到端加密）"| Server["控制面与转发服务<br/>（官方云服务或 Docker 自托管）"]
    Clients <-.->|"本地直连（同 Wi-Fi / Tailscale）<br/>默认端到端加密"| Connector
    Server <-->|"设备连接通道"| Connector["工作设备 · anywhere-cli / Desktop"]
    Connector <--> Agents["19 款内置 Agent + 任意 ACP / AAP"]
    Connector <--> Workspace["本地工作区 · 文件 · 终端 · 端口预览"]
```

- **标准保护**：采用传输层加密，云端负责转发与路由，**不保存对话正文与代码文件**；仅临时保留会话标题、设备名、Agent 名称与待办进度，用于跨设备会话列表、推送通知与灵动岛。
- **端到端加密（8 位安全码配对）**：客户端与工作设备之间建立端到端加密通道，首次配对需在两台设备上核对 8 位安全码并由你批准；**服务器无法获取会话标题、目录名与对话内容**，并默认隔离云端外部工具访问。
- **本地直连（局域网 / 虚拟内网）**：在同一 Wi-Fi 或 Tailscale 等虚拟内网下，手机、平板与另一台电脑可直接点对点连接工作设备（离线亦可），全程强制端到端加密，并支持严格单跳的安全中转。
- **同步加密（PIN）**：可选为跨设备同步的模型网关配置与密钥叠加仅由你持有口令的端到端密文保护。

<a id="使用-docker-自托管-v3"></a>
<a id="自托管快速开始"></a>

### 使用 Docker 自托管 v3

v3 生产与自托管模板位于 [docker/v3/](docker/v3/)，包含 Caddy（自动 HTTPS）、`web-v3`、`server-v3`、`meshcall-router`、PostgreSQL 17 与 Redis 8，并内置可选 `--profile drive`（S3/RustFS 云盘）与 `--profile previews`（`frps` 端口预览）：

```bash
cd docker/v3
cp .env.example .env
# 编辑 .env，填写你的域名 AA_DOMAIN 以及随机密码/密钥

docker compose up -d
# 如需一并启用内置对象存储云盘或端口预览：
# docker compose --profile drive --profile previews up -d
```

也可直接拉取 GHCR 多架构镜像（`linux/amd64` + `linux/arm64`）：`ghcr.io/anywhere-labs/aa-control`、`ghcr.io/anywhere-labs/aa-web`、`ghcr.io/anywhere-labs/aa-router`。

[Docker 部署说明](docker/README.md) · [Server v3 文档](server-v3/README.md) · [MCP 与 Orches 指南](docs/v3/mcp-guide.md)

<a id="架构与源码"></a>

## 开发与贡献

开发环境使用 **Node.js ≥ 22.5（Corepack + Yarn 4）、Python 3.12+（`uv`）、Go ≥ 1.24、Xcode 26+（iOS）、JDK 17（Android）**。各子项目独立安装依赖与检查，详情见 [开发指南](docs/development.md) 与 [AGENTS.md](AGENTS.md)。

| 想了解什么 | 从这里开始 |
| --- | --- |
| 工作设备端与 `anywhere-cli` | [Connector v3](connector-v3/README.md) |
| 控制面服务端 | [Server v3](server-v3/README.md) |
| Web 与桌面客户端 | [Web v3](web-v3/README.md) · [Desktop v3](desktop-v3/README.md) |
| 原生移动客户端 | [iOS / iPadOS v3](ios-v3/README.md) · [Android v3](android-v3/README.md) |
| 多 Agent 编排 CLI（Go） | [Orches CLI](orches-cli/README.md) |
| 架构、契约与文档索引 | [文档目录](docs/README.md) · [协议契约](contracts/aa-v3/README.md) · [AAP 开源协议](https://github.com/anywhere-labs/anywhere-agent-protocol) · [更新日志](CHANGELOG.md) |

欢迎通过 [Issues](https://github.com/anywhere-labs/Agents-Anywhere/issues) 反馈问题，或通过 [Pull Requests](https://github.com/anywhere-labs/Agents-Anywhere/pulls) 参与贡献。提交问题时，请附上客户端版本、操作系统、Agent 类型与复现步骤，并务必移除日志中的密钥或个人凭据。

<a id="申请内测与联系方式"></a>

## 交流与反馈

欢迎加入社区，分享使用体验、反馈问题或参与开发。扫码加入微信群或 QQ 群参与交流。自托管实例的账号由自己的管理员管理。

| 微信群 | QQ 群 |
| --- | --- |
| <img src="docs/contact/wechat-beta.png" alt="微信群二维码" width="160"> | <img src="docs/contact/qq-beta.png" alt="QQ 群二维码" width="160"> |

## 开源许可

本项目以 [Apache License 2.0](LICENSE) 发布，此前以 MIT 声明发布的代码，其声明保留在 [NOTICE](NOTICE) 中。提交贡献即表示你同意以相同许可证授权你的贡献。仓库内的第三方代码与素材遵循各自的许可和条款；README 中的产品截图与品牌素材说明见[图片来源与复现方式](docs/readme-artwork/README.md)。
