<!-- aa:block id="decisions.header" -->
# Agents Anywhere v3 微观设计决策与工程不变量

> [English Version](../en/design-decisions.md) · 适用版本：v3 主线（`3.0.0-beta.10`） · 状态：**现行架构真相（Living Reference）**

本文档不是功能清单，而是记录仓库中**最容易被后来者误改、看似“绕路”但背后有严格工程原因的微观设计决策与不变量**。每一节均锚定当前主线源码路径、关键常量与修改禁区；动手重构相关子系统前，请先核对对应不变量。
<!-- /aa:block -->

<!-- aa:block id="decisions.sqlite-and-lock" -->
## 1. 双 SQLite 分离（`state.db` vs `cache.db`）与单写者锁（`connector.lock`）

**核心源码**：`connector-v3/src/storage/state-db.ts`、`connector-v3/src/storage/cache-db.ts`、`connector-v3/src/storage/lock.ts`、`connector-v3/src/cli/cli-runner.ts`、`connector-v3/src/cli/offline-ops.ts`

### 为什么要拆成两个 SQLite 库？
`connector-v3` 故意将持久化状态与可重建缓存分离到两套独立库（均启用 `0o600` 权限、`journal_mode = WAL`、`synchronous = NORMAL`、`busy_timeout = 5000`）：

| 数据库 | 路径 | 定位与内容 | 损坏/版本不兼容处理 |
| --- | --- | --- | --- |
| **`StateDb`** | `<dataDir>/state.db` | **不可重建的权威状态**（13 张表：`profiles` 含 OAuth 令牌与 X25519 密钥、`paired_clients`、`lan_paired_clients`、`lan_peers`、`projects`、`sessions_meta`、`session_sidecar_items`、`agent_configs`、`custom_agents`、`provider_bindings`、`dismissed_sessions`、`last_session_config`、`kv`）。 | `PRAGMA user_version > STATE_SCHEMA_VERSION` 时**硬拒绝启动**（宁可报错也不破坏高版本库）；旧库通过幂等 `ALTER TABLE` 向前扩展。 |
| **`CacheDb`** | `<dataDir>/cache/cache.db` | **纯派生可重建缓存**（5 张表：`agents_scan`、`agent_caps`、`cached_sessions`、`subscription_usage`、`agent_updates`）。 | `CacheDb.openOrRebuild()` 启动即跑 `PRAGMA quick_check` 与 schema 版本比对；遇损坏或版本错配（`SQLITE_BUSY` 除外）直接删掉 `cache.db` / `-wal` / `-shm` 后重建，`clearAll()` 绝不触碰凭据与密钥。 |

- **SSOT 防污染护栏**：`state-db.ts` 在写入 `session_sidecar_items` 时强制校验 `FORBIDDEN_SIDECAR_KEYS`（`text`、`content`、`output`、`diff`、`body`、`messages`、`tool_output`、`tool_input`），一旦触碰立刻抛 `RangeError`——确保对话正文永远以各 Agent 原生存储为唯一事实源（SSOT），`state.db` 只存轻量元数据。

### 为什么 `serve` 独占单写者锁，其他 CLI 命令走本地 MeshCall RPC？
SQLite 在跨进程高并发写入下容易触发 `SQLITE_BUSY` 与内存态缓存漂移（例如热态连接池、SAS 配对状态机与运行中终端会话都在 `serve` 进程内存里）。

- **原子建锁与 5 步冲突恢复**（`lock.ts`）：只有 `serve` 会调用 `ConnectorLock.acquire()`。建锁先用 `openSync(..., "wx", 0o600)` + `fsyncSync` 写临时文件再用 `linkSync` 原子发布（在 FAT32/exFAT/网络挂载无硬链时降级为直接 `O_EXCL`），并写入 `{ pid, started_at, instance_nonce, mode, connector_version }`：
  1. 先探测 `local-admin.json` 的 `aa.v3.LocalAdmin/status`（`1500ms` 超时）——若存活直接返回 `EXIT_ALREADY_RUNNING (4)`；
  2. 锁文件损坏/为空——等待 `50ms` 复核后经 `reclaimStaleLock()`（复验 `instance_nonce` 或 `ino/mtimeMs/size` 后原子 `renameSync` 再 `unlinkSync`，避免双抢占 TOCTOU）回收；
  3. `pid` 已死（`process.kill(pid, 0)` 失败）——原子回收；
  4. 存活但仍在冷启动宽限期（`DEFAULT_STARTUP_GRACE_MS = 10_000`，每 `200ms` 轮询）——继续等待对方 `LocalAdmin` 就绪；
  5. 超过宽限期仍无响应——查系统进程表（`ps` / `tasklist`）区分 OS PID 复用与卡死进程；确认仍是 Connector 则拒绝覆写，抛 `EXIT_LOCK_UNRESPONSIVE (5)`。`release()` 仅在 `instance_nonce` 仍匹配自身时才删锁。
