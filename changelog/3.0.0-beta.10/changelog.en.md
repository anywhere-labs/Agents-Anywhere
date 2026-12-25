---
date: 2026-12-17
title: Desktop Login & Update Trust Hardening, Mobile Tables & Downloads, Smart Terminal Right-Click, Codex Login Preservation & iOS TestFlight
---

### Security & Trust Boundary Hardening

- **Desktop External Login Confirmation & Update Source Trust Tiers**: External deep-link sign-ins now always pause on a native confirmation card showing the target account and server URL, clearly flagging **Unofficial Server** connections (only same-account in-place permission upgrades skip confirmation). When connected to the official cloud service, Desktop strictly trusts built-in official update feeds; when connected to a self-hosted server advertising custom update feeds, background auto-downloads and silent remote updates default to off until explicitly trusted, and update dialogs prominently display unofficial source origins. Automatic fallback downloads after signature verification failures have been removed.
- **Fail-Closed Server Security Defaults & Sandbox Memory Cap**: Self-hosted control planes now fail fast at startup if `AA_CONTROL_SECRET`, `AA_CONTROL_CORS_ORIGINS` (disallowing `"*"`), or on-demand TLS verification secrets are misconfigured; fixed v3 JS sandbox memory limits not being enforced.

### Desktop, Web & Agent Improvements

- **Markdown Tables & Mobile Scroll Ergonomics**: Redesigned conversation and Markdown preview tables into clean single-border rounded cards with balanced light/dark headers, horizontal scroll fade hints, and one-tap mobile copy. Fixed vertical scroll lock inside tables on Android System WebView 144+, and taught iOS and Android sidebar drawers to yield while swiping wide tables or code blocks back to column 1.
- **Smart Terminal Right-Click & Reliable Paste**: Unified Windows, Linux, and macOS terminal copy/paste with smart right-click—right-click with a selection copies immediately, right-click on empty space pastes directly (`Shift + Right-Click` opens the context menu), `Ctrl+V` passes through cleanly to terminal apps, Windows/Linux support `Ctrl+Shift+V` / `Shift+Insert`, and Desktop clipboard reading is properly bridged.
- **Previews & Cache Refresh**: Manual refresh across files, images, inline Markdown images, subagent attachments, and Cloud Drive previews now invalidates local caches and fetches fresh content; conversation file edit diffs highlight syntax by language; read-file excerpts no longer duplicate line-number columns; mobile touch keyboards insert newlines on Enter; removed leftover delete actions in mobile-embed device menus; polished Orches landing, factory reset copy, and disabled-agent filtering in Model Gateway.
- **Codex, WorkBuddy, ACP v1 & Windows Stability**: Applying a Model Gateway profile to Codex now preserves existing official login sessions; enabling or connecting an inactive WorkBuddy automatically launches it in the background; Windows agent version scanning skips GUI executables (such as `DSH NEXT.exe`) so minimized windows never steal focus, and Windows agent updates refresh PATH and unwrap `.cmd` shims; synced vendored AAP adapters to fix ACP v1 model switching (`-32602`) and attachment reads (`fs/read_text_file`).

### iOS & Android Native Upgrades

- **iOS Full TestFlight Readiness & Fixes**: Aligned the release bundle ID with `com.agentsanywhere.app` and added local TestFlight automation; fixed compact / foldable outer-screen black screen after backgrounding, fixed unresponsive local file picking in chat and new-session views (with clear read-error surfacing and temporary file cleanup), and wired workspace file downloads through a dedicated streaming native download & share sheet flow (10 MB cap); eliminated sidebar drawer open frame drops and refined top soft edges.
- **Android Native Fixes**: Added native streaming download & system share sheet support (10 MB cap) for workspace file downloads; fixed Android System WebView M139+ IME double-counting that pushed conversations off-screen; refined sidebar soft-edge blur and drawer smoothness, fixed image-viewer sharing crashes and missing icons, and restored the check icon on successful SAS pairing.
- **Docs & Community Standards**: Overhauled Help Center copy and bilingual developer/self-hosting docs, and added `SECURITY.md` plus standard community templates.
