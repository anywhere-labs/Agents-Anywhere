<!-- aa:block id="docker-readme.intro" -->
# Agents Anywhere v3 自托管部署指南（Docker）

> [English Guide](README.en.md) · [进阶功能（S3 / MinIO · FRP 端口预览 · 离线推送）](ADVANCED_FEATURES.md) · [升级与迁移指南](../docs/upgrading.md)

本指南介绍如何将 **Agents Anywhere v3** 完整部署到你自己的 Linux 服务器。单域名开箱集成 **Caddy（自动 HTTPS）+ `web-v3` + `server-v3` + `meshcall-router` + PostgreSQL 17 + Redis 8**，并支持按需开启对象存储云盘（`--profile drive`）与带鉴权端口预览（`--profile previews`）。

> **小提示**：大多数个人用户可以直接使用官方云端服务（[v3.agents-anywhere.com](https://v3.agents-anywhere.com)），无需自建与运维服务器；如需私有化部署到内网或自有云主机，推荐使用下方的 **AI 助手辅助部署** 或按分步指南完成。
>
> 历史 v2 Docker 编排文件已归档至 [`_deprecated/v2/docker/`](../_deprecated/v2/docker/)。本地开发测试用数据库 [`docker/docker-compose.local.yml`](docker-compose.local.yml) 保留于此目录供 `server-v3` 开发与测试使用。
<!-- /aa:block -->

<!-- aa:block id="docker-readme.ai-prompt" -->
---

## 推荐方式：让 AI 编程助手帮你完成部署

如果你本机或服务器上装有 **Claude Code、Codex、Antigravity、Cursor、OpenCode** 等任意 AI 编程助手，**不需要手敲全部环境变量与哈希命令**——直接把仓库（或本指南）交给你的 AI 助手，按下面这段提示词让它一步步协助完成：

```text
请帮我按 docker/README.md、docker/ADVANCED_FEATURES.md 和 docker/v3/ 下的配置文件，在这台服务器上自托管部署 Agents Anywhere v3：
1. 先检查 Docker、Docker Compose v2、80/443 端口占用以及域名 DNS 解析是否已指向本机。
2. 帮我基于 docker/v3/.env.example 生成 docker/v3/.env：自动生成强随机的 POSTGRES_PASSWORD、AA_CONTROL_SECRET、AA_ROUTER_PASSWORD，并按要求算出对应的 MESHCALL_ROUTER_AUTH（PBKDF2-SHA256 哈希 JSON），向我确认主域名 AA_DOMAIN 以及是否需要配置进阶功能（对象存储云盘 S3/MinIO/RustFS、FRP 端口预览含 AA_PREVIEW_FRP_PLUGIN_SECRET 与 AA_PREVIEW_TLS_ASK_SECRET、离线通知推送）。
3. 帮我启动 Docker Compose 服务，验证 /api/control/healthz 返回 200，并从 control 容器日志中帮我取出首次初始化管理员账号用的 setup token（注意不要把密钥提交到 Git）。
```

> **安全提醒**：执行前确认不要将包含生产密钥的 `docker/v3/.env` 提交到 Git，并妥善保存生成的数据库密码与管理员凭据。
<!-- /aa:block -->

<!-- aa:block id="docker-readme.prereqs-and-arch" -->
---

## 前置条件

| 项目 | 要求 |
| --- | --- |
| **服务器配置** | Linux（`x86_64` 或 `arm64`），建议至少 **2 vCPU / 2 GB 内存**（启用云盘与端口预览建议 4 GB） |
| **运行环境** | Docker Engine ≥ 24 + Docker Compose v2（`docker compose version`） |
| **域名与 DNS** | 一个已解析到本机公网 IP 的主域名（如 `aa.example.com`）；如需端口预览，额外增加泛域名 A 记录 `*.preview.aa.example.com` |
| **防火墙端口** | 开放 **TCP 80、TCP 443、UDP 443**（Caddy 自动申请/续期 HTTPS 证书与 HTTP/3）；启用 `--profile previews` 时额外开放 **TCP 7000**（`frps` 隧道） |

---

## 组件架构一览

默认模板位于 [`docker/v3/compose.yml`](v3/compose.yml)，所有核心服务共享同一个主域名 `AA_DOMAIN`（通过 [`docker/v3/Caddyfile`](v3/Caddyfile) 路由）：

| 服务 | 职责 | 路径 / 端口 |
| --- | --- | --- |
| **`caddy`** | 统一 HTTPS 入口与反向代理（自动签发 Let's Encrypt 证书） | `:80` / `:443` |
| **`web`** | Next.js Web 客户端（`web-v3`） | `https://<AA_DOMAIN>/` |
| **`control`** | 控制面 API、账号认证、设备发票与推送（`server-v3`） | `https://<AA_DOMAIN>/api/control/*` |
| **`router`** | MeshCall 实时信令与设备转发路由（`meshcall-router`） | `wss://<AA_DOMAIN>/mesh` |
| **`migrate`** | 启动前自动执行 Alembic 数据库迁移（Expand-First） | 一次性初始化任务 |
| **`postgres` / `redis`** | PostgreSQL 17 持久化存储 + Redis 8 状态与事件总线 | 仅容器内网可见 |
| **`s3`**（可选 `--profile drive`） | 内置 S3 兼容对象存储（RustFS，亦支持外接 MinIO / S3 / R2 / TOS），支持云盘上传与 `/d/*` 公开短链 | `https://<AA_DOMAIN>/aa-drive` |
| **`frps`**（可选 `--profile previews`） | 本机网页端口预览隧道服务端 | TCP `:7000` + `*.AA_PREVIEW_DOMAIN` |
<!-- /aa:block -->

<!-- aa:block id="docker-readme.manual-steps" -->
---

## 分步手动部署（单机）

### 1. 获取配置模板

```bash
git clone https://github.com/anywhere-labs/Agents-Anywhere.git
cd Agents-Anywhere/docker/v3
cp .env.example .env
```

### 2. 生成密钥并填写 `.env`

`.env` 中以下 5 项为必填项：

- `AA_DOMAIN`：你的主域名，例如 `aa.example.com`（**不要**带 `https://` 前缀）
- `POSTGRES_PASSWORD`：PostgreSQL 强随机密码
- `AA_CONTROL_SECRET`：控制面 JWT 签名密钥（至少 32 字节随机字符串）
- `AA_ROUTER_PASSWORD`：控制面连接 `meshcall-router` 使用的明文密码
- `MESHCALL_ROUTER_AUTH`：路由器认证配置 JSON（其中的 `password_hash` 必须与 `AA_ROUTER_PASSWORD` 对应，使用 `pbkdf2-sha256` 600000 轮哈希）

可以直接用 Python 一次性生成这组密钥（将输出贴入 `.env`）：

```bash
python3 - <<'PY'
import hashlib, json, secrets

pg = secrets.token_urlsafe(24)
jwt_secret = secrets.token_hex(32)
router_pw = secrets.token_urlsafe(24)
salt = secrets.token_bytes(16)
dk = hashlib.pbkdf2_hmac("sha256", router_pw.encode(), salt, 600000)
auth = {
    "users": [{
        "username": "control",
        "password_hash": f"pbkdf2-sha256$600000${salt.hex()}${dk.hex()}",
        "roles": ["client", "server"],
        "register": ["*"],
        "call": ["*"],
    }]
}
print(f"POSTGRES_PASSWORD={pg}")
print(f"AA_CONTROL_SECRET={jwt_secret}")
print(f"AA_ROUTER_PASSWORD={router_pw}")
print(f"MESHCALL_ROUTER_AUTH='{json.dumps(auth, separators=(',', ':'))}'")
PY
```

### 3. 启动服务

```bash
# 核心服务（Caddy + Web + Control + Router + Postgres + Redis）
docker compose up -d

# 可选：同时启用内置云盘（RustFS）与端口预览（frps）
# 若启用 previews，请先执行 `cp frps.toml.example frps.toml`，
# 并在 .env 中设置非空的 AA_PREVIEW_FRP_PLUGIN_SECRET 与 AA_PREVIEW_TLS_ASK_SECRET
docker compose --profile drive --profile previews up -d
```

> **使用预构建 GHCR 多架构镜像**：默认 `compose.yml` 会在本机构建 `control`、`web`、`router`；如服务器内存较小希望免构建拉取现成镜像，可将对应服务的 `build:` 替换为 GHCR 多架构镜像（支持 `linux/amd64` 与 `linux/arm64`）：
> - `ghcr.io/anywhere-labs/aa-control`
> - `ghcr.io/anywhere-labs/aa-web`
> - `ghcr.io/anywhere-labs/aa-router`

### 4. 健康检查与初始化首个管理员

```bash
# 等待容器全部启动后验证控制面健康接口（预期返回 HTTP 200 JSON）
curl -sf https://<AA_DOMAIN>/api/control/healthz

# 查看首次空库启动时生成的一次性初始化口令（也可提前在 .env 预设 AA_CONTROL_SETUP_TOKEN）
docker compose logs control | grep -i setup
```

随后在浏览器打开 `https://<AA_DOMAIN>`，使用该初始化口令完成首位管理员账号注册（默认 `AA_CONTROL_REGISTRATION_OPEN=false`，注册关闭，仅管理员可邀请或开放注册）。
<!-- /aa:block -->

<!-- aa:block id="docker-readme.clients-and-advanced" -->
---

## 连接客户端到你的自托管实例

部署完成后，各端均可直接连入你的实例：

- **Web**：直接访问 `https://<AA_DOMAIN>`。
- **Desktop / iOS / Android**：在登录页点击切换「自定义服务器」，填入 `https://<AA_DOMAIN>` 后登录。
- **Linux / 无界面工作设备（`anywhere-cli`）**：
  ```bash
  npm install -g anywhere-cli@beta
  anywhere-cli login --server https://<AA_DOMAIN>
  anywhere-cli serve
  ```

---

## 进阶功能与关键配置

以下三项可选能力涉及对象存储预签名与安全隔离、泛域名 FRP 隧道证书或三端系统推送机制，配置细节较多；**每项的「为什么要配 + 如何操作 + 排障」已整理到专门文档**：

> 👉 **[自托管进阶功能配置指南（对象存储 S3 / MinIO · FRP 端口预览 · 离线通知推送）](ADVANCED_FEATURES.md)**

常用配置速览（完整环境变量清单见 [`docker/v3/.env.example`](v3/.env.example)）：

| 场景 | 关键环境变量 / 文件 | 详细说明 |
| --- | --- | --- |
| **账号认证** | `AA_CONTROL_AUTH_MODE=local \| oidc`、`AA_CONTROL_REGISTRATION_OPEN` | 默认 `local`（邮箱密码）；`oidc` 模式需配置 `AA_CONTROL_OIDC_*` |
| **对象存储 / 云盘（`--profile drive`）** | `AA_S3_ENDPOINT`、`AA_S3_PUBLIC_ENDPOINT`、`AA_S3_BUCKET`、`AA_S3_ACCESS_KEY_ID`、`AA_S3_SECRET_ACCESS_KEY`、`AA_S3_PATH_STYLE` | 内置 RustFS 或外部 S3 / MinIO / R2 / TOS 原理、CORS、沙盒 CSP 与排障见 [进阶配置指南 › 对象存储](ADVANCED_FEATURES.md#一对象存储与云盘s3--minio--rustfs--r2--tos) |
| **FRP 端口预览（`--profile previews`）** | `AA_PREVIEW_ENABLED=true`、`AA_PREVIEW_DOMAIN`、`AA_PREVIEW_FRP_SERVER_ADDR`、`AA_PREVIEW_FRP_PLUGIN_SECRET`、`AA_PREVIEW_TLS_ASK_SECRET`、`frps.toml` | 独立泛域名隔离、鉴权原理、通配符证书续签与排障见 [进阶配置指南 › FRP 端口预览](ADVANCED_FEATURES.md#二frp-本机端口预览--profile-previews) 与 [`PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md) |
| **离线通知与推送** | `AA_WEB_PUSH_VAPID_*`、`AA_IOS_PUSH_PROVIDER`、`AA_JPUSH_*`、`AA_APNS_*` | Web Push 密钥生成、移动端官方包 vs 自编译包推送边界、加密无内容提醒与排障见 [进阶配置指南 › 离线通知与推送](ADVANCED_FEATURES.md#三离线通知与推送web-push--jpush--apple-apns) |
| **Tokens Anywhere 复用** | `AA_TOKENS_URL`、`AA_TOKENS_URLS`、`AA_TOKENS_CLIENT_ID`、`AA_TOKENS_CLIENT_SECRET`、`AA_TOKENS_ENCRYPTION_SECRET` | 可选，用于模型网关一键接入 Tokens Anywhere |
| **多节点高可用集群** | [`docker/v3/compose.cluster.yml`](v3/compose.cluster.yml)、`AA_CONTROL_WORKERS`、`AA_ROUTER_CLUSTER_KEY` | 支持 3 节点多 Worker 与 Router 集群路由，按 `nodes × workers × (pool + overflow) < max_connections` 分配连接池 |
<!-- /aa:block -->

<!-- aa:block id="docker-readme.ops-and-local" -->
---

## 升级、备份与排障

### 升级步骤
1. **备份数据**：先备份 `.env` 与 PostgreSQL 数据库：
   ```bash
   docker compose exec -T postgres pg_dump -U aa aa > aa-backup-$(date +%F).sql
   ```
2. **拉取更新并重启**：
   ```bash
   git pull
   docker compose pull
   docker compose up -d --build
   ```
   内置 `migrate` 服务会在 `control` 启动前自动运行 `alembic upgrade head`（v3 迁移严格遵循 Expand-First，向后兼容）。更多版本升级说明见 [升级与迁移指南](../docs/upgrading.md)。

### 常见问题排查
- **Caddy 无法签发证书**：确认域名的 A/AAAA 记录已指向本机公网 IP，且云安全组与本机防火墙已放行 `80/tcp` 与 `443/tcp`。
- **设备无法连接 `wss://<AA_DOMAIN>/mesh`**：检查 `MESHCALL_ROUTER_AUTH` 的密码哈希是否由同一个 `AA_ROUTER_PASSWORD` 生成，以及反代层是否透传 WebSocket Upgrade 头。
- **启用 `--profile previews` 启动或签发证书失败**：确认已从 `frps.toml.example` 复制出 `frps.toml`，且 `.env` 中的 `AA_PREVIEW_FRP_PLUGIN_SECRET` 与 `AA_PREVIEW_TLS_ASK_SECRET` 均非空（两者均默认 fail-closed）。

---

## 本地开发用基础设施（Postgres + Redis）

供开发者在本地运行 `server-v3` 开发服务器与 `pytest` 使用（仅监听 `127.0.0.1`：`55432` / `56379`）：

```bash
docker compose -f docker/docker-compose.local.yml up -d postgres redis
```

更多后端接口、环境变量与协议说明见 [Server v3 文档](../server-v3/README.md)、[环境变量与端口总表](../docs/zh-CN/env-and-ports.md) 与 [Orches 与 MCP 参考](../docs/zh-CN/orches-and-mcp.md)。
<!-- /aa:block -->
