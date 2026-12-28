### 2026-12 — Under compose, a run starts from its image and its declared state (`cloister-ca2582`)

- `cloister cluster up` removes each of the cluster's containers that has ended,
  and compose makes a new one from the image. Compose alone starts one again as
  it was left, so a program met what its last run had written, on that placement
  and no other. What a bundle needs from one run to the next it declares as
  `state`, which is kept as before
  ([ADR-0078](docs/adr/0078-needs-are-declared-once-every-placement-provides-them.md) §8).
- `up` says how each ended, and prints the last lines of the log of one that
  failed, since the log goes with the container.
- `up` starts nothing when the engine does not say which containers the last run
  left.
