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
// (ADR-0075 §18). And it publishes each TCP port of the gateway's host where
// compose publishes one, on this host's loopback (ADR-0078 §5).
//
// The task's command is shell text, and nothing here parses a shell: the
// command is held whole, to one written here from the paths, the name and the
// ports the CLI writes them at. So a mount, a variable or a port it gives
// beside those is refused too.
//
// Run with:
//   node --test dev/test/image-run.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { readCompose } from "../../cli/lib/cluster/compose-file.mjs";
import { hostAddresses } from "../../cli/lib/cluster/connections.mjs";
import { GATEWAY_BINDINGS, GATEWAY_DIRECTORY, GATEWAY_MOUNT, gatewayHost } from "../../cli/lib/cluster/gateway-host.mjs";
import { publishedPort } from "../../cli/lib/cluster/http-networks.mjs";
import { STATE_PATH } from "../../cli/lib/cluster/state.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("task image:run gives the image the checkout's gateway/, read-only, its state and no authority, holds it to the rights compose does, and publishes the gateway's ports on this host's loopback, as compose does, and nothing else", async () => {
  const task = parseYaml(readFileSync(join(REPO, "dev", "Taskfile.yml"), "utf8")).tasks["image:run"];
  const host = gatewayHost(await parseTomlToCluster(readFileSync(join(REPO, "cluster.toml"), "utf8")));
  const ports = [...hostAddresses(host).ports.values()];
  assert.ok(ports.length > 0, "the gateway's host declares no TCP port, so none was compared");
  // What compose drops of root's rights, gives back and forbids (ADR-0078 §11).
  const { cap_drop, cap_add = [], security_opt } = readCompose(readFileSync(join(REPO, "cluster.compose.yaml"), "utf8")).services[host.name];
  assert.deepEqual(task.cmds, [
    [
      "docker run --rm",
      ...cap_drop.map((right) => `--cap-drop ${right}`),
      ...cap_add.map((right) => `--cap-add ${right}`),
      ...security_opt.map((option) => `--security-opt ${option}`),
      ...ports.map((at) => `-p ${publishedPort(at.number, at.number)}`),
      `-v cloister-do:${STATE_PATH}`,
      `-v "{{.ROOT_DIR}}/${GATEWAY_DIRECTORY}:${GATEWAY_MOUNT}:ro"`,
      // The image's command gives no --external-addr, and the task passes no argument to it.
      `-e "${GATEWAY_BINDINGS.authorities}=${JSON.stringify({})}"`,
      // What the operator writes after `--`, for docker run.
      '{{.CLI_ARGS | default ""}}',
      "cloister:{{.TAG}}",
    ].join(" "),
  ]);
});
