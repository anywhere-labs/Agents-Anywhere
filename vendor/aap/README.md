# vendor/aap

`@anywhere-labs/aap`, `@anywhere-labs/aap-adapter-acp`, `@anywhere-labs/aap-adapter-agy`,
`@anywhere-labs/aap-adapter-claude` and `@anywhere-labs/aap-adapter-codex`, packed as tarballs because
the packages are not on a registry yet. `connector-v3`, `web-v3` and `desktop-v3` install them with
`file:../vendor/aap/…`.

**The source is not in this repository.** It is `anywhere-labs/anywhere-agent-protocol`
(<https://github.com/anywhere-labs/anywhere-agent-protocol>); the tarballs hold only its compiled `dist/src`. Review and
change behavior there, then re-vendor. Do not edit the tarballs by hand.

| Tarball | Built from | Source directory |
| --- | --- | --- |
| `anywhere-labs-aap-0.1.0.tgz` | `94448e79c98e2330ebbf13daf32b7455c297be28` | `packages/aap-ts` |
| `anywhere-labs-aap-adapter-acp-0.1.0.tgz` | `65b1d1456bfcba5e1af93849921d164890933aec` | `adapters/acp` |
| `anywhere-labs-aap-adapter-agy-0.1.0.tgz` | `12fff3710e3029634e5e3447df33f6bfde7cb0f7` | `adapters/agy` |
| `anywhere-labs-aap-adapter-claude-0.1.0.tgz` | `07506335a15ef3ce9b78ed4e7923aef3f3a4b825` | `adapters/claude` |
| `anywhere-labs-aap-adapter-codex-0.1.0.tgz` | `cf5aafaaafe512ff490c0beb089d689981295999` | `adapters/codex` |

`0750633` is "fix(claude): read permissions.defaultMode from Claude settings.json for inspectContext and createSession", on top of `13a7fab` ("fix(claude): preserve local_command transcript outputs and sync effort selection on /effort"), on top of `12fff37` ("fix(agy): eliminate fs.watch session/list loop and pre-warm primary/secondary backends"), on top of `2b6eae8` ("fix(agy): match Antigravity App Local Permissions presets and sync settings.json") on `agy`, on top of `cf5aafa` ("fix(codex,claude): handle Codex thread resume/eviction & Claude early idle on delayed result" across `codex` and `claude`), on top of `65b1d14` ("feat(adapters): support idle single-session reload via runSessionAction" across `acp`, `agy`, `claude`, and `codex`), on top of `03e572c` ("fix(claude): reject missing cwd before starting a turn and log query failures"), on top of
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
7ae3baead2797bf8b04fb16142333e6ea772210678c037fdda86102965728489  anywhere-labs-aap-0.1.0.tgz
e548e8b34ec679eae98bbfeb116fb2d9132dbe48e607757027f59623af69b8ab  anywhere-labs-aap-adapter-acp-0.1.0.tgz
609de0d4b0e3dc904630d741013e1ed74a1ed8d46ca9c15c9608be036ec3e019  anywhere-labs-aap-adapter-agy-0.1.0.tgz
0aad5ac3d17c4111bc6e464c8fe66f1815586f92c6e0e50e04894db414472100  anywhere-labs-aap-adapter-claude-0.1.0.tgz
7d5d652aa45230b2b256a74c60cfd468a481bb7d98f098755b78ae4c7aec69c7  anywhere-labs-aap-adapter-codex-0.1.0.tgz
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
2. Build and pack the changed packages (`yarn build`, then `yarn pack --filename <name>-0.1.0.tgz` in `packages/aap-ts`, `adapters/acp`,
   `adapters/agy`, `adapters/claude` and/or `adapters/codex`), copy the tarballs here under the same names.
3. Update the commit and the hashes in this file, run the check above, then reinstall in `connector-v3`, `web-v3` and
   `desktop-v3` (no lockfiles are committed, so a plain install picks the new tarball up).
4. Commit the tarballs and this file together; say in the commit message which source commit they are.
