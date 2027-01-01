### 2027-01 — One newer workerd, in the image and in every test (`cloister-ca2582`)

- **workerd goes from 1.20260511.1 to 1.20261217.1**, with the releases that
  agree with it: wrangler 4.177.0, and the worker tests' pool under its new
  name, `@cloudflare/vitest-plugin` 1.13.2. The Workers' compatibility date
  stays 2025-01-01 on workerd and on Cloudflare
  ([ADR-0001](docs/adr/0001-workerd-mcp-gateway.md), amended 2027-01-01).
- **What a gateway on workerd answers otherwise**
  ([ADR-0002](docs/adr/0002-edge-router-protocol-agnostic-backends.md), amended
  2027-01-01):
  - A request whose `Host` says more than a host and a port, or that has two,
    gets the gateway's 404. It got a 500.
  - A client that sends `Expect: 100-continue` is told to go on once the
    gateway wants the content.
  - A peer that sends an interim response (1xx) before its answer gets its
    client that answer. A peer that stops partway through an answer in chunks
    leaves its client one that does not end.
- **The gateway's config says `tracing = ()`.** This workerd sends what its
  Workers do to a collector that its environment names, each request's URL with
  it, and the config rules that out. `lint:bundle-isolation` Inv 21 holds each
  rendered config to it
  ([ADR-0013](docs/adr/0013-slice-grant-enforcement.md), amended 2027-01-01).
- **A compatibility date is read by the flags it turns on, whatever release
  runs it.** The list of flags that have been read is held at a date of this
  repository's own, so an update of workerd needs no reading.
- **wrangler keeps no record of a Worker's requests** where its explorer is
  off. This one writes each request's URL, and the URL of each request a
  Worker makes, into the checkout's `.wrangler/state`; every `wrangler dev`
  that cloister starts is told not to, and `X_LOCAL_EXPLORER=true` turns both
  on ([ADR-0042](docs/adr/0042-turnkey-harness-dev-run.md), amended
  2027-01-01).
- **A `<file>.vault` beside an env file is no longer refused.** This wrangler
  reads no encrypted vault, whatever `DOTENV_KEY` holds.
- **`cloister inspect` carries no copy of wrangler's config schema.** The gate
  holds the keys it reads of a wrangler config to that schema instead
  ([ADR-0073](docs/adr/0073-resource-facts-are-imported-never-granted.md) §6).
- The zod with an advisory and no fix (GHSA-mrhx-c7xc-m3w5) went with the old
  pool. Four of the five overrides in `pnpm-workspace.yaml` replaced nothing any
  more and are gone, and `lint/test/dependency-security.test.mjs` refuses one
  that does not.

**Upgrade.** Run `cloister cluster generate` in each cluster directory, and give
the gateway the image built from this release with it: neither release's image
starts on the other's `gateway/config.capnp`. workerd reads the certificates it
trusts as it starts, and does not start where it finds none: a host that keeps
them in a place of its own names the file in `SSL_CERT_FILE`, or the directory in
`SSL_CERT_DIR`.
