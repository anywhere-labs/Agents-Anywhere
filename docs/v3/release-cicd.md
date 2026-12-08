# Agents Anywhere v3 CI/CD 编译与发布指南

v3 的自动编译、打包与发布由 [`.github/workflows/release-v3.yml`](../../.github/workflows/release-v3.yml) 统一编排，覆盖三类交付产物与 GitHub Release 聚合：

| 产物 | 构建内容 | 交付目标 |
| --- | --- | --- |
| **Desktop v3（CI）** | Windows x64（NSIS `.exe` + `latest.yml`）、Linux x64 & arm64（`.AppImage` / `.deb` + `latest-linux*.yml`）；**macOS Universal 签名公证包改为本地编译上传** | GitHub Actions Artifact + GitHub Release（含 `SHA256SUMS.txt`） |
| **Server v3 Docker** | `aa-control`（`server-v3`）、`aa-web`（`web-v3`）、`aa-router`（`meshcall-router`），原生双架构 `linux/amd64` + `linux/arm64` 合并 Manifest | `ghcr.io/anywhere-labs/aa-{control,web,router}` |
| **Connector & Orches CLI** | `@agents-anywhere/connector`（提供 `aa-connector` 与 `orches` 命令，自动打包 vendored AAP 并执行独立 `npm install` + 真实 `serve --rpc` 冒烟测试） | npm Registry（`--provenance --access public`）+ GitHub Release `.tgz` 附件 |

---

## 触发方式

### 1. 打版本 Tag 正式 / 预发布（推荐）

先对齐四个 v3 子项目版本号：

- `connector-v3/package.json`（及 `connector-v3/src/common/version.ts`）
- `desktop-v3/package.json`
- `web-v3/package.json`
- `server-v3/pyproject.toml`（基础 `X.Y.Z` 需一致，预发布可写成 `3.0.0` 或 PEP 440 `3.0.0b2`）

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

- `components`：`all` / `desktop` / `docker` / `npm`
- `publish_docker` / `publish_npm` / `create_release`：默认均为 `false`（仅编译验证并上传 Actions Artifact，不对外发布），勾选后才推送。

---

## 可选 GitHub Secrets 与 Variables 配置

**所有签名、公证与 npm Secrets 均为可选**：未配置时，Desktop 自动产出未签名安装包，Docker 直接使用内置 `GITHUB_TOKEN` 推送 GHCR，npm 在未配置凭据时给出提示并跳过，不会阻断其余产物的编译与 Release。

### macOS 本地签名与公证编译（不在 CI 中运行）

macOS Universal 安装包直接在本地 Mac 通过 `.env.release.local`（被 `.gitignore` 忽略）加载现有环境变量凭据并编译、签名、公证：

| 类型 | 环境变量 | 说明 |
| --- | --- | --- |
| 签名证书（推荐） | `MAC_CERT_P12_BASE64` + `MACOS_SIGN_IDENTITY` + `CSC_KEY_PASSWORD` | Developer ID Application `.p12` 的 Base64、完整签名身份名（`Developer ID Application: ...`）及证书密码 |
| 签名证书（备选） | `CSC_LINK` + `CSC_KEY_PASSWORD`（可选 `CSC_NAME`） | `electron-builder` 原生凭据格式，或直接自动发现本机 Keychain 中的 `Developer ID Application` 证书 |
| 公证（Apple ID） | `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` | Apple ID + App 专用密码 + Team ID |
| 公证（API Key） | `APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER` | `.p8` 文件路径 + Key ID + Issuer UUID |

本地构建并附加到对应 GitHub Release：

```bash
set -a && source .env.release.local && set +a
cd desktop-v3 && corepack yarn dist:mac

# 发版时上传 macOS 产物到已创建的 GitHub Release
gh release upload v3.0.0-beta.x \
  release/AgentsAnywhere-*-mac-universal.dmg \
  release/AgentsAnywhere-*-mac-universal.zip \
  release/AgentsAnywhere-*-mac-universal.zip.blockmap \
  release/*-mac.yml --clobber
```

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

### npm 发布（参考 `meshcall`，支持首次 Token + 后续 OIDC Trusted Publishing）

在仓库 Settings → **Environments** 中配置名为 `npm` 的环境：

1. **首次发布 `@agents-anywhere/connector`**（包尚未在 npmjs.com 上存在时）：
   - 在 `npm` 环境下添加 Secret `NPM_TOKEN`（拥有 `@agents-anywhere` 发布权限的 Granular Access Token）。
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
# 本地验证 @agents-anywhere/connector 打包 + 独立 npm install + 真实 serve --rpc 冒烟
cd connector-v3 && corepack yarn pack:npm --smoke

# 本地验证 Desktop 打包（按当前平台）
cd desktop-v3 && corepack yarn dist
```
