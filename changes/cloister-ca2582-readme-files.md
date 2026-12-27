### 2026-12 — Each README says what is in its directory

The pages that say what each file of `src/`, `test/`, `manifest/` and `wire/`
is for had fallen behind the files: more than 50 of them had no row, and
several rows and paragraphs described code that has moved. Each table is whole
again, and `lint/test/readme-files.test.mjs` holds it so: a table headed
`File`, in any README, has a row for each file of the directory it is for, and
for nothing else.

What the pages say was read against the code again. Three things they said
were not so:

- The capnp messages to a companion were said to be in Cap'n Proto's canonical
  form. The encoder writes every word a struct declares, where the canonical
  form drops the ones at its end that hold nothing, and the decoder takes
  both. [`wire/README.md`](wire/README.md) and the schema's own comment say
  so.
- The lease check was drawn between the router and `/mcp` alone. Each route
  that needs a lease runs it itself
  ([`src/routes/README.md`](src/routes/README.md)).
- [`src/README.md`](src/README.md) named two paths the gateway does not serve
  and a transport it no longer has.
