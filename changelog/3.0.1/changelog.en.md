---
date: 2026-12-22
title: 3.0.1 Performance & Reliability Release: Faster Long Threads, MeshCall v0.5.3 Routing & Cross-Platform Polish
---

### Features & UX Polish

- **Last-Turn "Export Context" Shortcut**: Added an Export Context icon button to the footer of the last completed reply (and right-click context menu on desktop) across Web, Desktop, iOS, and Android.
- **Clearer Mobile QR Sign-In & v2 Upgrade Help**: Highlighted the 3.0.0+ mobile app requirement in the QR sign-in dialog, added plain-spoken troubleshooting for older v2 scanner errors plus a nested system-camera download QR modal, and updated the bilingual Help Center (`/help/mobile`) with light/dark screenshots.
- **Unified Mobile Project Hiding & Remote Sign-Out**: Unified iOS and Android project actions around "Hide project" (with undo and recovery under Device Settings › Hidden) and added "Sign out on this device" in Device Settings to revoke other machines remotely.
- **Android Liquid Glass & Navigation Polish**: Upgraded small-control Liquid Glass typography optics, added a full-screen Liquid Glass tuning studio and onboarding flow, improved system back-key drawer navigation and slide-in transition smoothness, and fixed the Orches icon in iPad/split-view sidebars on iOS.

### Performance & Routing

- **Antigravity Native Acceleration & Paginated Codex Fix**: Switched experimental Antigravity native mode to official RPCs with bounded lazy history paging, metadata caching, concurrent reads, and Sidecar `0.1.7`; fixed spinning/timeouts when opening long paginated Codex threads.
- **MeshCall v0.5.3 Routing Upgrade**: Upgraded `server-v3` and bundled `aa-router` to `v0.5.3` with router-native O(1) tunnel scope intersection (eliminating full `Registry/list` pre-queries) and server-side device-filtered tunnel listing, keeping automatic fallback for older Routers.

### Security & Stability Fixes

- **Full-Stack Audit Hardening (16 Fixes)**: Unbound Web Push on sign-out and re-verified queued push jobs before delivery; fixed Cloud Drive rename overwrite and reservation expiry races; scoped `orches` CLI short handles by `(device, session)` with cross-process locking; guarded non-idempotent write retries, partial session-create retries, cross-session question dedup, stale QR confirmation races, iOS Push-to-Start deregistration races, Android cross-device rename races, and HarmonyOS AAP wire alignment.
