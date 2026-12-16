<!-- aa:block id="env.ports-and-schemes" -->
# Environment Variables, Ports & Local Artifacts

> [简体中文版本](../zh-CN/env-and-ports.md) · Applies to: v3 mainline (`3.0.0-beta.9`)

### Consolidated Ports & URL Schemes

| Port / Scheme | Owner | Scope / Purpose |
| --- | --- | --- |
| `127.0.0.1:3001` | `web-v3` (`yarn dev`) | Local Next.js frontend dev server |
| `127.0.0.1:8787` | `server-v3` (`uvicorn`) | Local control plane API (proxied by `web-v3` via `AA_CONTROL_SERVER_URL`) |
| `127.0.0.1:55432` / `56379` | `docker-compose.local.yml` | Local dev/test PostgreSQL 17 and Redis 8 |
| `127.0.0.1:<ephemeral>` | `connector-v3` `LocalMesh` | Embedded local `meshcall-router` (written to `local-admin.json`) |
| `127.0.0.1:18940` | `connector-v3` Local MCP | Local loopback MCP HTTP (override with `AA_LOCAL_MCP_PORT`; written to `local-mcp.json`) |
| `0.0.0.0:17420` (`17420..17440`) | `connector-v3` `LanGateway` | Single-port Local Direct gateway (HTTP `/lan/*` + WS `/mesh`) |
| `UDP 224.0.0.251:5353` | mDNS discovery | Service type `_agents-anywhere._tcp.local.` (optional) |
| `TCP 80 / 443`, `UDP 443` | Self-hosted Caddy | Production primary domain HTTPS / HTTP/3 entry |
| `TCP 7000` | Self-hosted `frps` | `--profile previews` port-preview tunnel listener |
| `app://aa/` | `desktop-v3` | Electron static export protocol (`verified_app` green lock) |
| `aa-app://app/` | `ios-v3` | `WKURLSchemeHandler` static embed origin (`connect-src 'none'`) |
| `https://appassets.androidplatform.net/` | `android-v3` | `WebViewAssetLoader` static embed origin |
| `dev.agentsanywhere.desktop.v3://` | `desktop-v3` Deep Link | OIDC / Tokens Anywhere callbacks, `/claim`, `/orches`, device/session routes |
| `aa-lan://v1?...` | Local Direct QR | One-time LAN pairing URI (`id`, `pk`, `p`, `h`, `n`, `c`, `t`) |
<!-- /aa:block -->

<!-- aa:block id="env.local-artifacts" -->
## Work-Machine Local Disk Artifacts (`~/.agents-anywhere/`)

Default Connector data directory is `~/.agents-anywhere/connector-v3` (override via `--data-dir` or `AA_CONNECTOR_DATA_DIR`):

| Path | Mode | Purpose & Notes |
| --- | :---: | --- |
| `~/.agents-anywhere/connector-v3/state.db` | `0600` | SQLite WAL source of truth: device identity, approved peers, projects, sidecars, immutable Model Gateway first-takeover backups (**never stores conversation bodies**) |
| `~/.agents-anywhere/connector-v3/cache/cache.db` | `0600` | Disposable scan/version/capability/session-list cache (`anywhere-cli cache clear`) |
| `~/.agents-anywhere/connector-v3/local-admin.json` | `0600` | Local `LocalMesh` port, `admin_token`, and PID (liveness probe & single-instance exclusion) |
| `~/.agents-anywhere/connector-v3/local-mcp.json` | `0600` | Loopback MCP URL & `aamcp_local_...` bearer token (read directly by `orches` CLI) |
| `~/.agents-anywhere/connector-v3/orches-mcp-auth.json` | `0600` | `orches` cloud OAuth 2.1 token credentials |
| `~/.agents-anywhere/connector-v3/orches-cache.json` | `0600` | `orches` recent device/session short-handle lookup cache (`s1`, `s2`) |
| `~/.agents-anywhere/desktop-v3.json` | `0644` | Desktop v3 install discovery record (`version`, `appId`, `scheme`, `silentLaunchArgs`, `dataDir`; see [desktop-install.md](../v3/desktop-install.md)) |
| `~/.agents-anywhere/connector-runtime.json` | `0644` | Compatibility runtime record for external plugins (dev mode never overwrites packaged installs) |
<!-- /aa:block -->

<!-- aa:block id="env.connector-desktop-web" -->
## Connector, Desktop & Web Key Environment Variables

