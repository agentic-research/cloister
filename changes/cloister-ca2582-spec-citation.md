### 2026-12 — lint:spec-citation reads every tracked text file, and a citation stays inside the spec

- The rail read seven directories and three files from the disk, chosen by
  their endings. It missed the citations in `test/` and `CHANGELOG.md`, and
  read files git does not track. It now reads every file git tracks as text,
  but the bead store, which bd writes: a bead names work, often a spec not
  written yet.
- A citation is written in normal form, checked with or without an LLO
  checkout. The rail stripped one dot from the end of a citation, so
  `leyline-schema-spec/...` read as `leyline-schema-spec/..`, the checkout's
  `rs/ll-core`. It resolved, as would any path that steps out of the spec to a
  place that exists. Every dot that ends a citation is now the sentence's.
- The rail's SHAPE check, that a citation uses the declared root, held of
  every citation by definition; the form check replaces it. The tests run the
  existence check against a checkout of their own, so it runs wherever they
  do, not only beside a ley-line-open checkout.
