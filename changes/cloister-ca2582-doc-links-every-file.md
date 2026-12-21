### 2026-12 — Four section links name their sections again, and `lint:doc-links` reads every tracked Markdown file

- `docs/integration/mcp-client.md` linked GETTING-STARTED's sections by
  their old numbers, §3 and §5, which are §4 and §6 now, and
  `docs/tenants/rsry-mcp.md` linked ADR-0033's D5 by an id GitHub does not
  give it. Each link names its section again.
- `lint:doc-links` read `docs/`, five files at the root and `changes/`. It
  now reads every tracked Markdown file, as `mermaid:lint` and
  `lint:doc-invocations` do, and the three list them through one function,
  `trackedFiles` (`lint/lib/tracked-files.mjs`), where two ran `git ls-files`
  each.
- A link's fragment is still not checked: GitHub gives a heading its id from
  the heading as it renders it, so reading one needs a Markdown parser, and
  this tree declares none.
