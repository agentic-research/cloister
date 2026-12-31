// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The host port an edge port is published on (ADR-0069 §2, amendment
// 2026-12-09). A compose or microvm placement's ports row may name it; the
// bundle keeps listening on the port's own number. One function reads it
// (`portsFor`, through `publishedPorts`), and the compose file, `cluster up`'s
// edge relay and `init --port` all read it there. A row that says nothing, or
// two bundle ports on one host port, is refused by name when cluster.toml is
// parsed.
//
// Run with:
//   node --test cli/test/cluster/host-ports.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { parse as parseYaml } from "yaml";

import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { checkableBundle, portsFor, publishedPorts } from "../../lib/cluster/connections.mjs";
import { edgePorts } from "../../lib/cluster/edge-relay.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const IMAGE = `example.test/web@sha256:${"0".repeat(64)}`;

/** The env a bundle of each kind is placed in here, unless a test gives another: compose's rows name one. */
const ENV = { compose: "compose", microvm: "local", kubernetes: "local" };

/**
 * A bundle `name` with port `http` 8080, exposed `expose`, placed `kind` in
 * `env`, with a ports row for `http` when `row` sets anything.
 */
function bundle(name, { kind = "compose", env = ENV[kind], expose = "edge", row = "", number = 8080, extraPorts = "" } = {}) {
  return `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "${IMAGE}"
${kind === "microvm" ? 'executionMode = "microvm"' : ""}

[[bundles.ports]]
name = "http"
port = ${number}
appProtocol = "art.http"
expose = "${expose}"
${extraPorts}
[[bundles.placements]]
env = "${env}"
kind = "${kind}"
${kind === "kubernetes" ? `manifest = "${name}.yaml"` : ""}
${row === "" ? "" : `\n[[bundles.placements.ports]]\nname = "http"\n${row}\n`}`;
}

const cluster = (...bundles) => `[metadata]\nname = "shop"\nversion = "0.1.0"\n${bundles.join("")}`;
const published = (c, env = "compose") => publishedPorts(c.bundles.map(checkableBundle), env);

// ── What a placement row may say ─────────────────────────────────────────

for (const kind of ["compose", "microvm"]) {
  test(`a ${kind} placement publishes an edge port at the hostPort its row names, and the bundle listens on its own`, async () => {
    const c = await parseTomlToCluster(cluster(bundle("web", { kind, row: "hostPort = 18080" })));
    const [http] = portsFor(checkableBundle(c.bundles[0]), ENV[kind]);
    // Peers dial the number it listens on: nothing sits in front of it.
    assert.deepEqual([http.port, http.listen, http.hostPort], [8080, 8080, 18080]);
    assert.deepEqual(published(c, ENV[kind]), [{ bundle: "web", name: "http", listen: 8080, hostPort: 18080, appProtocol: "art.http" }]);
    // Where the bundle has no placement, nothing is published.
    assert.deepEqual(published(c, "prod"), []);
    // The row survives cluster-to-toml and back.
    assert.deepEqual(published(await parseTomlToCluster(clusterToToml(c)), ENV[kind]), published(c, ENV[kind]));
  });
}

test("with no hostPort, an edge port is published on its own number", async () => {
  assert.deepEqual(published(await parseTomlToCluster(cluster(bundle("web")))).map((p) => p.hostPort), [8080]);
});

test("a cluster or none port, and a port of a forwarded placement, is published on no host port", async () => {
  for (const expose of ["cluster", "none"]) {
    const c = await parseTomlToCluster(cluster(bundle("web", { expose })));
    assert.equal(portsFor(checkableBundle(c.bundles[0]), "compose")[0].hostPort, 0, expose);
    assert.deepEqual(published(c), [], expose);
  }
  const k8s = await parseTomlToCluster(cluster(bundle("web", { kind: "kubernetes" })));
  assert.equal(portsFor(checkableBundle(k8s.bundles[0]), "local")[0].hostPort, 0);
  assert.deepEqual(published(k8s, "local"), []);
});

