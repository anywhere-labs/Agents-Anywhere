# Agents Anywhere 部署与使用教程（自托管）

本教程基于本仓库 main 分支的**实际验证结果**撰写：所有命令都在构建机
（macOS，Docker 29）上执行并通过。两种角色：**部署者**（在服务器上跑
Server）和**使用者**（在自己的开发机上跑 Connector）。

---

## 第一部分：产物构建（部署者，在构建机上）

前置：Node 22+（`corepack enable`）、Docker、uv；构建 Desktop 需 macOS，
Android 需 JDK 17。直连 GitHub 不可达的网络加 `--proxy http://代理:端口`。

```bash
./scripts/build-release.sh                    # 全平台
./scripts/build-release.sh --skip-desktop     # 只要服务器+connector
./scripts/build-release.sh --proxy http://127.0.0.1:7897
```

产出（`dist/`）：

| 文件 | 用途 |
|---|---|
| `server/agents-anywhere-server-2.2.0.tar.gz`（293M） | Server Docker 镜像，`docker load` 即用 |
| `server/agents-anywhere-deploy-bundle-2.2.0.tar.gz` | compose 文件 + `.env` 模板 |
| `web/agents-anywhere-web-static-2.2.0.tar.gz`（8M） | Web 前端静态文件（镜像内已内置，此包供自定义托管） |
| `connector/agents-anywhere-connector-2.2.0-<平台>.tar.gz` | Connector 便携包（含 venv） |
| `desktop/Agents Anywhere-2.2.0-universal.dmg` | 桌面客户端（无签名，首次启动需右键打开） |
| `android/*.apk` | 安卓客户端（需 JDK 17 构建） |

---

## 第二部分：服务端部署（部署者，在服务器上）

### 2.1 上传与加载

把 `agents-anywhere-server-2.2.0.tar.gz` 和
`agents-anywhere-deploy-bundle-2.2.0.tar.gz` 传到服务器，然后：

```bash
mkdir -p /opt/agents-anywhere && cd /opt/agents-anywhere
tar -xzf agents-anywhere-deploy-bundle-2.2.0.tar.gz
docker load -i agents-anywhere-server-2.2.0.tar.gz
# → Loaded image: agents-anywhere-server:postgres
```

### 2.2 配置（两个必填项）

```bash
cp .env.template .env
chmod 600 .env
```

编辑 `.env`，**两个值必须替换**（Server 启动时会拒绝默认值/空值）：

```ini
AGENT_SERVER_SECRET=<openssl rand -hex 32 的输出>
POSTGRES_PASSWORD=<你自己的强口令>
# 服务器走 HTTPS 反代或用域名访问时必填（OAuth 回调/分享链接用）：
AGENT_SERVER_PUBLIC_ORIGIN=https://your-domain.com
```

### 2.3 启动

```bash
docker compose --env-file .env up -d
docker compose ps          # 三个容器应全部 healthy/running
```

首次启动会自动执行数据库迁移（当前 schema `v2_48`）。
验证：`curl http://127.0.0.1:5174/api/v2/health` 返回
`{"status":"ok",...}`。

### 2.4 创建管理员（只在首次）

```bash
docker logs agents-anywhere-server-next-1 2>&1 | grep setup-token
# 记下 setup-token: xxxxx（15 分钟有效）
```

浏览器打开 `http://服务器IP:5174` → 引导页填邮箱/密码 + 这个 token →
**第一个注册的用户自动成为管理员**，注册通道随即关闭。
（后续用户由管理员在 设置→用户管理 里创建，或打开注册开关。）

### 2.5 上线必做（公网部署）

1. **HTTPS 反代**（Nginx/Caddy），并把 `AGENT_SERVER_PUBLIC_ORIGIN`
   指向对外域名；限流已在应用层内置，反代再加
   `client_max_body_size 120m`（附件 25M×5 + 余量）。
2. **端口**：compose 只对外发布 5174；Postgres/Redis 都在内部网络，
   不要额外 `-p` 暴露它们。
3. **备份**：`docker exec agents-anywhere-postgres-next-1 \
   pg_dump -U agents_anywhere agents_anywhere | gzip > backup.sql.gz`
   （cron 每日一次）。
4. **升级**：加载新镜像 tar 后 `docker compose --env-file .env up -d`，
   迁移自动执行；先备份再升级。

### 2.6 给使用者开账号

管理员登录 Web → 侧边栏「管理」→「用户」→ 新建用户（邮箱 + 初始密码）。
使用者拿到：**服务器地址 + 邮箱 + 密码**。

---

## 第三部分：Connector 安装与对接（使用者，在自己开发机上）

Connector 是跑在你开发机上的常驻进程：它把本机的 Claude Code / Codex /
DSH 会话同步到 Server，并接受你在手机/Web 上下达的操作。

