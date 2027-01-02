// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A draft names a connection where a workload's text has its address (ADR-0074
// §7, amended 2027-01-01).
//
// cluster.toml has one text for every environment, and an address is another in
// each: a draft that copied one would have a second environment call the first.
// Each plan here is of a small system on one platform, where `caller` is given
// the address of `server` in an argument or a variable.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";

import { emitK8sDir, lowerDir } from "../../commands/cluster.mjs";
import { addressesIn } from "../../lib/cluster/manifest-addresses.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { buildReport } from "../../lib/facts/report.mjs";
import { named, objectsIn } from "../fixtures/parsed.mjs";
import { withChanges } from "../fixtures/plan-changes.mjs";

const IMAGE = `registry.example.com/app@sha256:${"1".repeat(64)}`;

/** A resource as a plan holds it, and the expressions that wrote it. */
const resource = (type, name, provider, values, expressions) => {
  const is = { address: `${type}.${name}`, mode: "managed", type, name };
  return { planned: { ...is, provider_name: `registry.opentofu.org/hashicorp/${provider}`, values, sensitive_values: {} }, written: { ...is, expressions } };
};
/** An object that `kubernetes_manifest` holds whole, as the source writes it. */
const object = (name, manifest) => resource("kubernetes_manifest", name, "kubernetes", { manifest }, { manifest: {} });
const container = ({ args, env, ports }, port) => ({
  name: "app", image: IMAGE, args,
  env: Object.entries(env).map(([name, value]) => ({ name, value: value.text ?? value })),
  ports: Object.entries(ports).map(([name, number]) => port(name, number)),
});
const inShop = (name) => ({ name, namespace: "shop" });
const cluster = { host: (name) => `${name}.shop.svc.cluster.local`, scheme: "http", number: 80, http: "http" };

/**
 * Each platform: the host and the number its workloads are dialled at, with the
 * scheme that implies it, what it calls a port that speaks HTTP, and how a plan
 * has a workload.
 */
const PLATFORMS = {
  "Cloud Run": {
    host: (name) => `${name}-1111111111-uc.a.run.app`, scheme: "https", number: 443, http: "http1",
    workload(name, runs) {
      const written = ({ text, from }) => (from === undefined ? { constant_value: text } : { references: [from] });
      return [resource("google_cloud_run_v2_service", name, "google", {
        name, location: "us-central1", project: "example-project", ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", uri: `https://${this.host(name)}`,
        template: [{ containers: [container(runs, (port, number) => ({ name: port, container_port: number }))], vpc_access: [{ egress: "ALL_TRAFFIC" }] }],
      }, { template: [{ containers: [{ env: Object.entries(runs.env).map(([variable, value]) => ({ name: { constant_value: variable }, value: written({ text: value.text ?? value, from: value.from }) })) }] }] })];
    },
  },
  Kubernetes: {
    ...cluster,
    workload: (name, runs) => [
      object(name, { apiVersion: "apps/v1", kind: "Deployment", metadata: inShop(name), spec: { template: { metadata: { labels: { app: name } }, spec: { containers: [container(runs, (port, number) => ({ name: port, containerPort: number }))] } } } }),
      object(`${name}_service`, { apiVersion: "v1", kind: "Service", metadata: inShop(name), spec: { type: "ClusterIP", selector: { app: name }, ports: [{ port: 80, targetPort: 8080 }] } }),
    ],
  },
  Knative: {
    ...cluster, http: "http1",
    workload: (name, runs) => [
      object(name, { apiVersion: "serving.knative.dev/v1", kind: "Service", metadata: { ...inShop(name), labels: { "networking.knative.dev/visibility": "cluster-local" } }, spec: { template: { spec: { containers: [container(runs, (port, number) => ({ name: port, containerPort: number }))] } } } }),
    ],
  },
};

