### 2026-12 — Four checks of `task lint` are gone (`cloister-ca2582`)

- **Three held what another one holds.**
  - `lint:recipes` read each recipe's `cluster.toml` and `gateway/gateway.json`
    as `recipes:check` does. What it held alone, that each directory in
    `recipes/` is a recipe with a README that links to the page on its parts, is
    a test of `gen/test/recipes.test.mjs`, held to the list `cloister init`
    shows. With it go `task recipes:instantiable` and the done rule
    `70-recipes`, which ran a part of `task lint` again.
  - `cluster:zod:verify` read `src/generated/cluster.ts` with the schema
    `cluster:ts:check-drift` renders it through.
  - `lint:lease-gate-source` was `lint:trust-env-locality` for one more
    setting. `INTERLACE_ROOT_PUBKEY` is a row of that one's table.
- **The fourth, `lint:smell-rule-kinship`, kept a page right that now says
  less.** The page listed the severities of `task done`'s rules beside those of
  mache's, and the check compared them. The page says what `task done` takes,
  and a test holds that it refuses any other.
