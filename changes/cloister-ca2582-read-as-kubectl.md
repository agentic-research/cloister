### 2026-12 — a manifest is read as `kubectl` reads it (`cloister-ca2582`)

- `cloister cluster k8s` checks a manifest and copies it unchanged, and `kubectl`
  applies the copy. So it reads the text as `kubectl` does
  ([ADR-0070](docs/adr/0070-placements-and-channel-strength.md) §2). A document with
  `items` is a list of objects, whatever its kind, and an item that names no kind
  has the list's. `<<` merges. `yes`, `on` and `y` are true, `0644` is in base
  eight, and `1_000` is a number.
- What cannot be read alike is refused, with its line and what to write instead: a
  key written twice, a `<<` after a key it gives a value for, a tag such as
  `!!int`, a document after `...` with no `---`, a list as an item of a list.
- A refusal of a file that is no YAML gives the line and the column, and none of the
  file's text.
- CI's kind job asks its own `kubectl` about each manifest whose reading is recorded,
  and about manifests made by chance (`dev/kubectl-reads.mjs`), and fails where one
  is read otherwise.
- The pods of a `ReplicationController` are read too, as a Deployment's are.
- `cloister inspect` reads a CRD file the same way, so it takes the `List` that
  `kubectl get crds -o yaml` writes.

**Upgrade.** Run `cluster k8s` again. A policy, an address or an image that a list or
a merge gives is held to `cluster.toml` now. Where a line is refused, the message
says how to write it.
