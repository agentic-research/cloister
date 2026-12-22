### 2026-12 — `cloister cluster up` stops the compose cluster it started

- `cloister cluster up` without `--env` held SIGINT and SIGTERM while
  compose ran, and did nothing on either, so a SIGTERM sent to `up` alone
  left the cluster running. SIGHUP and SIGQUIT ended `up` and left compose
  running, with the run's files left in the temp directory, and any of the
  four ended `up` at once during its checks and image resolution, leaving the
  engine command it ran. `up` now hears all four, and output that cannot be
  written, from its first check until it has removed the run's files
  ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md), amended
  2026-12-22).
- Ctrl-C is compose's: the terminal sends it to compose, which stops the
  cluster, and `up` waits for compose, then runs `compose stop` for anything
  left. Any other request may have reached `up` alone, so `up` runs
  `compose stop` at once, and does the same after a compose that a signal
  ended. `up` never signals compose. A second signal runs `compose stop` if
  it has not run, a third runs `compose kill`, and a fourth stops the wait:
  `up` ends what it runs itself, leaves compose, and says the cluster may
  still be running. With `-d`, a stop waits for compose to end and leaves
  what it started running, and a third signal stops the wait.
- A stop before compose starts ends the engine command that runs (an image
  inspection or pull, a container listing), by its process group, and starts
  nothing. A stop while `up` removes the tags an earlier build ran under
  waits for the removal, and a third signal ends it, keeping the rest.
- `up` reported a compose that a signal ended as a success. It now ends with
  128 plus the signal's number, as a shell reports a command a signal ended,
  and so it ends when a signal stops `up` (130 for Ctrl-C, 143 for SIGTERM,
  141 for output nobody reads). It ends with 1 when the cluster was killed,
  could not be stopped, or was no longer waited for, and otherwise with
  compose's own status. `cluster down` reported a compose that a signal
  ended as a success too, and now reports it as `up` does.
- `cloister cluster up --env` ended with 0 after a stop that was asked for.
  It now ends with 128 plus the signal's number, 141 when its output cannot
  be written, and 1 when its error stream cannot be, or after the third
  signal.
