# Agents Anywhere v3 Desktop（`desktop-v3`）

`desktop-v3` 是 Agents Anywhere v3 架构的第二层（Electron 桌面宿主壳），负责托管或附着本机 `connector-v3`、以 `app://aa/`（`verified_app` 绿锁）承载共用前端 `web-v3` 静态导出并反代控制面 HTTP、通过 OS Keychain（`safeStorage`）保护端侧密钥，以及通过原生系统通知与托盘驱动跨设备 SAS 配对审批。

## Windows 按需启动助手

在托盘右键单击 Agents Anywhere，打开「助手启动方式」。可以分别为 Codex、反重力和 DSH NEXT 选择启动方式。重启由桌面端托管的本机 Connector 后生效。已连接的外部 Connector 仍使用自己的设置。

- **自动启动**（默认）沿用现有行为，启动已启用的助手。
- **按需启动**让助手待命，列表先显示缓存。打开或恢复实时对话、创建对话、主动加载模型或手动重启时会启动相应助手。
- **仅连接**适用于 DSH NEXT。请自行启动 NEXT，桌面端只尝试连接。

在本机工作台或已加密配对的本人 iPhone 上新建对话时，选择「按需选模型」→「启动并加载模型」即可在首条消息前选模型。仅连接模式下请选择「连接并加载模型」。如果助手支持思考强度，也可一起调整。加载本身不会发送消息。

部分客户端会把首次出现的默认权限作为手动选择提交。为避免误改权限，仅切换模型或思考强度时，菜单会暂时隐藏其他选项。需要设置权限时，等助手启动后重新进入新对话，先选权限再选模型。

## 已实现功能

- **极薄 Electron 主进程 & 安全边界**：
  - 要求 Electron `>= 35`（当前 `45.5.0`），主进程以 ESM 运行，沙箱预加载脚本 [preload.cts](src/preload/preload.cts) 编译为 CommonJS `preload.cjs`（`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`），所有 IPC 严格校验来源为 `app://aa/`。
  - `app://aa/` 静态协议与反代（[app-protocol.ts](src/main/app-protocol.ts)）：真实静态文件优先于 Next.js 动态 `_` 占位符，反代 `/api/control/*` 与 `/api/remote?url=...`（自动剥离 `Origin`/`Cookie`/`Set-Cookie`），并剥离 WebSocket 升级请求的 `Origin` 头。
  - 在 `web-v3` 静态导出尚未构建前，访问 `app://aa/` 自动展示内建宿主诊断页（[fallback-page.ts](src/main/fallback-page.ts)）。
- **单实例与 Connector 托管/附着双模式（[connector-supervisor.ts](src/main/connector-supervisor.ts)）**：
  - 与 `anywhere-cli` 共享默认数据目录 `~/.agents-anywhere/connector-v3`（支持 `AA_CONNECTOR_DATA_DIR` 覆盖）。
  - 启动先探活 `local-admin.json`（`aa.v3.LocalAdmin/status`）：
    - 无运行中实例 → **托管模式（`managed`）**，以 `ELECTRON_RUN_AS_NODE=1` 拉起 `serve --rpc --shutdown-on-stdin-close`，解析单行 `ready` JSON；退出时关闭子进程 `stdin` 优雅停机。
    - 已有兼容版本外部 Connector → **附着模式（`attached`）**，直接连接其本机 Router，退出时仅断开附着、绝不杀死外部 Connector。
    - 版本不兼容或锁无响应 → **冲突模式（`conflict`）**，弹窗交由用户显式决定「停止旧进程并接管」或「退出」。
  - 实时订阅 `watch_status`（驱动托盘、UI 状态并在登录/注册/解绑切换活跃实例时自动经 `onLocalConnection` 推送新的本机 `mtun_...` 隧道）与 `watch_pairings`（后台弹原生系统通知并唤起窗口审批 SAS 配对）。
  - 单点登录托管：`LocalAdmin/login_start(access_level="full")`、`get_access_token`、`logout` 全部委托 `connector-v3` 原子维护。
