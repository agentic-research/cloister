### 2026-12 — A run authenticates only in a mode its harness declares

- A run that holds a harness's key takes custody only where the harness
  declares custody. One whose harness declares audit alone runs in audit,
  and the key is not used
  ([ADR-0040](docs/adr/0040-harness-in-cloister.md), amended 2026-12-22).
- A harness target that declares no auth mode is refused where `cluster.toml`
  is read.
