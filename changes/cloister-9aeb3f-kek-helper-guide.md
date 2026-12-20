### 2026-12 — The guide's key-helper flow says what the pinned helper does

- `GETTING-STARTED.md`'s key-helper section described a flow that cannot
  reach the vault. It started the helper and ran `task dev`, which binds no
  `KEK_HELPER`, with `export VAULT_KEK_SOURCE`, which `task serve:local`
  does not hand to workerd. Its helper refused every `/resolve`: the helper
  at the revision cloister pins answers 403 to a URL its
  `LEYLINE_SIGN_RESOLVE_ALLOW` does not name, and the list is empty unless
  set. The guide now declares the key source on the gateway's host, serves
  it with `task build:local serve:local`, and starts the helper with the
  allow-list naming the vault's item. The round-trip check sets it too.
- The guide said to run the helper with caller tokens and `--require-auth`
  under a launchd or systemd unit from ley-line-open. No such unit is in
  either repository, and the vault sends no caller token, so a helper with
  tokens answers the vault 401. The guide, the glossary and the threat
  model's trust-root row now say so. The threat model also says that
  `GET /resolve` returns a key's bytes, which is how the vault reads its
  key, where it said the helper never returns key bytes. How the vault
  would authenticate to the helper is not decided.
- The scheme table says which schemes need a helper built with
  `host-extras`, and that the helper reads no `http(s)://` URL. The vault's
  header comment in `vault/src/kek-source.ts` names where each scheme is
  read, the helper's `keystore.rs`, in place of a list that had
  `keychain://` and `apple-password://` the wrong way round.
