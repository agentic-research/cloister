### 2026-12 — The bead store reads its table's columns before it adds one

- A bead store started on a `beads` table made before the table gained
  `content_hash` (cloister-492c08) adds the column where the table's columns,
  as SQLite lists them (`PRAGMA table_info`), do not name it, as TrustStore
  does for `peer_attestations`. It ran the `ALTER TABLE` each time it started
  and read the failure as harmless by the words of SQLite's message
  (`src/beads.ts`).
