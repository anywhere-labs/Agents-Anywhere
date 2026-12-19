<!-- aa:block id="decisions.header" -->
# Agents Anywhere v3 Micro-Design Decisions & Engineering Invariants

> [简体中文版](../zh-CN/design-decisions.md) · Applies to: v3 mainline (`3.0.0-beta.10`) · Status: **Living Reference**

This document is not a feature list. It records the **non-obvious micro-design decisions and invariants across the repository that future contributors or AI agents are most likely to question or accidentally break**. Every section is anchored to current source paths, exact constants, and modification boundaries; verify the relevant invariants before refactoring any of these subsystems.
<!-- /aa:block -->

<!-- aa:block id="decisions.sqlite-and-lock" -->
## 1. Dual SQLite Split (`state.db` vs `cache.db`) & Single-Writer Lock (`connector.lock`)

**Source**: `connector-v3/src/storage/state-db.ts`, `connector-v3/src/storage/cache-db.ts`, `connector-v3/src/storage/lock.ts`, `connector-v3/src/cli/cli-runner.ts`, `connector-v3/src/cli/offline-ops.ts`

### Why two separate SQLite databases?
`connector-v3` intentionally separates durable state from reconstructible caches into two SQLite files (both `0o600`, `journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 5000`):

| Database | Path | Role & Contents | Corruption / Schema Mismatch Policy |
| --- | --- | --- | --- |
| **`StateDb`** | `<dataDir>/state.db` | **Authoritative, non-reconstructible state** (13 tables: `profiles` with OAuth tokens & X25519 keys, `paired_clients`, `lan_paired_clients`, `lan_peers`, `projects`, `sessions_meta`, `session_sidecar_items`, `agent_configs`, `custom_agents`, `provider_bindings`, `dismissed_sessions`, `last_session_config`, `kv`). | **Hard-fails startup** if `PRAGMA user_version > STATE_SCHEMA_VERSION` (never risks corrupting a newer schema); older DBs migrate forward via idempotent `ALTER TABLE`. |
| **`CacheDb`** | `<dataDir>/cache/cache.db` | **Purely derived, reconstructible caches** (5 tables: `agents_scan`, `agent_caps`, `cached_sessions`, `subscription_usage`, `agent_updates`). | `CacheDb.openOrRebuild()` runs `PRAGMA quick_check` and checks `user_version`; on any corruption or version mismatch (except `SQLITE_BUSY`), unlinks `cache.db`/`-wal`/`-shm` and rebuilds fresh. `clearAll()` never touches credentials or keys. |

- **SSOT guard**: `state-db.ts` validates writes to `session_sidecar_items` against `FORBIDDEN_SIDECAR_KEYS` (`text`, `content`, `output`, `diff`, `body`, `messages`, `tool_output`, `tool_input`) and throws `RangeError` on violations—keeping each Agent's native storage as the sole SSOT for conversation content while `state.db` holds lightweight metadata only.

### Why `serve` holds an exclusive writer lock while other CLI commands proxy over local MeshCall RPC
Concurrent multi-process SQLite writes invite `SQLITE_BUSY` failures and drift from live in-memory state (active tunnels, SAS pairing state machines, and running PTY sessions all live in `serve`).

- **Atomic lock creation & 5-step contention recovery** (`lock.ts`): Only `serve` acquires `connector.lock` via `ConnectorLock.acquire()`. Creation writes `{ pid, started_at, instance_nonce, mode, connector_version }` to a temp file (`openSync(..., "wx", 0o600)` + `fsyncSync`) and publishes atomically via `linkSync` (falling back to direct `O_EXCL` on filesystems without hardlinks such as FAT32/exFAT/network mounts):
  1. Probe `aa.v3.LocalAdmin/status` via `local-admin.json` (`1500ms` timeout) -> if alive, throw `EXIT_ALREADY_RUNNING (4)`.
  2. Corrupt/empty lock -> wait `50ms` once, then reclaim via `reclaimStaleLock()` (re-verifies `instance_nonce` or `ino/mtimeMs/size`, then atomic `renameSync` + `unlinkSync` to eliminate concurrent-reclaimer TOCTOU races).
  3. Dead PID (`process.kill(pid, 0)`) -> reclaim stale lock.
  4. Cold-start grace window (`DEFAULT_STARTUP_GRACE_MS = 10_000`, polling every `200ms`) -> wait for peer `LocalAdmin` to answer.
  5. Alive past grace -> inspect OS process table (`ps` / `tasklist`) to distinguish OS PID reuse from a wedged Connector; if still Connector, refuse takeover with `EXIT_LOCK_UNRESPONSIVE (5)`. `release()` only unlinks files whose `instance_nonce` still matches itself.
