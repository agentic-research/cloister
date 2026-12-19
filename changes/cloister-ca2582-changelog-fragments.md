### 2026-12 — A change records itself in a file of its own, under `changes/`

- Every change added its entry at the top of `CHANGELOG.md`, so any two open
  changes conflicted there, and each merge sent the others back through a
  merge, the gate and CI. A change now adds one file,
  `changes/<bead-id>[-slug].md`, which holds its entry as `CHANGELOG.md` will
  hold it. Two changes add two files, so they merge in either order.
  ley-line-open already works this way (`ley-line-open-465ce2`).
- `task changelog:fold` writes the files into `CHANGELOG.md` and deletes
  them. `CHANGELOG.md` is sectioned by month for it, `## 2026-12` above
  `## 2026-11`, and `[Unreleased]` holds no entry. Every entry is where it
  was and reads as it did.
- `lint:changelog-fragments` holds each file to a bead's name, to one
  heading, `### YYYY-MM — <title>`, and to an entry beneath it. It refuses an
  entry written under `[Unreleased]`, a heading `CHANGELOG.md` already holds,
  and a month section out of order. `lint:doc-links` reads a file's links as
  they resolve once it is folded in.
