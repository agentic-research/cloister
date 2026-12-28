### 2026-12 — One definition each for what the gateway's code wrote several times

- A small piece that several of the gateway's modules each wrote out has one
  definition now: the SQL a table's helper takes (`src/storage/sql.ts`), the
  strict reading of UTF-8 (`src/wire/utf8.ts`), whether a JSON value is an
  object (`src/wire/json-object.ts`), a Cap'n Proto text and data, which the
  codec writes and reads (`src/wire/codec.ts`), the name and the revision the
  gateway speaks MCP by (`src/backends.ts`), and the origin it names itself by
  (`ownOrigin`, `src/routes/gateway-names.ts`).
- A companion's message is read as capnp's own reader reads it in two places
  where it was not. A text that starts with a byte order mark keeps it. A mime
  type that is a list with nothing in it, not even the NUL that ends a text, is
  refused, as every other such text was
  ([ADR-0005](docs/adr/0005-internal-wire-leyline-net.md)).
