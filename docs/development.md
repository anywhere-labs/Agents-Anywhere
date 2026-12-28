# Agents Anywhere v3 开发指南

> 双语按块校对版开发指南（含全仓库源码地图与已知工程踩坑清单）请见 **[中文新版](zh-CN/development.md)** · **[English Version](en/development.md)**。本页保留作为兼容入口。

## 分支、环境与基本约定

- `main` 是 **Agents Anywhere v3** 主线；历史 v2.x 与早期原型代码已归档至 Git 标签 `archive/deprecated-final`，不参与当前构建与测试。
- 日常开发在 [Alpha](../alpha/AGENTS.md) 完成。一个独立目标从最新 `main` 建一个短期分支，命名格式为 `<type>/<domain>/<topic>`（如 `feat/conn+fe/oh-my-pi-support`、`fix/ios/lan-pairing`、`docs/all/v3-readme`）。domain 缩写：`fe`（Web）、`be`（Server）、`conn`（Connector）、`dsk`（Desktop）、`apk`（Android）、`ios`、`cli`（Orches CLI）、`docs`、`all`（分支名中 Connector 用 `conn` 而不是 `con`，因为 `con` 是 Windows 保留设备名，会导致本地建不出分支；提交信息作用域如 `fix(con):` 不受影响）。
- 工具链要求：**Node.js ≥ 22.5**（Corepack + Yarn 4）、**Python 3.12+**（`uv`）、**Go ≥ 1.24**、**Docker Compose**（本地 Postgres / Redis）、**Xcode 26+**（iOS）、**JDK 17 + Android SDK**（Android）。
- 仓库根目录没有统一构建命令，每个子项目独立安装依赖、独立验证。**不要提交任何 lockfile**（`yarn.lock`、`uv.lock`、`package-lock.json` 等均已被 `.gitignore` 忽略）。
- DeepSeek Harness 桥接插件已独立维护于 [`anywhere-labs/dsh-agent-bridge`](https://github.com/anywhere-labs/dsh-agent-bridge)，不再在本仓库开发。

---

## 本地基础设施（PostgreSQL + Redis）

`server-v3` 开发与测试复用 [`docker/docker-compose.local.yml`](../docker/docker-compose.local.yml) 中的本地 PostgreSQL 17（端口 `55432`）与 Redis 8（端口 `56379`）：

```bash
# 启动本地数据库与 Redis
docker compose -f docker/docker-compose.local.yml up -d postgres redis

# 一次性创建 server-v3 专用测试库（测试会清空所有表，绝不能指向开发库或生产库！）
docker compose -f docker/docker-compose.local.yml exec postgres \
  psql -U agents_anywhere -c 'CREATE DATABASE agents_anywhere_v3_test'
```

---

## 各子项目本地运行与 Headless 检查

只运行与本次修改相关的检查，并在汇报时如实区分已验证项与未验证项。

### 1. Connector v3（`connector-v3/`）

```bash
cd connector-v3
corepack yarn install
# 类型检查（MESHCALL_STRICT=1）+ 单元测试与集成测试 + 契约防漂移校验
corepack yarn check
# 构建 dist/（desktop-v3 测试与打包前需先执行）
corepack yarn build
# 修改 MeshCall 服务签名后重新生成契约与客户端
corepack yarn contracts:generate
```

### 2. Server v3（`server-v3/`）

```bash
cd server-v3
uv sync --group dev
uv run ruff check aa_control migrations scripts tests
MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check

export AA_CONTROL_TEST_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere_v3_test
export AA_CONTROL_TEST_REDIS_URL=redis://127.0.0.1:56379/15
MESHCALL_STRICT=1 uv run pytest -q
```

本地开发启动控制面：

```bash
cd server-v3
AA_CONTROL_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere \
  uv run alembic upgrade head
uv run uvicorn aa_control.main:app --host 127.0.0.1 --port 8787 --reload
```

### 3. Web v3（`web-v3/`）

```bash
cd web-v3
corepack yarn install
corepack yarn test
corepack yarn typecheck
corepack yarn contracts:check
corepack yarn changelog:check

# 同步 connector-v3 生成的 MeshCall 客户端
corepack yarn contracts:sync
# 本地联调（代理 /api/control 到本地 server-v3）
AA_CONTROL_SERVER_URL=http://127.0.0.1:8787 corepack yarn dev
# 构建 Desktop 静态导出（输出到 .next-desktop/）
AA_DESKTOP_EXPORT=1 corepack yarn build
# 构建 iOS / Android 移动端 WebView 静态嵌入包（输出到 out-mobile/）
AA_MOBILE_EMBED=1 corepack yarn mobile:build
```

### 4. Desktop v3（`desktop-v3/`）

先确保 `connector-v3` 已执行 `corepack yarn install && corepack yarn build`：

```bash
cd desktop-v3
corepack yarn install
corepack yarn check          # 契约校验 + 类型检查 + 单元及真实 connector-v3 集成测试
corepack yarn dev            # 本地开发启动 Electron 窗口
corepack yarn dist:mac       # macOS Universal 打包（签名/公证见 desktop-v3/README.md）
corepack yarn dist:win       # Windows x64 NSIS 安装包
corepack yarn dist:linux     # Linux AppImage / deb
```

### 5. Orches CLI（`orches-cli/`）

```bash
cd orches-cli
go vet ./...
go test -race ./...
CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ./bin/orches ./cmd/orches

# 修改 CLI 命令或帮助后同步 Agent Skill 与内嵌文本
cd ../connector-v3 && node scripts/sync-orches-skill.mjs generate
```

### 6. iOS / iPadOS v3（`ios-v3/`）

```bash
# 首次拉取本地 SPM 依赖
./ios-v3/scripts/bootstrap.sh --clone
# 本地签名配置（被 .gitignore 忽略，勿提交进 project.pbxproj）
cp ios-v3/Config/LocalSigning.xcconfig.example ios-v3/Config/LocalSigning.xcconfig

# 同步 Swift 契约客户端与 AAClientCore 单测
./ios-v3/scripts/sync-contracts.sh
cd ios-v3/Packages/AAClientCore && swift test

# 发布前全量自检（校验版本、web-v3/out-mobile 嵌入包与编译）
./ios-v3/scripts/preflight-release.sh
```

### 7. Android v3（`android-v3/`）

```bash
# 同步 Kotlin 契约客户端与 web-v3/out-mobile 嵌入包
./android-v3/scripts/sync-contracts.sh
./android-v3/scripts/sync-web-embed.sh --build

cd android-v3
./gradlew :core:test :app:testDebugUnitTest :app:assembleDebug

# 发布前全量自检
./scripts/preflight-release.sh

# 查看当前模拟器/真机实际生效的 Android System WebView 版本
adb shell dumpsys webviewupdate | grep -E "Current WebView package|Preferred WebView package"
```

> **多版本 WebView 必测提醒**：本地 AVD 镜像自带的 Android System WebView 通常显著落后于线上真机（如 M133 vs M144+），而 Chromium M139+（`Type.ime()` 视口缩放）与 M144+（`overflow: hidden` 上的 `overscroll-behavior` 行为变更）均会直接影响内嵌页滚动与输入法布局。凡改动 Android WebView、输入法、安全区、底部 Sheet 或 `web-v3` 移动端嵌入层时，务必尽量同时覆盖旧版（`≤ M138`）与新版（`≥ M139 / ≥ M144`）WebView 并在汇报中写明实测版本号；完整测试矩阵见 [android-v3/README.md](../android-v3/README.md#多版本-android-system-webview-兼容性测试)。

---

## 跨端契约、上游 AAP 同步与版本管理

- **MeshCall 契约链路**：修改 `connector-v3` 或 `server-v3` 的服务方法与 Schema 后，依次更新生成产物并一起提交：
  1. `cd connector-v3 && corepack yarn contracts:generate`（或 `cd server-v3 && MESHCALL_STRICT=1 uv run python scripts/export_contracts.py`）
  2. `cd web-v3 && corepack yarn contracts:sync`
  3. `cd desktop-v3 && corepack yarn contracts:generate`
  4. `./ios-v3/scripts/sync-contracts.sh` 与 `./android-v3/scripts/sync-contracts.sh`
- **共享 SSOT 测试向量**：`contracts/aa-v3/` 保存跨语言统一规则（`sas-vectors.json`、`session-merge-vectors.json`、`collaborator-acl.json`、`device-palette.json`、`composer-mentions-vectors.json`、`lan-tunnel-proof-vectors.json`），改动后须同步跑通所有消费端单测。
- **同步与构建上游 AAP Submodule（`vendor/aap` & `alpha/vendor/aap`）**：上游源码在 [`anywhere-labs/anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol)，Stable 与 Alpha 分别挂载为独立 Git Submodule，各自锁定 commit SHA：
  ```bash
  # 首次克隆初始化两个 Submodule
  git submodule update --init --recursive
  # 构建指定通道（支持 --web-only / --force / --reinstall）
  node scripts/build-aap.mjs stable
  node scripts/build-aap.mjs alpha
  node scripts/build-aap.mjs all
  ```
- **统一升级 v3 版本号**：使用 [`scripts/bump-v3-version.mjs`](../scripts/bump-v3-version.mjs)，自动同步全部 10 处版本声明并校验一致：
  ```bash
  node scripts/bump-v3-version.mjs 3.0.0-beta.9
  node scripts/bump-v3-version.mjs --check
  ```

---

## 并行 PR 的数据库迁移（`server-v3`）

`server-v3/migrations/versions/v3_N.py` 构成严格线性迁移链，且遵循 **Expand-First（先扩后缩）** 红线：仅新增表或可空 / 带默认值的列，确保滚动发布期间旧实例平滑过渡。

当两个并行 PR 抢占同一个 `v3_N` 编号时，先合入 `main` 的保留编号，后合入的按以下步骤改号：

1. 合并最新 `main`，保留 `main` 上已合入的 `v3_N.py`，切勿覆盖或混并两份迁移。
2. 将自己的迁移重命名为下一个最大编号 `v3_(N+1).py`，同步更新文件内 `revision`、`down_revision` 与注释。
3. 在本地一次性测试库执行 `uv run alembic upgrade head` 与 `uv run pytest -q`，确认能从最新 `main` 迁移无缝升级。
4. 同步更新 `CHANGELOG.md` 的「升级须知」中提到的迁移号。

---

## CI 与发布流水线

- **日常 CI（`.github/workflows/ci.yml`）**：按改动路径精准触发 `connector-v3`、`server-v3`、`web-v3`、`desktop-v3`、`orches-cli` 与 `ios-v3`（`AAClientCore` 契约与单元测试）检查；修改 `contracts/aa-v3/` 或 Stable `vendor/aap` 会触发对应 v3 关联检查（Alpha 独立 `alpha/vendor/aap` 仅触发 `alpha-ci.yml`）。
- **全端构建与发布（`.github/workflows/release-v3.yml`）**：推送 `v3.*` Tag 或手动触发，详见 [v3 CI/CD 发布指南](v3/release-cicd.md)。