- **非 `serve` 命令的委托路径**（`cli-runner.ts` / `offline-ops.ts`）：所有管理命令（`status`、`login`、`agents`、`logs` 等）先通过 `connectLiveAdmin()` 探测 `local-admin.json`；若 `serve` 在运行，全部经由生成的本地 MeshCall 客户端（`LocalAdminClient` / `AgentsClient` / `LogsClient` / `PreviewsClient`）代理执行，**绝不直接打开 SQLite**。若 `serve` 未运行，纯运行态命令退出 `EXIT_NOT_RUNNING (3)`；支持离线的命令（`offline-ops.ts`）先确认没有卡死 Connector 持锁，再短生命周期开库并在 `finally` 立即关闭。
<!-- /aa:block -->

<!-- aa:block id="decisions.native-agent-config" -->
## 2. 原生直写模型配置引擎（`agent-config`）为何放弃第三方本地代理

**核心源码**：`connector-v3/src/runtime/agent-config/engine.ts`、`drivers.ts`、`backup-store.ts`、`vendor-models.ts`、`profile-store.ts`、`vendor-drivers/*`

### 为什么放弃本地代理守护进程（Magpie）与第三方配置库（CC Switch DB）？
早期生态常用本机 HTTP 代理（如 `127.0.0.1:3425` 的 Magpie）或耦合第三方 SQLite（`~/.cc-switch/cc-switch.db`）做模型路由，但在多设备、长连接与桌面端场景下会引入四类顽疾：额外后台进程崩溃导致全量 Agent 断网、端口冲突、明文密钥在第三方数据库与代理间多份漂移、以及难以向用户解释“为什么关了代理 Agent 就不能用”。

v3 改由 `AgentConfigEngine` **零守护进程直写各 Agent 原生配置文件**（`writePrivateAtomic` 原子 `0o600` 临时文件 + rename）：
- 注册表 `AGENT_CONFIG_DRIVERS`（`drivers.ts`）覆盖 **20 个驱动**（**13 个可写**：`claude`、`codex`、`gemini`、`antigravity`、`pi`、`omp`、`opencode`、`kilo`、`kimi`、`qwen`、`goose`、`minimax`、`copilot`；**7 个只读检查**：`dsh`、`cursor`、`workbuddy`、`codebuddy`、`qoder`、`amp`、`auggie`）。
- 即使彻底卸载 Agents Anywhere，Agent 自身原生配置文件依然是干净合法的直连 HTTPS 配置，不依赖任何本机代理存活。
- `LocalProfileStore` 仅将配置保存在 `<dataDir>/agent-config/profiles.json`（`0o600`），所有对外 RPC/CLI 摘要严格只返回 `has_key`、`key_fingerprint` 与脱敏 `key_preview`，绝不回传明文 API Key。
- `inspect()` 实时将每个 Agent 分类为 5 种模式：`official_auth`、`aa_profile`、`custom_external`、`external_proxy`（主动识别残留 `127.0.0.1:3425` / `custom_provider:magpie/`）与 `unconfigured`。

### 为什么只在「首次从非 AA 状态切入」时拍不可覆盖的原始快照？
用户经常在多个 AA 模型配置之间反复切换（例如先切配置 A，再切配置 B，最后想「恢复到使用 AA 之前的原样」）。如果每次应用配置都覆盖备份，切换两次后用户原本的官方登录或自定义配置就永久丢失了。

- **捕获不变量**（`engine.ts`）：仅当 `current.mode !== "aa_profile" && !this.backups.hasBackup(canonicalId)` 时调用 `saveBackupIfAbsent()`（底层再次检查文件是否存在），落盘于 `<dataDir>/agent-config/backups/<agentId>.json`。此后在 `aa_profile → aa_profile` 之间任意切换**绝不覆盖原始备份**；只有显式执行 `restore()` 才会恢复并删除该备份。
- **字段级手术式备份**：驱动只快照 AA 托管字段（如 `CLAUDE_MANAGED_ENV_KEYS`、`CODEX_MANAGED_TOP_KEYS`）和 `fileExisted` 标记，而非整文件粗暴覆盖。因此用户在接管后新增的权限白名单、Hooks 或 MCP 服务器在 `restore()` 后会被完整保留；空的新建文件则会干净删除。
- **驱动微观细节**：Claude 在取消托管 env 键时会短暂写入空字符串墓碑（`CLAUDE_HOT_UNSET_KEYS`）并在默认 `5_000ms` 后由 `#scheduleClaudeTombstoneSweep` 清理，确保运行中进程感知 unset；Codex 在检测到用户已有 ChatGPT/API-key 凭据时保留 `requires_openai_auth = true`（`vendor-drivers/codex.ts`），避免覆盖原有登录态。

