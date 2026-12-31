// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Hosts outside the cluster, a need a bundle declares once (ADR-0078 §10,
// cli/lib/cluster/outside.mjs): what the parser refuses, which containers of
// a compose file have a way out, and what `cloister cluster graph` says keeps
// a bundle that declares none from having one. dev/compose-hold.mjs tries a
// host outside from each container of a cluster, on a real engine.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "smol-toml";
import { parse as parseYaml } from "yaml";

import { clusterDirectories } from "../../../lint/lib/clusters.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { PLACEMENT_KINDS, STRENGTHS } from "../../lib/cluster/connections.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { GATEWAY_ARGS, GATEWAY_WORKER } from "../../lib/cluster/gateway-host.mjs";
import { clusterGraph, renderGraph } from "../../lib/cluster/graph.mjs";
import { ANY_HOST, callsOutside } from "../../lib/cluster/outside.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
/** Every cluster this checkout ships, parsed, by its directory. */
const shipped = () =>
  Promise.all(clusterDirectories(REPO).map(async (at) => /** @type {const} */ ([at, await parseTomlToCluster(readFileSync(join(REPO, at, "cluster.toml"), "utf8"))])));

const parse = (bundles, more = {}) =>
  parseTomlToCluster(stringify({ metadata: { name: "outside-fixture", version: "0.0.1" }, bundles, ...more }));

/** A bundle with a container of its own. */
const bundle = (name, { external = {}, ...more } = {}) =>
  ({ name, kind: "external", tier: "cluster", external: { image: `example.com/${name}:1`, ...external }, ...more });
/** One that declares that it calls hosts outside the cluster. */
const calling = (name, { external = {}, ...more } = {}) => bundle(name, { external: { outside: ANY_HOST, ...external }, ...more });
/** A port other bundles reach, and one compose publishes on the engine's host. */
const port = (number, more = {}) => ({ name: "http", port: number, appProtocol: "art.http", expose: "cluster", ...more });
const published = (number) => port(number, { expose: "edge" });
/** What serves its port on loopback alone is told where, by its arguments. */
const onLoopback = { args: ["--http", "${CLOISTER_ADDR_http}"] };
const HYPERVISOR = { tier: "hypervisor", hypervisorRationale: "a fixture" };
/** The bundle `cloister cluster generate` renders a workerd config for. */
const gateway = (external = {}) => bundle("gateway", {
  ...HYPERVISOR, workerdServiceName: GATEWAY_WORKER, external: { args: [...GATEWAY_ARGS], state: "gateway", ...external }, ports: [published(8787)],
});
/** One that runs a workerd whose config nothing renders. */
const idp = ({ args = ["serve", "/etc/idp.capnp"], ...more } = {}) => bundle("idp", { ...HYPERVISOR, workerdServiceName: "idp", external: { args }, ...more });
/** A Worker inside `host`'s workerd. */
const worker = (host, more = {}) => ({ name: "inner", kind: "workerd", tier: "cluster", workerdServiceName: "inner-worker", workerd: { host }, ...more });

const TENANTS = ["alice", "bob"];
/** `caller` with a binding for each connection in `names`. */
const reaching = (caller, ...names) => ({ ...caller, external: { ...caller.external, env: names.map((name) => ({ name: `URL_${name}`, connection: name })) } });
/** A connection from `from` to the port of the bundle `to`, under compose. */
const connection = (from, to, name = to) => ({ from, name, appProtocol: "art.http", targets: [{ env: "compose", bundle: to, port: "http" }] });
/** The name of `tenant`'s connection to the perTenant bundle `to`. */
const wire = (to, tenant) => `${to}-${tenant}`;
/** A route on which each tenant reaches the instance of `to` that is its own. */
const tenantsOf = (to) => ({
  kind: "tenantDispatch", path: `/${to}`,
  tenantDispatch: { tenants: TENANTS.map((tenant) => ({ name: tenant, mode: "path-prefix", matchValue: `/${to}/${tenant}`, binding: `URL_${wire(to, tenant)}` })) },
});

