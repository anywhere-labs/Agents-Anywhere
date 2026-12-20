---
date: 2026-12-20
title: Notification & Multi-Session Live Activity Overhaul, Antigravity Native & Codex Persistent Bridge, Product Improvement Program, Soft-Edge Blur, Mobile Orches & Reliability Hardening
---

### Notifications, Multi-Session Live Activities & Mobile Experience

- **Non-Blocking Question Alerts, Deduplication & Cross-Device Sync**: Added a dedicated "Agent Questions" alert category (silent by default so running work isn't interrupted) and fixed back-to-back independent approvals being collapsed by cooldowns. Notification category and sound preferences now sync across signed-in devices, with unified event deduplication across Connector, Server, and clients to prevent duplicate alerts on reconnect, replay, or forked sessions—and fixed Desktop alerts firing when the built-in side browser is focused.
- **iOS Multi-Session Live Activities & Push-to-Start**: Live Activities now support automatic expansion on alerts and progress, multi-session background updates, and iOS 17.2+ remote Push-to-Start, ensuring approval alerts for another session remain visible and tappable while viewing a different conversation. Server push queues switched to blocking immediate pops with 1-second device progress reporting, plus iPad QR scanner rotation alignment fixes.
- **Android Multi-Task Live Updates & Smooth Sheets**: Upgraded Android multi-task live notifications, distinct pending-interaction alerts, JPush delivery, and cross-channel deduplication; eliminated modal sheet open frame drops while keeping the sidebar drawer steady, and further eliminated scroll jumps when scrolling upward through long conversations across Web, iOS, and Android.

### Antigravity Native Mode, Codex Persistent Bridge & Unified Selections

- **Antigravity Native Mode & Huge-Trajectory Recovery (Experimental, ACP remains default)**: Opt in to experimental Native Connect RPC mode under Device Settings › Agents › Antigravity with one-click Desktop Sidecar plugin install/update (`0.1.6`), cutting long-session load times by up to 15× and recovering live multi-ten-thousand-step conversations that previously rendered empty.
- **Codex Persistent Desktop Bridge Service (Experimental, off by default)**: Rebuilt Codex desktop integration as an independent persistent background service (install, update, start, and uninstall with reversible `config.toml` backup). The toggle in Codex settings now strictly controls whether Agents Anywhere attaches to the service—never restarting the daemon or editing `config.toml` on toggle or app exit.
- **Unified Parameter State & Monotonic Effort Order**: Removed stale client and connector selection caches so every adapter serves live catalogs and defaults directly, fixing mismatched models, permissions, and reasoning levels on new sessions and rewinds, and keeping reasoning effort sliders strictly ordered from weak to strong across all adapters (including WorkBuddy).
- **Device-Side Adaptive Context Export**: Redesigned "Export Conversation Context" across all clients to load full history directly on the device with adaptive turn ticks, compact default summaries, and an optional "Advanced Filters" panel.

### Mobile Orches, In-App Navigation Links & UI Polish

- **Mobile Orches & Remote CLI / Skill Management**: Added the native "Orches" screen to iOS and Android sidebars and enabled one-click remote install, update, and uninstall of `orches` / `anywhere-cli` and the official Agent Skill across owned online devices. Newly created and restored projects and conversations now consistently surface at the top from every entry point.
- **Clickable `aa://` Conversation Links & One-Click `localhost` Port Forwarding**: Agents and Markdown previews can now link directly to sessions, devices, and settings pages via `aa://` links; clicking remote `localhost` links offers one-click private port forwarding into the side browser, and Markdown now supports Unicode heading anchors and native HTML anchors.
- **Three-Layer Soft-Edge Header Blur & Workspace Polish**: Upgraded Web and Desktop primary headers to a statically cached three-layer optical blur (keeping the first line crisp at scroll top and revealing smoothly over the first 16px), refined Device Overview/Terminal/Files/Previews split and fullscreen layouts, and restored concentric superellipse composer corners.

### Product Improvement Program, Full-Stack Reliability & New Platforms

- **Product Improvement Program (Anonymous Telemetry)**: Enabled by default per device and app with a single compact toggle row in the Remote Access dialog and General settings plus a plain-language "Learn more" modal detailing what is collected, what is never collected, and local redaction with monthly rotating anonymous IDs, paired with an Admin "Product Experience Insights" dashboard.
- **Full-Stack Race & Update Hardening**: Fixed cross-account token refresh write-backs, Orches cross-session approval mismatches and post-delete resurrections, mobile retry duplicate sends, concurrent Cloud Drive quota over-reservations, LAN removed-peer resurrections, Homebrew/pnpm/bun agent update origin detection, DSH reload recovery, Desktop updater failure rollback, and cross-device project snapshot races.
- **Native HarmonyOS v3 Client & Isolated Alpha Channel**: Added the initial native HarmonyOS v3 client (`harmony-v3`) alongside a fully isolated parallel Alpha channel (`alpha/`) with separate bundle IDs, data directories, and 3-way sync tooling.
