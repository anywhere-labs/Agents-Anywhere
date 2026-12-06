# 安装与首次使用

连接运行 Agent 的工作设备后，你可以在桌面、手机、平板或 Web 查看会话并继续操作。以下步骤介绍如何登录服务、连接设备并开始第一个会话。

## 开始之前

准备一台用于运行 Agent 的工作设备，并配置所用 Agent 的运行环境和账号。可使用 Codex、Claude Code、DeepSeek Harness（DSH），也可连接[已安装的 ACP Agent](#使用已安装的-acp-agent)。远程操作时，工作设备需要保持开机、联网。

桌面客户端（Desktop）包含 Connector，用于将本机连接到服务。Linux 和无图形界面的服务器可单独运行 Connector，通过其他客户端操作。Runtime 是运行或连接具体 Agent 的组件，其状态和支持的能力决定哪些操作可用。

本文适用于当前 2.0 产品线。`main` 中的新修复可能尚未包含在 2.0.3 安装包中，发布范围见 [2.0.3 发布说明](releases/2.0.3.md)。

## 1. 选择客户端

从 [README 下载表](../README.md#下载与入口)获取客户端：

- **macOS：** 安装 Universal DMG，适用于 Apple Silicon 和 Intel。
- **Windows：** 安装 x64 桌面客户端。
- **Android：** 安装 APK。
- **iOS / iPadOS：** 在 [App Store](https://apps.apple.com/cn/app/agents-anywhere/id6787125178) 下载安装；也可以通过 [TestFlight](https://testflight.apple.com/join/GKGaut99) 安装测试版，以邀请页的可用状态为准。
- **Web：** 打开 [web.agents-anywhere.com](https://web.agents-anywhere.com)。

在工作设备上使用桌面客户端，或按 [Connector CLI 说明](../connector/README.md#run)接入无图形界面的机器。使用 DSH 时，也可以在 DSH 中安装 Agents Anywhere 插件，直接从 DSH 连接本机，步骤见 [DSH 插件说明](../dsh-bridge-next/README.md)。手机、平板和 Web 用于访问已连接的工作设备。

## 2. 登录服务

### 使用 Cloud

打开 Web，注册或登录，开始使用。Cloud 服务器位于中国大陆，在中国大陆使用可获得最佳体验。

在桌面客户端中，选择“登录 Agents Anywhere Cloud”，按系统浏览器中的引导登录，然后返回应用。

### 连接自托管服务

展开连接自己的服务实例的选项，填入服务地址并登录。首次部署的管理员需要从 Server 日志取得 setup token，在 Web 完成首位管理员设置。后续账号由该实例的注册策略和管理员管理。

使用 Connector CLI 时，`--server-url` 填写服务根地址，例如 `https://aa.example.com`，省略 `/api/v2`。部署步骤见 [Docker 文档](../docker/README.md)。

## 3. 连接工作设备并创建会话

1. 在工作设备上打开桌面客户端，按本机设备引导完成绑定。使用 CLI 时，按配对流程取得凭据并启动 Connector。
2. 等待设备显示在线，选择或配置要使用的 Runtime。
3. 确认 Runtime 可用后，选择项目工作目录，创建或打开会话。
4. 发送任务，在会话时间线中查看 Agent 的回复和运行进度。

看到设备在线、Runtime 可用，并收到会话回复后，即可在其他设备登录同一服务和账号，访问该设备的会话、工作区和终端。不同 Runtime 支持的模型、审批和终端等能力可能不同，以客户端显示为准。

### 使用已安装的 ACP Agent

在 Connector 所在的工作设备安装并配置对应的官方 CLI。打开 AA 的设备详情，添加对应 Agent。如果 Connector 的 PATH 找不到命令，在实例配置中填入可执行文件的绝对路径。随后在新建会话时选择该设备和 Agent。

| Agent | Connector 启动的入口 |
| --- | --- |
| Command Code | `cmdc acp`，Windows 也使用 `cmdc` |
| OpenCode | `opencode acp` |
| Google Antigravity | `agy acp`，建议 CLI 1.5.4 或更新版本 |
| MiniMax Code | `mcode acp` |
| CodeBuddy Code | `codebuddy --acp` |
| MiMo Code | `mimo acp` |
| Cursor | `cursor-agent acp`，首次使用前在该设备运行 `agent login`；实例配置里可以选择「运行权限」 |

模型和认证沿用工作设备上的 CLI 配置。审批、模型选择、附件及恢复入口取决于 Agent 实际返回的能力。上述 Agent 的会话列表同步由 AA 创建的会话，原来在 CLI 或桌面应用里创建的会话保留在其原客户端。

## 保持工作设备在线

远程操作依赖工作设备上的 Connector 和对应 Runtime 持续运行。为同一个系统用户选择一种 Connector 启动方式，避免 Desktop、CLI 和 DSH 启动的实例互相争用。

在 Windows 上，关闭桌面窗口会将应用隐藏到托盘，Connector 继续运行。从托盘退出应用会停止本机 Connector。

通过 SSH 启动 CLI 时，可使用 `screen` 或自行管理的系统服务，在 SSH 断开后保持运行。先完成配对并确认可用，再设置自动启动。

## 常见问题

### “该地址未返回正常的 Agents Anywhere 服务”

客户端未能确认该地址提供可用的服务。先检查填写的服务根地址，再检查服务的健康状态：

```bash
curl -i https://web.agents-anywhere.com/api/v2/health
```

自托管时，将域名替换为自己的服务地址。正常响应应为 HTTP 200，内容类型为 JSON，并包含 `"status": "ok"`。

- 如果返回 HTML，检查地址和反向代理配置，确认 `/api/v2/health` 指向当前 Server。静态首页或错误页也可能返回 HTTP 200。
- 如果无法连接，检查服务是否运行，以及当前网络能否访问该地址。
- 如果健康检查正常但桌面客户端仍无法登录，记录客户端版本、错误提示和复现步骤，再反馈问题。

桌面客户端默认要求 Web 与 API 同源。分离部署的开发配置见 [Desktop 文档](../desktop-workbench/README.md#login-and-server-configuration)。健康检查由 Electron 主进程发起，网页开发者工具的 Network 面板可能看不到该请求。2.0.0 桌面客户端已禁用登录健康检查的 HTTP 缓存。

排查连接问题时保留用户数据目录，其中包含账号绑定和 Connector 数据。

### 桌面端提示“暂时无法检查 Connector 状态”

桌面端启动时会先检查本机 Connector，弹窗中显示的是检查失败的具体错误。点击“复制错误信息”可以复制这段内容，点击“打开日志文件夹”可以查看完整日志。日志目录：

- macOS：`~/Library/Application Support/Agents Anywhere/logs`
- Windows：`%APPDATA%\Agents Anywhere\logs`
- Linux：`~/.config/Agents Anywhere/logs`

如果错误中有 `timed out`，且最后的输出是 `Downloading …`，说明 Connector 仍在下载运行依赖，稍等后点击“重新检查”。反馈问题时，请附上错误信息和日志。

### 设备在线，但某个操作不可用

设备在线表示 Connector 已连接。继续检查所选 Runtime 的状态和错误信息，确认它已配置并可用，再查看当前会话是否支持该操作。需要进一步定位时，查看 Connector 日志。

### 更新提示无法下载

2.0.3 及更早版本的应用内更新地址是占位配置，点击「立即更新」会提示更新下载暂未开放，请从 [README 下载表](../README.md#下载与入口)手动获取安装包。从 2.1.0 起，Desktop（macOS、Windows）和 Android 的「立即更新」会从官网下载最新安装包；下载失败时检查网络后重试，仍然失败可以手动下载。

### Agent 和数据在哪里？

Agent 在 Connector 所在的工作设备上执行，使用该设备的工作区和终端权限。Server 负责登录验证、指令转发、会话保存和附件处理；消息、代码片段和附件可能经过或存储在服务端。使用自托管服务时，这些服务端数据由你部署的实例处理。

如果问题仍未解决，可通过 [Issues](https://github.com/anywhere-labs/Agents-Anywhere/issues) 反馈。请提供客户端版本、操作系统、Runtime 类型、错误提示和复现步骤，并在提交日志前移除密码、令牌等凭据。
