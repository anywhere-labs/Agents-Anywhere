<!-- aa:block id="arch.topology" -->
# Agents Anywhere v3 全栈架构参考

> [English Version](../en/architecture.md) · 适用版本：v3 主线（`3.0.0-beta.9`） · 状态：**现行架构真相（Living Reference）**

Agents Anywhere v3 采用「**本地执行 + 轻量隐私控制面 + 类型化流式 Mesh 隧道**」分层架构：所有编码 Agent、代码仓库、文件系统与交互终端均运行在用户自己的工作设备（`connector-v3`）上；控制面（`server-v3`）仅负责账号/OIDC、设备路由发票、云盘预签名、端口预览鉴权、分享/推送与经典模式临时摘要；各客户端通过 MeshCall v0.5 隧道与工作设备直连通信。

```mermaid
flowchart TB
    subgraph Clients["访问端（Clients）"]
        Web["web-v3 Standalone<br/>Browser · grey lock (web_browser)"]
        Desktop["desktop-v3 Electron<br/>app://aa/ · green lock (verified_app)"]
        Mobile["ios-v3 (Swift 6) / android-v3 (Kotlin)<br/>Native Shell + out-mobile WebView (aa.native/3)"]
        Orches["orches Go CLI / External MCP"]
    end

    subgraph Cloud["控制面与边缘转发（Cloud / Self-Hosted）"]
        Control["server-v3 (FastAPI + aa.v3.Control)<br/>PG 17 · Redis 8 · S3/RustFS · FRPS · APNs/JPush"]
        EdgeRouter["meshcall-router (Edge /wss /mesh)"]
    end

    subgraph Host["工作设备（connector-v3 / anywhere-cli）"]
        LocalMesh["LocalMesh (127.0.0.1)<br/>LocalAdmin + 7 Business Services"]
        RemoteMesh["RemoteMesh (Explicit Online)<br/>DeviceGate + DeviceAdmin + 7 Services"]
        LanMesh["LanMesh (LanGateway :17420)<br/>Mandatory Noise_IK + 1-Hop Relay"]
        Hub["MultiAgentAapHub<br/>5 Native AAP + 14 ACP + Custom"]
        Cfg["Native Model Gateway Engine<br/>13 Agents Atomic Config + Backup"]
        DB["node:sqlite Dual DB<br/>state.db (truth) + cache/cache.db"]
    end

    Desktop -->|"127.0.0.1 mtun (no pairing)"| LocalMesh
    Orches -->|"127.0.0.1:18940 Loopback Fast-Path"| LocalMesh
    Clients -->|"HTTP / SSE / OAuth 2.1 /mcp"| Control
    Clients <-->|"TLS or Noise_IK E2EE Tunnel"| EdgeRouter
    EdgeRouter <--> RemoteMesh
    Desktop & Mobile <-.->|"LAN / Tailscale (Offline OK)"| LanMesh
    LocalMesh & RemoteMesh & LanMesh --> Hub & Cfg & DB
```
<!-- /aa:block -->

<!-- aa:block id="arch.three-meshes" -->
## 三层物理隔离 Mesh 拓扑

`connector-v3` 将不同信任域切分为三条独立 Mesh 通道，服务注册与权限检查彼此隔离（源码：`connector-v3/src/host/connector-host.ts`、`local-router-host.ts`、`src/runtime/lan/`）：

| 通道 | 监听 / 连接位置 | 注册服务 | 鉴权与加密 | 强隔离红线 |
| --- | --- | --- | --- | --- |
| **`LocalMesh`** | 内嵌 `meshcall-router`，仅绑 `127.0.0.1:<ephemeral>`，无匿名用户 | `aa.v3.LocalAdmin`（46 方法）+ 7 个业务服务 | 本机 `admin_token` / `open_local_tunnel`（`mtun_...`），免 SAS 配对 | 绝不监听非回环网卡；单实例 `wx` 锁 + 活体探活互斥，单写入者原则 |
| **`RemoteMesh`** | 显式上线后外连云端 `meshcall-router`（`wss://<domain>/mesh`） | `aa.v3.DeviceAdmin`（10 方法）+ 7 个业务服务 | `normal`（TLS + 控制面发票）或 `encrypted`（强制 `Noise_IK` + 已批准客户端白名单） | 经 `DeviceGate`（`src/security/device-gate.ts`）强制门禁：拦截未配对访问、执行协作者 ACL、阻断 E2EE 设备开放云端 MCP |
| **`LanMesh`** | 独立 `LanGateway` 单端口（默认 `:17420`，顺延 `17420..17440`）+ 独立 `LanRouterHost` | 业务服务子集（对话、Agent、文件、终端、LAN 1-hop 中转） | 强制 `Noise_IK_25519_AESGCM_SHA256`（QR 一次性令牌或 8 位 SAS 配对）+ 独立持久化 `lan_identity` | **零账号权限**：严禁注册或访问 `LocalAdmin`、`DeviceAdmin`、`Previews`、云盘（`fetch/push_drive_file`）、宿主更新与 `lan_set_peer_relay` |

