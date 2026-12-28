### 2026-12 — One definition each for what the CLI's and the rails' scripts wrote several times

- A small piece that several scripts each wrote out has one definition now:
  whether a value read from JSON or YAML is an object, and what one holds by a
  name (`src/wire/json-object.ts`); whether one read from TOML is a table
  (`cli/lib/cluster/toml-shape.mjs`); where a node of a script starts, what it
  says and which member it names (`lint/lib/scripts.mjs`); which names a key
  may be (`lint/lib/gateway-program.mjs`); which clusters a checkout ships
  (`lint/lib/clusters.mjs`); and how a test waits for what it can only look at
  (`cli/test/fixtures/stand-ins.mjs`).
- Another repository's checkout is found by one rule
  (`lint/lib/recorded-checkout.mjs`): the directory its variable names, or else
  the one of its name beside this checkout, or beside the repository's main one
  where this is a worktree. `lint:spec-citation`, `lint:sibling-bead-refs` and
  `task smoke` had looked in one fixed directory, and `task smoke` had run the
  gateway of the checkout there. It runs the one of the checkout it is in.
- A date where `cluster.toml` takes a table is refused. `limits = 1979-05-27`
  had been read as no limit.
- `lint:media-type` follows a header's name through a generic type,
  `lint:no-dev-mode` reads a recipe once it has a `cluster.toml`, and the
  marker that exempts a line from `lint:origin-derivation` gives a reason, or
  exempts nothing.
