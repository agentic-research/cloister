### 2026-12 — A test run that is stopped kills its tests and removes what it made

- **`cloister dev test` hears the signals that ask it to stop**
  (`cloister-ca2582`; no ADR decides the gate's own tools). It waited for the
  tests inside one synchronous call, where a Node process hears no signal, so
  a signal ended it there. The two directories it had made under the temp
  directory stayed, one of them holding everything the tests had made by
  then. A terminal sends its signal to every process of the foreground group,
  so the tests ended with it; a signal sent to that process alone, which is
  all a supervisor sends, left the tests' runner, each test file's process and
  what a test had started running on. The run now starts the tests in a
  process group of their own, and on SIGINT, SIGTERM, SIGHUP or SIGQUIT it
  kills that group, removes both directories and exits with 128 plus the
  signal's number. It prints one line and reports nothing of the tests: a
  test that was killed failed nothing, and left nothing.
- **The tests are killed, not asked.** The group is sent SIGKILL while its
  leader is still the run's child, so once the leader has ended every process
  of the group has been killed: the run waits for nothing more and counts no
  grace period. A test's own cleanup does not run. What a test made in the
  run's temp directory goes with it. A socket's directory a test made under
  `/tmp`, and a process a test gave a group of its own, are left, and so are
  the directories and the tests of a run that is killed outright (SIGKILL).
- **A directory is removed again when a killed process added to it.** A
  process that is killed finishes the system call it is in, so an entry can
  appear in a directory after the removal listed it, and the removal fails
  with `ENOTEMPTY`. Of 160 runs stopped while four processes made and removed
  directories in the run's temp directory, 2 failed so. The run does the whole
  removal again, ten times at most, and then ends with an error that names
  the directory: in 320 such runs on Node 22 three removals took a second
  try, and none failed. Node's own `maxRetries` is not used. On Node 22 it
  tries the directory again without removing what appeared in it, so it
  waited 1.5 s and failed as before, and Node 24 removes by another
  implementation.
- **The tests have no controlling terminal**, as in CI: Node gives a process
  a group of its own by giving it a session of its own. They write to the
  terminal as before.
- **Tests that a signal ended, which the run did not send**, fail the run
  with one line that names the signal. The run counted failing tests and
  listed what they had "left" in the temp directory, which they had not had
  the chance to remove.
- **The signals that stop a command are one list** (`STOP_SIGNALS`,
  `cli/lib/stop-signals.mjs`), read by `cloister cluster up`, the dev launcher
  and the test run. It was `cluster up`'s own, and a test run that read it
  there would load the cluster library before it ran a test.
