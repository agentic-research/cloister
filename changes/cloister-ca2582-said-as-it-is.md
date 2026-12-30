### 2026-12 — The guides, the schemas and the code's comments say what is there now

- A microVM bundle whose env row names a secret is refused, and was told to
  take the credential "through a vault slice", which no `cluster.toml` can
  declare. The refusal says now what compose's does: the vault gives a request
  its credential on the way out, and a value that is not a credential is a
  literal.
- `manifest/cluster.capnp` and `manifest/cloister.capnp` open with how each is
  used: `cluster.toml` is what an operator writes, and `gateway/gateway.json` is
  the gateway's declaration, which it reads when it starts. Both described a
  build step that compiled a capnp value into TypeScript.
- The setup guide names the encrypted volume for the local databases
  (`task dev:securevol`, ADR-0039) and the Kubernetes deployment, where it said
  that neither was there.
- The tenant pages say that the gateway sends its tool servers no credential.
- The three places that declare the trust store and the vault say what each holds.
  They called the attestations planned, and the vault one for the whole cluster.
  `docs/ARCHITECTURE.md` no longer lists receipts in the trust store, which keeps
  none.
