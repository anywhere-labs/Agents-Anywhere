# Agents Anywhere v3 Web Workbench (`web-v3`) — Agent Guidelines

`web-v3/` is the AA v3 Web Workbench & Portable Assistant (Pi Lite) built on **Next.js 16 (App Router) + Tailwind CSS v4 + Base UI + Anywhere UI + MeshCall v0.5 (`meshcall/web`)**.

Read [`.agents/skills/anywhere-ui/SKILL.md`](./.agents/skills/anywhere-ui/SKILL.md) before adding or modifying UI components.

## Architecture Map

- `lib/types/v3.ts` — Unified TypeScript types matching `contracts/aa-v3/*`, `connector-v3/generated/`, and `server-v3`.
- `lib/storage/idb.ts` — Browser IndexedDB vault (`aa-v3-vault`) for client X25519 identity, multi-account sessions, immutable E2EE device trusts (`require_e2ee: true`, `trust_tier: "web_browser"`), offline session cache, assistant conversations, cached DEK, Cloud VFS, and user preferences.
- `lib/api/control-http.ts` — Typed HTTP + SSE client for `server-v3` (`/auth/*`, `/devices/register`, `/drive/*`, `/admin/drive/policies/*`, `/assistant/*`, `/mcp/grants`).
- `lib/auth/oidc.ts` — Browser OAuth 2.0 / OIDC PKCE S256 client (`oidc` auth mode).
- `lib/mesh/control-client.ts`, `lib/mesh/device-tunnel.ts` & `lib/mesh/tunnel/*` — `meshcall/web` control plane (`aa.v3.Control`), dual-mode device tunnel manager (`Noise_IK_25519_AESGCM_SHA256` + normal tunnels), and decoupled tunnel sub-modules (`types`, `lan-relay`, `mappers`, `sas-pairing`, `sessions-api`, `device-api`, `agents-api`).
- `lib/mesh/pairing.ts` & `lib/mesh/session-merge.ts` — Commit-Reveal 8-character Crockford Base32 SAS pairing (`../contracts/aa-v3/sas-vectors.json`), SHA-256 key fingerprint formatter, and cross-client session merger (`../contracts/aa-v3/session-merge-vectors.json`).
- `lib/assistant/{crypto,sync,tokens,vfs,mcp-client,runtime}.ts` — Lazy-loaded Pi Lite agent, arbitrary-password PBKDF2 + AES-256-GCM KEK/DEK encryption, dual-fingerprint sync, Tokens Anywhere PKCE + single-key reuse, OPFS/IDB Cloud VFS, and Streamable HTTP MCP client.
- `lib/terminal/{session,keys,touch,mesh-transport,bridge-transport}.ts` & `components/terminal/*` — Framework-free `aa.v3.Terminals` client (snapshot/seq resume, controller/generation rules, auto-claim, keep_size), key→sequence map, touch gesture state machine, MeshCall duplex and mobile `term.*` bridge transports, and the xterm.js view.
- `app/embed/` & `lib/mobile-embed/` — Production mobile WebView static export (`AA_MOBILE_EMBED=1 corepack yarn mobile:build` → `out-mobile/`, protocol `aa.native/3` in `../docs/v3/mobile-bridge-v3.md`). All mobile-only CSS patches stay strictly inside `html[data-mobile-embed="true"]` or `components/mobile-embed/*`. (Legacy Vite bundle under `embed/` is superseded.)
- `lib/help/` & `app/help/` — Bilingual standalone Help Center (19 pages, offline search, `apple-ux-writing` discipline enforced by `tests/help-docs.test.ts`).
- `lib/platform/{desktop,export-params,route-params}` & `components/desktop/*` — Desktop (`../desktop-v3`) integration: `window.aaDesktop` bridge (OS-keychain secrets, managed connector), green-lock trust tier, control-plane proxy URLs, and the `AA_DESKTOP_EXPORT=1` static export (dynamic routes pre-rendered for the placeholder `_`; read ids with `useRouteParams`, never `useParams`). All of it is inert in the browser.
- `lib/assistant/js-sandbox/*` — Experimental `js_run` tool: QuickJS-WASM (`quickjs-emscripten-core` + `@jitl/quickjs-singlefile-browser-release-sync`) inside a throwaway dedicated Worker, with the workspace bridge (`workspace-bridge.ts`) as the only way out. **Never** evaluate model-generated code as JavaScript of this origin (page, same-origin Worker, `eval`, `new Function`, blob/script injection); all checks on paths and sizes live on the host side of the bridge.
- `lib/assistant/controlled-mode.ts` — Experimental controlled mode (browser assistant as a temporary `aa.v3.Sessions` instance). Serving needs a `BrowserServiceHost`; none exists while `meshcall/web` is call-only, so the toggle stays disabled. Never publish presence for an instance that cannot serve.
- `lib/aap/*` & `lib/timeline/*` — First-party AAP v0.1 browser client (`web-client`, `timeline-adapter`, `interactions`, `parts`, `session-lock`, `use-slot-watch`) and timeline store/auto-fill helpers.
- `lib/kernel/` — React-free Cordis v4 Web Kernel (`ObservableStore`, `useStore`, `createScopedStoreContext`, `createStreamCoalescer`, `HostEnvironmentService`, `SlotRegistry` / `SlotRegistryService` with 4 typed cardinalities `single` / `list` / `keyed` / `chain` + typed `meta`, React 19 `<Slot>` / `<SingleSlot>` / `<KeyedSlot>` / `<ChainSlot>` + `SlotErrorBoundary`, `WebKernelProvider` / `useKernelPlugin`) plus `lib/kernel/services/` 4-layer unidirectional domain services (`hostEnv` → `AuthDomainService` → `TopologyDomainService` → `ConnectionDomainService` with per-account child Cordis Fiber & isolated per-device `lib/generated/cordis.ts` + `meshcall/cordis/web` RPC sub-Contexts → `ProjectionDomainService`). Remember: never use ES `#private` fields inside Cordis `Service` subclasses (`private _` only).
- `lib/plugins/` — Central `SlotMap` contracts (`slot-contracts.ts`) and host/feature Cordis plugins: `builtin-sidepanel-slots.tsx` (shared across Web, Desktop & `AA_MOBILE_EMBED=1`), `builtin-web-slots.tsx` (left sidebar drill panes), `desktop-host-plugin.tsx` (mounted only on Electron Desktop via `useKernelPlugin`), and `mobile-embed-host-plugin.tsx` (mounted only inside `MobileEmbedProviders`).
- `lib/generated/*` — Synced typed MeshCall clients (`agents`, `device`, `device-admin`, `local-admin`, `logs`, `previews`, `terminals`), browser-safe Cordis RPC glue (`cordis.ts` via `meshcall/cordis/web`), and compiled `changelog.ts` (never hand-edit).
- `lib/providers/*` & `lib/notifications/*` — Native Model Gateway sync/vendor models (`gateway`, `sync`, `vendor-models`) and live notification policy, 15s manual-interrupt suppression, audio chime, badge & Web Push dispatch.
- `lib/{crypto,errors,orches,oauth,announcements,qr,ui}/*` — WebCrypto/SHA-256 helpers, structured RPC error mapping, Orches skill bundle, OAuth consent, announcement read state, SVG QR renderer, IME & header blur utilities.
- `lib/state/{workbench-context,workbench-provider,use-workbench-domains,assistant-context}.tsx` — Top-level providers wired into `components/web-providers.tsx`; `WorkbenchProvider` consumes the 4-layer Cordis domain stores (`useAuthSlice` / `useTopologySlice` / `useConnectionSlice` / `useProjectionSlice` via `useStore`).
- `app/(workbench)/` — Every workbench page (home `/`, `/new`, `/sessions/[deviceId]/[sessionId]`, `/devices/[deviceId]`, `/orches`, `/orches/[conversationId]`, `/settings`) shares one `WorkbenchShell` from `app/(workbench)/layout.tsx`, so the sidebar, Orches and their state survive navigation with instant (`0ms`) route switches (no page-switch animation); pages render only their own content. `/assistant` redirects to `/orches`. `/admin/previews` lives inside `AdminLayout`.
- `components/workbench/*` & `components/conversation/*` — Workbench chrome (`WorkbenchShell`, AA v2-aligned default-mode `WorkbenchSidebar` with top actions → flat collapsible `Devices` (semantic `bg-series-1..8` color dots) → `Pinned` (projects + sessions) → top-level `Projects` (Device/Agent filter + Create Project dialog + collapsible folders) → `Unassigned`, plus assistant-first mode, ⌘K `CommandPalette`, `SettingsDialog` (⌘, and the account menu, including `Settings › Orches`), `NewConversation`, `FileBrowser`, `E2eeLockBadge`, single-sidebar offline-capable `AssistantPanel` (Orches, `"local::offline"` local-first support), `Dock` / `ResizeHandle`, dialogs) and the conversation (timeline renderer shared with the mobile bundle, full AAP v0.1 `slots`/`commands`/`capabilities`/`rewind`/`file_refs`, `Composer`, `ConfigPickers`, `ApprovalDock`, `QueueRows`, `SidePanel`, `ConversationHeader`, `ShortcutsDialog`). Unpaired encrypted devices render only a borderless centered pairing prompt.
- `lib/workbench/*` — AA v2-aligned cross-device sidebar sections (`buildSidebarSections`, `capSidebarSessions`) and per-device Spec §7 `Device → Project → Session` tree (`buildProjectGroups`, `sortDeviceSessions`, `recent | manual` Fractional Indexing ordering), unified `setSessionPinned` & `markSessionRead` sync, per-account local UI memory (pins, section & project expansion, last start, panel), cached device status/settings and drive quota, unified-diff parser.
- `lib/attachments/*` — Attachment transfer (RPC ≤ device cap, Cloud Drive + `fetch_drive_file` above it, one-time AES-GCM key for encrypted devices) and image preview cache.
- `lib/drive/*` & `components/drive/*` — The Cloud Drive page (`app/(workbench)/drive/page.tsx`, folder in the query string `?path=` so the static export needs no dynamic route): path helpers mirroring `server-v3` `core/drive.py` (names, joins, the server-created `/Transfers` and `/Orches` folders, `driveHref`), the row model and what each row allows, expiry / retention formatting, the upload pre-check and presigned upload into a folder, and the page components (`DriveBrowser`, entry table, breadcrumbs, name / move dialogs, upload queue). The server stays the authority on paths; client checks only give friendlier messages.

