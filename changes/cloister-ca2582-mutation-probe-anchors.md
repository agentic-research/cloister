### 2026-12 — The gate holds the mutation probe's mutants to the tree

- `task mutate` is opt-in, so a mutant whose anchor had moved was found only at
  the probe's next run: the dev-escape rail's section-scope mutant matched no
  text once the rail parsed TOML. `dev/test/mutation-probe.test.mjs` now holds
  every mutant to the tree in the gate, by the check the probe makes before it
  runs one (`mutantProblems`): its file and its suite are tracked, its anchor
  occurs once, and the mutated script parses. A mutant that breaks a file's
  syntax is an error, not a kill.
- The section-scope mutant reads a connection's `from` as an input's, which the
  rail's tests refuse.