- **Local MeshCall delegation** (`cli-runner.ts`, `offline-ops.ts`): Every non-`serve` command first calls `connectLiveAdmin()`. When `serve` is live, all operations run through typed local MeshCall clients (`LocalAdminClient`, `AgentsClient`, `LogsClient`, `PreviewsClient`) and **never open SQLite directly**. When offline, runtime-only commands exit with `EXIT_NOT_RUNNING (3)`, while offline-capable commands verify no wedged Connector holds `connector.lock` before opening SQLite briefly and closing handles in `finally`.
<!-- /aa:block -->

<!-- aa:block id="decisions.native-agent-config" -->
## 2. Why the Native Direct-Write Model Config Engine (`agent-config`) Replaced Local Proxies

**Source**: `connector-v3/src/runtime/agent-config/engine.ts`, `drivers.ts`, `backup-store.ts`, `vendor-models.ts`, `profile-store.ts`, `vendor-drivers/*`

### Why zero-daemon direct writes instead of a local proxy (Magpie) or third-party DB (CC Switch)?
Running a local HTTP proxy daemon (e.g. Magpie on `127.0.0.1:3425`) or coupling to an external SQLite store (`~/.cc-switch/cc-switch.db`) creates four recurring failure modes: proxy crashes take down every agent at once, port conflicts, plaintext keys duplicated across external DBs and proxies, and brittle user expectations when closing the app breaks CLI tools.

v3's `AgentConfigEngine` **writes direct HTTPS endpoints, credentials, and model IDs straight into each agent's real native config files** using atomic `0o600` temp+rename I/O (`writePrivateAtomic`):
- Registry `AGENT_CONFIG_DRIVERS` (`drivers.ts`) covers **20 drivers**: **13 writable** (`claude`, `codex`, `gemini`, `antigravity`, `pi`, `omp`, `opencode`, `kilo`, `kimi`, `qwen`, `goose`, `minimax`, `copilot`) + **7 read-only** (`dsh`, `cursor`, `workbuddy`, `codebuddy`, `qoder`, `amp`, `auggie`).
- Even if Agents Anywhere is completely uninstalled, each agent's native config stays valid and talks directly to upstream HTTPS with zero local daemon dependency.
- `LocalProfileStore` stores profiles in `<dataDir>/agent-config/profiles.json` (`0o600`); public RPC/CLI summaries expose only `has_key`, `key_fingerprint`, and masked `key_preview`—never plaintext API keys.
- `inspect()` classifies each agent into 5 live states: `official_auth`, `aa_profile`, `custom_external`, `external_proxy` (explicitly flagging leftover localhost proxies like `127.0.0.1:3425` or `custom_provider:magpie/`), and `unconfigured`.

### Why an immutable original snapshot is captured ONLY on first takeover from a non-AA state
Users routinely switch across multiple AA profiles (Profile A -> Profile B -> "Restore to how it was before AA"). Overwriting the backup on every apply would permanently destroy the user's original official auth or custom config after two switches.

- **Capture invariant** (`engine.ts`): `saveBackupIfAbsent()` runs strictly when `current.mode !== "aa_profile" && !this.backups.hasBackup(canonicalId)` (and double-checks file existence on disk), storing `<dataDir>/agent-config/backups/<agentId>.json`. Subsequent `aa_profile -> aa_profile` switches **never overwrite the original backup**; only `restore()` restores and deletes it.
- **Field-level surgical snapshots**: Drivers snapshot only AA-managed keys (`CLAUDE_MANAGED_ENV_KEYS`, `CODEX_MANAGED_TOP_KEYS`, etc.) plus `fileExisted` flags rather than clobbering whole files. Permissions, hooks, or MCP servers added by the user *after* takeover survive `restore()`, while AA-created empty files are deleted cleanly.
- **Driver-specific subtleties**: Claude writes brief empty-string hot-unset tombstones (`CLAUDE_HOT_UNSET_KEYS`) swept after `5_000ms` via `#scheduleClaudeTombstoneSweep` so running processes drop unset env keys; Codex keeps `requires_openai_auth = true` when prior ChatGPT/API-key auth exists (`vendor-drivers/codex.ts`) to preserve existing login state.

