# Agents Anywhere v3 CI/CD 编译与发布指南

v3 的自动编译、打包与发布由 [`.github/workflows/release-v3.yml`](../../.github/workflows/release-v3.yml) 统一编排，覆盖三类交付产物与 GitHub Release 聚合：

| 产物 | 构建内容 | 交付目标 |
| --- | --- | --- |
| **Desktop v3（CI）** | Windows x64（NSIS `.exe` + `latest.yml`）、Linux x64 & arm64（`.AppImage` / `.deb` + `latest-linux*.yml`）；macOS arm64 & x64 默认由本地 Mac 签名公证后上传，亦可在手动 `workflow_dispatch` 勾选 `include_mac` | GitHub Actions Artifact + GitHub Release（含 `SHA256SUMS.txt`） |
| **Desktop v3 macOS（本地）** | Apple Silicon `arm64` + Intel `x64`（Developer ID 签名 + Apple 公证 + 合并 `beta-mac.yml` / `latest-mac.yml`） | 一键脚本上传至 GitHub Release 并同步更新 `SHA256SUMS.txt` |
| **Android v3（CI）** | 原生 Jetpack Compose + Liquid Glass 客户端（内嵌 `web-v3/out-mobile` 静态包与 `MiSans VF`），签名产出 `.apk` 与 `.aab` | GitHub Actions Artifact + GitHub Release（含 `SHA256SUMS.txt`） |
| **iOS / iPadOS v3（本地）** | 原生 Swift 6 客户端 + 通知服务扩展 + 灵动岛扩展（内嵌 `web-v3/out-mobile` 静态包与 `PrivacyInfo.xcprivacy`） | TestFlight / App Store Connect（本地 Xcode Archive 上传） |
| **Server v3 Docker** | `aa-control`（`server-v3`）、`aa-web`（`web-v3`）、`aa-router`（`meshcall-router`），原生双架构 `linux/amd64` + `linux/arm64` 合并 Manifest | `ghcr.io/anywhere-labs/aa-{control,web,router}` |
| **Connector & Orches CLI** | `anywhere-cli`（提供 `anywhere-cli` 与 `orches` 命令，自动打包 vendored AAP 并执行独立 `npm install` + 真实 `serve --rpc` 冒烟测试） | npm Registry（`--provenance --access public`）+ GitHub Release `.tgz` 附件 |
| **ModelScope CDN 镜像（CI / 本地）** | 从 GitHub Release 幂等同步最新 3 个稳定版 + 3 个非 Alpha 预览版安装包、`.blockmap`、`*.yml`、`SHA256SUMS.txt`、`manifest.json` 与 `releases.atom` | `t4wefan/deepseek-harness-desktop` 下 `v3/`（供官网 `/api/download/v3/*` 走 ModelScope CDN 加速） |

---

## 触发方式

### 1. 打版本 Tag 正式 / 预发布（推荐）

先使用一键脚本对齐各 v3 子项目版本号（会自动校验并同步全部 10 处版本文件、Android `versionCode` 与 iOS `CURRENT_PROJECT_VERSION`）：

```bash
node scripts/bump-v3-version.mjs 3.0.0-beta.8
# 仅检查全端版本号是否一致（CI `Validate versions & release plan` 也会执行该校验）：
node scripts/bump-v3-version.mjs --check
```

脚本同步的清单包括：

- `connector-v3/package.json`（及 `connector-v3/src/common/version.ts`）
- `desktop-v3/package.json`（及 `desktop-v3/src/main/connector-supervisor.ts` 的 `EXPECTED_CONNECTOR_VERSION`）
- `web-v3/package.json`
- `orches-cli/internal/version/version.go`
- `android-v3/app/build.gradle.kts`（`resolvedVersionName` 与按 SemVer 自动派生的 `resolvedVersionCode`）
- `server-v3/pyproject.toml`（基础 `X.Y.Z` 需一致，预发布保持 `3.0.0` 或 PEP 440 `3.0.0b8`）
- `ios-v3/Info.plist`（`AADisplayVersion`，如 `3.0.0-beta.8`）与 `ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj`（三个目标统一的 `MARKETING_VERSION` 如 `3.0.0` 与自动递增的 `CURRENT_PROJECT_VERSION`）

推送 `v3.*` Tag 后自动触发全量构建与发布：