/** A plan of `workloads` on `platform`, each by its name: what it is started with and serves. */
function planOf(platform, workloads) {
  const resources = Object.entries(workloads).flatMap(([name, runs]) => platform.workload(name, { args: [], env: {}, ports: { [platform.http]: 8080 }, ...runs }));
  return withChanges({
    format_version: "1.2",
    planned_values: { root_module: { resources: resources.map(({ planned }) => planned) } },
    configuration: { root_module: { resources: resources.map(({ written }) => written) } },
  });
}
/** What the draft of a plan declares, as cloister reads it, with its notes, and what the check of that plan then says of `caller`. */
async function drafted(doc, options) {
  const draft = draftCluster(importFacts(doc), { env: "prod", name: "drafted", ...options });
  const parsed = await parseTomlToCluster(draft.toml);
  const bundle = (name) => named(parsed.bundles, name, "bundles");
  const { args, env } = bundle("caller").kind.external;
  const { findings } = buildReport(importFacts(doc), parsed, { env: "prod" });
  return {
    ...draft, bundle, args,
    row: (name) => Object.fromEntries(Object.entries(named(env, name, "variables")).filter(([, value]) => value !== "")),
    // What it says of the addresses in caller's texts, each beside what the text is that it is in.
    notes: draft.notes.flatMap((note) => (note.startsWith('"caller": in ') ? [note.slice('"caller": '.length)] : [])),
    every: draft.notes,
    check: (field, name = "") => findings.filter((f) => f.value?.bundle === "caller" && f.value.field === field && f.value.name === name).map((f) => [f.kind, f.matched ?? f.reason]),
    // Who may call whom is another check's.
    other: findings.filter((f) => f.kind !== "evidenced" && f.access === undefined).map((f) => JSON.stringify(f)),
  };
}
const AT = (form, name = "server") => `\${CLOISTER_CONNECTION_${form}_${name}}`;
const AS_IT_IS = 'It stays as "prod" has it, in every environment';

test("a draft names a connection where an argument or a literal has its address, whatever stands around it, and checks clean", async () => {
  for (const [what, platform] of Object.entries(PLATFORMS)) {
    const { scheme, number } = platform;
    const host = platform.host("server");
    for (const [text, expected] of [
      [`${scheme}://${host}/v1`, `${AT("URL")}/v1`],
      [`--upstream=${scheme}://${host}:${number}`, `--upstream=${AT("URL")}`],
      [`--peer=${host}:${number}`, `--peer=${AT("ADDR")}`],
      [`${host.toUpperCase()}:${number}`, AT("ADDR")],
      [`app@tcp(${host}:${number})/shop`, `app@tcp(${AT("ADDR")})/shop`],
      [`ws://${host}:${number}/socket`, `ws://${AT("ADDR")}/socket`],
      // A URL gives no user, so this is no connection's whole.
      [`${scheme}://app@${host}:${number}/v1`, `${scheme}://app@${AT("ADDR")}/v1`],
      [`{"peers":["${host}:${number}","${host}"]}`, `{"peers":["${AT("ADDR")}","${AT("HOST")}"]}`],
      [`host=${host} user=app`, `host=${AT("HOST")} user=app`],
      // Not an address of the server's: a name that only begins or ends as its host does.
      [`${host}.example.com:${number},my-${host}:${number}`, `${host}.example.com:${number},my-${host}:${number}`],
    ]) {
      const draft = await drafted(planOf(platform, { server: {}, caller: { args: ["run", text], env: { TEXT: `peer ${text}`, URL: `${scheme}://${host}` } } }));
      assert.deepEqual([draft.args, draft.row("TEXT")], [["run", expected], { name: "TEXT", value: `peer ${expected}` }], `${what}: ${text}`);
      assert.deepEqual(draft.other, [], `${what}: ${text}`);
      for (const found of [draft.check("command"), draft.check("env", "TEXT")]) assert.deepEqual(found.map(([kind]) => kind), ["evidenced"], `${what}: ${text}`);
    }
  }
});

test("a variable that is a URL of the connection's stays bound to it, and any other address is that text with the connection's name in it", async () => {
  for (const [what, platform] of Object.entries(PLATFORMS)) {
    const { scheme, number } = platform;
    const host = platform.host("server");
    for (const [text, expected] of [
      [`${scheme}://${host}`, { connection: "server" }],
      [`${scheme}://${host}:${number}/page`, { connection: "server", path: "/page" }],
      // A row bound to the connection would be given http://.
      [`ws://${host}:${number}/socket`, { value: `ws://${AT("ADDR")}/socket` }],
      [`${host}:${number}`, { value: AT("ADDR") }],
      [host, { value: AT("HOST") }],
      // Its path is the program's, and the address in it is another in each environment.
      [`${scheme}://${host}/to?peer=${host}:${number}`, { value: `${AT("URL")}/to?peer=${AT("ADDR")}` }],
      [`${scheme}://${host}/to?me=${platform.host("caller")}`, { value: `${AT("URL")}/to?me=${platform.host("caller")}` }],
    ]) {
      // Written as it is, and taken from the workload's own URL, as `replace(….uri, "https://", "")` takes it.
      for (const PEER of [text, { text, from: "google_cloud_run_v2_service.server.uri" }]) {
        const draft = await drafted(planOf(platform, { caller: { env: { PEER, LEVEL: "info" } }, server: {} }));
        assert.deepEqual(draft.row("PEER"), { name: "PEER", ...expected }, `${what}: ${text}`);
        assert.equal(draft.toml.includes("\n# ${CLOISTER_CONNECTION_…} stands for an address, and each environment has its own (ADR-0078 §5).\n"), "value" in expected, `${what}: ${text}`);
        assert.deepEqual([draft.check("env", "PEER").map(([kind]) => kind), draft.other], [["evidenced"], []], `${what}: ${text}`);
      }
    }
  }
});

