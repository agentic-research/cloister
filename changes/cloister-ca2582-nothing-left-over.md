### 2026-12 — No script holds a name that nothing in it reads

- **A test refuses what a script does nothing with**
  ([`lint/test/unnecessary.test.mjs`](lint/test/unnecessary.test.mjs)): an
  import, a local, a parameter or a private member that nothing in the script
  reads, and a statement that nothing reaches. TypeScript's checker marks each,
  and the test asks it of every tracked script. No type check reads most of the
  CLI's scripts, the rails or the generators, so nothing had asked there.
- **What it found is gone.** Fourteen names are removed, three of them
  parameters that their callers passed for nothing. Eleven parameters that only
  keep the place of the ones after them are named with an underscore first.
  Nothing a command does changes.
