### 2026-12 — The parse check follows each file through functions that call one another (`cloister-ca2582`)

- **`lint:structured-parse` could miss a file** one of several functions gives,
  where the functions call one another: it took what it knew of one of them for
  final while that still rested on another it was working out. No script here
  has such functions, and the check says the same of the tree as before. What
  works such values out is a module of its own now
  (`lint/lib/fixed-point.mjs`), tried on every way that four values can each
  read up to two of them.
