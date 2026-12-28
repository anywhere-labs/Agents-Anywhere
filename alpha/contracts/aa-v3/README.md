# `contracts/aa-v3/` — Agents Anywhere v3 Cross-Stack SSOT Contracts

Single-source-of-truth JSON contracts and deterministic test vectors shared across `server-v3`, `connector-v3`, `web-v3`, `desktop-v3`, `ios-v3`, and `android-v3`.

| File | Scope | Verified By |
| --- | --- | --- |
| `sas-vectors.json` | Commit-Reveal + 8-char Crockford Base32 SAS pairing framing & test vectors | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `session-merge-vectors.json` | Cross-device session merge, title precedence & recency sorting vectors | `web-v3`, `ios-v3`, `android-v3` |
| `collaborator-acl.json` | Collaborator method-level allowlist & forbidden services/methods (`TunnelScope` + `DeviceGate` ACL) | `server-v3`, `connector-v3` |
| `device-palette.json` | 16-swatch semantic device color order, notification hex values & primary-8 UTF-16 `* 31` hash fallback vectors | `server-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `composer-mentions-vectors.json` | Compact `@[label](#rN)` + `<aa-refs>` v2 compile/parse and v1 read compatibility vectors | `web-v3`, `ios-v3`, `android-v3` |
| `lan-tunnel-proof-vectors.json` | Local Direct (LAN Mode) `Noise_IK` tunnel proof & anti-replay verification vectors (added in LAN Mode) | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `export-context-stops.json` | Smart adaptive turn-count slider stops & ~50% midpoint default stop selection for session context export | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `nav-links.json` | Canonical `aa://` in-app navigation links & safe route allowlist vectors | `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `notifications-and-live-activity.json` | Canonical 7 notification event types, stable `event_id` dedup, channel routing, multi-session Live Activity priority & `alert_focus`, and E2EE/collaborator redaction vectors | `server-v3`, `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `telemetry.json` | Product Improvement Program (anonymous telemetry & diagnostics) event whitelist, built-in agent/error-code allowlists, bucket boundaries, monthly rotating anon ID rules & env opt-out vectors | `server-v3`, `connector-v3`, `web-v3`, `ios-v3`, `android-v3` |
| `native-state-machines.json` | Deterministic golden transition & policy vectors for native Layer 4 domains (`conversation_sync`, `conversation_session_scope`, `device_topology_route`, `device_scope_lifecycle`, `account_session_lifecycle`, `device_trust_policy`, `bridge_transport_lifecycle`, `watch_retry_and_error_classification`) | `ios-v3`, `android-v3` |
| `client-config.json` | Unified non-sensitive client local configuration keys, platform defaults, enum normalization/aliases, legacy migration mappings, sensitive-key denylist & golden vectors | `android-alpha`, `ios-alpha`, `web-alpha`, `desktop-alpha` |

## Updating a Contract

1. Edit the JSON file here first.
2. Update all owning runtimes so they remain self-contained for standalone Docker / npm / mobile packaging.
3. Run the corresponding test suites across every consuming stack to confirm 1:1 parity.
