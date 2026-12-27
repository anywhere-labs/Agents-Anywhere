<!-- aa:block id="proto.overview" -->
# 协议、RPC 与契约速查手册

> [English Version](../en/protocols-and-contracts.md) · 适用版本：v3 主线（`3.0.0-beta.9`）

Agents Anywhere v3 坚持「**代码即契约（Code-as-Contract）**」：所有 MeshCall 服务签名以 TypeScript Zod（`connector-v3`）或 Python Pydantic（`server-v3`）为唯一源码真相，禁止手改任何生成产物。

### 契约生成与同步链路

```text
connector-v3/src/services/*.ts (Zod)
  └─ corepack yarn contracts:generate
     └─ connector-v3/generated/{aa-v3-connector.meshcall.json, clients/*.ts}
        ├─ web-v3:     corepack yarn contracts:sync   → web-v3/lib/generated/
        ├─ desktop-v3: corepack yarn contracts:generate → desktop-v3/src/generated/
        ├─ ios-v3:     ./ios-v3/scripts/sync-contracts.sh → AAClientCore/Generated/
        └─ android-v3: ./android-v3/scripts/sync-contracts.sh → core/.../generated/

server-v3/aa_control/{rpc,api}/*.py (Pydantic)
  └─ MESHCALL_STRICT=1 uv run python scripts/export_contracts.py
     └─ server-v3/generated/{aa-v3-control.meshcall.json, openapi.json}
        ├─ ios-v3:     ./ios-v3/scripts/sync-contracts.sh
        └─ android-v3: ./android-v3/scripts/sync-contracts.sh
```
<!-- /aa:block -->

<!-- aa:block id="proto.connector-rpcs" -->
## Connector v3 MeshCall 服务总表（145 方法 + AAP v0.1）

完整 Schema 见 [`connector-v3/generated/aa-v3-connector.meshcall.json`](../../connector-v3/generated/aa-v3-connector.meshcall.json)。