## Hard Product & Design Guardrails

- **AA v3 Auth Boundary**: AA only supports simple password login (`local` mode), role permissions (`admin` / `member`), and acting as an OAuth/OIDC client (`oidc` mode + Tokens Anywhere client). Do NOT add IdP or general OAuth provider UI to `web-v3`.
- **Web Grey Lock**: Encrypted devices in a browser MUST render the grey lock tier (`trust_tier: "web_browser"`), NEVER green lock, and NEVER fall back to plaintext when locally pinned (`require_e2ee: true`). Only the bundle shipped inside Desktop (`isDesktopApp()` in `lib/platform/desktop.ts`) is a verified app and renders the green lock (`verified_app`).
- **Any-Password Assistant E2EE**: NEVER enforce an artificial minimum password length or block weak passwords on assistant encryption; only show a calm advisory for short passwords.
- **Anywhere UI Discipline (enforced by `tests/design-discipline.test.ts` & `tests/i18n.test.ts`)**:
  - Zero hard-coded hex colors in `.tsx` files (except `viewport.themeColor` in `app/layout.tsx`).
  - Keep `app/globals.css` two-tier `superellipse(1.35)` / `round` geometry and `HarmonyOS Sans SC` CJK-only font stack verbatim.
  - Keep sidebar wordmark hover-free (`components/console/section-switcher.tsx`) and mobile sidebar trigger standalone (`components/console/collapsed-nav-bar.tsx`).
  - Language switcher lives ONLY inside Settings › General (never duplicated in the sidebar).
  - Never expose raw dotted claim keys (like `aa.drive_quota_mb`) to end users; render allowances with `DetailCard` / `DetailList` using rich localized copy.
  - Keep `lib/locales/en.ts` and `lib/locales/zh-CN.ts` in exact key + placeholder parity, and likewise each page module pair merged in `lib/i18n.ts` (`en-drive.ts` / `zh-CN-drive.ts`).