### 为什么严禁在模型 ID 上加路由前缀？
没有本机代理剥离自定义前缀，原生 Agent 会把 `model` 字段原样发往上游 HTTPS 接口；一旦带入 `custom_provider:magpie/`、`magpie/`、`auto/`、`group/`、`<provider>/` 或 `<provider>~`，上游网关或官方 API 就会直接报 `model_not_found`。

- `stripModelProviderPrefix()` 与 `cleanModelDisplayName()`（`vendor-models.ts`）统一剥离历史路由前缀与 `· 路由组` 尾注，只写入裸上游模型 ID（如 `claude-opus-4-6`、`gpt-5.4`）。
- 对于支持多协议的 Agent（`supportsMultiProtocol: true`，如 Pi、OMP、OpenCode、Kilo、Kimi、Qwen），`engine.ts` 按 `preferredFormatForModel()` 将模型分桶写入原生协议提供商块（`AA_MANAGED_PROTOCOL_KEYS`：`aa-anthropic`、`aa-responses`、`aa-chat`、`aa-gemini`），绝不把协议路由信息塞进模型 ID。
<!-- /aa:block -->

<!-- aa:block id="decisions.e2ee-zero-plaintext" -->
## 3. 端到端加密（E2EE）全链路零明文不变量

**核心源码**：`contracts/aa-v3/sas-vectors.json`、`connector-v3/src/security/sas-pairing.ts`、`connector-v3/src/security/device-gate.ts`、`connector-v3/src/host/connector-host.ts`、`server-v3/aa_control/services/device_service.py`、`server-v3/aa_control/services/push_service.py`、`server-v3/aa_control/infra/push/payload.py`、`server-v3/aa_control/services/mcp_service.py`

### 8 位安全码（SAS）Commit-Reveal 与强制 `Noise_IK`
- **确定性编码防边界碰撞**（`contracts/aa-v3/sas-vectors.json`）：所有域标签和变长 UTF-8 字符串均按 `uint32be(byte_len) || utf8_bytes` 封装，32 字节密钥与随机数组原样拼接：
  - Commit：`SHA-256("aa-v3/sas/commit" || device_id || pairing_id || client_pub || nonce_c)`（无填充 Base64URL）；
  - SAS：`SHA-256("aa-v3/sas/code" || device_id || pairing_id || client_pub || device_pub || nonce_c || nonce_d)` 取前 40 bit（5 字节大端）映射为 8 位 Crockford Base32（`XXXX-XXXX`）。
- **防中间人与防暴力破解**（`sas-pairing.ts`）：状态机严格按 `awaiting_allow → pending_reveal → awaiting_approval → approved` 推进，本机用户点击允许前**绝不生成或返回 `nonce_d`**；配对有效期 `120s`，每 10 分钟窗口最多 5 次失败即锁定 10 分钟，且将 `owner` 与 `collab:<shareId|userId>` 分桶限流，防止协作者恶意触发锁定影响设备拥有者。
- **连接层硬校验**（`device-gate.ts`）：`encrypted` 模式及全部 `LanMesh` 连接强制校验 `NOISE_IK_PROTOCOL = "Noise_IK_25519_AESGCM_SHA256"`、`ctx.tunnel.sealed === true`、非空 `ctx.e2e.peerKey` 且无 `pairingId`（拒绝 `Noise_IKpsk2` 与无客户端认证的 `Noise_NK`），同时核对 `paired_clients` / `lan_paired_clients`；撤销配对会立刻通过 per-peer `AbortController` 掐断在途流。

### 为什么服务端在加密模式下必须剥离 `session_id`、标题、摘要与 Todo？
一旦服务器或云端中间件落盘了会话 ID、对话标题、消息预览或任务进度，即使隧道本身加密，服务端日志、Redis 快照、推送平台（APNs / JPush）与元数据关联仍会泄露用户的工作内容。因此全链路执行**双侧纵深剥离**：

