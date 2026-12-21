### 2026-12 — Every tracked file is text, unless `.gitattributes` says it is not

- `src/wire/origin.ts` held a NUL, written into the template literal that keyed
  `unionOrigins`'s dedup, so git read the file as binary and grep printed none
  of its lines. The key is now the pair as JSON, which no two pairs share
  whatever their strings hold: a key joined by a character took
  `("a<NUL>b", "c")` and `("a", "b<NUL>c")` for one pair.
- `lint/test/tracked-text.test.mjs` holds every tracked file to UTF-8 with no
  control character but tab and the line ends, and no bidi control (Trojan
  Source), unless `.gitattributes` says it is not text. It says so of dolt's
  storage for the bead database (`.beads/dolt/** -text`), which changes nothing
  else: no setting here converts line endings.
