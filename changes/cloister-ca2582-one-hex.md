### 2026-12 — The gateway writes and reads hex in one module

- Eleven files of the gateway's code each wrote hex by hand, and the typed
  CID read it with a helper of its own. They now use one module,
  `src/wire/hex.ts`: a writer of two lowercase digits a byte, and a reader of
  either case that refuses text of odd length or with a character that is not
  a hex digit, as the CID's own check refused before. The vault library
  (`vault/src/`) keeps its own. The module names its exit, the language's own
  `toHex` and `fromHex`, and its test holds it to them.
