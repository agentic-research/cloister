### 2026-12 — An image reference is read as Docker reads it, and one Docker refuses is refused before it is used

- An image reference was trimmed and split at its first `@` and the last `:`
  after its last `/`, whatever it held, so a reference Docker refuses (an
  empty component, `..`, an uppercase repository, text around it) reached the
  registry probe, the compose file and the manifests, and failed only when the
  engine started the bundle. It is now read by Docker's grammar, as written,
  and a reference Docker refuses is refused with the reason: an operator's
  `[bundles.external] image` by the parser, naming the bundle, and an input's
  `packages[].oci` identifier, and the reference its version and digest
  compose, by `cluster resolve` before any registry is asked. A first
  component holding an uppercase letter names a registry, as Docker reads it
  ([ADR-0083](docs/adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md)
  §2, amended 2026-12-22).
- A digest is sha256, the one the lock records and LLO's importer verifies. A
  `sha384` or `sha512` digest, which Docker reads, is refused and says so. The
  registry probe records only a sha256 digest from the registry's answer, and
  reports any other as `unreachable`; before, it recorded whatever the
  registry's `docker-content-digest` held.
- `inspect` compares a workload's image only when it reads it, and
  `cluster k8s --locked` refuses a manifest's image it does not read, with the
  reason. Before, a digest written as any text after the `@` passed as a pin.
- `cli/test/runtime/image-reference.test.mjs` holds the reading to vectors of
  what Docker reads and refuses, and, where Docker's CLI is installed, runs
  `docker pull` on each against an engine socket that does not exist, since
  the CLI parses a reference before it connects.