const SOCKET = '\n[[bundles.ports]]\nname = "rpc"\nsocket = "/run/t/web/s.sock"\nappProtocol = "art.http"\nexpose = "cluster"\n';
const refusals = [
  ["a hostPort on a forwarded placement", bundle("web", { kind: "kubernetes", row: "hostPort = 18080" }),
    /bundle "web" placement env "local": kind "kubernetes" publishes nothing on a host port, so it takes no hostPort\. hostPort is the port on the host that compose, or `cluster up` for a microVM, publishes an edge port on \(ADR-0069 §2\)/],
  ["a dialled number on a constructed placement", bundle("web", { row: "port = 80" }),
    /kind "compose" is constructed by cloister, and nothing sits in front of the workload[\s\S]*Its ports row sets only hostPort/],
  ["an expose on a constructed placement", bundle("web", { kind: "microvm", row: 'expose = "cluster"' }),
    /kind "microvm" is constructed by cloister, and nothing sits in front of the workload[\s\S]*Its ports row sets only hostPort/],
  ["a hostPort for a port that is not edge", bundle("web", { expose: "cluster", row: "hostPort = 18080" }),
    /bundle "web" placement env "compose": port "http" has expose = "cluster", so nothing publishes it on the host and a hostPort says nothing\. Only an edge port is published \(ADR-0069 §2\)/],
  ["a hostPort for a unix socket", `${bundle("web", { extraPorts: SOCKET })}\n[[bundles.placements.ports]]\nname = "rpc"\nhostPort = 18080\n`,
    /port "rpc" has expose = "cluster", so nothing publishes it on the host and a hostPort says nothing/],
  ["a hostPort that is not a port number", bundle("web", { row: "hostPort = 70000" }),
    /port "http" is published on host port 70000, which is not a port number \(1-65535\)/],
  ["a row that says nothing", bundle("web", { row: "hostPort = 0" }),
    /ports row for "http" sets none of port, expose and hostPort, so it says nothing/],
];
for (const [label, declared, pattern] of refusals) {
  test(`cluster.toml refuses by name: ${label}`, async () => {
    await assert.rejects(parseTomlToCluster(cluster(declared)), pattern);
  });
}

test("two bundle ports on one host port are refused by name, wherever the number comes from", async () => {
  // Two edge ports on one number.
  await assert.rejects(
    parseTomlToCluster(cluster(bundle("web"), bundle("api"))),
    /env "compose": host port 127\.0\.0\.1:8080 is wanted by both web\.http and api\.http \(expose = "edge"\); one host port publishes one bundle port\. Give one of them a hostPort in its placement's ports row \(ADR-0069 §2\)/,
  );
  // A hostPort moved onto another's number, across placements on one host.
  await assert.rejects(
    parseTomlToCluster(cluster(bundle("web"), bundle("api", { kind: "microvm", env: "compose", number: 9000, row: "hostPort = 8080" }))),
    /host port 127\.0\.0\.1:8080 is wanted by both web\.http and api\.http/,
  );
  // A hostPort moves one off the other's number.
  const moved = await parseTomlToCluster(cluster(bundle("web"), bundle("api", { row: "hostPort = 8081" })));
  assert.deepEqual(published(moved).map((p) => `${p.bundle}.${p.name}=${p.hostPort}`), ["web.http=8080", "api.http=8081"]);
});

test("bundles with no placement rows share the compose environment's host ports", async () => {
  const unplaced = (name) => bundle(name).replace(/\n\[\[bundles\.placements\]\][\s\S]*$/, "\n");
  await assert.rejects(parseTomlToCluster(cluster(unplaced("web"), unplaced("api"))), /env "compose": host port 127\.0\.0\.1:8080 is wanted by both web\.http and api\.http/);
});

// ── Where it is read ─────────────────────────────────────────────────────

test("the compose file publishes the port on its hostPort, and the container keeps its own", async () => {
  const c = await parseTomlToCluster(cluster(bundle("web", { row: "hostPort = 18080" })));
  const compose = parseYaml(emitCompose(c, new Map(), { warn: () => {} }));
  assert.deepEqual(compose.services.web.ports, ["127.0.0.1:18080:8080"]);
});

test("cluster up relays the port from its hostPort to the bundle's own socket", async () => {
  const c = await parseTomlToCluster(cluster(bundle("web", { kind: "microvm", row: "hostPort = 18080" })));
  assert.deepEqual(edgePorts(c, ["web"], "/c", "local"), [
    { bundle: "web", name: "http", port: 18080, appProtocol: "art.http", socketPath: "/c/web.http.sock" },
  ]);
});
