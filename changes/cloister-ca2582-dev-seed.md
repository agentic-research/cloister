### 2026-12 — A run's calls wait for its credential

- In dev mode, the vault stores the credential a run gives it before it
  serves a call, and a call made meanwhile waits for it.
- A credential that could not be stored, as when the key helper did not give
  the vault its key, is tried again at the next call.

ADR-0042, amended 2026-12-24.