| 服务 | 方法数 | 暴露通道 | 协作者 ACL | 关键方法分组 |
| --- | ---: | --- | --- | --- |
| **`aa.v3.LocalAdmin`** | 46 | 仅 `LocalMesh`（`127.0.0.1`） | 不可达 | 生命周期（`status`, `watch_status`, `shutdown`）、RFC 8628 登录（`login_start/poll/watch`, `get_access_token`, `logout`）、上下线与模式（`online`, `offline`, `switch_mode`）、本机 MCP/代理（`set_mcp_policy`, `get_local_mcp`, `set_service_proxy`）、配对与白名单（`watch_pairings`, `resolve_pairing`, `list/add/revoke_client`）、LAN 宿主与对端管理（`lan_status/update_settings/create_pairing_qr/discover/probe/peer_*`） |
| **`aa.v3.DeviceAdmin`** | 10 | 仅 `RemoteMesh`（控制面调用） | 禁止 | `ping`, `close_tunnel_sessions`, `check_update`, `rename`, `set_color`, `force_logout`, `revoke_collaborator_clients`, `pairing_start/reveal/status` |
| **`aa.v3.Agents`** | 32 | Local / Remote / LAN | 仅只读列表与状态（禁安装/更新/设置/模型网关） | 发现与生命周期（`list`, `watch`, `refresh_scan`, `enable/disable/restart`, `add/remove_custom`）、安装与更新（`install`, `check_updates`, `update`）、鉴权（`sign_in`, `cancel_sign_in`, `auth_status`, `sign_out`）、原生模型网关（`list/inspect/diff/apply/restore_agent_config`, `list/upsert/delete_local_profile`, `subscription_usage`） |
| **`aa.v3.Device`** | 41 | Local / Remote / LAN（受限子集） | 允许项目/会话元数据/FS/Git/附件；禁设备设置、更新、白名单、`lan_*` | 设备信息与设置（`info`, `update_settings`）、项目与会话 Sidecar（`*_project`, `set_session_pinned/archived`, `reorder_session`, `mark_session_read`, `*_session_tab`, `rename_session`）、文件系统与 Git（`fs_list/search/stat/read/write/mkdir`, `git_status/diff`）、附件与云盘（`save_attachment`, `fetch/push_drive_file`）、远程宿主更新（`get/check/start/cancel/install_update`）、LAN 单跳中转（`lan_list_peers`, `lan_set_peer_relay`, `lan_relay_unary/stream/terminal_attach`） |
| **`aa.v3.Terminals`** | 8 | Local / Remote / LAN | 允许 | `list`, `create`, `exec_command`, `read_output`, `write_input`, `resize`, `close`, `attach`（首帧 `@xterm/headless` 快照 + `seq` 续传） |
| **`aa.v3.Logs`** | 2 | Local / Remote | **禁止** | `list`, `watch` |
| **`aa.v3.Previews`** | 6 | Local / Remote（**禁 LAN**） | 仅允许私有预览 | `list`, `list_ports`, `open`, `update`, `close`, `watch` |
| **`aap.v1.Agents` & `aap.v1.Sessions`** | AAP v0.1 | Local / Remote / LAN | 允许 | 统一流式对话、首帧完整快照 + 整项幂等更新、审批/结构化表单、排队/插话/分叉/撤回、上下文压缩（定义见 [`anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol)，挂载于 `vendor/aap/` 与 `alpha/vendor/aap/`） |
<!-- /aa:block -->

<!-- aa:block id="proto.control-rpcs" -->
## Server v3 控制面 RPC（`aa.v3.Control`，18 方法）

完整 Schema 见 [`server-v3/generated/aa-v3-control.meshcall.json`](../../server-v3/generated/aa-v3-control.meshcall.json)。

| 分组 | 方法 | 职责与边界 |
| --- | --- | --- |
| **设备车队管理** | `list_devices`, `get_device`, `rename_device`, `set_device_color`, `delete_device`, `watch_devices`, `ping_device`, `check_device_update` | 维护用户与协作者可见设备列表、实时在线状态与远程检查更新 |
| **隧道发票与吊销** | `open_tunnel`, `revoke_tunnel` | 签发覆盖 7 个业务服务的有时效隧道发票（协作者自动套用 `TunnelScope` ACL）；吊销立即联动关闭隧道 |
| **SAS 配对中继** | `pairing_start`, `pairing_reveal`, `pairing_status` | 纯转发至目标设备 `aa.v3.DeviceAdmin`，服务端零私钥、零核对码访问 |
| **经典模式摘要与推送** | `list_sessions`, `list_sessions_once`, `presence`, `register_client_push_token`, `notify_push` | 仅对 `normal` 设备缓存 Redis 摘要；`encrypted` 设备严禁写摘要且推送强制剥离正文与 `session_id` |
<!-- /aa:block -->

<!-- aa:block id="proto.http-api" -->
## Server v3 HTTP API 端点分组（96 路径）

完整 OpenAPI 见 [`server-v3/generated/openapi.json`](../../server-v3/generated/openapi.json)（反向代理统一挂在 `/api/control/*`，根路径短链 `/d/<code>` 与 `/.well-known/*` 除外）。

| 路由前缀 | 路径数 | 鉴权层级 | 核心职责 |
| --- | ---: | --- | --- |
| `/auth/*` | 18 | Public / `full` / `device` | `local` 密码登录与首次 bootstrap、OIDC PKCE 回调、统一 RFC 8628 Device Flow（`start/preview/claim/poll`）、移动扫码登录、Token 刷新与登出 |
| `/devices/*` | 8 | `full` / `device` | 客户端生成 UUID 注册（409 冲突重试）、必填 `mode_hint`（`normal\|encrypted`）与 `e2e_public_key_hint`、设备详情与设置 |
| `/shares/*` | 2 | `full` | 跨账号设备共享邀请链接创建/接受/撤销与协作者列表（单设备上限 20 位） |
| `/providers/*` | 2 | `full` | 账号级模型网关多协议供应商云同步（支持明文服务端加密或客户端 PIN AEAD 信封） |
| `/drive/*` | 16 | `full` / Public (`/d/<code>`) | S3/RustFS 预签名直传/直下、目录浏览（`/Transfers` + `/Orches`）、配额校验与可撤销公开短下载链（`/d/<code>`） |
| `/assistant/*` | 8 | `full` | Orches 整会话同步、KEK/DEK PIN 加密信封与 Tokens Anywhere PKCE 托管 Key |
| `/previews/*` | 3 | `full` | 三层策略（全局 → 权益 → 单用户覆盖）端口预览增删改查与 `__Host-aa_preview` 鉴权 |
| `/push/*` | 7 | `full` | 推送能力发现（`/push/config`）、JPush/APNs/Web Push 与 iOS 17.2+ 灵动岛自动上岛（`/push/live-activity-start-token`）令牌注册、全分类与共享通知偏好同步（`/push/preferences`） |
| `/mcp/*`, `/oauth/*`, `/.well-known/*` | 8 | OAuth 2.1 PKCE / `full` | 云端 Streamable HTTP `/mcp`（22 工具，仅 `normal` + `allow_mcp`）、RFC 9728/8414 自动发现、动态注册与授权管理 |
| `/admin/*`, `/announcement` | 18 | `admin` / `full` | 实时 KPI、日趋势分析、用户/设备管理、元数据级审计日志、运行时开关、端口预览管理与全站公告 |
| `/internal/*`, `/healthz`, `/readyz` | 6 | Internal Secret / Public | `frps` HTTP 插件鉴权（必填非空 `AA_PREVIEW_FRP_PLUGIN_SECRET`）、预览反代内检与服务探活 |
<!-- /aa:block -->

<!-- aa:block id="proto.ssot-vectors" -->
## 共享 SSOT 契约与确定性测试向量（`contracts/aa-v3/`）

任何跨语言算法或规则变更都必须**先改 JSON 契约，再同步全部消费端并跑通单测**：

| 文件 | 规范内容 | 消费与校验端 |
| --- | --- | --- |
| `sas-vectors.json` | Commit-Reveal + 8 位 Crockford Base32 安全码帧格式与哈希向量 | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `session-merge-vectors.json` | 跨设备会话合并、标题优先级与排序向量 | `web-v3`, `ios-v3`, `android-v3` |
| `collaborator-acl.json` | 协作者方法级白名单与禁止服务/方法列表 | `server-v3`, `connector-v3` |
| `device-palette.json` | 16 色语义色板顺序、通知色值与前 8 色 UTF-16 `* 31` 哈希回退向量 | `server-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `composer-mentions-vectors.json` | `@[label](#rN)` + `<aa-refs>` 提示词编译与反向解析黄金向量 | `web-v3`, `ios-v3`, `android-v3` |
| `lan-tunnel-proof-vectors.json` | 本地直连 `Noise_IK` 隧道证明与防重放校验向量 | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `notifications-and-live-activity.json` | 7 类规范通知事件、稳定 `event_id` 与 E2EE `enc:<sha256_24>` 去重、前后台通道路由、多会话灵动岛 5 档优先级与 `alert_focus`、E2EE/协作者脱敏不变量 | `server-v3`, `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
<!-- /aa:block -->

<!-- aa:block id="proto.migrations-and-compat" -->
## 数据库迁移链（`v3_1`–`v3_13`）与向后兼容红线

`server-v3/migrations/versions/v3_N.py` 为严格线性迁移链，遵循 **Expand-First（先扩后缩）**：

| 迁移 | 变更摘要 |
| --- | --- |
| `v3_1` | 初始干净 AA v3 控制面表结构 |
| `v3_2` | 大规模管理端检索索引与 `analytics` 日聚合表 |
| `v3_3` | `assistant_tokens_connections` 增加每用户 Tokens Anywhere 站点域名 |
| `v3_4` | `users` 持久化同步的 OAuth/OIDC 套餐与权益 |
| `v3_5` | `devices` 持久化设备标识色 |
| `v3_6` | 持久化每用户全站公告已读时间戳（跨端同步关闭态） |
| `v3_7` | 新增账号级同步模型供应商表 `user_model_providers` |
| `v3_8` | 扩展 `user_model_providers` 支持 v2 多协议配置与 Tokens 模型覆盖 |
| `v3_9` | 新增跨账号设备共享表 `device_shares` 与 `device_share_invites` |
| `v3_10` | 新增 `users.notify_shared_activity`（默认关闭的共享活动推送偏好） |
| `v3_11` | 新增 `drive_share_links`（云盘可撤销公开短下载链接 `/d/<code>`） |
| `v3_12` | 为 `assistant_conversations` 新增持久化删除墓碑列（`deleted`, `deleted_at`） |
| `v3_13` | 为 `users` 新增跨端同步分类通知偏好列（`notify_on_approval`, `notify_on_question`, `notify_on_complete`, `notify_on_error`, `notify_sound`，默认开启） |

**v3 生产多端混跑强约束**：
1. **响应与事件只增不改，新字段一律 `.optional()`**：Swift `Codable` 与 Kotlin `kotlinx.serialization`（保持 `ignoreUnknownKeys = true`）按可选解码，缺失时自然降级。
2. **新 RPC 优雅降级**：新版客户端调用旧端尚不存在的方法（如 `fs_mkdir`、`lan_*`）时必须捕获 `UNIMPLEMENTED` / `method_not_found`，不得阻断主页面。
3. **每次新增跨端协议可选字段，必须补一条「旧版缺失字段 payload 正常解码」的回归单测**。
<!-- /aa:block -->

<!-- aa:block id="proto.specialized-specs" -->
## 专项线协议规范索引

以下深度线协议规范独立维护于 `docs/v3/`：
- **本地直连（LAN 模式）与单跳中转**：[`docs/v3/lan-mode-spec.md`](../v3/lan-mode-spec.md)（`LanGateway` 端点、mDNS、`aa-lan://v1`、ECDH+HMAC 证明、`aa-lan-hop` 拦截与防绕路）
- **移动端 WebView 桥接协议（`aa.native/3`）**：[`docs/v3/mobile-bridge-v3.md`](../v3/mobile-bridge-v3.md)（iOS `WKURLSchemeHandler` / Android `WebMessageListener` + `WebViewAssetLoader`、CSP、双通道帧格式）
- **Desktop 本机安装发现契约（`desktop-v3.json` v1）**：[`docs/v3/desktop-install.md`](../v3/desktop-install.md)
- **会话标题生成规则**：[`docs/v3/session-titles.md`](../v3/session-titles.md)
<!-- /aa:block -->
