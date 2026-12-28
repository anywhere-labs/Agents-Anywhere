# Desktop 开发指南

Electron 承载 Web 工作台，负责窗口、系统集成、本机 Connector 和更新。通用页面交互在 Web 端实现。需要系统能力时，先确认浏览器和移动端没有这项能力时如何表现。路径和命令均相对本目录。

## 从现象判断归属

| 现象 | 优先查看 | 需要验证 |
| --- | --- | --- |
| 窗口、托盘、通知、退出异常 | [主进程服务](src/main/cordis/)、[退出流程](src/main/quit-flow.ts) | 关闭窗口、重新打开、退出应用、系统关机的差别。重复打开不能重复注册监听。 |
| 本机设备离线或重复启动 | [Connector 托管](src/main/connector-supervisor.ts)、[会话](src/main/cordis/connector-session.ts) | 区分本机托管、附着已有进程、冲突。退出时不能误杀外部进程，重连不能残留旧订阅。 |
| 只有安装包白屏、刷新失败 | [静态资源协议](src/main/app-protocol.ts)、[资源路径](src/main/paths.ts) | 用实际静态导出核对资源、动态路由占位、深链和断网启动。开发服务器可用不能证明安装包正常。 |
| GUI 能启动，Agent 或 CLI 找不到 | [Shell 环境](src/main/shell-env.ts)、[CLI 安装](src/main/cli-installer.ts)、[打包入口](scripts/bundle-connector.mjs) | 分别从图形界面和终端启动，核对运行时、PATH、通道和带空格的路径。加载子进程业务代码前清除 `ELECTRON_RUN_AS_NODE`。 |
| 更新检测、下载或重启异常 | [更新服务](src/main/update-service.ts)、[版本判断](src/main/update-version.ts) | 验证旧版更新源、预发布通道、失败后重试。保留来源信任和签名校验，校验失败就停止安装。 |

## 宿主和渲染层

- [main.ts](src/main/main.ts) 只做生命周期与装配。新能力通过 Cordis 服务或插件接入，不能反向依赖主入口。核心服务与 Connector 进程、会话规则保持可无界面测试。Service 子类使用 TypeScript `private`，避免 ES `#private` 和代理冲突。见[架构测试](tests/desktop-cordis.test.ts)。
- 在 [bridge.ts](src/shared/bridge.ts) 定义最小能力，由 [preload.cts](src/preload/preload.cts) 暴露，保留 CommonJS 预加载。主进程校验 IPC 来源 `app://aa/` 和参数，深链走白名单。维持 `contextIsolation`、`sandbox`、`webSecurity` 开启及 `nodeIntegration` 关闭。
- 凭据经 [secure-store.ts](src/main/secure-store.ts) 和系统 `safeStorage` 加密，使用 `0600` 原子写入。Linux 禁止退回 `basic_text`。不要把私钥、任意文件访问或通用命令执行能力暴露给页面。

## 验证与打包

先在同通道 Connector 目录运行 `corepack yarn build`。回到本目录，首次安装用 `corepack yarn install`。LocalAdmin 契约变动用 `corepack yarn contracts:generate` 同步客户端。

```bash
corepack yarn check
```

检查会启动真实的 Connector。涉及打包再运行 `corepack yarn build`，并核对目标平台上的实际启动与退出。正式 macOS 签名和公证按仓库发布指南使用 `scripts/release-mac-local.mjs` 的隔离构建，不覆盖正在运行的应用。凭据保留在受忽略的本机配置中。
