<!-- aa:block id="arch.topology" -->
# Agents Anywhere v3 Full-Stack Architecture Reference

> [简体中文版本](../zh-CN/architecture.md) · Applies to: v3 mainline (`3.0.0-beta.9`) · Status: **Living Architecture Reference**

Agents Anywhere v3 follows a **"local execution + lightweight privacy-preserving control plane + typed streaming Mesh tunnels"** architecture: all coding agents, repositories, filesystems, and interactive PTY terminals execute on the user's own work machine (`connector-v3`); the control plane (`server-v3`) handles accounts/OIDC, tunnel tickets, presigned Cloud Drive URLs, port-preview auth, sharing/push, and ephemeral normal-mode digests; clients communicate with devices over typed MeshCall v0.5 tunnels.

```mermaid
flowchart TB
    subgraph Clients["Clients"]
        Web["web-v3 Standalone<br/>Browser · grey lock (web_browser)"]
        Desktop["desktop-v3 Electron<br/>app://aa/ · green lock (verified_app)"]
        Mobile["ios-v3 (Swift 6) / android-v3 (Kotlin)<br/>Native Shell + out-mobile WebView (aa.native/3)"]
        Orches["orches Go CLI / External MCP"]
    end

    subgraph Cloud["Control Plane & Edge Relay (Cloud / Self-Hosted)"]
        Control["server-v3 (FastAPI + aa.v3.Control)<br/>PG 17 · Redis 8 · S3/RustFS · FRPS · APNs/JPush"]
        EdgeRouter["meshcall-router (Edge wss /mesh)"]
    end

    subgraph Host["Work Machine (connector-v3 / anywhere-cli)"]
        LocalMesh["LocalMesh (127.0.0.1)<br/>LocalAdmin + 7 Business Services"]
        RemoteMesh["RemoteMesh (Explicit Online)<br/>DeviceGate + DeviceAdmin + 7 Services"]
        LanMesh["LanMesh (LanGateway :17420)<br/>Mandatory Noise_IK + 1-Hop Relay"]
        Hub["MultiAgentAapHub<br/>5 Native AAP + 14 ACP + Custom"]
        Cfg["Native Model Gateway Engine<br/>13 Agents Atomic Config + Backup"]
        DB["node:sqlite Dual DB<br/>state.db (truth) + cache/cache.db"]
    end

    Desktop -->|"127.0.0.1 mtun (no pairing)"| LocalMesh
    Orches -->|"127.0.0.1:18940 Loopback Fast-Path"| LocalMesh
    Clients -->|"HTTP / SSE / OAuth 2.1 /mcp"| Control
    Clients <-->|"TLS or Noise_IK E2EE Tunnel"| EdgeRouter
    EdgeRouter <--> RemoteMesh
    Desktop & Mobile <-.->|"LAN / Tailscale (Offline OK)"| LanMesh
    LocalMesh & RemoteMesh & LanMesh --> Hub & Cfg & DB
```
<!-- /aa:block -->

<!-- aa:block id="arch.three-meshes" -->
## Three-Mesh Physical Isolation

`connector-v3` separates distinct trust domains into three physically isolated Mesh channels with independent service registration and enforcement (source: `connector-v3/src/host/connector-host.ts`, `local-router-host.ts`, `src/runtime/lan/`):

| Channel | Listener / Target | Registered Services | Auth & Transport | Hard Isolation Redlines |
| --- | --- | --- | --- | --- |
| **`LocalMesh`** | Embedded `meshcall-router` bound strictly to `127.0.0.1:<ephemeral>`, no anonymous users | `aa.v3.LocalAdmin` (46 methods) + 7 business services | Local `admin_token` / `open_local_tunnel` (`mtun_...`), no SAS pairing | Never binds non-loopback interfaces; single-instance `wx` lock + liveness probe enforces single-writer invariant |
| **`RemoteMesh`** | Outbound to cloud `meshcall-router` (`wss://<domain>/mesh`) only when explicitly brought online | `aa.v3.DeviceAdmin` (10 methods) + 7 business services | `normal` (TLS + control ticket) or `encrypted` (mandatory `Noise_IK` + approved peer allowlist) | Enforced by `DeviceGate` (`src/security/device-gate.ts`): rejects unpaired peers, applies collaborator ACL, hard-blocks cloud MCP on encrypted devices |
| **`LanMesh`** | Single-port `LanGateway` (default `:17420`, fallback `17420..17440`) + isolated `LanRouterHost` | Business subset (sessions, agents, files, terminals, LAN 1-hop relay) | Mandatory `Noise_IK_25519_AESGCM_SHA256` (one-time QR token or 8-char SAS) + dedicated `lan_identity` | **Zero account authority**: never registers or allows `LocalAdmin`, `DeviceAdmin`, `Previews`, Cloud Drive (`fetch/push_drive_file`), host updates, or `lan_set_peer_relay` |