### Why routing prefixes on model IDs are strictly forbidden
Without a local proxy stripping synthetic prefixes, native agents forward the `model` string verbatim to upstream HTTPS APIs—so prefixes like `custom_provider:magpie/`, `magpie/`, `auto/`, `group/`, `<provider>/`, or `<provider>~` trigger immediate `model_not_found` errors.

- `stripModelProviderPrefix()` and `cleanModelDisplayName()` (`vendor-models.ts`) strip legacy routing prefixes and `· routing group` suffixes, writing bare upstream model IDs (e.g., `claude-opus-4-6`, `gpt-5.4`).
- For multi-protocol agents (`supportsMultiProtocol: true`: Pi, OMP, OpenCode, Kilo, Kimi, Qwen), `engine.ts` partitions models across native protocol provider blocks (`AA_MANAGED_PROTOCOL_KEYS`: `aa-anthropic`, `aa-responses`, `aa-chat`, `aa-gemini`) via `preferredFormatForModel()` instead of encoding routing into model IDs.
<!-- /aa:block -->

<!-- aa:block id="decisions.e2ee-zero-plaintext" -->
## 3. End-to-End Encryption (E2EE) Zero-Plaintext Invariants

**Source**: `contracts/aa-v3/sas-vectors.json`, `connector-v3/src/security/sas-pairing.ts`, `connector-v3/src/security/device-gate.ts`, `connector-v3/src/host/connector-host.ts`, `server-v3/aa_control/services/device_service.py`, `server-v3/aa_control/services/push_service.py`, `server-v3/aa_control/infra/push/payload.py`, `server-v3/aa_control/services/mcp_service.py`

### 8-Character Commit-Reveal SAS & Mandatory `Noise_IK`
- **Length-framed deterministic SAS** (`contracts/aa-v3/sas-vectors.json`): Domain tags and variable-length UTF-8 fields are length-prefixed (`uint32be(byte_len) || utf8_bytes`) to prevent boundary collisions; fixed 32-byte keys/nonces are appended raw:
  - Commit: `SHA-256("aa-v3/sas/commit" || device_id || pairing_id || client_pub || nonce_c)` (unpadded base64url).
  - SAS code: first 40 bits (5 big-endian bytes) of `SHA-256("aa-v3/sas/code" || device_id || pairing_id || client_pub || device_pub || nonce_c || nonce_d)` mapped into 8 Crockford Base32 chars (`XXXX-XXXX`).
- **Host state machine & isolated anti-brute-force buckets** (`sas-pairing.ts`): Advances strictly `awaiting_allow -> pending_reveal -> awaiting_approval -> approved`—`nonce_d` is **never generated or revealed** until the host user clicks Allow. Limits: `120s` TTL, 5 failures per 10-minute window -> 10-minute lockout, with separate `owner` and `collab:<shareId|userId>` sub-buckets so collaborator abuse can never lock out the device owner.
- **Connection gate** (`device-gate.ts`): In `encrypted` mode (and always on `LanMesh`), strictly requires `NOISE_IK_PROTOCOL = "Noise_IK_25519_AESGCM_SHA256"`, `ctx.tunnel.sealed === true`, non-empty `ctx.e2e.peerKey`, and no `pairingId` (rejecting `Noise_IKpsk2` and unauthenticated `Noise_NK`), plus active membership in `paired_clients` / `lan_paired_clients`. Revoking a peer aborts all in-flight calls/streams immediately via per-peer `AbortController`.

### Why Server, Redis, Push, Live Activities, and Cloud MCP strip `session_id`, title, summary, and Todo
If the server, Redis, or external push providers (APNs / JPush) ever persist session IDs, conversation titles, previews, or Todo progress, metadata correlation leaks user activity even when tunnels are encrypted. v3 enforces **defense-in-depth stripping on both sides**:

