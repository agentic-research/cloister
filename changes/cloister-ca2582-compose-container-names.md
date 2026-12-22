### 2026-12 — Two clusters on one engine whose bundles share a name both run

- The compose file names no container, so compose names each one within the
  cluster's project, as it names the file's volumes and networks. It named
  each `cloister-<bundle>` on the whole engine, so a second cluster with a
  bundle of the same name could not start: the engine refused its container
  ([ADR-0078 §7](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md)).
  The committed compose files are generated again.
- A container is found by its project and service, through compose or its
  labels. The pod guide's troubleshooting step lists the containers with
  `compose ps`, and CI's compose-hold job finds each one that way.
  `task cluster:test` waits for every service the compose file runs, where
  it waited for four names, and tears the cluster down unless compose says
  none of its containers remains, where it looked for names starting
  `cloister-`.
- CI starts a second cluster, whose bundle is named as a running cluster's
  is, beside it, and takes it down alone (`task smoke:compose-up-images`).
