### 2026-12 — A confined harness's environment holds only what its policy names

- `cloister-harness` starts the harness from an empty environment and gives it
  the variables the run's policy keeps from its own, by name, and the values
  the run sets, and nothing else
  ([ADR-0064](docs/adr/0064-harness-credential-env-by-auth-mode.md), amended
  2026-12-22). The policy's `env_strip` is replaced by `env_keep`.
- Every harness keeps what sudo keeps when it resets an environment (who the
  operator is, `HOME`, `PATH`, the terminal, the locale and the time zone),
  and in audit its subscription token. The run sets the shim's address and
  the scratch directory.
- A target that would give its harness a variable it reads a credential from,
  that says two things of one variable, or that declares an auth mode no run
  has, is refused where `cluster.toml` is read, and a confined run asks it
  again of the mode it resolves, before it mints anything.
- On Linux the binary empties the harness's capability sets and sets
  `no_new_privs` before it execs it, so a harness holds no capability,
  whoever started it. CI also runs the binary's tests as root
  (`task test:harness-binary:root`).
- A run and its dry run refuse when the operator's environment sets the
  variable that moves the harness's state, and the harness is never given it
  ([ADR-0061](docs/adr/0061-skills-declared-and-verified.md), amended
  2026-12-22).
- `cloister run --dry-run` names the harness's whole environment in each mode
  its target declares.
