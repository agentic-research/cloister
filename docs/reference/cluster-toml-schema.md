# The cluster.toml schema

`cluster.toml` has a published JSON Schema:
[`schema/cluster.toml.schema.json`](../../schema/cluster.toml.schema.json).

Its stable address is its `$id`:

```
https://raw.githubusercontent.com/agentic-research/cloister/main/schema/cluster.toml.schema.json
```

That address follows `main`. A checkout or an installed copy of cloister
carries the schema that matches it, at `schema/cluster.toml.schema.json`.

## What it is for

- **An editor** can complete a key and flag a typo while you write. With a
  TOML language server that reads schema directives (taplo, which the "Even
  Better TOML" extension uses), put this on the first line of the file:

  ```toml
  #:schema https://raw.githubusercontent.com/agentic-research/cloister/main/schema/cluster.toml.schema.json
  ```

  `cloister cluster generate` rewrites `cluster.toml` and does not keep
  comments, so the line has to be put back after a rewrite.

- **Another tool** can read or write a `cluster.toml` without copying
  cloister's parser.

- **Cloister's own parser** reads a `cluster.toml` by the rules this schema
  is written by (`cli/lib/cluster/toml-shape.mjs`). It refuses a key the
  schema does not define, a union's word that names none of its variants,
  and a value of the wrong type, each named by where it is in the file.
  Before, some tables dropped a key they did not recognise, and some values
  of the wrong type read as the field's default (`perTenant = "yes"` read as
  `false`), so the setting silently did not apply.

## What it does not check

A file that validates has the right shape. The build still checks what a
schema cannot:

- names that must be unique, or must match a name declared elsewhere;
- the cluster's name being one compose takes (lower-case letters, digits,
  hyphens and underscores, the first a letter or a digit), and each bundle's
  being a DNS label (ADR-0078 §7);
- a connection's port existing on its target bundle, with the same
  `appProtocol`;
- a target naming exactly one of a bundle's port, a `kubernetesService`, a
  `cloudSql` and a `cloudRun` (ADR-0069 §1);
- a `kubernetesService` whose name and namespace are DNS labels and whose port
  is 1 to 65535, from a bundle placed kubernetes or knative in that env
  (amendment of 2026-12-08);
- a `cloudSql` whose instance is a connection name
  (`<project>:<region>:<instance>`) and whose port is 1 to 65535, from a bundle
  placed cloudRun in that env, over a protocol that a database speaks (amendment
  of 2027-01-01);
- a `cloudRun` with the name of a service, its region and its project, which goes
  by its ID or its number, from a bundle placed cloudRun in that env, over HTTP
  (amendment of 2027-01-02);
- a `minStrength` that what holds the edge can meet: its two placements, or
  its host for an edge inside one workerd. On Kubernetes an edge into a port
  with `expose = "edge"`, or into one a microvm bundle dials, is `none`
  (ADR-0070 §3);
- a port setting exactly one of `port` and `socket`, and a socket port being
  exposed only by a bundle placed compose (ADR-0075 §11);
- a `loopbackOnly` port being a TCP port, and an exposed one being its bundle's
  only where the bundle is placed compose or microvm, which present it to the
  bundle's peers (ADR-0091 §5);
- an `appProtocol` being a blessed `art.*` label or a vendor `x-` label;
- a placement's `kind` being one cloister knows, `compose` for env `compose`
  alone (ADR-0070 §2), and an `executionMode` one the host runtime implements;
- a hypervisor-tier bundle, which one that names no `tier` is, saying why
  (`hypervisorRationale`), and a `process` bundle saying what it needs
  (`executionModeRationale`);
- a cluster-tier bundle listing nothing in `holdsCredential`;
- a `perTenant` bundle having a tenant that reaches it (ADR-0078 §6);
- an input's `trustedTier` being the tier of the bundle it runs in
  (ADR-0089 §5).

Those fields are plain strings, lists and booleans in the schema.

## How it is produced

It is generated, never written by hand:

```
manifest/cluster.capnp
  →  src/generated/cluster.schema.json     LLO's schema-bridge
  →  schema/cluster.toml.schema.json       gen/cluster-toml-schema.mjs
```

`task schemas` runs both steps, with every other file generated from a schema in
`manifest/`, and `schemas:check`, in `task lint`, fails when one is stale.

