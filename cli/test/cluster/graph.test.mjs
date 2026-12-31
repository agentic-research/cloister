// SPDX-License-Identifier: AGPL-3.0-or-later
//
// One graph (ADR-0075): every edge is a connection, the gateway's wires
// included (a wire is the role of a connection whose source sits above its
// target, §9), and each edge is given the strength its placement really
// delivers.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { main as clusterMain } from "../../commands/cluster.mjs";
import { loadClusterSchema } from "../../lib/cluster/cluster-schema.mjs";
import { URL_SCHEMES, toLabel } from "../../lib/cluster/connections.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { clusterGraph, renderGraph } from "../../lib/cluster/graph.mjs";
import { GATEWAY_WORKER, hostStartProblem } from "../../lib/cluster/hosts.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { formatVersion } from "../../lib/output-format.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const cluster = async (path) => parseTomlToCluster(readFileSync(resolve(ROOT, path), "utf8"));

// A parsed cluster gives every bundle a tier; these say theirs.
const bundle = (name, kind) => ({ name, tier: "cluster", kind: { external: {} }, ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }], placements: [{ env: "local", kind, ...(["kubernetes", "knative"].includes(kind) ? { manifest: `${name}.yaml` } : {}) }] });
const connection = (from, to, extra = {}) => ({ from, name: to, appProtocol: "art.http", targets: [{ env: "local", bundle: to, port: "http" }], ...extra });

test("this repository's own cluster: every edge is a connection held by a network of its two ends, and the graph says so of each", async () => {
  const graph = clusterGraph(await cluster("cluster.toml"), "compose");
  assert.ok(graph.edges.length >= 3, "the gateway's edges are edges of the graph");
  assert.deepEqual([...new Set(graph.edges.map((e) => e.declaredAs))], ["connection"], "the gateway's wires are connections (ADR-0075 §9)");
  const strength = Object.fromEntries(graph.edges.map((e) => [`${e.from} → ${e.to}`, e.strength]));
  assert.deepEqual(strength, {
    "cloister-router → llo": "capability",
    "cloister-router → mache": "capability",
    "cloister-router → rosary": "capability",
    "cloister-router → notme-identity": "capability",
  });
  const by = Object.fromEntries(graph.edges.filter((e) => e.from === "cloister-router").map((e) => [e.to, e]));
  assert.match(by.llo.carrier, /^compose → compose, port "mcp", http:\/\/llo:8384$/);
  assert.match(by.rosary.carrier, /^compose → compose, port "mcp", http:\/\/rosary:8383$/);
  assert.match(by["notme-identity"].carrier, /^compose → compose, port "http", http:\/\/notme-identity:8788$/);
  assert.match(by.mache.carrier, /^compose → compose, port "mcp", http:\/\/mache:7532$/);
  for (const [peer, { why }] of Object.entries(by)) assert.ok(why.startsWith(`only "cloister-router" and "${peer}" are on network inside.cloister-router.${peer}, `), why);
  // mache serves its port on loopback alone, and the graph says what presents it (ADR-0091).
  assert.deepEqual(Object.keys(by).filter((peer) => by[peer].why.endsWith(`"${peer}" serves the port on loopback alone, and a relay in its network namespace presents it (ADR-0091)`)), ["mache"]);
});

