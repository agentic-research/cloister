// SPDX-License-Identifier: AGPL-3.0-or-later
//
// gen/topology-docs.mjs renders docs/reference/bundle-topology.md from
// cluster.toml (ADR-0087). The page was written by hand and drifted from the
// cluster it described. These hold the committed page to the render, and the
// render to what the declaration says.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { clusterGraph, renderGraph } from "../../cli/lib/cluster/graph.mjs";
import { tomlSchema } from "../../cli/lib/cluster/toml-schema.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { fenced, PLACEMENT_FACTS, render, renderRepository, unwordedPlacementFields } from "../topology-docs.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PAGE = resolve(ROOT, "docs/reference/bundle-topology.md");

test("the committed page is what cluster.toml renders", async () => {
  assert.equal(
    readFileSync(PAGE, "utf8"),
    await renderRepository(),
    "docs/reference/bundle-topology.md is stale; regenerate it with `task topology:docs`",
  );
});

test("every bundle and every connection this repository's cluster.toml declares is on the page", async () => {
  const cluster = await parseTomlToCluster(readFileSync(resolve(ROOT, "cluster.toml"), "utf8"));
  const page = readFileSync(PAGE, "utf8");
  assert.ok(cluster.bundles.length > 0 && cluster.connections.length > 0, "the repository's cluster is read");
  for (const b of cluster.bundles) {
    assert.ok(page.includes(`| \`${b.name}\` | ${b.tier} |`), `bundle "${b.name}" has a row, with its tier`);
  }
  for (const c of cluster.connections) {
    assert.ok(page.includes(`connection "${c.name}"`), `connection "${c.name}" is on the page`);
  }
});

// A parsed cluster's shape, written as the graph's own tests write it.
function fixture() {
  return {
    bundles: [
      {
        name: "gateway",
        tier: "hypervisor",
        description: "The gateway",
        hypervisorRationale: "Mediates every call.\nOne per cluster.",
        workerdServiceName: "edge",
        kind: { external: { executionMode: "process" } },
        ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "edge", socket: "" }],
        placements: [],
      },
      {
        name: "tool",
        tier: "cluster",
        description: "A tool | with a pipe",
        kind: { external: { executionMode: "microvm" } },
        ports: [{ name: "http", port: 7000, appProtocol: "art.http", expose: "cluster", socket: "" }],
        placements: [
          { env: "dev", kind: "microvm" },
          { env: "compose", kind: "compose" },
          {
            env: "prod",
            kind: "kubernetes",
            manifest: "k8s/tool.yaml",
            name: "tool-prod",
            ports: [{ name: "http", port: 80, expose: "edge" }],
          },
        ],
      },
    ],
    connections: [
      { from: "gateway", name: "tool", appProtocol: "art.http", targets: [{ env: "compose", bundle: "tool", port: "http" }] },
    ],
  };
}

test("a bundle's row states its tier, its kind, its ports and its description, as declared", () => {
  const page = render(fixture());
  assert.ok(page.includes(
    "| `gateway` | hypervisor | `external`, runs workerd; its own Worker is `edge` | `http`: TCP 8080, `art.http`, exposed `edge` | The gateway |",
  ));
  // GitHub splits a row on every `|`.
  assert.ok(page.includes("| A tool \\| with a pipe |"));
  assert.ok(page.includes("- **`gateway`**: Mediates every call.\n  One per cluster."), "a rationale's lines stay in its item");
  assert.ok(!page.includes("- **`tool`**"), "a cluster-tier bundle states no hypervisor rationale");
});

test("every field of the schema's PortSpec changes what a bundle's row says of a port that sets it", () => {
  const port = { name: "http", port: 8080, appProtocol: "art.http", expose: "edge", socket: "", loopbackOnly: true };
  const withPort = (fields) => {
    const cluster = fixture();
    cluster.connections = [];
    cluster.bundles[0].ports = [{ ...port, ...fields }];
    return render(cluster);
  };
  assert.ok(withPort({}).includes("| `http`: TCP 8080, `art.http`, exposed `edge`, served on loopback alone |"));
  const other = { name: "web", port: 9000, appProtocol: "art.http2", expose: "cluster", socket: "/run/s/web.sock", loopbackOnly: false };
  assert.deepEqual(Object.keys(tomlSchema().$defs.PortSpec.properties).sort(), Object.keys(other).sort(), "this test sets every field the schema declares, and no other");
  for (const [field, value] of Object.entries(other)) assert.notEqual(withPort({ [field]: value }), withPort({}), `a port's "${field}" is on the page`);
});