Step 1 is LLO's `capnpc-schema-bridge-jsonschema`, the same generator family
that produces `cluster.zod.ts`, pinned by digest in `schema-bridge.lock.json`.
Its output describes the capnp shape: one named definition per struct.

Step 2 exists because a `cluster.toml` is not quite that shape. The
differences are stated once, in `cli/lib/cluster/toml-shape.mjs`: the script
writes the schema by them, the parser reads a `cluster.toml` by them, and the
script refuses to build a schema that offers a shape the parser does not
read.

| In the capnp schema | In cluster.toml | In the JSON Schema |
|---|---|---|
| A union: `kind: { external: {...} }` | `kind = "external"` beside a `[bundles.external]` table | The tag is an `enum` and each variant's table is a field. A `oneOf` forbids the tables of the variants not chosen. |
| A union whose variants carry nothing: `transport: { uds: null }` | `transport = "uds"` | A string with an `enum` |
| A list of inputs, each with a `name` | `[inputs.<name>]` | A table keyed by name, or the list form |

A union is read as capnp reads it. Its word names one of its variants, and the
table of a variant the word does not name is refused. A union left out is its
first variant when no variant carries a table, so `transport` left out is
`unset`. A union whose variants carry tables is written, and the schema says
so by requiring its word. A variant's table left out is that struct with
every field at its default, as is any struct a file leaves out.

capnp has no required fields: every field has a value on the wire, which is
why LLO's output marks them all required. A hand-written file omits most of
them, so the TOML schema requires only what such a file must state:
`[metadata]` with a `name` and a `version`.

A field `cluster.capnp` declares that a `cluster.toml` may not write is left
out: one capnp keeps only for its ordinal (ADR-0004), because it is retired,
and one declared ahead of what will read it, such as a connection's
`vaultSlice` (ADR-0051 §5). One table states them, `WITHHELD` in
`cli/lib/cluster/withheld-fields.mjs`: the decision that withholds each field
and what to write instead. The script leaves each one out of the schema, and
the parser, which finds it as a key the schema does not define, refuses it
whatever its value and says what to write. A test holds each entry to a field
`cluster.capnp` declares and gives each a file that writes it. A field
declared ahead of its reader leaves the table in the change that reads it.

The struct names survive as definitions (`#/$defs/Bundle`,
`#/$defs/PortSpec`), so a tool can refer to one part of the schema. Types
`cluster.capnp` declares for other files are left out.

The schema uses only the keywords cloister's own validator implements
(`cli/lib/runtime/json-schema-subset.mjs`), so a test holds every `cluster.toml`
in the repository to it, along with everything cloister's writer emits.

## Checked against real tools

Besides cloister's own validator, the schema was run through two tools that
share no code with it:

- **Ajv** (draft 2020-12, strict mode) compiles it and agrees with cloister's
  validator on every `cluster.toml` in the repository and on each rejected
  mistake tried.
- **taplo** (`taplo lint`, the engine behind the "Even Better TOML" editor
  extension) accepts every `cluster.toml` in the repository, resolves the
  `#:schema` directive from a relative path, and names a typo'd key:
  `Additional properties are not allowed ('tire' was unexpected)`.

Neither is a dependency or part of `task lint`. The union layout above exists
because of taplo: with a full copy of the struct in each `oneOf` branch, a
typo failed every branch and the message could only say the whole table was
"not valid under any of the schemas".

One message is still vague in both: a table for a variant the bundle is not
(a `[bundles.workerd]` on an `external` bundle) is reported as a `oneOf`
failure on the whole bundle. Cloister's parser names the table and the word.

## Known limits

- **Descriptions cover the structs an operator writes most, not all of
  them.** A description is a `$Traits.doc("...")` annotation on a struct or
  field in `cluster.capnp`. LLO's generator turns it into `description`, which
  is what an editor shows on hover. The cluster, bundles, ports, placements,
  connections, a bundle's limits and state, and the main input fields have
  one. Routes, the gateway and harness targets do not yet.
  The `#` comments in `cluster.capnp` reach no generated file
  (`ley-line-open-d554a0`), so a description has to be written as an
  annotation.
- **`gateway/gateway.json` has no schema here.** This covers `cluster.toml`
  only. The gateway reads its declaration by the zod schema generated from
  `manifest/cloister.capnp` (`src/generated/cloister.zod.ts`).
