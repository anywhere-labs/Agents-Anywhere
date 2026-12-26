<!-- aa:block id="docker-readme.intro" -->
# Agents Anywhere v3 Self-Hosting Guide (Docker)

> [简体中文指南](README.md) · [Advanced Features (S3 / MinIO · FRP Previews · Push)](ADVANCED_FEATURES.en.md) · [Upgrading Guide](../docs/upgrading.md)

This guide walks through deploying a complete **Agents Anywhere v3** stack on your own Linux server. A single domain bundles **Caddy (automatic HTTPS) + `web-v3` + `server-v3` + `meshcall-router` + PostgreSQL 17 + Redis 8**, with optional Compose profiles for object-storage Cloud Drive (`--profile drive`) and authenticated localhost port previews (`--profile previews`).

> **Note**: Most individual users can sign in directly to our hosted service ([v3.agents-anywhere.com](https://v3.agents-anywhere.com)) without operating a server. For private or on-premises hosting, use the **AI assistant deployment prompt** below or follow the step-by-step instructions.
>
> Legacy v2.x Compose templates and early prototype code are archived under Git tag `archive/deprecated-final`. [`docker/docker-compose.local.yml`](docker-compose.local.yml) stays here for local `server-v3` development and `pytest`.
<!-- /aa:block -->

<!-- aa:block id="docker-readme.ai-prompt" -->
---

## Recommended: Let Your AI Coding Assistant Deploy It

If you run **Claude Code, Codex, Antigravity, Cursor, or OpenCode** on your laptop or server, you don't need to hand-craft secrets or hashes—hand this repository (or this guide) to your AI assistant with the prompt below:

```text
Please self-host Agents Anywhere v3 on this server following docker/README.en.md, docker/ADVANCED_FEATURES.en.md, and docker/v3/:
1. Verify Docker, Docker Compose v2, free TCP 80/443 ports, and that DNS for my domain resolves to this host.
2. Generate docker/v3/.env from docker/v3/.env.example: generate strong random values for POSTGRES_PASSWORD, AA_CONTROL_SECRET, and AA_ROUTER_PASSWORD, compute the matching MESHCALL_ROUTER_AUTH (PBKDF2-SHA256 600000-iteration hash JSON), and ask me for AA_DOMAIN plus which optional features to enable (S3/MinIO/RustFS Cloud Drive, FRP Port Previews with AA_PREVIEW_FRP_PLUGIN_SECRET & AA_PREVIEW_TLS_ASK_SECRET, and offline push notifications).
3. Start the Docker Compose stack, verify /api/control/healthz returns HTTP 200, and extract the one-time initial admin setup token from the control container logs (never commit secrets to Git).
```

> **Security reminder**: Never commit `docker/v3/.env` containing production secrets to Git, and back up your database password and admin credentials safely.
<!-- /aa:block -->

<!-- aa:block id="docker-readme.prereqs-and-arch" -->
---

## Prerequisites

| Requirement | Specification |
| --- | --- |
| **Server** | Linux (`x86_64` or `arm64`), recommended **≥ 2 vCPU / 2 GB RAM** (4 GB when enabling Cloud Drive + Port Previews) |
| **Runtime** | Docker Engine ≥ 24 + Docker Compose v2 (`docker compose version`) |
| **Domain & DNS** | Primary domain A/AAAA record pointing to this server (e.g. `aa.example.com`); add wildcard A record `*.preview.aa.example.com` if enabling Port Previews |
| **Firewall ports** | Open **TCP 80, TCP 443, UDP 443** (Caddy ACME HTTPS + HTTP/3); open **TCP 7000** (`frps` tunnel) when enabling `--profile previews` |

---

## Service Architecture

The default stack lives in [`docker/v3/compose.yml`](v3/compose.yml), sharing one primary domain `AA_DOMAIN` routed by [`docker/v3/Caddyfile`](v3/Caddyfile):

| Service | Responsibility | Path / Port |
| --- | --- | --- |
| **`caddy`** | Unified HTTPS ingress & reverse proxy (automatic Let's Encrypt TLS) | `:80` / `:443` |
| **`web`** | Next.js Web client (`web-v3`) | `https://<AA_DOMAIN>/` |
| **`control`** | Control-plane API, auth, tunnel tickets & push (`server-v3`) | `https://<AA_DOMAIN>/api/control/*` |
| **`router`** | MeshCall real-time signaling & device relay (`meshcall-router`) | `wss://<AA_DOMAIN>/mesh` |
| **`migrate`** | Runs Alembic `upgrade head` before `control` starts (Expand-First) | One-shot init job |
| **`postgres` / `redis`** | PostgreSQL 17 durable state + Redis 8 presence/digest bus | Internal container network only |
| **`s3`** (optional `--profile drive`) | Built-in S3-compatible storage (RustFS; external MinIO / S3 / R2 / TOS also supported) for Drive & `/d/*` short links | `https://<AA_DOMAIN>/aa-drive` |
| **`frps`** (optional `--profile previews`) | Localhost web port-preview tunnel server | TCP `:7000` + `*.AA_PREVIEW_DOMAIN` |
<!-- /aa:block -->

<!-- aa:block id="docker-readme.manual-steps" -->
---

## Step-by-Step Manual Deployment (Single Node)

### 1. Copy the environment template

```bash
git clone https://github.com/anywhere-labs/Agents-Anywhere.git
cd Agents-Anywhere/docker/v3
cp .env.example .env
```

### 2. Generate required secrets in `.env`

These 5 variables are mandatory:

- `AA_DOMAIN`: primary hostname, e.g. `aa.example.com` (**without** `https://`)
- `POSTGRES_PASSWORD`: strong random PostgreSQL password
- `AA_CONTROL_SECRET`: control-plane JWT signing secret (≥ 32 random bytes)
- `AA_ROUTER_PASSWORD`: plaintext password used by `control` to connect to `meshcall-router`
- `MESHCALL_ROUTER_AUTH`: router auth JSON whose `password_hash` matches `AA_ROUTER_PASSWORD` (`pbkdf2-sha256`, 600,000 iterations)

Generate all four secrets in one shot with Python and paste the output into `.env`:

```bash
python3 - <<'PY'
import hashlib, json, secrets

pg = secrets.token_urlsafe(24)
jwt_secret = secrets.token_hex(32)
router_pw = secrets.token_urlsafe(24)
salt = secrets.token_bytes(16)
dk = hashlib.pbkdf2_hmac("sha256", router_pw.encode(), salt, 600000)
auth = {
    "users": [{
        "username": "control",
        "password_hash": f"pbkdf2-sha256$600000${salt.hex()}${dk.hex()}",
        "roles": ["client", "server"],
        "register": ["*"],
        "call": ["*"],
    }]
}
print(f"POSTGRES_PASSWORD={pg}")
print(f"AA_CONTROL_SECRET={jwt_secret}")
print(f"AA_ROUTER_PASSWORD={router_pw}")
print(f"MESHCALL_ROUTER_AUTH='{json.dumps(auth, separators=(',', ':'))}'")
PY
```

### 3. Start the stack

```bash
# Core services (Caddy + Web + Control + Router + Postgres + Redis)
docker compose up -d

# Optional: also enable built-in Cloud Drive (RustFS) and Port Previews (frps)
# Before enabling previews, run `cp frps.toml.example frps.toml` and set non-empty
# AA_PREVIEW_FRP_PLUGIN_SECRET and AA_PREVIEW_TLS_ASK_SECRET in .env
docker compose --profile drive --profile previews up -d
```

> **Using prebuilt multi-arch GHCR images**: `compose.yml` builds `control`, `web`, and `router` locally by default. On smaller servers, replace `build:` with prebuilt multi-arch (`linux/amd64` + `linux/arm64`) images:
> - `ghcr.io/anywhere-labs/aa-control`
> - `ghcr.io/anywhere-labs/aa-web`
> - `ghcr.io/anywhere-labs/aa-router`

### 4. Verify health & bootstrap the first admin

```bash
# Confirm control plane returns HTTP 200 JSON
curl -sf https://<AA_DOMAIN>/api/control/healthz

# Retrieve the one-time setup token emitted on first empty-DB boot (or pre-set AA_CONTROL_SETUP_TOKEN in .env)
docker compose logs control | grep -i setup
```

Open `https://<AA_DOMAIN>` in your browser and register the initial admin account using that setup token (`AA_CONTROL_REGISTRATION_OPEN=false` by default, so public signup stays closed until an admin enables it or invites users).
<!-- /aa:block -->

<!-- aa:block id="docker-readme.clients-and-advanced" -->
---

## Connecting Clients to Your Self-Hosted Instance

- **Web**: open `https://<AA_DOMAIN>`.
- **Desktop / iOS / Android**: switch to **Custom Server** on the sign-in screen and enter `https://<AA_DOMAIN>`.
- **Linux / headless work machines (`anywhere-cli`)**:
  ```bash
  npm install -g anywhere-cli@beta
  anywhere-cli login --server https://<AA_DOMAIN>
  anywhere-cli serve
  ```

---

## Advanced Optional Modules & Configuration

Three optional modules involve S3 SigV4 presigning/sandboxing, wildcard FRP/Caddy preview tunnels, or OS-level push gateways. Every module's **why + how-to + troubleshooting** is documented in its dedicated guide:

> 👉 **[Advanced Self-Hosting Guide (S3 / MinIO Object Storage · FRP Port Previews · Push Notifications)](ADVANCED_FEATURES.en.md)**

Quick reference (full env var template in [`docker/v3/.env.example`](v3/.env.example)):

| Area | Key Env Vars / Files | Reference |
| --- | --- | --- |
| **Auth** | `AA_CONTROL_AUTH_MODE=local \| oidc`, `AA_CONTROL_REGISTRATION_OPEN` | Defaults to `local` (email/password); `oidc` requires `AA_CONTROL_OIDC_*` |
| **Object Storage / Drive (`--profile drive`)** | `AA_S3_ENDPOINT`, `AA_S3_PUBLIC_ENDPOINT`, `AA_S3_BUCKET`, `AA_S3_ACCESS_KEY_ID`, `AA_S3_SECRET_ACCESS_KEY`, `AA_S3_PATH_STYLE` | Built-in RustFS or external S3 / MinIO / R2 / TOS architecture, CORS, sandbox CSP & troubleshooting in [Advanced Guide › Object Storage](ADVANCED_FEATURES.en.md#1-object-storage--cloud-drive-s3--minio--rustfs--r2--tos) |
| **FRP Port Previews (`--profile previews`)** | `AA_PREVIEW_ENABLED=true`, `AA_PREVIEW_DOMAIN`, `AA_PREVIEW_FRP_SERVER_ADDR`, `AA_PREVIEW_FRP_PLUGIN_SECRET`, `AA_PREVIEW_TLS_ASK_SECRET`, `frps.toml` | Wildcard isolation, auth flow, wildcard cert renewal & troubleshooting in [Advanced Guide › FRP Port Previews](ADVANCED_FEATURES.en.md#2-frp-localhost-port-previews---profile-previews) and [`PREVIEW_WILDCARD_TLS.md`](v3/PREVIEW_WILDCARD_TLS.md) |
| **Offline Push Notifications** | `AA_WEB_PUSH_VAPID_*`, `AA_IOS_PUSH_PROVIDER`, `AA_JPUSH_*`, `AA_APNS_*` | VAPID keygen, official vs. self-built mobile app push boundary, E2EE contentless alerts & troubleshooting in [Advanced Guide › Push Notifications](ADVANCED_FEATURES.en.md#3-offline-push-notifications-web-push--jpush--apple-apns) |
| **Tokens Anywhere** | `AA_TOKENS_URL`, `AA_TOKENS_URLS`, `AA_TOKENS_CLIENT_ID`, `AA_TOKENS_CLIENT_SECRET`, `AA_TOKENS_ENCRYPTION_SECRET` | Optional one-click Tokens Anywhere integration in Model Gateway |
| **Multi-Node HA Cluster** | [`docker/v3/compose.cluster.yml`](v3/compose.cluster.yml), `AA_CONTROL_WORKERS`, `AA_ROUTER_CLUSTER_KEY` | 3-node multi-worker + clustered MeshCall router; size pools so `nodes × workers × (pool + overflow) < max_connections` |
<!-- /aa:block -->

<!-- aa:block id="docker-readme.ops-and-local" -->
---

## Upgrading, Backups & Troubleshooting

### Upgrade steps
1. **Back up `.env` and PostgreSQL**:
   ```bash
   docker compose exec -T postgres pg_dump -U aa aa > aa-backup-$(date +%F).sql
   ```
2. **Pull updates and restart**:
   ```bash
   git pull
   docker compose pull
   docker compose up -d --build
   ```
   The built-in `migrate` container automatically runs `alembic upgrade head` before `control` starts (all v3 migrations are strictly Expand-First). See [docs/upgrading.md](../docs/upgrading.md) for release-specific checks.

### Common issues
- **Caddy fails to issue TLS certificates**: verify DNS A/AAAA records point to this host and firewall/security groups allow `80/tcp` and `443/tcp`.
- **Devices cannot connect to `wss://<AA_DOMAIN>/mesh`**: confirm `MESHCALL_ROUTER_AUTH` was hashed from the exact same `AA_ROUTER_PASSWORD` and any upstream proxy forwards WebSocket `Upgrade` headers.
- **`--profile previews` fails to start or issue preview certs**: ensure `frps.toml` was copied from `frps.toml.example` and both `AA_PREVIEW_FRP_PLUGIN_SECRET` and `AA_PREVIEW_TLS_ASK_SECRET` are non-empty in `.env` (both fail closed by default).

---

## Local Development Infrastructure (Postgres + Redis)

For running `server-v3` and `pytest` locally (bound strictly to `127.0.0.1`: `55432` / `56379`):

```bash
docker compose -f docker/docker-compose.local.yml up -d postgres redis
```

See [Server v3 README](../server-v3/README.md), [Env Vars & Ports](../docs/en/env-and-ports.md), and [Orches & MCP Reference](../docs/en/orches-and-mcp.md) for backend contracts and ops details.
<!-- /aa:block -->
