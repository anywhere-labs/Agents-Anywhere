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
| `anywhere-labs-aap-0.1.0.tgz` | `fa9a088040855a8f39fa73c99f89380d4a45828e` | `packages/aap-ts` |
| `anywhere-labs-aap-adapter-acp-0.1.0.tgz` | `fa9a088040855a8f39fa73c99f89380d4a45828e` | `adapters/acp` |
| `anywhere-labs-aap-adapter-agy-0.1.0.tgz` | `fa9a088040855a8f39fa73c99f89380d4a45828e` | `adapters/agy` |
| `anywhere-labs-aap-adapter-claude-0.1.0.tgz` | `fa9a088040855a8f39fa73c99f89380d4a45828e` | `adapters/claude` |
| `anywhere-labs-aap-adapter-codex-0.1.0.tgz` | `fa9a088040855a8f39fa73c99f89380d4a45828e` | `adapters/codex` |
| `anywhere-labs-aap-adapter-pi-0.1.0.tgz` | `fa9a088040855a8f39fa73c99f89380d4a45828e` | `adapters/pi` |

`fa9a088` eliminates Windows black console window popups by unwrapping chained `.cmd` wrappers (including managed-npm `bin/*.cmd`), resolving known native-binary npm JS launchers (`@openai/codex/bin/codex.js` -> `codex.exe`, `@github/copilot/npm-loader.js` -> `copilot.exe`) directly to their native `.exe` on Windows, injecting an idempotent `-r win-hide-preload-v1.cjs` preload for remaining JS-launched `.cmd` shims so `child_process` defaults to `windowsHide: true` across CJS/ESM/`util.promisify`, and routing `detectPiVersion` in `@anywhere-labs/aap-adapter-pi` through `resolveWindowsSpawnCommand`.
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
dd75a6e769f188b86610e63bd42b519e3ed42203767970024e0b17106a964bf9  anywhere-labs-aap-0.1.0.tgz
9df0e49ad2b8ac202e8159b6aaa2de7942bad780f2ebaa216151ba56ccb170f5  anywhere-labs-aap-adapter-acp-0.1.0.tgz
2d4155954b7700197e9f3ac1e5d296537710fa65b0211c22420e24e9c1f116f8  anywhere-labs-aap-adapter-agy-0.1.0.tgz
d85204b4e0e1013422911f74272500ef41e82c709a42f764c6de46e3c667d9f7  anywhere-labs-aap-adapter-claude-0.1.0.tgz
21bed23c2b8664e24e104d4d97332f156748583f6e3ad86fcbf267347b786c53  anywhere-labs-aap-adapter-codex-0.1.0.tgz
5f7381de0cf828a62c89b8908fafa335c2ec1084631811ae3f91079977175bb6  anywhere-labs-aap-adapter-pi-0.1.0.tgz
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
   It builds the upstream checkout, packs all 5 tarballs into `vendor/aap/`, updates the commit SHAs and SHA-256 hashes in this file, runs `scripts/verify-vendor-aap.sh`, and reinstalls dependencies in `connector-v3`, `web-v3`, and `desktop-v3` (pass `--no-install` to skip installs).
3. Add a brief note in this file summarizing what the new upstream commit changes, then commit the tarballs and this file together; mention the source commit in the commit message.
