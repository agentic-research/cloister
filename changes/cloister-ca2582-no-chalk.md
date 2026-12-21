### 2026-12 — The CLI colours its output with Node's own `util.styleText`, and takes no chalk

- **`chalk` is no longer a dependency** (`cloister-ca2582`). `cli/lib/output.mjs`
  was its one user, and it decided the colour level itself, so chalk only
  wrote escape codes. Node writes the same ones: `util.styleText`, stable on
  every Node `engines.node` admits, takes the styles Node lists in
  `util.inspect.colors`. `style.red.bold(text)` reads as before, each line is
  styled on its own, as chalk styled it, and `cli/test/cli-output.test.mjs`
  holds the bytes for each style the CLI uses. The install image checks for
  the two packages the CLI still takes, `smol-toml` and `tsx`.
- **A terminal with no colours gets plain text.** The CLI coloured any
  terminal, `TERM=dumb` included: Node gives such a terminal a depth of one
  bit, two colours, and the old level read that as colour on. It now colours
  one of 16 colours or more, as Node and chalk's own detection do. `NO_COLOR`,
  `FORCE_COLOR` and `--color` decide as they did.