| Layer | Mandatory Stripping & Isolation | Source |
| --- | --- | --- |
| **Presence & Digest (Redis)** | Encrypted devices never store or expose `summary` or normal-mode digests. Switching `normal -> encrypted` atomically deletes `aa:v3:digest:device:<id>` across owner and all collaborators. | `server-v3/aa_control/services/device_service.py`, `infra/redis_store.py` |
| **Connector Push Emission** | In `encrypted` mode, Connector never sends `session_id`, `agent_id`, `title`, `body`, `detail`, `interaction_*`, `blocking`, or `todo_*` off-device—only `{ device_id, event_type, actor_role?, event_id? }` where `event_id` is salted SHA-256 hashed into opaque `enc:<sha256_24>` (`contracts/aa-v3/notifications-and-live-activity.json`). | `connector-v3/src/host/connector-host.ts`, `push-notify.ts` |
| **Server Push & Multi-Session Live Activities** | `register_live_activity_token` and multi-session state merging null `session_id/title/agent_*` and zero `todo_*`. `notify_from_device` strips again and deduplicates solely on `enc:<sha256_24>` or `user:device:event_type`. Platform formatters (`payload.py`) **rebuild** encrypted notices from fixed constants (`Agents Anywhere` / generic alert / Live Activity `"已加密"`) and device-level `/devices/<id>` URLs, and never expand banners on `started`/`progress`/`interrupted`. | `server-v3/aa_control/services/push_service.py`, `core/live_activity_merge.py`, `infra/push/payload.py` |
| **Cloud MCP Exclusion** | Encrypted devices cannot be granted to Cloud MCP, are omitted from MCP device listings, and fail closed at call time (`allowCloudMcp` is always `false`). | `server-v3/aa_control/services/mcp_service.py`, `state-db.ts` |

### Client Anti-Downgrade Confirmation Barrier
If a compromised or misconfigured control plane advertises an encrypted device as `mode_hint = "normal"` or issues a plaintext tunnel credential, clients must **never silently downgrade to plaintext** and must never silently clear a local public-key pin as if the client were revoked:
- Web/Desktop (`web-v3/lib/mesh/device-tunnel.ts`, `tunnel/sas-pairing.ts`), iOS (`AAClientCore/Mesh/DeviceTunnelPool.swift`, `AppModel.swift`), and Android (`core/mesh/DeviceTunnelPool.kt`, `AppState.kt`) treat the local Vault/Keychain/Keystore pin (`require_e2ee = true`) as authoritative.
- Whenever `mode_hint === "normal"` or a tunnel credential lacks the `mtun_e2e.` (or legacy `mtun_e2e_`) prefix, the client throws `e2e_required_locally`, blocks connection, and opens an explicit anti-downgrade confirmation dialog requiring user approval before unpinning.
<!-- /aa:block -->

<!-- aa:block id="decisions.streaming-stability" -->
## 4. Session Streaming & Large-Session Stability Micro-Mechanisms

**Source**: `connector-v3/src/runtime/agents/multi-agent-aap-hub.ts`, `stream-coalescer.ts`, `timeline-budget.ts`, `compact-diff.ts`, `connector-v3/src/runtime/terminal/exec-command.ts`, `web-v3/lib/notifications/dispatcher.ts`, `ios-v3/.../SessionNotificationPolicy.swift`, `android-v3/.../NotificationPolicy.kt`

### Bounded Coalescing Watch Queue & Hub-Level 50ms Throttling
Fast token streaming can emit hundreds of deltas per second; unbounded queues or unthrottled pushes OOM slow mobile clients or freeze UI threads:
- **Bounded Coalescing Watch Queue** (`@anywhere-labs/aap` `coalescing.js`, wired in `multi-agent-aap-hub.ts`): Defaults to **`512` frames / `8 MiB`** using allocation-free `estimateEventBytes()`. Coalesces replaceable frames in place by entity key (`item:<turn>:<id>`, `turn:<id>`, `session:<id>`, `slot_summary:<id>`, etc.). If a slow consumer breaches either bound, the queue degrades cleanly to a fresh full `snapshot` instead of growing without bound.
- **Hub-level `StreamEventCoalescer`** (`DEFAULT_HUB_STREAM_THROTTLE_MS = 50ms`): Guards all 19+ built-in and custom agents uniformly:
  - **0ms leading edge (TTFT)**: First delta after idle emits immediately and opens a 50ms monotonic (`performance.now()`) cooldown window.
  - **In-window entity coalescing**: Overwrites pending `message`, `thinking`, running `tool`, and `slot_snapshot` frames per entity key.
  - **0ms causal barriers**: `turn_upsert`, `interactions_upsert`, terminal `tool`, `user`/`notice`/`slot_ref`, and non-running `session_upsert` synchronously flush pending deltas before emitting so state ordering never inverts.
  - **Superseding frames**: `snapshot`, `session_deleted`, and `slot_deleted` discard obsolete pending deltas immediately.

