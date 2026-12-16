<!-- aa:block id="env.ports-and-schemes" -->
# 环境变量、端口与本机产物总表

> [English Version](../en/env-and-ports.md) · 适用版本：v3 主线（`3.0.0-beta.9`）

### 全栈端口与 URL Scheme 速查

| 端口 / Scheme | 归属 | 监听范围 / 用途 |
| --- | --- | --- |
| `127.0.0.1:3001` | `web-v3` (`yarn dev`) | 本地前端开发服务器 |
| `127.0.0.1:8787` | `server-v3` (`uvicorn`) | 本地控制面 API（`web-v3` 通过 `AA_CONTROL_SERVER_URL` 反代） |
| `127.0.0.1:55432` / `56379` | `docker-compose.local.yml` | 本地开发/测试 PostgreSQL 17 与 Redis 8 |
| `127.0.0.1:<ephemeral>` | `connector-v3` `LocalMesh` | 本机嵌入式 `meshcall-router`（写入 `local-admin.json`） |
| `127.0.0.1:18940` | `connector-v3` Local MCP | 本机回环 MCP HTTP（可由 `AA_LOCAL_MCP_PORT` 覆盖；写 `local-mcp.json`） |
| `0.0.0.0:17420`（`17420..17440`） | `connector-v3` `LanGateway` | 本地直连单端口网关（HTTP `/lan/*` + WS `/mesh`） |
| `UDP 224.0.0.251:5353` | mDNS 发现 | 服务类型 `_agents-anywhere._tcp.local.`（可选） |
| `TCP 80 / 443`, `UDP 443` | 自托管 Caddy | 生产主域名 HTTPS / HTTP/3 入口 |
| `TCP 7000` | 自托管 `frps` | `--profile previews` 端口预览隧道服务端口 |
| `app://aa/` | `desktop-v3` | Electron 静态导出协议（`verified_app` 绿锁） |
| `aa-app://app/` | `ios-v3` | `WKURLSchemeHandler` 静态嵌入包入口（`connect-src 'none'`） |
| `https://appassets.androidplatform.net/` | `android-v3` | `WebViewAssetLoader` 静态嵌入包入口 |
| `dev.agentsanywhere.desktop.v3://` | `desktop-v3` Deep Link | OIDC / Tokens Anywhere 回调、`/claim`、`/orches`、设备/会话直达 |
| `aa-lan://v1?...` | 本地直连二维码 | 一次性局域网配对链接（`id`, `pk`, `p`, `h`, `n`, `c`, `t`） |
<!-- /aa:block -->

<!-- aa:block id="env.local-artifacts" -->
## 工作设备本机磁盘产物（`~/.agents-anywhere/`）

默认数据目录为 `~/.agents-anywhere/connector-v3`（可通过 `--data-dir` 或 `AA_CONNECTOR_DATA_DIR` 覆盖）：

| 文件路径 | 权限 | 用途与注意事项 |
| --- | :---: | --- |
| `~/.agents-anywhere/connector-v3/state.db` | `0600` | SQLite WAL 真相库：设备身份、配对白名单、项目实体、Sidecar、模型网关首次接管原始备份（**不含对话正文**） |
| `~/.agents-anywhere/connector-v3/cache/cache.db` | `0600` | 可销毁重建的扫描/版本/能力/会话列表缓存（`anywhere-cli cache clear`） |
| `~/.agents-anywhere/connector-v3/local-admin.json` | `0600` | 本机 `LocalMesh` 端口、`admin_token` 与 PID（用于活体探活与单实例互斥） |
| `~/.agents-anywhere/connector-v3/local-mcp.json` | `0600` | 本机回环 MCP URL 与 `aamcp_local_...` Bearer Token（`orches` 毫秒直连读取） |
| `~/.agents-anywhere/connector-v3/orches-mcp-auth.json` | `0600` | `orches` 云端 OAuth 2.1 Token 凭据 |
| `~/.agents-anywhere/connector-v3/orches-cache.json` | `0600` | `orches` 近期设备/会话短句柄映射缓存（`s1`、`s2`） |
| `~/.agents-anywhere/desktop-v3.json` | `0644` | Desktop v3 安装发现登记（`version`、`appId`、`scheme`、`silentLaunchArgs`、`dataDir`，见 [desktop-install.md](../v3/desktop-install.md)） |
| `~/.agents-anywhere/connector-runtime.json` | `0644` | 兼容旧插件的运行态记录（开发模式不会覆盖已安装的打包版记录） |
<!-- /aa:block -->

<!-- aa:block id="env.connector-desktop-web" -->
## Connector、Desktop 与 Web 核心环境变量

