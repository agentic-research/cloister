### 2026-12 — The launcher's grace-period test no longer stops the run before the launcher has reaped what exited

- The launcher's test of a process that exits and leaves something holding
  its output asked the launcher to stop as soon as it saw that process's
  line. The launcher learns that a process has exited when it reaps it, and
  until then the process's group is the launcher's to stop, with what the
  process left in it. Where it had not yet reaped it, the stop ended what the
  test checks is left running, and the run never said it was left: the test
  failed so in CI. It now stops the run once the launcher has reaped that
  process, which `ps` then no longer lists.
