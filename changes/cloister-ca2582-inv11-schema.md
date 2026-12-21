### 2026-12 — Inv 11 holds each confinement facet to the pinned confinement/v1 schema

- `lint:bundle-isolation` Inv 11 checked a bundle's confinement facet against
  rules copied by hand from confinement/v1 §2-§5: a list of §5's six keystore
  schemes, §3's wildcard rule, §2's modes and §4's port range. Two were looser
  than the schema: a `credentialSource` whose remainder ran onto a second line
  passed, and so did a host that is no pattern at all (`host:443`, `a..b`,
  `*.*.example.com`). Inv 11 now writes the confinement/v1 document the facet
  means, each dimension it does not declare left out as the spec writes deny,
  and validates it with ADR-0067's validator against the schema cloister pins
  (`test/fixtures/llo-confinement-v1`), so each refusal is the schema's, in its
  words. Each path is also held to canonical form, the one §2 rule the schema
  does not state (a `.` segment), and a facet field the document would leave
  out is refused. `CREDENTIAL_SOURCE_SCHEMES` is gone, and with it the test
  that held the copy to the schema (cloister-a34edc).
- A refused `oneOf` reports the complaints of the branch of the value's type
  when exactly one branch is of it: `$.port.bind: 80 below minimum 1024`
  rather than `matched 0 of 2 oneOf branches`
  (`gen/lib/json-schema-subset.mjs`).
- `cli/test/harness/confinement-shape.test.mjs` no longer checks the emitted
  document against parts of the schema: ADR-0067's L1
  (`dev/test/artifact-conformance.test.mjs`) validates it whole.