The 7 core business services: `aap.v1.Agents`, `aap.v1.Sessions`, `aa.v3.Agents`, `aa.v3.Terminals`, `aa.v3.Device`, `aa.v3.Logs`, and `aa.v3.Previews`.
<!-- /aa:block -->

<!-- aa:block id="arch.auth-and-security" -->
## Authentication & Four Orthogonal Security Boundaries

v3 keeps four independent security mechanisms strictly separated—never conflate their trust models when modifying code:

1. **Control-Plane Auth & Two Token Tiers (`server-v3/aa_control/services/auth*`)**:
   - Supports `local` (PBKDF2 passwords + first-run setup token for initial admin bootstrap) and `oidc` (external OIDC/JWKS + periodic upstream status/entitlement re-check). v3 intentionally does **not** act as a general IdP.
   - Unified RFC 8628 Device Flow (`/auth/device/{start,preview,claim,poll}`) issues two server-signed tiers by `access_level`:
     - `full`: complete user session for Web / Desktop / Mobile;
     - `device`: headless CLI / automation tier, explicitly denied on `/auth/device/claim|preview`, `/mcp/grants*`, `/oauth/authorize`, `/assistant/encryption*`, `/assistant/tokens`, and `/admin/*`.
2. **Device Protection Levels & Client Trust Tiers**:
   - **`normal` (Standard Protection)**: TLS in transit; cloud never persists conversation bodies or source files; caches only ephemeral session titles, device names, agent names, and to-do progress in **Redis** (never PostgreSQL) to power cross-device lists, notification previews, Live Activities, and optional cloud MCP.
   - **`encrypted` (End-to-End Encryption)**: `Noise_IK_25519_AESGCM_SHA256` (X25519 / AES-256-GCM / SHA-256) + Commit-Reveal 8-char Crockford Base32 SAS (`contracts/aa-v3/sas-vectors.json`). Once pinned (`require_e2ee: true`), if the server ever reports `normal`, the client MUST halt connection and raise a downgrade warning.
   - **Green Lock vs. Grey Lock**: Signed native clients (Desktop `app://aa/`, iOS, Android) carry `trust_tier: "verified_app"` (green lock); browser sessions always carry `trust_tier: "web_browser"` (grey lock, because frontend JS is fetched from the web host on every load).
3. **Account Sync Encryption (PIN)**:
   - Protects only cloud-synced Model Gateway profiles (`user_model_providers`) and Orches conversations/VFS; completely separate from device `Noise_IK` tunnels.
   - Client derives a KEK via PBKDF2 from any user passphrase to wrap a random DEK, encrypting envelopes with AES-256-GCM before upload. Never block weak passwords—show only a calm advisory.
4. **Collaborator Method-Level ACL (`contracts/aa-v3/collaborator-acl.json`)**:
   - Enforced symmetrically in both `server-v3` (`TunnelScope`) and `connector-v3` (`DeviceGate`), denying collaborators access to `Logs`, agent install/update/Model Gateway, `DeviceAdmin`, device setting mutations, host updates, and all `lan_*` methods.
<!-- /aa:block -->

<!-- aa:block id="arch.agent-hub" -->
## Multi-Agent Hub (AAP v0.1 + ACP) & Dual SQLite Storage

Primary source: `connector-v3/src/runtime/agents/multi-agent-aap-hub.ts`, `src/storage/`, `vendor/aap/`.

- **19 Built-In Agents + Custom ACP / AAP**:
  - **First-party Native AAP (5)**: Claude Code, Codex, DeepSeek Harness (DSH), WorkBuddy, Pi (via `@anywhere-labs/aap` and native adapter packages in the `vendor/aap/` Git Submodule; Alpha mounts its own independent `alpha/vendor/aap/`).
  - **Built-in ACP Catalog (14)**: Antigravity (native-enhanced ACP), Oh My Pi (`omp`), OpenCode, Cursor CLI, GitHub Copilot, Qoder, CodeBuddy, Qwen Code, Kimi Code, MiniMax Code, Kilo Code, Goose, Amp, Auggie (via `@anywhere-labs/aap-adapter-acp`).
  - Clients MUST be **capability-driven** (inspect declared agent capabilities rather than branching on hardcoded `agent_id` strings).
