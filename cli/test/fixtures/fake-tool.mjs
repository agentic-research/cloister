// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A stand-in for a program a command runs to its end and waits on: the host
// runtime's `import-oci` and `provision-cas`, pnpm, cargo, the installed
// command's checks, and a container runtime's pull, for the tests of what
// stops them
// (cli/test/runtime/runtime-tool-stops.test.mjs). Real process, real signals,
// no work. It keeps the default disposition of every signal, as those do, and
// starts a helper in its own process group, as cargo starts rustc, so a test
// sees a stop end the group, not only the process the command started.
// A held tool and its helper end on their own once a minute has passed, the
// tool with 124, so neither outlives a test that did not end it: every wait in
// the tests is shorter.
// Behaviour from env:
//   FAKE_TOOL    answer (print FAKE_ANSWER and exit 0)
//                | hold (start the helper, then wait, a minute at most)
//                | exit-<status> (write one line to standard error and exit
//                  with that status)
//   FAKE_ANSWER  what `answer` prints (default "{}")
//   FAKE_LOG     file; one "<pid> <event>" line per event: "start <argv as
//                JSON>", "cwd <the directory it started in>", and
//                "helper <pid>" once the helper has started.
//                Required: a tool started without it says so and exits 2.

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const log = process.env.FAKE_LOG;
if (!log) {
  process.stderr.write("fake tool: FAKE_LOG is not set\n");
  process.exit(2);
}
const event = (/** @type {string} */ what) => appendFileSync(log, `${process.pid} ${what}\n`);
const HOLD_MS = 60_000;
const mode = process.env.FAKE_TOOL ?? "answer";
const exiting = /^exit-(\d+)$/.exec(mode);

event(`start ${JSON.stringify(process.argv.slice(2))}`);
event(`cwd ${process.cwd()}`);
if (mode === "answer") {
  process.stdout.write(process.env.FAKE_ANSWER ?? "{}");
} else if (mode === "hold") {
  const helper = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${HOLD_MS})`], { stdio: "ignore" });
  helper.on("spawn", () => event(`helper ${helper.pid}`));
  setTimeout(() => process.exit(124), HOLD_MS);
} else if (exiting) {
  process.stderr.write("fake tool: failed as asked\n");
  process.exit(Number(exiting[1]));
} else {
  process.stderr.write(`fake tool: unknown FAKE_TOOL ${mode}\n`);
  process.exit(2);
}
