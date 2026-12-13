---
date: 2026-12-14
title: Native Android Client, WorkBuddy Support, Device Sharing, Help Center & Independent Proxies
---

### Features

- **Native Android v3 Client (`android-v3/`)**: Brings the Liquid Glass design system and calibrated MiSans typography to Android with OIDC & QR sign-in, End-to-End Encrypted 8-character SAS pairing, Device Sharing, Cloud Drive transfer tracking, `@` resource mentions, Play-safe on-demand keep-alive, and CI-signed `.apk` / `.aab` release artifacts.
- **Native WorkBuddy Integration**: Built-in support across Connector v3, Web/Desktop v3, iOS v3, and Android v3. Automatically discovers a signed-in local WorkBuddy Desktop instance with remote access enabled — supporting new and resumed sessions, thinking traces, locally enriched tool arguments/outputs, approvals and question forms, queued/steered messages, model/thinking/mode controls, plan checklists, and slash commands.
- **Cross-Account Device Sharing**: Device owners can enable sharing in **Device Settings › Sharing** and generate expiry-limited invite links. Collaborators browse shared devices in a dedicated secondary sidebar with access to conversations, files, terminals, and private port previews (E2EE shared devices require host 8-character SAS verification), and owners can revoke collaborators anytime with immediate tunnel disconnect and key revocation.
- **Standalone Help Center & Guided Orches Setup**: Added an offline-ready multi-page **Help Center** (`/help`, accessible from the sidebar menu, sign-in screens, and `⌘K`) with dark/light UI screenshots, full-text search, clear privacy/encryption guarantees, and dedicated guides per Agent. Refactored the Orches page into a one-click install + 4-scenario interactive `@` mention tutorial.
- **Three-Tier Network Proxies, Agent Updates & Remote Desktop Updates**: Configure Agents Anywhere service proxy, per-Agent proxies, and terminal proxies independently without cross-contamination. Check and update built-in Agents from the device page, and remotely download and apply Desktop app updates to online owned machines.
- **Unified Cloud Drive Transfers & Deep-Link Desktop Sign-In**: Track progress and speed across web uploads, device/Git saves, large conversation attachments, and Orches transfers from any device; launch and sign into a local offline Desktop app directly from the Web with two-sided approval.

### Polish

- **Inline Image Tool Previews & 16-Color Device Swatches**: Expanding a Read tool step on an image file renders an inline preview with lightbox support; expanded device color tags from 8 to 16 swatches synced across Web, Desktop, iOS, Android, and push notification badges.
- **Native App Icons & Desktop Controls**: macOS now compiles an Apple Icon Composer `.icon` catalog (`Assets.car`) for native Liquid Glass appearance while Windows/Linux ship full-bleed rounded icons; added optional Windows 11 Acrylic sidebar backdrop and split Local vs Cloud external tool (MCP) toggles.
- **Codex Auto-Titles & UX Improvements**: New Codex conversations automatically generate titles after the first turn (configurable), asynchronous questions remain answerable after turns continue or finish, history browsing stays read-only with stable recency ordering, and context compaction status updates promptly.
- **iOS v3 Feature Parity**: Shipped unified hide & recovery, full Device Sharing, structured `@` resource mentions, E2EE revocation & anti-downgrade prompts, Drive transfer progress, and live per-device sidebar sync.

### Performance & Fixes

- **Trackpad & Mobile Pinch-to-Zoom Fix**: Fixed right-sidebar and Cloud Drive image previews ignoring trackpad pinch gestures (including Safari and Desktop) and mobile two-finger touch zoom; added pointer/midpoint-anchored scaling, drag-to-pan, and double-click zoom toggle.
- **Detached Subscription Usage Caching & Flicker-Free History Loading**: Subscription usage panels display cached snapshots immediately with quiet relative-age timestamps while refreshing in the background; eliminated mobile `loadOlder` flashes, top rubber-band corruption, and bottom jumps.
- **Notification Routing, Steer Folding & Faster Builds**: Fixed desktop notification clicks failing to navigate to the target session, model submenu closing on mouse release, and long steered messages not folding; switched macOS notarization to a single-pass flow and slimmed Desktop bundles.
