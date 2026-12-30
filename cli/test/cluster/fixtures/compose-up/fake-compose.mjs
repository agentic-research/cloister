// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Stands in for compose in cli/test/cluster/compose-up-process.test.mjs, which
// runs a real `cloister cluster up` and sends it real signals. It keeps no
// containers: a file in FAKE_STATE_DIR says what the cluster is (`running`,
// `stopped`, `killed`), and each invocation appends what happens to it to
// FAKE_COMPOSE_LOG, a line "<verb> <pid> <event>":
//
//   up       starts the cluster and runs until it is stopped or killed, then
//            ends 0. SIGINT and SIGTERM stop it as compose's do: it says so,
//            stops the cluster, and ends 130 or 143; with FAKE_GRACE_HOLD it
//            stops the cluster only once FAKE_STATE_DIR holds `release`, so a
//            test decides what happens first. A second such signal kills the
//            cluster at once. Any other signal ends it as the system does.
//   up -d    waits FAKE_DETACH_MS (0 when unset), starts the cluster, ends 0.
//   stop     stops the cluster and ends 0; with FAKE_STOP_HOLD, waits until
//            the cluster is killed. SIGTERM ends it, saying so.
//   kill     kills the cluster and ends 0.
//   version  says it is Docker Compose, the one `up` starts a cluster with, and ends 0.
//   config   ends 0, as one that reads its files: `up` drops what it answers.
//
// Each ends by itself within a minute, so none outlives a test that failed.

import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
// The verb is the first argument that is neither a flag nor what `-p` or `-f` names.
const verb = args.find((arg, i) => !arg.startsWith("-") && !["-p", "-f"].includes(args[i - 1]));
const detach = args.includes("-d");
const name = verb === "up" && detach ? "up-d" : verb;
const state = (/** @type {string} */ what) => join(/** @type {string} */ (process.env.FAKE_STATE_DIR), what);
const say = (/** @type {string} */ event) => appendFileSync(/** @type {string} */ (process.env.FAKE_COMPOSE_LOG), `${name} ${process.pid} ${event}\n`);
const mark = (/** @type {string} */ what) => writeFileSync(state(what), "");
const after = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (/** @type {() => boolean} */ done) => { while (!done()) await after(20); };
setTimeout(() => process.exit(3), 60_000).unref();

if (verb === "up" && !detach) {
  let heard = 0;
  for (const [signal, status] of /** @type {const} */ ([["SIGINT", 130], ["SIGTERM", 143]])) {
    process.on(signal, async () => {
      heard += 1;
      say(signal);
      if (heard > 1) {
        mark("killed");
      } else {
        await until(() => !process.env.FAKE_GRACE_HOLD || existsSync(state("release")) || existsSync(state("killed")));
        mark("stopped");
      }
      say("end");
      process.exit(status);
    });
  }
  mark("running");
  say("start");
  await until(() => existsSync(state("stopped")) || existsSync(state("killed")));
  say("end");
  process.exit(0);
} else if (verb === "up") {
  say("start");
  await after(Number(process.env.FAKE_DETACH_MS ?? 0));
  mark("running");
  say("end");
} else if (verb === "stop") {
  process.on("SIGTERM", () => { say("SIGTERM"); process.exit(143); });
  say("start");
  if (process.env.FAKE_STOP_HOLD) await until(() => existsSync(state("killed")));
  else mark("stopped");
  say("end");
  process.exit(0);
} else if (verb === "kill") {
  say("start");
  mark("killed");
  say("end");
} else if (verb === "version") {
  process.stdout.write("Docker Compose version v5.1.3\n");
} else if (verb === "config") {
  process.stdout.write("each value it reads\n");
} else {
  say(`unexpected ${args.join(" ")}`);
  process.exitCode = 2;
}