| 环节 | 强制剥离与隔离动作 | 源码位置 |
| --- | --- | --- |
| **设备在线与摘要（Redis）** | 加密设备不保存、不返回 `summary` 与正常模式摘要；设备由 `normal → encrypted` 切换瞬间，原子删除 `aa:v3:digest:device:<id>`，对拥有者与所有协作者立即生效。 | `server-v3/aa_control/services/device_service.py`、`infra/redis_store.py` |
| **Connector 推送上报** | `encrypted` 模式下不离机发送 `session_id`、`agent_id`、`title`、`body`、`detail`、`interaction_*`、`blocking` 或 `todo_*`，仅发 `{ device_id, event_type, actor_role?, event_id? }`（其中 `event_id` 经设备盐值单向哈希为不透明 `enc:<sha256_24>`，见 `contracts/aa-v3/notifications-and-live-activity.json`）。 | `connector-v3/src/host/connector-host.ts`、`push-notify.ts` |
| **服务端推送与多会话灵动岛** | `register_live_activity_token` 与多会话状态归并将 `session_id/title/agent_*` 全部置空、`todo_*` 置 0；`notify_from_device` 二次剥离并仅按 `enc:<sha256_24>` 或 `user:device:event_type` 去重；平台构造器（`payload.py`）忽略信封字段，只用固定常量（`Agents Anywhere` / 通用文案 / 灵动岛「已加密」）与设备级落地路径 `/devices/<id>` 重建载荷，且绝不在 `started`/`progress`/`interrupted` 时展开加密设备横幅。 | `server-v3/aa_control/services/push_service.py`、`core/live_activity_merge.py`、`infra/push/payload.py` |
| **Cloud MCP 彻底排除** | 加密设备禁止授予 MCP 权限、从 MCP 设备列表排除并在调用路径硬拒绝（`allowCloudMcp` 恒为 `false`）。 | `server-v3/aa_control/services/mcp_service.py`、`state-db.ts` |

### 客户端降级拦截弹窗的设计逻辑
若被攻破或配置错误的控制面将原本开启 E2EE 的设备暗中报为 `mode_hint = "normal"` 或下发明文隧道凭据，客户端**绝不能静默降级为明文连接**，也不能把降级错误当成 `client_revoked` 静默清除本地公钥钉扎：
- Web/Desktop（`web-v3/lib/mesh/device-tunnel.ts`、`tunnel/sas-pairing.ts`）、iOS（`AAClientCore/Mesh/DeviceTunnelPool.swift`、`AppModel.swift`）与 Android（`core/mesh/DeviceTunnelPool.kt`、`AppState.kt`）均以本地密钥库/Vault 的 `require_e2ee = true` 为最高权威；
- 一旦发现 `mode_hint === "normal"` 或隧道凭据不以 `mtun_e2e.`（或旧兼容前缀 `mtun_e2e_`）开头，立即抛 `e2e_required_locally` 阻断连接，并弹出显式降级确认弹窗，直到用户在本地手动确认解除钉扎后才允许切回标准保护。
<!-- /aa:block -->

<!-- aa:block id="decisions.streaming-stability" -->
## 4. 会话流与大会话稳定性微观机制

**核心源码**：`connector-v3/src/runtime/agents/multi-agent-aap-hub.ts`、`stream-coalescer.ts`、`timeline-budget.ts`、`compact-diff.ts`、`connector-v3/src/runtime/terminal/exec-command.ts`、`web-v3/lib/notifications/dispatcher.ts`、`ios-v3/.../SessionNotificationPolicy.swift`、`android-v3/.../NotificationPolicy.kt`

### 有界合并队列（Bounded Coalescing Watch Queue）与 Hub 级 50ms 节流
高速模型推理时单秒可产生数百个逐字增量帧；若直推给慢网络移动客户端或无界缓冲，很快就会打爆内存或拖死 UI 渲染线程：
- **底层有界合并队列**（`@anywhere-labs/aap` `coalescing.js`，被 `multi-agent-aap-hub.ts` 接入）：默认上限 **`512` 帧 / `8 MiB`**（`estimateEventBytes()` 零分配估算）。按实体键（`item:<turn>:<id>`、`turn:<id>`、`session:<id>`、`slot_summary:<id>` 等）原地覆盖可替换帧；一旦慢订阅者超限，自动退化为重建一次干净 `snapshot` 而不无限堆内存。
- **Hub 级前置节流器**（`StreamEventCoalescer`，`DEFAULT_HUB_STREAM_THROTTLE_MS = 50ms`）：覆盖全部 19+ 内置与自定义 Agent：
  - **首帧零延迟（Leading Edge, 0ms TTFT）**：空闲后的第一块流式增量立刻发出，并开启基于单调时钟 `performance.now()` 的 50ms 窗口；
  - **窗口内同实体合并**：`message`、`thinking`、运行中 `tool` 与 `slot_snapshot` 按实体键原地覆写；
  - **因果屏障零延迟直通**：`turn_upsert`、`interactions_upsert`、终态 `tool`、`user`/`notice`/`slot_ref` 及非运行态 `session_upsert` 到达时同步冲刷积压增量再立即发出，保证状态切换顺序绝不颠倒；
  - **覆盖帧丢弃旧增量**：`snapshot`、`session_deleted`、`slot_deleted` 直接清空过期待发帧。