- **No Lockfile Commits**: Never commit `yarn.lock`.

- **Desktop static export**: `desktop-v3` ships this app as a static export (`AA_DESKTOP_EXPORT=1 corepack yarn build`). Do not add server-only features (route handlers, middleware/proxy, server actions, `cookies()`/`headers()`); new dynamic routes need a `layout.tsx` with `generateStaticParams() { return exportPlaceholderParams(...) }` plus `PathKeyed`, and their pages must use `useRouteParams`.

## 字号与层级 (type scale and hierarchy)

Hierarchy comes from a few steps used the same way everywhere, then weight and colour; not from many sizes.

| Size | Token | For |
| --- | --- | --- |
| 12px | `text-xs` | Meta only: timestamps, counts, keyboard hints, badges, a hint line under a row. Never text the user must read to act. |
| 14px | `text-sm` | UI text: sidebar rows, buttons, menus, form labels, settings rows, panel content, thinking and tool output (`Markdown size="compact"`). |
| 15px | `text-reading` (line height 1.7) | Conversation text: replies (`Markdown`), user bubbles, the composer on wide screens. Headings inside a reply stay within a step of the text (h1 1.25em, h2 1.125em, h3–h6 1em; `.aa-md` in `app/globals.css`). |
| 16px | `text-base` | Section and dialog titles; the composer on phones (keeps iOS from zooming on focus). |
| 18px | `text-lg` | Empty-state titles and the like. |
| 24px | `text-2xl` | Page titles (`PageHeader`). |

