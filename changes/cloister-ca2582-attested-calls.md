### 2026-12 — A call that writes a bead in rosary is attested

- The `/mcp` route in `cluster.toml` names the tools whose calls the gateway
  attests: `[[routes.mcp.attests]]`, each row a `tool` and where its answer
  holds the bead's id (`beadId`). A call of one that a lease admits has two
  rows in its peer's chain: what was asked, written before the tool is asked,
  and what was answered, written before the client is
  ([ADR-0012](docs/adr/0012-truststore-vs-beadstore.md), amended 2026-12-27;
  interlace-spec 0.2.0-draft
  [DISCLOSURE.md](interlace-spec/0.2.0-draft/DISCLOSURE.md) §2.1).
- The declarations this repository ships name each tool a client asks to write
  a bead: rosary's, and the gateway's own `bead_update`, `bead_close` and
  `bead_comment`, whose answers now hold the bead's `id`. A `cluster.toml` of
  your own attests a call once it has the rows
  ([What a route attests](docs/reference/backend-kinds.md#what-a-route-attests)).
  `cloister cluster generate` refuses a tool no backend of the route can list,
  and says which inputs `cluster.lock.toml` has no row for, since it holds the
  backends they bring.
- The setting `BEAD_STORAGE_BACKEND` is withdrawn. `bead_create` makes a bead
  in the gateway's own store alone. To keep a bead in rosary, call
  `rsry_bead_create`, with rosary's arguments: it takes a `scope` or a
  `repo_path` where `bead_create` takes a `repo`, so it refused every call the
  setting had `bead_create` make of it
  ([ADR-0033](docs/adr/0033-bd-substrate-binding.md), Amendment 3). Take the
  setting out of a deployment that has it.
- An attestation that waits in the trust store is known by its request and its
  content, so two calls answered with the same bytes each keep their row. A
  store that has the older table moves its rows as it starts.
