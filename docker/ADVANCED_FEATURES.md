<!-- aa:block id="docker-adv.intro" -->
# 自托管进阶功能配置指南（对象存储、FRP 端口预览、离线通知）

> [English Guide](ADVANCED_FEATURES.en.md) · [Docker 基础自托管指南](README.md)

Agents Anywhere v3 的基础部署（[Docker 自托管部署指南](README.md)）已经覆盖多设备对话、文件浏览、交互终端与本地直连。以下三项能力涉及外部存储、泛域名隧道或系统级推送网关，配置复杂度较高，**均为按需开启的可选模块**：

1. **[对象存储与云盘（S3 / MinIO / RustFS / R2 / TOS）](#一对象存储与云盘s3--minio--rustfs--r2--tos)**
2. **[FRP 本机端口预览（`--profile previews`）](#二frp-本机端口预览--profile-previews)**
3. **[离线通知与推送（Web Push / JPush / Apple APNs）](#三离线通知与推送web-push--jpush--apple-apns)**

> **直接让 AI 助手帮你配**：你不需要手动记忆每一项环境变量。把本文档和 `docker/v3/` 目录交给你的 AI 编程助手（如 Claude Code、Codex、Antigravity 等），直接发给它：
>
> ```text
> 请参考 docker/ADVANCED_FEATURES.md，帮我在当前服务器的 docker/v3/.env 中开启以下可选能力：
> - [按需勾选：内置 RustFS 云盘 / 外部 S3 或 MinIO 云盘 / FRP 端口预览（含 AA_PREVIEW_FRP_PLUGIN_SECRET、AA_PREVIEW_TLS_ASK_SECRET 与泛域名证书）/ Web Push 或 JPush/APNs 离线通知]
> 请先向我确认域名、存储桶或 DNS API 凭据等必要信息，再帮我生成所需密钥与配置文件、重启对应 profile，并逐项验证接口是否生效。
> ```
<!-- /aa:block -->

<!-- aa:block id="docker-adv.s3" -->
---

## 一、对象存储与云盘（S3 / MinIO / RustFS / R2 / TOS）

**不配置的影响**：所有核心功能不受影响，仅「云盘」文件转存与可撤销短下载链接（`/d/<code>`）保持关闭。

### 为什么要这样配置

1. **客户端直传直下，大文件不压垮控制面**：
   Agents Anywhere 的云盘默认支持单个最高 2 GiB 的文件传输。如果文件字节经过 `server-v3` 转发，不仅内存和带宽开销极高，还会阻塞控制面 API。因此 `server-v3` **只负责鉴权和签发限时 AWS SigV4 预签名 URL**，由桌面端、移动端、浏览器或 `anywhere-cli` 直接向对象存储执行 `PUT` / `GET`。
2. **为什么要同时区分 `AA_S3_ENDPOINT` 与 `AA_S3_PUBLIC_ENDPOINT`**：
   - `AA_S3_ENDPOINT` 给 **`control` 容器内部** 使用（例如内置 RustFS 的 `http://s3:9000` 或内网 MinIO 地址），负责启动时自动建桶、`HEAD` 校验文件大小与 ETag、过期自动清理删除对象。
   - `AA_S3_PUBLIC_ENDPOINT` 给 **用户客户端** 使用（例如同域反代的 `https://<AA_DOMAIN>` 或外部对象存储的公网 HTTPS 域名），会被写进 SigV4 预签名 URL 中。
   - AWS SigV4 签名会把 `Host` 和路径一起纳入哈希校验；只要公网地址或反代路径与签名时不一致，直传就会立刻返回 `SignatureDoesNotMatch`。
3. **为什么要配 CORS 与沙盒 CSP（`default-src 'none'; sandbox`）**：
   - Web、Desktop（`app://aa`）与移动端 WebView 都会跨域向预签名 URL 发 `PUT` / `GET` 请求，因此必须允许 `OPTIONS` 预检并暴露 `ETag` 响应头（用于校验上传完成）。
   - 如果采用同域反代（`https://<AA_DOMAIN>/<bucket>/*`），用户上传的 `.html` 或 `.svg` 文件如果不隔离，可能触发同源脚本执行风险。[`docker/v3/Caddyfile`](v3/Caddyfile) 已强制为该路径注入 `Content-Security-Policy: default-src 'none'; sandbox` 与 `X-Content-Type-Options: nosniff`，彻底隔绝同源脚本访问主站会话。
4. **为什么有 `AA_S3_PATH_STYLE` 开关**：
   - 内置 RustFS 复用主域名路径（`https://<AA_DOMAIN>/aa-drive/...`）或自建 MinIO 单域名部署，必须使用路径风格 `AA_S3_PATH_STYLE=true`。
   - 若接外部云厂商对象存储（如阿里云 OSS、腾讯云 COS、火山引擎 TOS），通常要求虚拟主机风格（`https://<bucket>.<endpoint>/...`），需要设为 `false`（Cloudflare R2 与 MinIO / RustFS 均支持 `true`）。

### 如何操作

#### 方案 A：内置 RustFS（推荐单机快速启用，无需额外域名）

[`docker/v3/compose.yml`](v3/compose.yml) 与 [`Caddyfile`](v3/Caddyfile) 已预先打通同域路径反代、CORS 与沙盒头，按下面三步即可启用：

1. 在 `docker/v3/.env` 中填入：
   ```env
   AA_S3_ENDPOINT=http://s3:9000
   AA_S3_PUBLIC_ENDPOINT=https://<你的 AA_DOMAIN>
   AA_S3_BUCKET=aa-drive
   AA_S3_REGION=us-east-1
   AA_S3_ACCESS_KEY_ID=aa-drive
   AA_S3_SECRET_ACCESS_KEY=<生成至少 24 位强随机密钥>
   AA_S3_PATH_STYLE=true
   ```
2. 带上 `--profile drive` 启动：
   ```bash
   cd docker/v3
   docker compose --profile drive up -d
   ```
3. **验证**：打开客户端「云盘」页面，上传一个小文件并生成一个短下载链接（`/d/<code>`），确认上传进度正常且链接可下载。`control` 启动时会自动检测并创建 `aa-drive` 存储桶。

#### 方案 B：外部兼容 S3 存储（MinIO / Cloudflare R2 / 火山引擎 TOS / 阿里云 OSS / AWS S3）

适合已有 MinIO 集群、多用户或需要 CDN 加速的场景，启动时**不需要**加 `--profile drive`：

1. 在对象存储控制台创建一个**私有读、私有写**存储桶（不要设为公开读，所有访问均由预签名 URL 和短链控制）。
2. 为该存储桶配置如下 **CORS 规则**（否则 Web / Desktop 无法直传）：
   - **Allowed Origins**：你的主站源（如 `https://<AA_DOMAIN>`）以及桌面端源（可填 `*`，预签名 URL 不依赖 Cookie）
   - **Allowed Methods**：`GET`、`HEAD`、`PUT`、`OPTIONS`
   - **Allowed Headers**：`Content-Type`、`Content-MD5`、`Content-Disposition`、`Content-Length`、`Authorization`、`X-Amz-Content-Sha256`、`X-Amz-Date`、`X-Amz-Security-Token`、`X-Amz-User-Agent`
   - **Expose Headers**：`ETag`、`Content-Length`、`Content-Type`
3. 在 `docker/v3/.env` 中填写服务商或 MinIO 提供的 Endpoint（若内网与公网域名一致，两项填相同即可）、Bucket、Region 与最小权限访问密钥（仅授权该 Bucket 的对象读写删与 `HeadBucket`），按存储要求设置 `AA_S3_PATH_STYLE=true`（MinIO / R2）或 `false`（OSS / COS / TOS），然后重启 `control` 容器。

### 常见排障（对象存储与云盘）

| 现象 / 报错 | 根因 | 处理方法 |
| --- | --- | --- |
| 上传返回 `403 SignatureDoesNotMatch` | `AA_S3_PUBLIC_ENDPOINT` 与客户端实际请求的协议/域名/路径不一致，或反代改写了 `Host` 头 | 核对 `AA_S3_PUBLIC_ENDPOINT` 不带尾部斜杠且与反代透传的 `Host` 严格一致；检查宿主机系统时钟偏差不超过 5 分钟 |
| 浏览器上传卡在 `OPTIONS` 预检失败或报缺少 `ETag` | 外部 S3 / MinIO 存储桶未配 CORS 或未暴露 `ETag` 响应头 | 按上文方案 B 第 2 步补齐 CORS 的 `PUT`/`OPTIONS` 与 `Expose Headers: ETag` |
| 阿里云 OSS / 火山 TOS 报 `SecondLevelDomainForbidden` 或桶不存在 | `AA_S3_PATH_STYLE` 仍为 `true` | 将 `AA_S3_PATH_STYLE` 改为 `false`（虚拟主机风格）并重启 `control` |
| 生成的短下载链接 `/d/<code>` 返回 404 | 自定义反向代理未将 `/d/*` 转发给 `control` | 参考 [`docker/v3/Caddyfile`](v3/Caddyfile) 将 `/d/*` 路由至 `control:8080` |
<!-- /aa:block -->

<!-- aa:block id="docker-adv.previews" -->
---

## 二、FRP 本机端口预览（`--profile previews`）

**不配置的影响**：所有核心功能不受影响，仅「把工作电脑上的 `localhost:3000` 等开发服务暴露为带鉴权的临时 HTTPS 预览地址」功能保持关闭。

### 为什么要这样配置

1. **为什么必须使用独立泛域名（`*.AA_PREVIEW_DOMAIN`）而不是主域名子路径**：
   - 你在本地调试的 Web 应用里运行着任意前端代码；若直接挂在主域名下，预览页面可能与工作台共享同源 Cookie / LocalStorage，存在越权风险；同时大量前端框架默认假定部署在根路径 `/`。
   - 启用独立泛域名后，每个预览槽位都会获得独立子域名（如 `<slot>.preview.aa.example.com`），浏览器天然实现跨源隔离，认证 Cookie 也严格使用 Host-only 前缀 `__Host-aa_preview`。
2. **为什么需要 `AA_PREVIEW_FRP_PLUGIN_SECRET` 与 `AA_PREVIEW_TLS_ASK_SECRET`（双 fail-closed 密钥）**：
   - `frps` 的 7000 端口面向公网开放给工作设备上的 `frpc` 连接。[`frps.toml.example`](v3/frps.toml.example) 配置了 `httpPlugins`，在 `Login` 与 `NewProxy` 两阶段向 `control:8080/internal/frps/handler/<secret>` 校验一次性 `preview_ticket` 与绑定子域名。
   - Caddy 的 `on_demand_tls` 同样会请求 `control:8080/internal/previews/tls-ask?secret={$AA_PREVIEW_TLS_ASK_SECRET}` 确认域名属于有效预览槽位，防止公网扫描器刷爆 Let's Encrypt 证书额度。
   - 为保证默认安全（fail-closed），`.env` 中 **`AA_PREVIEW_FRP_PLUGIN_SECRET` 与 `AA_PREVIEW_TLS_ASK_SECRET` 均必须非空**，任一为空时对应内部接口直接返回 HTTP 403 拒绝。
3. **为什么流量还要经过 Caddy `forward_auth`（且剥离 `Upgrade` / `Connection`）**：
   - 对于私有预览，用户在浏览器首次打开时会被引导至 `/__aa/auth` 换取单次授权码并写入 `__Host-aa_preview` Cookie；后续所有 HTTP 与 WebSocket 请求都先经 Caddy `forward_auth` 向 `control:8080/internal/previews/check` 校验权限与有效期，再转发给 `frps:8081`。
   - [`Caddyfile`](v3/Caddyfile) 专门在 `forward_auth` 子请求中移除了 `Upgrade` 和 `Connection` 请求头，避免 Uvicorn 把鉴权子请求误当作 WebSocket 升级而拦截（否则 Vite / Next.js 的热更新 WebSocket 会报 403）。如果你用自己的 Nginx / Traefik 替代 Caddy，务必保留同等行为。
4. **为什么生产环境推荐独立通配符证书而不是默认 `on_demand_tls`**：
   - 默认 [`Caddyfile`](v3/Caddyfile) 的 `on_demand_tls` 无需配置 DNS API 密钥，但每次新开预览子域名都要向 Let's Encrypt 现场申请单域名证书：首次打开需等待 **3～15 秒**，且同一主域名每周开启超过 50 个预览会触发 Let's Encrypt 限额。
   - 生产环境强烈建议采用 [`docker/v3/PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md) 中的通配符证书续签方案（`compose.preview-wildcard.yml`），所有预览共享一张 `*.<AA_PREVIEW_DOMAIN>` 泛域名证书，新预览毫秒级打开且无需担心限额。

### 如何操作

1. **配置 DNS 与防火墙**：
   - 添加泛解析 A 记录：`*.preview.<你的主域名>` → 你的服务器公网 IP（假设 `AA_PREVIEW_DOMAIN=preview.aa.example.com`）。
   - 服务器安全组与防火墙放行 **TCP 7000**（`frps` 隧道，默认强制 TLS 加密传输）以及 **TCP 80 / 443**。
2. **准备 `frps.toml`（不要漏掉这一步）**：
   ```bash
   cd docker/v3
   cp frps.toml.example frps.toml
   ```
   > `compose.yml` 会把 `./frps.toml` 以只读文件挂载进容器；若文件不存在，Docker 会自动建一个同名空目录并导致 `frps` 启动失败。
3. **填写 `docker/v3/.env`**：
   ```env
   AA_PREVIEW_ENABLED=true
   AA_PREVIEW_PUBLIC_ENABLED=false         # 如允许用户创建免登录公开预览链接可改为 true
   AA_PREVIEW_DEFAULT_ALLOW_PRIVATE=true
   AA_PREVIEW_DEFAULT_ALLOW_PUBLIC=false
   AA_PREVIEW_DOMAIN=preview.<你的 AA_DOMAIN>
   AA_PREVIEW_FRP_SERVER_ADDR=<你的 AA_DOMAIN>:7000
   AA_PREVIEW_FRP_PLUGIN_SECRET=<生成至少 32 位强随机密钥>
   AA_PREVIEW_TLS_ASK_SECRET=<生成至少 32 位强随机密钥>
   ```
4. **按需选择证书模式并启动**：
   - **快速尝鲜（自动按需签发单域名证书，无需 DNS API Key）**：
     ```bash
     docker compose --profile previews up -d
     ```
   - **生产推荐（通配符泛域名证书，秒开无配额限制）**：
     在 `.env` 补充 DNS-01 凭据后运行（支持火山引擎 `dns_volcengine`、Cloudflare `dns_cf`、阿里云 `dns_ali`、腾讯云 `dns_dp` 等，完整说明见 [`PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md)）：
     ```bash
     docker compose -f compose.yml -f compose.preview-wildcard.yml --profile previews up -d
     ```
5. **验证**：在已在线的工作设备上起一个本地 HTTP 服务（如 `python3 -m http.server 8000`），在客户端「端口预览」中创建 `8000` 端口的私密预览，确认打开链接会自动完成一次跳转并加载页面（且无痕浏览器访问私密预览会被要求登录）。

### 常见排障（FRP 端口预览与 Caddy）

| 现象 / 报错 | 根因 | 处理方法 |
| --- | --- | --- |
| `frps` 容器启动报错 `is a directory` | 未先执行 `cp frps.toml.example frps.toml`，Docker 自动建了同名目录 | `rm -rf frps.toml && cp frps.toml.example frps.toml` 后重启 |
| 设备创建预览时 `frpc` 报鉴权拒绝（HTTP 403） | `AA_PREVIEW_FRP_PLUGIN_SECRET` 为空或与 `frps.toml` 不一致 | 确认 `.env` 已配置非空密钥，且 `frps` 与 `control` 容器均已重启加载 |
| 首次打开预览域名 TLS 握手失败 / `tls-ask` 返回 403 | `AA_PREVIEW_TLS_ASK_SECRET` 为空，或泛域名 DNS 未指向本机 | 在 `.env` 配置非空 `AA_PREVIEW_TLS_ASK_SECRET` 并重启 `caddy` 与 `control`；用 `dig test.preview.<AA_DOMAIN>` 验证解析 |
| 预览页面能打开但 Vite / Next.js 热更新 WebSocket 报 403 | 自建 Nginx / Traefik 的鉴权子请求未剥离 `Upgrade` / `Connection` 头 | 在 `auth_request` / `forward_auth` 中清空 `Upgrade` 与 `Connection` 头（见 [`docker/v3/Caddyfile`](v3/Caddyfile)） |
| 频繁开预览后新子域名证书签不出来 | 触发 Let's Encrypt 每周 50 张单域名证书限额 | 按 [`PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md) 切换为通配符泛域名证书 |
<!-- /aa:block -->

<!-- aa:block id="docker-adv.push" -->
---

## 三、离线通知与推送（Web Push / JPush / Apple APNs）

**不配置的影响**：客户端处于前台在线时，审批、完成与对话更新都会通过实时连接立即显示；但不配置推送时，**关闭网页或手机切入后台/锁屏后不会收到系统离线弹窗，iOS 灵动岛也不会在后台持续刷新**。

### 为什么要这样配置（以及自托管的真实边界）

1. **为什么拆分为 3 套通道**：
   - **Web Push（VAPID）**：遵循浏览器开放标准（RFC 8291 `aes128gcm` 载荷加密 + RFC 8292 VAPID ES256 鉴权），不绑定应用商店或第三方服务商，**任何自托管实例配好密钥即可在桌面浏览器与 PWA 上立即使用**。
   - **JPush（极光推送）**：覆盖 Android（含华为/小米/OPPO/vivo/荣耀等国产厂商离线通道）与 iOS 标准系统通知。
   - **Apple APNs 直连（`.p8`）**：通过 HTTP/2 直连苹果推送网关，除标准 iOS 通知外，还支持 **iOS 灵动岛（Live Activities）后台实时刷新**。
2. **重要前提：移动端官方包 vs 自编译包的推送边界**：
   - 受 Apple APNs 与 Android 厂商推送机制约束，推送服务端密钥必须与手机 App 的 **Bundle ID / 包名 / JPush AppKey** 严格匹配。
   - 如果你直接下载官方 App Store / GitHub Releases 安装包去连自己的自托管服务器，**你的服务器没有官方签名对应的 APNs / JPush 密钥，因此无法向官方包发送后台离线推送或后台灵动岛更新**（App 打开在前台时一切正常）。
   - 如果自托管需要完整的移动端后台推送，需要用你自己的 Apple Developer 证书 / 极光 AppKey 重新编译打包 `ios-v3` / `android-v3`，再把同一套密钥配到下面的 `.env` 中。
   - 如果你不想自己编译移动 App，**只配置 Web Push** 就能获得开箱即用的桌面浏览器与移动端 PWA 离线通知！
3. **端到端加密设备的隐私保障**：
   `server-v3` 在推送层硬编码了隐私不变量：对开启「端到端加密」的设备，即使走第三方推送网关，载荷中也只发送固定的**无内容提醒**（「加密设备有新动态，请打开客户端查看。」），绝不包含会话标题、工作目录或消息正文。

### 如何操作

#### 1. 配置 Web Push（所有自托管强烈推荐，1 分钟完成）

1. 用 Python 生成一对 P-256 VAPID 公私钥（`server-v3` 支持直接读取原始 32 字节 base64url 私钥或 PEM）：
   ```bash
   python3 - <<'PY'
   import base64
   from cryptography.hazmat.primitives.asymmetric import ec
   from cryptography.hazmat.primitives import serialization

   key = ec.generate_private_key(ec.SECP256R1())
   priv_bytes = key.private_numbers().private_value.to_bytes(32, "big")
   pub_bytes = key.public_key().public_bytes(
       serialization.Encoding.X962,
       serialization.PublicFormat.UncompressedPoint,
   )
   b64u = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
   print("AA_WEB_PUSH_VAPID_PRIVATE_KEY=" + b64u(priv_bytes))
   print("AA_WEB_PUSH_VAPID_PUBLIC_KEY=" + b64u(pub_bytes))
   PY
   ```
   > 若服务器宿主机未装 `cryptography`，可在已启动的 `control` 容器内执行：`docker compose exec control uv run --no-sync python -c "..."`。
2. 将生成的两项以及联系邮箱写入 `docker/v3/.env` 并重启 `control`：
   ```env
   AA_WEB_PUSH_VAPID_PRIVATE_KEY=<上面生成的私钥>
   AA_WEB_PUSH_VAPID_PUBLIC_KEY=<上面生成的公钥>
   AA_WEB_PUSH_VAPID_SUBJECT=mailto:admin@<你的域名>
   ```
3. **验证**：用 HTTPS 打开 `https://<AA_DOMAIN>`，在设置中开启浏览器通知权限，切到其他标签页后触发一次审批或任务完成，即可收到系统通知。

#### 2. 配置 JPush 极光推送（仅自编译 Android / iOS 客户端时需要）

1. 在极光开发者平台创建与你的自编译 App 包名匹配的推送应用，拿到 `AppKey` 与 `MasterSecret`；如需华为/小米/OPPO/vivo/荣耀后台离线送达，在极光后台绑定各厂商推送通道并开启对应 Channel。
2. 在 `docker/v3/.env` 中配置：
   ```env
   AA_IOS_PUSH_PROVIDER=auto            # auto：若配了 APNs 则 iOS 走直连 APNs、Android 走 JPush；也可固定为 jpush 或 apns
   AA_JPUSH_APP_KEY=<极光 AppKey>
   AA_JPUSH_MASTER_SECRET=<极光 MasterSecret>
   AA_JPUSH_ENDPOINT=https://api.jpush.cn/v3/push
   AA_JPUSH_APNS_PRODUCTION=true        # 测试/开发签名包请改为 false
   AA_JPUSH_ANDROID_CHANNEL_HIGH=aa_alerts
   AA_JPUSH_ANDROID_CHANNEL_DEFAULT=aa_activity
   # 可选：按需配置国产手机厂商通道 JSON，详见极光 REST API options.third_party_channel
   AA_JPUSH_THIRD_PARTY_CHANNEL_JSON=
   ```
3. 同步将同一个 `AppKey` 配置到自编译的 [`android-v3`](../android-v3/README.md) / [`ios-v3`](../ios-v3/README.md) 构建参数中。

#### 3. 配置 iOS 直连 APNs 与灵动岛（仅自编译 iOS 客户端时需要）

1. 登录 [Apple Developer Console](https://developer.apple.com/account/resources/authkeys/list)，创建一个启用 **Apple Push Notifications service (APNs)** 的 Auth Key，下载 `.p8` 私钥文件，记录 **Key ID**（10 位）与 **Team ID**（10 位）。
2. 在 `docker/v3/.env` 中填入（注意 `.p8` PEM 多行内容需写成单行并用 `\n` 转义，或用双引号包裹）：
   ```env
   AA_IOS_PUSH_PROVIDER=auto
   AA_APNS_KEY="-----BEGIN PRIVATE KEY-----\n<你的 .p8 内容>\n-----END PRIVATE KEY-----"
   AA_APNS_KEY_ID=<10 位 Key ID>
   AA_APNS_TEAM_ID=<10 位 Team ID>
   AA_APNS_BUNDLE_ID=<你自编译 iOS App 的 Bundle ID>
   AA_APNS_ENVIRONMENT=production       # Xcode Debug 调试包请改为 sandbox
   ```
3. 重启 `control` 容器后，检查启动日志确认未报 `APNs auth key` 校验错误；用自编译 iOS 客户端登录并在设备运行任务时锁屏，即可看到通知与灵动岛实时状态更新（iOS 签名与发布细节另见 [`docs/v3/release-cicd.md`](../docs/v3/release-cicd.md)）。

### 常见排障（离线通知与推送）

| 现象 / 报错 | 根因 | 处理方法 |
| --- | --- | --- |
| 官方 App Store / GitHub APK 连自托管收不到后台推送 | 官方安装包绑定的 Bundle ID / JPush AppKey 与自托管密钥不匹配 | 正常架构边界：要么使用官方云服务，要么自编译移动客户端，或为浏览器 / PWA 配置 Web Push |
| `control` 日志报 APNs `DeviceTokenNotForTopic` / `BadDeviceToken` | `AA_APNS_BUNDLE_ID` 与自编译 App 不一致，或 `AA_APNS_ENVIRONMENT`（`production` / `sandbox`）与签名环境不匹配 | 核对 Bundle ID 与签名环境（Xcode Debug 用 `sandbox`，TestFlight / App Store 用 `production`）；`server-v3` 会自动清理失效的 `DeviceTokenNotForTopic` / `MissingDeviceToken` 令牌 |
| `control` 启动报 `APNs auth key` 解析失败 | `.p8` 私钥换行在 `.env` 中被截断 | 将多行 `.p8` 压缩为单行并用 `\n` 转义、外层加双引号 |
| Android 锁屏/杀后台后收不到极光推送 | 未配置国产厂商通道或系统省电策略限制 | 在极光控制台配置华为/小米/OPPO/vivo/荣耀厂商通道与 `AA_JPUSH_THIRD_PARTY_CHANNEL_JSON`，并在手机系统设置中关闭电池优化 |
| 浏览器设置里开启 Web Push 失败 | 非 HTTPS 访问或 `AA_WEB_PUSH_VAPID_SUBJECT` 格式缺少 `mailto:` / `https://` 前缀 | 通过正式 HTTPS 域名访问，并确保 `AA_WEB_PUSH_VAPID_SUBJECT` 形如 `mailto:admin@example.com` |
<!-- /aa:block -->
