// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a bundle starts with is declared once, as `entryPoint` and `args`, and
// every placement lowers it the same way (`startOf`, connections.mjs):
// entryPoint replaces the image's entrypoint, and the image's own arguments
// are then not passed; args follow it, or, with no entryPoint, replace the
// image's arguments. Compose dropped entryPoint until this test, so one
// declaration started one process under compose and another under
// Kubernetes or in a microVM.
//
// An argument may name where one of the bundle's ports listens, and each
// placement writes the address it gives that port (ADR-0078 §5).

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseAllDocuments } from "yaml";

import { checkableBundle, parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { knativeWorkload, kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { COMPOSE_ENV, addressTokens, listenAddresses, startOf } from "../../lib/cluster/connections.mjs";
import { buildLaunchPlan } from "../../commands/runtime-plan.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** A cluster of one bundle, "tool", started as `start` declares it (its env rows too), and placed as `placement` says. */
function toml({ entryPoint, args, env = [] }, { mode = "process", placement = "" } = {}) {
  return `
[metadata]
name = "start-fixture"
version = "0.0.1"

[[bundles]]
name = "tool"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/tool:1"
${entryPoint === undefined ? "" : `entryPoint = ${JSON.stringify(entryPoint)}`}
args = ${JSON.stringify(args)}
executionMode = "${mode}"
${mode === "process" ? 'executionModeRationale = "a fixture (cloister-ca2582)"' : ""}
${env.map((row) => `\n[[bundles.external.env]]\n${Object.entries(row).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join("\n")}\n`).join("")}
[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"
${placement}
`;
}
const placed = (kind) => `
[[bundles.placements]]
env = "local"
kind = "${kind}"
manifest = "tool.yaml"
`;

// Each placement's start, read back as the command and arguments it writes.
const PLACEMENTS = {
  compose: async (start) => {
    const service = parseYaml(emitCompose(await parseTomlToCluster(toml(start)))).services.tool;
    return { command: service.entrypoint ?? [], args: service.command ?? [] };
  },
  kubernetes: (start) => lowered(start, "kubernetes", kubernetesWorkload),
  knative: (start) => lowered(start, "knative", knativeWorkload),
  microvm: async (start) => {
    const plan = buildLaunchPlan(await parseTomlToCluster(toml(start, { mode: "microvm" })), LOCK, PLAN_OPTIONS);
    return { command: [plan.artifact.entrypoint], args: plan.artifact.args };
  },
};
async function lowered(start, kind, workload) {
  const cluster = await parseTomlToCluster(toml(start, { placement: placed(kind) }));
  const yaml = workload(cluster.bundles[0], { bundles: cluster.bundles.map(checkableBundle), connections: [], env: "local", declared: cluster });
  const objects = parseAllDocuments(yaml).map((d) => d.toJS());
  const spec = objects.map((o) => o.spec?.template?.spec).find(Boolean);
  const [container] = spec.containers;
  return { command: container.command ?? [], args: container.args ?? [] };
}
// The bundle runs `example.com/tool:1`, so its pin is the [[images]] row for
// it (ADR-0083, amended 2026-12-09).
const LOCK = {
  images: [{
      ref: "example.com/tool:1",
      digest: `sha256:${"8".repeat(64)}`,
      rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"9".repeat(64)}`, image: `sha256:${"8".repeat(64)}` }],
    }],
};
const PLAN_OPTIONS = {
  bundle: "tool", workspace: "/w", controlSocket: "/tmp/tool.sock",
  rootfsInCas: () => ({ present: true, casRoot: "/cas" }),
  guestPlatform: () => "linux/arm64",
  platformAdmits: tableAdmits({ "linux/arm64": { admitted: ["linux/arm64"], overlapping: ["linux/arm64"] } }),
};

test("a bundle's start is one declaration: every placement writes its entryPoint as the command and its args after it", async () => {
  for (const start of [
    { entryPoint: "/usr/bin/tool", args: ["serve", "--port", "8080"] },
    // A command alone: no placement passes the image's own arguments.
    { entryPoint: "/usr/bin/tool", args: [] },
  ]) {
    const expected = startOf(start);
    assert.deepEqual(expected.command, ["/usr/bin/tool"]);
    for (const [name, lower] of Object.entries(PLACEMENTS)) {
      assert.deepEqual(await lower(start), expected, `${name}: ${JSON.stringify(start)}`);
    }
  }
});

test("without an entryPoint the image's entrypoint runs, given the args in place of its own, wherever the placement can run it", async () => {
  const start = { args: ["serve"] };
  assert.deepEqual(startOf(start), { command: [], args: ["serve"] });
  for (const name of ["compose", "kubernetes", "knative"]) {
    assert.deepEqual(await PLACEMENTS[name](start), startOf(start), name);
  }
  // A microVM is started at a path, never at a name the image resolves.
  await assert.rejects(PLACEMENTS.microvm(start), /requires an absolute external\.entryPoint/);
});

test("an argument that names a port's address is written as each placement gives it: every address where peers reach the port over the placement's network, the guest's loopback in a microVM", async () => {
  const token = (form) => "${CLOISTER_" + form + "_http}";
  const start = { entryPoint: "/usr/bin/tool", args: ["serve", "--listen", token("ADDR"), `--bind=${token("HOST")}:${token("PORT")}`] };
  const written = (host) => ({ command: ["/usr/bin/tool"], args: ["serve", "--listen", `${host}:8080`, `--bind=${host}:8080`] });
  // The fixture's compose bundle declares no placement, so it runs on a
  // network of its own, and the others are placed in env "local".
  const given = { compose: "0.0.0.0", kubernetes: "0.0.0.0", knative: "0.0.0.0", microvm: "127.0.0.1" };
  for (const [name, lower] of Object.entries(PLACEMENTS)) {
    assert.deepEqual(await lower(start), written(given[name]), name);
  }
});

// A process takes each argument and variable as a C string, which a NUL ends,
// and a variable as NAME=VALUE. What no process can be given is refused where
// it is declared, so every placement refuses it alike, and the message names
// the bundle and the field, never the value. Only the microVM plan used to
// refuse these, and the others started the process with something else or
// failed when the container was made.
test("what no process can be given is refused where it is declared, for every placement, never by value", async () => {
  const secret = "s3cret-value";
  const start = (fields) => ({ entryPoint: "/usr/bin/tool", args: [], ...fields });
  const cases = [
    ["a NUL in entryPoint", start({ entryPoint: `/usr/bin/${secret}\u0000x` }), /^bundle "tool" entryPoint holds a NUL character, which no placement can give/],
    ["a NUL in an argument", start({ args: ["serve", `${secret}\u0000x`] }), /^bundle "tool" args\[1\] holds a NUL character, which no placement can give/],
    ["an env row with no name", start({ env: [{ value: secret }] }), /^bundle "tool" env row 0 has no name/],
    ["an env name with =", start({ env: [{ name: "A=B", value: secret }] }), /^bundle "tool" env "A=B": a name cannot hold "="/],
    ["a NUL in an env name", start({ env: [{ name: "A\u0000B", value: secret }] }), /^bundle "tool" env "A\\u0000B" name holds a NUL character/],
    ["a NUL in an env value", start({ env: [{ name: "GREETING", value: `${secret}\u0000x` }] }), /^bundle "tool" env "GREETING" value holds a NUL character/],
    ["an env name declared twice", start({ env: [{ name: "DUP", value: secret }, { name: "DUP", value: "b" }] }), /^bundle "tool" env "DUP" is declared more than once/],
  ];
  for (const [label, declared, pattern] of cases) {
    for (const [name, lower] of Object.entries(PLACEMENTS)) {
      await assert.rejects(lower(declared), (err) => {
        assert.match(err.message, pattern, `${label}, ${name}`);
        assert.ok(!err.message.includes(secret), `${label}, ${name}: the message holds the value`);
        return true;
      }, `${label}, ${name}`);
    }
  }
  // Any other character is given as written: these lower on every placement.
  const given = start({ args: ["two\nlines", "tab\there", "a=b", ""], env: [{ name: "LEVEL", value: "x=y\n\u0007" }] });
  for (const [name, lower] of Object.entries(PLACEMENTS)) {
    assert.deepEqual(await lower(given), startOf(given), name);
  }
});

test("every compose service this repository ships starts its bundle as the bundle declares", async () => {
  const files = ["cluster.toml", ...readdirSync(resolve(ROOT, "recipes")).map((r) => `recipes/${r}/cluster.toml`).filter((f) => existsSync(resolve(ROOT, f)))];
  let entryPoints = 0;
  let addressed = 0;
  for (const file of files) {
    const cluster = await parseTomlToCluster(readFileSync(resolve(ROOT, file), "utf8"));
    const services = parseYaml(emitCompose(cluster)).services;
    for (const service of Object.values(services)) {
      const labels = service.labels ?? [];
      const label = labels.find((l) => l.startsWith("cloister.bundle="));
      // A relay runs no program of its bundle's (ADR-0091).
      if (!label || labels.some((l) => l.startsWith("cloister.relay="))) continue;
      const bundle = cluster.bundles.find((b) => b.name === label.slice("cloister.bundle=".length));
      if (!bundle?.kind?.external) continue;
      const { command, args } = startOf(bundle.kind.external, listenAddresses(bundle, COMPOSE_ENV));
      entryPoints += command.length;
      addressed += bundle.kind.external.args.filter((arg) => addressTokens(arg).tokens.length > 0).length;
      const where = `${file}: bundle "${bundle.name}"`;
      assert.deepEqual(service.entrypoint ?? [], command, `${where}: entrypoint`);
      // A gateway's connection addresses follow its args (ADR-0075 §14).
      assert.deepEqual((service.command ?? []).slice(0, args.length), args, `${where}: command`);
    }
  }
  // mache declares one, and its microVM plan starts it there too.
  assert.ok(entryPoints >= 1, `found ${entryPoints} entryPoints across ${files.join(", ")}`);
  // mache names its listener's address, which compose gives it: the loopback
  // address its relay dials (ADR-0078 §5, ADR-0091).
  assert.ok(addressed >= 1, `found ${addressed} arguments naming an address across ${files.join(", ")}`);
});
