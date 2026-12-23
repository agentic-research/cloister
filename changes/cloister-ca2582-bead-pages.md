### 2026-12 — bead_list and bead_search return every bead, a page at a time

- `bead_list` returned at most 100 beads and `bead_search` at most 50, and
  said nothing of the rest. Each now returns a page at a time: a result that
  stops short carries `nextCursor`, and a call that passes it as `cursor`
  returns the beads after it, as MCP's list methods page
  ([docs/tenants/bead-mcp.md](docs/tenants/bead-mcp.md)).
- The order is when each bead was created, newest first, and the id within
  one second. The tools ordered by `updated_at` before, which changes when a
  bead is written, so a cursor over it would miss a bead written between two
  pages. A cursor that names no bead the store holds is refused `-32602`.
- The tools' descriptions in `cluster.toml` and the recipes say so, and
  `bead_search`'s says it finds its query as text, which is what it does.