test("a name with the root's dot is the connection's where the platform's workload answers to it, and elsewhere stays, and that is said", async () => {
  for (const [what, platform] of Object.entries(PLATFORMS)) {
    const { scheme, number } = platform;
    const host = `${platform.host("server")}.`;
    const draft = await drafted(planOf(platform, { server: {}, caller: { args: [`--peer=${host}:${number}`, `--url=${scheme}://${host}/v1`, host], env: { PEER: `${scheme}://${host}:${number}` } } }));
    assert.deepEqual(draft.other, [], what);
    if (what === "Kubernetes") {
      assert.deepEqual([draft.args, draft.row("PEER")], [[`--peer=${AT("ADDR")}`, `--url=${AT("URL")}/v1`, AT("HOST")], { name: "PEER", connection: "server" }]);
    } else {
      assert.deepEqual([draft.args, draft.row("PEER")], [[`--peer=${host}:${number}`, `--url=${scheme}://${host}/v1`, host], { name: "PEER", value: `${scheme}://${host}:${number}` }], what);
      assert.deepEqual(draft.notes, [`in its args and env PEER is the name of "server" with a dot at its end, which is not known to reach it. ${AS_IT_IS}`], what);
    }
  }
});

test("what peers dial a port at is its placement's to say: of a Knative Service it is 80, and of another the one number that the texts here give", async () => {
  const rows = (draft) => draft.bundle("server").placements.map(({ env, ports }) => [env, ports.map(({ name, port }) => [name, port])]);
  for (const [what, platform] of Object.entries(PLATFORMS)) {
    const host = platform.host("server");
    const dialling = (...args) => drafted(planOf(platform, { server: {}, caller: { args } }), { local: "local" });
    const at = (number) => [["prod", number === 8080 ? [] : [[platform.http, number]]], ["local", []]];
    assert.deepEqual(rows(await dialling(`${host}:${platform.number}`, `${platform.scheme}://${host}`)), at(platform.number), what);
    // Its own number needs no row, and no text, or two that differ, has one to say.
    const presents = what === "Knative" ? 80 : 8080;
    for (const args of [[], [`${host}:8080`], [`${host}:8080`, `${host}:9000`], [`${host}:9000`, `${host}:8080`]]) assert.deepEqual(rows(await dialling(...args)), at(presents), `${what}: ${args}`);
    const two = await dialling(`${host}:${presents}`, `${host}:9000`);
    assert.deepEqual(two.args, [AT("ADDR"), `${host}:9000`], what);
    assert.deepEqual(two.notes, [`in its args is the address of "server" at port 9000, and connection "server" is dialled at ${presents}. ${AS_IT_IS}`], what);
    assert.deepEqual(two.other, [], what);
  }
});

test("a host with no port beside it is said, since another environment has another port", async () => {
  const platform = PLATFORMS["Cloud Run"];
  const host = platform.host("server");
  const draft = await drafted(planOf(platform, { server: {}, caller: { args: ["--host", host, "--port", "443"], env: { HOST: host, LIVE: `wss://${host}/live`, PEER: `${host}:443` } } }));
  assert.deepEqual([draft.args, draft.row("HOST").value, draft.row("LIVE").value], [["--host", AT("HOST"), "--port", "443"], AT("HOST"), `wss://${AT("HOST")}/live`]);
  assert.deepEqual(draft.notes, [
    `in its args and env HOST is the host of "server" and no port. Where the program is given the port apart, write ${AT("PORT")} there, since each environment has its own`,
    `in env LIVE is the host of "server" after wss://, which says port 443 in every environment. Where another port answers, write ${AT("ADDR")} in place of the host`,
  ]);
  assert.deepEqual(draft.other, []);
});

