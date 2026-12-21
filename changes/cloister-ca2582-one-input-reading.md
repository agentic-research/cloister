### 2026-12 — `cluster resolve` and `cloister add` read cluster.toml through the parser

- `cloister cluster resolve` read `[inputs.*]` by a reading of its own: it
  derived the field names from the schema, but checked each value's type by
  hand, filled the defaults itself, and named a cluster with no
  `[metadata]` "unknown". It now reads the file through the parser
  (`parseTomlToCluster`), as `cluster generate` does, so a file the parser
  refuses is refused before anything is fetched, with the parser's words.
- `cloister add` resolved the inputs with a third reading, a hand list of
  fields that left out `connection`, `tenancy` and `mutableTagReason`. A uds
  input's backend was derived as another transport's, so `add` wrote a lock
  `cluster resolve` would not. Both commands now resolve inputs through one
  function (`resolveDeclaredInputs`), so `add` writes each input's rows as
  `cluster resolve` does. `add` still resolves inputs only: each operator
  image keeps the row the lock records (ADR-0083 §5).
- `cloister add` reads the file through the parser before it adds the input
  and after, and writes it as `cluster generate` does (`clusterToToml`). A
  file the parser refuses, or one the input would make it refuse (a
  capability no input provides), is refused before anything is written.
- The operator images a cluster declares are read in one place
  (`operatorImages`, `cli/lib/oci-artifact.mjs`): the images `cluster
  resolve` pins and the rows every lock writer keeps. Three readers took
  them from the raw TOML.
