# Agents Anywhere v3 升级与迁移指南

本文档面向自托管部署者和运维人员，说明 **Agents Anywhere v3** 的日常版本升级、数据库迁移与回滚边界，以及从历史 v2 过渡到 v3 的注意事项。

## 1. v3 的向后兼容与升级原则

- **数据库迁移严格 Expand-First（先扩后缩）**：`server-v3/migrations/versions/v3_N.py` 仅新增表或可空 / 带默认值的列，不破坏旧版控制面或旧版客户端的读写语义。
- **协议响应只增不改**：跨端 HTTP / SSE / MeshCall RPC 新增字段一律可选，桌面端、Web、Connector、iOS 与 Android 允许在相近次版本间平滑混跑，无需停服强制全端同时升级。
- **与历史 v2 完全隔离**：v3 使用独立的控制面数据库 schema（`v3_N`）、独立的本机数据目录（`~/.agents-anywhere/connector-v3`）与独立的 Docker Compose 编排（`docker/v3/`），部署 v3 **不会覆盖或破坏已有 v2 数据**。

## 2. Docker 自托管常规升级步骤

```bash
cd docker/v3

# 1. 备份当前 .env 与 PostgreSQL 数据库
cp .env ".env.bak.$(date +%Y%m%d%H%M%S)"
docker compose exec postgres pg_dump -U aa aa > "backup-$(date +%Y%m%d%H%M%S).sql"

# 2. 拉取最新代码与预构建多架构镜像（或从源码重建）
git pull origin main
docker compose pull

# 3. 核对 .env.example 是否有新增必填或推荐项（见下方重点清单）
diff -u .env.example .env || true

# 4. 启动更新（内置 migrate 会在 control 启动前自动执行 alembic upgrade head）
docker compose up -d
# 若启用了内置云盘与端口预览：
# docker compose --profile drive --profile previews up -d
```

若手动运行源码部署（非 Compose），在 `server-v3/` 下执行：

```bash
cd server-v3
uv sync
uv run alembic current
uv run alembic upgrade head
```

## 3. 近期 v3 升级须知检查清单

升级前请核对 [`docker/v3/.env.example`](../docker/v3/.env.example) 与 [`CHANGELOG.md`](../CHANGELOG.md) 中的「升级须知」：

- **云盘可撤销短下载链接（`v3_11`）**：需要执行 `v3_11` 迁移（新增 `drive_share_links` 表），并确认反向代理（见 [`docker/v3/Caddyfile`](../docker/v3/Caddyfile)）已将 `/d/*` 转发至 `control`，以便根路径短链 `https://<域名>/d/<短码>` 正常工作。
- **共享与协作通知偏好（`v3_10`）**：新增默认关闭的 `users.notify_shared_activity` 列，兼容旧客户端。
- **设备共享（`v3_9`）**：新增 `device_shares` 与 `device_share_invites` 表。
- **统一模型网关同步（`v3_7` / `v3_8`）**：新增 `user_model_providers` 表及多协议/模型目录列。
- **端口预览安全校验（`--profile previews`）**：启用端口预览时**必须配置非空的 `AA_PREVIEW_FRP_PLUGIN_SECRET`**，否则内部鉴权接口默认拒绝；反向代理信任网段通过 `AA_CONTROL_FORWARDED_ALLOW_IPS` 配置。
- **移动端离线推送与灵动岛**：v3 服务端已移除旧版 FCM，支持极光推送（`AA_JPUSH_*`，覆盖 Android 与 iOS）及可选 iOS 直连 APNs（`AA_APNS_*`，通过 `AA_IOS_PUSH_PROVIDER=auto|apns|jpush` 选择），详细配置见 [CI/CD 与 APNs 配置指南](v3/release-cicd.md)。

## 4. 升级后验收清单

1. `curl -sf https://<你的域名>/api/control/healthz` 返回 HTTP 200 JSON。
2. 已有工作电脑（Desktop / `anywhere-cli`）自动重连并显示在线，标准保护与端到端加密设备均能正常打开对话、浏览文件与终端。
3. 若启用云盘与端口预览，验证云盘上传、短下载链接 `/d/<code>` 下载与撤销，以及端口预览鉴权访问正常。
4. 客户端可按需更新至最新版本（Desktop 支持应用内自动更新及远程触发更新，CLI 运行 `npm install -g anywhere-cli`，移动端 iOS 当前请通过 TestFlight 安装 3.0 最新版、Android 通过应用内更新或最新 APK 覆盖安装）。

## 5. 回滚建议

升级前务必保留 PostgreSQL 备份与旧镜像标签（如 `:v3.0.0-beta.7`）。由于 v3 遵循 Expand-First 原则，一般仅需切回旧镜像标签即可平滑回退；若新版本已写入新表数据，先确认是否需要导出保留，再按需决定是否从升级前的数据库备份恢复。

## 6. 历史 v2 部署与旧版客户端升级说明

历史 v2.x 与早期原型代码（含旧版 Docker 模板与迁移脚本）已归档至 Git 标签 `archive/deprecated-final`，不再接收新功能或常规维护。仍在使用 v2 的自托管实例建议按 [Docker 部署指南](../docker/README.md) 独立部署全新的 v3 实例并切换客户端接入（v2 与 v3 之间不做历史 Timeline 数据库原地转换，工作电脑上的本地 Agent 历史对话会在接入 v3 后由 `connector-v3` 自动扫描发现）。

### 从 v2 桌面端 / 手机端升级到 3.0 常见问题

- **2026 年 12 月前注册的 v2 账号无法登录、点「忘记密码」收不到邮件**：3.0 启用了全新账号体系，旧版账号已停止互通，也不会发送重置密码邮件。请直接使用手机号验证码 / 第三方登录自动建新号，或使用邮箱重新注册。
- **手机扫 3.0 登录二维码报错或无响应**：
  - **v2 iOS**（包括当前 App Store 里的旧版）扫码会直接提示「这不是 Agents Anywhere 移动端登录二维码」；
  - **v2 Android** 扫码会请求已停用的 `/api/v2/` 接口，手机端报 404 / 请求失败，且电脑端毫无反应。
  - **解决方法**：在电脑端扫码弹窗点击 **下载最新版（3.0.0+）**，使用**手机系统自带相机**（不要在旧版 App 内扫）扫描下载二维码前往官网安装 3.0.0 及以上版本（iPhone / iPad 通过 **TestFlight** 安装，Android 直接安装最新 APK 覆盖升级），安装完成后点击 **我已下载** 再用新版 App 内的「扫码登录」扫描登录码。
- **系统相机扫登录码只显示一串文字 / 旧版 App 扫下载码提示无效**：登录二维码给 **3.0 App 内的「扫码登录」**使用，下载二维码给**手机自带相机**使用，切勿混扫。更多排查见应用内帮助中心 `/help/mobile#troubleshooting`。
