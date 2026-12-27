### 2026-12 — The guides say what the gateway does

- **A cluster scaffolded from a recipe admits no call to `/mcp` until it is
  given the public key of the authority that issues its leases.** Nothing a
  `cluster.toml` declares turns the lease gate off, and no recipe can declare
  that key, so each such recipe's README now says that a scaffold refuses every
  call, and how to give it one (`INTERLACE_ROOT_PUBKEY`).
  [The cluster-in-a-pod guide](docs/deployment/cluster-in-a-pod.md#ca-bundle-unavailable-503-from-mcp)
  says how to read the key of the cluster's own notme through its gateway.
- [How to write a `server.json`](docs/integration/authoring-server-json.md)
  says that the gateway needs a server's tools named, in
  `_meta."art.cloister/v1".groups[]`. It had said that a `server.json` without
  them works, where `cloister cluster generate` refuses the backend it gives.
- The pages no longer write down what a declaration holds (how many tools an
  upstream has, which release an image is, what a bundle is reached by). They
  say where it is declared.
- The secure-tools guide's "Non-dev proof harness" is gone, with the fixture it
  ran (`test/fixtures/notme-ca-bundle-proof`): the certificate it signed with
  outlives the five minutes the gateway's policy gives a lease. The gate proves
  the same, on the built gateway, and the guide says which test does.
- [What confinement holds](docs/reference/confinement-model.md) says what a
  harness's policy may name of the network, and what holds a bundle placed on a
  microVM. [The capability lattice](docs/reference/capability-lattice.md) says
  which names `task lint` takes, and that `cluster.toml` has no field yet that
  names one provider of two.
- [`AGENTS.md`](AGENTS.md), the [glossary](docs/glossary.md), the
  [index of `docs/`](docs/README.md), the
  [MCP client guide](docs/integration/mcp-client.md) and each tenant's page were
  read against the code, and corrected.
- The MCP client's tests begin another session when an upstream's has expired,
  which one test's title said and no test did.
