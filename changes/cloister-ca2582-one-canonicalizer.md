### 2026-12 — One confinement canonicalizer per language, each held to every vector LLO pins

- **The dev certificate minter hashes the bytes the launcher writes.** A
  harness run's certificate commits the BLAKE3-256 of the confinement
  manifest in confinement/v1 §7's canonical form, and cloister had three
  implementations of that form: the launcher wrote the manifest with one, the
  harness runner recomputed the digest with another before it confined, and
  the dev minter (`rs/crates/cas/examples/mint-dev-cert.rs`) read the
  launcher's file and serialized it again with a third, in `cloister-cas`,
  before it hashed it. The minter now hashes the file as written. The third
  copy, its example and its test are deleted, with the crate's native
  `serde_json` dependency.
- **The two that remain implement all of §7.** None of the three wrote rule
  5's list forms: a `port` or `connectLocal` list of one element is the
  element, a longer one is sorted, and an empty one, an empty `fs` or
  `unixSocket` grant list, and a network block left with no clause are
  omitted. So for a manifest with such a list, the digest cloister's
  certificate committed was not the one LLO computes. The runner also kept a
  null-valued field, which §7 omits and the launcher dropped. The JavaScript
  canonicalizer moves out of the lattice module to
  `cli/lib/harness/confinement-canonical.mjs`, which the launcher and the
  lattice import.
- **Each is tested against every case LLO pins.** `gen/vendor-llo-spec.mjs`
  vendors confinement/v1's test vectors and digest pin beside its schema.
  `test/wire/confinement-digest.test.ts` and
  `cli/test/harness/confinement-canonical.test.mjs` hold the JavaScript to
  every case's canonical text and digest, and the runner's own tests hold the
  Rust to the same. Nothing ran those: no task ran `cargo test` in
  `tools/harness-sandbox`. `task harness:sandbox:test` runs them, in
  `verify:strict`.
- **Each remaining Rust tree's exit says what ends it**
  ([ADR-0084](docs/adr/0084-cloister-keeps-no-rust.md) §6). The harness
  runner's named LLO taking its confinement assertions, which LLO did in
  v0.15.0 and v0.21.0; what is left is the run and the two certificate checks
  that are cloister's. The cas crate's named only its wasm32 bridge, not the
  dev minter it also holds.