test("outside takes one value, \"any\": another is refused, since nothing holds a bundle to a host by its name", async () => {
  for (const outside of ["example.com", "*", "ANY", " any", "none"]) {
    await assert.rejects(parse([bundle("tool", { external: { outside } })]), {
      message:
        `bundle "tool" declares outside = ${JSON.stringify(outside)}, and the one value is "any", which is any address outside ` +
        `the cluster: nothing holds a bundle to a host by its name yet (cloister-1569a0). Write outside = "any", or leave it out of a ` +
        `bundle that calls no host outside the cluster (ADR-0078 §10)`,
    }, outside);
  }
});

test("a bundle that declares it calls hosts outside is refused where a guest runs it, by the placement, and every other placement takes it", async () => {
  const refusal = (at) => ({
    message:
      `bundle "tool" declares outside = "any", and ${at}. A guest there has the channels its connections name and no other ` +
      `network, so each of those calls would fail. What gives a guest a way out is ley-line-open's broker (ley-line-open-e2c5ce), which no ` +
      `launch plan names yet (ADR-0078 §10)`,
  });
  const guest = (more) => calling("tool", { external: { executionMode: "microvm" }, ...more });
  await assert.rejects(parse([guest()]), refusal('is placed "microvm" (implicitly: it has executionMode "microvm" and no placements)'));
  await assert.rejects(
    parse([guest({ placements: [{ env: "local", kind: "microvm" }, { env: "compose", kind: "compose" }] })]),
    refusal('is placed "microvm" for env "local"'),
  );
  // A new placement kind is asked here whether it gives a way out.
  const giving = PLACEMENT_KINDS.filter((kind) => kind !== "microvm");
  assert.deepEqual(giving, ["compose", "kubernetes", "knative", "cloudRun"]);
  for (const kind of giving) {
    const { bundles: [tool] } = await parse([calling("tool", { placements: [{ env: "compose", kind }] })]);
    assert.ok(callsOutside(tool), kind);
  }
});

test("each thing wrong with what a cluster's bundles declare of hosts outside is said", async () => {
  await assert.rejects(parse([calling("one", { external: { executionMode: "microvm" } }), bundle("two", { external: { outside: "example.com" } })]), (error) => {
    const lines = error.message.split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^bundle "one" declares outside = "any", and is placed "microvm" /);
    assert.match(lines[1], /^bundle "two" declares outside = "example\.com", and the one value is "any"/);
    return true;
  });
});

test("a gateway whose vault has a service to call declares that it calls hosts outside", async () => {
  const vault = (...names) => ({
    gateway: {
      vaultProxyServices: names.map((name) => ({
        name, upstreamBaseUrl: `https://${name}.example`, injection: "authorizationBearer", credentialBinding: `${name.toUpperCase()}_KEY`,
        defaultAllowedSubs: [], rateLimitPerMinute: 60,
      })),
    },
  });
  await assert.rejects(parse([gateway()], vault("one", "two")), {
    message:
      `bundle "gateway" runs the gateway, which calls the upstream of each service of its vault ("one", "two"), a host outside ` +
      `the cluster, and it does not declare that it calls any. Write outside = "any" in its [bundles.external] table (ADR-0078 §10)`,
  });
  assert.ok(callsOutside((await parse([gateway({ outside: ANY_HOST })], vault("one", "two"))).bundles[0]));
  // One with none to call declares nothing. A gateway no bundle runs has its platform's way out.
  assert.equal(callsOutside((await parse([gateway()])).bundles[0]), false);
  assert.equal((await parse([bundle("tool")], vault("one"))).gateway.vaultProxyServices.length, 1);
});