7 个核心业务服务：`aap.v1.Agents`、`aap.v1.Sessions`、`aa.v3.Agents`、`aa.v3.Terminals`、`aa.v3.Device`、`aa.v3.Logs`、`aa.v3.Previews`。
<!-- /aa:block -->

<!-- aa:block id="arch.auth-and-security" -->
## 认证体系与四层安全边界

v3 刻意区分四套正交安全机制，修改任一环节时严禁混淆其信任边界：

1. **控制面认证与双级 Token（`server-v3/aa_control/services/auth*`）**：
   - 支持 `local`（PBKDF2 密码 + 首次启动 setup token 初始化首个管理员）与 `oidc`（外部 OIDC/JWKS + 周期性回查账号状态与权益）。v3 **不做**通用 IdP。
   - 统一 RFC 8628 Device Flow（`/auth/device/{start,preview,claim,poll}`）按 `access_level` 签发两档服务端签名 Token：
     - `full`：Web / Desktop / Mobile 完整用户会话；
     - `device`：无界面 CLI / 自动化业务访问，硬拦截 `/auth/device/claim|preview`、`/mcp/grants*`、`/oauth/authorize`、`/assistant/encryption*`、`/assistant/tokens`、`/admin/*`。
2. **设备保护级别与客户端信任分级**：
   - **`normal`（标准保护）**：传输层加密，云端不落盘对话正文与代码；仅在 **Redis** 临时缓存会话标题、设备名、Agent 名与待办进度（绝不写 PostgreSQL），用于跨设备列表、推送摘要、灵动岛与可选云端 MCP。
   - **`encrypted`（端到端加密）**：`Noise_IK_25519_AESGCM_SHA256`（X25519 / AES-256-GCM / SHA-256）+ Commit-Reveal 8 位 Crockford Base32 SAS（`contracts/aa-v3/sas-vectors.json`）。客户端一旦钉扎 `require_e2ee: true`，若服务端后续声明该设备变为 `normal`，客户端必须立刻暂停连接并触发降级告警。
   - **绿锁 vs 灰锁**：原生客户端（Desktop `app://aa/`、iOS、Android）标记 `trust_tier: "verified_app"`（绿锁）；浏览器访问始终标记 `trust_tier: "web_browser"`（灰锁，因前端脚本每次由 Web 宿主实时下发）。
3. **账号云同步加密（Sync Encryption / PIN）**：
   - 仅保护云端同步的模型网关配置（`user_model_providers`）与 Orches 对话/工作区文件；独立于设备 `Noise_IK` 隧道。
   - 客户端本地任意长度口令经 PBKDF2 派生 KEK 包装随机 DEK，再以 AES-256-GCM 认证加密上传；严禁人为拦截弱口令，仅做冷静提示。
4. **协作者方法级 ACL（`contracts/aa-v3/collaborator-acl.json`）**：
   - `server-v3`（`TunnelScope`）与 `connector-v3`（`DeviceGate`）双端执行同一份白名单/禁止表，确保协作者无法调用 `Logs`、Agent 安装/更新/模型网关、`DeviceAdmin`、设备设置修改、宿主更新与 `lan_*` 全部方法。
<!-- /aa:block -->

<!-- aa:block id="arch.agent-hub" -->
## 多 Agent 中枢（AAP v0.1 + ACP）与双 SQLite 底座

核心源码：`connector-v3/src/runtime/agents/multi-agent-aap-hub.ts`、`src/storage/`、`vendor/aap/`。

- **19 款内置 Agent + 任意自定义 ACP / AAP**：
  - **原生 AAP 深度驱动（5 款）**：Claude Code、Codex、DeepSeek Harness（DSH）、WorkBuddy、Pi（经 `vendor/aap/` Git Submodule 的 `@anywhere-labs/aap` 与原生适配器包；Alpha 通道独立挂载 `alpha/vendor/aap/`）。
  - **内置 ACP 目录（14 款）**：Antigravity（原生增强 ACP）、Oh My Pi（`omp`）、OpenCode、Cursor CLI、GitHub Copilot、Qoder、CodeBuddy、Qwen Code、Kimi Code、MiniMax Code、Kilo Code、Goose、Amp、Auggie（经 `@anywhere-labs/aap-adapter-acp`）。
  - 所有客户端必须**能力驱动**（读取 Agent 声明的有效能力字段），严禁按 `agent_id` 写死 UI 显隐。