// What the graph says about an edge is a claim about the compose file. This
// reads the RENDERED file, works out from its `volumes:` lines alone which
// services can open each socket, and requires the graph to agree. It runs on
// this repository's cluster and on every recipe, so a change to the emitter
// that the graph does not follow fails here.
const RENDERED = ["", ...readdirSync(resolve(ROOT, "recipes"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => `recipes/${d.name}/`)]
  .filter((dir) => existsSync(resolve(ROOT, `${dir}cluster.compose.yaml`)) && existsSync(resolve(ROOT, `${dir}cluster.toml`)));

test("each cluster shipped here asks for what it holds: a held edge declares that it must be, and none is below its floor (ADR-0075 §16)", async () => {
  // `cluster generate` then refuses a change that weakens a held edge: the
  // floor holds it, not this test. One that is not held declares none.
  let held = 0;
  for (const dir of RENDERED) {
    for (const edge of clusterGraph(await cluster(`${dir}cluster.toml`), "compose").edges) {
      const where = `${dir}cluster.toml, connection "${edge.name}"`;
      assert.equal(edge.meetsMinimum, true, where);
      assert.equal(edge.minStrength === "capability", edge.strength === "capability", where);
      if (edge.strength === "capability") held += 1;
    }
  }
  assert.ok(held > 0, "no edge is held, so the rule was asked of none");
});

/** Each connection with a target in the compose env, with the port it reaches there. */
const composeTargets = (parsed) => (parsed.connections ?? []).flatMap((c) => {
  const target = c.targets.find((t) => t.env === "compose");
  if (!target) return [];
  const port = parsed.bundles.find((b) => b.name === target.bundle)?.ports.find((p) => p.name === target.port);
  return [{ c, to: target.bundle, port, socket: port?.socket ? posix.normalize(port.socket) : "" }];
});

// The cluster CI's compose-hold job starts is read too, as the job writes it
// (dev/compose-hold.mjs): each cluster shipped here serves its ports on
// numbers, and that one has sockets of both kinds, in a directory of the two
// ends' own and in one a stranger is given.
test("a connection to a socket is `capability` exactly when the rendered compose file mounts its directory into no one else", async () => {
  const seen = { shipped: { held: 0, open: 0 }, "compose-hold's": { held: 0, open: 0 } };
  assert.ok(RENDERED.length >= 4, "the repository's cluster and its recipes are all read");
  for (const [whose, dir] of [...RENDERED.map((dir) => ["shipped", dir]), ["compose-hold's", "test/e2e/compose-hold/"]]) {
    const parsed = await cluster(`${dir}cluster.toml`);
    const compose = parseYaml(whose === "shipped" ? readFileSync(resolve(ROOT, `${dir}cluster.compose.yaml`), "utf8") : emitCompose(parsed));
    const bundleOf = (service) => (service.labels ?? []).map((l) => /^cloister\.bundle=(.+)$/.exec(l)?.[1]).find(Boolean);
    const mounting = (path) => Object.values(compose.services)
      .filter((s) => (s.volumes ?? []).some((v) => String(v).split(":")[1] === path))
      .map(bundleOf);
    const graph = clusterGraph(parsed, "compose");
    const targets = composeTargets(parsed);
    for (const { c, to, socket } of targets) {
      // A bundle that runs once per tenant has a directory for each, which
      // emit-compose.test.mjs reads.
      if (!socket || parsed.bundles.find((b) => b.name === to).perTenant) continue;
      const callers = targets.filter((x) => x.socket === socket).map((x) => x.c.from);
      const others = mounting(posix.dirname(socket)).filter((name) => name !== to && !callers.includes(name));
      const edge = graph.edges.find((e) => e.from === c.from && e.name === c.name);
      const where = `${dir}cluster.toml ${c.from} → ${to} (connection "${c.name}")`;
      assert.ok(mounting(posix.dirname(socket)).includes(to), `${where}: the target mounts its own socket directory`);
      assert.ok(mounting(posix.dirname(socket)).includes(c.from), `${where}: the declared caller mounts the directory`);
      if (others.length === 0) {
        assert.equal(edge.strength, "capability", where);
        seen[whose].held += 1;
      } else {
        assert.equal(edge.strength, "none", where);
        for (const name of others) assert.match(edge.why, new RegExp(`"${name}"`), `${where}: the bundle that can open it is named`);
        seen[whose].open += 1;
      }
    }
  }
  assert.equal(seen.shipped.open, 0, "a shipped cluster's socket is open to a bundle with no connection to it: give its target a directory of its own");
  assert.deepEqual(seen["compose-hold's"], { held: 2, open: 1 }, "both kinds were read");
});

// The same for a connection carried over TCP, again from the RENDERED file
// alone: who is on a network with the target is read from `networks:` and
// `network_mode:`, and the graph must agree. Three facts the whole scheme
// rests on are checked for every service on the way: none is left on compose's
// shared default network, none is in the network namespace of another bundle's
// container (ADR-0091), and every published port is on the host's loopback.
test("a connection over TCP is `capability` exactly when the rendered compose file puts no one else on a network with its target", async () => {
  let tried = 0;
  for (const dir of RENDERED) {
    const parsed = await cluster(`${dir}cluster.toml`);
    const compose = parseYaml(readFileSync(resolve(ROOT, `${dir}cluster.compose.yaml`), "utf8"));
    const entries = Object.entries(compose.services);
    const bundleOf = (s) => (s.labels ?? []).map((l) => /^cloister\.bundle=(.+)$/.exec(l)?.[1]).find(Boolean);
    // The networks a container is on: its own, or those of the container
    // whose namespace it is in. A row of `networks:` that says more than the
    // network's name is a key of a map.
    const holderOf = (s) => compose.services[/^service:(.+)$/.exec(s.network_mode ?? "")?.[1]] ?? s;
    const networksOf = (s) => { const { networks = [] } = holderOf(s); return Array.isArray(networks) ? networks : Object.keys(networks); };
    for (const [name, s] of entries) {
      assert.ok(networksOf(s).length > 0, `${dir}${name}: on a network of its bundle's connections (or of its bundle's alone), never on the shared default`);
      assert.equal(bundleOf(holderOf(s)), bundleOf(s), `${dir}${name}: in the network namespace of its own bundle`);
      for (const p of s.ports ?? []) assert.match(String(p), /^127\.0\.0\.1:\d+:\d+$/, `${dir}${name}: a published port is on the host's loopback`);
    }
    for (const n of Object.keys(compose.networks ?? {})) assert.notEqual(n, "default", `${dir}: no shared default network is declared`);
    const graph = clusterGraph(parsed, "compose");
    const targets = composeTargets(parsed);
    for (const { c, to, port, socket } of targets) {
      if (socket || !(port?.port > 0)) continue;
      tried += 1;
      const edge = graph.edges.find((e) => e.from === c.from && e.name === c.name);
      const where = `${dir}cluster.toml ${c.from} → ${to} (connection "${c.name}")`;
      const own = networksOf(compose.services[to]);
      const reaching = entries.filter(([, s]) => networksOf(s).some((n) => own.includes(n))).map(([, s]) => bundleOf(s));
      const callers = targets.filter((x) => x.to === to && !x.socket).map((x) => x.c.from);
      const others = reaching.filter((name) => name !== to && !callers.includes(name));
      assert.ok(reaching.includes(c.from), `${where}: the declared caller is on a network with the target`);
      if (others.length === 0) assert.equal(edge.strength, "capability", where);
      else {
        assert.equal(edge.strength, "none", where);
        for (const name of others) assert.match(edge.why, new RegExp(`"${name}"`), `${where}: the bundle that can reach it is named`);
      }
    }
  }
  assert.ok(tried >= 4, "the rendered clusters hold connections over TCP, so this ran");
});

// A bundle whose image runs workerd reads each connection as a service
// binding, and is told where the edge is carried on workerd's command line
// (ADR-0075 §14). From the RENDERED file again: what compose runs for such a
// host is the command cluster.toml declares, then one address per connection
// that leaves it, and each address is where the graph says that edge is
// carried. So the graph cannot describe a dial other than the one made. And
// compose adds nothing to a host's command line but those addresses, which
// is why an edge inside a host can be read from the declared command line
// (`insideHostHold`, ADR-0089 §4): it is the one that runs.
test("a host's container runs the command it declares and then one address per connection, where the graph says that edge is carried", async () => {
  let addresses = 0;
  for (const dir of RENDERED) {
    const parsed = await cluster(`${dir}cluster.toml`);
    const compose = parseYaml(readFileSync(resolve(ROOT, `${dir}cluster.compose.yaml`), "utf8"));
    const graph = clusterGraph(parsed, "compose");
    for (const b of parsed.bundles) {
      // A host: a bundle with an image of its own that names its Worker.
      if (!b.workerdServiceName || !b.kind.external) continue;
      const where = `${dir}cluster.toml "${b.name}"`;
      const args = b.kind.external.args;
      assert.equal(hostStartProblem(b), null, `${where}: the command line it declares is one an edge inside it is read from`);
      const running = Object.values(compose.services).filter((s) => (s.labels ?? []).includes(`cloister.bundle=${b.name}`));
      assert.ok(running.length > 0, `${where}: compose runs it`);
      // What the graph says of each env row bound to a connection, in row order.
      const carried = b.kind.external.env.filter((row) => row.connection).flatMap((row) => {
        const c = parsed.connections.find((x) => x.from === b.name && x.name === row.connection);
        const target = c.targets.find((t) => t.env === "compose");
        assert.ok(target, `${where}: connection "${c.name}", read as "${row.name}", has a compose target`);
        const edge = graph.edges.find((e) => e.from === b.name && e.name === c.name);
        // An edge inside the host is a binding to a Worker, with no address.
        const worker = parsed.bundles.find((x) => x.name === target.bundle).workerdServiceName;
        if (edge.carrier === `inside "${b.name}"'s workerd (compose), a service binding to the Worker "${worker}"`) return [];
        const said = `compose → compose, port "${target.port}", `;
        assert.ok(edge.carrier.startsWith(said), `${where}: connection "${c.name}" is carried ${edge.carrier}`);
        return [{ name: row.name, over: edge.carrier.slice(said.length), scheme: URL_SCHEMES[c.appProtocol] }];
      });
      for (const s of running) {
        assert.deepEqual(s.command.slice(0, args.length), args, `${where}: the command it declares, first`);
        const flags = s.command.slice(args.length);
        assert.equal(flags.length, carried.length, `${where}: one address per connection that leaves it, and nothing else: ${JSON.stringify(flags)}`);
        flags.forEach((flag, i) => {
          const { name, over, scheme } = carried[i];
          // The external service is named for the Worker and the binding.
          const prefix = `--external-addr=${b.workerdServiceName}.${name}=`;
          assert.ok(flag.startsWith(prefix), `${where}: ${flag} gives the address of "${name}"`);
          const address = flag.slice(prefix.length);
          const dialled = address.startsWith("unix:") ? `socket ${address.slice("unix:".length)}` : `${scheme}://${address}`;
          assert.equal(dialled, over, `${where}: workerd dials "${name}" where the graph says the edge is carried`);
          addresses += 1;
        });
      }
    }
  }
  assert.ok(addresses >= 10, "the rendered clusters' hosts read connections, so this ran");
});

// The emitter's refusal of the same connection, naming the end and compose's
// reason for not running it, is emit-compose.test.mjs's ("a connection with
// an end compose does not run is refused by name").
test("a connection with an end compose does not run is carried nowhere, and says which end and why", () => {
  const ext = (name, external = {}, more = {}) => ({ name, tier: "cluster", kind: { external }, ...more });
  const http = [{ name: "http", port: 80, appProtocol: "art.http", expose: "cluster" }];
  const vm = (env) => ext("vm", { executionMode: "microvm" }, { ports: http, placements: [{ env, kind: "microvm" }] });
  const graphOf = (placedFor) => clusterGraph({
    bundles: [ext("a", { env: [{ name: "VM_URL", connection: "vm" }] }), vm(placedFor)],
    connections: [{ from: "a", name: "vm", appProtocol: "art.http", minStrength: "", targets: [{ env: "compose", bundle: "vm", port: "http" }] }],
  }, "compose");

  // Placed for another env only: the end with no placement here is named,
  // in the explanation and by its place in the carrier.
  const unplaced = graphOf("local").edges.find((e) => e.to === "vm");
  assert.equal(unplaced.strength, "none");
  assert.equal(unplaced.carrier, `compose → unplaced, port "http"`);
  assert.equal(unplaced.why, `"vm" has no placement in this environment, so nothing lowers the edge`);

  // Placed microvm here: compose runs one end and not the other.
  const across = graphOf("compose").edges.find((e) => e.to === "vm");
  assert.equal(across.strength, "none");
  assert.equal(across.carrier, `compose → microvm, port "http"`);
  assert.match(across.why, /no emitter joins a compose bundle to a microvm one: that needs a broker/);
});

test("a connection between two compose bundles is held by a network of its own, and says so", () => {
  const ext = (name, ports = []) => ({ name, tier: "cluster", kind: { external: {} }, ports });
  const port = { name: "main", port: 5000, appProtocol: "art.http", expose: "cluster" };
  const store = (from) => ({ from, name: "store", appProtocol: "art.http", minStrength: "", targets: [{ env: "compose", bundle: "db", port: "main" }] });

  const held = clusterGraph({ bundles: [ext("api"), ext("db", [port])], connections: [store("api")] }, "compose").edges[0];
  assert.deepEqual([held.declaredAs, held.strength], ["connection", "capability"]);
  assert.match(held.carrier, /compose → compose, port "main"/);
  assert.match(held.why, /only "api" and "db" are on network inside\.api\.db/);

  // So is one to a port its program serves on loopback alone, reached at the
  // same address, and the graph says what presents it (ADR-0091).
  const relayed = clusterGraph({ bundles: [ext("api"), ext("db", [{ ...port, loopbackOnly: true }])], connections: [store("api")] }, "compose").edges[0];
  assert.deepEqual(relayed, { ...held, why: `${held.why}. "db" serves the port on loopback alone, and a relay in its network namespace presents it (ADR-0091)` });
  // One to another port of the bundle is told nothing of that relay.
  const beside = clusterGraph({ bundles: [ext("api"), ext("db", [port, { ...port, name: "admin", port: 5001, loopbackOnly: true }])], connections: [store("api")] }, "compose").edges[0];
  assert.deepEqual(beside, held);

  // A minStrength the edge does not meet is marked, as for any connection.
  const elsewhere = { ...ext("db", [port]), placements: [{ env: "local", kind: "microvm" }] };
  const below = clusterGraph({ bundles: [ext("api"), elsewhere], connections: [{ ...store("api"), minStrength: "capability" }] }, "compose").edges[0];
  assert.deepEqual([below.strength, below.meetsMinimum], ["none", false]);
});

test("a connection over HTTP is held on a network of its own, and so is one out of a Worker in another bundle's workerd where a rail reads what else the process reaches", () => {
  // Each source reads the connection through an env row bound to it, and
  // each target serves `http` on a TCP port (ADR-0075 §9).
  const envName = (to) => `${to.toUpperCase().replace(/-/g, "_")}_URL`;
  const ext = (name, { port = 0, to = [] } = {}) => ({
    name,
    tier: "cluster",
    kind: { external: { env: to.map((t) => ({ name: envName(t), connection: t })) } },
    ports: port ? [{ name: "http", port, appProtocol: "art.http", expose: "cluster" }] : [],
  });
  const connection = (from, to) => ({ from, name: to, appProtocol: "art.http", minStrength: "", targets: [{ env: "compose", bundle: to, port: "http" }] });
  const edge = (c, from, to) => clusterGraph(c, "compose").edges.find((e) => e.from === from && e.to === to);

  const alone = { bundles: [ext("a", { to: ["web"] }), ext("web", { port: 80 }), ext("b")], connections: [connection("a", "web")] };
  assert.equal(edge(alone, "a", "web").strength, "capability");
  assert.match(edge(alone, "a", "web").why, /only "a" and "web" are on network inside\.a\.web/);
  assert.match(edge(alone, "a", "web").why, /both ways/);

  // A Worker inside another bundle's workerd has no container of its own: its
  // connection out of the host is the host's edge, on the host's network
  // (ADR-0089 §4), and is still named by the Worker. `h` is the gateway's
  // host, whose config the rails read (ADR-0090 §8).
  const host = { ...ext("h"), workerdServiceName: GATEWAY_WORKER, kind: { external: { env: [], args: ["serve", "/config.capnp"] } } };
  const worker = { name: "w", tier: "cluster", workerdServiceName: "w", kind: { workerd: { host: "h", env: [{ name: "WEB_URL", connection: "web" }] } }, ports: [] };
  const inside = { bundles: [host, worker, ext("web", { port: 80 })], connections: [connection("w", "web")] };
  assert.equal(edge(inside, "w", "web").strength, "capability");
  assert.equal(edge(inside, "w", "web").carrier, `compose (through "h") → compose, port "http", http://web:80`);
  // The same edge declared on the host is held the same way, and the
  // Worker's says what holds the address to it inside the host's process.
  const own = { bundles: [{ ...host, kind: { external: { ...host.kind.external, env: [{ name: "WEB_URL", connection: "web" }] } } }, ext("web", { port: 80 })], connections: [connection("h", "web")] };
  assert.match(edge(own, "h", "web").why, /^only "h" and "web" are on network inside\.h\.web,/);
  assert.equal(
    edge(inside, "w", "web").why,
    `${edge(own, "h", "web").why}. "h"'s process dials it for the Worker "w". In the config \`cloister cluster generate\` renders for "h", only "w"'s binding names the ` +
      `external service the edge leaves through (Inv 16), and "h"'s own Worker, in the same process, is cluster-tier, with no way out of its isolate but its own bindings ` +
      `(Inv 1, Inv 17). So the process carries the edge for "w" alone (ADR-0089 §4)`,
  );
  // In a host whose own Worker is not the gateway's, nothing renders the
  // config, and no rail reads what the host's own Worker reaches.
  const elsewhere = { ...inside, bundles: [{ ...host, workerdServiceName: "h" }, ...inside.bundles.slice(1)] };
  assert.equal(edge(elsewhere, "w", "web").strength, "none");
  assert.ok(edge(elsewhere, "w", "web").why.startsWith(`${edge(own, "h", "web").why}. "h"'s process dials it for the Worker "w", and runs "h"'s own Worker too, and nothing renders "h"'s workerd config.`));
});

test("a connection to a socket is not held when someone else is in the directory, when tenants share its binding, or when the source has no container", () => {
  // A target serves `rpc` on the socket it is given; a source reads each
  // connection through the env row bound to it (ADR-0075 §9).
  const ext = (name, socket, { env = [], ...extra } = {}) => ({
    name,
    tier: "cluster",
    kind: { external: { env: env.map(([row, connection]) => ({ name: row, connection })) } },
    ports: socket ? [{ name: "rpc", port: 0, socket, appProtocol: "x-rpc", expose: "cluster" }] : [],
    ...extra,
  });
  const connection = (from, to, name = to) => ({ from, name, appProtocol: "x-rpc", minStrength: "", targets: [{ env: "compose", bundle: to, port: "rpc" }] });
  const edge = (c, from, to) => clusterGraph(c, "compose").edges.find((e) => e.from === from && e.to === to);

  const shared = { bundles: [ext("a", "/run/s/a.sock"), ext("b", "/run/s/b.sock"), ext("c", "", { env: [["A_SOCK", "a"]] })], connections: [connection("c", "a")] };
  assert.equal(edge(shared, "c", "a").strength, "none");
  assert.match(edge(shared, "c", "a").why, /"b" also mounts \/run\/s/);

  const apart = { bundles: [ext("a", "/run/s/a/a.sock"), ext("b", "/run/s/b/b.sock"), ext("c", "", { env: [["A_SOCK", "a"]] })], connections: [connection("c", "a")] };
  assert.equal(edge(apart, "c", "a").strength, "capability");

  // A caller of ANOTHER socket in the directory holds this one too.
  const viaConnection = {
    bundles: [ext("a", "/run/s/a.sock"), ext("b", "/run/s/b.sock"), ext("c", "", { env: [["A_SOCK", "a"], ["B_SOCK", "b"]] }), ext("d", "", { env: [["B_SOCK", "b"]] })],
    connections: [connection("c", "a"), connection("d", "b"), connection("c", "b")],
  };
  assert.match(edge(viaConnection, "c", "a").why, /"b" and "d" also mount/);

  // A perTenant bundle is one container per tenant, each in a directory of
  // its own. A connection names one tenant by the one env row bound to it,
  // which one tenantDispatch row names as its binding (ADR-0075 §12), and is
  // held; one whose env row several tenants share as a binding names no one
  // tenant, and compose cannot carry it.
  const rows = (...tenants) => [{ path: "/", kind: { tenantDispatch: { tenants: tenants.map(([name, binding]) => ({ name, binding, mode: "sni", matchValue: `${name}.example` })) } } }];
  const perTenant = {
    bundles: [ext("t", "/run/t/t.sock", { perTenant: true }), ext("c", "", { env: [["T_ALICE", "t-alice"], ["T_BOB", "t-bob"]] })],
    connections: [connection("c", "t", "t-alice"), connection("c", "t", "t-bob")],
    routes: rows(["alice", "T_ALICE"], ["bob", "T_BOB"]),
  };
  const tenantEdges = clusterGraph(perTenant, "compose").edges;
  assert.deepEqual(tenantEdges.map((e) => [e.name, e.strength]), [["t-alice", "capability"], ["t-bob", "capability"]]);
  assert.match(tenantEdges[0].carrier, /socket \/run\/t\/alice\/t\.sock/);
  assert.match(tenantEdges[0].why, /mounted only into "t-alice" and its declared caller "c"/);
  assert.match(tenantEdges[1].carrier, /socket \/run\/t\/bob\/t\.sock/);

  const sharedBinding = {
    bundles: [perTenant.bundles[0], ext("c", "", { env: [["T_ANY", "t-any"]] })],
    connections: [connection("c", "t", "t-any")],
    routes: rows(["alice", "T_ANY"], ["bob", "T_ANY"]),
  };
  assert.equal(edge(sharedBinding, "c", "t").strength, "none");
  assert.match(edge(sharedBinding, "c", "t").why, /connection "t-any" names no one tenant: its env row "T_ANY" is the binding of 2 tenantDispatch rows \(alice, bob\)\. Give each tenant a binding of its own, so compose cannot carry it/);

  // A hosted Worker's connection out of its host is its host's: the socket's
  // directory is mounted into the host's container (see the HTTP test above).
  // A binding carries HTTP, so the socket serves it.
  const http = { ...ext("a", "/run/s/a/a.sock"), ports: [{ name: "rpc", port: 0, socket: "/run/s/a/a.sock", appProtocol: "art.http", expose: "cluster" }] };
  const host = { ...ext("h", ""), workerdServiceName: GATEWAY_WORKER, kind: { external: { env: [], args: ["serve", "/config.capnp"] } } };
  const worker = { name: "w", tier: "cluster", workerdServiceName: "w", kind: { workerd: { host: "h", env: [{ name: "A", connection: "a" }] } }, ports: [] };
  const inside = { bundles: [http, host, worker], connections: [{ ...connection("w", "a"), appProtocol: "art.http" }] };
  assert.equal(edge(inside, "w", "a").strength, "capability");
  assert.equal(edge(inside, "w", "a").carrier, `compose (through "h") → compose, port "rpc", socket /run/s/a/a.sock`);
  assert.match(edge(inside, "w", "a").why, /\/run\/s\/a is mounted only into "a" and its declared caller "h"/);
});

test("a connection's strength is what its two placements deliver, with the mechanism named", async () => {
  const kind = clusterGraph(await cluster("test/e2e/lowered-kind/cluster.toml"), "local");
  // The last two edges' far ends are Services cloister does not place: no
  // placement delivers anything there, so each is "none", and says why
  // (ADR-0069 §1 and ADR-0070 §3, amendments of 2026-12-08).
  assert.deepEqual(kind.edges.map((e) => [e.from, toLabel(e), e.strength]), [
    ["caller", "server", "policy"], ["probe", "server", "policy"], ["reader", "server", "policy"], ["caller", "store", "policy"], ["vm", "published", "none"], ["caller", "published", "policy"],
    ["caller", "front", "none"], ["caller", 'Service "ledger" in namespace "ops", port 8080', "none"], ["reader", 'Service "kubernetes" in namespace "default", port 443', "none"],
  ]);
  // Who reaches a port with expose = "edge" is its manifest's to say. The reason of each other edge is a NetworkPolicy's.
  const open = kind.edges.find((e) => e.to === "front");
  assert.equal(open.why, 'cluster.toml lets callers of any kind reach port "http" of "front" in env "local" (expose = "edge"), and leaves it to the manifest to say which');
  for (const e of kind.edges) if (e !== open) assert.match(e.why, /NetworkPolicy/);
  const ledger = kind.edges.find((e) => e.service.name === "ledger");
  assert.equal(ledger.why, 'Service "ledger" in namespace "ops" is no bundle, so no NetworkPolicy cloister writes says who may reach it, which is up to policies cluster.toml does not state');
  // A microvm bundle's dial arrives through a node port: the policy that
  // admits it cannot name a source (ADR-0070 §3, amendment of 2026-12-08).
  const bridged = kind.edges.find((e) => e.from === "vm");
  assert.equal(bridged.carrier, 'microvm → kubernetes, port "http", from the host to the target Service\'s node port, through LLO\'s broker');
  assert.match(bridged.why, /^port "http" of "published" is dialled from the host through its node port, for "vm"'s connection "published"\. A caller through a node port has no pod to select/);

  const knative = clusterGraph(await cluster("test/e2e/lowered-knative/cluster.toml"), "local");
  const into = knative.edges.find((e) => e.to === "web");
  const outOf = knative.edges.find((e) => e.from === "web");
  assert.equal(into.strength, "none");
  assert.match(into.why, /Knative's ingress/);
  assert.equal(outOf.strength, "policy");
});

test("an edge nothing lowers is `none`, and says which emitter is missing", () => {
  const graph = clusterGraph({ bundles: [bundle("a", "kubernetes"), bundle("b", "cloudRun")], connections: [connection("a", "b")] }, "local");
  assert.equal(graph.edges[0].strength, "none");
  assert.match(graph.edges[0].why, /no emitter joins a kubernetes bundle to a cloudRun one/);
});

test("an edge below its minStrength is marked, not passed over", () => {
  const graph = clusterGraph({ bundles: [bundle("a", "cloudRun"), bundle("b", "cloudRun")], connections: [connection("a", "b", { minStrength: "policy" })] }, "local");
  assert.equal(graph.edges[0].meetsMinimum, false);
  assert.match(renderGraph(graph), /BELOW its minStrength "policy"/);
  const held = clusterGraph({ bundles: [bundle("a", "kubernetes"), bundle("b", "kubernetes")], connections: [connection("a", "b", { minStrength: "policy" })] }, "local");
  assert.equal(held.edges[0].meetsMinimum, true);
});

test("an end that names no manifest is not credited with a policy nobody wrote", () => {
  const unwritten = (name) => ({ ...bundle(name, "kubernetes"), placements: [{ env: "local", kind: "kubernetes" }] });
  const graph = clusterGraph({ bundles: [bundle("a", "kubernetes"), unwritten("b")], connections: [connection("a", "b", { minStrength: "policy" })] }, "local");
  assert.equal(graph.edges[0].strength, "none");
  assert.match(graph.edges[0].why, /"b" names no manifest here, so cloister writes no policy for it/);
  assert.equal(graph.edges[0].meetsMinimum, false);
});

test("a connection with no target in the environment is listed, not dropped", () => {
  const c = { ...connection("a", "b"), targets: [{ env: "prod", bundle: "b", port: "http" }] };
  const graph = clusterGraph({ bundles: [bundle("a", "kubernetes"), bundle("b", "kubernetes")], connections: [c] }, "local");
  assert.deepEqual(graph.edges, []);
  assert.deepEqual(graph.elsewhere, [{ from: "a", name: "b", envs: ["prod"] }]);
  assert.match(renderGraph(graph), /has targets only for "prod"/);
});

// ADR-0075 §9, §10: what an edge is comes from the tiers of its two ends, and
// from nothing else. Every edge is declared as a [[connections]] row; a wire
// is the role of one whose source sits above its target, not a row of its own.
const ROLE = {
  "hypervisor → cluster": "wire",
  "hypervisor → hypervisor": "peer",
  "cluster → cluster": "peer",
  "cluster → hypervisor": "upward",
};
const ROLE_LINE = {
  wire: "  role:    wire, from the hypervisor tier to the cluster tier",
  peer: "  role:    peer, both ends in one tier",
  upward: "  role:    upward, from the cluster tier to the hypervisor tier",
};

test("an edge's role is read from its two ends' tiers, for every pair of tiers cluster.capnp declares", async () => {
  const { TierSchema } = await loadClusterSchema();
  for (const from of TierSchema.options) {
    for (const to of TierSchema.options) {
      const pair = `${from} → ${to}`;
      assert.ok(pair in ROLE, `no role is decided for an edge from the ${from} tier to the ${to} tier: rank the new tier (ADR-0075 §10)`);
      const bundles = [{ ...bundle("a", "kubernetes"), tier: from }, { ...bundle("b", "kubernetes"), tier: to }];
      const graph = clusterGraph({ bundles, connections: [connection("a", "b")] }, "local");
      assert.deepEqual(graph.edges.map((e) => [e.declaredAs, e.role]), [["connection", ROLE[pair]]], pair);
      assert.ok(renderGraph(graph).split("\n").includes(ROLE_LINE[ROLE[pair]]), pair);
    }
  }
});

test("this repository's own edges: the gateway's to the cluster tier are wires, and its one inside the hypervisor tier is a peer", async () => {
  const roles = (graph) => Object.fromEntries(graph.edges.map((e) => [`${e.from} → ${e.to} ${e.name}`, e.role]));
  assert.deepEqual(roles(clusterGraph(await cluster("cluster.toml"), "compose")), {
    "cloister-router → llo llo-bundle": "wire",
    "cloister-router → mache mache-bundle": "wire",
    "cloister-router → rosary rosary-bundle": "wire",
    "cloister-router → notme-identity notme": "peer",
  });
  // compose-hold's edges, its seven former wires among them, join
  // cluster-tier bundles (ADR-0075 §9), so each is a peer.
  const hold = clusterGraph(await cluster("test/e2e/compose-hold/cluster.toml"), "compose");
  assert.deepEqual(hold.edges.map((e) => [e.declaredAs, `${e.from} → ${e.to} ${e.name}`]), [
    ["connection", "caller → listener listener-sock"],
    ["connection", "caller → shared-a shared-a-sock"],
    ["connection", "caller → tenant t-alice"],
    ["connection", "caller → tenant t-bob"],
    ["connection", "caller → web web-url"],
    ["connection", "reader → web web-url"],
    ["connection", "caller → inner inner-url"],
    ["connection", "caller → cell c-carol"],
    ["connection", "caller → cell c-dave"],
    ["connection", "cell → inner inner-url"],
    ["connection", "api → store store"],
    ["connection", "api → sockstore sockstore"],
  ]);
  assert.deepEqual([...new Set(hold.edges.map((e) => e.role))], ["peer"]);
});

test("an end with a tier the graph does not rank, or that is not declared, is refused rather than given a role", () => {
  const graphOf = (bundles, to = "b") => () => clusterGraph({ bundles, connections: [connection("a", to)] }, "local");
  assert.throws(graphOf([bundle("a", "kubernetes"), { ...bundle("b", "kubernetes"), tier: "edge" }]), /bundle "b" has tier "edge", which is not one of cluster, hypervisor/);
  const { tier: _tier, ...untiered } = bundle("b", "kubernetes");
  assert.throws(graphOf([bundle("a", "kubernetes"), untiered]), /bundle "b" has tier undefined/);
  assert.throws(graphOf([bundle("a", "kubernetes")], "ghost"), /"ghost" is an end of an edge and not a declared bundle/);
});

test("the counts add up to the edges", async () => {
  const graph = clusterGraph(await cluster("test/e2e/lowered-knative/cluster.toml"), "local");
  assert.equal(Object.values(graph.counts).reduce((a, b) => a + b, 0), graph.edges.length);
});

test("`cloister cluster graph` prints the graph, and --json prints it as data", async () => {
  const lines = [];
  const deps = { log: (l) => lines.push(l), errLog: (l) => lines.push(l) };
  assert.equal(await clusterMain(["graph", "--dir", resolve(ROOT, "test/e2e/lowered-kind"), "--env", "local"], deps), 0);
  assert.match(lines.join("\n"), /caller → server {3}\[policy\] {3}connection "server"\n {2}role: {4}peer, both ends in one tier\n/);
  lines.length = 0;
  assert.equal(await clusterMain(["graph", "--dir", resolve(ROOT, "test/e2e/lowered-kind"), "--json"], deps), 0);
  const { formatVersion: format, edges } = JSON.parse(lines.join("\n"));
  assert.equal(format, formatVersion("Graph"));
  assert.deepEqual(edges.map((e) => e.role), ["peer", "peer", "peer", "peer", "peer", "peer", "peer", "unplaced", "unplaced"]);
  // An edge to a Service names it as data, and a bundle edge names none.
  assert.deepEqual(edges.map((e) => [e.to, e.service]).slice(-3), [
    ["front", { name: "", namespace: "", port: 0 }], ["", { name: "ledger", namespace: "ops", port: 8080 }], ["", { name: "kubernetes", namespace: "default", port: 443 }],
  ]);
});