test("a bundle whose connection names the cluster's API server declares that it calls hosts outside", async () => {
  const toService = (from, name, namespace, ...before) =>
    ({ connections: [{ from, name: "api", appProtocol: "art.http", targets: [...before, { env: "prod", kubernetesService: { name, namespace, port: 443 } }] }] });
  const placements = [{ env: "prod", kind: "kubernetes", manifest: "tool.yaml" }];
  const refusal = (from, declares) => ({
    message:
      `connection "api" (from "${from}") env "prod" reaches Service "kubernetes" in namespace "default", the cluster's own API server, whose ` +
      `address is no pod's. The NetworkPolicy on what a bundle's pods may call admits pods alone, so a bundle that calls that server declares ` +
      `that it calls hosts outside the cluster. Write outside = "any" in the [bundles.external] table of "${declares}" (ADR-0078 §10)`,
  });
  await assert.rejects(parse([bundle("tool", { placements })], toService("tool", "kubernetes", "default")), refusal("tool", "tool"));
  assert.ok(callsOutside((await parse([calling("tool", { placements })], toService("tool", "kubernetes", "default"))).bundles[0]));
  // The target of each environment is asked.
  const local = (manifest) => ({ env: "local", kind: "kubernetes", manifest });
  await assert.rejects(
    parse(
      [bundle("tool", { placements: [local("tool.yaml"), ...placements] }), bundle("stand-in", { placements: [local("stand-in.yaml")], ports: [port(8080)] })],
      toService("tool", "kubernetes", "default", { env: "local", bundle: "stand-in", port: "http" }),
    ),
    refusal("tool", "tool"),
  );
  // A Worker calls from its host's pods, so its host declares it.
  const host = (external) => ({ ...idp({ placements }), external: { ...idp().external, ...external } });
  await assert.rejects(parse([host({}), worker("idp")], toService("inner", "kubernetes", "default")), refusal("inner", "idp"));
  assert.equal((await parse([host({ outside: ANY_HOST }), worker("idp")], toService("inner", "kubernetes", "default"))).connections.length, 1);
  // Another Service of that name, and another in that namespace, are what they are declared to be.
  for (const [name, namespace] of [["kubernetes", "ops"], ["ledger", "default"]]) {
    assert.equal((await parse([bundle("tool", { placements })], toService("tool", name, namespace))).connections.length, 1);
  }
});

test("the round trip keeps what a bundle declares, and writes nothing for one that declares none", async () => {
  assert.match(clusterToToml(await parse([calling("tool")])), /^outside = "any"$/m);
  assert.doesNotMatch(clusterToToml(await parse([bundle("tool")])), /outside =/);
});

test("of the clusters this repository ships, notme calls hosts outside in each that runs it, and the gateway where its vault has services", async () => {
  const declaring = Object.fromEntries((await shipped()).map(([at, { bundles }]) => [at, bundles.filter(callsOutside).map(({ name }) => name)]));
  assert.deepEqual(declaring, {
    ".": ["cloister-router", "notme-identity"],
    "recipes/agent-cluster": ["notme-identity"],
    "recipes/multi-tenant-smoke": [],
    "recipes/oss-launch-minimal": [],
    "recipes/rosary-dev": ["notme-identity"],
  });
});

/** Of each container a compose file has: its bundle, whether it publishes a port, and the networks it is on that have a way out. Read from the file alone. */
function waysOut(yaml) {
  const { services, networks } = parseYaml(yaml);
  return Object.entries(services).map(([service, { labels, network_mode: joined }]) => {
    // One that has joined another's network namespace is on that one's networks.
    const holder = joined === undefined ? service : joined.replace(/^service:/, "");
    const { networks: stated, ports } = services[holder];
    // A list of names, or a table of them where a relay answers to its bundle's name.
    const on = Array.isArray(stated) ? stated : Object.keys(stated ?? {});
    assert.ok(on.length > 0, `"${service}" says which networks it is on`);
    return {
      service, holds: service === holder, publishes: ports !== undefined, open: on.filter((name) => networks[name].internal !== true),
      bundle: labels.find((label) => label.startsWith("cloister.bundle=")).slice("cloister.bundle=".length),
    };
  });
}

/** One cluster with every kind of container: alone, called, calling, behind a relay, once per tenant, and published. */
const everyKind = () => parse([
  gateway(), bundle("alone"), bundle("called", { ports: [port(8080)] }),
  reaching(calling("caller"), "called", ...["cell", "probe"].flatMap((to) => TENANTS.map((tenant) => wire(to, tenant)))),
  bundle("within", { external: onLoopback, ports: [port(8081, { loopbackOnly: true })] }), calling("behind", { external: onLoopback, ports: [port(8082, { loopbackOnly: true })] }),
  bundle("cell", { perTenant: true, ports: [port(8083)] }), calling("probe", { perTenant: true, ports: [port(8084)] }),
  bundle("web", { ports: [published(8085)] }), calling("site", { ports: [published(8086)] }),
], {
  connections: [connection("caller", "called"), ...["cell", "probe"].flatMap((to) => TENANTS.map((tenant) => connection("caller", to, wire(to, tenant))))],
  routes: ["cell", "probe"].map(tenantsOf),
});

