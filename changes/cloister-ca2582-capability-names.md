### 2026-12 — A cluster.toml that names a capability otherwise is refused

- What an input `provides` or `requires` is named `cloister/<name>/v<n>`: a name
  in lower-case letters, digits and hyphens, and a whole number with no leading
  zero. `cloister` now refuses a `cluster.toml` that writes anything else there,
  in every command that reads one, and says which input, which value and why. A
  grant that a certificate carries and a workload's identity are refused as what
  they are ([ADR-0028](docs/adr/0028-capability-scheme.md), amended 2026-12-30).
- `lint:capability-scheme`, which held this of this repository's own cluster
  alone, is gone.
- **Upgrading.** Name each capability that way. A digest after the version is
  not taken: nothing read one, and an input's content is pinned by its row in
  `cluster.lock.toml`.
