# Agents Anywhere v3 — 内网模式与单跳跳板协议规范（LAN Mode & 1-Hop Jump Spec）

> 状态：定稿实施中（目标分支 `feat/con+fe+dsk/lan-mode`，严格遵循 v3 向后兼容红线：仅新增可选字段与新方法，不破坏 `v3.0.0-beta.8` 客户端）

## 1. 产品定位与核心原则

1. **独立于云端账号的内网工作台（桌面多对端宿主 + 手机单入口轻客户端）**：
   - **桌面端（工作电脑）**：无论是否登录云端账号，都可开启内网服务并添加多台同局域网或虚拟内网（Tailscale / ZeroTier / EasyTier / WireGuard / 公司 VPN）的工作电脑，同时可担任手机的 1 跳跳板主机。
   - **手机端（iOS / Android）**：「在局域网内使用」是纯粹的**未登录独立模式**，一次**仅直连 1 台主电脑**；该主电脑上开放单跳跳板的其他内网设备会自动以 1 跳中转出现在手机侧边栏（手机无需二次配对）。登录云端账号后仅使用云端设备体系，不再混加手机直连内网设备。
   - 不做云端 ↔ 局域网之间的全局自动选路；唯一自动探测仅限于 **单台内网设备的多个内网/虚拟内网候选地址之间** 选出可达地址。
2. **独立的内网服务权限面（`LanMesh`）**：
   - Connector 在 `LocalMesh`（`127.0.0.1`）和 `RemoteMesh`（云端）之外，维护第三条物理隔离的通道 **`LanMesh`**。
   - 使用本机独立的持久化 `lan_identity`（`lan_device_id = machineId` + 独立 X25519 密钥对）与独立的 `lan_paired_clients` / `lan_peers` 表，与云端账号完全解耦：电脑登录、登出或切换账号不影响内网连接。
   - **强制端到端加密配对（`Noise_IK_25519_AESGCM_SHA256`）**：零明文例外，无论云端是否开启 E2EE。
   - **零账号权限**：严禁通过 `LanMesh` 访问 `aa.v3.LocalAdmin`、`aa.v3.DeviceAdmin`、机主云盘（`fetch_drive_file` / `push_drive_file`）、云端 FRP 端口预览（`aa.v3.Previews`）、云端配对列表或本机宿主升级。
3. **严格单跳跳板（Strict 1-Hop Jump Relay）与防绕路红线（Anti-Detour）**：
   - 桌面端/Connector A 添加了同内网/虚拟内网设备 B 后，可显式为 B 开启「允许经由本机跳板访问」（默认关闭）。
   - 被跳板设备 B 侧也需显式允许被中继（`allow_being_relayed`，默认关闭，防止借道越权）。
   - **硬性 1 跳不可穿透红线**：如果被跳板设备 B 自己也添加了其他内网设备 C，通过 B 的 `LanMesh` 以跳板身份（`aa-lan-hop >= 1`）访问时，**B 仅暴露它自己的本地服务，绝不暴露 C，亦绝不允许再次调用 `lan_list_peers` 或 `lan_relay_*`**（在跳板机 A 和目标机 B 两侧同时硬拦截）。
   - **严格防绕路（Anti-Detour）**：客户端**不应也不能**通过内网或跳板去连接**已经在当前设备列表中的设备**（含本机、已登录账号的云端设备列表、或已直连的内网设备）。`/lan/hello` 与 `LanRelayedPeerInfo` 附带不透明可选字段 `cloud_device_id`（仅 UUID，不含任何账号/邮箱/服务器信息），客户端与 Connector 侧同时比对 `device_id` 与 `cloud_device_id`：
     - 添加内网设备时：命中本机或已有设备列表直接拦截（`reason: "device_already_in_list"` / `"cannot_add_self"`），mDNS 发现列表同样过滤/置灰不可添加；
     - 展示跳板子设备时：命中一级设备列表的设备强制过滤隐藏，绝不经由跳板绕路访问。

---

## 2. 网络接口、多地址与单端口收口

### 2.1 单端口网关（`LanGateway`）
- 单个 Connector 内网服务仅占用 **1 个对外端口**（默认 `17420`，冲突时自动顺延 `17420..17440`，也可手动指定或设 `0` 随机端口）。
- 监听模式：`bind_mode = "all"`（默认 `0.0.0.0`）或 `"selected"`（按用户勾选的网卡地址绑定）。
- 内部起一个完全隔离、仅绑 `127.0.0.1:<ephemeral>` 的独立 `meshcall-router`（`LanRouterHost`），不注册 `aa.v3.LocalAdmin` / `aa.v3.DeviceAdmin` / `aa.v3.Previews`。对外仅通过 `LanGateway` 的单一端口复用：
  - `GET /lan/hello`
  - `POST /lan/pair/start`
  - `POST /lan/pair/status`
  - `POST /lan/pair/reveal`
  - `POST /lan/tunnel/open`
  - `WS /mesh`（原始 TCP Upgrade 透传至内部 `127.0.0.1:<lanRouterPort>`）

