### 2026-12 — what starts a gateway starts the one `cluster.toml` declares now (`cloister-ca2582`)

- `cloister run`, `cloister dev serve` (`task dev`), `task serve:local`,
  `task cluster:dev`, `task bench:cold-start` and `task smoke` now compare the
  gateway's files in `gateway/` with what `cluster.toml` renders, as
  `cloister cluster up` does, before they make or start anything
  ([ADR-0090](docs/adr/0090-the-gateway-runs-what-its-cluster-directory-declares.md) §4,
  amended 2026-12-31). One that differs is refused, with the command that writes it. After
  an edit that was not generated, a run took its harness from `cluster.toml` and served
  the gateway the last `cloister cluster generate` had written, with nothing to say so.
- An edit that changes nothing the gateway serves, such as a bundle's description, stops
  none of them.
- `task cluster:dev` and `task image:run` run `task cluster:toml` first, as
  `task cluster:up` does. `dev/cluster-dev.mjs` reads `cluster.toml` itself, where it read
  `src/generated/cluster.ts`.
- **Upgrade.** After an edit to `cluster.toml`, run `cloister cluster generate` before
  `cloister run`, `task dev` or `task serve:local`.
