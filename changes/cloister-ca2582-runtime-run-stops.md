### 2026-12 — `cloister runtime run` holds its run until it ends, and stops it when asked

- On the compatibility runtime, `cloister runtime run` shared its signals and
  standard input with the host runtime, so a stop signal sent to it alone
  ended it and left the run. It now hears SIGINT, SIGTERM, SIGHUP and
  SIGQUIT, and output that cannot be written, and passes each to the host
  runtime, which cancels the run. It holds the host runtime's standard
  input, so a `runtime run` killed outright stops its run too. A second
  request reports progress, and a third kills the host runtime
  ([ADR-0071](docs/adr/0071-who-owns-a-running-workload.md), amended
  2026-12-22).
- `runtime run` reported a host runtime that a signal ended with 1. It now
  ends with 128 plus the signal's number, as a shell reports it.
- On LLO, `runtime run` stopped waiting after 30 seconds and left the run
  going. It now waits however long the run runs, since LLO holds the run to
  the ceiling its grant resolves, and asks LLO to cancel the run when it is
  asked to stop, or when it can no longer watch the run. A third request
  stops the wait and names the commands that collect and release the run.
- On LLO, `runtime run` left each run it started for `runtime cleanup`. It
  now releases a run once its receipt is printed. A run whose receipt was not
  collected, did not verify or was not printed is kept, and the commands
  that read and release it are named.
- On LLO, `runtime run` ended with 0 for a run that failed or was cancelled,
  once its receipt verified. It now ends with 0 only for a run that
  succeeded and whose receipt was verified, printed and released, and with 1
  for any other end.
- `runtime run --stop-on-stdin-eof` was refused on LLO. Standard input
  closing now asks to stop the run on either provider, as SIGTERM does.
- A stop ends `runtime run` with 128 plus the signal's number, as
  `cluster up` does (130 for Ctrl-C, 143 for SIGTERM), and 141 when the
  reader of its output is gone, whatever the run did then.
