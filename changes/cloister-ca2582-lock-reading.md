### 2026-12 — Every command reads cluster.lock.toml one way

- Each command parsed `cluster.lock.toml` itself, and the functions that
  derive an image from it skipped a row they could not read, or trimmed it
  first. So the compose file ran an image by its tag when its `[[images]]`
  row recorded a digest that is not sha256, and said only that the image was
  unpinned. Every command now reads the lock through `readLock`
  (`cli/lib/cluster/lockfile.mjs`). It refuses a lock that is not TOML, and
  holds each image row to the rows the lock's writers write, naming the file
  and each row it refuses: an `[[images]]` or `[[localBuilds]]` row records
  one reference at its sha256 digest; an input's row names its image by an
  identifier read as Docker reads it, records its tag and its digest apart,
  and says why when it has no digest; and no two producers' rows name one
  bundle ([ADR-0083](docs/adr/0083-every-placement-runs-images-by-digest-resolved-for-you.md),
  amended 2026-12-22).
- `cluster resolve` and `cloister add` refuse a previous lock that is not
  TOML, where they wrote a lock without what it recorded. They read the lock
  they would write as every command will, and leave the old one as it was
  when a row they would carry is refused.
- `lint:structured-parse` refuses a parse of `cluster.lock.toml` anywhere but
  `cli/lib/cluster/lockfile.mjs`, a test's included, following each read to
  the module that parses its text.
