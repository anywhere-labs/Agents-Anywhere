# vendor/aap

`@anywhere-labs/aap` and `@anywhere-labs/aap-adapter-acp`, packed as tarballs because the packages are not on a
registry yet. `connector-v3`, `web-v3` and `desktop-v3` install them with `file:../vendor/aap/…`.

**The source is not in this repository.** It is `anywhere-labs/anywhere-agent-protocol`
(<https://github.com/anywhere-labs/anywhere-agent-protocol>); the tarballs hold only its compiled `dist/src`. Review and
change behavior there, then re-vendor. Do not edit the tarballs by hand.

| Tarball | Built from | Source directory |
| --- | --- | --- |
| `anywhere-labs-aap-0.1.0.tgz` | `5970c71cfe8cef0187a2252d9687a474a684b2f0` | `packages/aap-ts` |
| `anywhere-labs-aap-adapter-acp-0.1.0.tgz` | `5970c71cfe8cef0187a2252d9687a474a684b2f0` | `adapters/acp` |

`5970c71` is "fix(acp): disambiguate shared messageId across item types and isolate notification errors". SHA-256 of the files:

```
9eb1776a7f9d5a5e0eb76287b78c63881ce9e2efffb2062318f20348c8972f99  anywhere-labs-aap-0.1.0.tgz
47272b14379fa4323e94f9bce4b46649abbfdb9b4af2c5d30f768a92aa484bba  anywhere-labs-aap-adapter-acp-0.1.0.tgz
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
