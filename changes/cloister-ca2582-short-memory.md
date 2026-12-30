### 2026-12 — What an agent is given to read is short, and each command has one task

- `CLAUDE.md` had grown to 911 lines, and Claude Code loads it whole into every
  session. It holds what any change needs now, in under 200 lines. What one part
  of the tree needs is in a `CLAUDE.md` of that part's, which a session loads
  once it works there: `src/`, `src/routes/`, `test/`, `manifest/`, `vault/`,
  `cli/` and `cli/lib/cluster/`. The root's links to each, and a test holds the
  size of all of them.
- [`lint/README.md`](lint/README.md) lists what `task lint` holds. `CLAUDE.md`
  listed it by hand, and 16 of the gate's 55 parts were in neither of its
  tables. A part with no row fails the gate now, and so does a row that names
  nothing there is (ADR-0087).
- What `lint:bundle-isolation` holds is stated by
  [the script](lint/bundle-isolation.mjs) alone, which says more of each
  invariant than the table that copied it.
- No task copies another's command. Two names for one check had `task lint` run
  it twice and `task verify` a third time. `cluster:emit` is
  `task cluster:toml` now, `cluster:emit:check-drift` and
  `cluster:toml:roundtrip` are `task cluster:toml:check-drift`,
  `recipes:validate` is `task lint:recipes`, and `rs:sign` is
  `task rs:sign:host`.
