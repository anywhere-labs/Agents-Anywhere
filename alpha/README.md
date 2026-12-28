# Agents Anywhere Alpha (`alpha/`)

> **测试环境声明**：Agents Anywhere Alpha 仅供功能尝鲜与快速迭代测试，**不承诺稳定性、可用性或数据持久性**，服务端与客户端随时可能更新或重置。生产与日常主力使用请保持 Stable / Beta 主线。

`alpha/` 是 Agents Anywhere v3 的全栈并行实验区，在应用包名、本机数据目录（`~/.agents-anywhere-alpha`）、本地 MCP 端口（`18941`）、局域网直连端口（`17430` / `_agents-anywhere-alpha._tcp.local`）以及 URL Scheme 上与正式版完全隔离，可与正式版在同一台电脑和手机上并行安装与运行。

面向编码 Agent 的详细约束见 [alpha/AGENTS.md](AGENTS.md)。

---

## 1. 本地并存开发启动

在仓库根目录直接运行统一启动脚本 `scripts/alpha-dev.mjs`（零外部依赖，需要 Node ≥ 22）：

```bash
# 查看全部支持目标与默认隔离配置
node scripts/alpha-dev.mjs --help

# 并存启动各端（不会影响同机正式版数据目录与端口）
node scripts/alpha-dev.mjs connector          # ~/.agents-anywhere-alpha/connector-v3 · MCP :18941
node scripts/alpha-dev.mjs desktop            # dev.agentsanywhere.desktop.v3.alpha
node scripts/alpha-dev.mjs web                # http://127.0.0.1:3001
node scripts/alpha-dev.mjs server             # http://127.0.0.1:18081 (AA_CONTROL_CHANNEL=alpha)
node scripts/alpha-dev.mjs orches status      # Go 原生 orches-alpha
node scripts/alpha-dev.mjs android [device]   # 构建并安装 dev.agentsanywhere.v3.alpha
node scripts/alpha-dev.mjs ios [simulator-id] # 构建并安装 com.agentsanywhere.app.alpha
```

---

## 2. 部署 `alpha.agents-anywhere.com`

`alpha/docker/` 提供完整的隔离 Docker Compose 栈（`COMPOSE_PROJECT_NAME=agents-anywhere-v3-alpha`）：

```bash
cd alpha/docker
cp .env.alpha.example .env
# 编辑 .env：填写 POSTGRES_PASSWORD、AA_CONTROL_SECRET、AA_ROUTER_PASSWORD、MESHCALL_ROUTER_AUTH 等配置

# 推荐：拉取 GHCR 预构建 :alpha 镜像（由 GitHub Actions `Alpha Release` 构建推送，无服务器编译 OOM 风险）
./deploy-alpha.sh --pull

# 或者：在本机逐个串行编译部署（router -> control -> web）
./deploy-alpha.sh --build

# 启用内置对象存储（云盘）或端口预览时附带 profile
./deploy-alpha.sh --pull --profile drive --profile previews --wildcard-tls
```

> **与正式版同机共宿（可选）**：若 Alpha 与 Stable 共享同一台主机，请在 `alpha/docker/.env` 中修改 `AA_HTTP_PORT`（如 `8088`）、`AA_HTTPS_PORT`（如 `8443`）与 `AA_PREVIEW_FRP_PORT`（如 `7001`，同步将 `AA_PREVIEW_FRP_SERVER_ADDR` 设为 `alpha.agents-anywhere.com:7001`），并在外层反代将 `alpha.agents-anywhere.com` 转发到对应端口。

---

## 3. 外部集成配置清单（OIDC / APNs / JPush）

为 `alpha.agents-anywhere.com` 启用统一账号登录与移动端推送时，需在对应平台登记 Alpha 独立标识：

- **OIDC / 登录回调白名单**：
  - Web：`https://alpha.agents-anywhere.com/auth/oidc/callback`
  - Desktop Alpha：`dev.agentsanywhere.desktop.v3.alpha://auth/oidc/callback`
  - Mobile Alpha（iOS & Android）：`agents-anywhere-alpha://auth/callback`
  - Tokens Anywhere（如启用）：`https://alpha.agents-anywhere.com/oauth/tokens/callback`、`dev.agentsanywhere.desktop.v3.alpha://oauth/tokens/callback`
- **Apple APNs（iOS Alpha）**：
  - Bundle ID：`com.agentsanywhere.app.alpha`（App Group：`group.com.agentsanywhere.app.alpha`）
  - Notification Service Extension：`com.agentsanywhere.app.alpha.NotificationServiceExtension`
  - Live Activity Extension：`com.agentsanywhere.app.alpha.LiveActivityExtension`
  - 在 `alpha/docker/.env` 中配置 `AA_APNS_BUNDLE_ID=com.agentsanywhere.app.alpha`（本地真机调试用 `AA_APNS_ENVIRONMENT=sandbox`，TestFlight/Ad-Hoc 用 `production`）。
- **JPush（Android Alpha & 可选 iOS Alpha）**：
  - 在极光控制台新建独立的 Alpha 应用，Android 包名填 `dev.agentsanywhere.v3.alpha`，并在 `alpha/docker/.env` 填入对应的 `AA_JPUSH_APP_KEY` / `AA_JPUSH_MASTER_SECRET`（打包 APK 时通过环境变量 `AA_JPUSH_APP_KEY` 注入）。

---

## 4. 贡献者与维护者同步命令

- **外部贡献者**：直接向 `alpha/**` 发起 PR（CI 会运行 `Alpha PR Gate` 与 `Alpha CI` 检查）。
- **维护者双向同步**：
  ```bash
  node scripts/alpha-sync.mjs status                  # 查看 Alpha 与 Stable 差异
  node scripts/alpha-sync.mjs diff --module web       # 查看具体文件差异
  node scripts/alpha-sync.mjs diff --module orches-skill  # 查看官方 Skill 两份原文的差异
  node scripts/alpha-sync.mjs promote --dry-run       # 预演 Alpha -> Stable 合入
  node scripts/alpha-sync.mjs promote --module web    # 正式晋升指定模块至 Stable
  node scripts/alpha-sync.mjs pull                    # 将 Stable 最新变更同步到 Alpha
  node scripts/alpha-sync.mjs check                   # 校验双端通道身份零泄漏
  ```
