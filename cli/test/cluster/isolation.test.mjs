// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bundle declares of its isolation, held by the parser in every
// cluster.toml it reads (cli/lib/cluster/isolation.mjs; ADR-0025, amended
// 2026-12-28).

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { EXECUTION_MODES } from "../../lib/cluster/isolation.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

/** A bundle's tables: `fields` are its own rows, `external` those of its [bundles.external]. */
const bundle = (name, fields = "", external = "") => `
[[bundles]]
name = "${name}"
kind = "external"
${fields}

[bundles.external]
image = "${name}:1"
${external}
`;

const parse = (...bundles) => parseTomlToCluster(`[metadata]\nname = "isolation"\nversion = "0.0.1"\n${bundles.join("")}`);

const HYPERVISOR = 'tier = "hypervisor"';
const CLUSTER = 'tier = "cluster"';
const WHY_HYPERVISOR = (name) =>
  `bundle "${name}" is of the hypervisor tier, as a bundle that declares no tier is, and gives no hypervisorRationale. ` +
  'Write tier = "cluster" for a tool bundle, or say why this one mediates between the others, or to the outside (ADR-0011)';
const WHY_PROCESS = (name) =>
  `bundle "${name}" declares executionMode "process" and gives no executionModeRationale. Say what it needs that no guest ` +
  "placement gives it yet, and name the work that ends that (ADR-0062)";
const NO_MODE = (name, mode) =>
  `bundle "${name}" declares executionMode ${JSON.stringify(mode)}, which the host runtime does not implement. ` +
  'Write "microvm" or "process", or leave it out of a bundle the host runtime does not run (ADR-0048)';
const HOLDS = (name, held) =>
  `bundle "${name}" is of the cluster tier and lists credential bindings it may hold (${held}). A bundle of that tier ` +
  "holds none: the vault gives a request its credential on the way out (ADR-0013, ADR-0082). Remove holdsCredential";

for (const [what, declared, message] of [
  ["no tier, and no reason to be of the hypervisor's", bundle("a"), WHY_HYPERVISOR("a")],
  ["the hypervisor tier and no reason", bundle("a", HYPERVISOR), WHY_HYPERVISOR("a")],
  ["a reason for the hypervisor tier that is blank", bundle("a", `${HYPERVISOR}\nhypervisorRationale = " \\n"`), WHY_HYPERVISOR("a")],
  ["a credential, of the cluster tier", bundle("a", `${CLUSTER}\nholdsCredential = ["VAULT_STORE"]`), HOLDS("a", "VAULT_STORE")],
  ["two credentials, of the cluster tier", bundle("a", `${CLUSTER}\nholdsCredential = ["VAULT_STORE", "KEK_HELPER"]`), HOLDS("a", "VAULT_STORE, KEK_HELPER")],
  ["a mode that differs by its case", bundle("a", CLUSTER, 'executionMode = "microVM"'), NO_MODE("a", "microVM")],
  ["a mode the host runtime does not have", bundle("a", CLUSTER, 'executionMode = "gvisor"\nexecutionModeRationale = "a reason"'), NO_MODE("a", "gvisor")],
  ["that it runs as a process, and no reason", bundle("a", CLUSTER, 'executionMode = "process"'), WHY_PROCESS("a")],
  ["a reason to run as a process that is blank", bundle("a", CLUSTER, 'executionMode = "process"\nexecutionModeRationale = "\\t "'), WHY_PROCESS("a")],
]) {
  test(`a bundle that declares ${what} is refused by name`, async () => {
    await assert.rejects(parse(bundle("other", CLUSTER), declared), { message });
  });
}

test("every such bundle is named at once, with all it is to change", async () => {
  await assert.rejects(
    parse(bundle("a", HYPERVISOR, 'executionMode = "vm"'), bundle("b", CLUSTER), bundle("c", `${CLUSTER}\nholdsCredential = ["K"]`, 'executionMode = "process"')),
    { message: [WHY_HYPERVISOR("a"), NO_MODE("a", "vm"), HOLDS("c", "K"), WHY_PROCESS("c")].join("\n") },
  );
});

test("a bundle that says what its tier and its mode ask is read as written, and one the host runtime does not run declares no mode", async () => {
  assert.deepEqual(EXECUTION_MODES, ["microvm", "process"]);
  const { bundles } = await parse(
    bundle("mediator", `${HYPERVISOR}\nhypervisorRationale = "holds the key"\nholdsCredential = ["VAULT_STORE"]`, 'executionMode = "process"\nexecutionModeRationale = "until the broker"'),
    bundle("guest", CLUSTER, 'executionMode = "microvm"\nentryPoint = "/usr/bin/guest"'),
    bundle("placed", CLUSTER),
  );
  assert.deepEqual(bundles.map((b) => [b.name, b.tier, b.holdsCredential, b.kind.external.executionMode]), [
    ["mediator", "hypervisor", ["VAULT_STORE"], "process"],
    ["guest", "cluster", [], "microvm"],
    ["placed", "cluster", [], ""],
  ]);
});

test("a bundle with no name is refused by its place in the file", async () => {
  for (const name of ['name = ""\n', ""]) {
    await assert.rejects(
      parse(bundle("a", CLUSTER), `\n[[bundles]]\n${name}kind = "external"\n${CLUSTER}\n\n[bundles.external]\nimage = "x:1"\n`),
      /^Error: bundles\[1\]\.name is required and must be non-empty/,
    );
  }
});