- **复合会话 ID 与 Sidecar 叠加**：
  - 全链路会话 ID 统一编码为 `<agent_id>:<native_session_id>`；置顶、手动 Fractional Indexing 排序、已读水位、归档、项目归属等 workench 元数据以 `ext["aa/*"]` 叠加在原生会话之上。
  - 新建会话时不预设标题，Codex 默认首轮后异步调一次模型生成标题（见 [会话标题规范](../v3/session-titles.md)）；Codex 外部写入占用时自动只读降级并提供一键重试接管。
- **双 SQLite 物理分离（`0600` + WAL）**：
  - `~/.agents-anywhere/connector-v3/state.db`：仅存不可重建真相（设备身份、配对白名单、项目实体、Sidecar、模型网关首次接管原始备份），**严禁写入对话正文**。
  - `~/.agents-anywhere/connector-v3/cache/cache.db`：可随时 `anywhere-cli cache clear` 重建的 Agent 扫描、版本检查（6 小时缓存）、能力与会话列表缓存。
<!-- /aa:block -->

<!-- aa:block id="arch.model-gateway" -->
## 原生直连模型网关引擎（13 款 Agent）

核心源码：`connector-v3/src/runtime/agent-config/`、`server-v3/migrations/versions/v3_7.py` & `v3_8.py`、`web-v3/components/workbench/account-providers-settings.tsx`。

- **彻底取代旧版“本地代理 / CC Switch”方案**：不启动、不常驻任何本地 HTTP 代理端口，直接按各 Agent 原生配置格式原子写入真实配置文件，确保退出 Desktop 后外部终端 100% 直连可用。
- **覆盖范围（13 款直写 + 7 款只读诊断）**：
  - **支持原生直写（13 款）**：Claude Code、Codex、Antigravity、Pi、Oh My Pi（`~/.omp/agent/models.yml` + `config.yml`）、OpenCode、Kilo Code、Kimi Code、Qwen Code、Goose、MiniMax Code、GitHub Copilot、Gemini CLI。
  - **自有账号只读诊断**：DSH、Cursor、WorkBuddy、CodeBuddy、Qoder、Amp、Auggie（仅探测鉴权状态，绝不强写）。
- **不可覆盖的首次接管备份**：某 Agent 首次从官方登录或外部配置切入模型网关时，原子保存受影响字段的初始快照；后续在多个 Profile 间反复切换绝不覆盖原始快照，保证 `restore` 永远无损回到起点。
- **在线 / 离线双模式**：`anywhere-cli config` 与 `anywhere-cli profile` 在守护进程运行时走本机 RPC，未启动时自动回退离线直读直写磁盘；登录后通过 `user_model_providers`（可选 PIN 加密）跨设备同步。
<!-- /aa:block -->

<!-- aa:block id="arch.lan-and-sharing" -->
## 本地直连（LAN 单跳中转）与设备共享

- **本地直连与严格 1-Hop 中转**（完整协议见 [docs/v3/lan-mode-spec.md](../v3/lan-mode-spec.md)）：
  - `LanGateway` 单端口承载 `/lan/{hello,pair/*,tunnel/open}` 与 `/mesh` WebSocket 透传；可选 mDNS（`_agents-anywhere._tcp.local.`）与 `aa-lan://v1` 一次性二维码。
  - 候选地址按 `custom > lan > vpn (Tailscale/CGNAT 100.64.0.0/10) > mdns` 排序并执行 Happy Eyeballs 并发探测；隧道采用 ECDH+HMAC 证明防重放（`contracts/aa-v3/lan-tunnel-proof-vectors.json`）。
  - **硬性防级联与防绕路**：中转主机 A 可将已添加的局域网设备 B 以严格 1 跳（`aa-lan-hop` 标记）暴露给机主其他设备（无论云端还是局域网），A/B 双端硬拦截第 2 跳；比对 `device_id` 与不透明 `cloud_device_id`，已在一级设备列表中的机器禁止经局域网或中转绕路添加。
  - **隐私隔离**：本地直连设备对共享协作者和云端 MCP **完全不可见、不可调用**。
- **跨账号设备共享**（`v3_9` / `v3_10`）：
  - 复用邀请链接（1h / 24h / 7d / 30d，单设备上限 20 位协作者；链接过期不影响已加入协作者），实时上报在线人数；E2EE 设备加入后仍需 8 位 SAS 配对。
  - 撤销协作者或关闭共享总开关时，服务端经 `DeviceAdmin/revoke_collaborator_clients` 立即切断该协作者全部在途隧道与流。
