### 2026-12 — `runtime import`, `runtime install` and `cloister install` stop what they wait on

- `cloister runtime import` ran LLO's importer in cloister's own process
  group and heard no signal, so a stop signal sent to it alone ended it and
  left the import running. It now hears SIGINT, SIGTERM, SIGHUP and SIGQUIT,
  and output that cannot be written, and runs the importer in a process group
  of its own, which the first request ends. Nothing is recorded: with
  `--bundle`, an import that answers after the request is not written to the
  lock.
- `cloister runtime install` and `cloister install` ran the cargo builds and
  the CAS volume's provisioning the same way. A stop now ends the one that
  runs, or the krun worker's download, and leaves the installed files as they
  were. `cloister install` also ends the check of the installed command, and
  says what it had installed when it was stopped.
- A stop ends each command with 128 plus the signal's number (130 for Ctrl-C,
  143 for SIGTERM), 141 when the reader of its output is gone, and 1 when its
  output fails another way.
- `runtime import` without `--bundle` reported an importer that a signal
  ended with 1. It now ends with 128 plus the signal's number, as a shell
  reports it.
