# vendor/aap

`@anywhere-labs/aap`, `@anywhere-labs/aap-adapter-acp`, `@anywhere-labs/aap-adapter-agy`,
`@anywhere-labs/aap-adapter-claude`, `@anywhere-labs/aap-adapter-codex` and `@anywhere-labs/aap-adapter-pi`, packed as tarballs because
the packages are not on a registry yet. `connector-v3`, `web-v3` and `desktop-v3` install them with
`file:../vendor/aap/…`.

**The source is not in this repository.** It is `anywhere-labs/anywhere-agent-protocol`
(<https://github.com/anywhere-labs/anywhere-agent-protocol>); the tarballs hold only its compiled `dist/src`. Review and
change behavior there, then re-vendor. Do not edit the tarballs by hand.

| Tarball | Built from | Source directory |
| --- | --- | --- |
| `anywhere-labs-aap-0.1.0.tgz` | `ddfd305a40057c2348c6eb565d0051b266a4542a` | `packages/aap-ts` |
| `anywhere-labs-aap-adapter-acp-0.1.0.tgz` | `ddfd305a40057c2348c6eb565d0051b266a4542a` | `adapters/acp` |
| `anywhere-labs-aap-adapter-agy-0.1.0.tgz` | `ddfd305a40057c2348c6eb565d0051b266a4542a` | `adapters/agy` |
| `anywhere-labs-aap-adapter-claude-0.1.0.tgz` | `ddfd305a40057c2348c6eb565d0051b266a4542a` | `adapters/claude` |
| `anywhere-labs-aap-adapter-codex-0.1.0.tgz` | `ddfd305a40057c2348c6eb565d0051b266a4542a` | `adapters/codex` |
| `anywhere-labs-aap-adapter-pi-0.1.0.tgz` | `ddfd305a40057c2348c6eb565d0051b266a4542a` | `adapters/pi` |

`ddfd305` ([#37](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/37)) caches native `aap-adapter-agy` load metadata (`GetCascadeModelConfigData`, `FetchAdminControls`, `GetSlashCommands`) and summary-known permission presets per backend (eliminating full `GetAllCascadeTrajectories` scans on every conversation open), decouples concurrent `Handoff` reads and unrelated session `acquire()` calls from the global lifecycle barrier while pinning idle retirement, adds a 1.5s TTL cache on OS `desktopRunning()` probes, and adds bounded LRU disk eviction (`512` entries / `256 MiB`) to `MediaCache`.

`165a87a` ([#31](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/31)) removes direct SQLite reading from `aap-adapter-agy` in favor of official Antigravity Connect RPCs (`GetAllCascadeTrajectories`, `JetboxSubscribeToSummaries`, `StreamAgentStateUpdates`, `RequestAgentStatePageUpdate`), cuts large-conversation initial snapshot latency to ~12–40 ms by subscribing to the latest 50 steps and extending to turn boundaries, adds bounded backward history pagination via `getTimeline` and isolated archive streams (with a 1 MiB soft `watchSession` snapshot cap), bumps the Desktop Sidecar plugin to `0.1.7` (with graceful degradation for older plugins), fetches checklist parameters on demand, and completes native item projection for images, file locations, question results, system prompts, command states, and per-turn cumulative diffs.

`608ca48` ([#33](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/33)) fixes `aap-adapter-codex` hanging on large paginated Codex threads (`historyMode: "paginated"`, `Agents-Anywhere#1280`): replaces eager `thread/read(includeTurns: true)` / `thread/resume` full-history hydration with `thread/read(includeTurns: false)` + bounded `thread/turns/list` (default 20, max 50) and lazy backward pagination via `getTimeline` (monotonic `seq` starting at `1_000_000` without rotating `epoch`), defaults `ensureResumed` to `excludeTurns: true` with `initialTurnsPage` support and legacy `-32601`/`-32602` fallbacks, uses lightweight `itemsView: "notLoaded"` turn headers for `rewindSession` and `ForkHistory`, caps outgoing `Snapshot`/`TimelineSlice` payloads to 12 MiB (`boundTurnsByBytes`), raises Desktop bridge `maxPayload` to 64 MiB, and adds wall-clock-rearmed per-request RPC timeouts (`45s`), `AbortSignal` cancellation, and fail-fast malformed JSON-RPC error rejection in `CodexRpc`.

`5f133f9` ([#30](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/30)) speeds up `aap-adapter-agy` native hydration via `CLIENT_TRAJECTORY_VERBOSITY_PROD_UI`, recovers huge or payload-truncated trajectories (>4k steps or `steps.length < numTotalSteps`) via `GetCascadeTrajectorySteps` (Sidecar plugin `0.1.6`) / paged `StreamAgentStateUpdates` with fail-safe fallback to `transcript.jsonl`, parallelizes independent metadata RPCs and recent `GetTurnDiff` / `GetRevertPreview` checks with foreground-priority background backfill, formats `CORTEX_STEP_TYPE_GENERIC` `stepRenderInfo`, canonicalizes native permission modes to `DEFAULT_AGY_MODES`, filters empty 0-step `native/summaries` placeholders, fixes Electron `app.asar` version reads, `CLEARED` terminal states, and `gitFolder` URIs; enforces weak-to-strong reasoning effort ordering across ACP, AGY, Codex, Claude, and Pi adapters; and upgrades `adapters/codex/bridge` (`v0.2.0`) with HTTP/1.1 TLS ALPN for WebSocket upgrades, unconstrained `workspace_backend_origin` backfill for Codex Desktop 0.179+, `--service-dir` persistent daemon mode, and Bearer-authenticated `GET /aa/health`.

`9bf32d3` ([#29](https://github.com/anywhere-labs/anywhere-agent-protocol/pull/29)) keeps Codex child approvals and questions with their originating conversation. The five other packages have identical contents.

`0c2f636` (PRs `#25`, `#26`, `#27`) merges: `#25` (`aap-adapter-codex` opt-in desktop App Server handoff via per-thread lock routing, zombie-turn steer recovery fixing `Cannot steer: no active turn to steer` after stopped turns, paginated `model/list`, config-backed default model/effort, atomic `setSelections`, 0-turn rewind header/usage/children cleanup, and anti-silent-privilege-escalation on historical resume); `#26` (`aap-adapter-agy` Connect RPC Sidecar/managed backend support, per-conversation permission mode annotations, and model/thought/rewind fixes; Connector v3 keeps `transport: "acp"` as the default unless `AA_AGY_TRANSPORT=native` is set); and `#27` (`packages/aap-ts` `resetTimelineEpoch` isolating cached/in-flight sends, `aap-adapter-claude` validating 0-turn conversation rewind before `rewindFiles` + reading user/project settings & env defaults + atomic `setSelections` rollback, `aap-adapter-pi` preserving pre-send/0-turn selections across worker respawn + clearing 0-turn/branched usage + per-model thinking levels, and `aap-adapter-acp` isolating historical sessions from new-session defaults + buffering early setup updates + skipping disabled/no-op RPCs + projecting legacy `current_mode_update`/`current_model_update`).
`0940eef` (PR `#22`) fixes `aap-adapter-codex` `thread/list` to send `modelProviders: []` (with legacy fallback) and raises the refresh cap to 2000 so threads across all Codex model providers are listed; reads Codex's own configured/active providers via `modelProvider/list` (with `config/read` fallback), locks sessions whose recorded `modelProvider` is not configured (`capabilities.send.reason = "model_provider_not_configured"` + optional `ext["codex/*"]` provider metadata while preserving read-only `thread/read` history), and adds the `continue_with_provider` session action that forks history onto a chosen active Codex provider via `thread/fork` and returns `created_session`.
`909ff3d` (PR `#21`) fixes Windows `npm.cmd` / `npx.cmd` shim resolution in `resolveWindowsCmdShimToJs` (skipping `NPM_PREFIX_JS` / `npm-prefix.js` via a two-pass `SET` + `%*` resolver), maps JSON-RPC `-32602` to `invalid_argument`, adds Windows `cwd` normalization + native `cwd` preservation + cold-start/`fork` `-32002` recovery in `aap-adapter-acp` (Qoder), adds `replayFrom: { type: "start" }` hydration + `auth/status` startup/prompt/empty-reply guards + idempotent `cancelQueued` (CodeBuddy), propagates `_meta["qwen.workflowMode"].available === false` onto `Selection.disabled` with non-500 rejection (Qwen), and handles small-session Pi `compact` cleanly with a benign `{ notice }` and closed standalone turn.
`5c9e5d3` (PR `#20`) fixes ACP v1 `session/set_config_option` to include `type: "id"` for select-style config options (fixing CodeBuddy CLI `-32602` errors when switching models, issue `#1163`) and advertises & handles reverse `fs/read_text_file` requests in `AcpAgentAdapter` (fixing ACP v1 attachment reading such as Doubao / CodeBuddy, issue `#1083`).
`8142d04` (on top of `f17d165` and `fa9a088`) guards `PiAgentAdapter.detectPiVersion()` `execFile` with `try/catch` (alongside `fa9a088`'s Windows `.cmd` shim unwrapping and `windowsHide` preload that fix Windows `spawn EINVAL` on `pi.cmd`), fixes `ClaudeAgentAdapter` marking denied-tool interruptions cleanly as `interrupted` (suppressing Claude CLI's raw `[ede_diagnostic]` `result_type=user` / `stop_reason=tool_use` error bubble), and updates `ClaudeAgentAdapter` / `PiAgentAdapter` `text_input` handlers to accept both spec `string` and `{ text: string }` payloads.
`dc476b6` adds the first-party native `@anywhere-labs/aap-adapter-pi` adapter (`adapters/pi/`) driven via `pi --mode rpc` with zero-process JSONL history, tree rewind/inclusive fork, embedded permission & Plan Mode extension hooks, Project Trust interactions, dynamic vision capability, compaction/retry notices, and third-party extension event-bus bridging.
`5d06c5c` replaces the hardcoded `auth: { status: "authenticated" }` in `ClaudeAgentAdapter` and `CodexAdapter` with real auth status inspection (SDK `init.account` / env credentials for Claude Code, and `getAuthStatus` / env credentials for Codex) and makes `authenticate()` verify real sign-in state instead of returning a stub success.
`de18196` fixes `AcpAgentAdapter.ensureManagedSession` so `session/list` entries that supply a historical `updatedAt` without `createdAt` (as in Pi and MiniMax Code) derive `created_at` from `updatedAt` instead of stamping `created_at = now` and clamping `updated_at` forward downstream.
`2d553f1` maps MeshCall `ErrorCode.METHOD_NOT_FOUND` to `AapError("unsupported_capability")` (preserving `details.mesh_code`) in `connectMeshCall` so legacy AAP peers without `get_commands` / `get_slots` / `watch_slots` degrade cleanly instead of throwing `internal` errors.
`0068a78` merges both `adb3458` (live mid-turn auto-compaction detection via incremental `transcript.jsonl` tailing plus explicit manual `/compact` running/completed/failed/cancelled status lifecycle in `agy`, and Claude Agent SDK `system/status` `compacting` → in-place `system/compact_boundary` compaction progress with token metadata) and `636c88b` (`resolveWindowsCmdShimToExe` and `inspectWindowsPeExecutable` in `@anywhere-labs/aap/adapters`, direct launch of pass-through Windows `.cmd` → `.exe` shims without `cmd.exe`, and `resolveClaudeCodeExecutable` Windows npm `.cmd` shim unwrapping).
`24d92b4` merges both `e7cae0d` (bounded per-entity coalescing watch queues with lazy snapshot resync across all five `AapSessionEngine` watch streams and `MultiplexedFrameClient`, plus 40ms streaming delta batching with synchronous boundary flushes and unref'd timer cleanup across the ACP, AGY, Codex, and Claude adapters) and `c0d1e18` (sanitizing local workspace and attachment paths in Codex preview titles, ordering user text ahead of attachments in `turn/start`, and guarding `thread/sample` auto-titles against returning raw paths).
`046f32f` handles replies delivered alongside turn startup, on top of `27dbccb` which lets the host enable automatic native Codex titles after a successful first turn.
`3bccf0b` reports the completion of each Codex context compaction independently of the current turn.
`476d0b4` keeps pending questions available when a turn ends or history loads partially.
`194e18f` adds non-blocking Codex questions, reply delivery and history recovery on top of `3bb5474` (the merge of `44b8dd5`).
`44b8dd5` is "fix(codex): preserve sidebar recency order via recencyAt and read-only thread/read" (on top of `76ef405` / `aea7c3c`). `aea7c3c` is "feat(aap+agy): add failed checklist status, enrich checklist summaries, and map agy update_steps" (on top of `476ac83`), where `476ac83` is "feat(aap): add on-demand get_commands, get_slots, watch_slots, and session projections" (on top of `edc86af` / `3a574db` "feat(agy): add createAppDataDir option and live setCreateAppDataDir switching" and `00ced4e` "perf(aap+agy): eliminate wrong-worker 5s session/load stalls, lazy-load brain slots, and place subagents in their parent turns", `ba3d06b` "feat(adapters): support MCP form/URL elicitation in codex/claude and elicitation/complete across all adapters", `49fc919` "fix(agy+acp): advertise elicitation capabilities and map titled enum ask_question forms", `43f0c2c` "fix(aap+codex): preserve session requests and watch delivery (#1)", `44101b7`, `92e3319`, and `503208d`), on top of `503208d` ("feat(codex): degrade locked threads to read-only via thread/read with silent poll recovery"), on top of `8f67b78` ("fix(agy): match transcript checkpoints by user text instead of piling onto last turn"), on top of `8e020d7` ("fix(aap,codex): match %~dp0 in npx.cmd shims and kill Windows process trees on close"), on top of `8bd0e41` ("fix(adapters): support Codex /compact, AGY compaction notices, and Windows npm .cmd shim launching"), on top of `51ef9ce` ("feat(acp): probe pre-session catalog via deletable or promotable draft session and map legacy models"), on top of `d628120` ("feat(claude,codex): expose the agent's own archive and unarchive as session actions"), on top of `eb74c63` ("fix(agy): steer running turns via concurrent session/prompt instead of unsupported _session/steering"), on top of `ad6f2ad` ("refactor(aap+adapters): extract shared adapter primitives, restore AGY per-session model, and fix cross-adapter gaps"), on top of `0750633` ("fix(claude): read permissions.defaultMode from Claude settings.json for inspectContext and createSession"), on top of `13a7fab` ("fix(claude): preserve local_command transcript outputs and sync effort selection on /effort"), on top of `12fff37` ("fix(agy): eliminate fs.watch session/list loop and pre-warm primary/secondary backends"), on top of `2b6eae8` ("fix(agy): match Antigravity App Local Permissions presets and sync settings.json") on `agy`, on top of `cf5aafa` ("fix(codex,claude): handle Codex thread resume/eviction & Claude early idle on delayed result" across `codex` and `claude`), on top of `65b1d14` ("feat(adapters): support idle single-session reload via runSessionAction" across `acp`, `agy`, `claude`, and `codex`), on top of `03e572c` ("fix(claude): reject missing cwd before starting a turn and log query failures"), on top of
`8839fef` ("fix(claude): model picker on early-listed sessions, context of stored conversations"),
on top of `3984e23` "feat(claude): name models with their version, from the wire id",
on top of `937adbb` "fix(claude): keep a compacted conversation whole: full history, summary notice, no duplicate copies",
which is on top of `c267311` "feat(claude): name a concrete model and fold compacted sessions" (the claude tarball,
on top of `c2718e1` "feat(claude,codex): add first-party native AAP adapters for Claude Code and Codex"). `fdb4664` is "fix(codex): offer the Codex app's permission levels, starting from the user's config", on top of
`4084f43` "feat(codex): add onExit so hosts learn when the codex app-server dies" (the codex tarball). `94448e7` is "fix(acp): support ACP v2 subagent_update sessionId and
nested state". The agy tarball is
`238e7d2` "fix(agy): keep a known title instead of flipping back to the preview", on top of
`02c9e5e` "fix(agy): hide conversations with no replayable history, name untitled ones", on top of `f4fbcd3`
"fix(agy): keep artifacts in the slot panel instead of the timeline", on top of `9e25911`
("perf(agy): cache the custom agent list alongside the model catalog"), `c01b622`
("chore(agy): ignore pack output in the source repo"), `7b2e58e` "perf(agy): keep the model catalog across
connector restarts", `eb87f48` "fix(agy): read the model catalog from ACP sessions, not `agy models`",
`9c5506d` "fix(agy): stop piling background task logs onto the latest turn", `510c1c5` "fix(agy): give
never-used conversations a stable updated_at", `4ab6536` "feat(agy): expose onExit so hosts learn when the
primary agy acp worker dies", and `24cbd62` "feat(agy): add native AAP v0.1 adapter for Antigravity".
SHA-256 of the files:

```
222fbf84b6935411dfb737608e51ef0b8740f562daca57941e83db2a4c7cd9aa  anywhere-labs-aap-0.1.0.tgz
1080806f03f16a5ba9058f99ad1f49647a342a7d0b06f76bcbde8d078974c1c2  anywhere-labs-aap-adapter-acp-0.1.0.tgz
87cd0c2f3dd2fbf2634131cc6ffb76234b6aa354c20544cc7a42f4dcd575206d  anywhere-labs-aap-adapter-agy-0.1.0.tgz
ef1a93bd2391bef0846e586bac32870e7b99138059400520ba420850e73a412c  anywhere-labs-aap-adapter-claude-0.1.0.tgz
011fcbbf77184c8fc746e3d2d587fd8cdce1142ea1422c9053af58b702b0713f  anywhere-labs-aap-adapter-codex-0.1.0.tgz
d48801b465ff8c3583b1dc529248141470c6288460e3d3e5c6abb7c0fcebdaf6  anywhere-labs-aap-adapter-pi-0.1.0.tgz
```

## Check that the tarballs match the source

```sh
scripts/verify-vendor-aap.sh ~/code/github/anywhere-agent-protocol
```

It builds a checkout of the source repo and compares its `dist/src` with what is inside each tarball (file by file,
source maps included). It must print `vendor/aap matches …`; any difference means the tarballs were not built from that
checkout.

## Re-vendor after a change in the source repo

1. In the source repo: change, test (`yarn test`), commit and push.
2. Run the automated sync script from the `Agents-Anywhere` repo root:
   ```sh
   scripts/sync-vendor-aap.sh ~/code/github/anywhere-agent-protocol
   ```
   It builds the upstream checkout, packs all 6 tarballs into `vendor/aap/`, updates the commit SHAs and SHA-256 hashes in this file, runs `scripts/verify-vendor-aap.sh`, and reinstalls dependencies in `connector-v3`, `web-v3`, and `desktop-v3` (pass `--no-install` to skip installs).
3. Add a brief note in this file summarizing what the new upstream commit changes, then commit the tarballs and this file together; mention the source commit in the commit message.
