# Docker 部署（Agents Anywhere v3）

v3 生产与自托管模板位于 [`docker/v3/`](v3/)，单域名一键启动 **Caddy（自动 HTTPS）+ `web-v3` + `server-v3` + `meshcall-router` + PostgreSQL 17 + Redis 8**，并支持按需开启内置云盘与端口预览。

> 历史 v2 Docker 文件（`Dockerfile`、`Dockerfile.dev`、`docker-compose.postgres.yml`、`docker-compose.8cpu.yml` 等）已归档至 [`_deprecated/v2/docker/`](../_deprecated/v2/docker/)。本地开发测试用数据库 [`docker/docker-compose.local.yml`](docker-compose.local.yml) 保留于此目录供 `server-v3` 开发与测试使用。

## 快速开始（单机部署）

```bash
cd docker/v3
cp .env.example .env
# 编辑 .env：至少填写 AA_DOMAIN、POSTGRES_PASSWORD、AA_CONTROL_SECRET、AA_ROUTER_PASSWORD 与 MESHCALL_ROUTER_AUTH

# 启动核心服务（Caddy + Web + Control + Router + Postgres + Redis）
docker compose up -d

# 可选：同时启用内置 S3 兼容云盘（RustFS）与带鉴权端口预览（frps）
# 启用 previews 时必须配置非空的 AA_PREVIEW_FRP_PLUGIN_SECRET
docker compose --profile drive --profile previews up -d
```

- **预构建多架构镜像（`linux/amd64` + `linux/arm64`）**：
  - `ghcr.io/anywhere-labs/aa-control`
  - `ghcr.io/anywhere-labs/aa-web`
  - `ghcr.io/anywhere-labs/aa-router`
- **健康检查**：`curl -sf https://<AA_DOMAIN>/api/control/healthz` 应返回 HTTP 200 JSON。
- **首个管理员初始化（`local` 认证模式）**：空库首次启动时，`control` 容器日志会输出一次性的 bootstrap setup token（也可在 `.env` 预设 `AA_CONTROL_SETUP_TOKEN`），打开 Web 即可创建首位管理员账号。

## 关键配置与可选 Profile

完整环境变量清单见 [`docker/v3/.env.example`](v3/.env.example)：

| 场景 | 关键环境变量 / 文件 | 说明 |
| --- | --- | --- |
| **账号认证** | `AA_CONTROL_AUTH_MODE=local \| oidc`、`AA_CONTROL_REGISTRATION_OPEN` | 默认 `local`（邮箱密码）；`oidc` 模式需配置 `AA_CONTROL_OIDC_*` |
| **云盘（`--profile drive`）** | `AA_S3_ENDPOINT`、`AA_S3_PUBLIC_ENDPOINT`、`AA_S3_BUCKET`、`AA_S3_ACCESS_KEY_ID`、`AA_S3_SECRET_ACCESS_KEY` | 可用内置 RustFS，也可接外部 S3 / R2 / TOS；[`docker/v3/Caddyfile`](v3/Caddyfile) 已含 `/d/*` 云盘公开短链反代 |
| **端口预览（`--profile previews`）** | `AA_PREVIEW_ENABLED=true`、`AA_PREVIEW_DOMAIN`、`AA_PREVIEW_FRP_SERVER_ADDR`、`AA_PREVIEW_FRP_PLUGIN_SECRET` | 需为 `*.AA_PREVIEW_DOMAIN` 配置泛解析并开放 TCP `7000`；泛域名证书自动续期见 [`PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md) |
| **移动与网页推送** | `AA_WEB_PUSH_VAPID_*`、`AA_IOS_PUSH_PROVIDER`、`AA_JPUSH_*`、`AA_APNS_*` | 支持 Web Push、极光推送（Android + iOS）及可选 iOS 直连 APNs（含灵动岛后台更新，详见 [`docs/v3/release-cicd.md`](../docs/v3/release-cicd.md)） |
| **Tokens Anywhere 复用** | `AA_TOKENS_URL`、`AA_TOKENS_URLS`、`AA_TOKENS_CLIENT_ID`、`AA_TOKENS_CLIENT_SECRET`、`AA_TOKENS_ENCRYPTION_SECRET` | 可选，用于模型网关一键接入 Tokens Anywhere |
| **多节点高可用集群** | [`docker/v3/compose.cluster.yml`](v3/compose.cluster.yml)、`AA_CONTROL_WORKERS`、`AA_ROUTER_CLUSTER_KEY` | 支持 3 节点多 Worker 与 Router 集群路由，按 `nodes × workers × (pool + overflow) < max_connections` 分配连接池 |

## 升级与维护

1. 升级前备份 `.env` 与 PostgreSQL 数据库。
2. `docker compose pull && docker compose up -d`（内置 `migrate` 服务会在 `control` 启动前自动运行 `alembic upgrade head`，且 v3 迁移严格遵循 Expand-First）。
3. 详细升级须知与回滚说明见 [升级与迁移指南](../docs/upgrading.md)。

## 本地开发用基础设施（Postgres + Redis）

供本地运行 `server-v3` 开发服务器与 `pytest` 使用（仅监听 `127.0.0.1`：`55432` / `56379`）：

```bash
docker compose -f docker/docker-compose.local.yml up -d postgres redis
```