test("a Worker inside another bundle's workerd says whose, and runs where that bundle does (ADR-0089)", () => {
  const cluster = fixture();
  cluster.bundles.push({
    name: "probe",
    tier: "cluster",
    description: "A Worker the gateway hosts",
    workerdServiceName: "probe-worker",
    kind: { workerd: { entryPoint: "", host: "gateway", env: [] } },
    ports: [{ name: "fetch", port: 0, appProtocol: "art.http", expose: "cluster", socket: "" }],
    placements: [],
  });
  cluster.connections.push(
    { from: "gateway", name: "probe", appProtocol: "art.http", targets: [{ env: "compose", bundle: "probe", port: "fetch" }] },
  );
  const page = render(cluster);
  assert.ok(page.includes(
    "| `probe` | cluster | `workerd`, the Worker `probe-worker` inside `gateway` " +
    "| `fetch`: the Worker's default entrypoint, reached through a service binding, `art.http`, exposed `cluster` " +
    "| A Worker the gateway hosts |",
  ));
  assert.ok(page.includes(`- \`workerd\`: ${tomlSchema().$defs.WorkerdBundle.description} Here: \`probe\`.`));
  // It has no placement row of its own: each cell is its host's, and says so.
  const hostCell = "`compose` (no placement row)";
  assert.ok(page.includes(`| \`gateway\` | ${hostCell} | ${hostCell} | ${hostCell} |`));
  const inside = `inside \`gateway\`'s workerd: ${hostCell}`;
  assert.ok(page.includes(`| \`probe\` | ${inside} | ${inside} | ${inside} |`));
  // The edge between them is the graph's, as for any other.
  const printed = renderGraph(clusterGraph(cluster, "compose"));
  assert.match(printed, /probe/);
  assert.ok(page.includes("```text\n" + printed + "\n```\n"));
});

test("a line break in a table cell is refused, naming the bundle", () => {
  const cluster = fixture();
  cluster.bundles[1].description = "two\nlines";
  assert.throws(() => render(cluster), /the description of "tool" holds a line break/);
});

test("the kinds and the tier are worded as the schema declares them, not by a list here", () => {
  const page = render(fixture());
  const schema = tomlSchema();
  assert.ok(page.includes(`- \`external\`: ${schema.$defs.ExternalBundle.description} Here: \`gateway\`, \`tool\`.`));
  assert.ok(page.includes(`- \`workerd\`: ${schema.$defs.WorkerdBundle.description} No bundle here is one.`));
  assert.ok(page.includes(`A bundle's tier: ${schema.$defs.Bundle.properties.tier.description}`));

  // A kind the schema gains is on the page without a change here.
  const grown = structuredClone(schema);
  grown.$defs.Bundle.properties.kind.enum.push("probe");
  grown.$defs.Bundle.properties.probe = { $ref: "#/$defs/ProbeBundle" };
  grown.$defs.ProbeBundle = { description: "A kind only this test declares." };
  assert.ok(render(fixture(), grown).includes("- `probe`: A kind only this test declares. No bundle here is one."));
});

test("each environment cluster.toml names is a column, and every placement row is stated in full", () => {
  const page = render(fixture());
  assert.ok(page.includes("| Bundle | `compose` | `dev` | `prod` |"));
  assert.ok(page.includes(
    "| `tool` | `compose` | `microvm` " +
    "| `kubernetes`, named `tool-prod` there, manifest `k8s/tool.yaml`, port `http` dialled on 80 and exposed `edge` |",
  ));
  assert.ok(
    page.includes("| `gateway` | `compose` (no placement row) | `compose` (no placement row) | `compose` (no placement row) |"),
    "a bundle with no row is placed as the graph reads it, and says it has no row",
  );
});

