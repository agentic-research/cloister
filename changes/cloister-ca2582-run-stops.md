### 2026-12 — `cloister run` and `cloister dev` stop what they start

- `cloister run` heard no signal: one ended cloister alone, and what it had
  started kept running, holding its ports, with the files the run wrote left
  in the checkout. SIGTERM and SIGHUP now stop a run at any time, and SIGINT
  (Ctrl-C) and SIGQUIT before the harness starts. While the harness runs,
  cloister leaves those two keys to the harness, which the terminal sends
  them to as well. `task harness:dev` heard SIGINT and SIGTERM, and now hears
  what a run does.
- A run ended with 0 when its harness ended, whatever the harness ended
  with. It now ends with the harness's status (128 plus the signal's number
  when a signal ended the harness); with 1 when cloister's router or the
  harness shim ends first, or a process the run starts cannot start; and
  with 128 plus the signal's number when a signal stops it. A companion
  Worker that ends is reported, and the run goes on.
- However a run ends, it stops what it started: each process beside the
  harness with its process group (SIGTERM, then SIGKILL after five seconds),
  and the harness itself. It removes `.dev.vars`, the confinement manifest
  and policy, and the scratch directory once the harness has ended, also
  when the identity's mint fails or is stopped, a port is taken while it is
  minted, or the start fails part way. The start waited for cloister's
  router and not for the shim; it waits for both, and a stop ends the wait.
- The identity's mint and `cloister dev wasm`'s cargo build each run in a
  process group of their own, and a stop ends them, and a download of a
  pinned wasm module.
- `cloister dev serve` heard SIGINT and SIGTERM, and ended with 1 when one
  stopped it. It hears all four, stops the local Worker's process group,
  and ends with 0 once the group has ended, or 1 when it had to be killed.
  `cloister dev wasm` ends with 128 plus the signal's number.
- `task serve:local` and `task smoke:leyline-stub` stop what they started on
  all four signals: SIGQUIT ended `serve:local` and left workerd serving.
- A standard stream that can no longer be written (a terminal that hung up,
  a reader that went away) stops `cloister run` and `cloister dev` as a
  signal does: Node ended each at its next write there, before it had
  stopped what it started. `cloister cluster up` stopped so when the stream
  was stdout, and does when it is stderr.
