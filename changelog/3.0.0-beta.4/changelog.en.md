---
date: 2026-12-11
title: Model Credentials Hub, Settings Reorganization & Polish
---

### Features

- **Unified Model Credentials & Multi-Device Distribution**: Manage Tokens Anywhere (one-click sign-in template) and custom multi-protocol profiles (Anthropic Messages, OpenAI Responses, OpenAI Chat Completions, Google Gemini) in a 2-column card grid under **Settings › Account & Cloud › Model Credentials**. Supports shared or per-protocol keys, manual or auto-fetched model catalogs, custom display names, default reasoning effort, optional Sync Encryption (PIN), and one-click distribution across all 11 compatible agents with per-protocol drift tracking. Per-agent **Models** settings now use a direct three-tier picker (**Official Sign-In / My Model Credentials / This Device Only**).
- **Reorganized Settings & Cross-Layer Wayfinding**: Global Settings are now grouped into **Account & Cloud** and **This App**, moving all per-machine controls uniquely into each device's **Device Settings** with direct signpost cards and `⌘K` search. **About** now embeds compile-time structured release notes.
- **Loopback Local MCP in End-to-End Encryption**: End-to-end encrypted devices keep cloud `/mcp` strictly blocked while allowing opt-in loopback (`127.0.0.1`) Local MCP so high-trust users can run `orches` CLI locally.
- **Notifications & Push Delivery**: Full desktop and Web/PWA notifications for approvals, completions, and errors with sound preview, background-only mode, badge counts, and Service Worker Web Push. Server-side push drops FCM in favor of JPush (Android & iOS) while retaining optional direct Apple APNs.
- **Launch at Login, Silent Start & DSH Plugin Compatibility**: Desktop adds Launch at Login, silent tray startup (`--hidden` / `--silent`), quit confirmation, automatic takeover when an attached external connector exits, and `~/.agents-anywhere/desktop-v3.json` registration for seamless handoff with `@agents-anywhere/dsh-agent-bridge` v1.1+. Connector validates real DSH bridge installation proof and guides setup.
- **Native Local File Actions & Rich Previews**: Open local files/folders with default apps, **Open With**, or reveal in Finder / File Explorer; built-in PDF and HTML previews on Web and Desktop; 10 MiB direct RPC cap with automatic Cloud Drive transfer and streaming browser uploads.
- **Synced Side-Panel Tabs & Cross-Platform Message Origins**: Side-panel tab lists and URLs persist and sync across devices via RPC (with local port-forward guidance), and messages sent from other platforms display their origin.
- **Additional Capabilities**: Remote **Sign Out on This Device** with live credential wipe; optional auto-reordering of conversations and projects on send; clickable image and text draft attachment previews; Desktop PWA Window Controls Overlay (macOS & Windows); in-app macOS Keychain access notice before first read.

### Polish

- **Symmetric Protection Choice & Copy Pass**: Removed default bias from the remote access enrollment dialog and refined copy across Settings and dialogs.
- **Sidebar, Header & Composer Refinements**: Edge-to-edge side panels, full-bleed tab strip with always-visible close buttons, task logs anchored at the bottom, right-aligned collapse chevrons with a dedicated filter icon, concentric full-width queue tray, auto-hiding completed checklist pills, animated mobile model picker expansion, immediate persistence of `/new` selections, and automatic header blur pause when unfocused.
- **Settings & Announcements**: Polished General, Device, Agent, Orches, and Announcement flows (pre-login announcements, cross-device read sync, accidental-dismiss guard), plus fixes for Windows title-bar button backgrounds and desktop header drag regions.

### Performance & Fixes

- **Virtualization & First-Paint Responsiveness**: Virtualized sidebar project, session, and subagent lists; skipped catch-up streaming animation on initial open of running sessions while preserving live thinking animations.
- **Mobile / iOS PWA History Hardening**: Preserved real URLs while maintaining single-entry in-app history to prevent iOS edge-swipe back navigation and fix occasional unresponsive sidebar taps in iOS standalone PWA.
- **Agent & MCP Fixes**: Fixed ignored Claude/Codex/ACP launch overrides, added live agent sign-in status and sign-out, fixed MCP & `orches` misclassifying `turn_running` sessions as read-only (and premature `wait_session` settlement), fixed `/new` effort recalculation on model switch, fixed multi-step question skipping the final question, and added insecure-context WebCrypto fallbacks.
