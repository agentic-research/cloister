### 2026-12 — A command a signal stopped ends by that signal

- Each `cloister` command that hears a stop (`install`, `run`, `dev serve`,
  `dev wasm`, `dev test`, `cluster up`, `artifacts pull`, `runtime install`,
  `runtime import`, `runtime run`) ended with 128 plus the signal's number
  after one. It now ends by the signal itself, once what it started has
  ended, so a bash script that runs it ends where Ctrl-C stopped it instead
  of running its next line, and systemd counts a stop by SIGTERM as a clean
  one. A shell still reports 128 plus the signal's number. SIGQUIT, whose
  default action writes a core, ends a command with 131, and output whose
  reader is gone with 141, as before
  ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md), amended
  2026-12-22).
- `cloister dev serve` ended with 0 after a stop. It now ends by the signal,
  and with 1 when the router had to be killed.
- `task cluster:dev` ended with 0 after a stop, even one that had to kill a
  process or left one running. It now ends with at least 1 then, and
  otherwise by the signal; a bundle's own failure still decides first.
- `task serve:local`, `task harness:dev`, `task smoke:leyline-stub` and
  `task companion:stub` end by the signal that stopped them. The stub
  companion ended with 0.
- A new rail, `lint:stop-listeners` (`lint/stop-listeners.mjs`), holds the
  one place a stop signal is heard, `listenForStop`, which records the signal
  the command ends by: it refuses a listener added on `process` for a stop
  signal, or for an event the call does not write as text, in every tracked
  script but a test's.
- `cli/commands/artifacts-pull.mjs`, `cli/commands/cluster.mjs` and
  `cli/commands/run.mjs` no longer run as scripts of their own: `cloister` is
  their one entry, and the pull tests run `cloister artifacts pull`.
