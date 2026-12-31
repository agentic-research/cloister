// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A cluster.toml writes no confinement grant (ADR-0078 §9): a bundle declares
// what it needs. `[bundles.confinement]` is refused wherever the bundle runs,
// and the refusal says what to write in place of each grant it holds
// (cli/lib/cluster/withheld-fields.mjs). What a launch plan grants is held by
// cli/test/runtime/emit-host-launch-plan.test.mjs.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { NO_GRANT } from "../../lib/cluster/isolation.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { planFromToml } from "../fixtures/launch-plan.mjs";

const HEAD = '[metadata]\nname = "confinement-fixture"\nversion = "0.0.1"\n';
const tool = (lines) => `${HEAD}
[[bundles]]
name = "tool"
kind = "external"
tier = "cluster"

[bundles.external]
image = "ghcr.io/example/tool:1"
entryPoint = "/usr/bin/tool"
${lines}
`;

/** The bundle, placed each way one can be. */
const PLACED = {
  "in a microVM": tool('executionMode = "microvm"'),
  "as a process": tool('executionMode = "process"\nexecutionModeRationale = "a fixture"'),
  ...Object.fromEntries(["compose", "kubernetes", "knative", "cloudRun"].map((kind) => [
    `by ${kind}`,
    tool(`\n[[bundles.placements]]\nenv = "compose"\nkind = "${kind}"`),
  ])),
  "inside another's workerd": `${HEAD}
[[bundles]]
name = "edge"
kind = "external"
tier = "cluster"
workerdServiceName = "edge"

[bundles.external]
image = "ghcr.io/example/edge:1"

[[bundles]]
name = "tool"
kind = "workerd"
tier = "cluster"
workerdServiceName = "tool"

[bundles.workerd]
host = "edge"
`,
};

/** Each grant as a file would write it, and what is written in its place. */
const GRANTS = {
  fs: ['[[bundles.confinement.fs.allow]]\npath = "/private/tree"\nmode = "rw"', /In place of fs, set workspace, .* or state, .* in \[bundles\.external\]\./],
  network: ['[bundles.confinement.network]\nallowHosts = ["api.private.example"]', /In place of network, write a \[\[connections\]\] row for each port it dials, and set outside = "any" in \[bundles\.external\] if it calls hosts outside the cluster\./],
  port: ["[bundles.confinement.port]\nbind = 7532", /In place of port, write a \[\[bundles\.ports\]\] row for each port it listens on\./],
  credentialSource: ['[bundles.confinement]\ncredentialSource = "keychain://private/item"', /In place of credentialSource, write an env row that names a secret\./],
  unixSocket: ['[[bundles.confinement.unixSocket.allow]]\npath = "/tmp/x.sock"\nmode = "bind"', /In place of unixSocket, write the \[\[bundles\.ports\]\] and \[\[connections\]\] rows its sockets are for, which `cloister runtime plan` derives each grant from\./],
};

const refusalOf = async (toml) => {
  try {
    await parseTomlToCluster(toml);
  } catch (error) {
    return error.message;
  }
  return assert.fail(`taken: ${toml}`);
};

for (const [where, toml] of Object.entries(PLACED)) {
  test(`a bundle that runs ${where} is refused each grant, and told what to write in its place`, async () => {
    await parseTomlToCluster(toml);
    for (const [grant, [table, instead]] of Object.entries(GRANTS)) {
      const said = await refusalOf(`${toml}\n${table}\n`);
      assert.match(said, /^bundle "tool" declares \[bundles\.confinement\], which is retired: no placement applied it\. A bundle declares what it needs, and each placement gives it that or refuses it \(ADR-0078 §9\)\. /);
      assert.match(said, instead);
      assert.match(said, /\. Remove \[bundles\.confinement\]$/);
      assert.equal(said.split("In place of ").length, 2, `${grant} alone is spoken of: ${said}`);
    }
  });
}

test("a table that writes several is told of each, once and in one refusal", async () => {
  const said = await refusalOf(`${PLACED["by compose"]}\n${GRANTS.port[0]}\n\n${GRANTS.fs[0]}\n`);
  assert.deepEqual([...said.matchAll(/In place of (\w+)/g)].map(([, grant]) => grant), ["fs", "port"]);
});

test("a table that writes no grant is refused all the same", async () => {
  for (const table of ["[bundles.confinement]", "[bundles.confinement]\nanything = 1"]) {
    const said = await refusalOf(`${PLACED["by compose"]}\n${table}\n`);
    assert.match(said, /which is retired: no placement applied it\./, table);
    assert.doesNotMatch(said, /In place of /, table);
  }
  const text = tool('executionMode = "microvm"').replace('tier = "cluster"', 'tier = "cluster"\nconfinement = "none"');
  assert.match(await refusalOf(text), /^bundle "tool" declares \[bundles\.confinement\], which is retired/);
});

test("a refusal repeats nothing a grant holds", async () => {
  for (const [grant, [table]] of Object.entries(GRANTS)) {
    assert.doesNotMatch(await refusalOf(`${PLACED["by compose"]}\n${table}\n`), /private|x\.sock/, grant);
  }
});

test("`cloister runtime plan` refuses the table as the build does", async () => {
  const toml = `${PLACED["in a microVM"]}\n${GRANTS.port[0]}\n`;
  await assert.rejects(planFromToml(toml, {}, { bundle: "tool", workspace: "/w" }), { message: await refusalOf(toml) });
});

test("each bundle has the confinement that grants nothing, which is not written back", async () => {
  assert.deepEqual(NO_GRANT, { fs: { allow: [] }, network: { allowHosts: [] }, port: { bind: 0, address: "" }, credentialSource: "" });
  for (const [where, toml] of Object.entries(PLACED)) {
    const cluster = await parseTomlToCluster(toml);
    for (const bundle of cluster.bundles) assert.deepEqual(bundle.confinement, NO_GRANT, where);
    assert.doesNotMatch(clusterToToml(cluster), /\[+bundles\.confinement|credentialSource/, where);
  }
});

test("an input that requires cloister/confinement/v1 is refused: cloister gives it wherever a bundle runs, or not at all", async () => {
  const requiring = (capability) => `${HEAD}\n[inputs.probe]\nref = "github://example/probe/server.json@v1"\nrequires = ["${capability}"]\n`;
  await parseTomlToCluster(requiring("cloister/credential-isolation/v1"));
  assert.match(await refusalOf(requiring("cloister/confinement/v1")), /^capability lattice does not resolve \(unsatisfied\): .*cloister\/confinement\/v1/);
});
