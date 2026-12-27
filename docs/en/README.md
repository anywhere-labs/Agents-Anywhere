<!-- aa:block id="docs-index.header" -->
# Agents Anywhere v3 Developer & AI Coding Tool Documentation (English)

> [简体中文文档](../zh-CN/README.md) · Current mainline version: **`3.0.1`** ([Release Notes](../releases/3.0.1.md) · [Changelog](../../CHANGELOG.md))

This documentation suite is written for **experienced developers and AI coding agents**: high factual density, crisp architectural boundaries, contract/RPC/HTTP indexes, source maps, and known engineering gotchas—so you don't have to read the whole codebase to diagnose or modify a subsystem. End-user prose lives inside the in-app Help Center (`/help`, source under `web-v3/lib/help/`).
<!-- /aa:block -->

<!-- aa:block id="docs-index.role-map" -->
## Reading Map by Role

| Who You Are / Task | Start Here (In Order) |
| --- | --- |
| **New engineer / AI coding agent onboarding** | 1. [AGENTS.md](../../AGENTS.md) (repo guardrails & v3 backward-compatibility redlines)<br>2. [Full-Stack Architecture Reference](architecture.md) (3-Mesh topology, Auth/E2EE, 19 agents, Model Gateway, cross-client parity)<br>3. [Micro-Design Decisions & Invariants](design-decisions.md) (Dual SQLite, native direct-write config, E2EE zero-plaintext, streaming stability, Desktop trust & WebView M139/M144)<br>4. [Protocols & Contracts Index](protocols-and-contracts.md) (145+18 RPCs, 95 HTTP paths, 6 SSOT vector contracts, DB migration chain)<br>5. [Development & Gotchas Guide](development.md) (source directory maps, build/test commands, codegen sync chain, hard-won traps) |
| **Looking up env vars, ports, schemes, or local files** | [Environment Variables, Ports & Local Artifacts](env-and-ports.md) |
| **Integrating Orches / MCP orchestration** | [Orches & MCP Reference](orches-and-mcp.md) · [Orches CLI](../../orches-cli/README.md) |
| **Working on LAN Direct, Mobile Bridge, or Desktop Discovery** | [LAN Mode Spec (zh)](../v3/lan-mode-spec.md) · [Mobile Bridge `aa.native/3` (zh)](../v3/mobile-bridge-v3.md) · [Desktop Install Contract (zh)](../v3/desktop-install.md) · [Session Titles (zh)](../v3/session-titles.md) |
| **Self-hosting & production upgrades** | [Docker Self-Hosting Guide](../../docker/README.en.md) · [Advanced Features (S3 / MinIO · FRP · Push)](../../docker/ADVANCED_FEATURES.en.md) · [Wildcard Preview TLS](../../docker/v3/PREVIEW_WILDCARD_TLS.md) · [Upgrading Guide](../upgrading.md) |
| **Version bumping & multi-platform releases** | [Versioning Rules](../versioning.md) · [CI/CD Release Guide](../v3/release-cicd.md) |
<!-- /aa:block -->

<!-- aa:block id="docs-index.subprojects" -->
## Subproject & External Repository Index

| Directory / Repo | Role | Entry Docs |
| --- | --- | --- |
| `connector-v3/` | Work-machine host daemon + `anywhere-cli` (TS / Node ≥ 22.5 / SQLite / 3-Mesh) | [connector-v3/README.md](../../connector-v3/README.md) · [AGENTS.md](../../connector-v3/AGENTS.md) |
| `server-v3/` | Control plane backend (Python 3.12 / FastAPI / PostgreSQL / Redis / Alembic) | [server-v3/README.md](../../server-v3/README.md) · [AGENTS.md](../../server-v3/AGENTS.md) |
| `web-v3/` | Workbench frontend + Desktop static export + Mobile embed bundle (Next.js 16 / React 19) | [web-v3/README.md](../../web-v3/README.md) · [AGENTS.md](../../web-v3/AGENTS.md) |
| `desktop-v3/` | Electron desktop host shell (managed/attached Connector, Keychain, `app://aa/`, Deep Links) | [desktop-v3/README.md](../../desktop-v3/README.md) · [AGENTS.md](../../desktop-v3/AGENTS.md) |
| `ios-v3/` | Native Swift 6 / SwiftUI Liquid Glass app (iOS / iPadOS 26.0+, `AAClientCore`) | [ios-v3/README.md](../../ios-v3/README.md) · [AGENTS.md](../../ios-v3/AGENTS.md) |
| `android-v3/` | Native Kotlin / Jetpack Compose Liquid Glass app (Android 10+ / `:core`) | [android-v3/README.md](../../android-v3/README.md) · [AGENTS.md](../../android-v3/AGENTS.md) |
| `orches-cli/` | Zero-dependency Go orchestration CLI (5 ms loopback hot path, short handles, idempotent sends) | [orches-cli/README.md](../../orches-cli/README.md) · [AGENTS.md](../../orches-cli/AGENTS.md) |
| `contracts/aa-v3/` | 6 cross-stack SSOT JSON contracts & deterministic test vectors | [contracts/aa-v3/README.md](../../contracts/aa-v3/README.md) |
| `vendor/aap/` & `alpha/vendor/aap/` | Independent Stable & Alpha upstream AAP / adapter Git Submodules (built via `scripts/build-aap.mjs`) | [`anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol) |
| External repos | Open Agent Protocol / DeepSeek Harness bridge plugin | [`anywhere-agent-protocol`](https://github.com/anywhere-labs/anywhere-agent-protocol) · [`dsh-agent-bridge`](https://github.com/anywhere-labs/dsh-agent-bridge) |
<!-- /aa:block -->

<!-- aa:block id="docs-index.block-workflow" -->
## Block-Aligned Bilingual Proofreading Workflow

Every managed bilingual Markdown file registered in [`docs/blocks.config.json`](../blocks.config.json) is partitioned into globally unique semantic blocks:

```markdown
<!-- aa:block id="arch.three-meshes" -->
...markdown content for this block...
<!-- /aa:block -->
```

- **Cross-file, arbitrary-order alignment**: Blocks pair globally by `id`, never by filename or line index. A block in one Chinese document can map to any section in any English document regardless of ordering or file splitting.
- **Drift lockfile ([`docs/blocks.lock.json`](../blocks.lock.json))**: Records each block's aligned location and normalized SHA-256 hash. Editing one locale without reviewing the other immediately fails CI's `docs` job with the exact stale `block_id`s.
- **Commands**:
  ```bash
  node scripts/docs-blocks.mjs check                # CI gate: parity, lock hashes, links, file:///, mirrors, version
  node scripts/docs-blocks.mjs map                  # Print global block_id -> zh-CN / en file:line table
  node scripts/docs-blocks.mjs review --stale       # Print changed/unaligned blocks side-by-side for proofreading
  node scripts/docs-blocks.mjs review arch.topology # Inspect a specific block across both locales
  node scripts/docs-blocks.mjs lock [block_id ...]  # Sign off proofread blocks into docs/blocks.lock.json
  ```

> **Archive boundary**: Legacy v2.x and early prototype code is archived under Git tag `archive/deprecated-final`; superseded early v3 design proposals live in [`docs/_deprecated/v3/`](../_deprecated/v3/). Active docs must not link into archived proposals as current truth.
<!-- /aa:block -->
