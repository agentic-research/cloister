### 2026-12 — the gateway's tool schemas are the tools it runs (`cloister-ca2582`)

- `src/tool-schemas/lifecycle.ts` is gone. It held the argument schemas of
  ley-line-open's `status`, `enrich` and `reparse`, kept for a recipe that
  declared those tools by hand. That recipe takes them from ley-line-open's
  `server.json` now, and no other declaration names them.
- The test that finds a schema no declaration names exempts none.