- **Composite Session IDs & Sidecar Overlay**:
  - Sessions are addressed globally as `<agent_id>:<native_session_id>`; workbench metadata (pins, Fractional Indexing manual order, read watermarks, archive flags, project bindings) overlays native sessions via `ext["aa/*"]`.
  - New sessions omit preset titles; Codex defaults to an async post-turn model call for title generation ([session-titles.md](../v3/session-titles.md)), and falls back to read-only with one-click takeover retry when another local Codex process holds the writer lock.
- **Physical Dual-SQLite Separation (`0600` + WAL)**:
  - `~/.agents-anywhere/connector-v3/state.db`: non-reconstructible truth only (device identity, approved peers, projects, sidecars, first-takeover Model Gateway backups). **Never stores message bodies.**
  - `~/.agents-anywhere/connector-v3/cache/cache.db`: disposable cache for agent scans, 6-hour version check results, capabilities, and session lists (`anywhere-cli cache clear`).
<!-- /aa:block -->

<!-- aa:block id="arch.model-gateway" -->
## Native Direct Model Gateway Engine (13 Agents)

Primary source: `connector-v3/src/runtime/agent-config/`, `server-v3/migrations/versions/v3_7.py` & `v3_8.py`, `web-v3/components/workbench/account-providers-settings.tsx`.

- **Replaces legacy local proxy / CC Switch injection**: Zero background proxy ports. Atomically writes each agent's own native config files so external terminal invocations keep working 100% directly even after Desktop quits.
- **Coverage (13 direct-write + 7 read-only inspect)**:
  - **Native direct-write (13)**: Claude Code, Codex, Antigravity, Pi, Oh My Pi (`~/.omp/agent/models.yml` + `config.yml`), OpenCode, Kilo Code, Kimi Code, Qwen Code, Goose, MiniMax Code, GitHub Copilot, and Gemini CLI.
  - **Account-only read-only inspect (7)**: DSH, Cursor, WorkBuddy, CodeBuddy, Qoder, Amp, Auggie (status probed read-only; never force-written).
- **Immutable First-Takeover Backup**: The first transition from official sign-in or an external setup into Model Gateway captures a snapshot of affected fields; subsequent switches between profiles never overwrite that baseline, ensuring `restore` always returns cleanly to the original state.
- **Online / Offline Dual Mode**: `anywhere-cli config` and `anywhere-cli profile` route through `LocalAdmin` RPC when the daemon is running and fall back to direct disk read/write when stopped; signed-in accounts sync profiles via `user_model_providers` (optionally PIN-encrypted).
<!-- /aa:block -->

<!-- aa:block id="arch.lan-and-sharing" -->
## Local Direct (1-Hop LAN Relay) & Device Sharing

- **Local Direct & Strict 1-Hop Relay** (full wire spec in [docs/v3/lan-mode-spec.md](../v3/lan-mode-spec.md)):
  - Single-port `LanGateway` multiplexes `/lan/{hello,pair/*,tunnel/open}` and raw `/mesh` WebSocket upgrades; supports optional mDNS (`_agents-anywhere._tcp.local.`) and `aa-lan://v1` one-time QR codes.
  - Candidate endpoints sort as `custom > lan > vpn (Tailscale/CGNAT 100.64.0.0/10) > mdns` with Happy Eyeballs parallel racing; tunnels authenticate with ECDH+HMAC anti-replay proofs (`contracts/aa-v3/lan-tunnel-proof-vectors.json`).
  - **Hard 1-Hop & Anti-Detour Redlines**: A relay host A can expose paired LAN peer B to the owner's other clients (via cloud owner tunnel or LAN) at strictly 1 hop (`aa-lan-hop`); both A and B hard-block a 2nd hop. Matching on `device_id` and opaque `cloud_device_id` prevents adding or relaying any machine already present in the primary device list.
  - **Privacy Isolation**: LAN peers are **never** visible or callable by shared collaborators or cloud MCP.
- **Cross-Account Device Sharing** (`v3_9` / `v3_10`):
  - Reusable time-limited invite links (1h / 24h / 7d / 30d; up to 20 collaborators per device; link expiry does not revoke existing collaborators) with live presence counts; E2EE machines still require 8-char SAS pairing after invite acceptance.
  - Removing a collaborator or disabling sharing triggers `DeviceAdmin/revoke_collaborator_clients` to immediately terminate all active tunnels and streams.
