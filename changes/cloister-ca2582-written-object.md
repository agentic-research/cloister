### 2026-12 — A test waits for what a process has written, not for its file (`cloister-ca2582`)

- **Five tests could fail though the code was right.** Each has a process say
  in a file which processes it started. The test waited for that file to be
  there and read it at once, and a file is there before anything is written to
  it. They wait for what the file holds now, by one function of the tests'
  helpers (`writtenObject`, `cli/test/fixtures/stand-ins.mjs`).
