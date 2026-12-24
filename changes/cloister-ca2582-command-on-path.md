### 2026-12 — A command is found on `PATH` by one function

- `cloister run`, `cloister cluster up`, `cloister install` and
  `task cluster:dev` find a command's file as the system does when it starts
  one by name: the first file of the name on `PATH` that may be executed. None
  needs a `which` on the machine, and a directory of the name, or a file with
  no execute permission, is passed over.
- `cloister install` says which file `cloister` runs when another one comes
  before the command it installed.
- A directory named by `CLOISTER_HARNESS_BIN` or `CLOISTER_HOST_RUNTIME_BIN` is
  refused as not executable, and `cloister run` says why it refuses the
  installed runtime: it is not installed, a file is missing or changed since the
  install, or one may not be executed
  ([ADR-0060](docs/adr/0060-harness-selector-is-not-the-executable.md)).