### 大会话首帧预算与 Compact Diff 防 OOM
- **首帧与翻页预算**（`timeline-budget.ts`）：首屏默认拉取最近 `12` 轮（`INITIAL_SNAPSHOT_DEFAULT_TURNS`），并受限于 `SNAPSHOT_TAIL_BUDGET`（**120 条目 / 256 KB**）与翻页 `HISTORY_PAGE_TAIL_BUDGET`（**120 条目 / 512 KB**），采用 O(budget) 提前终止估算避免对数 MB 对象做整串 `JSON.stringify`，且始终保留至少最新 1 轮确保向后翻页严格收敛。
- **服务端 Diff 压缩**（`compact-diff.ts`）：当整文件前后对比超过 `1536` 字节（`COMPACT_DIFF_MIN_BYTES`）时，在设备端先行压缩为统一 diff 补丁（限制 Myers 编辑距离 `MAX_MYERS_EDIT_DISTANCE = 4096`，缓存上限 `256` 条），避免前端计算 LCS 超过 `CLIENT_LCS_LINE_PRODUCT_LIMIT = 350_000` 卡死浏览器或 WebView。

### 通知事件模型、跨端去重、15 秒手动打断抑制与多会话实时活动
全端共享 `contracts/aa-v3/notifications-and-live-activity.json` 作为 7 类规范事件（`started`、`progress`、`approval`、`question`、`activity`、`error`、`interrupted`）的单一真相源：
- **非阻塞 Agent 提问与连续审批独立提醒**（`session-interaction-watcher.ts`、`session-observer.ts`、`dispatcher.ts`）：通过 `ext["aa/pending_interactions"]` 精确区分阻塞审批（`approval`）与非阻塞提问（`blocking === false && role === "question"`，`question` 默认静音不打断运行）；每条交互分配稳定 `event_id`（`int:<device>:<session>:<id>`），连续独立审批立即逐条触发而不受 4 秒冷却折叠，同一 `event_id` 在 5–15 分钟 TTL 内跨重试去重（无 `event_id` 的旧端回退 4 秒/5 秒窗口）；首次快照、断线重连、历史回放与分叉会话静默建基线，绝不重弹已处理提醒。
- **跨通道去重、前后台策略与桌面端聚焦判定**（`dispatcher.ts`、`public/sw.js`、`desktop-v3/src/main/notifications.ts`）：网页本地 `Notification`、Service Worker Web Push 与桌面原生通知统一使用 `aa-ev-<event_id>` 标签与有界 `eventId` 去重；前台正在查看目标对话时始终静音（仅展示对话内控件），查看其他对话时遵循「仅在后台时提醒」，桌面端 `isDesktopWindowFocused()` 将主窗内聚焦的 `sideBrowser`（`WebContentsView`）正确识别为前台，防止误判后台重弹。
- **15 秒手动打断抑制与多会话灵动岛 / 实时通知**：`interrupt()` 记录本机时间戳并跨端广播 `ext["aa/last_interrupted_at"]`（LRU 上限 500；新回合发送立即清除），15 秒窗口内跳过标未读与完成/异常提醒（永不抑制审批）。iOS 灵动岛支持最多 3 行可见多会话 + 溢出计数（优先级：`pinned > waiting_approval > waiting_question > last_opened > running`）、固定会话期间其他会话审批/提问临时 `alert_focus` 精准跳转、iOS 17.2+ 跨设备自动上岛（Push-to-Start）以及仅在最后一条会话结束时发送 `event: "end"`；Android 同步支持多任务独立实时通知与按任务精准跳转。

### 单调时钟 vs 墙钟 Re-Arming 约定
JavaScript 的 `setTimeout` 基于**单调时钟**，而业务截止时间（如配对过期 `expiresAtMs`）基于 `Date.now()` **墙钟**；在系统休眠唤醒、高负载或 NTP 校时后，`setTimeout` 可能提前醒来导致业务漏过期或提前误触发。
- **墙钟截止任务**（`sas-pairing.ts` `armExpiryTimer`、`agent-config/engine.ts` `#scheduleClaudeTombstoneSweep`、`cc-switch.ts`、`workbuddy/{channel,wbipc-client}.ts`）：回调醒来时必须复核 `remaining = deadline - Date.now()`，若 `remaining > 0` 则按剩余时长重新挂载（re-arm），并对后台计时器调用 `.unref()` 避免拖住进程退出。
- **耗时超时与节流窗口**（`terminal/exec-command.ts` `armMonotonicTimer`、`stream-coalescer.ts`）：统一基于 `performance.now()` 单调时钟计算剩余时长并 re-arm，彻底免疫系统墙钟跳变。
<!-- /aa:block -->