```bash
git tag v3.0.0-beta.2
git push origin v3.0.0-beta.2
```

- 带 `-beta` / `-rc` / `-alpha` 后缀的 Tag 会自动：
  - 标记 GitHub Release 为 **Pre-release**
  - 以 `--tag beta`（或对应预发布通道）发布 npm，不覆盖 `latest`
  - Docker 推送 `:<version>`、`:v<version>`、`:beta`、`:sha-<8位>` 标签
- 正式版（如 `v3.0.0`）会自动发布 npm `latest` 与 Docker `latest` / `3.0` / `3` 标签。

### 2. 手动按需编译（`workflow_dispatch`）

在 GitHub → **Actions** → **Release v3** → **Run workflow** 中可随时单跑任意分支：

- `components`：`all` / `desktop` / `android` / `docker` / `npm` / `mirror`
- `include_mac`：默认 `false`（macOS 默认本地构建签名公证，避免在 GitHub 免费 `macos-latest` Runner 长时间排队）；如需在 CI 中构建 macOS 可勾选开启。
- `publish_docker` / `publish_npm` / `create_release` / `sync_modelscope`：默认均为 `false`（仅编译验证并上传 Actions Artifact，不对外发布），勾选后才推送；当 `components` 选择 `mirror` 时仅执行 ModelScope 增量镜像同步，跳过所有编译任务。

---

## 可选 GitHub Secrets 与 Variables 配置

**所有签名、公证与 npm Secrets 均为可选**：未配置时，Desktop 自动产出未签名安装包，Docker 直接使用内置 `GITHUB_TOKEN` 推送 GHCR，npm 在未配置凭据时给出提示并跳过，不会阻断其余产物的编译与 Release。

### macOS 签名与公证（默认本地一键构建上传，亦支持 CI）

由于 GitHub Actions 的 `macos-latest` 队列等待时间较长，Tag 触发的 `Release v3` 流水线默认跳过 macOS（约 5 分钟即可完成 Windows / Linux / Android / Docker / npm 发布），macOS 双架构签名公证包通过本地一键脚本从干净的隔离 worktree 构建并上传到对应 Release（不会影响本机正在运行的 `desktop-v3/release/` 应用）：

```bash
# 自动读取仓库根目录（已被 .gitignore 忽略）的 .env.release.local
# 依次构建、Developer ID 签名、Apple 公证 arm64 与 x64，合并 beta-mac.yml / latest-mac.yml 并上传更新 SHA256SUMS.txt
node desktop-v3/scripts/release-mac-local.mjs --tag v3.0.0-beta.9 --upload
```

如未来在仓库或组织 Secrets 中配置好以下 6 项凭据，也可在手动触发 `workflow_dispatch` 时勾选 `include_mac: true` 由 CI 在 Apple Silicon runner 上构建并公证：

| 类型 | Secret 名称 | 说明 |
| --- | --- | --- |
| 签名证书 | `MAC_CERT_P12_BASE64` + `MACOS_SIGN_IDENTITY` + `CSC_KEY_PASSWORD` | Developer ID Application `.p12` 的 Base64、完整签名身份名（`Developer ID Application: ...`）及证书密码 |
| 公证 | `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` | Apple ID + App 专用密码 + Team ID |

本地也可直接单独调用 `dist:mac`（默认产出 Universal 包，`--arm64` / `--x64` 产出单架构包）：

```bash
set -a && source .env.release.local && set +a
cd desktop-v3 && corepack yarn dist:mac --arm64
```

本地还支持 `CSC_LINK`、Keychain 自动发现、App Store Connect API Key（`APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER`）与 `APPLE_KEYCHAIN_PROFILE`，见 [desktop-v3/README.md](../../desktop-v3/README.md)。

### Windows Authenticode 签名

| Secret 名称 | 说明 |
| --- | --- |
| `WIN_CERT_P12_BASE64` + `WIN_CSC_KEY_PASSWORD` | 代码签名 `.p12` / `.pfx` 的 Base64 及密码（推荐） |
| `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` | `electron-builder` 原生凭据格式，与上一组二选一 |

> 为避免把 macOS 的 Apple `.p12` 错传给 Windows 签名工具，Windows 任务只读取 `WIN_*` 环境变量。

### Desktop 更新源覆盖（Repository Variables，可选）