// One row that sets every field of PlacementSpec, each to a value no other
// field holds, so a field the cell leaves out is seen.
const FULL_ROW = Object.freeze({
  env: "prod",
  kind: "kubernetes",
  manifest: "k8s/tool.yaml",
  extraManifests: ["k8s/tool-config.yaml", "k8s/tool-secret.yaml"],
  name: "tool-prod",
  container: "serve",
  ports: [{ name: "http", port: 80, expose: "edge" }, { name: "admin", port: 0, expose: "cluster" }],
  secrets: [
    { variable: "TOKEN", secret: "tool-token-prod", secretKey: "" },
    { variable: "KEY", secret: "", secretKey: "3" },
    { variable: "BOTH", secret: "both-prod", secretKey: "latest" },
  ],
});

function withRow(row) {
  const cluster = fixture();
  cluster.bundles[1].placements = [row];
  return render(cluster);
}

test("a placement row's cell states every field the row sets", () => {
  // The fixture's connection targets env "compose", where this bundle has no row.
  assert.ok(withRow(FULL_ROW).includes(
    "| `tool` | not placed | `kubernetes`, named `tool-prod` there, manifest `k8s/tool.yaml`, " +
    "extra manifests `k8s/tool-config.yaml` and `k8s/tool-secret.yaml`, its container is `serve`, " +
    "port `http` dialled on 80 and exposed `edge`, port `admin` exposed `cluster`, " +
    "`TOKEN` reads secret `tool-token-prod`, `KEY` reads key `3`, `BOTH` reads secret `both-prod`, key `latest` |",
  ));
});

test("every field of the schema's PlacementSpec changes the cell of a row that sets it", () => {
  const fields = Object.keys(tomlSchema().$defs.PlacementSpec.properties);
  assert.deepEqual([...fields].sort(), Object.keys(FULL_ROW).sort(), "FULL_ROW sets every field the schema declares, and no other");
  assert.deepEqual(Object.keys(PLACEMENT_FACTS).sort(), [...fields].sort(), "PLACEMENT_FACTS words every field the schema declares, and no other");
  // `env` is the column, and `kind` is what a cell with no other fact still says.
  const unset = { manifest: "", extraManifests: [], name: "", container: "", ports: [], secrets: [] };
  for (const field of fields.filter((f) => f !== "env" && f !== "kind")) {
    assert.ok(Object.hasOwn(unset, field), `this test knows what an unset "${field}" is`);
    assert.notEqual(withRow({ ...FULL_ROW, [field]: unset[field] }), withRow(FULL_ROW), `a row's "${field}" is on the page`);
  }
  assert.notEqual(withRow({ ...FULL_ROW, kind: "knative" }), withRow(FULL_ROW), 'a row\'s "kind" is on the page');
});

test("a placement field the schema gains is worded before the page is built", () => {
  assert.deepEqual(unwordedPlacementFields(tomlSchema()), []);
  const grown = structuredClone(tomlSchema());
  grown.$defs.PlacementSpec.properties.region = { type: "string" };
  grown.$defs.PlacementSpec.properties.zone = { type: "string" };
  assert.deepEqual(unwordedPlacementFields(grown), ["region", "zone"]);
  assert.throws(
    () => render(fixture(), grown),
    /a placement row's "region", "zone" has no wording, so the page would show a row without it\. Add it to PLACEMENT_FACTS/,
  );
});

test("each environment a connection targets shows what `cloister cluster graph` prints, and no other does", () => {
  const cluster = fixture();
  const page = render(cluster);
  const printed = renderGraph(clusterGraph(cluster, "compose"));
  assert.ok(page.includes("### Env `compose`\n\n```sh\ncloister cluster graph --env compose\n```\n\n```text\n" + printed + "\n```\n"));
  assert.ok(!page.includes("### Env `dev`") && !page.includes("### Env `prod`"), "an environment no connection targets has no graph");
});

test("a cluster with no connection says so", () => {
  const cluster = fixture();
  cluster.connections = [];
  assert.ok(render(cluster).includes("`cluster.toml` declares no connection with a target."));
});

test("a fence is longer than any run of backticks in what it holds", () => {
  assert.deepEqual(fenced("text", "plain"), ["```text", "plain", "```"]);
  assert.deepEqual(fenced("text", "a ```` b"), ["`````text", "a ```` b", "`````"]);
});