- **OS Keychain & Deep Link**：
  - `SecureStore`（[secure-store.ts](src/main/secure-store.ts)）：`0600` 原子密文存储，Linux 下显式拒绝 `basic_text` 明文回退。
  - Deep Link（[deep-link.ts](src/main/deep-link.ts)）：支持 `dev.agentsanywhere.desktop.v3://` 路由（含 `/oauth/tokens/callback`、`/auth/oidc/callback`、`/claim`、`/orches`、`/devices/...`、`/sessions/...`）。
  - 群聊支持 `aa://groups/rm_…` 和 `aa://groups/accept?token=…`，也兼容三斜杠形式（如 `aa:///groups/rm_…`）和 Alpha 专属协议。群链接打开对应群聊，邀请链接先显示邀请信息，确认后加入。桌面端静态导出优先匹配邀请页，再匹配群聊动态页。
  - 本机安装登记（[machine-state.ts](src/main/machine-state.ts)）：启动时同步写入 v3 专属发现文件 `~/.agents-anywhere/desktop-v3.json`（含 `version`、`appId`、`scheme`、`silentLaunchArgs: ["--hidden"]` 与 `dataDir`，见 [desktop-install.md](../docs/v3/desktop-install.md)）及兼容记录 `~/.agents-anywhere/connector-runtime.json`（开发模式不会覆盖已安装的打包版记录），供 DSH 插件识别安装状态并静默拉起桌面端。
  - 退出确认（[quit-flow.ts](src/main/quit-flow.ts)）：托盘、菜单或 `Cmd+Q` 退出前弹窗提醒本机将离线并提示可直接关闭窗口留在托盘；系统关机/注销、更新重启与冲突弹窗「退出」自动跳过确认。
- **契约自动生成**：`generated/local-admin.ts` 直接由 `../connector-v3/generated/aa-v3-connector.meshcall.json` 通过 `meshcall generate` 生成，并由 `yarn contracts:check` 校验防漂移。

## 源码目录地图

| 路径 | 职责 |
| --- | --- |
| `src/main/main.ts` | Electron 生命周期、窗口/托盘与 IPC 注册入口 |
| `src/main/connector-supervisor.ts`、`shell-env.ts`、`network-proxy.ts` | Connector 三态托管/附着、登录 Shell 环境变量采集（剥离 `ELECTRON_RUN_AS_NODE`）与代理同步 |
| `src/main/app-protocol.ts`、`fallback-page.ts` | `app://aa/` 静态协议、控制面反代与诊断回退页 |
| `src/main/secure-store.ts`、`deep-link.ts`、`factory-reset.ts` | OS Keychain 密文存储、Deep Link 路由白名单与恢复出厂设置 |
| `src/main/update-{service,download,version}.ts`、`release-notes.ts` | 双轨自动更新、官方/自建源信任分级与代码签名 Fail-Closed |
| `src/main/machine-state.ts`、`machine-state-lock.ts`、`cli-installer.ts` | 本机发现文件原子写入、跨语言回环锁与 CLI 安装器 |
| `src/main/{window-chrome,window-zoom,splash-overlay,quit-flow,startup-launch,context-menu,file-open,side-browser,notifications}.ts` | 原生窗口材质、100% 缩放锁定、退出确认、内置侧边浏览器、原生右键菜单与通知 |
| `src/preload/preload.cts`、`src/shared/bridge.ts`、`generated/local-admin.ts` | 沙箱 `window.aaDesktop` 桥接、共享 IPC 契约与生成的 `LocalAdminClient` |
| `scripts/` | 打包、多证书/多 Team ID 签名槽位（`signing-config.mjs`）与本机 macOS 签名公证脚本（`release-mac-local.mjs`） |

## 构建、校验与运行

环境要求：Node.js `>= 22.5.0`，Corepack / Yarn 4，并先构建 sibling `../connector-v3`。

