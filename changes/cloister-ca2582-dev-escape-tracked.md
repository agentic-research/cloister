### 2026-12 — The dev-escape rail reads the cluster.toml files git tracks

- `lint:dev-escape` refuses a committed `[inputs.*]` `from`. It found the
  files it read by walking the disk, and skipped seven directory names. So it
  read a cluster.toml git does not track, which is an operator's own and the
  place its message says a `from` may be kept, and it did not read a tracked
  one beneath a directory of a skipped name. It now reads every cluster.toml
  git tracks, wherever it is (`lint/lib/tracked-files.mjs`), and no other.