- No arbitrary sizes (`text-[11px]`, `text-[13px]`, …). The one exception is avatar initials sized to their circle.
- Secondary information keeps its size and turns `text-muted-foreground`; it is not shrunk a step.
- Weight: 400 for text, 500 for row names and bar titles, 600 for page and dialog titles.
- The brand wordmark is the Agents Anywhere handwriting (pre-shaped Caveat outlines in `components/brand-wordmark.tsx`, the same mark as v2); it is the one place a script face appears and is never swapped for a UI font.

## Panels

- The left sidebar (`components/ui/sidebar.tsx`, offcanvas) folds away with ⌘B or the button in its header; while folded, `SidebarReopen` keeps a sidebar button and a new-conversation button at the top left. Its width comes from the shell (`--sidebar-width`), dragged by the right edge, double-click for the default; both are kept in this browser (`aa.sidebar.*`).
- Right-hand panels use `Dock` (`components/workbench/dock.tsx`): docked beside the page (pushing it over) or, when there is no room, over it; they slide in and out whole with `DOCK_EASE` and are resized by the left edge. Orches docks from 1024px (⌘J or its sidebar row); the conversation side panel docks while the thread keeps 520px. Phones use bottom sheets.

## Structural Evolution & Good/Bad Examples

新功能与重构遵循「做对更省事、碰了就搬一块」：

- **Good examples (follow these)**:
  - Pure protocol / state utilities: `lib/mesh/pairing.ts` (211L), `lib/mesh/session-merge.ts` (471L), `lib/terminal/session.ts` — framework-free, single responsibility, easy unit tests.
  - Decoupled transport & RPC facades: `lib/mesh/tunnel/{types,lan-relay,mappers,sas-pairing,sessions-api,device-api,agents-api}.ts` behind `TunnelRpcHost` (reduced `lib/mesh/device-tunnel.ts` from 3437L to 1275L).
  - Layered feature modules: `lib/drive/*` + `components/drive/*` — pure domain logic cleanly separated from React views.
