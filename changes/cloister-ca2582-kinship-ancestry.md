### 2026-12 — The kinship rail reads mache only where its history reaches the record

- `lint:smell-rule-kinship` compares mache's severity file only when the
  checkout's history reaches the commit the record was observed at (`git
  merge-base --is-ancestor`), and reads the file from the commit checked out
  there, not from the working tree. An older checkout, or another
  repository, is UNKNOWN. Before, its file was compared as mache's, so an
  older vocabulary read as drift, and a checkout without the file was
  UNKNOWN whether mache had moved the file since the record or the checkout
  predated the record.
- A checkout whose history reaches the record and has no file at the
  recorded path, or holds a directory there, is drift (exit 1): mache moved
  or removed the file the record names.
- It runs git with none of git's repository variables, so a hook's
  repository is not the one read, and with no optional lock, so reading the
  checkout never writes it.
- Its tests of the mache half make a repository of their own and give the
  rail a record of one of its commits.
