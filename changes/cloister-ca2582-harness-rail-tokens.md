### 2026-12 — The harness rail reads the scripts git tracks, by their tokens

- `lint:harness-target-literals` reads every script git tracks under the
  harness path, whatever its ending, from the one listing of tracked scripts
  (`trackedScripts`, `lint/lib/scripts.mjs`). It walked the disk for three
  endings, so a `.cjs` or `.mts` module beside the harness passed clean, and
  it read files git does not track, which no reader of the repository has.
- It matches a provider's literal against the script's tokens, as
  TypeScript's parser reads them (`codeText`), where its own scan of the text
  guessed what was a comment. After `count++` that scan took a `/` to open a
  regex, and read the comment after it as code; and it read a comment inside
  a template's expression as part of the template.
- A harness's name written as a template (`` `codex` ``) is refused, as it is
  in either quote.
- Its tests are in `lint/test/harness-target-literals.test.mjs`, beside the
  other rails' tests, and each case is a repository of its own. A test holds
  every scanned path to a tracked script, so a path that names none fails
  rather than reading nothing.
