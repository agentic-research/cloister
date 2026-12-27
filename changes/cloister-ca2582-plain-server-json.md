### 2026-12 — a server.json with nothing of cloister's in it can be an input (`cloister-ca2582`)

`cloister cluster resolve` took a `server.json` that has no
`_meta."art.cloister/v1"` block, with a warning, and `cloister cluster generate`
then refused the backend it gave, which said nothing of which tools were its own.
Such a server's tools are listed under the name of its input now: an input named
`crumb` lists the server's `get` as `crumb_get`, and a call of `crumb_get`
reaches the server as `get`
([ADR-0026](docs/adr/0026-tool-composition-model.md), amended 2026-12-27).

- The resolver still warns, and says what the tools will be called. A server
  names them itself by declaring the block
  ([authoring-server-json.md](docs/integration/authoring-server-json.md)).
- A lock written before this holds the backend that was refused. Run
  `cloister cluster resolve` to write it anew.
