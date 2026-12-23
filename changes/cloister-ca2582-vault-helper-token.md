### 2026-12 — The vault sends the key helper a caller token

- **The vault asks the key helper with a caller token, and asks nothing
  without one** ([ADR-0019](docs/adr/0019-sign-only-helper-protocol.md),
  amended 2026-12-23). A key source the helper reads sends
  `Authorization: Bearer <token>` on every request, the token bound as
  `KEK_HELPER_TOKEN` (`vault/src/kek-source.ts`). With no token, an empty
  one, or one that is no RFC 6750 bearer token, the vault refuses before it
  sends anything, and the refusal repeats neither the token nor the key
  source. The helper's 401 is read as a token it was not given and its 403
  as a key source its allow-list does not name, and neither is asked again.
- **`KEK_HELPER_TOKEN` is a secret of the gateway's host.**
  `config.capnp` takes it from the environment, so the render binds it when
  the host declares a row of its name and binds the empty text when it
  declares none. `cloister cluster generate` refuses the row written as a
  literal, and a literal key source the helper reads when no token row is
  declared (`cli/lib/cluster/gateway-config.mjs`). This repository's
  clusters and each recipe's list it in the host's `holdsCredential`, which
  lint Inv 2 requires of a host that declares the row, and
  `lint:binding-parity` and `lint:trust-env-locality` hold it to the workerd
  path and to `src/vault-store.ts`.
- **`task helper:start` runs the helper with the vault's token alone.** It
  reads `KEK_HELPER_TOKEN` from the shell, refuses before it builds when the
  token is unset, empty, or one the vault would refuse, and starts the
  helper with `LEYLINE_SIGN_CALLER_TOKENS=vault=<token>` and
  `--require-auth`. The guide's flow and round-trip check make a token and
  send it ([GETTING-STARTED](GETTING-STARTED.md#the-key-helper)).
- The threat model adds row V.5 and states rows 15.1 to 15.3 as §15.A
  verified them ([threat model](docs/security/threat-model.md)).
- Tests: the header on every attempt, the refusals with no token or a
  malformed one, and the 401 and 403 (`vault/src/__tests__/kek-source.test.ts`);
  the vault's Durable Object against the test pool's helper, which answers
  its token alone (`test/vault-store.test.ts`); the render's binding and its
  refusals (`cli/test/cluster/gateway-config.test.mjs`); Task's dry run of
  `task helper:start` (`dev/test/helper-start.test.mjs`); Inv 2's listing
  (`lint/test/bundle-isolation.test.mjs`).
