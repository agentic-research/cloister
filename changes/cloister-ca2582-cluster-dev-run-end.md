### 2026-12 — `task cluster:dev` ends a run as its header says

- The launcher's header said a run exits with the highest status of its
  processes and removes its run dir. Both were done only by a timer the
  process did not wait for: a run whose processes had all ended exited 0 and
  left the dir, whatever they ended with. A run is now over when every
  process has ended and its output is closed. The dir is removed, and the
  exit status is the highest a process that ended by itself gave the run:
  its own, 128 plus the signal's number when a signal ended it, and 1 when it
  could not be started.
- A binary that could not be started (a `CLUSTER_DEV_BIN_<NAME>` that names
  no file) ended the launcher with a stack trace, and left running what it
  had started. It is now reported by its bundle, and the run goes on or
  stops as for any other end.
- The run stopped at the end of `cloister-router` or `notme-identity`, by
  name. It stops at the end of any hypervisor-tier bundle's process, by the
  tier `cluster.toml` declares, which adds `notme-proxy`.
- Each bundle's process leads a process group of its own, as a run of
  `cloister cluster up` does. A signal from the terminal reaches the
  launcher alone, which stops each group, so what a bundle's process started
  is stopped with it. SIGHUP and SIGQUIT stop a run as SIGINT and SIGTERM
  do, and so does an error of the launcher's own.