### Large-Session Tail Budgets & Compact Diff OOM Safeguards
- **Tail budgets** (`timeline-budget.ts`): Initial snapshots fetch the latest `12` turns (`INITIAL_SNAPSHOT_DEFAULT_TURNS`), bounded by `SNAPSHOT_TAIL_BUDGET` (**120 items / 256 KB**) and `HISTORY_PAGE_TAIL_BUDGET` (**120 items / 512 KB**). Uses O(budget) early-exit size estimation instead of multi-MB `JSON.stringify`, and always retains at least the newest turn so backward pagination strictly progresses.
- **Server-side diff compaction** (`compact-diff.ts`): Converts full-file before/after pairs over `1536` bytes (`COMPACT_DIFF_MIN_BYTES`) into unified diff patches before wire delivery (Myers edit distance capped at `MAX_MYERS_EDIT_DISTANCE = 4096`, memo cache `256` entries), preventing client-side LCS stalls past `CLIENT_LCS_LINE_PRODUCT_LIMIT = 350_000`.

### Notification Event Model, Cross-Channel Dedup, 15s Interrupt Suppression & Multi-Session Live Activities
All stacks share `contracts/aa-v3/notifications-and-live-activity.json` as the SSOT for the 7 canonical event types (`started`, `progress`, `approval`, `question`, `activity`, `error`, `interrupted`):
- **Non-blocking Agent questions & distinct consecutive approvals** (`session-interaction-watcher.ts`, `session-observer.ts`, `dispatcher.ts`): `ext["aa/pending_interactions"]` distinguishes blocking approvals (`approval`) from non-blocking questions (`blocking === false && role === "question"`, silent by default without pausing execution). Each interaction carries a stable `event_id` (`int:<device>:<session>:<id>`) so back-to-back approvals fire immediately without 4s cooldown collapse while retries deduplicate across a 5–15 min TTL (legacy events without `event_id` fall back to the 4s/5s window). Initial snapshots, reconnects, history replays, and forked sessions seed silently and never re-pop handled alerts.
- **Cross-channel dedup, foreground routing & Desktop focus** (`dispatcher.ts`, `public/sw.js`, `desktop-v3/src/main/notifications.ts`): Live Web `Notification`, Service Worker Web Push, and Desktop native notifications share `aa-ev-<event_id>` tags and bounded `eventId` dedup. Viewing the target conversation in the foreground always stays quiet (in-conversation controls only), while viewing another conversation honors **Only when in background**. Desktop `isDesktopWindowFocused()` treats an attached focused `sideBrowser` (`WebContentsView`) inside a visible `mainWindow` as foreground to avoid false background alerts.
- **15s manual-interrupt suppression & multi-session Live Activities / live updates**: `interrupt()` records a local timestamp and broadcasts `ext["aa/last_interrupted_at"]` (LRU 500; cleared on next turn), suppressing unread marks and completion/error alerts inside the 15s window (never suppressing approvals). iOS Live Activities track up to 3 visible rows + overflow count (`pinned > waiting_approval > waiting_question > last_opened > running`), preserve pinned progress while showing temporary `alert_focus` for another session's approval/question with accurate deep links, support iOS 17.2+ cross-device Push-to-Start, and emit `event: "end"` only when the last active session finishes; Android tracks concurrent tasks with per-task live update notifications and deep links.

### Monotonic Clock vs Wall-Clock Re-Arming Convention
`setTimeout` is driven by the **monotonic clock**, whereas business expirations (such as SAS `expiresAtMs`) use the `Date.now()` **wall clock**. After sleep/wake, host contention, or NTP adjustments, callbacks may wake early.
- **Wall-clock deadlines** (`sas-pairing.ts` `armExpiryTimer`, `agent-config/engine.ts` `#scheduleClaudeTombstoneSweep`, `cc-switch.ts`, `workbuddy/{channel,wbipc-client}.ts`): Callbacks always re-check `remaining = deadline - Date.now()` and re-arm for the remainder if `remaining > 0`, using `.unref()` so idle timers never block shutdown.
- **Duration timeouts & cooldowns** (`terminal/exec-command.ts` `armMonotonicTimer`, `stream-coalescer.ts`): Always measure against `performance.now()` and re-arm on early wake, remaining completely immune to wall-clock jumps.
<!-- /aa:block -->

