<!-- aa:block id="dev.toolchain" -->
# Agents Anywhere v3 Development & Gotchas Guide

> [简体中文版本](../zh-CN/development.md) · Applies to: v3 mainline (`3.0.0-beta.9`)

### Toolchain & Repository Rules

- **Toolchains**: Node.js **≥ 22.5** (CI pins `22.23.2`, Corepack + Yarn 4), Python **3.12+** (`uv`), Go **≥ 1.24**, Docker Compose, Xcode **26+** (iOS), JDK **17** + Android SDK `platforms;android-37.0` / `build-tools;36.0.0` (Android).
- **No monorepo root build command**: Install dependencies and run checks in each affected module.
- **Never commit lockfiles**: `yarn.lock`, `uv.lock`, and `package-lock.json` are intentionally `.gitignore`d.
- Develop and test in [Alpha](../../alpha/AGENTS.md). The Stable paths and commands below are for release maintenance. Follow the guide in each module for your channel.
- Start one short-lived branch per independent goal from the latest `main`. Use `<type>/<domain>/<topic>` with `fe` / `be` / `conn` / `dsk` / `apk` / `ios` / `cli` / `docs` / `all`. Join multiple domains with `+`. Use `conn` for Connector because Windows reserves the name `con`.
- Keep implementation, tests, docs and review revisions in one PR. Use Conventional Commits and update [CHANGELOG.md](../../CHANGELOG.md) in that PR for user-visible changes. Use separate worktrees only for parallel work. Before cleaning up your own temporary worktree and branch, verify that the latest changes landed and the worktree is clean.

### Local Infrastructure (PostgreSQL 17 + Redis 8)

```bash
docker compose -f docker/docker-compose.local.yml up -d postgres redis

# One-time test DB for server-v3 (pytest wipes all tables — NEVER point at dev or prod!)
docker compose -f docker/docker-compose.local.yml exec postgres \
  psql -U agents_anywhere -c 'CREATE DATABASE agents_anywhere_v3_test'
```

> Note: Local dev compose ([`docker/docker-compose.local.yml`](../../docker/docker-compose.local.yml)) uses Postgres user `agents_anywhere` on port `55432`; self-hosted production compose ([`docker/v3/compose.yml`](../../docker/v3/compose.yml)) uses `POSTGRES_USER=aa` and `POSTGRES_DB=aa`. Do not mix them up.
<!-- /aa:block -->

<!-- aa:block id="dev.checks-matrix" -->
## Per-Subproject Build, Dev & Headless Check Matrix

Run only checks affected by your edits; run `node scripts/docs-blocks.mjs check` whenever touching docs.

| Subproject | Install & Core Headless Checks | Local Dev / Packaging |
| --- | --- | --- |
| **`connector-v3/`** | `corepack yarn install && corepack yarn check` (`MESHCALL_STRICT=1` + tests + contract drift) | `corepack yarn build` (required before `desktop-v3` tests) |
| **`server-v3/`** | `uv sync --group dev && uv run ruff check aa_control migrations scripts tests && MESHCALL_STRICT=1 uv run python scripts/export_contracts.py --check && AA_CONTROL_TEST_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere_v3_test AA_CONTROL_TEST_REDIS_URL=redis://127.0.0.1:56379/15 MESHCALL_STRICT=1 uv run pytest -q` | `AA_CONTROL_DB_URL=postgresql+asyncpg://agents_anywhere:agents_anywhere_dev_password@127.0.0.1:55432/agents_anywhere uv run alembic upgrade head && uv run uvicorn aa_control.main:app --host 127.0.0.1 --port 8787 --reload` |
| **`web-v3/`** | `corepack yarn test && corepack yarn typecheck && corepack yarn contracts:check && corepack yarn changelog:check` | `AA_CONTROL_SERVER_URL=http://127.0.0.1:8787 corepack yarn dev` (`:3001`)<br>Desktop export: `AA_DESKTOP_EXPORT=1 corepack yarn build`<br>Mobile embed: `AA_MOBILE_EMBED=1 corepack yarn mobile:build` |
| **`desktop-v3/`** | `corepack yarn check` (build `connector-v3` first) | `corepack yarn dev` · `dist:mac` / `dist:win` / `dist:linux` |
| **`orches-cli/`** | `go vet ./... && go test -race ./...` | `CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o ./bin/orches ./cmd/orches` |
| **`ios-v3/`** | First time: `./ios-v3/scripts/bootstrap.sh --clone`; core tests: `cd ios-v3/Packages/AAClientCore && swift test` | `./ios-v3/scripts/preflight-release.sh` (keep Team ID in ignored `ios-v3/Config/LocalSigning.xcconfig`) |
| **`android-v3/`** | `cd android-v3 && ./gradlew :core:test :app:testDebugUnitTest :app:assembleDebug` | `./android-v3/scripts/sync-web-embed.sh --build && ./android-v3/scripts/preflight-release.sh` |
| **Docs & Blocks** | `node scripts/docs-blocks.mjs check` | `node scripts/docs-blocks.mjs review --stale` · `lock` |
<!-- /aa:block -->

