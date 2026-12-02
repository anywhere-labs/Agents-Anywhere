# vendor/aap

`@anywhere-labs/aap` and `@anywhere-labs/aap-adapter-acp`, packed as tarballs because the packages are not on a
registry yet. `connector-v3`, `web-v3` and `desktop-v3` install them with `file:../vendor/aap/…`.

**The source is not in this repository.** It is `anywhere-labs/anywhere-agent-protocol`
(<https://github.com/anywhere-labs/anywhere-agent-protocol>); the tarballs hold only its compiled `dist/src`. Review and
change behavior there, then re-vendor. Do not edit the tarballs by hand.

| Tarball | Built from | Source directory |
| --- | --- | --- |
| `anywhere-labs-aap-0.1.0.tgz` | `0eb81550323bc1d5ee78bf818c50909091e9c851` | `packages/aap-ts` |
| `anywhere-labs-aap-adapter-acp-0.1.0.tgz` | `0eb81550323bc1d5ee78bf818c50909091e9c851` | `adapters/acp` |

`0eb8155` is "fix(acp): align v2/v1 adapter with live Codex ACP v2 and AGY ACP v1 wire schemas" — the change the
2026-12-01 re-vendor (`c6870c0c`) carried. SHA-256 of the files:

```
71ae01ac3868b1ef3bc8255bef73df02b6cba7c4cf276f07844e7bced8ef0645  anywhere-labs-aap-0.1.0.tgz
e1c8d39088135cde8d911877bb4d5b34c6d48e20cc029c03ee13cdfbb8204685  anywhere-labs-aap-adapter-acp-0.1.0.tgz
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
2. Build and pack both packages (`yarn build`, then `yarn pack` in `packages/aap-ts` and `adapters/acp`), copy the
   tarballs here under the same names.
3. Update the commit and the hashes in this file, run the check above, then reinstall in `connector-v3`, `web-v3` and
   `desktop-v3` (no lockfiles are committed, so a plain install picks the new tarball up).
4. Commit the tarballs and this file together; say in the commit message which source commit they are.