test("an address that no connection gives stays the text it is, and the draft says whose it is and where", async () => {
  for (const [what, platform] of Object.entries(PLATFORMS)) {
    const { scheme } = platform;
    const own = `${scheme}://${platform.host("caller")}/hook`;
    const draft = await drafted(planOf(platform, { server: {}, caller: { args: [`--me=${own}`], env: { HOOK: own, ME: platform.host("caller"), DOCS: "https://docs.example.com/a" } } }));
    assert.deepEqual([draft.args, draft.row("HOOK").value, draft.row("ME").value], [[`--me=${own}`], own, platform.host("caller")], what);
    assert.deepEqual(draft.notes, [`in its args, env HOOK, and env ME is its own address, which no connection gives. ${AS_IT_IS}`], what);
    assert.deepEqual(draft.other, [], what);
  }
  const ledger = "http://ledger.finance.svc.cluster.local:8080";
  const unheld = await drafted(planOf(PLATFORMS.Kubernetes, { caller: { args: [`--ledger=${ledger}`], env: { LEDGER: `${ledger}/v1` } } }));
  assert.deepEqual([unheld.args, unheld.row("LEDGER").value], [[`--ledger=${ledger}`], `${ledger}/v1`]);
  const SHOWN = (service, namespace) => `an address of Service "${service}" in namespace "${namespace}", and these inputs do not show which workload answers there. ${AS_IT_IS}`;
  assert.deepEqual(unheld.notes, [`in its args and env LEDGER is ${SHOWN("ledger", "finance")}`]);
  // One Service before two workloads, as where a second version runs beside the first.
  const two = planOf(PLATFORMS.Kubernetes, { server: {}, next: {}, caller: { args: [`--peer=${PLATFORMS.Kubernetes.host("server")}:80`] } });
  named(two.planned_values.root_module.resources, "next", "resources").values.manifest.spec.template.metadata.labels.app = "server";
  const shared = await drafted(two);
  assert.deepEqual([shared.args, shared.notes, shared.other], [[`--peer=${PLATFORMS.Kubernetes.host("server")}:80`], [`in its args is ${SHOWN("server", "shop")}`], []]);
});

test("an address of a workload that is not drafted stays the text it is", async () => {
  const platform = PLATFORMS["Cloud Run"];
  const plan = planOf(platform, { server: {}, caller: { args: [`${platform.host("server")}:443`] } });
  // Two containers, and nothing says which one is the workload.
  const [{ values }] = plan.planned_values.root_module.resources;
  values.template[0].containers = [{ ...values.template[0].containers[0], ports: [] }, { ...values.template[0].containers[0], name: "other", ports: [] }];
  const draft = await drafted(plan);
  assert.deepEqual(draft.args, [`${platform.host("server")}:443`]);
  assert.deepEqual(draft.notes, [`in its args is the address of "server", which it has no drafted connection to. ${AS_IT_IS}`]);
});

test("a text that is taken from elsewhere is drafted where it is an address and nothing else, its note says what stands for one it holds, and --with-values writes that in it", async () => {
  const platform = PLATFORMS["Cloud Run"];
  const host = platform.host("server");
  const from = "var.peer";
  const plan = planOf(platform, {
    server: {},
    caller: { env: { PEER: { text: `${host}:443`, from }, HOST: { text: host, from }, DSN: { text: `app@tcp(${host}:443)/shop`, from }, QUERY: { text: `peer=${host}:443`, from }, SLOT: { text: `${host}:443/7`, from }, BOTH: { text: `${host}:443,${host},${host}`, from }, LEVEL: { text: "info", from } } },
  });
  const draft = await drafted(plan);
  assert.deepEqual([draft.row("PEER").value, draft.row("HOST").value], [AT("ADDR"), AT("HOST")]);
  const WHY = "it is taken from var.peer, which may differ by environment";
  const IS = (form) => `The address of "server" in its text is ${AT(form)} in cluster.toml`;
  assert.deepEqual(draft.every.filter((note) => note.includes("not drafted")), [
    `"caller": env DSN, QUERY, and SLOT are not drafted. Of each: ${WHY}. ${IS("ADDR")}`,
    `"caller": env BOTH is not drafted: ${WHY}. ${IS("ADDR")}. ${IS("HOST")}`,
    `"caller": env LEVEL is not drafted: ${WHY}`,
  ]);
  const kept = await drafted(plan, { withValues: true });
  for (const [name, value] of [["PEER", AT("ADDR")], ["DSN", `app@tcp(${AT("ADDR")})/shop`], ["QUERY", `peer=${AT("ADDR")}`], ["SLOT", `${AT("ADDR")}/7`], ["BOTH", `${AT("ADDR")},${AT("HOST")},${AT("HOST")}`], ["LEVEL", "info"]]) assert.equal(kept.row(name).value, value, name);
  assert.deepEqual([kept.every.filter((note) => note.includes("not drafted")), kept.other], [[], []]);
});

