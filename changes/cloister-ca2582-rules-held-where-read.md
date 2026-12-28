### 2026-12 — A cluster's declaration is held to its rules wherever it is read

- What `cluster.toml` alone decides of a cluster, `cloister` holds each time a
  command reads one, and refuses what breaks it, naming the bundle or the input
  and what to write: a bundle with no name; a hypervisor-tier bundle, as one
  that names no `tier` is, with no `hypervisorRationale`; a cluster-tier bundle
  that lists anything in `holdsCredential`; an `executionMode` that cloister
  does not run a bundle in, and `process` with no `executionModeRationale`; a
  `perTenant` bundle that no tenant reaches; and an input whose `trustedTier` is
  not the tier of the bundle it runs in.
- `lint:bundle-isolation` held most of these for the clusters of this
  repository. They moved, so its invariants 3, 6, 8 and 9 are gone, and so is
  `validateCluster` (`src/manifest/cluster-types.ts`).
- A bundle may still leave `executionMode` out: one that a compose file or a pod
  runs needs none
  ([ADR-0025](docs/adr/0025-bidi-toml-pipeline.md), amended 2026-12-28).