| Variable 名称 | 说明 |
| --- | --- |
| `AA_DESKTOP_UPDATE_FEED_URL` | 覆盖默认正式版 Generic 更新 Feed 地址 |
| `AA_DESKTOP_UPDATE_PRERELEASE_FEED_URL` | 覆盖预发布更新 Feed 地址 |

### ModelScope CDN 镜像同步（可选，推荐配置）

推送 `v3.*` Tag 时，GitHub Release 发布完成后会自动执行 `mirror-modelscope` 任务，调用 [`scripts/sync-release-to-modelscope.py`](../../scripts/sync-release-to-modelscope.py) 将非 Alpha v3 资产按 `v3/<tag>/<filename>` 幂等同步到 ModelScope 仓库，并最后提交 `v3/manifest.json` 与 `v3/releases.atom`（不触碰仓库根目录的 DSH / AA v2 安装包）。

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| Secret | `MODELSCOPE_TOKEN` | 具备目标 ModelScope 模型仓库写入权限的访问令牌（Access Token）；未配置时 Tag 发布会自动提示并跳过，不阻断其余产物 |
| Variable（可选） | `AA_MODELSCOPE_REPO_ID` | 覆盖目标 ModelScope 仓库（默认 `t4wefan/deepseek-harness-desktop`） |
| Variable（可选） | `AA_MODELSCOPE_PREFIX` | 覆盖目标子目录前缀（默认 `v3`） |

本地 macOS 完成签名公证并上传至 GitHub Release 后，可通过以下任一方式增量补同步 macOS 资产（已同步的 Windows / Linux / Android 大文件会按 `SHA256SUMS.txt` 直接跳过下载与上传）：

```bash
# 方式 1：本地直接执行（自动复用本机 modelscope 登录态或 MODELSCOPE_TOKEN）
uv run scripts/sync-release-to-modelscope.py --tag v3.0.0-beta.12
# 或在本地 macOS 上传命令末尾直接追加 --sync-modelscope：
node desktop-v3/scripts/release-mac-local.mjs --tag v3.0.0-beta.12 --upload --sync-modelscope

# 方式 2：触发 CI 独立增量同步（不重跑编译）
gh workflow run release-v3.yml -f components=mirror -f release_tag=v3.0.0-beta.12
```

### npm 发布（参考 `meshcall`，支持首次 Token + 后续 OIDC Trusted Publishing）

在仓库 Settings → **Environments** 中配置名为 `npm` 的环境：

1. **首次发布 `anywhere-cli`**（包尚未在 npmjs.com 上存在时）：
   - 在 `npm` 环境下添加 Secret `NPM_TOKEN`（拥有 `anywhere-cli` 发布权限的 Granular Access Token）。
   - 推送 Tag（或手动勾选 `publish_npm`）完成首次带 `--provenance` 发布。
2. **切换为无密钥 Trusted Publishing（OIDC，推荐）**：
   - 包创建后，在 npmjs.com 该包的 **Settings → Publishing access → Trusted Publisher** 中绑定：
     - Repository：`anywhere-labs/Agents-Anywhere`
     - Workflow：`release-v3.yml`
     - Environment：`npm`
   - 删除 GitHub `npm` 环境中的 `NPM_TOKEN`；后续发布将直接通过 `id-token: write` OIDC 鉴权并自动附带 provenance，且对已发布版本天然幂等跳过。

---

## 本地调试命令

```bash
# 本地验证 anywhere-cli 打包 + 独立 npm install + 真实 serve --rpc 冒烟
cd connector-v3 && corepack yarn pack:npm --smoke

# 本地验证 Desktop 打包（按当前平台）
cd desktop-v3 && corepack yarn dist
```

---

## iOS / iPadOS v3 本地一键发布与上架（TestFlight / App Store）

iOS v3 依赖最新 Xcode 26/27 SDK（原生 Liquid Glass），因此与 macOS Desktop 一样**统一由本地 Mac 执行构建、自动签名与上传，不通过 GitHub Actions CI 发布**。默认 Bundle ID 前缀在 `ios-v3/Config/Base.xcconfig` 中与已上架 v2 保持一致（`com.agentsanywhere.app`，确保现有 App Store / TestFlight 用户直接覆盖升级；Keychain `service` 与 `UserDefaults` 键名均与 v2 隔离）。