| 环境变量 | 适用端 | 说明 |
| --- | --- | --- |
| `AA_CONNECTOR_DATA_DIR` | `connector-v3`, `desktop-v3`, `orches-cli` | 覆盖默认数据目录 `~/.agents-anywhere/connector-v3`（联调测试必设） |
| `AA_SERVER_URL` | `connector-v3` | 指定默认控制面地址（CLI 也可通过 `--server` 覆盖） |
| `AA_LOCAL_MCP_PORT` | `connector-v3` | 覆盖本机回环 MCP 监听端口（默认 `18940`） |
| `AA_FRPC_BIN` | `connector-v3` | 指定自定义 `frpc` 可执行文件路径 |
| `AA_DEBUG` | `connector-v3` | 开启详细调试日志输出 |
| `AA_CONTROL_SERVER_URL` | `web-v3` | Next.js dev/server 反代 `/api/control/*` 目标地址（本地通常 `http://127.0.0.1:8787`） |
| `AA_DESKTOP_EXPORT=1` | `web-v3` | 触发 Desktop 静态导出（输出 `.next-desktop/`） |
| `AA_MOBILE_EMBED=1` | `web-v3` | 触发 iOS / Android 静态嵌入包导出（`corepack yarn mobile:build` → `out-mobile/`） |
| `NEXT_PUBLIC_AA_CONTROL_URL` | `web-v3` | 浏览器直连控制面 URL（可选，覆盖同域 `/api/control`） |
| `AA_DESKTOP_CONTROL_URL` | `desktop-v3` | 覆盖 Desktop 内置默认控制面地址 |
| `AA_DESKTOP_CONNECTOR_ENTRY` / `AA_DESKTOP_WEB_DIR` / `AA_ORCHES_BIN` | `desktop-v3` | 开发或测试覆盖内嵌 Connector 入口、Web 静态目录与 `orches` 二进制路径 |
| `AA_DESKTOP_UPDATE_FEED_URL` / `AA_DESKTOP_UPDATE_PRERELEASE_FEED_URL` | `desktop-v3` | 覆盖自动更新 Generic HTTPS Feed 地址 |
| `MESHCALL_STRICT=1` | `connector-v3`, `server-v3` | 将 MeshCall 契约警告升级为致命错误（开发与 CI 必开） |
<!-- /aa:block -->

<!-- aa:block id="env.server" -->
## Server v3 核心环境变量分组（源码：`server-v3/aa_control/core/config.py`）

`server-v3` 共定义 181 项配置（~170 个 `AA_*` 环境变量）；部署模板见 [`docker/v3/.env.example`](../../docker/v3/.env.example)，进阶细节见 [`docker/ADVANCED_FEATURES.md`](../../docker/ADVANCED_FEATURES.md)：

| 分组 | 关键环境变量 | 说明 |
| --- | --- | --- |
| **数据库与缓存** | `AA_CONTROL_DB_URL`, `AA_CONTROL_REDIS_URL`, `AA_CONTROL_TEST_DB_URL`, `AA_CONTROL_TEST_REDIS_URL` | 生产/开发与测试严格分离；测试库名必须含 `test` |
| **密钥与反代** | `AA_CONTROL_SECRET`, `AA_CONTROL_FORWARDED_ALLOW_IPS`, `AA_WEB_ORIGIN` | 服务端签名密钥、受信任反代网段与站点 Origin |
| **认证与 OIDC** | `AA_AUTH_MODE` (`local\|oidc`), `AA_OIDC_*` | 外部 OIDC 发现/JWKS 与权益同步 |
| **MeshCall 路由** | `AA_ROUTER_URL`, `AA_ROUTER_PUBLIC_URL`, `AA_ROUTER_USER`, `AA_ROUTER_PASSWORD`, `MESHCALL_ROUTER_AUTH` | 边缘 `meshcall-router` 凭据（PBKDF2-SHA256 哈希 JSON） |
| **云盘对象存储** | `AA_S3_ENDPOINT`, `AA_S3_PUBLIC_ENDPOINT`, `AA_S3_BUCKET`, `AA_S3_REGION`, `AA_S3_ACCESS_KEY_ID`, `AA_S3_SECRET_ACCESS_KEY`, `AA_S3_PATH_STYLE` | 内网建桶/清理用 `AA_S3_ENDPOINT`，客户端 SigV4 预签名用 `AA_S3_PUBLIC_ENDPOINT` |
| **FRP 端口预览** | `AA_PREVIEW_ENABLED`, `AA_PREVIEW_DOMAIN`, `AA_PREVIEW_FRP_SERVER_ADDR`, `AA_PREVIEW_FRP_SERVER_PORT`, `AA_PREVIEW_FRP_TOKEN`, **`AA_PREVIEW_FRP_PLUGIN_SECRET`**, **`AA_PREVIEW_TLS_ASK_SECRET`** | 启用预览时两项密钥均必须非空（默认 fail-closed 拒绝） |
| **推送与灵动岛** | `AA_VAPID_*`（Web Push）, `AA_JPUSH_*`（Android/iOS）, `AA_APNS_*`（iOS 直连 `.p8`）, `AA_IOS_PUSH_PROVIDER` (`auto\|apns\|jpush`) | v3 已彻底移除旧版 FCM |
| **Tokens Anywhere** | `AA_TOKENS_ANYWHERE_*` | 可选托管模型服务站点与 OAuth PKCE 客户端参数 |
<!-- /aa:block -->

<!-- aa:block id="env.mobile-build" -->
## iOS & Android 构建与签名环境变量

- **iOS (`ios-v3/`)**：
  - 本地签名写入被 `.gitignore` 忽略的 `ios-v3/Config/LocalSigning.xcconfig`（`DEVELOPMENT_TEAM`、可选 `AA_BUNDLE_ID_PREFIX`），严禁写入 `project.pbxproj`。
  - `AA_WEB_BUNDLE_DIR`：可选，覆盖默认 `../web-v3/out-mobile` 查找路径。
  - `MESHCALL_BIN`：CI 契约校验时指向预编译 `meshcall` CLI。
- **Android (`android-v3/`)**：
  - `JAVA_HOME`（JDK 17）、`ANDROID_HOME`、`MESHCALL_JVM_DIR`（`-Paa.meshcallJvmDir`）。
  - 签名：`ANDROID_KEYSTORE_PATH` / `ANDROID_KEYSTORE_PASSWORD` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASSWORD`（支持 `-Paa.*` 覆盖，Release 禁回退 debug 签名；仅 CI dry-run 允许 `AA_ALLOW_UNSIGNED_RELEASE=1`）。
  - 版本与推送：`AA_ANDROID_VERSION_NAME`、`AA_ANDROID_VERSION_CODE`、`AA_JPUSH_APP_KEY`。
<!-- /aa:block -->