<!-- aa:block id="dev.source-map" -->
## Repository Source Directory Map

| Subproject | Key Paths & Responsibilities |
| --- | --- |
| **`connector-v3/src/`** | `host/connector-host.ts` (wiring), `host/local-router-host.ts` (`LocalMesh`), `host/cloud-client.ts` (control HTTP & Device Flow), `services/*.ts` (Zod RPC contracts), `runtime/agents/multi-agent-aap-hub.ts` (19-agent hub), `runtime/agent-config/` (13-agent native Model Gateway), `runtime/lan/` (`LanMesh` single-port gateway & 1-hop relay), `runtime/mcp/` (local loopback MCP), `security/{device-gate,sas-pairing}.ts`, `storage/` (`state.db` / `cache.db`) |
| **`server-v3/aa_control/`** | Strict layering enforced by `tests/test_architecture.py` (`api/` & `rpc/` → `services/` → `core/` & `infra/`): `api/` (95 paths), `rpc/` (`aa.v3.Control` 18 methods), `services/` (auth/tunnels/ACL/Drive/Orches/previews/push), `core/config.py` (181 settings), `infra/` (PG/Redis/S3/APNs/JPush/MeshCall) |
| **`web-v3/`** | `lib/mesh/{control-client,device-tunnel,pairing,session-merge}.ts`, `lib/aap/timeline-adapter.ts`, `lib/state/workbench-context.tsx`, `lib/platform/desktop.ts`, `app/embed/` + `lib/mobile-embed/` (`aa.native/3`), `lib/help/` (19 Help Center pages + `apple-ux-writing` tests), `lib/locales/` (bilingual UI strings) |
| **`desktop-v3/src/`** | `main/connector-supervisor.ts` (`managed`/`attached`/`conflict`), `main/app-protocol.ts` (`app://aa/` static server + control proxy), `main/secure-store.ts` (OS Keychain), `main/deep-link.ts`, `main/machine-state.ts` (`desktop-v3.json`), `preload/preload.cts` |
| **`ios-v3/`** | `Packages/AAClientCore/Sources/AAClientCore/{Generated,Security,Auth,AAP,Mesh,Push,Bridge}/` + `AgentsAnywhere/{Shell,Conversation,Terminal,Views,Web}/` |
| **`android-v3/`** | `core/src/main/kotlin/.../{generated,*}` (pure JVM core) + `app/` (Jetpack Compose + Kyant Backdrop Liquid Glass shell) |
| **`orches-cli/`** | `cmd/orches/main.go`, `internal/cli/{app,commands_sessions,commands_io,resolver}.go`, `internal/config/`, `internal/mcp/`, `internal/format/`, `internal/skill/` |
<!-- /aa:block -->

<!-- aa:block id="dev.sync-chains" -->
## Cross-Stack Sync Chains (Contracts / AAP / Skill / Versions / Changelog)

1. **After changing MeshCall service signatures or schemas**:
   ```bash
   (cd connector-v3 && corepack yarn contracts:generate)          # if connector-v3 changed
   (cd server-v3 && MESHCALL_STRICT=1 uv run python scripts/export_contracts.py)  # if server-v3 changed
   (cd web-v3 && corepack yarn contracts:sync)
   (cd desktop-v3 && corepack yarn contracts:generate)
   ./ios-v3/scripts/sync-contracts.sh
   ./android-v3/scripts/sync-contracts.sh
   ```
