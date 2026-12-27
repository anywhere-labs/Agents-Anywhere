<!-- aa:block id="proto.overview" -->
# Protocols, RPCs & Contracts Reference

> [简体中文版本](../zh-CN/protocols-and-contracts.md) · Applies to: v3 mainline (`3.0.0-beta.9`)

Agents Anywhere v3 enforces **Code-as-Contract**: all MeshCall service definitions originate from TypeScript Zod schemas (`connector-v3`) or Python Pydantic models (`server-v3`). Never hand-edit generated artifacts.

### Contract Generation & Sync Pipeline

```text
connector-v3/src/services/*.ts (Zod)
  └─ corepack yarn contracts:generate
     └─ connector-v3/generated/{aa-v3-connector.meshcall.json, clients/*.ts}
        ├─ web-v3:     corepack yarn contracts:sync     → web-v3/lib/generated/
        ├─ desktop-v3: corepack yarn contracts:generate → desktop-v3/src/generated/
        ├─ ios-v3:     ./ios-v3/scripts/sync-contracts.sh → AAClientCore/Generated/
        └─ android-v3: ./android-v3/scripts/sync-contracts.sh → core/.../generated/

server-v3/aa_control/{rpc,api}/*.py (Pydantic)
  └─ MESHCALL_STRICT=1 uv run python scripts/export_contracts.py
     └─ server-v3/generated/{aa-v3-control.meshcall.json, openapi.json}
        ├─ ios-v3:     ./ios-v3/scripts/sync-contracts.sh
        └─ android-v3: ./android-v3/scripts/sync-contracts.sh
```
<!-- /aa:block -->

<!-- aa:block id="proto.connector-rpcs" -->
## Connector v3 MeshCall Services (145 Methods + AAP v0.1)

Full machine-readable schema: [`connector-v3/generated/aa-v3-connector.meshcall.json`](../../connector-v3/generated/aa-v3-connector.meshcall.json).