test("a container has a way out exactly when its bundle declares that it calls hosts outside, or publishes a port, by a network no other bundle's is on", async () => {
  for (const [where, cluster] of [/** @type {const} */ (["every kind", await everyKind()]), ...await shipped()]) {
    const containers = waysOut(emitCompose(cluster));
    const declared = new Map(cluster.bundles.map((b) => [b.name, b]));
    const said = new Map(clusterGraph(cluster, "compose").outside.map((row) => [row.bundle, row]));
    assert.deepEqual([...new Set(containers.map((c) => c.bundle))].sort(), [...said.keys()].sort(), where);
    for (const { service, bundle: name, publishes, open } of containers) {
      const declares = callsOutside(declared.get(name));
      assert.equal(open.length, declares || publishes ? 1 : 0, `${where}: ${service} is on ${open.join(", ") || "no network with a way out"}`);
      // The graph says of the bundle what the file does with its containers, but the gateway's own config may hold it.
      const { declared: declaredAs, strength } = said.get(name);
      assert.equal(declaredAs, declares ? ANY_HOST : "", `${where}: ${name}`);
      const config = declared.get(name).workerdServiceName === GATEWAY_WORKER && !declares;
      assert.equal(strength, open.length > 0 && !config ? "none" : "capability", `${where}: ${name}`);
    }
    const shared = Map.groupBy(containers.filter(({ holds }) => holds).flatMap(({ service, open }) => open.map((name) => /** @type {const} */ ([name, service]))), ([name]) => name);
    for (const [name, on] of shared) assert.equal(on.length, 1, `${where}: on ${name} are ${on.map(([, service]) => service).join(", ")}`);
  }
});

/**
 * What the file asks the engine for of each network, by the first word of its
 * name. Settings that change get a word of their own, so don't edit a row here:
 * give the network another word. Compose finds a network by its name, and one
 * whose settings have changed it keeps as it was, or makes again without the
 * names its containers are found by, and says neither (ADR-0078 §13).
 */
const ASKED_OF = {
  inside: { driver: "bridge", internal: true, enable_ipv6: false, driver_opts: { "com.docker.network.bridge.inhibit_ipv4": "true" } },
  outside: { driver: "bridge" },
  published: { driver: "bridge" },
};

test("what the file asks of a network goes with the first word of its name, and an internal one asks that the engine's host has no address there", async () => {
  const seen = new Set();
  for (const [where, cluster] of [["every kind", await everyKind()], ...(await shipped())]) {
    for (const [name, asked] of Object.entries(parseYaml(emitCompose(cluster)).networks ?? {})) {
      const [word] = name.split(".");
      assert.deepEqual(asked, ASKED_OF[word], `${where}: ${name}`);
      seen.add(word);
    }
  }
  assert.deepEqual([...seen].sort(), Object.keys(ASKED_OF));
});

/** What `cloister cluster graph` says of the bundle `name` of a cluster, in `env`: `[declared, strength, why]`. */
const saidOf = (cluster, name, env = "compose") => {
  const rows = clusterGraph(cluster, env).outside.filter((row) => row.bundle === name);
  assert.equal(rows.length, 1, name);
  return [rows[0].declared, rows[0].strength, rows[0].why];
};

/** What a container on an internal network finds of the engine's host there. */
const HOST_THERE = "Docker's own host is not reached there. The host of podman run as root is, at what it serves on every address";
const INTERNAL = "every network its container is on is internal: the engine gives it no route out of the cluster, and looks up no name outside for it. " +
  HOST_THERE;
const publishing = (whose, name) =>
  `${whose} port is published on the engine's host. Docker publishes none from an internal network, so ${whose} container is on network published.${name}, which has a way out`;
/** What holds the pods of a bundle `cluster k8s` writes a directory for. */
const HELD_PODS = (whose) => `a NetworkPolicy \`cluster k8s\` writes refuses ${whose} pods every address that is no pod's, but at port 53, where names are ` +
  "looked up. The cluster's network must enforce it";
