### 2026-12 — `inspect` compares and drafts a value as it is written (`cloister-ca2582`)

- `cloister inspect --env` said that an argument or a variable differs where
  its text holds a line break, a tab or another control character, though the
  plan and `cluster.toml` hold the same text. It compares each as it is
  written now.
- `cloister inspect --draft` wrote U+FFFD in place of each such character. It
  writes the text as the plan has it.
- What `inspect` prints of a document stays on its line, in a report, a draft
  or a refusal: each control character in a name is written as its `\u`
  escape, where a report had U+FFFD. What `--json` prints reads back as the
  document has it. `cloister receipts verify --json` prints its reasons so too.
- A Terraform document that is no JSON is refused with nothing of it repeated.

**Upgrade.** Run the check again. Where a draft made before holds U+FFFD in an
argument or a variable, write the text that the plan has.