<!-- aa:block id="decisions.desktop-security" -->
## 5. 桌面端安全边界

**核心源码**：`desktop-v3/src/main/deep-link.ts`、`update-service.ts`、`connector-supervisor.ts`、`shell-env.ts`、`file-open.ts`、`desktop-v3/scripts/signing-config.mjs`、`desktop-v3/config.json`、`web-v3/app/auth/desktop-login/page.tsx`、`connector-v3/src/common/child-env.ts`

### 外部 Deep Link 登录为何强制先停在本机确认卡？
自定义 URL Scheme（`dev.agentsanywhere.desktop.v3://`）属于**非受信任外部输入**——任意恶意网页或本地应用均可唤起该链接，试图诱骗桌面端静默切换到攻击者的自建控制面或绑定到攻击者账号。
- **路由白名单**（`deep-link.ts`）：严格拒绝 `.` / `..` / `\` / `\0` 路径穿越，仅放行 10 条显式路由正则。
- **不可绕过的本地确认屏障**（`web-v3/app/auth/desktop-login/page.tsx`）：收到 `auth/desktop-login` 链接后，页面必须停在桌面端本地确认卡（`confirm_login` / `confirm_switch`），**在用户显式点击确认前绝不调用 `allowRemoteOrigin`、`loginHandoffStart` 或 `setControlUrl`**；唯一免确认特例是同 `userId + serverUrl` 下将本机已有 `device` 级 CLI 登录升级为 `full` 权限。

### 更新源信任分级与代码签名 Fail-Closed
自建服务器能够向客户端下发更新源地址，如果桌面端无条件静默自动下载安装，被入侵的自建服务端就会变成恶意二进制分发通道（`update-service.ts`、`config.json`）：
- **官方构建强制官方源**：连接官方控制面或离线时，`effectiveFeedUrl()` 忽略任何不在 `officialUpdateOrigins()` 白名单内的服务端通告源。
- **非官方/自建源默认关闭自动下载**：当连接到非官方控制面时，更新被标为 `isUnofficialUpdate = true`，后台自动下载默认关闭，且必须由用户在本机确认风险并将该精确 origin 写入 `trustedUpdateOrigins` 后才允许自动下载；**远程触发的静默下载对未受信任非官方源一律拒绝**。
- **签名校验永不降级**：安装包代码签名校验失败时一律 Fail-Closed 终止更新，绝不回退到未验签安装路径。

### 多证书 / 多 Team ID 信任槽位（平滑轮换不中断自动更新）
当 macOS Developer ID 团队从个人迁移至组织（Team ID 变更）或 Windows Authenticode 证书换新时，若未提前预置新证书信任，旧版客户端的 Squirrel.Mac / `electron-updater` 验签会直接拒绝升级：
- `desktop-v3/scripts/signing-config.mjs` 与 `config.json` 支持配置多个信任槽位：
  - **macOS**：合并 `signing.macTeamIds`、`MACOS_TRUSTED_TEAM_IDS` 与当前签名身份的 10 位 Team ID，通过 `buildMacDesignatedRequirement()` 生成以 `or` 连接多条 `certificate leaf[subject.OU] = "<ID>"` 的自定义 Designated Requirement；
  - **Windows**：合并 `signing.winPublisherNames` 与 `WIN_TRUSTED_PUBLISHER_NAMES`（支持 JSON 数组以兼容含逗号的 X.509 DN），写入 `electron-builder` 的 `publisherName` 列表。

### 子进程必须剥离 `ELECTRON_RUN_AS_NODE`
为避免桌面安装包捆绑两份 Node.js，`connector-supervisor.ts` 通过给内置 Electron 可执行文件注入 `ELECTRON_RUN_AS_NODE=1` 来拉起托管的 `connector-v3`。但如果该环境变量泄漏给下级子进程，用户在终端或 Agent 中拉起的任何 Electron 应用（如 VS Code、Cursor 或本地 Electron 开发服务器）都会被降级成纯 Node.js 进程并崩溃。因此仓库在三道关口强制剥离该变量：
- `connector-v3/src/common/child-env.ts`（`PRIVATE_KEYS = ["ELECTRON_RUN_AS_NODE"]`，覆盖所有 Agent 与终端）；
- `desktop-v3/src/main/shell-env.ts`（登录 Shell 环境变量采集）；
- `desktop-v3/src/main/file-open.ts`（`stripElectronNodeEnv()`，桌面端外部打开文件/编辑器）。
<!-- /aa:block -->

<!-- aa:block id="decisions.mobile-bridge-webview" -->
## 6. 移动端 `aa.native/3` 双向桥接与 WebView 兼容性

**核心源码**：`docs/v3/mobile-bridge-v3.md`、`web-v3/lib/mobile-embed/gesture-lock.ts`、`web-v3/app/globals.css`、`ios-v3/Packages/AAClientCore/Sources/AAClientCore/Bridge/SidebarDrawerGesturePolicy.swift`、`ios-v3/AgentsAnywhere/Web/NativeOverlayCoordinator.swift`、`android-v3/app/src/main/java/dev/agentsanywhere/v3/bridge/NativeWebViewBridge.kt`、`android-v3/app/src/main/java/dev/agentsanywhere/v3/ui/SidebarDrawer.kt`、`android-v3/app/src/main/java/dev/agentsanywhere/v3/platform/ExternalLaunchers.kt`

### 为什么采用「原生壳层 + 单一静态嵌入包」与零信任 WebView 沙盒？
高频系统交互（液态玻璃导航/抽屉/弹窗、原生输入框与 `@` 补全、审批栏、灵动岛/通知、Keychain / AndroidKeyStore、Noise_IK 加密与 MeshCall 连接池）留在 Swift 6 / Kotlin 原生层以保证 120Hz 手感与后台保活；而高复杂度富文本内容（Markdown / GFM / KaTeX / Mermaid、Shiki 语法高亮、Diff、xterm.js 终端与设备文件/云盘面板）复用一份 `AA_MOBILE_EMBED=1` 导出的 `web-v3/out-mobile/` 静态包，避免三端重复维护渲染器。
- **零信任边界**：WebView 仅通过本地 scheme（iOS `aa-app://app/`、Android `https://appassets.androidplatform.net/`）加载静态包，CSP 锁死 `connect-src 'none'`；WebView **零令牌、零私钥、零直连 Socket**，全部能力经 `aa.native/3`（`v: 3`、`snake_case`、16ms 批处理合并、Android 优先走 `WebViewCompat.addWebMessageListener`）路由至原生层校验执行。

