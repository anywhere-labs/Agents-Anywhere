# Agents Anywhere v3 Desktop 本机安装发现契约（`desktop-v3.json` v1）

本文档定义 Agents Anywhere v3 Desktop（`desktop-v3`）在本机发布的安装与静默启动能力发现文件，供 DSH 插件（`@agents-anywhere/dsh-agent-bridge`）及其他本机集成方只读发现桌面端是否已安装、如何静默拉起以及如何与本机 Connector 协同。

## 路径与权限

- **主路径（v3 专属）**：`<OS user home>/.agents-anywhere/desktop-v3.json`
  - 始终基于操作系统用户主目录（Node 使用 `os.userInfo().homedir`），不随 `AA_CONNECTOR_DATA_DIR` 改变，确保外部集成方始终可在固定位置只读发现。
  - 目录权限 `0700`，文件权限 `0600`，使用临时文件 + `fsync` + 原子 `rename` 写入，并经短期文件锁（`<file>.lock.json`）串行化并发写入。
- **兼容路径**：`desktop-v3` 启动时仍同步更新 `<OS user home>/.agents-anywhere/connector-runtime.json` 的 `desktop` 字段（历史 v2 格式见 `_deprecated/v2/contracts/local-machine/2.0/README.md`），保持对现有只读消费者与旧版插件的向后兼容。

## Schema（`v: 1`）

```json
{
  "v": 1,
  "appId": "dev.agentsanywhere.desktop.v3",
  "scheme": "dev.agentsanywhere.desktop.v3",
  "version": "3.0.0-beta.3",
  "platform": "darwin",
  "packaged": true,
  "appPath": "/Applications/Agents Anywhere.app",
  "executablePath": "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
  "launchArgs": [],
  "silentLaunchArgs": ["--hidden"],
  "dataDir": "/Users/alice/.agents-anywhere/connector-v3",
  "updatedAt": "2026-12-11T02:20:00.000Z"
}
```

### 字段说明

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `v` | `1` | 是 | 契约版本号。`v: 1` 内仅做向后兼容的新增字段，不重命名或删除已有字段。 |
| `appId` | `string` | 是 | 桌面应用唯一标识（`dev.agentsanywhere.desktop.v3`）。 |
| `scheme` | `string` | 是 | Deep Link URL Scheme（`dev.agentsanywhere.desktop.v3`）。 |
| `version` | `string` | 是 | 桌面端版本号（`app.getVersion()`，如 `3.0.0-beta.3`）。 |
| `platform` | `"darwin" \| "win32" \| "linux"` | 是 | 写入记录时的操作系统平台（`process.platform`）。 |
| `packaged` | `boolean` | 是 | `true` 表示正式打包安装包；`false` 表示本地源码开发运行（Electron + 项目路径）。 |
| `appPath` | `string` | 是 | 经 `realpath` 解析的应用绝对路径（macOS 为 `.app` bundle 目录，Win/Linux 打包版为安装目录，开发模式为项目目录）。 |
| `executablePath` | `string` | 是 | 经 `realpath` 解析的可执行文件绝对路径（Linux AppImage 记录 `APPIMAGE` 外部路径而非临时挂载路径）。 |
| `launchArgs` | `string[]` | 是 | 启动应用所需的固定前置参数（正式打包版通常为 `[]`，开发模式为 `[appPath]`）。 |
| `silentLaunchArgs` | `string[]` | 是 | 静默后台启动（驻留系统托盘、不弹出主窗口、macOS 不在 Dock 弹跳）所需追加的命令行参数，当前固定为 `["--hidden"]`。 |
| `dataDir` | `string` | 是 | 该桌面端使用的 Connector 数据目录绝对路径（默认 `~/.agents-anywhere/connector-v3`）。 |
| `updatedAt` | `string` | 是 | ISO-8601 UTC 时间戳；仅在语义字段发生变化时更新并重写文件。 |

## 写入与防污染规则（Desktop v3）

1. **正式版优先保护（Dev 不覆盖 Packaged）**：
   - 若 `desktop-v3.json`（或 `connector-runtime.json` 的 `desktop` 字段）已存在有效的 `packaged: true` 记录，且其 `executablePath` 在磁盘上仍存在且可执行，**开发模式（`packaged: false`）不得覆盖该记录**。
   - 仅当本机不存在有效的打包版记录（例如纯开发环境或打包版已卸载）时，开发模式才会写入 `packaged: false` 记录。
2. **幂等写入**：
   - 比较除 `updatedAt` 外的全部字段；完全一致时不重写文件，避免触发不必要的文件监听或磁盘写入。
3. **只增不破**：
   - 写入 `connector-runtime.json` 时遵循历史 `local-machine/2.0` 兼容格式，保留 `connectorIds`、`runtime`、`onboarding` 与未知字段。

## 消费与静默拉起规则（DSH 插件等只读集成方）

1. **读取优先级**：
   - 优先读取 `~/.agents-anywhere/desktop-v3.json`；若该文件不存在（`ENOENT`），回退读取 `~/.agents-anywhere/connector-runtime.json` 的 `desktop` 字段。
   - 集成方**严格只读**，不创建、不修改、不删除安装记录。
2. **有效性校验**：
   - 必须校验 `platform === process.platform`、`executablePath` 为绝对路径且在磁盘上作为普通文件存在且可执行；若目标文件不存在（`ENOENT`），视为桌面端已卸载或移动（状态 `absent`）。
   - `packaged === false` 的开发记录仅在其主进程当前存活时视为 `running`；未运行时视为 `absent`，不得自动拉起开发版 Electron。
   - 仅 `packaged === true` 的有效记录在未运行时视为 `installed`。
3. **静默拉起方式（仅在 `silentLaunchArgs` 非空时执行）**：
   - **macOS**：优先通过 LaunchServices 后台启动：`open -g -a <appPath> --args ...silentLaunchArgs`（`-g` 不切前台、不抢焦点；Desktop v3 收到 `--hidden` 后设 `activationPolicy("accessory")` 并隐藏 Dock 图标，不创建主窗口）。
   - **Windows**：直接分离启动 `spawn(executablePath, [...launchArgs, ...silentLaunchArgs], { detached: true, stdio: "ignore", windowsHide: false })`（**不得**对 GUI 桌面端设置 `windowsHide: true`，以免吞掉用户之后首次点击托盘图标时打开的窗口；Desktop v3 自身通过 `--hidden` 不创建窗口）。
   - **Linux**：直接分离启动 `spawn(executablePath, [...launchArgs, ...silentLaunchArgs], { detached: true, stdio: "ignore" })`。
   - **重复拉起安全**：Desktop v3 已在运行时再次收到含 `--hidden` 的调用，其 `second-instance` 处理程序不弹出或聚焦主窗口。
4. **生命周期与防复活**：
   - 检测到 `installed` 时，仅在宿主初始化（如 DSH 插件启动）或用户显式开启开关时静默拉起一次；若用户随后手动退出 AA Desktop，不得在轮询中反复自动重启桌面端，而应保持已安装未运行态并在界面提供显式打开入口。
