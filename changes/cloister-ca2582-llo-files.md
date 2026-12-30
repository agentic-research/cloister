### 2026-12 — Every file kept of ley-line-open's is listed once and compared with its release

- `gen/ley-line-open.sha256` lists every file cloister keeps of ley-line-open's,
  each at its digest, headed by the release and commit they are of: its specs'
  schemas and vectors, MCP's schema, the annotations of `manifest/`, and the
  execution contract its generator writes. Seven records each said a part of
  that.
- One script writes and compares them all, `gen/vendor-llo-spec.mjs`. CI runs it
  against ley-line-open at the pinned release, so the execution contract, which
  each request to its daemon is checked against, and the annotations are
  compared there too.
- `task llo:bump` refuses a release that lists a vector nobody has decided to
  keep or to leave out, before it writes anything. It has no `--skip-revendor`:
  it writes every file, which takes `capnp`.
- The wire vectors are kept as ley-line-open has them, in
  `test/fixtures/llo-leyline-net-v1/`, in place of a JSON copy of their bytes.