### `chrome.gesture_lock`：宽表格/代码块横向滚动如何避让原生侧栏抽屉？
移动端的左滑/右滑打开侧边栏手势极易抢占 Markdown 宽表格与水平滚动代码块的回滑手势。
- `web-v3/lib/mobile-embed/gesture-lock.ts` 在 `document` 注册 passive capture `touchstart/touchend/touchcancel`：优先检查显式标记 `data-aa-hscroll="true"` 再判断 `el.scrollLeft > 1 && el.scrollWidth > el.clientWidth + 1`（普通点击零样式重算），向原生发送 `{ v: 3, type: "chrome.gesture_lock", horizontal: true/false }`。
- **iOS**（`SidebarDrawerGesturePolicy.swift`、`ShellViewController.swift`）：当原生 `UIScrollView` 同步探测或 `webHost.isHorizontalGestureLocked` 任一为真时，拒绝启动关闭态抽屉右滑并同步暂停 iPad/折叠屏 `UISplitViewController.presentsWithGesture`；表格滚回最左（`scrollLeft == 0`）后立刻解锁。
- **Android**（`SidebarDrawer.kt`）：收窄边缘触发区（`52dp → 28dp`）并放行 `44dp` 内触摸先到 WebView，结合 `chrome.gesture_lock` 避免误拖抽屉。

### Android System WebView M139 与 M144 两个破坏性差异
Android 真机的 System WebView 独立于系统版本持续升级，不同 Chromium 里程碑存在破坏性行为变化：
- **M139+ IME 视口双倍扣除**：M139 起 `AwDisplayCutoutController` 开始拦截 `WindowInsets.Type.ime()` 并自动缩放 WebView 视口；而对话/终端页已由 Compose 通过 `--aa-inset-bottom` 预留键盘高度，叠加导致底部出现大块黑边或正文顶出屏幕。解法：`ImeFilteredWebView`（`NativeWebViewBridge.kt`）在 Chromium 读取前剥离 `Type.ime()`（保留状态栏/导航栏/刘海且不覆盖 Chromium 内部 listener），并由 `WebViewImeViewportPolicy` 按页面切换 `interactive-widget`（对话与终端抑制，云盘/设备设置等 HTML 表单保留）。
- **M144+ 非滚动 `overflow: hidden` 拦截滚动链**：M144 起 `overscroll-behavior` 会对不可滚动的 `overflow: hidden` 元素（如文件名 `.truncate`）生效，导致按住文件名拖动面板时划不动。解法（`web-v3/app/globals.css`）：严禁在通配符 `*` 上写 `overscroll-behavior`，仅对真实滚动容器设置 `overscroll-behavior-y: contain`，对 `[data-slot="markdown-table-scroll"]` 设 `overscroll-behavior-x: contain; overscroll-behavior-y: auto` 保证竖向拖动手势顺畅上抛。