<!-- aa:block id="decisions.desktop-security" -->
## 5. Desktop Security Boundaries

**Source**: `desktop-v3/src/main/deep-link.ts`, `update-service.ts`, `connector-supervisor.ts`, `shell-env.ts`, `file-open.ts`, `desktop-v3/scripts/signing-config.mjs`, `desktop-v3/config.json`, `web-v3/app/auth/desktop-login/page.tsx`, `connector-v3/src/common/child-env.ts`

### Why external Deep Link login forces a local Desktop confirmation card
Custom URL schemes (`dev.agentsanywhere.desktop.v3://`) are **untrusted external input**—any webpage or local app can invoke them to attempt to bind Desktop to an attacker-controlled server or account.
- **Route allowlist** (`deep-link.ts`): Rejects `.`/`..`/`\`/`\0` traversal and allows only 10 explicit route regexes.
- **Mandatory local confirmation barrier** (`web-v3/app/auth/desktop-login/page.tsx`): Incoming `auth/desktop-login` links must stop on a local confirmation card (`confirm_login` / `confirm_switch`) and **never call `allowRemoteOrigin`, `loginHandoffStart`, or `setControlUrl` before explicit local confirmation**—the sole exception being upgrading an existing `device`-tier CLI session to `full` on the exact same `userId + serverUrl`.

### Two-Tier Update Trust & Fail-Closed Signature Verification
Self-hosted servers can advertise update feed URLs; silently auto-downloading from an untrusted server would turn a compromised server into a binary drop channel (`update-service.ts`, `config.json`):
- **Official builds pinned to official feeds**: When offline or connected to the official control plane, `effectiveFeedUrl()` ignores any advertised feed whose origin is not in `officialUpdateOrigins()`.
- **Unofficial / self-hosted feeds default auto-download OFF**: Updates from a self-hosted origin are marked `isUnofficialUpdate = true`; background auto-download stays off until the user explicitly confirms the risk locally and persists that exact origin in `trustedUpdateOrigins`. **Remote/silent download commands are rejected for untrusted unofficial updates.**
- **Fail-closed signature verification**: Any signature check failure aborts the update and never falls back to an unverified installer.

### Multi-Certificate / Multi-Team-ID Signing Slots
When rotating Apple Developer Team IDs (personal -> organization) or renewing Windows Authenticode certificates, shipping only a single signer breaks Squirrel.Mac and `electron-updater` upgrades for installed clients:
- `desktop-v3/scripts/signing-config.mjs` and `config.json` pre-authorize multiple signing slots:
  - **macOS**: Merges `signing.macTeamIds`, `MACOS_TRUSTED_TEAM_IDS`, and the active 10-char signing Team ID into a custom Apple Designated Requirement OR-ing `certificate leaf[subject.OU] = "<ID>"` clauses.
  - **Windows**: Merges `signing.winPublisherNames` and `WIN_TRUSTED_PUBLISHER_NAMES` (supporting JSON arrays for X.509 DNs containing commas) into `electron-builder`'s `publisherName` list.

### Stripping `ELECTRON_RUN_AS_NODE` From Child Processes
To avoid bundling a second Node.js binary, `connector-supervisor.ts` spawns the managed `connector-v3` by invoking the Electron executable with `ELECTRON_RUN_AS_NODE=1`. If inherited by user terminals, agents, or external editors, `ELECTRON_RUN_AS_NODE=1` turns every Electron app (VS Code, Cursor, local Electron dev servers) into plain Node.js and breaks GUI launch. It is stripped at three boundaries:
- `connector-v3/src/common/child-env.ts` (`PRIVATE_KEYS = ["ELECTRON_RUN_AS_NODE"]`, applied to every agent and terminal);
- `desktop-v3/src/main/shell-env.ts` (login shell env capture);
- `desktop-v3/src/main/file-open.ts` (`stripElectronNodeEnv()` for external app/editor launches).
<!-- /aa:block -->

<!-- aa:block id="decisions.mobile-bridge-webview" -->
## 6. Mobile `aa.native/3` Bidirectional Bridge & WebView Compatibility

**Source**: `docs/v3/mobile-bridge-v3.md`, `web-v3/lib/mobile-embed/gesture-lock.ts`, `web-v3/app/globals.css`, `ios-v3/Packages/AAClientCore/Sources/AAClientCore/Bridge/SidebarDrawerGesturePolicy.swift`, `ios-v3/AgentsAnywhere/Web/NativeOverlayCoordinator.swift`, `android-v3/app/src/main/java/dev/agentsanywhere/v3/bridge/NativeWebViewBridge.kt`, `android-v3/app/src/main/java/dev/agentsanywhere/v3/ui/SidebarDrawer.kt`, `android-v3/app/src/main/java/dev/agentsanywhere/v3/platform/ExternalLaunchers.kt`

### Why Native Shell + Single Static Embed Bundle (`out-mobile`) & Zero-Trust WebView
High-frequency OS chrome (Liquid Glass bars/drawer/sheets, native Composer + `@` picker, Approval Dock, Live Activities/notifications, Keychain/AndroidKeyStore, Noise_IK crypto & MeshCall pool) lives in native Swift 6 / Kotlin for 120Hz feel and background reliability, while rich content rendering (Markdown/GFM/KaTeX/Mermaid, Shiki syntax highlighting, diffs, xterm.js terminal, device/drive panels) shares one `AA_MOBILE_EMBED=1` static export (`web-v3/out-mobile/`).
- **Zero-trust sandbox**: Served locally via `aa-app://app/` (iOS `WKURLSchemeHandler`) and `https://appassets.androidplatform.net/` (Android `WebViewAssetLoader`) with `connect-src 'none'`. WebView holds zero tokens, zero keys, and zero sockets; every call crosses `aa.native/3` (`v: 3`, `snake_case`, 16ms `batch` coalescing; Android prefers `WebViewCompat.addWebMessageListener`).

