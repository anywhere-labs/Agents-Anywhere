# Agents Anywhere v3 Control Plane (`server-v3`)

Lightweight, privacy-preserving control plane for Agents Anywhere v3. Hosts HTTP auth/device/drive/assistant/MCP/preview/admin APIs on FastAPI and the MeshCall v0.5 `aa.v3.Control` RPC service.

## Implemented Capabilities

- **Auth & Unified RFC 8628 Device Flow** (`/auth/*`): Supports `local` (PBKDF2 password + first-admin bootstrap) and `oidc` (JWKS + periodic upstream status/entitlements re-check). Unified `/auth/device/{start,preview,claim,poll}` issues two server-signed token tiers:
  - `device`: CLI/automation business access (explicitly forbidden from `/auth/device/claim|preview`, `/mcp/grants*`, `/oauth/authorize`, `/assistant/encryption*`, `/assistant/tokens`, `/admin/*`).
  - `full`: Full user session for Desktop SSO and Web.
- **Device Lifecycle, Tunnels, Presence & SAS Pairing Relay** (`/devices/*`, `aa.v3.Control`):
  - Client-generated UUID `device_id` (409 conflict retry), mandatory `mode_hint` (`normal` | `encrypted`), mandatory `e2e_public_key_hint` for encrypted devices.
  - Tunnels scoped across all 7 v3 business services (`aap.v1.Agents`, `aap.v1.Sessions`, `aa.v3.Agents`, `aa.v3.Terminals`, `aa.v3.Device`, `aa.v3.Logs`, `aa.v3.Previews`).
  - `pairing_start`, `pairing_reveal`, `pairing_status` relay to `aa.v3.DeviceAdmin` (zero access to private keys or SAS verification codes).
  - Classic-mode Redis digest cache for normal devices only (never PG, never encrypted devices).
- **Port Previews** (`/previews*`, `/internal/frps/handler`, `/internal/previews/*`, `/admin/previews*`): 3-tier policies (global -> entitlements -> per-user admin overrides), `frps` HTTP plugin verification, and host-only `__Host-aa_preview` gateway auth.
- **Admin Console & Analytics** (`/admin/*`, `/announcement`): Real-time KPIs (`/admin/analytics/live`), daily usage trends (`/admin/analytics/trends`), users & fleet device management, metadata-only audit logs, runtime toggles, and site-wide announcements.
- **Cloud Drive, Device Sharing, Portable Assistant (Orches), MCP & Push**: Presigned S3/R2 filesystem (`/Transfers` + `/Orches`) with revocable public short download links (`/d/<code>`), time-limited device share invites with live collaborator presence & opt-in shared notification preferences, whole-conversation sync + KEK/DEK envelope + Tokens Anywhere reuse, OAuth 2.1 PKCE `/mcp` over `aap.v1.Sessions` (normal devices with `allow_mcp` only), and JPush (Android/iOS), APNs, & Web Push (VAPID) retry pipeline (`/push/*`).

## Quick Start (Local Development)

```bash
cd server-v3
uv sync --group dev

# Run Alembic migrations against PostgreSQL
AA_CONTROL_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere \
  uv run alembic upgrade head

# Start server (default dev port 8787, matching docs/development.md & web-v3 proxy)
uv run uvicorn aa_control.main:app --host 127.0.0.1 --port 8787 --reload
```

## Verification & Contract Export

```bash
cd server-v3
uv run ruff check aa_control migrations scripts tests
MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check
MESHCALL_STRICT=1 uv run pytest -q
```

## Source Layout & Layering

`tests/test_architecture.py` enforces strict layering (`api/` & `rpc/` → `services/` → `core/` & `infra/`):

| Directory | Responsibility |
| --- | --- |
| `aa_control/api/` | 95 FastAPI HTTP/SSE paths across `/auth`, `/devices`, `/drive`, `/assistant`, `/providers`, `/shares`, `/previews`, `/push`, `/mcp`, `/oauth`, `/admin`, `/internal`, `/announcement`, `/healthz`, `/readyz` |
| `aa_control/rpc/` | MeshCall v0.5 `aa.v3.Control` service (18 methods: device fleet, tunnel tickets, SAS pairing relay, session digests, presence, push) |
| `aa_control/services/` | Domain business logic (auth/OIDC, tunnel scope & collaborator ACL, Drive presigned URLs & `/d/<code>` short links, Orches sync, previews, push dispatch) |
| `aa_control/core/` | `config.py` (181 settings / ~170 `AA_*` env vars), security/JWT, entitlements, error codes, shared types |
| `aa_control/infra/db/repos/` | Domain-split async SQLAlchemy repositories (`users`, `devices`, `shares`, `mcp`, `drive`, `drive_fs`, `assistant`, `providers`, `previews`, `system` + `rows.py`) behind thin `repositories.py` facade, plus `admin_repository.py` |
| `aa_control/infra/push/` | Platform push & Live Activity senders (`apns`, `jpush`, `webpush`, `dispatcher`, `worker`, `payload` with encrypted constant-only rebuild) |
| `aa_control/infra/` | `redis_store.py` (atomic Lua presence/digest/device-flow/push bus), `router_pool.py` (MeshCall router cluster pool), `object_store.py` (S3/RustFS), `oidc.py`, `tokens_client.py` |
| `migrations/versions/` | Linear Expand-First Alembic migrations `v3_1.py` through `v3_11.py` |
| `generated/` | Auto-exported `aa-v3-control.meshcall.json` and `openapi.json` (checked by `scripts/export_contracts.py --check`) |

## Notes

- Never commit `uv.lock`.
- Encrypted device content is never cached in Redis or persisted in PostgreSQL.
- Docker Compose deployment templates live in [docker/v3/compose.yml](../docker/v3/compose.yml).
- Full architecture, API/RPC index & env var tables: [Architecture Reference (EN)](../docs/en/architecture.md) · [Protocols & Contracts (EN)](../docs/en/protocols-and-contracts.md) · [Env Vars & Ports (EN)](../docs/en/env-and-ports.md) · [中文架构参考](../docs/zh-CN/architecture.md).
