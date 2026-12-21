### 2026-12 — lint:conflict-markers reads a file as binary where git's merge does

- The rail skipped, as binary, a file with a NUL in its first 8192 bytes. git
  merges a file as binary only when the NUL is in its first 8000
  (`buffer_is_binary`), so a file whose first NUL lay between the two was one
  git merged as text, and could write markers into, that the rail did not
  read. It now counts as git does, and a test merges such a file with git and
  finds the markers git wrote.
