// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What dev/lowered-gateway.mjs places on a cluster and asks of it, held to the
// declaration it is made of. The cluster itself runs in CI's `lowered-gateway`
// job.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { parse as parseYaml } from "yaml";

import { emitK8sDir, lowerDir } from "../../cli/commands/cluster.mjs";
import { objectIn, objectsIn } from "../../cli/test/fixtures/parsed.mjs";
import { testDirectory } from "../../cli/test/fixtures/run-session.mjs";
import { ENV, NODE_PORT, onKubernetes, toolsOf } from "../lowered-gateway.mjs";
import { publishNodePort } from "../publish-node-port.mjs";
import { BEADS } from "../real-gateway.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("this checkout's gateway and its notme are written for a kind cluster, which publishes the gateway's port on this host's loopback, with the routes and the tools that the script asks for", async (t) => {
  const dir = testDirectory(t, "lowered-gateway-");
  const key = Buffer.alloc(32, 7).toString("base64");
  const { document, gateway, identity } = onKubernetes(parseToml(readFileSync(join(ROOT, "cluster.toml"), "utf8")), { key, bundle: "{}" });
  assert.deepEqual([gateway, identity], ["cloister-router", "notme-identity"]);
  writeFileSync(join(dir, "cluster.toml"), stringifyToml(document));
  await lowerDir({ root: dir, env: ENV });
  const manifest = join(dir, `${gateway}.yaml`);
  writeFileSync(manifest, publishNodePort(readFileSync(manifest, "utf8"), "mcp", NODE_PORT));
  const out = join(dir, "k8s");
  await emitK8sDir({ root: dir, env: ENV, out, failOn: "unknown" });

  const read = (...path) => readFileSync(join(out, ...path), "utf8");
  assert.deepEqual(parseYaml(read("kind.conf")).nodes[0].extraPortMappings, [{ containerPort: NODE_PORT, hostPort: NODE_PORT, listenAddress: "127.0.0.1", protocol: "TCP" }]);
  const [container] = objectIn(objectsIn(read(gateway, `10-2-${gateway}.yaml`)), "Deployment", gateway).spec.template.spec.containers;
  assert.equal(container.env.find(({ name }) => name === "INTERLACE_ROOT_PUBKEY").value, key);
  const { data } = objectIn(objectsIn(read(gateway, "10-1-cloister-gateway.yaml")), "ConfigMap", "cloister-gateway");
  const { routes } = JSON.parse(data["gateway.json"]);
  assert.deepEqual(routes.map(({ kind }) => Object.keys(kind)[0]).sort(), ["health", "mcp", "serviceBindingProxy", "wellKnownMcpRegistry"]);
  for (const [name] of BEADS) assert.ok(toolsOf(document).includes(name), name);
});

test("CI builds the gateway's image from the checkout and then places it", () => {
  const { steps } = parseYaml(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8")).jobs["lowered-gateway"];
  const commands = steps.flatMap(({ run = "" }) => run.split("\n"));
  assert.deepEqual(commands.filter((line) => /^task (image:load|smoke:)/.test(line)), ["task image:load", "task smoke:lowered-gateway"]);
});
