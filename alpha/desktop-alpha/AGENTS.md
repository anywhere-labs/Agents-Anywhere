# Agents Anywhere v3 Desktop (`desktop-v3`) — Agent Guidelines

`desktop-v3/` 是 Agents Anywhere v3 的 Electron 桌面宿主壳（Electron `>= 35`，当前 `45.5.0`、TypeScript、Node `>= 22.5`、Yarn 4），负责托管或附着本机 `connector-v3`、通过 `app://aa/`（`verified_app` 绿锁）承载 `web-v3` 静态导出并反代控制面 HTTP、通过 OS Keychain 保护端侧密钥，以及承接系统托盘、通知、Deep Link 与自动更新。

## 目录职责地图

| 路径 | 职责与边界 |
| --- | --- |
| `src/main/main.ts` | 应用生命周期、单实例锁、特权 `app://` Scheme 注册与 Cordis v4 服务 DAG 顶层装配。 |
| `src/main/cordis/` | 主进程 Cordis v4 服务与插件树：`desktop-bus.ts`（`DesktopBusService`）、`core-services.ts`（无 Electron 依赖的设置/网络策略/Connector/更新服务）、`connector-{process,session}.ts`（子进程与 `meshcall/cordis` `LocalAdmin` 会话及 watch Fibers）、`window-service.ts`、`secrets-service.ts`、`notifications-plugin.ts`、`tray-menu-plugin.ts`、`protocol-plugin.ts`、`ipc-plugin.ts`。 |
| `src/main/connector-supervisor.ts`、`shell-env.ts` | `managed` / `attached` / `conflict` 三态 Connector 托管门面（内部挂载 `src/main/cordis/connector-session.ts` Fibers）、登录 Shell 环境采集与 `ELECTRON_RUN_AS_NODE` 剥离。 |
| `src/main/app-protocol.ts`、`fallback-page.ts` | `app://aa/` 静态协议、Next.js `_` 占位符路由解析、控制面反代（剥离 Origin/Cookie）与未构建诊断页。 |
| `src/main/secure-store.ts`、`keychain-notice.ts`、`deep-link.ts`、`factory-reset.ts` | OS Keychain（`safeStorage` + `0600`，拒绝对 Linux `basic_text` 明文回退）、Deep Link 白名单与恢复出厂设置。 |
| `src/main/update-{service,download,version}.ts`、`release-notes.ts` | 双轨自动更新、官方/自建更新源信任分级、签名校验 Fail-Closed 与发布说明渲染。 |
| `src/main/machine-state.ts`、`machine-state-lock.ts`、`cli-installer.ts` | `desktop-v3.json` / `connector-runtime.json` 原子发现写入、跨语言回环 TCP 租约锁与 `orches`/`anywhere-cli` 一键安装。 |
| `src/main/{window-chrome,window-bounds,window-zoom,splash-overlay,quit-flow,startup-launch,context-menu,file-open,side-browser,notifications,network-proxy}.ts` | 窗口材质（Vibrancy/Mica/Acrylic）、缩放锁定 100%、启动页、退出确认、右键菜单、内置侧边浏览器与系统代理。 |
| `src/preload/preload.cts` & `src/shared/bridge.ts` | CommonJS 沙箱预加载 `window.aaDesktop` 桥接与前后端共享 IPC 契约类型。 |
| `generated/local-admin{,-cordis}.ts` & `scripts/` | 自动生成的 `LocalAdminClient` 与 `LocalAdminRpcPlugin`（严禁手改），以及 `signing-config.mjs`（多证书/Team ID 槽位）、`dist-desktop.mjs`、`release-mac-local.mjs`。 |

## 好例子与反例（先看邻居再动手）

新增桌面宿主能力或拆分逻辑时，**照好例子组织模块，禁止继续往反例大文件里堆叠**：

