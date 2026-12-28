# Agents Anywhere Alpha (`alpha/`) — Agent 工作指南

> **默认开发主工作区（Alpha-First）**：本仓库所有日常功能开发、Bug 修复与本地验证**默认一律在 `alpha/` 内进行**；只有在准备发布或合入 Stable 之前，才通过 `node scripts/alpha-sync.mjs promote` 同步到 `alpha/` 之外。`alpha/` 面向 [`https://alpha.agents-anywhere.com`](https://alpha.agents-anywhere.com)，不承诺稳定性、可用性或数据持久性；所有 Alpha 端在包名、数据目录、端口、mDNS 与 URL Scheme 上均与 Stable/Beta 彻底隔离，可在同一台电脑与手机上 100% 并存运行。

本文件写给在 `alpha/` 目录下工作的编码 Agent 与外部贡献者。人类快速上手指南见 [alpha/README.md](README.md)；主线规范见根目录 [AGENTS.md](../AGENTS.md)。

---

## 硬性红线（Coding Agent 必读）

1. **严禁越界修改 Stable 目录**：
   - 在执行 Alpha 任务或提交外部/社区 PR 时，**只能编辑 `alpha/**` 下的文件**，严禁改动根目录的 `connector-v3/`、`server-v3/`、`web-v3/`、`desktop-v3/`、`ios-v3/`、`android-v3/`、`orches-cli/`、`contracts/` 或 `docker/v3/`。
   - CI 门禁 [`.github/workflows/alpha-pr-gate.yml`](../.github/workflows/alpha-pr-gate.yml)（**Alpha PR Gate**）会强制拦截所有非仓库成员触及 `alpha/**` 之外路径的 PR。
2. **严禁在业务逻辑中硬编码 Alpha 身份常量**：
   - 禁止在业务源码或测试中硬编码 `com.agentsanywhere.app.alpha`、`dev.agentsanywhere.v3.alpha`、`dev.agentsanywhere.desktop.v3.alpha`、`alpha.agents-anywhere.com`、`.agents-anywhere-alpha`、`18941`、`17430` 或 `agents-anywhere-alpha` 等字面量。
   - **始终从各端单一通道身份文件中读取**：
     - Connector：`alpha/connector-alpha/src/common/channel.ts`（`DEFAULT_APP_CHANNEL`、`getChannelProfile()`、`resolveChannel()`）
     - Server：`alpha/server-alpha/aa_control/core/channel.py`（`DEFAULT_SERVER_CHANNEL`、`resolve_server_channel()`）
     - Web：`alpha/web-alpha/lib/channel.ts`（`DEFAULT_WEB_CHANNEL`、`resolveAppChannel()`、`resolveDefaultCloudServerUrl()`、`resolveDesktopDeepLinkScheme()`）
     - Desktop：`alpha/desktop-alpha/src/main/channel.ts`（`DEFAULT_DESKTOP_CHANNEL`、`getDesktopChannelProfile()`、`resolveDesktopChannel()`）
     - iOS：`alpha/ios-alpha/Config/Channel.xcconfig`（运行时通过 `AppChannelConfig` 读取）
     - Android：`alpha/android-alpha/channel.properties`（运行时通过 `BuildConfig.AA_*` / `AppChannelConfig` 读取）
     - Orches CLI：已单轨收敛至 TypeScript（`alpha/connector-alpha/src/cli/orches-cli.ts` + Desktop 打包共享标准 Node；`alpha/orches-cli-alpha/` 已退役）
   - 保持 `alpha/*-alpha/` 与 Stable 主线 99.5%+ 字节级一致，维护者才能在验证通过后用 `node scripts/alpha-sync.mjs promote` 无冲突合并进 Stable。
3. **测试必须兼容双通道默认行为**：
   - 编写新测试时，默认行为断言应读取 `DEFAULT_*_CHANNEL` / `getChannelProfile(...)`，或显式传入 `{ channel: "release" }` / `{ channel: "alpha" }`，避免 promote 回 Stable 时因默认通道不同而挂测。
   - 不要提交任何 lockfile（`yarn.lock`、`uv.lock`、`package-lock.json`）或构建产物（`node_modules/`、`.venv/`、`dist/`、`build/`、`Vendor/`、`web-embed/`、`local.properties`）。

---

## 目录映射

| Alpha 目录 | 对应 Stable 目录 | 受保护的身份文件（禁止反向覆写） |
| --- | --- | --- |
| `alpha/connector-alpha/` | `connector-v3/` | `src/common/channel.ts`, `package.json` |
| `alpha/server-alpha/` | `server-v3/` | `aa_control/core/channel.py` |
| `alpha/web-alpha/` | `web-v3/` | `lib/channel.ts`, `package.json` |
| `alpha/desktop-alpha/` | `desktop-v3/` | `src/main/channel.ts`, `package.json`, `config.json` |
| `alpha/ios-alpha/` | `ios-v3/` | `Config/Channel.xcconfig` |
| `alpha/android-alpha/` | `android-v3/` | `channel.properties` |
| `alpha/codex-bridge-alpha/` | `codex-bridge/` | （无） |
| `alpha/contracts/` | `contracts/` | （无） |
| `alpha/skills/agents-anywhere/` | `skills/agents-anywhere/` | 仅同步 `SKILL.md` 和 `references/tools.md` |
| `alpha/vendor/aap/` | `vendor/aap/`（独立 Submodule） | 各自独立锁 `anywhere-agent-protocol` commit SHA（绝不跨目录拷贝；由 `node scripts/build-aap.mjs alpha` 构建） |
| `alpha/docker/` | （Alpha 独占） | 面向 `alpha.agents-anywhere.com` 的 Compose / Caddy / 部署脚本 |
| `alpha/.alpha-sync-manifest.json` | （Alpha 独占） | 三方合并基线清单（仅由 `scripts/alpha-sync.mjs` 维护） |

---

## Alpha 通道隔离规格表（与 Stable 100% 并存）

| 维度 | Stable / Beta (`release`) | Alpha (`alpha`) |
| --- | --- | --- |
| 通道标识 | `release` | `alpha` |
| 默认云端控制面 | `https://v3.agents-anywhere.com/api/control` | `https://alpha.agents-anywhere.com/api/control` |
| 应用显示名称 | `Agents Anywhere` | `Agents Anywhere Alpha` |
| 本机数据根目录 | `~/.agents-anywhere/` | `~/.agents-anywhere-alpha/` |
| Connector 数据目录 | `~/.agents-anywhere/connector-v3` | `~/.agents-anywhere-alpha/connector-v3` |
| 本地回环 MCP 端口 | `18940` | `18941` |
| 局域网直连（LAN）端口 | `17420` | `17430` |
| 局域网 mDNS 服务类型 | `_agents-anywhere._tcp.local` | `_agents-anywhere-alpha._tcp.local` |
| Desktop `appId` / Deep Link Scheme | `dev.agentsanywhere.desktop.v3` | `dev.agentsanywhere.desktop.v3.alpha` |
| Desktop Linux 可执行文件名 | `agents-anywhere` | `agents-anywhere-alpha` |
| CLI PATH 命令名 | `orches` / `anywhere-cli` | `orches-alpha` / `anywhere-cli-alpha` |
| iOS Bundle ID / App Group | `com.agentsanywhere.app` / `group.com.agentsanywhere.app` | `com.agentsanywhere.app.alpha` / `group.com.agentsanywhere.app.alpha` |
| Android Application ID / FileProvider | `dev.agentsanywhere.v3` | `dev.agentsanywhere.v3.alpha` |
| 移动端 URL Scheme | `agents-anywhere://` | `agents-anywhere-alpha://` |
| Android JPush Channel | `developer-default` | `alpha` |
| 本地开发默认端口（`alpha-dev.mjs`） | Web `3000` / Server `8080` | Web `3001` / Server `18081` |
| Docker Compose 项目名 | `agents-anywhere-v3` | `agents-anywhere-v3-alpha` |
| GHCR 镜像标签 | `:latest` / `:beta` / `:v3.x.y` | 仅 `:alpha` / `:alpha-<sha>`（绝不覆盖 `:latest` 或 `:beta`） |

---

## 一键本地开发与各端 Headless 验证命令

### 1. 一键本地并存启动（`scripts/alpha-dev.mjs`）

所有启动命令都会自动隔离 `AA_CHANNEL=alpha`、数据目录、端口与包名，不影响同机正在运行的 Stable 客户端或 Connector：

```bash
node scripts/alpha-dev.mjs connector          # 启动 Alpha Connector（~/.agents-anywhere-alpha/connector-v3，MCP 18941）
node scripts/alpha-dev.mjs desktop            # 启动 Alpha Desktop（自动绑定 alpha/web-alpha 与 alpha/connector-alpha）
node scripts/alpha-dev.mjs web                # 启动 Alpha Web（http://127.0.0.1:3001，默认连 alpha.agents-anywhere.com）
node scripts/alpha-dev.mjs server             # 启动 Alpha Server（http://127.0.0.1:18081，AA_CONTROL_CHANNEL=alpha）
node scripts/alpha-dev.mjs orches status      # 以 Alpha 通道运行 TS Orches CLI（基于标准 Node）
node scripts/alpha-dev.mjs android [device]   # 构建并安装 dev.agentsanywhere.v3.alpha Debug APK
node scripts/alpha-dev.mjs ios [simulator-id] # 构建并安装 com.agentsanywhere.app.alpha 到 iOS 模拟器
```

### 2. 各端 Headless 验证命令（与 `.github/workflows/alpha-ci.yml` 对齐）

- **通道身份与同步清单守卫**（每次改动必跑）：
  ```bash
  node scripts/alpha-sync.mjs check
  node --test scripts/alpha-sync.test.mjs
  ```
- **Connector Alpha**（含唯一 TS Orches CLI；先确保 `alpha/vendor/aap` Submodule 已初始化并构建）：
  ```bash
  node scripts/build-aap.mjs alpha
  cd alpha/connector-alpha && corepack yarn install && corepack yarn check && corepack yarn build
  ```
- **Desktop Alpha**（需先在 `alpha/connector-alpha` 执行 `corepack yarn build`）：
  ```bash
  cd alpha/desktop-alpha && corepack yarn install && corepack yarn check
  ```
- **Server Alpha**（需要本地一次性测试 Postgres/Redis，见 `docker/docker-compose.local.yml`）：
  ```bash
  cd alpha/server-alpha \
    && uv run ruff check aa_control migrations scripts tests \
    && MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check \
    && AA_CONTROL_TEST_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere_test \
       AA_CONTROL_TEST_REDIS_URL=redis://127.0.0.1:56379/11 \
       MESHCALL_STRICT=1 uv run pytest -q
  ```
- **Web Alpha**：
  ```bash
  cd alpha/web-alpha && corepack yarn install && corepack yarn test && corepack yarn typecheck && corepack yarn contracts:check && corepack yarn changelog:check
  ```
- **iOS Alpha**：
  ```bash
  ./alpha/ios-alpha/scripts/bootstrap.sh --clone
  ./alpha/ios-alpha/scripts/sync-contracts.sh --check
  cd alpha/ios-alpha/Packages/AAClientCore && swift test
  ```
- **Android Alpha**：
  ```bash
  cd alpha/android-alpha && ./gradlew :ui-kit:testDebugUnitTest :core:test :app:testDebugUnitTest :app:assembleDebug
  ```

---

## 维护者双向同步与合入主线工作流（`scripts/alpha-sync.mjs`）

仅由仓库维护者在验证 Alpha 改动稳定后执行，支持真正的三方合并（基于 `alpha/.alpha-sync-manifest.json` 记录的 Git Blob 基线与 `git merge-file`），并自动跳过受保护的身份文件：

```bash
# 查看 Stable 与 Alpha 之间的文件分歧（alpha-only / stable-only / both-modified）
node scripts/alpha-sync.mjs status
node scripts/alpha-sync.mjs diff --module web

# 预演将 Alpha 改动晋升到 Stable（不写磁盘）
node scripts/alpha-sync.mjs promote --dry-run

# 按模块或按文件将已验证的 Alpha 改动晋升到 Stable
node scripts/alpha-sync.mjs promote --module web
node scripts/alpha-sync.mjs promote --module connector --file src/services/device-service.ts

# 将 Stable 主线最新改动拉回 Alpha（保持 Alpha 同步不漂移）
node scripts/alpha-sync.mjs pull
node scripts/alpha-sync.mjs pull --module server

# 同步后务必校验身份零泄漏（Stable 不含任何 Alpha 标识，Alpha 标识完整）
node scripts/alpha-sync.mjs check
```

> 若遇到真实三方冲突，脚本会以退出码 `2` 终止并写入标准 Git 冲突标记（同时不提前更新冲突文件的清单基线）；手动解决冲突并跑通双端测试后再重新执行 `check` / `status`。

### Orches Skill

日常修改 `alpha/skills/agents-anywhere/` 中的两份原文。在仓库根目录运行以下命令，连同生成的 Connector 和 Web 文件一起提交。

```bash
node alpha/connector-alpha/scripts/sync-orches-skill.mjs generate
node alpha/connector-alpha/scripts/sync-orches-skill.mjs check
node scripts/alpha-sync.mjs promote --module orches-skill --dry-run
```

全量同步会同时处理原文和内嵌文本。`--module orches-skill` 只同步原文。若只同步这个模块，请核对目标通道的原文，再在目标通道重新生成并校验内嵌文本。

Stable 运行 `node connector-v3/scripts/sync-orches-skill.mjs check`。如果仍保留 Go CLI，它的内嵌资源由 Stable 单独生成。检查发现差异时，核对原文后运行 `node connector-v3/scripts/sync-orches-skill.mjs generate`，再执行检查。

首次基线取自 `1b4972492^` 中的 Stable 原文，两个 Git blob 均与当时清单的 `base_commit` 一致。此后沿用清单中的逐文件基线。若双方都有改动且无法验证基线，先核对 Git 历史再处理冲突。

---

## Alpha 服务端部署与快速更新（`alpha.agents-anywhere.com`）

部署配置位于 `alpha/docker/`，默认使用保守内存配额（`AA_CONTROL_WORKERS=1`，DB 连接池 `5+5`）以适配小规格测试机，并默认拉取由 `.github/workflows/alpha-release.yml` 推送的预构建 `:alpha` 多架构镜像：

```bash
# 首次初始化（复制并填写真实密钥）
cp alpha/docker/.env.alpha.example alpha/docker/.env

# 方式一（推荐）：拉取 GHCR 预构建 :alpha 镜像，零本机编译内存峰值
./alpha/docker/deploy-alpha.sh --pull

# 方式二：在测试机本地逐个串行编译（router -> control -> web，避免并发 OOM）
./alpha/docker/deploy-alpha.sh --build
```

脚本会在滚动替换 `control` 与 `web` 之前先在一次性容器中执行 `alembic upgrade head`，完成后自动校验 `/healthz` 返回 `"ok": true` 且 `"channel": "alpha"`。