| Env Var | Stack | Description |
| --- | --- | --- |
| `AA_CONNECTOR_DATA_DIR` | `connector-v3`, `desktop-v3`, `orches-cli` | Overrides default `~/.agents-anywhere/connector-v3` (always set for tests/experiments) |
| `AA_SERVER_URL` | `connector-v3` | Default control-plane URL (also overridable via CLI `--server`) |
| `AA_LOCAL_MCP_PORT` | `connector-v3` | Overrides loopback MCP HTTP port (default `18940`) |
| `AA_FRPC_BIN` | `connector-v3` | Custom `frpc` binary path |
| `AA_DEBUG` | `connector-v3` | Enables verbose debug logging |
| `AA_CONTROL_SERVER_URL` | `web-v3` | Next.js dev/server reverse-proxy target for `/api/control/*` (locally `http://127.0.0.1:8787`) |
| `AA_DESKTOP_EXPORT=1` | `web-v3` | Enables Desktop static export (outputs to `.next-desktop/`) |
| `AA_MOBILE_EMBED=1` | `web-v3` | Enables iOS / Android static embed export (`corepack yarn mobile:build` → `out-mobile/`) |
| `NEXT_PUBLIC_AA_CONTROL_URL` | `web-v3` | Optional direct browser control-plane URL (overrides same-origin `/api/control`) |
| `AA_DESKTOP_CONTROL_URL` | `desktop-v3` | Overrides Desktop's built-in default control-plane URL |
| `AA_DESKTOP_CONNECTOR_ENTRY` / `AA_DESKTOP_WEB_DIR` / `AA_ORCHES_BIN` | `desktop-v3` | Dev/test overrides for embedded Connector entry, Web bundle dir, and `orches` binary |
| `AA_DESKTOP_UPDATE_FEED_URL` / `AA_DESKTOP_UPDATE_PRERELEASE_FEED_URL` | `desktop-v3` | Overrides Generic HTTPS auto-update feed URLs |
| `MESHCALL_STRICT=1` | `connector-v3`, `server-v3` | Turns MeshCall contract warnings into hard errors (mandatory in dev & CI) |
<!-- /aa:block -->

<!-- aa:block id="env.server" -->
## Server v3 Key Environment Variable Groups (Source: `server-v3/aa_control/core/config.py`)

`server-v3` defines 181 settings (~170 `AA_*` env vars); see [`docker/v3/.env.example`](../../docker/v3/.env.example) and [`docker/ADVANCED_FEATURES.en.md`](../../docker/ADVANCED_FEATURES.en.md) for full deployment presets:

| Group | Key Variables | Notes |
| --- | --- | --- |
| **Database & Cache** | `AA_CONTROL_DB_URL`, `AA_CONTROL_REDIS_URL`, `AA_CONTROL_TEST_DB_URL`, `AA_CONTROL_TEST_REDIS_URL` | Strictly separate prod/dev vs. test; test DB name must contain `test` |
| **Secrets & Proxy** | `AA_CONTROL_SECRET`, `AA_CONTROL_FORWARDED_ALLOW_IPS`, `AA_WEB_ORIGIN` | Server signing key, trusted reverse-proxy CIDRs, and canonical site origin |
| **Auth & OIDC** | `AA_AUTH_MODE` (`local\|oidc`), `AA_OIDC_*` | External OIDC discovery/JWKS and entitlement sync |
| **MeshCall Router** | `AA_ROUTER_URL`, `AA_ROUTER_PUBLIC_URL`, `AA_ROUTER_USER`, `AA_ROUTER_PASSWORD`, `MESHCALL_ROUTER_AUTH` | Edge `meshcall-router` credentials (PBKDF2-SHA256 hash JSON) |
| **Cloud Drive S3** | `AA_S3_ENDPOINT`, `AA_S3_PUBLIC_ENDPOINT`, `AA_S3_BUCKET`, `AA_S3_REGION`, `AA_S3_ACCESS_KEY_ID`, `AA_S3_SECRET_ACCESS_KEY`, `AA_S3_PATH_STYLE` | Internal bucket/cleanup uses `AA_S3_ENDPOINT`; client SigV4 presigned URLs use `AA_S3_PUBLIC_ENDPOINT` |
| **FRP Port Previews** | `AA_PREVIEW_ENABLED`, `AA_PREVIEW_DOMAIN`, `AA_PREVIEW_FRP_SERVER_ADDR`, `AA_PREVIEW_FRP_SERVER_PORT`, `AA_PREVIEW_FRP_TOKEN`, **`AA_PREVIEW_FRP_PLUGIN_SECRET`**, **`AA_PREVIEW_TLS_ASK_SECRET`** | Both secrets MUST be non-empty when previews / Caddy on-demand TLS are enabled (fail-closed) |
| **Push & Live Activities** | `AA_VAPID_*` (Web Push), `AA_JPUSH_*` (Android/iOS), `AA_APNS_*` (direct iOS `.p8`), `AA_IOS_PUSH_PROVIDER` (`auto\|apns\|jpush`) | Legacy FCM has been completely removed in v3 |
| **Tokens Anywhere** | `AA_TOKENS_ANYWHERE_*` | Optional managed model gateway origin and OAuth PKCE client config |
<!-- /aa:block -->

<!-- aa:block id="env.mobile-build" -->
## iOS & Android Build & Signing Variables

- **iOS (`ios-v3/`)**:
  - Store local Team ID in `.gitignore`d `ios-v3/Config/LocalSigning.xcconfig` (`DEVELOPMENT_TEAM`, optional `AA_BUNDLE_ID_PREFIX`)—never commit it into `project.pbxproj`.
  - `AA_WEB_BUNDLE_DIR`: optional override for locating `web-v3/out-mobile`.
  - `MESHCALL_BIN`: path to prebuilt `meshcall` CLI during CI contract checks.
- **Android (`android-v3/`)**:
  - `JAVA_HOME` (JDK 17), `ANDROID_HOME`, `MESHCALL_JVM_DIR` (`-Paa.meshcallJvmDir`).
  - Signing: `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` (`-Paa.*` overrides; release builds forbid debug signing fallback; `AA_ALLOW_UNSIGNED_RELEASE=1` is for CI dry-runs only).
  - Versioning & push: `AA_ANDROID_VERSION_NAME`, `AA_ANDROID_VERSION_CODE`, `AA_JPUSH_APP_KEY`.
<!-- /aa:block -->