### `chrome.gesture_lock`: Yielding Drawer Swipes to Horizontal Tables & Code Blocks
Left-edge swipe-to-open-drawer gestures easily hijack horizontal scrolling inside wide Markdown tables or code blocks.
- `web-v3/lib/mobile-embed/gesture-lock.ts` attaches passive capture `touchstart`/`touchend`/`touchcancel` listeners on `document`, fast-checking `data-aa-hscroll="true"` before `getComputedStyle()` (zero style recalc on normal taps) and testing `el.scrollLeft > 1 && el.scrollWidth > el.clientWidth + 1` to emit `{ v: 3, type: "chrome.gesture_lock", horizontal: true/false }`.
- **iOS** (`SidebarDrawerGesturePolicy.swift`, `ShellViewController.swift`): Refuses closed-drawer right-swipe whenever either the synchronous UIKit `UIScrollView` probe or `webHost.isHorizontalGestureLocked` is true, and mirrors the lock onto iPad/Duo `UISplitViewController.presentsWithGesture`. Once scrolled back to `scrollLeft == 0`, the next swipe opens the drawer.
- **Android** (`SidebarDrawer.kt`): Narrows drawer edge activation (`52dp -> 28dp`) and allows touches within `44dp` to reach the WebView so `chrome.gesture_lock` protects horizontal content.

