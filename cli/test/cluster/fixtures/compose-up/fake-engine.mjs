// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Stands in for the container engine in cli/test/cluster/compose-up-process.test.mjs:
// it holds one image, cloister:0.1.0, no containers and no networks. Each invocation
// appends a line "<command> <pid> <event>" to FAKE_ENGINE_LOG. The command
// FAKE_ENGINE_HOLD names does not answer: it waits until SIGTERM ends it,
// saying so, or a minute has passed.

import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const say = (/** @type {string} */ event) => appendFileSync(/** @type {string} */ (process.env.FAKE_ENGINE_LOG), `${args[0]} ${process.pid} ${event}\n`);
const ID = `sha256:${"a".repeat(64)}`;

say("start");
if (process.env.FAKE_ENGINE_HOLD === args[0]) {
  process.on("SIGTERM", () => { say("SIGTERM"); process.exit(143); });
  say("held");
  setTimeout(() => process.exit(3), 60_000);
} else if (args[0] === "image" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify([{ Id: ID, RepoDigests: [] }]));
} else if (args[0] === "ps" || args[0] === "tag" || ["image rm", "network ls"].includes(args.slice(0, 2).join(" "))) {
  // No containers or networks to list; a tag made or removed.
} else {
  process.stderr.write(`unexpected: ${args.join(" ")}\n`);
  process.exitCode = 2;
}
