### 2026-12 — The Interlace policy's defaults are the schema's

- `maxCertLifetimeSeconds` and `minAlgorithm` default to 300 and `"ed25519"` in
  [`manifest/cluster.capnp`](manifest/cluster.capnp) and
  [`manifest/cloister.capnp`](manifest/cloister.capnp), as their comments said
  they did, and the generated schemas fill each in.
- `cloister cluster generate` writes a `[gateway]` field whose value is not
  its default, a 0 included, and leaves out one that is, so the shipped
  `cluster.toml` and `gateway/gateway.json` files no longer write the two
  defaults. A `[gateway]` whose every value is its default takes the default
  identity, with the schema's policy ([ADR-0031, amended
  2026-12-23](docs/adr/0031-cloister-capnp-as-build-artifact.md)).