### Android System WebView M139 & M144 Breaking Differences
Android System WebView updates independently of the OS, introducing breaking behavioral changes across Chromium milestones:
- **M139+ IME viewport double-counting**: Starting in M139, `AwDisplayCutoutController` intercepts `WindowInsets.Type.ime()` and shrinks the WebView viewport; on Conversation/Terminal screens where Compose already accounts for keyboard height via `--aa-inset-bottom`, this double-deducts the keyboard and leaves a large black gap. **Fix**: `ImeFilteredWebView` (`NativeWebViewBridge.kt`) strips `Type.ime()` before Chromium sees it (preserving status/nav/cutout insets and Chromium's own listener), paired with `WebViewImeViewportPolicy` toggling `interactive-widget` (suppressed on Conversation/Terminal, kept on Drive/Device Settings HTML forms).
- **M144+ `overscroll-behavior` trapping on `overflow: hidden`**: Starting in M144, `overscroll-behavior` applies to non-scrollable `overflow: hidden` elements (such as `.truncate` filenames), trapping touch drags before they chain to parent scrollers. **Fix** (`web-v3/app/globals.css`): Never apply `overscroll-behavior` via `*`; restrict `overscroll-behavior-y: contain` strictly to real scroll containers, and set `overscroll-behavior-x: contain; overscroll-behavior-y: auto` on `[data-slot="markdown-table-scroll"]`.

### 10 MB Chunked Native Download Bridge (`nav.download_file`)
Mobile WebViews silently ignore `<a href="blob:..." download>`. v3 routes downloads through `{ v: 3, type: "nav.download_file", device_id, path, filename? }`: both iOS (`NativeOverlayCoordinator.downloadAndShareFile`) and Android (`FileIntentLauncher.downloadAndShare`) stream over the device tunnel in **`512 KB` chunks** up to a hard **`10 MB` cap** (guiding larger files to "Save to Cloud Drive" to prevent mobile OOM), write into an isolated temp directory (auto-cleaning stale dirs older than 1 hour), and present the native share/save sheet (`UIActivityViewController` on iOS; `FileProvider` + `ACTION_SEND` on Android).
<!-- /aa:block -->

<!-- aa:block id="decisions.backward-compat" -->
## 7. Cross-Platform Protocol Backward-Compatibility Red Lines

**Policy**: `AGENTS.md` (v3 backward compatibility & evolution red lines)

In production, Desktop, Web, Connector, Server, iOS (App Store review lag), and Android routinely run **mixed minor/patch versions simultaneously**. Protocol evolution must guarantee that older builds never crash when talking to newer peers, and newer builds degrade cleanly against older peers:

1. **Additive-only payloads & tolerant strong-typed decoding**:
   - New fields on Server Pydantic and Connector Zod schemas must be `.optional()` or defaulted; never delete, rename, or tighten existing fields/enums.
   - **Swift (`ios-v3`)**: Decode new properties with `decodeIfPresent` + safe defaults (`SessionMerge.swift` `lastInterruptedAt`, `DeviceSharingModels.swift` `connected`, `LiveActivityModels.swift`).
   - **Kotlin (`android-v3`)**: All `Json` instances in `core/Json.kt` enforce `ignoreUnknownKeys = true`, and new model fields default to `null` (`SessionMerge.kt`).
   - **Mandatory regression tests**: Every new cross-platform optional field pairs with a legacy-payload decoding test (`CollabNotificationAndCompatTests.swift`, `NotificationPreferencesAndPolicyTest.kt`, `BridgeProtocolTest.kt`).
2. **Forward-tolerant request bodies (`invalid_argument` strip-and-retry)**:
   - When an older peer rejects an extended request parameter, strip and retry once rather than failing the flow—e.g. `connector-host.ts` sets `#pushServerRejectsActorRole = true` and retries `aa.v3.Control/notify_push` without `actor_role` upon `invalid_argument`, while `push_service.py` accepts `actor_role = None` from older Connectors.
3. **Graceful downgrade on `UNIMPLEMENTED` / `method_not_found` / HTTP `404`**:
   - Newer clients calling methods absent on older peers catch `UNIMPLEMENTED` / `method_not_found` (or `404`) and hide or degrade cleanly: `DeviceTunnelPool.swift` (`isUnsupportedLanPeersError` for `<= beta.8` Connectors), `web-v3/lib/providers/vendor-models.ts` (`isAgentConfigUnsupportedError`), `web-v3/lib/mesh/tunnel/mappers.ts` (`isUnsupportedSlotsMethodError`), and `LiveActivityCoordinator.swift` (ignoring `/push/live-activity` `404` on older servers). In `aa.native/3`, unknown message types (`chrome.gesture_lock`, `nav.download_file`) are ignored cleanly by older shells.
4. **Expand-First database migrations**:
   - **Server PostgreSQL (Alembic)**: Migrations inspect existing schema before adding nullable/defaulted columns or new tables (e.g. `v3_10.py` adding `users.notify_shared_activity` with `server_default="0"`, `v3_11.py` creating `drive_share_links`), ensuring zero-downtime rolling deploys.
   - **Connector SQLite (`state.db`)**: Evolves in place via idempotent `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` and `CREATE TABLE IF NOT EXISTS` without breaking existing local databases.
<!-- /aa:block -->
