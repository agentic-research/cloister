# Pending CHANGELOG entries

Each change adds one file here instead of editing `CHANGELOG.md`
(bead `cloister-ca2582`), as ley-line-open does. Two changes that each add a
file touch different paths, so they merge in either order without a conflict.

- **Name:** `<bead-id>.md` or `<bead-id>-<slug>.md`, for example
  `cloister-ca2582.md` or `cloister-ca2582-changelog-fragments.md`. The slug
  tells apart two changes under one bead.
- **First line:** the entry's heading, `### YYYY-MM — <title>`: the month of
  the change, an em dash, and a title that says what changed.
- **Rest of the file:** the entry, as `CHANGELOG.md` will hold it. It has no
  second heading: a second change is a second file. A link is written as it
  resolves from the repository's root, which is where the entry ends up.

```markdown
### 2026-12 — What changed, as a title

- What was wrong, and what a reader of the repository sees now.
```

`task lint:changelog-fragments` (run by `task lint`) checks every file here,
and refuses an entry written into `CHANGELOG.md` under `[Unreleased]`.

`task changelog:fold` writes the files into `CHANGELOG.md`, each at the top of
its month's section, the files of one month in the order of their names, and
deletes them:

```sh
task changelog:fold
```

A fold is a change of its own. It edits `CHANGELOG.md` and deletes the files
it wrote in, so a change that adds a file while a fold is open merges as
before, and its file waits for the next fold. Two folds open at once conflict.