/** What a rendered config does with the Worker `name`, and which invariants hold it. */
const rendered = (name, held) =>
  `The config \`cloister cluster generate\` renders for "gateway" gives the Worker "${name}" no network service: what it requests with no binding goes ` +
  `to the no-network Worker, which answers every request itself (lint:bundle-isolation ${held} the rendered config)`;
const UNRENDERED = 'nothing renders "idp"\'s workerd config. `cloister cluster generate` renders one, for the host whose own Worker is the gateway\'s, "cloister" ' +
  '(ADR-0090 §2), and a second host\'s is not decided yet (ADR-0090, "Not decided here")';

test("the graph says what gives each bundle a way out under compose, and what holds each that has none", async () => {
  const cluster = await everyKind();
  // A bundle behind a relay is on the relay's networks, and the relay holds its namespace.
  const [behind] = waysOut(emitCompose(cluster)).find(({ service }) => service === "behind").open;
  assert.deepEqual(saidOf(cluster, "alone"), ["", "capability", INTERNAL]);
  assert.deepEqual(saidOf(cluster, "called"), ["", "capability", INTERNAL]);
  assert.deepEqual(saidOf(cluster, "within"), ["", "capability", INTERNAL]);
  assert.deepEqual(saidOf(cluster, "caller"), ["any", "none", "its container is on network outside.caller, which has a way out"]);
  assert.deepEqual(saidOf(cluster, "behind"), ["any", "none", `its container is on network ${behind}, which has a way out`]);
  assert.deepEqual(saidOf(cluster, "web"), ["", "none", publishing("its", "web")]);
  assert.deepEqual(saidOf(cluster, "site"), ["any", "none", "its container is on network outside.site, which has a way out"]);
  assert.deepEqual(saidOf(cluster, "cell"), ["", "capability",
    "every network its containers are on is internal: the engine gives them no route out of the cluster, and looks up no name outside for them. " + HOST_THERE]);
  assert.deepEqual(saidOf(cluster, "probe"), ["any", "none", "each of its containers is on a network of its own that has a way out"]);
});

test("the graph says that the config rendered for the gateway holds its Worker, where the gateway does not declare a way out", async () => {
  assert.deepEqual(saidOf(await parse([gateway()]), "gateway"), ["", "capability", `${publishing("its", "gateway")}. ${rendered(GATEWAY_WORKER, "Inv 22 holds")}`]);
  assert.deepEqual(saidOf(await parse([gateway({ outside: ANY_HOST })]), "gateway"), ["any", "none", "its container is on network outside.gateway, which has a way out"]);
});

test("the graph says of a published bundle whose program is a workerd it cannot read that nothing holds it", async () => {
  const ports = [published(8788)];
  assert.deepEqual(saidOf(await parse([idp({ ports })]), "idp"), ["", "none", `${publishing("its", "idp")}, and ${UNRENDERED}`]);
  assert.deepEqual(saidOf(await parse([idp({ ports, args: [] })]), "idp"), ["", "none",
    `${publishing("its", "idp")}, and "idp" declares no args, so the command line its image starts workerd with is not declared. What the process opens beside its config is then not known`]);
  // On internal networks the engine holds it, whatever its program is.
  assert.deepEqual(saidOf(await parse([idp()]), "idp"), ["", "capability", INTERNAL]);
});

