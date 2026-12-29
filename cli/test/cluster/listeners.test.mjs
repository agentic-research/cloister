// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A [[bundles.ports]] row says where a bundle listens, and nothing else does
// (ADR-0075 §22): what the parser says of each httpPort and ipcSocket a
// cluster.toml still writes.
//
// Run with:
//   node --test cli/test/cluster/listeners.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

/** A bundle with `external` in its [bundles.external], and a port row for each of `ports`. */
const bundle = (name, external = "", ports = []) => `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "${name}:test"
${external}
${ports.map((port) => `\n[[bundles.ports]]\n${port}\nappProtocol = "art.http"\nexpose = "cluster"\n`).join("")}`;
const clusterToml = (...parts) => `[metadata]\nname = "listeners"\nversion = "0.1.0"\n${parts.join("")}`;

const RETIRED = "a [[bundles.ports]] row says where a bundle listens (ADR-0075 §22).";
const HTTP = 'name = "http"\nport = 8080';
const ADMIN = 'name = "admin"\nport = 8081';
const RPC = 'name = "rpc"\nsocket = "/run/web/web.sock"';

test("each httpPort and ipcSocket is refused with what to do about it: the row that states it, the row to declare, or that it names no listener", async () => {
  await assert.rejects(
    parseTomlToCluster(clusterToml(
      // The paths are one once they are normalised, as two ports' are.
      bundle("web", 'httpPort = 8080\nipcSocket = "/run/web//web.sock"', [ADMIN, HTTP, RPC]),
      bundle("written-as-rows", "", [HTTP]),
      bundle("store", 'ipcSocket = "/run/store/s.sock"', [HTTP]),
      bundle("other", "httpPort = 7000", [ADMIN, RPC]),
      bundle("idle", 'httpPort = 0\nipcSocket = ""'),
    )),
    new Error([
      `cluster.toml sets ipcSocket and httpPort, which are retired: ${RETIRED}`,
      '  bundle "web": remove ipcSocket = "/run/web//web.sock", which its port "rpc" states',
      '  bundle "web": remove httpPort = 8080, which its port "http" states',
      '  bundle "store": declare a [[bundles.ports]] row with socket = "/run/store/s.sock", a name, the appProtocol spoken there and who may reach it (expose), and remove ipcSocket = "/run/store/s.sock"',
      '  bundle "other": declare a [[bundles.ports]] row with port = 7000, a name, the appProtocol spoken there and who may reach it (expose), and remove httpPort = 7000',
      '  bundle "idle": remove ipcSocket = ""',
      '  bundle "idle": remove httpPort = 0',
    ].join("\n")),
  );
  // The rows a file has already are taken once the fields are gone.
  const { bundles: [web] } = await parseTomlToCluster(clusterToml(bundle("web", "", [HTTP, RPC])));
  assert.deepEqual(web.ports.map(({ name, port, socket }) => [name, port, socket]), [["http", 8080, ""], ["rpc", 0, "/run/web/web.sock"]]);
});

const WIRE = '\n[[wires]]\nfrom = "api"\nto = "web"\nbinding = "WEB_URL"\ntransport = "http"\n';

test("all a file writes that it may not is said at once: the listener a wire reached, the wire, and a misspelt key", async () => {
  await assert.rejects(
    parseTomlToCluster(clusterToml(bundle("api"), bundle("web", "httpPort = 8080\nimgae = \"web:2\"", [HTTP]), WIRE)),
    new Error(`cluster.toml sets httpPort, which is retired: ${RETIRED}
  bundle "web": remove httpPort = 8080, which its port "http" states
cluster.toml declares [[wires]], which are retired: every edge is a [[connections]] row, and the name a wire's source read is an env row bound to it (ADR-0075 §9).
  [[wires]] row 0 (WEB_URL: api → web) is written as:
      [[connections]]
      from = "api"
      name = "web-url"
      appProtocol = "art.http"
      [[connections.targets]]
      env = "compose"
      bundle = "web"
      port = "http"
    and, in bundle "api"'s [bundles.external]:
      [[bundles.external.env]]
      name = "WEB_URL"
      connection = "web-url"
cluster.toml declares "bundles[1].external.imgae", which the cluster.toml schema does not define (schema/cluster.toml.schema.json); refusing rather than dropping it`),
  );
});

test("the port a wire's connection is to is the one its target's httpPort or ipcSocket names, or, where the target writes neither, its one port", async () => {
  const NONE = "<the port's name>";
  const TO_DECLARE = (field, row) => `"web" declares no [[bundles.ports]] row for its ${field}: declare one, with ${row}, expose = "cluster" and the appProtocol it speaks`;
  const cases = [
    // A wire carried over HTTP and one over a socket were told apart by what
    // the target wrote: its socket, or else its number.
    ['ipcSocket = "/run/web/web.sock"\nhttpPort = 8080', [HTTP, RPC], "rpc", null],
    ["httpPort = 8080", [ADMIN, HTTP, RPC], "http", null],
    ["httpPort = 7000", [HTTP], NONE, TO_DECLARE("httpPort = 7000", "port = 7000")],
    ['ipcSocket = "/run/web/o.sock"', [RPC], NONE, TO_DECLARE('ipcSocket = "/run/web/o.sock"', 'socket = "/run/web/o.sock"')],
    ["", [ADMIN], "admin", null],
    ['ipcSocket = ""\nhttpPort = 0', [RPC], "rpc", null],
    ["", [], NONE, '"web" declares no [[bundles.ports]] row: declare the one it serves'],
    ["", [HTTP, RPC], NONE, '"web" declares several ports: name the one the wire reached'],
  ];
  for (const [external, ports, port, said] of cases) {
    const refused = await parseTomlToCluster(clusterToml(bundle("api"), bundle("web", external, ports), WIRE)).then(() => null, (error) => error);
    const lines = refused.message.split("\n");
    const at = lines.indexOf("  [[wires]] row 0 (WEB_URL: api → web) is written as:");
    assert.ok(at > 0, refused.message);
    const row = lines.indexOf("      [[connections]]");
    assert.deepEqual(lines.slice(at + 1, row).map((line) => line.trim()), said === null ? [] : [said], refused.message);
    assert.ok(lines.includes(`      port = ${JSON.stringify(port)}`), refused.message);
  }
});
