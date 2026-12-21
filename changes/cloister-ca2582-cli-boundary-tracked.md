### 2026-12 — The CLI's boundary test reads every script git tracks under bin/ and cli/

- `cli/test/cli-boundary.test.mjs` walked `bin/` and `cli/` on the disk and
  read only `.mjs` files: it read files git does not track, and would not read
  a tracked `.js`, `.cjs` or `.ts`. It now reads every script git tracks there,
  whatever its ending, `cli/test/` aside, through the shared listing
  (`trackedScripts`, `lint/lib/scripts.mjs`), so the CLI's declaration files
  are read too.
- It blanked comments with two patterns over the text, which read a `/*`
  inside a string as the start of a comment. It reads each script's code with
  TypeScript's parser (`codeText`, which moves from
  `lint:harness-target-literals` to `lint/lib/scripts.mjs`), and finds a call
  that starts Task by its name among the parsed calls, written as a name or as
  a property, its program in either quote or a template.