### 2.2 网卡与虚拟内网分类（`LanEndpointSpec`）
```ts
type LanEndpointKind = "lan" | "vpn" | "mdns" | "custom";

interface LanEndpointSpec {
  host: string;          // IPv4, IPv6 (bare without brackets), or hostname
  port: number;          // 1..65535
  kind: LanEndpointKind;
  label?: string;        // e.g. "Wi-Fi (en0)", "VPN / Tailscale (utun4)"
  interface_name?: string;
}
```
- **始终排除**：loopback (`127.0.0.0/8`, `::1`)、link-local (`169.254.0.0/16`, `fe80::/10`)、`0.0.0.0`/`::`。
- **默认排除的本机容器/虚拟机网桥**：`docker*`、`br-*`、`veth*`、`virbr*`、`vmnet*`、`vboxnet*`、`bridge100`、`anpi*`、`awdl*`、`llw*`、`podman*`、`cni*`、`flannel.*`、`WSL`。
- **明确识别为 `vpn`（虚拟内网一等公民）**：
  - `100.64.0.0/10`（Tailscale / Headscale / EasyTier / CGNAT overlay）
  - 网卡名匹配 `tailscale*`、`ts*`、`zt*`、`wg*`、`wireguard*`、`easytier*`、`utun*`、`tun*`、`tap*`、`nebula*`、`mullvad*`、`nordlynx` 且具私网/CGNAT/ULA 地址。
- **候选排序优先级**：`custom` > `lan` > `vpn` > `mdns`。

### 2.3 mDNS 自动发现（可选，默认随内网服务开启）
- 服务类型：`_agents-anywhere._tcp.local.`（RFC 6762 UDP `224.0.0.251:5353`）。
- TXT 字段（无敏感信息）：`v=1`、`id=<lan_device_id>`、`name=<device_name>`、`p=<actual_port>`、`plat=<darwin|linux|win32>`、`c=<device_color>`（可选）。
- iOS 使用 `NWBrowser`，Android 使用 `NsdManager`，Connector 使用零依赖 UDP multicast responder/browser。

---

## 3. 二维码 / 配对链接格式

URI 格式（既可编码进二维码，也可复制粘贴手动导入）：
```text
aa-lan://v1?id=<lan_device_id>&pk=<e2e_pub_b64url>&p=<port>&h=<host1>,<host2>&n=<url_encoded_name>&c=<color>&t=<one_time_pair_token>
```
- `v1`：协议版本。
- `id`：设备 `lan_device_id`（UUID）。
- `pk`：设备 X25519 公钥（32 字节无填充 base64url）。
- `p`：默认端口。
- `h`：逗号分隔的有序候选主机列表；若某项带端口则写 `host:port`（IPv6 为 `[addr]:port` 或 `[addr]`），否则复用 `p`。
- `n`：可选，URL 编码的设备名。
- `c`：可选，设备标志色 ID（如 `emerald`、`blue`）。
- `t`：可选，短时一次性配对令牌（16 字节 base64url，默认 5 分钟过期，单次使用后立即作废并轮换）。不带 `t` 或用户手填 `IP:端口` 时，强制走完整 Commit-Reveal 8 位 SAS 人工审批。

---

## 4. 多地址探测算法（单设备 Happy Eyeballs）

客户端（Connector `LanPeerPool`、iOS `LanEndpointProber`、Android `LanEndpointProber`）连接一台内网设备时，统一执行：

1. 若用户设置了 `pinned_endpoint`：仅探测该固定地址，不自动切换。
2. 否则构造去重有序候选表：`[last_good_endpoint（如有）, ...endpoints]`（最多取前 8 个）。
3. 立即对候选 `[0]` 发起 `GET http://<host>:<port>/lan/hello`（超时 2500ms）。
4. 若 `250ms` 内候选 `[0]` 未成功，则并发探测其余所有候选地址。
5. **强指纹校验**：每个 HTTP 200 响应必须校验：
   - `protocol_version === 1`
   - 若已知 `expected_device_id`，必须 `hello.device_id === expected_device_id`
   - 若已知 `expected_e2e_public_key`，必须 `hello.e2e_public_key === expected_e2e_public_key`
   - 任何不匹配立刻丢弃（防止切换 Wi-Fi 后 IP 撞车连到陌生电脑）。
6. 第一个通过校验的地址立即胜出，取消其余并发探测，更新 `last_good_endpoint`，并将 `hello.endpoints` 合并进本地候选列表（保留用户手填的 `custom` 地址）。

---