### 移动端 10 MB 分段文件下载桥接（`nav.download_file`）
移动端 WebView 会静默忽略浏览器 `<a href="blob:..." download>`。v3 改用显式桥接消息 `{ v: 3, type: "nav.download_file", device_id, path, filename? }`：iOS（`NativeOverlayCoordinator.downloadAndShareFile`）与 Android（`FileIntentLauncher.downloadAndShare`）均通过设备隧道按 **`512 KB` 分片**流式拉取，硬上限 **`10 MB`**（超出直接 Toast 引导改用「保存到云盘」，防移动端内存 OOM），写入隔离临时目录（自动清理超过 1 小时的旧目录）后唤起系统分享/保存面板（iOS `UIActivityViewController` / Android `FileProvider` + `ACTION_SEND`）。
<!-- /aa:block -->

<!-- aa:block id="decisions.backward-compat" -->
## 7. 跨端协议向后兼容红线

**核心规范**：`AGENTS.md`（v3 向后兼容与演进红线）

生产环境中 Desktop、Web、Connector、Server、iOS（App Store 审核延迟）与 Android 长期处于**不同次版本混跑**状态。任何协议演化必须保证“旧版不会因连接新版而崩溃或失灵，新版连旧版也能优雅降级”：

1. **响应与事件只增不改，强类型端全部容错解码**：
   - 服务端 Pydantic 与 Connector Zod 新增响应/事件字段一律标记 `.optional()` 或给安全默认值，严禁重命名、删字段或收紧枚举语义。
   - **Swift（`ios-v3`）**：新增字段全部走 `decodeIfPresent`（如 `SessionMerge.swift` 中的 `lastInterruptedAt`、`DeviceSharingModels.swift` 中的 `connected`、`LiveActivityModels.swift` 全部字段），缺失时给安全默认值。
   - **Kotlin（`android-v3`）**：`core/Json.kt` 全局 `Json` 实例强制开启 `ignoreUnknownKeys = true`，模型新字段统一默认 `null`（如 `SessionMerge.kt` 的 `lastInterruptedAt: String? = null`）。
   - **兼容回归测试强制配套**：跨端新增可选字段须补旧版缺字段解码单测（如 `CollabNotificationAndCompatTests.swift`、`NotificationPreferencesAndPolicyTest.kt`、`BridgeProtocolTest.kt`）。
2. **请求体向前容错（`invalid_argument` 剥离重试）**：
   - 新版向旧端发送扩展入参被拒时，不得阻断主流程。例如 `connector-host.ts` 调用 `aa.v3.Control/notify_push` 携带 `actor_role` 遇旧版 Server 返回 `invalid_argument` 时，立即置位 `#pushServerRejectsActorRole = true` 并剥离字段重试一次；服务端对旧 Connector 缺省 `actor_role = None` 也保持正常通知。
3. **新 RPC 方法与桥接消息遇旧端优雅降级**：
   - 调用旧端尚未实现的方法时必须捕获 `UNIMPLEMENTED` / `method_not_found`（或 HTTP `404`）并温和隐藏/降级：如 `DeviceTunnelPool.swift` 的 `isUnsupportedLanPeersError`（兼容 `<= beta.8` Connector）、`web-v3/lib/providers/vendor-models.ts` 的 `isAgentConfigUnsupportedError`、`web-v3/lib/mesh/tunnel/mappers.ts` 的 `isUnsupportedSlotsMethodError`、`LiveActivityCoordinator.swift` 对旧服 `/push/live-activity` `404` 保持本地灵动岛运行；移动端 `aa.native/3` 遇到未知消息类型（如旧壳收到 `chrome.gesture_lock` 或 `nav.download_file`）静默忽略不崩溃。
4. **数据库迁移严格 Expand-First（先扩后缩）**：
   - **Server PostgreSQL（Alembic）**：如 `server-v3/migrations/versions/v3_10.py`（先查列是否存在再加带 `server_default="0"` 的 `notify_shared_activity`）与 `v3_11.py`（先查表是否存在再建 `drive_share_links`），只允许幂等增量扩表/加可空或带默认值列，确保滚动发布期间旧实例持续可用。
   - **Connector SQLite（`state.db`）**：通过 `PRAGMA table_info` 幂等 `ALTER TABLE ADD COLUMN` 与 `CREATE TABLE IF NOT EXISTS` 原位演进，不破坏既有本地库。
<!-- /aa:block -->
