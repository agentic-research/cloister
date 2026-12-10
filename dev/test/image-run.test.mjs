// SPDX-License-Identifier: AGPL-3.0-or-later
//
// `task image:run` runs the gateway's image alone, so it gives the image what
// every placement gives the bundle that runs the gateway (ADR-0090 §4): the
// checkout's gateway/ directory, read-only, where the image's command reads
// its config, and the gateway's state where the image keeps its Durable
// Objects (ADR-0078 §4). Without the first, workerd stops at start: the image
// carries no config. It gives no connection an address, so it gives the
// gateway the authority of none, `{}`, in the variable every placement sets
// with the addresses it gives; without it the gateway stops at start
// (ADR-0075 §18).
//
// The task's command is shell text, and nothing here parses a shell: each
// mount is held as the one argument the command writes for it, built from the
// paths the CLI writes them at, and so is the variable, from its name.
//
// Run with:
//   node --test dev/test/image-run.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { GATEWAY_BINDINGS, GATEWAY_DIRECTORY, GATEWAY_MOUNT } from "../../cli/lib/cluster/gateway-host.mjs";
import { STATE_PATH } from "../../cli/lib/cluster/state.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("task image:run mounts the checkout's gateway/ read-only where the image's command reads it, and the state where the image keeps it, and gives no authority", () => {
  const task = parseYaml(readFileSync(join(REPO, "dev", "Taskfile.yml"), "utf8")).tasks["image:run"];
  const runs = task.cmds.filter((c) => typeof c === "string" && c.startsWith("docker run "));
  assert.equal(runs.length, 1, "image:run runs the image once");
  const [run] = runs;
  assert.ok(run.includes(` -v "{{.ROOT_DIR}}/${GATEWAY_DIRECTORY}:${GATEWAY_MOUNT}:ro" `), `image:run does not mount ${GATEWAY_DIRECTORY}/ at ${GATEWAY_MOUNT}, read-only:\n${run}`);
  assert.ok(run.includes(` -v cloister-do:${STATE_PATH} `), `image:run does not give the gateway its state at ${STATE_PATH}:\n${run}`);
  // The image's command gives no --external-addr, and the task passes no argument to it.
  assert.ok(run.includes(` -e "${GATEWAY_BINDINGS.authorities}=${JSON.stringify({})}" `), `image:run does not give the gateway ${GATEWAY_BINDINGS.authorities} as {}:\n${run}`);
});