## 5. HTTP 端点与加密鉴权协议

### 5.1 `GET /lan/hello`
公开最小元数据（绝不包含账号邮箱、云端服务器、会话、项目或跳板设备列表）：
```json
{
  "protocol_version": 1,
  "device_id": "550e8400-e29b-41d4-a716-446655440000",
  "cloud_device_id": null,
  "device_name": "mac",
  "device_color": "emerald",
  "platform": "darwin",
  "connector_version": "3.0.0-beta.8",
  "e2e_public_key": "<32B base64url>",
  "endpoints": [
    { "host": "192.168.1.42", "port": 17420, "kind": "lan", "label": "Wi-Fi (en0)" }
  ],
  "server_time_ms": 1797334000000
}
```
> 注：`cloud_device_id` 仅为可选不透明 UUID（未绑定云端时为 `null`），用于防绕路去重，绝不暴露账号、邮箱或服务器地址。

### 5.2 配对端点（`/lan/pair/*`）
- **`POST /lan/pair/start`**
  - 入参：`{ pairing_id, client_pub, client_label, platform?, commit, pair_token? }`
  - `commit` 算法复用 `contracts/aa-v3/sas-vectors.json` 的 `computeSasCommit`。
  - 若提供有效未过期的 `pair_token`：原子消费令牌、校验 `client_pub`、写入 `lan_paired_clients` 并直接返回 `200 { pairing_id, device_id, e2e_public_key, status: "approved", expires_at }`；若 `pair_token` 无效或已过期返回 `403 { error: "invalid_pair_token" }`。
  - 若未提供 `pair_token`：进入 `SasPairingManager` 的隔离桶 `"__lan__"`，通知本机审批弹窗（`LocalAdmin/watch_pairings`），返回 `200 { pairing_id, device_id, status: "awaiting_allow", expires_at }`。
- **`POST /lan/pair/status`**：`{ pairing_id }` → `{ pairing_id, device_id, status, expires_at, d_pub, nonce_d }`
- **`POST /lan/pair/reveal`**：`{ pairing_id, nonce_c }` → `{ pairing_id, device_id, status, expires_at }`

### 5.3 隧道签发端点（`POST /lan/tunnel/open`）
已配对客户端用自身 X25519 私钥与目标设备 X25519 公钥做 ECDH 证明身份（复用现有 X25519 密钥对，零额外密钥类型；跨端标准测试向量见 `contracts/aa-v3/lan-tunnel-proof-vectors.json`）：

1. `shared = X25519(client_priv, host_e2e_pub)`（32 字节原始共享密钥）
2. `key = SHA-256(UTF8("aa-lan-tunnel-v1\0") || shared)`（32 字节）
3. `msg = UTF8(device_id + "\n" + client_pub + "\n" + String(timestamp_ms) + "\n" + nonce)`
4. `proof = base64url_no_pad(HMAC-SHA256(key, msg))`

- 入参：`{ client_pub, timestamp_ms, nonce, proof }`
- 错误码：
  - `403 { error: "client_not_paired" }`（未配对或已被吊销）
  - `401 { error: "timestamp_skew", server_time_ms }`（时间差 > 5 分钟，客户端据此校准时间偏移后重试一次）
  - `401 { error: "nonce_replayed" }`（10 分钟窗口内重放）
  - `401 { error: "invalid_proof" }`
- 成功返回 `200`：
  ```json
  {
    "tunnel_id": "tun_...",
    "credential": "mtun_e2e_...",
    "device_id": "<lan_device_id>",
    "e2e_public_key": "<32B base64url>",
    "ws_path": "/mesh",
    "expires_at": "2026-12-15T15:30:00.000Z",
    "endpoints": [...]
  }
  ```
- 客户端随后使用 `ws://<winning_host>:<winning_port>/mesh` + `credential: "mtun_e2e_..."` + `Noise_IK(client_priv, host_e2e_pub)` 建立 MeshCall 加密隧道。

---

## 6. `LanMesh` 权限白名单与单跳跳板契约

### 6.1 `LanMesh` 允许的服务与方法
| 服务 | 直连内网客户端（`hop = 0`） | 经跳板转发（`hop >= 1`） |
| --- | --- | --- |
| `aap.v1.Agents` | 全部方法 | 全部方法 |
| `aap.v1.Sessions` | 全部方法 | 全部方法 |
| `aa.v3.Agents` | 全部方法 | 全部方法 |
| `aa.v3.Terminals` | 全部方法 | 全部方法 |
| `aa.v3.Logs` | 全部方法 | 全部方法 |
| `aa.v3.Device`（本地业务子集） | `info`、`update_settings`（非云端字段）、项目/会话元信息/布局、FS/Git、`save_attachment`、`watch` | 同左 |
| `aa.v3.Device`（跳板方法） | `lan_list_peers`、`lan_relay_unary`、`lan_relay_stream`、`lan_relay_terminal_attach`（需主开关开启） | **严格禁止（`lan_relay_hop_limit`）** |
| `aa.v3.LocalAdmin` / `DeviceAdmin` / `Previews` / 云盘 / 云端配对管理 / 宿主升级 | **严格禁止（`lan_scope_forbidden`）** | **严格禁止** |

