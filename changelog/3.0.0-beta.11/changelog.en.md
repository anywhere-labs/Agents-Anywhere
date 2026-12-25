---
date: 2026-12-18
title: Flicker-Free Chat & Cross-Platform Design Polish, Multi-Session iOS Live Activity, Android Liquid Glass Motion, Codex Multi-Provider Continuation & High-Scale Routing
---

### Chat Fluidity & Cross-Platform Design Polish

- **Flicker-Free Chat & Reliable Send-to-Bottom**: Eliminated streaming code-block flashing, long-turn redraw jumps, occasional text rollbacks, and scroll drift across Web, Desktop, iOS, and Android. Sending a message now always smoothly scrolls to the bottom regardless of current scroll position, with steady keyboard and approval-sheet transitions on mobile.
- **Pill User Bubbles & Left-Aligned Collaborator Messages**: Single-line user messages (including queued items) now render as clean pills while multi-line bubbles use fuller rounded corners across all clients. In shared sessions, collaborator messages align on the left while your own messages from other devices stay on the right.
- **Unified Visual Consistency & Copy Polish**: Resolved top-priority visual and interaction drift across Web, Desktop, iOS, and Android—redesigning the Desktop external login confirmation page and unofficial update dialog, unifying borderless card surfaces, sheet dimmers, image-viewer contrast, and monochrome switches, adding missing destructive confirmations, and syncing the in-app Help Center.

### Agent Compatibility, Codex & Local Terminals

- **19-Agent Hardening & Self-Contained Managed Runtime**: Managed npm installs and updates now always run on a bundled, isolated Node and npm runtime without relying on system Node, fixing Windows shim false-success issues. Added Windows install/update support for Goose, npm install for Amp, version/update support for Cursor CLI, and restored the custom executable path form in the Agent Install dialog, alongside compatibility fixes across Qoder, CodeBuddy, Qwen Code, Pi, Kimi Code, MiniMax Code, Codex, OpenCode, and DSH.
- **Codex All-Provider Listing, Continuation & Session Order Fix**: Codex now lists unarchived threads across all providers; threads bound to inactive providers remain read-only with a built-in picker to continue on an active provider across Web, Desktop, iOS, and Android. Re-enabling an agent or switching profiles no longer sinks sessions to the bottom of a project, and previously sunk order entries are repaired automatically.
- **Login Shell Follow for Local Terminals**: New POSIX terminals now pick up your account's current login shell after `chsh` without restarting the Connector.

### iOS & Android Native Upgrades

- **iOS Multi-Session Live Activity, Todo Progress & Crash Fixes**: Dynamic Island and Lock Screen Live Activities now display up to 3 concurrent active sessions (with a summary count for additional sessions), individual progress rings or status pills, and direct per-session tap navigation. Added throttled background Todo progress push updates and silent cross-device interrupt dismissal, simplified end-to-end encrypted Live Activities to show only "Encrypted", fixed iOS 27.2 cold-start and notification-tap crashes, and added automatic notification permission prompts after sign-in.
- **Android Liquid Glass Motion & Rendering Upgrade**: Tuned native navigation and sheet motion curves with system Reduce Motion fallback, upgraded mobile half-sheets to floating cards with concentric screen corners and smooth drag-to-full-height expansion, added optional elastic overscroll bounce in Display & Appearance settings, and reduced Android 13+ glass compositing overhead while adding touch-tracking button highlights.

### High-Scale Routing & Security Hardening

- **Scalable Router Tokens & MeshCall Router v0.5.2**: Control plane now reuses and renews active Router temporary tokens, revokes them immediately on device deletion, raises default token capacity, adds optional offline Ed25519 stateless JWT issuance with on-demand principal revocation, and upgrades the bundled `aa-router` Docker image to `meshcall-router v0.5.2`.
- **MCP OAuth Redirect URI Validation**: Enforced OAuth 2.1 / RFC 8252 redirect URI scheme and format validation across server registration, authorization, token exchange, and the web consent page.
