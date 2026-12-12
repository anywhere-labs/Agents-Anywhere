---
date: 2026-12-12
title: Native iOS Client, Unified Hide & Recovery, @ Mentions & Translucent Sidebar
---

### Features

- **Native iOS / iPadOS / Foldable v3 Client**: Liquid Glass chrome, native composer, approval dock, and checklist pill; OIDC and QR-code sign-in, End-to-End Encryption SAS pairing, native iPad/foldable split view, flicker-free launch, minimal icon-driven Dynamic Island Live Activities with server APNs push, and offline notification icons. Web v3 adds the matching QR sign-in modal and mobile-embed static export foundation.
- **Unified Hide & Recovery**: Replaced separate archive project, remove project, and delete conversation actions across the sidebar, device page, and conversation header with a single reversible **Hide** action (with one-click Undo toast). Hiding a project hides all non-pinned conversations under it (including running ones) while keeping pinned conversations visible in **Pinned**. Recover any hidden project or conversation anytime in **Device Settings › Hidden** (or via `⌘K`).
- **Inline `@` Resource Mentions**: Type `@` (or use the `+` menu) to reference sessions, projects, agents, devices, and files across devices as atomic inline pills (with category filtering, live file search, and IME-safe editing). On send, mentions compile into exact identifiers/paths with deduplicated `orches` CLI / MCP instructions.
- **Desktop Translucent Sidebar**: Enabled by default with native Windows 11 Mica and macOS under-window vibrancy; toggle live without restart and choose between **Subtle / Balanced / Airy** (10% / 20% / 30%) in **Settings › General › Appearance & Language**.
- **Desktop DevTools Toggle & Zoom Lock**: Added an **Allow Developer Tools** toggle under **Settings › Developer Options** to launch DevTools from the system tray or View menu, and locked desktop zoom to 100% to prevent accidental layout scaling.

### Polish

- **Single-Line Sidebar & Running Indicators**: Replaced two-line project and conversation rows with clean single-line rows identified by colored device dots; switched the project filter icon to an ellipsis button; collapsed projects with active sessions now show a matching running spinner; translucent sidebar uses a single inset hairline seam with no doubled dividers.
- **Single-Device Desktop Simplification**: When Desktop has only one device, hides the redundant Devices sidebar group and `/new` device picker in favor of a direct header badge, and adds a permanent **Open Device Settings** shortcut in the footer menu.
- **Unified Tray & Notification Icons**: Windows and Linux system trays now use the browser-matching `>_` icon (theme-adaptive) with native menu icons; Desktop, Web/PWA, and mobile notifications now render matching Agent + colored device dot badges.
- **Raised Thread Bottom Clearance**: Increased unconditional bottom clearance in conversations so floating checklist pills and jump-to-bottom controls never cover trailing text.

### Performance & Fixes

- **Desktop Auto-Update Fixes**: Automatic fallback to GitHub Releases when the primary update feed fails (no more false "up to date" reports), fixed swallowed manual checks and reset ready updates, and surfaced clear error reasons in Settings.
- **Scrolling, Side-Panel Tabs & DSH 0.3.x**: Fixed bottom scroll lock jitter when scrolling upward from the end of a conversation, fixed mouse-wheel horizontal scrolling on the side-panel tab strip, and updated `dsh-bridge-next` for DSH 0.3.x projections and rewind origins.
- **iOS Thermal & Frame-Rate Hardening**: Moved mobile running shimmer/pulse effects to pure GPU compositing to eliminate 60–120Hz tile repaints and Live Activity update storms, paused offscreen animations/polling, and refined iPad/foldable modal presentation and keyboard-synced composer expansion.
