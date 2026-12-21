### 2026-12 — The confinement facet's fields are compared with the pinned spec's, not a version number

- `lint/test/confinement-fields.test.mjs` holds the fields `struct Confinement`
  takes (`manifest/cluster.capnp`, read through the published cluster.toml
  schema) to the ones the pinned confinement/v1 schema defines (vendored in
  `test/fixtures/llo-confinement-v1`). A field the facet takes that the spec
  does not define fails it. So does one the spec defines that the facet does
  not take, unless `NOT_CARRIED` says why: `version`, which the document
  writer adds; `unixSocket`, whose grants `cloister runtime plan` derives
  (ADR-0070 §4); and `network.connectLocal`, a loopback dial no placement
  lowers an edge to.
- `propertyPaths` (`gen/lib/json-schema-subset.mjs`) lists the property
  paths a schema names, read as `validate` reads it, and refuses a schema
  `validate` would refuse. Both now refuse a schema written as neither an
  object nor a boolean as one they cannot read.
- `lint:spec-citation` no longer compares the version written beside the
  mirror with the pinned one, which it found by matching text within three
  lines of a spec's name. The schema's comments name the fields the struct
  takes and the ones it leaves out, with why, and state no version.