test("the graph says of a Worker inside another bundle's workerd what holds that process, and then what its config gives the Worker", async () => {
  const inside = (name, rest) => `it runs in "${name}"'s workerd, and ${rest}`;
  const calls = "\"gateway\"'s container is on network outside.gateway, which has a way out";
  const cases = /** @type {const} */ ([
    [[gateway(), worker("gateway")], "capability", inside("gateway", `${publishing("\"gateway\"'s", "gateway")}. ${rendered("inner-worker", "Inv 1 and Inv 4 hold")}`)],
    [[gateway(), worker("gateway", HYPERVISOR)], "capability", inside("gateway", `${publishing("\"gateway\"'s", "gateway")}. ${rendered("inner-worker", "Inv 22 holds")}`)],
    [[gateway({ outside: ANY_HOST }), worker("gateway")], "capability", inside("gateway", `${calls}. ${rendered("inner-worker", "Inv 1 and Inv 4 hold")}`)],
    [[gateway({ outside: ANY_HOST }), worker("gateway", HYPERVISOR)], "none", inside("gateway", `${calls}, and no rail keeps a hypervisor-tier Worker in that workerd from it`)],
    [[idp(), worker("idp")], "capability", inside("idp", INTERNAL.replace("its container", "\"idp\"'s container"))],
    [[idp({ ports: [published(8788)] }), worker("idp")], "none", inside("idp", `${publishing("\"idp\"'s", "idp")}, and ${UNRENDERED}`)],
  ]);
  for (const [bundles, strength, why] of cases) assert.deepEqual(saidOf(await parse(bundles), "inner"), ["", strength, why]);
  // In a pod, the policy on what the pod may call.
  const inPod = await parse([idp({ placements: [{ env: "prod", kind: "kubernetes", manifest: "idp.yaml" }] }), worker("idp")]);
  assert.deepEqual(saidOf(inPod, "inner", "prod"), ["", "policy", inside("idp", HELD_PODS("\"idp\"'s"))]);
});

test("the graph says what each other placement gives a bundle, and nothing of one that is not placed in the environment", async () => {
  const placed = (kind, env = "prod", external = {}) => parse([bundle("tool", { external, placements: [{ env, kind }] })]);
  assert.deepEqual(saidOf(await placed("microvm", "local", { executionMode: "microvm" }), "tool", "local"),
    ["", "capability", "a guest has the channels its connections name, and no other network"]);
  for (const kind of ["kubernetes", "knative"]) {
    const written = (external = {}) => parse([bundle("tool", { external, placements: [{ env: "prod", kind, manifest: "tool.yaml" }] })]);
    assert.deepEqual(saidOf(await written(), "tool", "prod"), ["", "policy", HELD_PODS("its")]);
    assert.deepEqual(saidOf(await written({ outside: ANY_HOST }), "tool", "prod"), ["any", "none", "no NetworkPolicy `cluster k8s` writes holds what its pods may call"]);
    // A plan describes a placement that names no manifest, and cloister writes nothing for it.
    assert.deepEqual(saidOf(await placed(kind), "tool", "prod"),
      ["", "none", "its placement names no manifest here, so cloister writes no NetworkPolicy on what the pods may call"]);
  }
  assert.deepEqual(saidOf(await placed("cloudRun"), "tool", "prod"),
    ["", "none", "a workload placed cloudRun leaves for any address: nothing cloister writes says what one may call"]);
  assert.deepEqual(clusterGraph(await placed("kubernetes"), "compose").outside, []);
});

test("the graph prints how many bundles leave the cluster, then each reason once, with the bundles it is said of", () => {
  const none = { env: "compose", edges: [], elsewhere: [], counts: Object.fromEntries(STRENGTHS.map((strength) => [strength, 0])) };
  const row = (name, declared, strength, why) => ({ bundle: name, declared, strength, why });
  const printed = (...outside) => {
    const [edges, blank, ...lines] = renderGraph({ ...none, outside }).split("\n");
    assert.equal(edges, '0 edges for env "compose": 0 capability, 0 policy, 0 none');
    assert.equal(blank, "");
    return lines;
  };
  assert.deepEqual(printed(row("a", "any", "none", "W"), row("b", "", "capability", "X"), row("c", "", "none", "Y")), [
    'Hosts outside the cluster, for env "compose": 1 bundle declares that it calls them, 1 declares none and is kept from them, 1 declares none and is not kept from them',
    "", "a   declares any", "  given by: W", "", "b   declares none   [capability]", "  held by: X", "", "c   declares none   [none]", "  not held: Y",
  ]);
  assert.deepEqual(printed(row("a", "any", "none", "W"), row("b", "", "capability", "X"), row("c", "any", "none", "W"), row("d", "", "capability", "X"), row("e", "", "capability", "Z")), [
    'Hosts outside the cluster, for env "compose": 2 bundles declare that they call them, 3 declare none and are kept from them, 0 declare none and are not kept from them',
    "", "a, c   each declares any", "  given by: W", "", "b, d   each declares none   [capability]", "  held by: X", "", "e   declares none   [capability]", "  held by: Z",
  ]);
  assert.equal(renderGraph({ ...none, outside: [] }).split("\n").length, 1);
});