test("a connection to a bundle of several ports is drafted to the first, and the draft says that which one is dialled was not read, as where one port is dialled at two numbers", async () => {
  const host = PLATFORMS.Kubernetes.host("server");
  const said = async (ports, ...args) => {
    const draft = await drafted(planOf(PLATFORMS.Kubernetes, { server: { ports }, caller: { args } }));
    return [draft.args, draft.every.filter((note) => note.startsWith("caller → ")), draft.notes, draft.other];
  };
  const CHECK = 'caller → server (args) is drafted to port "http" of "server", the first one it declares. It declares "grpc" too, and which one is dialled was not read: check it';
  assert.deepEqual(await said({ http: 8080, grpc: 9090 }, `http://${host}:80/v1`, `${host}:8080`, host), [[`${AT("URL")}/v1`, AT("ADDR"), AT("HOST")], [CHECK],
    [`in its args is the host of "server" and no port. Where the program is given the port apart, write ${AT("PORT")} there, since each environment has its own`], []]);
  // Which of its ports answers at another number is not known, so no row says one does.
  assert.deepEqual(await said({ http: 8080, grpc: 9090 }, `${host}:80`), [[`${host}:80`], [CHECK], [`in its args is the address of "server" at port 80, and connection "server" is dialled at 8080. ${AS_IT_IS}`], []]);
  assert.deepEqual((await said({ http: 8080 }, `${host}:80`))[1], []);
  // A Service may lead two numbers to one port, or one of them to a port that is not declared.
  assert.deepEqual((await said({ http: 8080 }, `http://${host}/v1`, `http://${host}:9090/metrics`)).slice(0, 2), [[`${AT("URL")}/v1`, `${AT("URL")}/metrics`],
    ['caller → server (args) is drafted to port "http" of "server", the one it declares. It is dialled at 80 and 9090 here, and whether each leads to that port was not read: check it']]);
});

test("drafted for a second environment and lowered there, a workload is started with that environment's addresses, and cluster k8s takes it", async (t) => {
  for (const [what, platform] of Object.entries(PLATFORMS)) {
    const host = platform.host("server");
    const plan = planOf(platform, { server: {}, caller: { args: [`--peer=${host}:${platform.number}`, `--url=${platform.scheme}://${host}/v1`], env: { DSN: `app@tcp(${host}:${platform.number})/shop`, HOST: host } } });
    for (const [localKind, number, suffix] of [["kubernetes", 8080, ":8080"], ["knative", 80, ""]]) {
      const dir = mkdtempSync(join(tmpdir(), "draft-addresses-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const { toml } = await drafted(plan, { local: "local", localKind });
      writeFileSync(join(dir, "cluster.toml"), toml);
      assert.deepEqual((await lowerDir({ root: dir, env: "local" })).written.sort(), ["caller.yaml", "server.yaml"]);
      const workload = objectsIn(readFileSync(join(dir, "caller.yaml"), "utf8")).find(({ spec }) => spec?.template !== undefined);
      const [{ args, env }] = workload.spec.template.spec.containers;
      const local = "server.server.svc.cluster.local";
      assert.deepEqual([args, env.map(({ name, value }) => [name, value])], [[`--peer=${local}:${number}`, `--url=http://${local}${suffix}/v1`], [["DSN", `app@tcp(${local}:${number})/shop`], ["HOST", local]]], `${what}, then ${localKind}`);
      await emitK8sDir({ root: dir, env: "local", out: join(dir, "k8s"), failOn: "unknown" });
    }
  }
});

test("whatever a text is made of, its draft checks clean, and an address of this environment that is left in it is said", async () => {
  const platform = PLATFORMS["Cloud Run"];
  const [server, caller] = [platform.host("server"), platform.host("caller")];
  const piece = fc.constantFrom(server, server, `${server}:443`, `${server}:8080`, caller, "https://", "http://", "ws://", "app@", "app:pw@", ":", "/", "@", "-", ".", ",", " ", "(", ")", "$", "{", "}", "=", "443", "a", "/v1", "é");
  const text = fc.array(piece, { minLength: 1, maxLength: 7 }).map((pieces) => pieces.join(""));
  await fc.assert(fc.asyncProperty(fc.array(text, { minLength: 1, maxLength: 2 }), text, async (args, TEXT) => {
    const draft = await drafted(planOf(platform, { server: {}, caller: { args, env: { TEXT } } }));
    assert.deepEqual(draft.other, []);
    const { value = "", path = "" } = draft.row("TEXT");
    const left = [...draft.args, value, path].flatMap(addressesIn).filter(({ host }) => host === server || host === caller);
    assert.equal(left.length > 0, draft.notes.some((note) => note.endsWith(AS_IT_IS)), draft.notes.join("\n"));
  }), { numRuns: 300 });
});
