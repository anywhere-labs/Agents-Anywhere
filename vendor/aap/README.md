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
| `anywhere-labs-aap-adapter-acp-0.1.0.tgz` | `94448e79c98e2330ebbf13daf32b7455c297be28` | `adapters/acp` |
| `anywhere-labs-aap-adapter-agy-0.1.0.tgz` | `f4fbcd3f2bca95b34b04e7d90be1a1cde0e97c69` | `adapters/agy` |
| `anywhere-labs-aap-adapter-claude-0.1.0.tgz` | `c2718e1fe51c8745dac75d689b21988b44f421d5` | `adapters/claude` |
| `anywhere-labs-aap-adapter-codex-0.1.0.tgz` | `4084f4362d3dfa659c5ac15eb742fe7f540358ae` | `adapters/codex` |

`c2718e1` is "feat(claude,codex): add first-party native AAP adapters for Claude Code and Codex" (the claude
tarball). `4084f43` is "feat(codex): add onExit so hosts learn when the codex app-server dies" (the codex tarball). `94448e7` is "fix(acp): support ACP v2 subagent_update sessionId and
nested state". The agy tarball is
`f4fbcd3` "fix(agy): keep artifacts in the slot panel instead of the timeline", on top of `9e25911`
("perf(agy): cache the custom agent list alongside the model catalog"), `c01b622`
("chore(agy): ignore pack output in the source repo"), `7b2e58e` "perf(agy): keep the model catalog across
connector restarts", `eb87f48` "fix(agy): read the model catalog from ACP sessions, not `agy models`",
`9c5506d` "fix(agy): stop piling background task logs onto the latest turn", `510c1c5` "fix(agy): give
never-used conversations a stable updated_at", `4ab6536` "feat(agy): expose onExit so hosts learn when the
primary agy acp worker dies", and `24cbd62` "feat(agy): add native AAP v0.1 adapter for Antigravity".
SHA-256 of the files:

```
7ae3baead2797bf8b04fb16142333e6ea772210678c037fdda86102965728489  anywhere-labs-aap-0.1.0.tgz
0b28b8600b6743581383ac4e008a5864337287191b3c7c30679bcb3612fa8c39  anywhere-labs-aap-adapter-acp-0.1.0.tgz
9693e81f39a9cc64675d4b6b0c7a18d689b2dfc1f00c032c6f10eaeec8e5a876  anywhere-labs-aap-adapter-agy-0.1.0.tgz
19a93be3b85a7fe7b6cd4afed333fe6147ad44ad2103d995ddfc77f35e35e1fc  anywhere-labs-aap-adapter-claude-0.1.0.tgz
2da2bc1cb5da8c96d7c3d459240f6819dbd2ce9103189faf24ad00f844d8b551  anywhere-labs-aap-adapter-codex-0.1.0.tgz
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
