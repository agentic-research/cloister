### 2026-12 — One module lists the tracked scripts and parses each by its ending

- `lint:replacement-text` and `lint:structured-parse` each kept the endings a
  script is listed by, and six readers each chose how to parse a script: the
  two rails', the shared readers of imports and of test registrations,
  `lint:guarantees`' and `lint:runtime-processes`'. They chose in four ways,
  and two read a `.tsx` file as JavaScript. Each now asks
  `lint/lib/scripts.mjs`: `trackedScripts` lists every tracked file of a
  script ending, and `parseScript` parses one as its ending says.
- A file whose name ends in no script ending is refused there, where most of
  the readers fell back to JavaScript.