### 6.2 `aa.v3.Device` 新增跳板方法（全部可选向后兼容）
- `lan_list_peers()` (`@query`):
  - `surface === "local"`（本机 Desktop UI）：返回本机全部 `lan_peers`（含完整状态、端点、跳板开关）。
  - `surface === "lan"` 且 `hop === 0`：仅返回 `allowJumpRelay && peer.allowRelay` 的直连对端（字段：`peer_device_id`, `name`, `device_color`, `platform`, `status`, `relay_host_device_id`, `relay_host_name`, `e2e_public_key`, `last_error`）。
  - `hop >= 1` 或 `surface === "remote"`：拒绝。
- `lan_relay_unary({ peer_device_id, service, method, payload, timeout_ms? })` (`@mutates`) → `{ payload }`
- `lan_relay_stream({ peer_device_id, service, method, payload })` (`@stream`) → stream of `{ payload }`
- `lan_relay_terminal_attach({ peer_device_id, terminal_id, mode?, cols?, rows?, resume_seq?, label? })` (`@mutates` duplex: `TerminalInputFrame` ↔ `TerminalOutputFrame`)
- **传递头 `aa-lan-hop`**：
  - 当调用方来自 `surface === "local"`（本机 Desktop UI 直接操作本机添加的内网设备 B）：Connector 发往 B 时带 `aa-lan-hop: "0"`（直连操作）。
  - 当调用方来自 `surface === "lan"`（远端内网客户端经由 A 跳板操作 B）：Connector 发往 B 时带 `aa-lan-hop: "1"`；B 侧校验 `allowBeingRelayed && pairedClient.allowRelayThrough`，且硬拦截 B 上所有 `lan_list_peers` / `lan_relay_*`。

---

## 7. 客户端 UI 约定（全端一致）

1. **侧边栏设备标识**：
   - 所有内网连接设备（含直连内网设备与跳板内网设备）统一显示 **Wi-Fi 图标 + 设备标志颜色（`device_color`）**，一眼区分于云端设备，保持侧边栏极简清爽。
2. **设备详情页**：
   - 直连内网设备显示 `内网直连 · 端到端加密`、当前命中的地址（如 `Wi-Fi · 192.168.1.42:17420` 或 `VPN · 100.88.1.9:17420`）及候选/固定地址管理。
   - 跳板设备在设备详情页明确显示 **「经由 `<跳板设备名>` 跳转」**（含 `本机 ⇄ <跳板设备名> ⇄ <当前设备名>` 链路状态；跳板机离线时明示原因）。
3. **移动端局域网单入口模式（iOS / Android，严格对齐）**：
   - **入口与单主设备约束**：
     - 仅在未登录启动页提供 **「在局域网内使用」**（英文 `Use on Local Network`）入口；登录云端账号后仅展示云端设备，不提供手机端直连内网设备入口。
     - 手机一次**仅直连 1 台内网主电脑**（不维护多台直连列表，侧边栏不显示「添加内网设备」按钮）。
     - 连上主电脑 A 后，拉取 `Device/lan_list_peers`，把 A 开放 1 跳跳板的设备直接展示在侧边栏（同样显示 Wi-Fi 图标 + 标志颜色，手机**无需二次配对**），所有业务 RPC 经由 A 的 `Device/lan_relay_*` 透明转发。
   - **移动端内网模式「设置」页顶部布局**：
     - 顶部仅展示当前连接到的**主电脑名称**（替代云端账号卡片），隐藏云盘、云端账号、同步加密、授权应用等云端专属项。
     - 名称下方提供两个操作按钮：
       - **强调主按钮**：**「设备设置」**（`Device Settings`，进入当前所连主电脑的设备设置）；
       - **非强调次按钮**：**「断开连接」**（`Disconnect`，断开当前主电脑连接并**直接回到登录页**）。
     - 按钮下方附简洁提示文案：`若要登录账号或连接其他设备使用，请先断开此设备的连接。`（英文：`To sign in to an account or connect to another device, disconnect from this device first.`）。

---

## 8. 后续版本演进预留（Next Version Roadmap）

- **点对点内网直连加速**：下一版本可基于本规范已落地的 `LanGateway`、`endpoints[]`、`cloud_device_id` 与 `Noise_IK` 隧道证明机制，让已登录同一账号且处于同一局域网/虚拟内网的部分设备直接走内网 P2P 通信，而不再永远绕行云端中转。

