<p align="center">
  <a href="https://www.agents-anywhere.com"><img src="docs/images/readme-hero-zh.webp" alt="Agents Anywhere：跨设备的开源 Agent 工作台。支持 Codex、Claude Code、DeepSeek Harness、Cursor 等 Agent，更多 Agent 即将支持。" width="100%"></a>
</p>

<p align="center">
  <strong>连接工作设备，在桌面、手机和 Web 管理 AI Agent。</strong><br>
  开源 · 多种 Agent · 会话与工作区 · 自托管
</p>

<p align="center">
  <a href="https://www.agents-anywhere.com">官网</a> ·
  <a href="#下载与入口">下载客户端</a> ·
  <a href="https://web.agents-anywhere.com">打开 Web</a> ·
  <a href="docs/README.md">使用文档</a> ·
  <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="docs/releases/2.0.3.md"><img src="https://img.shields.io/badge/release-2.0.3-222222?style=flat" alt="Release 2.0.3"></a>
  <a href="#开源许可"><img src="https://img.shields.io/badge/license-Apache--2.0-222222?style=flat" alt="Apache-2.0"></a>
  <a href="docker/README.md"><img src="https://img.shields.io/badge/self--hosted-Docker-222222?style=flat" alt="Self-host with Docker"></a>
</p>

**Agents Anywhere** 是跨设备的开源 Agent 工作台。连接运行 **Codex、Claude Code、DeepSeek Harness 或 Cursor** 的工作设备，在桌面、手机和 Web 查看会话、回复请求、管理文件与终端。Agent 在连接的工作设备上执行任务。

## 下载与入口

在工作设备上安装桌面客户端，再通过手机、平板或 Web 访问。Linux 和无图形界面的服务器可使用 Connector CLI 接入。各客户端均可连接 Cloud 或自托管服务。

