### 2026-12 — The execution contract checks what it sends LLO with the shared validator, before it connects

- The execution/v1 contract (`cli/lib/runtime/llo-execution-contract.mjs`)
  checked requests and replies with a validator of its own, which passed any
  keyword it did not implement. It now uses ADR-0067's validator, which
  refuses one, and a test holds every schema in the pinned artifact to the
  keywords it implements.
- `callLloJson` checks the line it writes, read back, before it connects, so a
  request the artifact does not admit never reaches LLO, however it was built,
  and what it sends is what was checked.
- The validator moves to `cli/lib/runtime/json-schema-subset.mjs`, beside its
  one shipped reader, and the rails, generators and tests import it from there.
  It reads `contentEncoding: "base64"` (a grant's signature) as RFC 4648 §4's
  base64, reads only a document's own names (a key `constructor` is an
  unexpected property, not a fault in the schema), and takes a non-finite
  number for no JSON number.
