// SPDX-License-Identifier: AGPL-3.0-or-later
//
// State a bundle keeps across runs is a need it declares once, and every
// placement gives it or refuses by name (ADR-0078 §4, cli/lib/cluster/state.mjs,
// and compose's part in cli/lib/cluster/compose-state.mjs).
// Compose mounts it at /data, and Kubernetes a claim (manifest-state.test.mjs); a
// microvm or process plan refuses it until the host runtime can give a guest one;
// any other placement is refused when cluster.toml is parsed. Nothing gives a
// bundle state it did not declare.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { parse as parseToml } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { buildLaunchPlan } from "../../commands/runtime-plan.mjs";
import { STATE_PATH, STATE_PLACEMENTS, stateName, tenantStateName } from "../../lib/cluster/state.mjs";
import { PLACEMENT_KINDS } from "../../lib/cluster/connections.mjs";
import { claimState, composeStateMount, retiredBindProblem } from "../../lib/cluster/compose-state.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const bundle = ({ name = "store", state = "", extra = "", mode = "" } = {}) => `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"
${extra}

[bundles.external]
image = "${name}:1"
${mode === "" ? "" : `executionMode = "${mode}"\nentryPoint = "/usr/bin/${name}"`}
${mode === "process" ? 'executionModeRationale = "a fixture"' : ""}
${state === "" ? "" : `state = "${state}"`}
`;

const toml = (...bundles) => `
[metadata]
name = "state-fixture"
version = "0.0.1"
${bundles.join("\n")}
`;

test("the state is given at /data, which is where ley-line-open mounts a guest's", () => {
  assert.equal(STATE_PATH, "/data");
});

test("compose gives a declared state at /data, as a named volume of the state's name", async () => {
  const yaml = parseYaml(emitCompose(await parseTomlToCluster(toml(bundle({ state: "store-db" })))));
  assert.deepEqual(yaml.services.store.volumes, [`store-db:${STATE_PATH}`]);
  assert.deepEqual(yaml.volumes, { "store-db": { driver: "local" } });
  // A bundle that declares none is given none.
  const none = parseYaml(emitCompose(await parseTomlToCluster(toml(bundle()))));
  assert.equal(none.services.store.volumes, undefined);
  assert.equal(none.volumes, undefined);
});

test("the round trip keeps a declared state, and writes nothing for none", async () => {
  const declared = clusterToToml(await parseTomlToCluster(toml(bundle({ state: "store-db" }))));
  assert.match(declared, /^state = "store-db"$/m);
  const none = clusterToToml(await parseTomlToCluster(toml(bundle())));
  assert.doesNotMatch(none, /^state =/m);
});

test("a state's name is a DNS-1123 label, which every placement's name for it admits", async () => {
  for (const [state, problem] of [
    ["Store", /contains "S"/],
    ["store_db", /contains "_"/],
    ["-store", /starts or ends with a hyphen/],
    ["s".repeat(64), /is 64 characters \(at most 63\)/],
  ]) {
    await assert.rejects(
      parseTomlToCluster(toml(bundle({ state }))),
      (err) => {
        assert.match(err.message, new RegExp(`bundle "store": state ${JSON.stringify(state)} `));
        assert.match(err.message, problem);
        assert.match(err.message, /a compose volume, a microVM state namespace and a Kubernetes claim/);
        return true;
      },
    );
  }
});

test("two bundles naming one state are refused: two processes would write one store", async () => {
  await assert.rejects(
    parseTomlToCluster(toml(bundle({ name: "a", state: "shared" }), bundle({ name: "b", state: "shared" }))),
    /bundles "a" and "b" both declare state "shared": two processes would write one store at once/,
  );
});

test("a placement that does not give state refuses the declaration, by name", async () => {
  // Every placement kind that does not give state, so a new one is held too.
  const refusing = PLACEMENT_KINDS.filter((kind) => !STATE_PLACEMENTS.includes(kind));
  assert.deepEqual(refusing, ["knative", "cloudRun"]);
  for (const kind of refusing) {
    const placed = bundle({
      state: "store-db",
      extra: `\n[[bundles.placements]]\nenv = "prod"\nkind = "${kind}"\n`,
    });
    await assert.rejects(
      parseTomlToCluster(toml(placed)),
      new RegExp(`bundle "store" declares state = "store-db", and its "${kind}" placement for env "prod" does not give it one`),
    );
  }
});

test("a launch plan refuses a bundle that declares state, naming what it lacks", async () => {
  // The state refusal comes before anything the plan reads from the lock.
  const microvm = await parseTomlToCluster(toml(bundle({ state: "store-db", mode: "microvm" })));
  assert.throws(
    () => buildLaunchPlan(microvm, {}, { bundle: "store" }),
    /bundle "store" declares state = "store-db", which a microVM keeps across runs only through ley-line-open's guestState \(ley-line-open#600\)/,
  );
  const process = await parseTomlToCluster(toml(bundle({ state: "store-db", mode: "process" })));
  assert.throws(
    () => buildLaunchPlan(process, {}, { bundle: "store" }),
    /bundle "store" declares state = "store-db", and a process the host runtime starts is given no state at \/data/,
  );
  // A bundle that declares none is not refused for it: its plan goes on to
  // the lock, and is refused there for this fixture's empty one.
  const stateless = await parseTomlToCluster(toml(bundle({ mode: "microvm" })));
  assert.throws(
    () => buildLaunchPlan(stateless, {}, { bundle: "store" }),
    /^Error: bundle "store" runs image store:1, a local build: .* cluster\.lock\.toml records no build of it/,
  );
});

test("a tenant's state is <state>-<tenant>, held to the same rule", () => {
  const b = { name: "store", kind: { external: { state: "store-db" } } };
  assert.equal(tenantStateName(b, "alice"), "store-db-alice");
  assert.throws(
    () => tenantStateName(b, "a".repeat(60)),
    /bundle "store" keeps state "store-db" for each tenant, and tenant "a+"'s, "store-db-a+", is 69 characters \(at most 63\)/,
  );
  assert.throws(() => tenantStateName(b, "Alice"), /contains "A"/);
});

test("one state is kept by one service: a second is refused, the same one again is not", () => {
  const claims = new Map();
  claimState(claims, "store-db", "store");
  claimState(claims, "store-db", "store");
  assert.throws(
    () => claimState(claims, "store-db", "other"),
    /services "store" and "other" would both keep state "store-db": two processes would write one store at once/,
  );
});

test("compose keeps a state in its named volume, or under the bind root by its name", () => {
  const b = { name: "store", kind: { external: { state: "store-db" } } };
  const none = () => false;
  assert.equal(composeStateMount(b, null, "store", new Map(), ""), "store-db:/data");
  assert.equal(composeStateMount(b, null, "store", new Map(), "/srv/state", none), "/srv/state/store-db:/data");
  assert.equal(composeStateMount(b, { name: "alice" }, "store-alice", new Map(), ""), "store-db-alice:/data");
  assert.equal(composeStateMount({ name: "store", kind: { external: {} } }, null, "store", new Map(), ""), null, "no state, no mount");
});

test("a bind root holding the retired rule's directory and not the state's is refused, naming the mv", () => {
  const at = (...paths) => (p) => new Set(paths).has(p);
  const router = { name: "cloister-router", kind: { external: { state: "cloister-do" } } };
  // The retired rule kept the router's store in <root>/cloister-router.
  assert.match(
    retiredBindProblem(router, null, "cloister-do", "/srv", at("/srv/cloister-router")),
    /^bundle "cloister-router" keeps state "cloister-do", which CLOISTER_DO_BIND keeps at \/srv\/cloister-do, and \/srv\/cloister-router holds the store the retired rule gave it \(ADR-0078 §4\)\. Move it there \(mv \/srv\/cloister-router \/srv\/cloister-do\)/,
  );
  // Moved, or both present, or neither: nothing to say.
  assert.equal(retiredBindProblem(router, null, "cloister-do", "/srv", at("/srv/cloister-do")), null);
  assert.equal(retiredBindProblem(router, null, "cloister-do", "/srv", at("/srv/cloister-router", "/srv/cloister-do")), null);
  assert.equal(retiredBindProblem(router, null, "cloister-do", "/srv", at()), null);
  // A state named as the retired directory was is that directory.
  assert.equal(retiredBindProblem(router, null, "cloister-router", "/srv", at("/srv/cloister-router")), null);
  // The retired rule gave no other bundle a store of its own.
  const other = { name: "mache", kind: { external: { state: "mache-db" } } };
  assert.equal(retiredBindProblem(other, null, "mache-db", "/srv", at("/srv/mache")), null);
  // It gave each tenant's instance of a perTenant bundle <bundle>-<tenant>.
  const store = { name: "store", kind: { external: { state: "store-db" } } };
  assert.match(
    retiredBindProblem(store, "alice", "store-db-alice", "/srv", at("/srv/store-alice")),
    /^tenant "alice"'s instance of bundle "store" keeps state "store-db-alice"[\s\S]*\(mv \/srv\/store-alice \/srv\/store-db-alice\)/,
  );
});

test("stateName reads the declaration and nothing else", () => {
  assert.equal(stateName({ name: "cloister-router", kind: { external: {} } }), "", "a bundle's name gives it no state");
  assert.equal(stateName({ kind: { workerd: { entryPoint: "x" } } }), "");
  assert.equal(stateName({ kind: { external: { state: "s" } } }), "s");
});

// This repository's gateway keeps its Durable Object store where it kept it:
// the volume compose gave it by its name, now declared, at the path its image
// reads.
test("this repository's gateway declares the state it kept, and compose mounts it at /data", () => {
  for (const dir of [".", "recipes/agent-cluster", "recipes/multi-tenant-smoke", "recipes/oss-launch-minimal", "recipes/rosary-dev"]) {
    const declared = parseToml(readFileSync(resolve(ROOT, dir, "cluster.toml"), "utf8"));
    const router = declared.bundles.find((b) => b.name === "cloister-router");
    assert.equal(router?.external?.state, "cloister-do", `${dir}/cluster.toml: the gateway declares the volume it kept`);
    const compose = parseYaml(readFileSync(resolve(ROOT, dir, "cluster.compose.yaml"), "utf8"));
    assert.ok(compose.services["cloister-router"].volumes.includes(`cloister-do:${STATE_PATH}`), `${dir}/cluster.compose.yaml`);
    assert.ok(Object.hasOwn(compose.volumes, "cloister-do"), `${dir}/cluster.compose.yaml declares the volume`);
  }
});