| Service | Methods | Exposed On | Collaborator ACL | Key Method Groups |
| --- | ---: | --- | --- | --- |
| **`aa.v3.LocalAdmin`** | 46 | `LocalMesh` only (`127.0.0.1`) | Unreachable | Lifecycle (`status`, `watch_status`, `shutdown`), RFC 8628 login (`login_start/poll/watch`, `get_access_token`, `logout`), online/mode (`online`, `offline`, `switch_mode`), local MCP & proxy (`set_mcp_policy`, `get_local_mcp`, `set_service_proxy`), pairing & peers (`watch_pairings`, `resolve_pairing`, `list/add/revoke_client`), LAN host & peer management (`lan_status/update_settings/create_pairing_qr/discover/probe/peer_*`) |
| **`aa.v3.DeviceAdmin`** | 10 | `RemoteMesh` only (control plane) | Denied | `ping`, `close_tunnel_sessions`, `check_update`, `rename`, `set_color`, `force_logout`, `revoke_collaborator_clients`, `pairing_start/reveal/status` |
| **`aa.v3.Agents`** | 32 | Local / Remote / LAN | Read-only list & status (no install/update/settings/Model Gateway) | Discovery & lifecycle (`list`, `watch`, `refresh_scan`, `enable/disable/restart`, `add/remove_custom`), install/update (`install`, `check_updates`, `update`), auth (`sign_in`, `cancel_sign_in`, `auth_status`, `sign_out`), native Model Gateway (`list/inspect/diff/apply/restore_agent_config`, `list/upsert/delete_local_profile`, `subscription_usage`) |
| **`aa.v3.Device`** | 41 | Local / Remote / LAN (scoped subset) | Projects, session metadata, FS, Git, attachments allowed; settings, host updates, peers, `lan_*` denied | Device info/settings (`info`, `update_settings`), projects & session sidecars (`*_project`, `set_session_pinned/archived`, `reorder_session`, `mark_session_read`, `*_session_tab`, `rename_session`), FS & Git (`fs_list/search/stat/read/write/mkdir`, `git_status/diff`), attachments & Drive (`save_attachment`, `fetch/push_drive_file`), remote host updates (`get/check/start/cancel/install_update`), 1-hop LAN relay (`lan_list_peers`, `lan_set_peer_relay`, `lan_relay_unary/stream/terminal_attach`) |
| **`aa.v3.Terminals`** | 8 | Local / Remote / LAN | Allowed | `list`, `create`, `exec_command`, `read_output`, `write_input`, `resize`, `close`, `attach` (`@xterm/headless` snapshot + `seq` resume) |
| **`aa.v3.Logs`** | 2 | Local / Remote | **Denied** | `list`, `watch` |
| **`aa.v3.Previews`** | 6 | Local / Remote (**No LAN**) | Private previews only | `list`, `list_ports`, `open`, `update`, `close`, `watch` |
| **`aap.v1.Agents` & `aap.v1.Sessions`** | AAP v0.1 | Local / Remote / LAN | Allowed | Unified streaming timeline, full first-frame snapshot + idempotent updates, approvals/forms, queue/steer/fork/rewind, compaction (defined in [`anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol), mounted at `vendor/aap/` & `alpha/vendor/aap/`) |
<!-- /aa:block -->

<!-- aa:block id="proto.control-rpcs" -->
## Server v3 Control Plane RPCs (`aa.v3.Control`, 18 Methods)

Full schema: [`server-v3/generated/aa-v3-control.meshcall.json`](../../server-v3/generated/aa-v3-control.meshcall.json).

| Group | Methods | Role & Boundary |
| --- | --- | --- |
| **Fleet Management** | `list_devices`, `get_device`, `rename_device`, `set_device_color`, `delete_device`, `watch_devices`, `ping_device`, `check_device_update` | Owner & collaborator device listings, live online presence, remote update checks |
| **Tunnel Tickets & Revocation** | `open_tunnel`, `revoke_tunnel` | Mints scoped tickets covering all 7 business services (collaborators automatically receive `TunnelScope` ACL); revocation immediately tears down tunnels |
| **SAS Pairing Relay** | `pairing_start`, `pairing_reveal`, `pairing_status` | Blind relay to target `aa.v3.DeviceAdmin`; zero access to private keys or verification codes |
| **Normal-Mode Digests & Push** | `list_sessions`, `list_sessions_once`, `presence`, `register_client_push_token`, `notify_push` | Redis digest cache for `normal` devices only; `encrypted` devices are never cached and push payloads strip snippets & `session_id` |
<!-- /aa:block -->

<!-- aa:block id="proto.http-api" -->
## Server v3 HTTP API Endpoint Groups (96 Paths)

Full OpenAPI spec: [`server-v3/generated/openapi.json`](../../server-v3/generated/openapi.json) (mounted behind `/api/control/*` in production, except root `/d/<code>` short links and `/.well-known/*`).

| Prefix | Paths | Auth Tier | Responsibility |
| --- | ---: | --- | --- |
| `/auth/*` | 18 | Public / `full` / `device` | `local` password auth + initial admin bootstrap, OIDC PKCE callback, unified RFC 8628 Device Flow (`start/preview/claim/poll`), mobile QR login, token refresh & logout |
| `/devices/*` | 8 | `full` / `device` | Client-generated UUID registration (409 retry), mandatory `mode_hint` (`normal\|encrypted`) & `e2e_public_key_hint`, device metadata & settings |
| `/shares/*` | 2 | `full` | Cross-account device sharing invite creation/acceptance/revocation & collaborator list (max 20/device) |
| `/providers/*` | 2 | `full` | Account-level multi-protocol Model Gateway provider sync (server-encrypted or client PIN AEAD envelopes) |
| `/drive/*` | 16 | `full` / Public (`/d/<code>`) | S3/RustFS SigV4 presigned uploads/downloads, folder hierarchy (`/Transfers` + `/Orches`), quota enforcement, revocable public short download links (`/d/<code>`) |
| `/assistant/*` | 8 | `full` | Orches conversation sync, KEK/DEK PIN encryption envelopes, Tokens Anywhere PKCE key reuse |
| `/previews/*` | 3 | `full` | 3-tier policy (global → entitlements → per-user admin override) port preview CRUD & `__Host-aa_preview` gateway auth |
| `/push/*` | 7 | `full` | Push capability discovery (`/push/config`), JPush/APNs/Web Push & iOS 17.2+ Live Activity Push-to-Start token registration (`/push/live-activity-start-token`), unified category & shared-activity preferences (`/push/preferences`) |
| `/mcp/*`, `/oauth/*`, `/.well-known/*` | 8 | OAuth 2.1 PKCE / `full` | Cloud Streamable HTTP `/mcp` (22 tools, `normal` + `allow_mcp` only), RFC 9728/8414 discovery, dynamic client registration & grant revocation |
| `/admin/*`, `/announcement` | 18 | `admin` / `full` | Live KPIs, daily analytics trends, user/fleet administration, metadata-only audit logs, runtime toggles, preview admin & announcements |
| `/internal/*`, `/healthz`, `/readyz` | 6 | Internal Secret / Public | `frps` HTTP plugin verification (requires non-empty `AA_PREVIEW_FRP_PLUGIN_SECRET`), preview proxy internal auth, liveness/readiness probes |
<!-- /aa:block -->

<!-- aa:block id="proto.ssot-vectors" -->
## Shared SSOT Contracts & Test Vectors (`contracts/aa-v3/`)

When updating any cross-language rule or cryptographic framing, **edit the JSON contract first**, then update and test every consuming runtime:

| File | Contract Scope | Verified By |
| --- | --- | --- |
| `sas-vectors.json` | Commit-Reveal + 8-char Crockford Base32 SAS framing & hash vectors | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `session-merge-vectors.json` | Cross-device session merge, title precedence & recency sorting | `web-v3`, `ios-v3`, `android-v3` |
| `collaborator-acl.json` | Collaborator method-level allowlist & forbidden services/methods | `server-v3`, `connector-v3` |
| `device-palette.json` | 16-swatch semantic palette order, notification hex & primary-8 UTF-16 `* 31` hash fallback | `server-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `composer-mentions-vectors.json` | `@[label](#rN)` + `<aa-refs>` prompt compile & parse golden vectors | `web-v3`, `ios-v3`, `android-v3` |
| `lan-tunnel-proof-vectors.json` | Local Direct `Noise_IK` tunnel proof & anti-replay verification vectors | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `notifications-and-live-activity.json` | 7 canonical event types, stable `event_id` & E2EE `enc:<sha256_24>` dedup, foreground/background channel routing, multi-session Live Activity 5-tier priority & `alert_focus`, E2EE/collaborator redaction | `server-v3`, `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
<!-- /aa:block -->

<!-- aa:block id="proto.migrations-and-compat" -->
## Database Migrations (`v3_1`–`v3_13`) & Backward-Compatibility Redlines

`server-v3/migrations/versions/v3_N.py` forms a strict linear **Expand-First** chain:

| Migration | Summary |
| --- | --- |
| `v3_1` | Initial clean AA v3 control plane schema |
| `v3_2` | Large-scale admin search indexes & daily analytics rollups |
| `v3_3` | Per-user Tokens Anywhere site origin on `assistant_tokens_connections` |
| `v3_4` | Synced OAuth/OIDC plan & entitlements on `users` |
| `v3_5` | Persistent device indicator color on `devices` |
| `v3_6` | Per-user announcement read timestamp for cross-device dismissal |
| `v3_7` | Account-level synced model providers table (`user_model_providers`) |
| `v3_8` | Multi-protocol v2 profiles & Tokens Anywhere model overrides |
| `v3_9` | Cross-user device sharing (`device_shares`, `device_share_invites`) |
| `v3_10` | `users.notify_shared_activity` opt-in column (default off) |
| `v3_11` | `drive_share_links` for revocable public Cloud Drive short links (`/d/<code>`) |
| `v3_12` | Persistent deletion tombstones (`deleted`, `deleted_at`) on `assistant_conversations` |
| `v3_13` | Per-category synced notification preference columns on `users` (`notify_on_approval`, `notify_on_question`, `notify_on_complete`, `notify_on_error`, `notify_sound`, default enabled) |

**Production Mixed-Version Redlines**:
1. **Additive responses only; new fields MUST be optional**: Swift `Codable` and Kotlin `kotlinx.serialization` (`ignoreUnknownKeys = true`) must decode new fields optionally and degrade gracefully when absent.
2. **Graceful degradation on new RPCs**: Newer clients calling methods absent on older Connectors (e.g., `fs_mkdir`, `lan_*`) must catch `UNIMPLEMENTED` / `method_not_found` without breaking the page.
3. **Regression unit test required**: Every optional field added to a cross-stack payload needs a unit test verifying an older payload omitting that field decodes cleanly.
<!-- /aa:block -->

<!-- aa:block id="proto.specialized-specs" -->
## Specialized Wire-Protocol Specifications

Deep wire-level specifications maintained under `docs/v3/`:
- **Local Direct (LAN Mode) & 1-Hop Relay**: [`docs/v3/lan-mode-spec.md`](../v3/lan-mode-spec.md) (`LanGateway` HTTP/WS endpoints, mDNS, `aa-lan://v1`, ECDH+HMAC proofs, `aa-lan-hop` enforcement, anti-detour)
- **Mobile Embedded WebView Bridge (`aa.native/3`)**: [`docs/v3/mobile-bridge-v3.md`](../v3/mobile-bridge-v3.md) (iOS `WKURLSchemeHandler` / Android `WebMessageListener` + `WebViewAssetLoader`, CSP, dual-channel message specs)
- **Desktop Local Install Discovery Contract (`desktop-v3.json` v1)**: [`docs/v3/desktop-install.md`](../v3/desktop-install.md)
- **Session Title Generation Rules**: [`docs/v3/session-titles.md`](../v3/session-titles.md)
<!-- /aa:block -->