**直接使用 Web：** 打开 [web.agents-anywhere.com](https://web.agents-anywhere.com)，注册或登录，开始使用。服务器位于中国大陆，在中国大陆使用可获得最佳体验。

| 平台 | 获取客户端 |
| --- | --- |
| **macOS** | [Universal DMG · 2.0.3](https://modelscope.cn/models/t4wefan/deepseek-harness-desktop/resolve/master/Agents%20Anywhere-2.0.3-universal.dmg) |
| **Windows** | [x64 安装包 · 2.0.3](https://modelscope.cn/models/t4wefan/deepseek-harness-desktop/resolve/master/Agents%20Anywhere%20Setup%202.0.3.exe) |
| **iOS / iPadOS** | [在 App Store 下载](https://apps.apple.com/cn/app/agents-anywhere/id6787125178) · [加入 TestFlight](https://testflight.apple.com/join/GKGaut99) |
| **Android** | [APK · 2.0.3](https://modelscope.cn/models/t4wefan/deepseek-harness-desktop/resolve/master/agents-anywhere-2.0.3-release.apk) |
| **Web** | [立即打开 Web](https://web.agents-anywhere.com) |
| **Linux / headless** | [运行 Connector CLI](connector/README.md) |

更多平台说明见[官网下载页](https://www.agents-anywhere.com/download)。旧版部署升级前请阅读[升级指南](docs/upgrading.md)。

<details>
<summary>平台要求、安装包与更新说明</summary>

- macOS：Apple Silicon / Intel 通用，已签名、公证；需要 macOS 13 及以上。
- Windows：x64 桌面工作台，含本机 Connector；当前安装包未做代码签名。
- Android：Android 8.0 及以上。
- iOS / iPadOS：在 App Store 下载安装；也可以通过 TestFlight 安装测试版，以邀请页显示的可用状态为准。
- Linux / headless：运行 Connector 接入工作设备，通过其他客户端操作。

macOS、Windows 和 Android 的下载文件均为 **Agents Anywhere** 安装包，托管在 ModelScope 的 `t4wefan/deepseek-harness-desktop` 仓库中，同样的文件也发布在 GitHub 的 [v2.0.3 Release](https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v2.0.3)。历史 GitHub Releases 中的 0.1.x 安装包不作为 2.0 下载入口。2.0.3 及更早版本的应用内更新地址是占位配置，请通过上面的链接手动下载；从 2.1.0 起，Desktop（macOS、Windows）和 Android 的「立即更新」会从官网下载最新安装包。

`main` 是当前开发主线。源码中的新修复不一定已进入上面的 2.0.3 安装包；各端的 PATCH 版本独立发布，数据库 schema revision 单独编号，见[版本号规则](docs/versioning.md)。发布范围见 [2.0.3 发布说明](docs/releases/2.0.3.md)。

</details>

<details open>
<summary>❤️ 赞助商</summary>

| Logo | 简介 |
| --- | --- |
| <a href="https://dshdesktop.cn/sponsors/wuying"><img src="docs/images/sponsors/wuying-cloud-computer-logo.png" alt="阿里云无影云电脑" width="96"></a> | [**阿里云 · 无影云电脑**](https://dshdesktop.cn/sponsors/wuying)<br>感谢 **阿里云** 无影云电脑赞助本项目！无影云电脑个人版面向个人用户提供云上电脑服务，将计算、存储和桌面环境放在云端，支持在多类终端上接入使用，并可按需选择不同规格，适合远程办公、学习、开发和轻量创作等场景。<br><br>[**打开微信注册 →**](https://dshdesktop.cn/sponsors/wuying) |
| <a href="https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/sponsors/modelgo-logo-dark.svg"><source media="(prefers-color-scheme: light)" srcset="docs/images/sponsors/modelgo-logo-light.svg"><img src="docs/images/sponsors/modelgo-logo-light.svg" alt="ModelGo" width="120"></picture></a> | [**ModelGo**](https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme)<br>感谢 **ModelGo** 赞助本项目！ModelGo 是面向开发者、团队和企业的一站式 AI 模型聚合平台，提供 Claude、GPT、Gemini、DeepSeek 等热门模型和图片、语音、视频最新多模态模型。兼容 OpenAI 和 Anthropic 协议，服务可用性 99.99%，并提供 7×24 小时技术支持。调用费用逐笔可查，提供可视化看板，支持预算与消费上限管理。**注册即享[6 折 DeepSeek V4.1 Flash](https://modelgo.ai/?utm_source=agents-anywhere&utm_medium=sponsorship&utm_content=readme&campaign_id=agents-anywhere&ad_group_id=readme)，首次充值最高可享 25 美元奖励。** |
| <a href="https://88api.ai/sign-up?aff=vQMT"><img src="docs/images/sponsors/88api-logo.png" alt="88API" width="120"></a> | [**88API Token 聚合平台**](https://88api.ai/sign-up?aff=vQMT)<br><br>🧠 聚合 GPT、Claude、Gemini、Grok、DeepSeek、Kimi、GLM 等语言与编程模型；<br>🎨 图片模型：GPT-Image、Gemini、Grok 等；<br>🎬 视频模型：Seedance、Veo、MiniMax H3、Kling、Grok 等；<br>🎙️ 语音能力：Whisper、TTS 等。从文案、出图、改图，到视频生成与配音<br>🎁新用户注册送体验额度，可以检测模型能力。站内有人工客服值守！<br>👉香港正规企业运营 稳定供应 全绿满血 不降智 提供发票<br><br>[**立即注册 →**](https://88api.ai/sign-up?aff=vQMT) |
| <a href="https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme"><img src="docs/images/sponsors/qiniu-logo.png" alt="七牛云" width="96"></a> | [**七牛云**](https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme)<br>感谢 **七牛云** 赞助本项目！七牛云（02567.HK）旗下企业级 MaaS 平台，一站式调用全球 150+ 主流模型，兼容全球主流模型厂商协议，覆盖文本、图像、音频、视频、文件处理等全模态处理能力，服务超过 180 万企业级开发者用户。**企业新用户免费领 2000 万 token；年终回馈，新用户[最高免费享 10 亿 Token/日](https://www.qiniu.com/ai/free-models/conatus-2026?utm_source=agents-anywhere&utm_medium=oss&utm_campaign=comatus_202611&utm_content=readme)** |
| <a href="https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme"><img src="docs/images/sponsors/fenno-logo.png" alt="Fenno.ai" width="96"></a> | [**Fenno.ai**](https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme)<br>感谢 **Fenno.ai** 赞助了本项目！Fenno.ai 是面向编程场景的 API 中转服务商，主营 Codex 中转，把 GPT、Claude、Grok 等编程模型统一到一个 API Key 下，兼容 OpenAI 与 Anthropic 双协议，可直连 Codex、Claude Code、Cline、OpenCode 等主流编程工具，支持国内及海外主体公对公结算与开票。**新用户[1.99 美元体验 50 美元额度](https://api.fenno.ai/register?aff=KD6EH7CQCF3C&redirect=%2Fpurchase%3Ftab%3Dsubscription%26plan_id%3D12&utm_source=agents-anywhere&utm_medium=oss&utm_campaign=fenno_202611&utm_content=readme)；邀请好友最高 20% 返佣，多邀多得。** |

</details>

## Agent 与工作区管理

<p align="center">
  <img src="docs/images/readme-workbench.webp" alt="Windows 桌面工作台：左侧管理设备、项目和会话，右侧查看 Agent 的任务结果。" width="100%">
</p>

<a id="可以做什么"></a>

| 你想做的事 | 在 Agents Anywhere 中 |
| --- | --- |
| **管理项目与会话** | 在设备、项目和会话之间切换，通过时间线（Timeline）查看运行进度。 |
| **审批操作与回复请求** | 响应工具审批和输入请求；按 Runtime 能力打断或继续任务。 |
| **查看文件与使用终端** | 浏览与预览文件、上传下载附件，打开远程 shell 和交互式终端。 |
| **配置 Agent** | 配置 Codex、Claude Code、DSH、Cursor 等 Agent；根据对应 Runtime 支持的能力选择模型、权限与操作。 |

Runtime 是工作设备上运行和连接 Agent 的组件。模型账号和调用费用遵循所使用 Agent 的规则。各 Runtime 的能力存在差异，具体操作以客户端显示为准。[DSH 接入说明 →](dsh-bridge-next/README.md)

## 桌面、移动端与 Web

<p align="center">
  <img src="docs/images/readme-mobile.webp" alt="iPhone、iPad 和 Android 的真实客户端截图：查看会话、继续对话，以及回复 Agent 的输入请求。" width="100%">
</p>

用手机查看进展、回复 Agent，在平板上打开工作区，回到电脑后继续处理。同一服务、同一账号下，自己的设备和会话可以从不同客户端访问。

**手机负责控制，工作设备负责执行。** 远程使用时，工作设备需要保持开机、联网，并让 Connector 与对应 Runtime 正常运行。上图 iPad 展示了回复 Agent 输入请求的界面。

## 首次使用

1. **登录服务。** 安装客户端或打开 Web，登录 Cloud，或填写自托管服务地址。
2. **连接工作设备。** Desktop 集成本机 Connector；服务器与无图形环境使用 [Connector CLI](connector/README.md)。
3. **准备 Agent 和项目。** 在工作设备上配置 Runtime、账号与工作目录，创建或打开会话。
4. **从其他设备访问。** 在手机、平板或另一台电脑登录同一服务和账号，访问自己的设备与任务。

详细配对步骤、登录排查和后台运行说明见[安装与首次使用](docs/getting-started.md)。

## 执行位置与自托管

Agent 使用 Connector 所在机器的工作区与权限。可以连接 Cloud，也可以在自己的服务器上部署 Agents Anywhere 服务。

```mermaid
flowchart LR
    Clients["桌面 · 手机 · Web"] <-->|"访问与控制"| Server["Agents Anywhere Server"]
    Server <-->|"Connector RPC"| Connector["工作设备上的 Connector"]
    Connector <--> Agents["Codex · Claude Code · DSH · Cursor"]
    Connector <--> Workspace["工作区 · 文件 · 终端"]
```

会话内容、Timeline 和上传附件等数据会按功能经过或存储在 Server。自托管时，这些服务端数据由你部署的实例处理。

<a id="自托管快速开始"></a>

### 使用 Docker 部署

克隆仓库后，在根目录运行以下命令，先替换示例密码和密钥：

```bash
POSTGRES_PASSWORD=replace-with-a-strong-password \
AGENT_SERVER_SECRET=replace-with-a-long-random-secret \
docker compose -f docker/docker-compose.postgres.yml up --build
```

打开 `http://127.0.0.1:5174`，从 Server 日志取得 setup token，完成首位管理员设置。Compose 包含 PostgreSQL、Redis、迁移任务以及托管 Web 的 Server。

[完整部署步骤](docker/README.md) · [备份与升级](docs/upgrading.md) · [Server 文档](server/README.md)

<a id="架构与源码"></a>

## 开发与贡献

开发环境使用 **Python 3.12+ / uv / Node.js 22 / Corepack + Yarn**。从[开发指南](docs/development.md)开始，查看源码运行方式与 headless 检查。

| 想了解什么 | 从这里开始 |
| --- | --- |
| 整体架构与 API | [Server 架构](docs/server-architecture.md) · [API 文档](docs/api/README.md) |
| Agent 接入与本机执行 | [Connector](connector/README.md) · [Runtime 协议](docs/runtime-protocol/README.md) |
| Web 与桌面客户端 | [Web 源码](web-next/) · [Desktop Workbench](desktop-workbench/README.md) |
| 原生移动客户端 | [Android](android/README.md) · [iOS 源码](ios/) |
| DSH 集成 | [DSH Bridge Next](dsh-bridge-next/README.md) |
| 更多文档 | [文档目录](docs/README.md) · [协议契约](contracts/) |

欢迎通过 [Issues](https://github.com/anywhere-labs/Agents-Anywhere/issues) 反馈问题，或通过 [Pull Requests](https://github.com/anywhere-labs/Agents-Anywhere/pulls) 参与改进。报告问题时，请附上客户端版本、系统、Runtime 类型和复现步骤，并移除日志中的凭据。

<a id="申请内测与联系方式"></a>

## 交流与反馈

欢迎加入社区，分享使用体验、反馈问题或参与开发。扫码加入微信群或 QQ 群参与交流。自托管实例的账号由自己的管理员管理。

| 微信群 | QQ 群 |
| --- | --- |
| <img src="docs/contact/wechat-beta.png" alt="微信群二维码" width="160"> | <img src="docs/contact/qq-beta.png" alt="QQ 群二维码" width="160"> |

## 开源许可

本项目以 [Apache License 2.0](LICENSE) 发布，此前以 MIT 声明发布的代码，其声明保留在 [NOTICE](NOTICE) 中。提交贡献即表示你同意以相同许可证授权你的贡献。仓库内的第三方代码与素材遵循各自的许可和条款；README 中的产品截图与品牌素材说明见[图片来源与复现方式](docs/readme-artwork/README.md)。
