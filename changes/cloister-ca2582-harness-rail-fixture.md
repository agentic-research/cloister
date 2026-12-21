### 2026-12 — The harness rail's tests write no tracked file

- Two tests of `lint:harness-target-literals` appended lines to the first
  file the rail reads, `dev/harness-dev.mjs`, and wrote it back when they
  ended. A run stopped in between left the file changed, and `task lint` runs
  the rail beside the tests, so the rail could read the provider literal one
  of them appended and fail. Each test now copies every file the rail reads
  into a directory of its own and appends the lines there, so the rail is
  tried after the end of each file, where it was tried after the first.
