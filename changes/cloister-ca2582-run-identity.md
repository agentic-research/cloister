### 2026-12 — A run's certificates come from an authority of the run's own

- `cloister run` makes a certificate authority for each run
  ([`cli/lib/harness/dev-authority.mjs`](cli/lib/harness/dev-authority.mjs)):
  an Ed25519 master Web Crypto makes with a private key it cannot export,
  held in the run's process. The run gives the gateway its public key as the
  dev CA, and it issues a certificate each time the harness shim asks for
  one, over the IPC channel the run starts the shim with. Each names a key
  pair of its own and is valid from the second it is issued for the gateway's
  declared maximum, `[gateway.policy].maxCertLifetimeSeconds`. A run whose
  declared maximum is 60 seconds or less is refused, naming the field
  ([ADR-0042, amended 2026-12-23](docs/adr/0042-turnkey-harness-dev-run.md)).
- The shim signs with a certificate valid now and for the 60 seconds a signed
  request may take to reach the gateway, and asks for the next one when the
  one it holds is not. A shim no run started runs the program
  `HARNESS_SHIM_CERTIFICATE_COMMAND` names, which prints the certificate and
  its key as JSON, as AWS's `credential_process` does
  ([ADR-0040, amended 2026-12-23](docs/adr/0040-harness-in-cloister.md);
  [`src/harness-shim/README.md`](src/harness-shim/README.md)). The shim no
  longer reads `HARNESS_SHIM_CERT_B64`, `HARNESS_SHIM_PRIV_SEED_B64` or
  `HARNESS_SHIM_PUBKEY_B64`.
- The Rust dev certificate minter, `rs/crates/cas/examples/mint-dev-cert.rs`,
  is removed with the four dev-dependencies only it used: a run no longer
  calls `cargo` to mint, or writes `.harness-confinement.json` for it.
  Its certificates are written by
  [`cli/lib/harness/lease-certificate.mjs`](cli/lib/harness/lease-certificate.mjs),
  held byte for byte to LLO's golden certificate and read by LLO's wasm
  verifier
  ([ADR-0084, amended 2026-12-23](docs/adr/0084-cloister-keeps-no-rust.md)).
