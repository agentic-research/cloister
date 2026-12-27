### 2026-12 — Every link in the docs leads somewhere, to a heading and from a scaffold too (`cloister-ca2582`)

- `lint:doc-links` reads links and headings with the Markdown parser, where it
  matched them with a pattern. It holds a `#fragment` to the id GitHub gives a
  heading, a path to a file git tracks, and a URL of this repository's main to
  the file it names.
- `cloister init` copies a recipe's README into the scaffold it makes, where the
  README's links to this repository's other pages led nowhere. Each is a URL now,
  and the rail refuses one that is not.
