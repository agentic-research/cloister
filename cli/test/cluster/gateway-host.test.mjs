// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The bundle that runs the gateway, and what the parser holds it to
// (cli/lib/cluster/gateway-host.mjs, ADR-0090 §4).
//
// The image's command serves the config every placement gives the host, and
// the host's args, when it declares any, restate that command: GATEWAY_ARGS
// is both, and apko.yaml's `cmd` is held to it here. The parser refuses a
// host that serves another config or gives workerd no import path for the
// image's code, one that declares no state for its Durable Objects, and one
// placed where nothing gives it its gateway/ directory. Two hosts that each
// name their own Worker the gateway's are refused by name: nothing would say
// which runs it.
//
// gen/test/emit-workerd-code.test.mjs runs the image's command on code the
// build wrote; cli/test/cluster/gateway-config.test.mjs renders the config it
// serves.
//
// Run with:
//   node --test cli/test/cluster/gateway-host.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { GATEWAY_ARGS, GATEWAY_CONFIG, GATEWAY_IMPORT_PATH, GATEWAY_MOUNT, GATEWAY_WORKER, gatewayHost } from "../../lib/cluster/gateway-host.mjs";
import { STATE_PATH } from "../../lib/cluster/state.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

test("apko.yaml's command is GATEWAY_ARGS, which a gateway host's args restate", () => {
  const apko = parseYaml(readFileSync(join(REPO, "apko.yaml"), "utf8"));
  // apko splits `cmd` into words as a shell would. With no quote or escape
  // in it, its words are what lies between the spaces.
  assert.equal(typeof apko.cmd, "string");
  assert.doesNotMatch(apko.cmd, /["'\\$`]/, "apko.yaml's cmd quotes or escapes, so splitting it on spaces is not reading it");
  assert.deepEqual(apko.cmd.trim().split(/\s+/), GATEWAY_ARGS);
  assert.ok(GATEWAY_ARGS.includes(GATEWAY_CONFIG) && GATEWAY_CONFIG.startsWith(`${GATEWAY_MOUNT}/`));
});

/** A cluster whose one bundle runs the gateway's Worker, with `external` the rows of its [bundles.external] table and `rest` after it. */
const host = ({ name = "edge", worker = GATEWAY_WORKER, external = `args = ${JSON.stringify(GATEWAY_ARGS)}\nstate = "edge-store"`, port = 8787, rest = "" } = {}) => `
[[bundles]]
description = "gateway"
hypervisorRationale = "test gateway"
kind = "external"
name = "${name}"
tier = "hypervisor"
workerdServiceName = "${worker}"

[bundles.external]
image = "cloister:test"
${external}

[[bundles.ports]]
name = "http"
port = ${port}
appProtocol = "art.http"
expose = "edge"
${rest}`;

const cluster = (...bundles) => `[metadata]
name = "gateway-host-test"
version = "0.1.0"
${bundles.join("")}`;

test("the gateway's host is the bundle whose own Worker is the gateway's; a cluster with none runs no gateway", async () => {
  assert.equal(gatewayHost(await parseTomlToCluster(cluster(host()))).name, "edge");
  assert.equal(gatewayHost(await parseTomlToCluster(cluster(host({ worker: "other" })))), null);
  // A bundle with no args runs the image's own command, GATEWAY_ARGS.
  assert.equal(gatewayHost(await parseTomlToCluster(cluster(host({ external: `state = "edge-store"` })))).name, "edge");
});

test("a gateway host whose args serve another config, or give workerd no import path for the image's code, is refused", async () => {
  const swapped = GATEWAY_ARGS.map((a) => (a === GATEWAY_CONFIG ? "/etc/other/config.capnp" : a));
  await assert.rejects(
    parseTomlToCluster(cluster(host({ external: `args = ${JSON.stringify(swapped)}\nstate = "edge-store"` }))),
    (e) => e.message.includes(`bundle "edge" runs the gateway's Worker`) && e.message.includes(`the config every placement gives it is ${GATEWAY_CONFIG}`),
  );
  const noImport = GATEWAY_ARGS.filter((a) => a !== `-I${GATEWAY_IMPORT_PATH}`);
  await assert.rejects(
    parseTomlToCluster(cluster(host({ external: `args = ${JSON.stringify(noImport)}\nstate = "edge-store"` }))),
    (e) => e.message.includes(`give workerd no import path ${GATEWAY_IMPORT_PATH}`) && e.message.includes(JSON.stringify(GATEWAY_ARGS)),
  );
  // The import path is read only joined to its directory, as one argument
  // (hostStartProblem, hosts.mjs): given as the next argument, the directory
  // is not taken for the config file, and the args are refused.
  const split = GATEWAY_ARGS.flatMap((a) => (a === `-I${GATEWAY_IMPORT_PATH}` ? ["--import-path", GATEWAY_IMPORT_PATH] : [a]));
  await assert.rejects(
    parseTomlToCluster(cluster(host({ external: `args = ${JSON.stringify(split)}\nstate = "edge-store"` }))),
    (e) => e.message.includes(`serve "${GATEWAY_IMPORT_PATH}", "${GATEWAY_CONFIG}"`),
  );
  const joined = GATEWAY_ARGS.map((a) => (a === `-I${GATEWAY_IMPORT_PATH}` ? `--import-path=${GATEWAY_IMPORT_PATH}` : a));
  assert.equal(gatewayHost(await parseTomlToCluster(cluster(host({ external: `args = ${JSON.stringify(joined)}\nstate = "edge-store"` })))).name, "edge");
});

test("a gateway host that declares no state is refused: its Durable Objects would start empty on each run", async () => {
  await assert.rejects(
    parseTomlToCluster(cluster(host({ external: `args = ${JSON.stringify(GATEWAY_ARGS)}` }))),
    (e) => e.message.includes(`keeps its Durable Objects at ${STATE_PATH}, and declares no state`),
  );
});

test("a gateway host placed where nothing gives it its gateway/ directory is refused, by placement", async () => {
  // A microVM guest is given its state, and not the directory yet (§4).
  await assert.rejects(
    parseTomlToCluster(cluster(host({ external: `args = ${JSON.stringify(GATEWAY_ARGS)}\nstate = "edge-store"\nexecutionMode = "microvm"`, rest: `\n[[bundles.placements]]\nenv = "local"\nkind = "microvm"\n` }))),
    (e) => e.message.includes(`its placement for env "local" places it on "microvm", which does not give it its gateway/ directory at ${GATEWAY_MOUNT}`),
  );
  await assert.rejects(
    parseTomlToCluster(cluster(host({ external: `args = ${JSON.stringify(GATEWAY_ARGS)}\nstate = "edge-store"\nexecutionMode = "microvm"` }))),
    (e) => e.message.includes(`with no placement rows, its executionMode places it on "microvm" in every environment, which does not give it`),
  );
  // Nor is a pod on Kubernetes, which has its state by a claim.
  await assert.rejects(
    parseTomlToCluster(cluster(host({ rest: `\n[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "edge.yaml"\n` }))),
    (e) => e.message.includes(`its placement for env "local" places it on "kubernetes", which does not give it its gateway/ directory at ${GATEWAY_MOUNT}`),
  );
  // compose gives it the directory.
  assert.equal(gatewayHost(await parseTomlToCluster(cluster(host({ rest: `\n[[bundles.placements]]\nenv = "compose"\nkind = "compose"\n` })))).name, "edge");
});

test("two hosts that each name their own Worker the gateway's are refused, by name", async () => {
  await assert.rejects(
    parseTomlToCluster(cluster(host(), host({ name: "edge-2", external: `args = ${JSON.stringify(GATEWAY_ARGS)}\nstate = "edge-2-store"`, port: 8788 }))),
    (e) => e.message.includes(`bundles "edge" and "edge-2" each name their own Worker "${GATEWAY_WORKER}"`),
  );
});