<!-- /aa:block -->

<!-- aa:block id="arch.desktop-and-mobile" -->
## Desktop 宿主与原生移动端（`aa.native/3`）架构

- **Desktop v3（`desktop-v3/`）**：
  - 极薄 Electron 主进程（`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`），所有 IPC 校验来源 `app://aa/`；通过 `app-protocol.ts` 托管 `web-v3` 静态导出（`AA_DESKTOP_EXPORT=1`）并反代 `/api/control/*`（剥离 `Origin`/`Cookie`）。
  - `connector-supervisor.ts` 启动探测 `local-admin.json`：`managed`（`ELECTRON_RUN_AS_NODE=1` 拉起并关闭 stdin 优雅停机）/ `attached`（附着已有兼容 CLI，退出不杀外部进程）/ `conflict`（版本不兼容显式弹窗确认）。
  - 启动登记 `~/.agents-anywhere/desktop-v3.json`（见 [desktop-install.md](../v3/desktop-install.md)），供 DSH 等外部插件探测并 `--hidden` 静默唤起。
- **iOS (`ios-v3/`) & Android (`android-v3/`) 混合原生架构**：
  - **单一状态主脑在原生层**：Swift 6 `AAClientCore`（Keychain `AfterFirstUnlockThisDeviceOnly`）与 Kotlin `:core`（AndroidKeyStore）持有全部 Token、X25519 私钥、TrustStore、`Noise_IK` 隧道池、SAS 状态机与推送协调；**WebView 零网零私钥**，运行在 `connect-src 'none'` CSP 下。
  - **共享纯 Next.js 静态嵌入包**：由 `web-v3` 以 `AA_MOBILE_EMBED=1 corepack yarn mobile:build` 导出 `out-mobile/`，经 `aa.native/3` 双向桥接（[docs/v3/mobile-bridge-v3.md](../v3/mobile-bridge-v3.md)）完成高频 AAP/Terminal 推流、白名单 RPC 代理与原生浮层接管（confirm/menu/prompt/toast/QuickLook/ImageViewer）。
  - **样式隔离红线**：移动端 WebView 降级样式严禁写进 `web-v3/components/ui/*`，仅允许写在 `html[data-mobile-embed="true"]` 或 `components/mobile-embed/*`（由 `web-v3/tests/design-discipline.test.ts` 强检）。
<!-- /aa:block -->

<!-- aa:block id="arch.client-parity" -->
## 跨端能力矩阵（Parity Matrix）

修改跨端功能时，先核对下表确认各端职责边界：

| 能力 | Web (`web-v3`) | Desktop (`desktop-v3`) | iOS (`ios-v3`) | Android (`android-v3`) | `anywhere-cli` | `orches` CLI |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| 信任分级（锁标） | 灰锁 `web_browser` | 绿锁 `verified_app` | 绿锁 `verified_app` | 绿锁 `verified_app` | 设备宿主 | 本机回环 / OAuth |
| 离线本机模式 | — | ✅（`LocalMesh`） | ✅（单主机 LAN） | ✅（单主机 LAN） | ✅ | ✅（本机 MCP） |
| 本地直连宿主 & 多对端 1-Hop 中转 | 仅消费云端中转子设备 | ✅（宿主 + 多对端） | 单主机免登录 + 继承中转 | 单主机免登录 + 继承中转 | ✅（宿主 + 对端 CLI） | — |
| 19 款 Agent 会话 / 审批 / 文件 / Git / 终端 | ✅ | ✅ | ✅ | ✅ | 宿主提供 | 22 个 MCP 工具 |
| 原生模型网关（13 款直写） | 管理与下发 | 管理与下发 | 管理与下发（嵌入页） | 管理与下发（嵌入页） | `config` / `profile` | — |
| 设备共享（邀请 / 协作 / 即时撤销） | ✅ | ✅ | ✅ | ✅ | 宿主 ACL 执行 | — |
| 离线推送 / 实时活动 | Web Push (VAPID) + `event_id` 去重 + 提问提醒 | 原生系统通知 + `eventId` 去重 + 侧边浏览器前台识别 | APNs + JPush + 多会话灵动岛 + Push-to-Start | JPush + 多任务实时通知 | — | — |
| 应用内 / 远程更新 | 随服务端发布 | 自动更新 + 远程触发 | TestFlight / App Store | 应用内 APK 下载校验安装 | `npm update` | 随 Desktop / npm |
| 最低平台要求 | 现代浏览器 | macOS / Win x64 / Linux | iOS / iPadOS **26.0+** | Android **10+ (API 29+)** | Node.js **≥ 22.5** | 单一静态二进制 |
<!-- /aa:block -->