```bash
cd desktop-v3

# 全量 headless 检查（契约漂移校验 + TypeScript 类型检查 + 单元与真实 connector-v3 集成测试）
corepack yarn check

# 重新同步 LocalAdminClient 契约客户端
corepack yarn contracts:generate

# 构建主进程 / 打包本机 Connector / 构建 Web（缺 web-v3 时自动写入诊断页）
corepack yarn build:main
corepack yarn build:connector
corepack yarn build:web

# 本地开发启动 Electron 窗口
corepack yarn dev

# 签名 / 公证发布打包（支持 macOS Developer ID + notarytool、Windows Authenticode、Linux）
corepack yarn dist:mac      # 生成 Universal .dmg + .zip + latest-mac.yml（--arm64 / --x64 生成单架构包，CI 发布用这两种）
corepack yarn dist:win      # 生成 NSIS .exe + latest.yml
corepack yarn dist:linux    # 生成 AppImage / deb + latest-linux.yml
```

## 签名、公证与无缝自动更新

- **macOS 签名与公证（继承 v2 凭据约定）**：
  - 支持 `APPLE_KEYCHAIN_PROFILE`（`notarytool` 钥匙串配置）、`APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`（App Store Connect API Key）或 `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` 三种公证模式，以及 Keychain `Developer ID Application` 自动发现或 `MAC_CERT_P12_BASE64` + `MACOS_SIGN_IDENTITY` + `CSC_KEY_PASSWORD`。
  - 构建与打包步骤自动剥离所有签名/公证环境变量，仅在 `electron-builder` 签名阶段注入；macOS 公证采用单次 `.dmg` 提交流程（Apple 一次性公证 `.dmg` 与内部 `.app` 后，分别装订双票据并从已装订 `.app` 重建自动更新 `.zip` / `.zip.blockmap` 与同步 `*-mac.yml`），最后校验内嵌 `connector-v3` 全部原生 Mach-O 二进制（`meshcall-router`、`node-pty`、`frpc`、`orches`）以及 `.app` / `.dmg` 的 `codesign` 与 `xcrun stapler`。
  - 为控制安装包体积与公证耗时，桌面打包仅保留纯 JS 的 `@anthropic-ai/claude-agent-sdk`（不打入约 400 MB/架构的 `claude-agent-sdk-*` 原生二进制），运行时统一优先调用用户本机已安装的 `claude` CLI。
  - 未配置凭据时自动退化为未签名包（传入 `CSC_IDENTITY_AUTO_DISCOVERY=false` 可强制未签名）。
- **双轨软件更新（Generic HTTPS Feed + v2 `/healthz` 兼容回退）**：
  - 默认内置控制面地址为 `https://v3.agents-anywhere.com/api/control`，更新源配置位于 [config.json](config.json)（支持 `AA_DESKTOP_UPDATE_FEED_URL` / `AA_DESKTOP_UPDATE_PRERELEASE_FEED_URL` 覆盖）。
  - 打包且已签名环境下，通过 `electron-updater` 从 Generic HTTPS Feed（`latest-mac.yml` / `latest.yml` / `latest-linux.yml`）后台静默差量下载，并在退出安装前优雅停止托管的 `connector-v3`；未签名或无法访问 Feed 时自动回退到服务端 `/healthz` 版本检测与 HTTPS 安装包下载。

## 注意事项

- **不提交 lockfile 与构建产物**：`yarn.lock`、`dist/`、`build/`、`release/`、`.yarn/` 均已忽略。
- **`ELECTRON_RUN_AS_NODE` 隔离**：[bundle-connector.mjs](scripts/bundle-connector.mjs) 生成的 `desktop-entry.mjs` 会在加载 Connector CLI 前立即删除 `process.env.ELECTRON_RUN_AS_NODE`，防止被 Connector 拉起的 ACP/AAP Agent 误继承。

## 相关文档

- [v3 全栈架构参考（中文）](../docs/zh-CN/architecture.md) · [Architecture Reference (EN)](../docs/en/architecture.md)
- [环境变量、端口与本机产物总表](../docs/zh-CN/env-and-ports.md)
- [v3 CI/CD 编译与发布指南](../docs/v3/release-cicd.md)
- [本机安装发现契约（`desktop-v3.json`）](../docs/v3/desktop-install.md)
- [connector-v3 说明](../connector-v3/README.md)