<!-- /aa:block -->

<!-- aa:block id="arch.desktop-and-mobile" -->
## Desktop Host & Native Mobile (`aa.native/3`) Architecture

- **Desktop v3 (`desktop-v3/`)**:
  - Minimal Electron main process (`contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`) validating every IPC sender origin against `app://aa/`. `app-protocol.ts` serves the `web-v3` static export (`AA_DESKTOP_EXPORT=1`) and proxies `/api/control/*` (stripping `Origin`/`Cookie`).
  - `connector-supervisor.ts` probes `local-admin.json`: `managed` (spawns via `ELECTRON_RUN_AS_NODE=1`, shuts down cleanly by closing stdin), `attached` (joins a compatible external CLI without killing it on quit), or `conflict` (prompts user on version mismatch).
  - Writes `~/.agents-anywhere/desktop-v3.json` ([desktop-install.md](../v3/desktop-install.md)) for external integrations (such as DSH) to detect installs and silent-launch with `--hidden`.
- **iOS (`ios-v3/`) & Android (`android-v3/`) Hybrid Native Architecture**:
  - **Single Native State Brain**: Swift 6 `AAClientCore` (Keychain `AfterFirstUnlockThisDeviceOnly`) and Kotlin `:core` (AndroidKeyStore) own all tokens, X25519 keys, TrustStore, `Noise_IK` tunnel pools, SAS state machines, and push routing. **The WebView holds zero tokens/keys and makes zero network requests** (`connect-src 'none'` CSP).
  - **Shared Next.js Static Embed Bundle**: Built from `web-v3` via `AA_MOBILE_EMBED=1 corepack yarn mobile:build` (`out-mobile/`) and driven over the bidirectional `aa.native/3` bridge ([docs/v3/mobile-bridge-v3.md](../v3/mobile-bridge-v3.md)) for AAP/Terminal streams, allowlisted RPC proxy, and native overlay takeover (`ui.confirm/menu/prompt/toast/image_viewer`).
  - **CSS Isolation Redline**: Mobile WebView overrides must stay strictly inside `html[data-mobile-embed="true"]` or `components/mobile-embed/*`, never inside shared `web-v3/components/ui/*` primitives (enforced by `web-v3/tests/design-discipline.test.ts`).
<!-- /aa:block -->

<!-- aa:block id="arch.client-parity" -->
## Cross-Client Feature Parity Matrix

Check this matrix before designing or changing any multi-client capability:

| Capability | Web (`web-v3`) | Desktop (`desktop-v3`) | iOS (`ios-v3`) | Android (`android-v3`) | `anywhere-cli` | `orches` CLI |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| Trust tier (lock icon) | Grey `web_browser` | Green `verified_app` | Green `verified_app` | Green `verified_app` | Device host | Loopback / OAuth |
| Offline local mode | — | ✅ (`LocalMesh`) | ✅ (single-host LAN) | ✅ (single-host LAN) | ✅ | ✅ (local MCP) |
| Local Direct host & 1-hop relay | Consumes cloud-relayed peers | ✅ (host + multi-peer) | Single-host offline + relayed | Single-host offline + relayed | ✅ (host + peer CLI) | — |
| 19 agents chat / approvals / files / Git / PTY | ✅ | ✅ | ✅ | ✅ | Host provider | 22 MCP tools |
| Native Model Gateway (13 direct-write) | Manage & apply | Manage & apply | Manage & apply (embed) | Manage & apply (embed) | `config` / `profile` | — |
| Device Sharing (invite / collaborate / revoke) | ✅ | ✅ | ✅ | ✅ | Host ACL enforcer | — |
| Offline push / live activities | Web Push (VAPID) + `event_id` dedup + questions | Native OS alerts + `eventId` dedup + side-browser focus | APNs + JPush + multi-session Live Activities + Push-to-Start | JPush + multi-task live updates | — | — |
| In-app / remote updates | Deployed with server | Auto-update + remote trigger | TestFlight / App Store | In-app verified APK install | `npm update` | Bundled w/ Desktop & npm |
| Minimum platform | Modern browser | macOS / Win x64 / Linux | iOS / iPadOS **26.0+** | Android **10+ (API 29+)** | Node.js **≥ 22.5** | Single static binary |
<!-- /aa:block -->
