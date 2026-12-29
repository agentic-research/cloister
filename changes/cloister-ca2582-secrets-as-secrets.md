### 2026-12 — A secret is given to the gateway as one (cloister-ca2582)

`wrangler.toml` declared `RECEIPT_SIGNING_KEY` empty in `[vars]`, and a deploy
replaces a secret with the `[vars]` entry of its name. So a key given with
`wrangler secret put` was replaced by the empty text at the next deploy. The
entry is gone, and `lint:binding-parity` refuses one for a secret
([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md)
§5). The guides told a deployment on Cloudflare to give every value with
`wrangler secret put`. It gives the secrets so, and each setting, such as
`INTERLACE_ROOT_PUBKEY`, in `[vars]` or with `wrangler deploy --var`.

`cloister cluster generate` refuses a `RECEIPT_SIGNING_KEY` written in
`cluster.toml` as a literal, as it refused the key helper's caller token.
Declare the row as a secret, which the placement sets from its store.