1. **准备依赖与本地凭据**（一次性）：
   ```bash
   ./ios-v3/scripts/bootstrap.sh --clone
   cp ios-v3/Config/LocalSigning.xcconfig.example ios-v3/Config/LocalSigning.xcconfig
   # 在 LocalSigning.xcconfig 中填入 DEVELOPMENT_TEAM（10 位 Team ID）
   ```
   在仓库根目录 `.env.release.local`（已被 `.gitignore` 忽略）中填入 App Store Connect API Key（角色 `App Manager`）：
   ```bash
   ASC_KEY_ID=<10位KeyID>
   ASC_ISSUER_ID=<IssuerUUID>
   ASC_PRIVATE_KEY_PATH=~/.appstoreconnect/private_keys/AuthKey_<10位KeyID>.p8
   DEVELOPMENT_TEAM=<10位TeamID>
   AA_IOS_TESTFLIGHT_GROUPS=Public Beta
   ```
   验证凭据连通性并查看当前测试组与公开链接：
   ```bash
   node ios-v3/scripts/release-ios-local.mjs --check-asc
   ```
2. **一键打包上传 TestFlight 并自动分发**（自动执行 `web-v3 mobile:build` → `preflight-release.sh` → `xcodebuild archive` → `xcodebuild -exportArchive` 上传 → 轮询处理为 `VALID` → 自动写入中英测试说明并分发测试组）：
   ```bash
   node ios-v3/scripts/release-ios-local.mjs --upload --wait --auto-bump-build --distribute "Public Beta"
   ```
   - 如仅需本地生成 `.xcarchive` 验证签名：`node ios-v3/scripts/release-ios-local.mjs --archive-only`
   - 如需顺手准备 App Store 正式版本（创建/复用待提交版本、挂载 Build 并更新中英 `What's New`，默认不自动提审）：追加 `--prepare-appstore`；确认审核资料就绪后可再追加 `--submit-appstore` 直接提交审核。
   > Release / Archive 构建已加硬校验：若缺少 `web-v3/out-mobile/index.html` 或 `_next/`，Xcode 构建阶段会直接失败，避免误发占位回退页；上传时 `xcodebuild` 会根据 Distribution 配置文件自动将 `aps-environment` 设为 `production`。
3. **App Store Connect 合规提示**：
   - `AgentsAnywhere`、`AgentsAnywhereNotificationService`、`AgentsAnywhereLiveActivity` 与 `AAClientCore` 均已自带 `PrivacyInfo.xcprivacy`（`CA92.1` + `C617.1`，无广告追踪）。
   - 出口加密合规：应用实现 `Noise_IK` + `AES-GCM` 端到端加密，首次提交 TestFlight 时请按实际合规要求在 App Store Connect 填写申报。

### 生产环境 `server-v3` APNs 推送配置（启用离线通知与灵动岛后台更新）

若希望 iOS 客户端在退到后台/锁屏时收到离线推送并自动刷新灵动岛，部署 `server-v3` 时在 `docker/v3/.env` 配置以下环境变量（与 App Store 分发 Bundle ID 保持一致）：

| 环境变量 | 说明 |
| --- | --- |
| `AA_IOS_PUSH_PROVIDER` | 建议 `auto`（仅配 APNs 时自动走直连 APNs）或显式 `apns` |
| `AA_APNS_KEY` | Apple Developer 签发的 `.p8` 私钥 PEM 原文（在 `.env` 单行里将换行写成 `\n`，服务端会自动还原；若改为容器内挂载 `.p8` 文件，也可改配容器环境变量 `AA_CONTROL_APNS_KEY_PATH` 指向文件路径，二者只配其一） |
| `AA_APNS_KEY_ID` | 10 位 Key ID（下载 `AuthKey_<KEY_ID>.p8` 文件名里的 10 位字符） |
| `AA_APNS_TEAM_ID` | 10 位 Apple Developer Team ID（Membership 页面里的 Team ID） |
| `AA_APNS_BUNDLE_ID` | 主 App Bundle ID（正式上架与 TestFlight 统一为 `com.agentsanywhere.app`；服务端会自动向 `<bundle_id>.push-type.liveactivity` 发灵动岛推送） |
| `AA_APNS_ENVIRONMENT` | TestFlight / App Store 正式包填 `production`；Xcode USB 调试包填 `sandbox` |
