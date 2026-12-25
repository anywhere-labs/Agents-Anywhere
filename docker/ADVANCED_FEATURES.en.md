<!-- aa:block id="docker-adv.intro" -->
# Advanced Self-Hosting Guide (Object Storage, FRP Previews & Push)

> [简体中文指南](ADVANCED_FEATURES.md) · [Docker Self-Hosting Guide](README.en.md)

The baseline deployment ([Docker Self-Hosting Guide](README.en.md)) already covers cross-device conversations, file browsing, persistent PTY terminals, and Local Direct. The three optional modules below involve S3 presigning/sandboxing, wildcard FRP/Caddy tunnels, or OS push gateways and can be enabled independently as needed:

1. **[Object Storage & Cloud Drive (S3 / MinIO / RustFS / R2 / TOS)](#1-object-storage--cloud-drive-s3--minio--rustfs--r2--tos)**
2. **[FRP Localhost Port Previews (`--profile previews`)](#2-frp-localhost-port-previews---profile-previews)**
3. **[Offline Push Notifications (Web Push / JPush / Apple APNs)](#3-offline-push-notifications-web-push--jpush--apple-apns)**

> **Let your AI coding assistant configure it**: Hand this guide and `docker/v3/` to Claude Code, Codex, or Antigravity with the prompt below:
>
> ```text
> Following docker/ADVANCED_FEATURES.en.md, please enable the following optional features in docker/v3/.env on this server:
> - [Choose: built-in RustFS Cloud Drive / external S3 or MinIO Cloud Drive / FRP Port Previews (with AA_PREVIEW_FRP_PLUGIN_SECRET, AA_PREVIEW_TLS_ASK_SECRET, and wildcard TLS) / Web Push or JPush/APNs notifications]
> Confirm any required domain, bucket, or DNS API credentials with me first, then generate the required secrets and config files, restart the matching Compose profiles, and verify each feature end-to-end.
> ```
<!-- /aa:block -->

<!-- aa:block id="docker-adv.s3" -->
---

## 1. Object Storage & Cloud Drive (S3 / MinIO / RustFS / R2 / TOS)

**If unconfigured**: All core features keep working; only Cloud Drive transfers and revocable short download links (`/d/<code>`) remain disabled.

### Why It Is Configured This Way

1. **Direct client-to-storage transfers keep the control plane fast**:
   Cloud Drive defaults to a 2 GiB single-file limit. Streaming multi-gigabyte uploads through `server-v3` would exhaust memory and block control-plane requests. Instead, `server-v3` **only authenticates requests and mints short-lived AWS SigV4 presigned URLs**, while Desktop, mobile, browser, and `anywhere-cli` execute `PUT` / `GET` directly against object storage.
2. **Why `AA_S3_ENDPOINT` and `AA_S3_PUBLIC_ENDPOINT` are separate**:
   - `AA_S3_ENDPOINT` is used **inside the `control` container** (e.g. `http://s3:9000` for built-in RustFS or an internal MinIO address) for automatic bucket creation, `HEAD` size/ETag verification, and retention cleanup.
   - `AA_S3_PUBLIC_ENDPOINT` is used by **end-user clients** (e.g. same-origin `https://<AA_DOMAIN>` or an external public HTTPS S3 endpoint) and is embedded in SigV4 presigned URLs.
   - Because AWS SigV4 signs the exact `Host` and path, any mismatch between the signed URL and what the client hits immediately returns `SignatureDoesNotMatch`.
3. **Why CORS and sandbox CSP (`default-src 'none'; sandbox`) are mandatory**:
   - Web, Desktop (`app://aa`), and mobile WebViews send cross-origin `PUT` / `GET` requests to presigned URLs, so storage must allow `OPTIONS` preflight and expose the `ETag` response header (used to confirm upload completion).
   - When proxied under the primary domain (`https://<AA_DOMAIN>/<bucket>/*`), uploaded `.html` or `.svg` files could otherwise run scripts in the workbench origin. [`docker/v3/Caddyfile`](v3/Caddyfile) injects `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff` to isolate downloads completely.
4. **Why `AA_S3_PATH_STYLE` exists**:
   - Built-in RustFS mounted on a subpath (`https://<AA_DOMAIN>/aa-drive/...`) and single-host MinIO deployments require path-style addressing (`AA_S3_PATH_STYLE=true`).
   - Managed cloud object stores (Alibaba OSS, Tencent COS, Volcengine TOS) typically enforce virtual-hosted style (`https://<bucket>.<endpoint>/...`) and require `AA_S3_PATH_STYLE=false` (Cloudflare R2 and MinIO / RustFS support `true`).

### How to Set It Up

#### Option A: Built-In RustFS (Recommended for Single-Node Quick Start)

[`docker/v3/compose.yml`](v3/compose.yml) and [`Caddyfile`](v3/Caddyfile) pre-wire same-domain path proxying, CORS, and sandbox headers:

1. Add to `docker/v3/.env`:
   ```env
   AA_S3_ENDPOINT=http://s3:9000
   AA_S3_PUBLIC_ENDPOINT=https://<your AA_DOMAIN>
   AA_S3_BUCKET=aa-drive
   AA_S3_REGION=us-east-1
   AA_S3_ACCESS_KEY_ID=aa-drive
   AA_S3_SECRET_ACCESS_KEY=<strong random secret >= 24 chars>
   AA_S3_PATH_STYLE=true
   ```
2. Start with `--profile drive`:
   ```bash
   cd docker/v3
   docker compose --profile drive up -d
   ```
3. **Verify**: Open **Cloud Drive** in any client, upload a small file, and create a short download link (`/d/<code>`). `control` automatically creates the `aa-drive` bucket on startup.

#### Option B: External S3-Compatible Storage (MinIO / Cloudflare R2 / Volcengine TOS / Alibaba OSS / AWS S3)

Recommended for existing MinIO clusters, multi-user deployments, or CDN acceleration (do **not** pass `--profile drive`):

1. Create a **private-read, private-write** bucket (never public-read; all access is gated by presigned URLs and revocable short links).
2. Configure bucket **CORS rules** (required for Web / Desktop direct uploads):
   - **Allowed Origins**: `https://<AA_DOMAIN>` plus Desktop origin (or `*`, since presigned URLs do not rely on cookies)
   - **Allowed Methods**: `GET`, `HEAD`, `PUT`, `OPTIONS`
   - **Allowed Headers**: `Content-Type`, `Content-MD5`, `Content-Disposition`, `Content-Length`, `Authorization`, `X-Amz-Content-Sha256`, `X-Amz-Date`, `X-Amz-Security-Token`, `X-Amz-User-Agent`
   - **Expose Headers**: `ETag`, `Content-Length`, `Content-Type`
3. Set `AA_S3_ENDPOINT`, `AA_S3_PUBLIC_ENDPOINT` (identical if internal and public URLs match), `AA_S3_BUCKET`, `AA_S3_REGION`, least-privilege credentials (object read/write/delete + `HeadBucket` on that bucket only), and `AA_S3_PATH_STYLE` (`true` for MinIO / R2; `false` for OSS / COS / TOS) in `docker/v3/.env`, then restart `control`.

### Troubleshooting (Object Storage & Cloud Drive)

| Symptom / Error | Root Cause | Fix |
| --- | --- | --- |
| Upload returns `403 SignatureDoesNotMatch` | `AA_S3_PUBLIC_ENDPOINT` disagrees with the scheme/host/path reached by the client, or reverse proxy rewrites `Host` | Remove trailing slashes on `AA_S3_PUBLIC_ENDPOINT`, preserve `Host` through proxies, and keep host clock skew under 5 minutes |
| Browser upload fails on `OPTIONS` preflight or reports missing `ETag` | External S3 / MinIO bucket lacks CORS rules or `Expose Headers: ETag` | Apply the exact CORS policy in Option B step 2 |
| Alibaba OSS / Volcengine TOS returns `SecondLevelDomainForbidden` | `AA_S3_PATH_STYLE` is still `true` | Set `AA_S3_PATH_STYLE=false` (virtual-hosted style) and restart `control` |
| Short download link `/d/<code>` returns 404 | Custom reverse proxy does not forward `/d/*` to `control` | Route `/d/*` to `control:8080` as in [`docker/v3/Caddyfile`](v3/Caddyfile) |
<!-- /aa:block -->

<!-- aa:block id="docker-adv.previews" -->
---

## 2. FRP Localhost Port Previews (`--profile previews`)

**If unconfigured**: All core features keep working; only exposing localhost dev servers (such as `localhost:3000`) via authenticated temporary HTTPS URLs remains disabled.

### Why It Is Configured This Way

1. **Why a dedicated wildcard domain (`*.AA_PREVIEW_DOMAIN`) is mandatory**:
   - Local dev apps execute arbitrary frontend code; serving them under a subpath of `AA_DOMAIN` would share cookies/LocalStorage with the workbench and break apps assuming root `/`.
   - Giving each preview slot its own subdomain (`<slot>.preview.aa.example.com`) enforces browser origin isolation and binds auth cookies to the host-only `__Host-aa_preview` prefix.
2. **Why both `AA_PREVIEW_FRP_PLUGIN_SECRET` and `AA_PREVIEW_TLS_ASK_SECRET` are required (fail-closed)**:
   - `frps` listens publicly on TCP `7000` for work-machine `frpc` tunnels. [`frps.toml.example`](v3/frps.toml.example) configures `httpPlugins` so `Login` and `NewProxy` both verify one-time `preview_ticket` claims against `control:8080/internal/frps/handler/<secret>`.
   - Caddy `on_demand_tls` queries `control:8080/internal/previews/tls-ask?secret={$AA_PREVIEW_TLS_ASK_SECRET}` so internet scanners cannot exhaust your Let's Encrypt certificate quota.
   - Both endpoints **fail closed (HTTP 403)** if their respective `.env` secret is empty.
3. **Why Caddy `forward_auth` strips `Upgrade` and `Connection` headers**:
   - Private previews redirect first-time visitors through `/__aa/auth` to mint a `__Host-aa_preview` cookie; every subsequent HTTP and WebSocket request passes through Caddy `forward_auth` to `control:8080/internal/previews/check` before reaching `frps:8081`.
   - [`Caddyfile`](v3/Caddyfile) explicitly strips `Upgrade` and `Connection` from the `forward_auth` subrequest so Uvicorn does not reject HMR WebSockets (Vite / Next.js) with HTTP 403. Replicate this behavior if substituting Nginx or Traefik.
4. **Why wildcard certificates are recommended over default `on_demand_tls` in production**:
   - Default `on_demand_tls` requires no DNS API keys, but issuing a per-subdomain Let's Encrypt certificate adds **3–15 seconds** on first open and hits the 50 certs/week rate limit under heavy usage.
   - Production deployments should use [`docker/v3/PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md) (`compose.preview-wildcard.yml`) so every preview shares one `*.<AA_PREVIEW_DOMAIN>` wildcard cert with instant opens and zero rate-limit pressure.

### How to Set It Up

1. **Configure DNS & firewall**:
   - Add wildcard A record `*.preview.<AA_DOMAIN>` → your server public IP (assuming `AA_PREVIEW_DOMAIN=preview.aa.example.com`).
   - Open **TCP 7000** (`frps` TLS tunnel) plus **TCP 80 / 443**.
2. **Create `frps.toml` (do not skip)**:
   ```bash
   cd docker/v3
   cp frps.toml.example frps.toml
   ```
   > `compose.yml` bind-mounts `./frps.toml` read-only; if missing, Docker creates an empty directory of that name and `frps` fails to boot.
3. **Configure `docker/v3/.env`**:
   ```env
   AA_PREVIEW_ENABLED=true
   AA_PREVIEW_PUBLIC_ENABLED=false         # Set true if users may create unauthenticated public links
   AA_PREVIEW_DEFAULT_ALLOW_PRIVATE=true
   AA_PREVIEW_DEFAULT_ALLOW_PUBLIC=false
   AA_PREVIEW_DOMAIN=preview.<your AA_DOMAIN>
   AA_PREVIEW_FRP_SERVER_ADDR=<your AA_DOMAIN>:7000
   AA_PREVIEW_FRP_PLUGIN_SECRET=<strong random secret >= 32 chars>
   AA_PREVIEW_TLS_ASK_SECRET=<strong random secret >= 32 chars>
   ```
4. **Start with your chosen TLS strategy**:
   - **Quick start (on-demand single-domain certs, no DNS API key)**:
     ```bash
     docker compose --profile previews up -d
     ```
   - **Production recommended (wildcard certificate, zero cold-start delay)**:
     Add your DNS-01 credentials (Volcengine `dns_volcengine`, Cloudflare `dns_cf`, Alibaba `dns_ali`, Tencent `dns_dp`, etc.; see [`PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md)) and run:
     ```bash
     docker compose -f compose.yml -f compose.preview-wildcard.yml --profile previews up -d
     ```
5. **Verify**: Run `python3 -m http.server 8000` on a connected work machine, create a private preview for port `8000`, and verify your signed-in browser loads it after one auth redirect while an incognito window prompts for sign-in.

### Troubleshooting (FRP Port Previews & Caddy)

| Symptom / Error | Root Cause | Fix |
| --- | --- | --- |
| `frps` fails to start with `is a directory` | `frps.toml` was missing before first `compose up` | Run `rm -rf frps.toml && cp frps.toml.example frps.toml` and restart |
| `frpc` rejected with HTTP 403 when opening a preview | `AA_PREVIEW_FRP_PLUGIN_SECRET` is empty or mismatched with `frps.toml` | Set a non-empty secret in `.env` and restart both `control` and `frps` |
| TLS handshake fails / `tls-ask` returns HTTP 403 | `AA_PREVIEW_TLS_ASK_SECRET` is empty, or wildcard DNS does not resolve here | Set non-empty `AA_PREVIEW_TLS_ASK_SECRET` in `.env`, restart `caddy` and `control`, and verify `dig test.preview.<AA_DOMAIN>` |
| Preview page loads but Vite / Next.js HMR WebSocket gets 403 | Custom Nginx / Traefik auth subrequest forwards `Upgrade` / `Connection` headers | Clear `Upgrade` and `Connection` inside the auth subrequest (mirror [`docker/v3/Caddyfile`](v3/Caddyfile)) |
| New preview subdomains stop getting certificates | Hit Let's Encrypt 50 certs/week limit | Switch to the wildcard cert setup in [`PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md) |
<!-- /aa:block -->

<!-- aa:block id="docker-adv.push" -->
---

## 3. Offline Push Notifications (Web Push / JPush / Apple APNs)

**If unconfigured**: Foreground clients still receive live approvals, completions, and timeline updates immediately, but **closed browser tabs and backgrounded/locked phones won't receive OS push alerts, and iOS Live Activities won't update in the background**.

### Why It Is Configured This Way (Self-Hosting Boundaries)

1. **Why there are 3 channels**:
   - **Web Push (VAPID)**: Open browser standard (RFC 8291 `aes128gcm` + RFC 8292 VAPID ES256) with zero app-store lock-in. **Any self-hosted instance can enable desktop browser and PWA alerts in 1 minute.**
   - **JPush**: Delivers Android notifications (including Huawei / Xiaomi / OPPO / vivo / Honor OEM channels) and standard iOS notifications.
   - **Direct Apple APNs (`.p8`)**: Connects over HTTP/2 directly to Apple's gateway, supporting both standard iOS alerts and **iOS Dynamic Island Live Activities background updates**.
2. **Critical boundary: Official App Store / GitHub binaries vs. self-built apps**:
   - Apple APNs and Android OEM push gateways bind server keys strictly to the mobile app's **Bundle ID / application ID / JPush AppKey**.
   - If you point the official App Store / GitHub Releases mobile app at your self-hosted server, **your server does not hold the official signing keys and cannot deliver background push or background Live Activity updates to those binaries** (foreground functionality works normally).
   - To enable full mobile background push on a self-hosted server, build `ios-v3` / `android-v3` with your own Apple Developer certificate / JPush AppKey and put the matching keys in `.env`.
   - If you prefer not to build mobile apps, **configuring Web Push alone** gives immediate offline alerts on desktop browsers and mobile PWAs.
3. **Privacy guarantee for End-to-End Encrypted devices**:
   `server-v3` hard-codes a privacy invariant in the push pipeline: for `encrypted` devices, push payloads contain only a fixed contentless alert ("Encrypted device has new activity") and **never** include session titles, folder names, or message snippets.

### How to Set It Up

#### 1. Web Push (Recommended for Every Self-Hosted Instance)

1. Generate a P-256 VAPID key pair (`server-v3` accepts raw 32-byte base64url private keys or PEM):
   ```bash
   python3 - <<'PY'
   import base64
   from cryptography.hazmat.primitives.asymmetric import ec
   from cryptography.hazmat.primitives import serialization

   key = ec.generate_private_key(ec.SECP256R1())
   priv_bytes = key.private_numbers().private_value.to_bytes(32, "big")
   pub_bytes = key.public_key().public_bytes(
       serialization.Encoding.X962,
       serialization.PublicFormat.UncompressedPoint,
   )
   b64u = lambda b: base64.urlsafe_b64encode(b).rstrip(b"=").decode()
   print("AA_WEB_PUSH_VAPID_PRIVATE_KEY=" + b64u(priv_bytes))
   print("AA_WEB_PUSH_VAPID_PUBLIC_KEY=" + b64u(pub_bytes))
   PY
   ```
   > If the host lacks `cryptography`, run it inside the running container: `docker compose exec control uv run --no-sync python -c "..."`.
2. Add the keys and contact subject to `docker/v3/.env` and restart `control`:
   ```env
   AA_WEB_PUSH_VAPID_PRIVATE_KEY=<generated private key>
   AA_WEB_PUSH_VAPID_PUBLIC_KEY=<generated public key>
   AA_WEB_PUSH_VAPID_SUBJECT=mailto:admin@<your domain>
   ```
3. **Verify**: Open `https://<AA_DOMAIN>`, enable browser notifications in Settings, switch to another tab, and trigger an approval or task completion.

#### 2. JPush (Self-Built Android / iOS Clients Only)

1. Create a JPush app matching your self-built application ID to get `AppKey` and `MasterSecret`, and link OEM channels (Huawei / Xiaomi / OPPO / vivo / Honor) in the JPush console if needed.
2. Add to `docker/v3/.env`:
   ```env
   AA_IOS_PUSH_PROVIDER=auto            # auto: direct APNs for iOS if configured, JPush for Android; or force jpush / apns
   AA_JPUSH_APP_KEY=<JPush AppKey>
   AA_JPUSH_MASTER_SECRET=<JPush MasterSecret>
   AA_JPUSH_ENDPOINT=https://api.jpush.cn/v3/push
   AA_JPUSH_APNS_PRODUCTION=true        # Set false for dev/debug iOS builds
   AA_JPUSH_ANDROID_CHANNEL_HIGH=aa_alerts
   AA_JPUSH_ANDROID_CHANNEL_DEFAULT=aa_activity
   # Optional: OEM channel JSON per JPush REST API options.third_party_channel
   AA_JPUSH_THIRD_PARTY_CHANNEL_JSON=
   ```
3. Pass the same `AppKey` when building [`android-v3`](../android-v3/README.md) / [`ios-v3`](../ios-v3/README.md).

#### 3. Direct Apple APNs & Live Activities (Self-Built iOS Clients Only)

1. In the [Apple Developer Console](https://developer.apple.com/account/resources/authkeys/list), create an Auth Key with **Apple Push Notifications service (APNs)** enabled, download the `.p8` file, and note the 10-char **Key ID** and **Team ID**.
2. Add to `docker/v3/.env` (escape newlines as `\n` inside double quotes):
   ```env
   AA_IOS_PUSH_PROVIDER=auto
   AA_APNS_KEY="-----BEGIN PRIVATE KEY-----\n<your .p8 content>\n-----END PRIVATE KEY-----"
   AA_APNS_KEY_ID=<10-char Key ID>
   AA_APNS_TEAM_ID=<10-char Team ID>
   AA_APNS_BUNDLE_ID=<your self-built iOS Bundle ID>
   AA_APNS_ENVIRONMENT=production       # Use sandbox for Xcode Debug builds
   ```
3. Restart `control`, confirm startup logs show no `APNs auth key` errors, and test locking your self-built iOS device during an active turn (see [`docs/v3/release-cicd.md`](../docs/v3/release-cicd.md) for iOS signing details).

### Troubleshooting (Offline Push Notifications)

| Symptom / Error | Root Cause | Fix |
| --- | --- | --- |
| Official App Store / GitHub APK receives no background push from self-hosted server | Push server keys do not match official app signing / AppKey | Expected boundary: use hosted cloud, self-build mobile apps with your own keys, or use Web Push for browser / PWA alerts |
| `control` logs `DeviceTokenNotForTopic` / `BadDeviceToken` | `AA_APNS_BUNDLE_ID` mismatch or `AA_APNS_ENVIRONMENT` (`production` vs. `sandbox`) mismatch | Match Bundle ID and environment (`sandbox` for Xcode Debug, `production` for TestFlight / App Store); `server-v3` automatically prunes stale `DeviceTokenNotForTopic` / `MissingDeviceToken` tokens |
| `control` fails to parse `AA_APNS_KEY` on startup | Raw multiline `.p8` PEM truncated in `.env` | Join `.p8` into a single quoted line with literal `\n` escapes |
| Android misses alerts when screen-off or killed | Missing OEM push channels or aggressive battery optimization | Configure OEM channels via `AA_JPUSH_THIRD_PARTY_CHANNEL_JSON` and exempt the app from battery optimization |
| Browser rejects Web Push subscription | Non-HTTPS origin or `AA_WEB_PUSH_VAPID_SUBJECT` lacks `mailto:` / `https://` prefix | Serve over HTTPS and set `AA_WEB_PUSH_VAPID_SUBJECT=mailto:admin@example.com` |
<!-- /aa:block -->