- **Anti-patterns (do NOT keep expanding)**:
  - `components/workbench/workbench-sidebar.tsx` (3578L)
  - `app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx` (3002L)
  - `lib/state/workbench-provider.tsx` (2909L) & `lib/state/assistant-context.tsx` (2890L)
- **Populated drawer**: `lib/mesh/tunnel/`
  - Now holds transport/LAN relay helpers, SAS pairing glue, pure mappers, and per-domain RPC facades (`sessions-api`, `device-api`, `agents-api`). Add new device-tunnel RPC helpers or protocol mappers inside `lib/mesh/tunnel/<unit>.ts` rather than expanding `lib/mesh/device-tunnel.ts`.
- **Touch-and-move rule**: Any PR modifying >50 lines in a `>1500`-line file should move the touched slice into a focused sibling module.
- **Hard architectural boundaries (machine-enforced by `eslint.config.mjs` & `tests/architecture-guard.test.ts`)**:
  - **UI never touches Cordis**: `app/**` and `components/**` (except provider roots `web-providers.tsx` & `mobile-embed-providers.tsx`) must never import `"cordis"`, call `useWebKernel()`, call `ctx.slots.register()`, or import host plugins (`desktop-host-plugin` / `mobile-embed-host-plugin`).
  - **No back-imports into slotted shells or Desktop UI leakage**: `workbench-shell.tsx`, `settings-dialog.tsx`, `workbench-sidebar.tsx`, and `side-panel.tsx` consume Slots and never import plugin-owned Desktop/view components; new Desktop UI must be contributed via `lib/plugins/desktop-host-plugin.tsx`, never imported directly from `@/components/desktop/*`.
  - **Slot design principles (coarse-grained only)**: Use Slots strictly for **coarse-grained open extension surfaces** (navigation entries `sidebar.nav.top`, drill panes `sidebar.drill.pane`, side-panel views `sidepanel.view`, host dialogs `shell.overlays` / `settings.*`, conversation tool cards `conversation.*`) and **cross-host variation points** (Web / Desktop / Mobile Embed). **NEVER use Slots for per-row rendering inside high-frequency or virtualized lists** (e.g. sidebar project/session/device rows) — render modular row components directly with flat, referentially-stable props + standard `React.memo`. Every `*SlotProps` interface in `lib/plugins/slot-contracts.ts` MUST stay **≤ 8 fields** and MUST NOT carry `render*` callback pass-through closures.
  - **Scoped state & stream primitives**: Prefer `createScopedStoreContext` (`lib/kernel/scoped-store-context.tsx`) for multi-row containers (gives constant ref-backed `useActions()` + fine-grained `useSlice()` with 0 sibling rerenders and 0 manual callback wrappers) and `createStreamCoalescer` (`lib/kernel/stream-coalescer.ts`) for high-frequency RPC/SSE streams (sync snapshot commit + micro-batched deltas + throttled persistence + `dispose()`).
  - **Strict one-way Kernel DAG & browser-safe MeshCall**: `lib/kernel/**` never imports `@/components/*`, `@/app/*`, `@/lib/plugins/*`, or `@/lib/state/*`; browser code must use `meshcall/web` / `meshcall/cordis/web`; `lib/plugins/slot-contracts.ts` stays pure types; mobile-embed plugins never pull Desktop/Vault/Orches modules.
  - **Cordis Service Proxy safety**: Zero ES `#private` fields on any `extends Service` subclass (use TypeScript `private _`).
  - **Ratchet size walls**: `lib/kernel/** <= 350L`, `lib/plugins/** <= 450L`, refactored shells locked at their reduced ceilings, and **no new source file > 1,000 lines** (legacy `>1000L` files are frozen in `tests/architecture-guard.test.ts` and only ratchet downward).
- **Hard wall — no vacuous guard tests**: File-scanning guard tests (such as `tests/design-discipline.test.ts` and `tests/architecture-guard.test.ts`) MUST assert that their scanned target set is non-empty (`> 0`). Never keep a regex/AST guard that silently matches 0 call sites and passes vacuously.

## Verification

```bash
corepack yarn typecheck && corepack yarn lint && corepack yarn test && corepack yarn build
```

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
