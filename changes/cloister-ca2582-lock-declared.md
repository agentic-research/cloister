### 2026-12 — cluster.lock.toml's rows are declared, and a lock names its format

- The lock's rows were checked by hand, so a key no writer writes was read as
  nothing and a misspelled one made a row without it. `struct ClusterLock`
  (`manifest/cluster.capnp`) now declares every row, and every command reads
  the lock through the schema generated from it: a key a row does not define,
  or a value of another type, is refused by its path, before the rules that
  hold a row to what the writers write
  ([ADR-0083](docs/adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md),
  amended 2026-12-22).
- A lock names its format first, `schema = "cloister/lockfile/v2"`, and one
  that names none or another is refused. A `cloister/lockfile/v1` lock is
  read as v2: `generated_backends` is read as `generatedBackends`, each
  input's `fetched_from` as `fetchedFrom`, and its `_comment` key is dropped.
  Every writer writes v2, with a comment above the rows, and the tracked
  locks are rewritten in it.
- The rootfs record an import wrote before rows existed (`rootfs` as one
  digest, `rootfsImage`, `rootfsSymlinks`) is refused as keys the lock does
  not declare. Remove them and import again.
- A `[[generatedBackends]]` row declares its `kind` and, for a backend at a
  unix socket, its `socketPath`, which the resolver wrote and no struct
  declared, so `cluster generate` refused the row's keys. A row writes only
  its kind's fields, and its socket is a canonical absolute path.
  `cluster generate` refuses a backend at a unix socket by its input, since
  the gateway cannot list its tools yet
  ([ADR-0051](docs/adr/0051-uds-input-transport.md) §7).