- **好例子（照着写）**：
  - `src/main/cordis/core-services.ts` & `src/main/cordis/connector-session.ts` — Cordis v4 服务与 `meshcall/cordis` Fiber 组合，严禁在 `extends Service` 子类里使用 ES `#private` 字段（会被 Cordis `Proxy` 拦截，须用 TypeScript `private _`），核心逻辑与 Electron GUI 解耦以便无界面单测。
  - `src/main/secure-store.ts`（220 行）— OS Keychain 封装与 `0600` 原子密文落盘，显式拒绝 Linux `basic_text` 明文回退，依赖接口注入便于无 GUI 单测。
  - `src/main/quit-flow.ts`（195 行）— 退出确认与系统关机宽限流程，与 Electron 弹窗完全解耦，可脱离界面完整单测。
  - `src/main/app-protocol.ts`（416 行）— `app://aa/` 静态协议、真实静态文件优先于 Next.js `_` 占位符、控制面反代与会话权限门控。
  - `src/main/update-download.ts`（140 行）& `src/main/update-version.ts`（73 行）— 从更新主流程抽出的纯下载器与版本判定模块。
  - `src/main/shell-env.ts`（86 行）— macOS/Linux GUI 启动时读取登录 Shell 环境变量，并在派生子进程前显式剥离 `ELECTRON_RUN_AS_NODE`。
- **反例（历史大文件，禁止继续膨胀）**：
  - `src/main/update-service.ts`（1747 行）— `electron-updater` + `/healthz` 兼容回退、状态广播与调度混杂。

## 代码落点与「碰了就搬一块」

- **新模块与拆分去向**：新增主进程子系统，或修改上述 `>1500` 行文件超过 50 行时，直接落入 `src/main/<focused-module>.ts`，参考 `quit-flow.ts` / `update-download.ts` 把纯规则与 Electron 实例解耦，并配套 `tests/<module>.test.ts`。
- **TypeScript 自动搬运**：拆离 `>1500` 行文件内的顶层声明时，可直接使用仓库工具自动移动声明并重写全项目引用：
  ```bash
  node scripts/extract-module.mjs --from desktop-v3/src/main/<src>.ts --symbols <a,b> --to desktop-v3/src/main/<dst>.ts
  ```
- **IPC 桥接与契约生成**：主进程与渲染层的桥接类型统一放在 `src/shared/bridge.ts`（705 行）并经 `src/preload/preload.cts` 暴露；`generated/local-admin.ts` 由 `corepack yarn contracts:generate` 生成，严禁手改。

## 关键平台约束

- **沙箱与来源校验**：渲染层强制 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`；所有 IPC 严格校验发送方来源为 `app://aa/`；`src/preload/preload.cts` 编译为 CommonJS `preload.cjs`。
- **Cordis 架构硬边界（由 `tests/desktop-cordis.test.ts` 自动化守护）**：全仓 `extends Service` 禁用 ES `#private`（必须用 TypeScript `private _`）；`src/main/cordis/{desktop-bus,core-services,connector-process,connector-session}.ts` 保持无 Electron 依赖以便无头单测；`src/main/cordis/*.ts` 严禁回引 `../main` 且单文件 `≤ 700` 行；`main.ts` 保持薄装配（禁用裸 `new BrowserWindow|Tray|Notification`、`ipcMain.handle(`，且 `≤ 600` 行）；全仓新建源文件 `≤ 800` 行，既有历史大文件冻结只降不升。
- **`ELECTRON_RUN_AS_NODE` 环境变量剥离**：派生外部 CLI、登录 Shell（`src/main/shell-env.ts`）或内置 Connector（`scripts/bundle-connector.mjs` 生成的 `desktop-entry.mjs`）时，必须在子进程加载业务代码前删除 `ELECTRON_RUN_AS_NODE`，防止污染子进程及其拉起的 ACP/AAP Agent。
- **OS Keychain 安全边界**：端侧私钥和敏感凭据仅通过 `safeStorage` + `0600` 原子密文落盘，Linux 下严禁退化为 `basic_text` 明文存储。
- **本地 macOS 签名与公证发布**：本地发版统一使用 `node desktop-v3/scripts/release-mac-local.mjs`，它会在独立临时 git worktree 中构建双架构包（`arm64` + `x64`）、完成 Developer ID 签名与 Apple 公证并合并更新 Feed，**绝不触碰本机正在运行的 `desktop-v3/release/mac-arm64/Agents Anywhere.app`**；凭据只放被 `.gitignore` 忽略的 `.env.release.local`，严禁提交证书或凭据。
- **不提交 lockfile 与构建产物**：禁止提交 `yarn.lock`、`dist/`、`build/`、`release/`。

## 验证命令

```bash
# desktop-v3 测试会启动真实的 connector-v3；若改动过 connector-v3 需先构建
(cd ../connector-v3 && corepack yarn build)

# 全量 headless 检查（契约漂移校验 + TypeScript 类型检查 + 单元与真实 connector 集成测试）
corepack yarn check

# 修改 connector-v3 的 LocalAdmin 契约后同步客户端
corepack yarn contracts:generate
```