### 3.1 安装（两种方式任选）

**方式 A：便携包（推荐，离线可用）**

把 `agents-anywhere-connector-2.2.0-<平台>.tar.gz` 拷到开发机：

```bash
mkdir -p ~/.local/lib && cd ~/.local/lib
tar -xzf agents-anywhere-connector-2.2.0-darwin-aarch64.tar.gz
```

包内自带 Python 虚拟环境；若目标机与构建机平台不同，先
`cd connector && uv sync` 重建 venv（需要 uv 和 Python 3.12+）。

**方式 B：从源码（本仓库 clone 后）**

```bash
cd connector && uv sync
```

### 3.2 配置（三样东西都来自部署者）

登录 Web（`http://服务器IP:5174`）→ 侧边栏设备区 →「添加设备」
（无设备时显示「当前没有在线设备」卡片）→ 创建后得到
`connectorId`（`conn_` 开头）和 `connectorToken`（`cxt_` 开头），然后：

```bash
cd ~/.local/lib/connector     # 或源码目录
./run.sh                      # 首次运行会提示缺少配置；改用下面命令
```

实际配置命令（第一次）：

```bash
uv run --no-sync anywhere-cli configure \
  --server-url https://your-domain.com \
  --connector-id conn_xxxxxxxx \
  --connector-token cxt_xxxxxxxxxxxxxxxx
```

配置写入 `~/.agents-anywhere/connector.json`（0600 权限，含长期凭据，
**不要放进云同步目录**）。

### 3.3 启动与常驻

```bash
./run.sh
# 日志出现 "connector startup complete; runtime sync started" 即成功
```

前台验证可用；长期使用建议挂到 launchd / systemd。systemd 示例
（`~/.config/systemd/user/agents-connector.service`）：

```ini
[Unit]
Description=Agents Anywhere Connector
After=network-online.target

[Service]
ExecStart=%h/.local/lib/connector/connector/.venv/bin/anywhere-cli start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`systemctl --user enable --now agents-connector`。

### 3.4 验证会话已接入

Connector 启动后自动发现本机 Runtime 并**同步历史会话**（每 30 秒增量）。
打开 Web → 设备页：Connector 显示 online；会话列表出现你本机的
Claude Code / Codex / DSH 会话（含完整历史）。

- **Claude Code**：装了 `claude` CLI 即自动发现，无需配置
- **Codex**：装了 `codex` CLI 即自动发现
- **DSH**：需在 DSH 里安装/启用 Agents Anywhere 插件
  （DeepSeek 官方 Harness：「插件」页装 `@agents-anywhere/dsh-bridge-next`）

### 3.5 日常使用

之后你在任何设备（Web/桌面/手机）上都能：查看与继续本机会话、发送
消息与审批、开终端（输入直达本机 PTY）、浏览/编辑/下载工作区文件、
执行 shell 命令。Connector 离线时会自动重连；换服务器或轮换凭据用
`anywhere-cli configure` 重写配置即可。

> **一台机器一个 Connector**：同一用户身份在本机有运行租约（
> `~/.agents-anywhere/connector-runtime.json`），第二个实例会报
> 「Another Connector is running (PID …)」——先停掉旧的再启动。

### 3.6 安全须知（使用者必读）

- `connector.json` = 你开发机的钥匙：泄露即等同本机被控制。保持 0600、
  不进同步盘、不进 git。
- 用防火墙/Little Snitch 限制 `anywhere-cli` 的出站只允许你的
  Server 地址（防止任何文件外传到第三方）。
- 服务器管理员对你的会话内容有完整可见性——自托管=数据在自己手里，
  但也意味着**谁管 Server，谁能看**。

---

## 附录：故障排查

| 现象 | 处理 |
|---|---|
| Server 起不来，日志报 `AGENT_SERVER_SECRET is required` | `.env` 没配好，见 2.2 |
| 登录返回 429 | 登录限流（30 次/5 分钟/IP）触发，等窗口或换出口 IP；重试期间正常用户也会被暂时拦下 |
| Connector 日志 `invalid connector credential` | token 被轮换/撤销，Web 上重新生成后 `configure` 重写 |
| Connector 报 `Another Connector is running` | 同机已有一个实例持有运行租约（见 3.5），停掉旧的再启动 |
| Connector 在线但没有会话 | 检查本机是否装了 claude/codex CLI（`which claude`）；DSH 需插件 |
| Web 打开白屏 | 静态文件在镜像内 `/app/web-static`，确认用的是本次构建的镜像而非旧版 |
| 手机收不到推送 | 手机 App 登录同一 Server 即可；连接入口在「手机连接」页扫码 |
