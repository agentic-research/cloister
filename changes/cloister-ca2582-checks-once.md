### 2026-12 — `task lint` checks each rule once (`cloister-ca2582`)

- **Four of its checks repeated another, and are gone.**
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
  - `lint:smell-rule-kinship` compared the severities of `task done`'s rules
    with those of mache's, to hold a page that listed both. The page says what
    `task done` takes, and a test holds that it refuses any other.