2. **Syncing & building upstream AAP submodules (`vendor/aap` / `alpha/vendor/aap`)**:
   ```bash
   git submodule update --init --recursive
   node scripts/build-aap.mjs all
   ```
3. **After changing `orches-cli` or Agent Skills (`skills/agents-anywhere/`)**:
   ```bash
   (cd connector-v3 && node scripts/sync-orches-skill.mjs generate)
   ```
4. **After updating in-app release notes (`changelog/`)**:
   ```bash
   (cd web-v3 && corepack yarn changelog:generate && corepack yarn changelog:check)
   ```
5. **Bumping unified v3 versions (10 files + Android `versionCode` + iOS build)**:
   ```bash
   node scripts/bump-v3-version.mjs 3.0.0-beta.10
   node scripts/bump-v3-version.mjs --check
   ```
<!-- /aa:block -->

<!-- aa:block id="dev.migration-conflicts" -->
## Resolving Parallel PR Migration Conflicts (`server-v3`)

When two concurrent PRs claim the same `server-v3/migrations/versions/v3_N.py` sequence number, the PR merged into `main` first keeps `v3_N` and the later PR renumbers:

1. Merge latest `main`, keeping `main`'s `v3_N.py` intact—never merge two migrations into one file.
2. Rename your migration to `v3_(N+1).py` and update `revision`, `down_revision`, and its docstring.
3. Run `uv run alembic upgrade head` and `uv run pytest -q` against your disposable local test DB to verify a clean upgrade path.
4. Update the migration reference in `CHANGELOG.md` and [`protocols-and-contracts.md`](protocols-and-contracts.md).
<!-- /aa:block -->

<!-- aa:block id="dev.gotchas" -->
## Hard-Won Engineering Gotchas

Every item below caused real bugs or CI failures—verify them before shipping changes:

1. **Always isolate local data dirs during testing**: Desktop and `anywhere-cli` share `~/.agents-anywhere/connector-v3` (holding live credentials, approved peers, and Model Gateway original backups). Always pass `--data-dir <tmp>` / `AA_CONNECTOR_DATA_DIR` (and `--user-data-dir` for Desktop) in experiments and integration tests.
2. **Node 22 (CI) vs. Node 24 (local) `unref()` timer semantics**: CI pins `Node 22.23.2`. Uncleaned `unref()` timers or lingering handles behave differently on exit between Node 22 and 24—verify critical tests on Node 22.
3. **Monotonic vs. wall-clock timers**: `setTimeout` tracks monotonic time while expiry checks (`Date.now()`) track wall time. After sleep/wake or clock drift, a timer may fire early—always re-check `Date.now() < deadline` inside callbacks and re-arm for the remaining duration.
4. **Strip `ELECTRON_RUN_AS_NODE` in spawned child processes**: When Electron launches external CLIs, agents, or shells, delete `ELECTRON_RUN_AS_NODE` so child processes don't accidentally run Electron binaries in Node mode (see `desktop-v3/scripts/bundle-connector.mjs`).
5. **Next.js Desktop static export dynamic-route rules**: `AA_DESKTOP_EXPORT=1` pre-renders dynamic routes with placeholder `_`. Every new dynamic route needs `generateStaticParams() { return exportPlaceholderParams(...) }` + `PathKeyed`, must read params via `useRouteParams` (never `useParams`), and must avoid Server Actions, Route Handlers, or `cookies()`.
6. **Mobile WebView CSS isolation**: Any mobile-embed CSS override must live strictly inside `html[data-mobile-embed="true"]` in `web-v3/app/globals.css` or under `components/mobile-embed/*`—never inside shared `components/ui/*` primitives (enforced by `tests/design-discipline.test.ts`).
7. **Server v3 `WorkerLoop` cross-loop bridge**: MeshCall RPC handlers in `server-v3` run on a dedicated worker loop; accessing FastAPI's primary async DB/Redis resources must go through `_on_app_loop`—never share an `AsyncSession` across event loops.
8. **CI path filtering**: [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) triggers `connector-v3`, `server-v3`, `web-v3`, `desktop-v3`, `orches-cli`, `ios-v3`, and `docs` strictly by changed path (`contracts/aa-v3/` triggers all). Full Android builds and iOS device archives are verified via local `preflight-release.sh` and `release-v3.yml`.
<!-- /aa:block -->
