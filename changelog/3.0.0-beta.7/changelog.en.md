---
date: 2026-12-14
title: Shared Device Session Fix, Streaming Backpressure Self-Healing, Windows Updates & Help Center Polish
---

### Fixes

- **Shared Device Session Access**: Fixed collaborators encountering `Outside this tunnel's scope` when opening, creating, renaming, forking, rewinding sessions, or changing models/effort on a shared device, while continuing to block session deletion, log access, and device setting changes (requires both control plane and host Desktop/Connector updated to `3.0.0-beta.7`).
- **Streaming Backpressure & Slow-Consumer Self-Healing**: Replaced unbounded/blind-drop subscription queues with bounded per-entity coalescing, credit backpressure propagation, and automatic fresh-snapshot resync on overflow, plus 40ms streaming delta batching across ACP, AGY, Codex, and Claude adapters so weak networks or high-output bursts never leave stuck spinners or stale approval prompts.
- **Windows Codex & Scoped npm Agent Updates**: Fixed 100% failure when installing or updating Codex and other `@scope/pkg` Agents on Windows by bypassing PowerShell execution policy, properly quoting scoped specs/arguments, recognizing common Node/pnpm/bun `.cmd` shims, stopping background `codex app-server daemon`, and retrying transient file locks (`EBUSY`/`EPERM`).
- **Codex Preview Titles & Attachment Order**: Prevented Codex conversations whose first turn ends early from falling back to raw local workspace or attachment paths as the title, sanitized preview titles and auto-title sampling, and aligned iOS message submission to send text ahead of attachments.
- **Built-in Catalog Precedence**: Fixed devices with legacy custom Agent entries sharing an ID with newly added built-in Agents (such as WorkBuddy) failing to load their Agent list after upgrading.

### Polish

- **Tool & Step Expand Animation Restored**: Restored smooth expand/collapse transitions for tool steps, thinking blocks, and step groups across Web, Desktop, and mobile after removing the descendant `[data-instant]` rule that zeroed out nested transitions.
- **Help Center Expansion & Context Links**: Expanded the bilingual Help Center to 17 pages with dedicated **Model Credentials** and **iOS & Android Apps** guides, refreshed real light/dark screenshots, corrected settings navigation paths, fuller sharing/Codex/agent coverage, and quiet **Learn more…** links in Settings pointing directly to relevant Help sections.
- **iOS & Android Refinements**: Added native **Help Center** links in Settings and Sign-In (opening `<webOrigin>/help` in the system browser), added adaptive tiered single-line composer placeholders that degrade cleanly without awkward truncation, and eliminated `@` mention picker lag across large session histories and CJK IME composition.
