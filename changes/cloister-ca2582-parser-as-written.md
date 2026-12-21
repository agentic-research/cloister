### 2026-12 — The cluster.toml parser reads each value as written, and each union as capnp does

- **A value of the wrong type is refused at its field** (`cloister-ca2582`).
  `cli/lib/cluster/toml-to-cluster.mjs` rewrote each table by hand before the
  schema read it, and the rewrites read a value of the wrong type as the
  field's default: `perTenant = "yes"` was `false`, a connection's
  `transport = "UDS"` was `unset`, and an actor `fingerprint` that was not a
  string was `""`, which opts the cluster out of Interlace discovery. Each
  value now reaches the schema as written, and the refusal names where it is:
  `bundles.0.perTenant: Invalid input: expected boolean, received string`. A
  mistake inside a union's variant is named at its own field too, where the
  schema reported only `Invalid input` at the union.
- **A union is read by one rule, taken from the capnp schema**
  (`cli/lib/cluster/toml-shape.mjs`). Five hand-written rewrites read the
  unions of a bundle, a route, a backend, a connection and a vault proxy
  service, and a hand list said which route kinds carry nothing. A union's
  word now names one of its variants, or is refused with the list of them,
  and a variant's table beside another word is refused, naming both. A union
  left out is its first variant when no variant carries a table, and a struct
  left out is capnp's default: a test holds both to `capnp eval`. The
  published schema is written by the same rules, and
  `gen/cluster-toml-schema.mjs` refuses to build one that offers a shape the
  parser does not read.
- **A key the published schema does not define is refused before anything
  reads the file**, named by its path in the file:
  `cluster.toml declares "bundles[1].external.entryPiont", which the cluster.toml schema does not define`.
- **`kind = "external"` with no `[bundles.external]` table parses**, as the
  published schema and capnp read it: the table's fields at their defaults.
  The parser refused it.
- **An input's `requiresSessionRetired` is refused**, saying what decides it:
  the transport the server's `server.json` declares (`cloister-553c39`). The
  parser read the key and set it to `false` whatever it said, and the
  published schema offered it. It offers it no longer.
