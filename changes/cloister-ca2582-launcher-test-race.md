### 2026-12 — The launcher's test of what a process is given no longer races the gateway's host

- The test runs the gateway's host and one other bundle, and reads what each
  printed. The host is hypervisor-tier, so its end stops the run, and a
  process the run stops prints nothing more. When the other process started
  later than the host's whole run took, it printed nothing and the test
  failed, as it did once in a run of the gate.
- The host's stand-in now ends once the other process has printed, so the
  test reads all of what each printed, whichever starts first. With the
  other process started 0.3 s late, the test failed before and passes now.
