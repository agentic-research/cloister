// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bundle placed on Cloud Run, lowered to Terraform (ADR-0070 §2, amendment of
// 2027-01-01). test/e2e/lowered-cloud-run is the cluster these tests change:
// what is written of it is committed beside it, and CI applies the same files
// to a stand-in for Google's API (dev/lowered-cloud-run.mjs).

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parse as parseToml } from "smol-toml";

import { lowerDir, main } from "../../commands/cluster.mjs";
import { SET_BY_CLOUD_RUN } from "../../lib/cluster/emit-cloud-run.mjs";
import { kubeletExpand } from "../../lib/cluster/kubelet-values.mjs";
import { codeBlocks } from "../../../lint/lib/markdown.mjs";
import CLUSTER_SCHEMA from "../../../src/generated/cluster.schema.json" with { type: "json" };
import { AWKWARD } from "../fixtures/awkward-strings.mjs";
import { bundleIn, editToml, objectsIn } from "../fixtures/parsed.mjs";
import { testDirectory } from "../fixtures/run-session.mjs";
import { blockIn, readTerraform, ref, resourceIn } from "../fixtures/terraform.mjs";

const EXAMPLE = fileURLToPath(new URL("../../../test/e2e/lowered-cloud-run/", import.meta.url));
const TOML = readFileSync(join(EXAMPLE, "cluster.toml"), "utf8");
const DIGEST = "sha256:99c6b4bb4a1e1df3f0b3752168c89358794d02258ebebc26bf21c29399011a85";
const GOOGLE = JSON.parse(readFileSync(new URL("../../lib/facts/mappings/google.json", import.meta.url), "utf8"));
const PROVIDER = JSON.parse(readFileSync(new URL("../../lib/facts/spec/google.schema.json", import.meta.url), "utf8"));

/** A directory with the example's cluster.toml, as `edit` changes it. */
function exampleIn(t, edit = () => {}) {
  const root = testDirectory(t, "emit-cloud-run-");
  writeFileSync(join(root, "cluster.toml"), editToml(TOML, edit));
  return root;
}

/** What `cluster lower` writes for "prod" of `root`'s cluster.toml, by the bundle it is of, each read back. */
async function loweredIn(root) {
  const { written } = await lowerDir({ root, env: "prod" });
  // lint-allow-rawparse: each is Terraform, which no parser here reads but these tests' own
  return Object.fromEntries(written.map((path) => [basename(path, ".tf"), readTerraform(readFileSync(join(root, path), "utf8"))]));
}
const lowered = (t, edit) => loweredIn(exampleIn(t, edit));

const placement = (doc, name, env = "prod") => bundleIn(doc, name).placements.find((p) => p.env === env);
const target = (doc, from, name) => doc.connections.find((c) => c.from === from && c.name === name).targets.find((t) => t.env === "prod");
const without = (object, field) => { delete object[field]; };

const service = (file) => resourceIn(file, "google_cloud_run_v2_service");
const job = (file) => resourceIn(file, "google_cloud_run_v2_job");
const containerIn = (file) => (file.blocks.some((b) => b.labels[0] === "google_cloud_run_v2_job")
  ? blockIn(job(file), "template", "template", "containers") : blockIn(service(file), "template", "containers"));
/** A container's variables: each one's text, or the version and the secret it is read from. */
const variables = (container) => Object.fromEntries(container.blocks.filter((b) => b.type === "env").map((row) => {
  const from = row.blocks.length ? blockIn(row, "value_source", "secret_key_ref").args : null;
  return [row.args.name, from ? `version ${from.version} of ${from.secret}` : row.args.value];
}));
const headerOf = (file) => file.header.join("\n");
/** What files ask the module for, its variables and the addresses of databases: what each header names, which is what the file uses. */
const askedFor = (files) => [...new Set(Object.entries(files).flatMap(([name, file]) => {
  const said = [...headerOf(file).matchAll(/^ {2}- (var\.[a-z_]+|local\.[^ ]+): /gm)].map(([, given]) => given).sort();
  const used = [...new Set(JSON.stringify(file.blocks).replaceAll('\\"', () => '"').match(/(?<=⟨[^⟩]*)\b(?:var\.[a-z_]+|local\.[a-z_]+\["[^"]+"\])/g))].sort();
  assert.deepEqual(said, used, `${name}: what its header asks for is what it uses`);
  return used;
}))].sort();
/** What a file of the operator's own gives the module, called as `askedFor` calls it. */
const givenIn = ({ blocks }) => [
  ...blocks.filter((b) => b.type === "variable").map((b) => `var.${b.labels[0]}`),
  ...blocks.filter((b) => b.type === "locals").flatMap((b) => Object.keys(b.args.cloud_sql_hosts).map(addressOfDatabase)),
].sort();
const addressOfDatabase = (instance) => `local.cloud_sql_hosts["${instance}"]`;

const uri = (bundle) => ref(`google_cloud_run_v2_service.${bundle}.uri`);
const host = (bundle) => ref(`trimprefix(google_cloud_run_v2_service.${bundle}.uri, "https://")`);
/** The host that Google says it gives a service of that name, in the file of bundle `caller`. */
const predicted = (name, caller) => `${name}-${ref(`data.google_project.${caller}.number`)}.${ref("var.region")}.run.app`;
/** And the one of a service of another project, in a file that looks that project up as `project`. */
const elsewhere = (name, project, region = "us-central1") => `${name}-${ref(`data.google_project.${project}.number`)}.${region}.run.app`;
/** What a file looks up, and the bundles in whose address the number of its project is, by its header. */
const lookedUp = (file) => ({
  blocks: file.blocks.filter((b) => b.type === "data").map(({ type: _type, ...block }) => block),
  numbered: /^ {2}- the right to read its project, by the Cloud Resource Manager API: the project's number is in the address of (.*)$/m.exec(headerOf(file))?.[1],
});

test("each file of the example is what `cluster lower` writes of its cluster.toml, and a second run keeps every one", async (t) => {
  const committed = readdirSync(join(EXAMPLE, "cloud-run")).filter((file) => file !== "main.tf").sort();
  const root = exampleIn(t);
  const { written, kept, undescribed, kinds } = await lowerDir({ root, env: "prod" });
  assert.deepEqual([...written].sort(), committed.map((file) => `cloud-run/${file}`));
  assert.deepEqual({ kept, undescribed, kinds }, { kept: [], undescribed: ["ledger"], kinds: ["cloudRun"] });
  for (const file of committed) {
    assert.equal(readFileSync(join(EXAMPLE, "cloud-run", file), "utf8"), readFileSync(join(root, "cloud-run", file), "utf8"),
      `cloud-run/${file} is not what is written now: copy cluster.toml to an empty directory, lower it there for "prod", and commit what it writes`);
  }
  assert.deepEqual(await lowerDir({ root, env: "prod" }), { written: [], kept: written, undescribed: ["ledger"], kinds: ["cloudRun"] });
});

test("each header asks for what its file uses, and the example's main.tf gives that and nothing else, for the release of the provider that plans are read by", async (t) => {
  const main = readTerraform(readFileSync(join(EXAMPLE, "cloud-run/main.tf"), "utf8"));
  const google = blockIn(main.blocks.find((b) => b.type === "terraform"), "required_providers").args.google;
  assert.deepEqual(google, { source: PROVIDER.provider, version: PROVIDER.version });
  assert.deepEqual(givenIn(main), askedFor(await lowered(t)));
});

/** The blocks of the guide, in the order it has them. */
function guide() {
  const page = readFileSync(new URL("../../../docs/deployment/cloud-run.md", import.meta.url), "utf8");
  const [cluster, onKind, connection, variable, databaseOnKind, call, address, standIn, ...others] = codeBlocks(page, "toml");
  const [module, databases, ...more] = codeBlocks(page, "hcl");
  assert.deepEqual([others, more], [[], []], "a block that no test here reads");
  return { cluster, onKind, connection, variable, databaseOnKind, call, address, standIn, module, databases };
}

test("the guide's cluster is lowered as the page has it, for Cloud Run and for kind, and its module declares what those files ask for", async (t) => {
  const { cluster, onKind, module } = guide();
  const root = testDirectory(t, "emit-cloud-run-guide-");
  writeFileSync(join(root, "cluster.toml"), cluster);
  const files = await loweredIn(root);
  assert.deepEqual(Object.keys(files), ["orders", "web"]);
  assert.deepEqual(givenIn(readTerraform(module)), askedFor(files));

  const added = parseToml(onKind);
  writeFileSync(join(root, "cluster.toml"), editToml(cluster, (doc) => {
    for (const { name, placements } of doc.bundles) placements.push({ ...added.bundles.placements[0], manifest: `kind/${name}.yaml` });
    for (const { targets } of doc.connections) targets.push({ ...added.connections.targets[0] });
  }));
  assert.deepEqual((await lowerDir({ root, env: "local" })).written, [added.bundles.placements[0].manifest, "kind/web.yaml"]);
});

test("the guide's database is given to its bundle as the page has it, on Cloud Run where the module says and on kind as a bundle", async (t) => {
  const { cluster, onKind, connection, variable, databaseOnKind, module, databases } = guide();
  const root = testDirectory(t, "emit-cloud-run-guide-");
  const withDatabase = editToml(cluster, (doc) => {
    bundleIn(doc, "orders").external.env.push(...parseToml(variable).bundles.external.env);
    doc.connections.push(...parseToml(connection).connections);
  });
  writeFileSync(join(root, "cluster.toml"), withDatabase);
  const files = await loweredIn(root);
  assert.deepEqual(givenIn(readTerraform(`${module}\n\n${databases}`)), askedFor(files));
  assert.equal(variables(containerIn(files.orders)).DB_HOST, ref(addressOfDatabase("your-project:us-central1:orders")));

  writeFileSync(join(root, "cluster.toml"), editToml(withDatabase, (doc) => {
    bundleIn(doc, "orders").placements.push(...parseToml(onKind).bundles.placements);
    doc.bundles.push(bundleIn(parseToml(TOML), "postgres"));
    doc.connections.at(-1).targets.push(...parseToml(databaseOnKind).connections.targets);
  }));
  const { written } = await lowerDir({ root, env: "local" });
  assert.deepEqual(written, ["kind/orders.yaml", "kind/postgres.yaml"]);
  const { spec } = objectsIn(readFileSync(join(root, written[0]), "utf8")).find((o) => o.kind === "Deployment").spec.template;
  assert.equal(spec.containers[0].env.find((row) => row.name === "DB_HOST").value, "postgres.postgres.svc.cluster.local");
});

test("the guide's call to another team's service is written as the page has it, by its project's number on Cloud Run and to a bundle on kind", async (t) => {
  const { cluster, onKind, call, address, standIn, module } = guide();
  const root = testDirectory(t, "emit-cloud-run-guide-");
  const withCall = editToml(cluster, (doc) => {
    bundleIn(doc, "orders").external.env.push(...parseToml(address).bundles.external.env);
    doc.connections.push(...parseToml(call).connections);
  });
  writeFileSync(join(root, "cluster.toml"), withCall);
  const files = await loweredIn(root);
  // It asks the module for nothing more.
  assert.deepEqual(givenIn(readTerraform(module)), askedFor(files));
  assert.equal(variables(containerIn(files.orders)).RATES_URL, `https://${elsewhere("rates", "orders_other-project")}`);

  writeFileSync(join(root, "cluster.toml"), editToml(withCall, (doc) => {
    bundleIn(doc, "orders").placements.push(...parseToml(onKind).bundles.placements);
    doc.bundles.push(bundleIn(parseToml(TOML), "rates"));
    doc.connections.at(-1).targets.push(...parseToml(standIn).connections.targets);
  }));
  const { written } = await lowerDir({ root, env: "local" });
  assert.deepEqual(written, ["kind/orders.yaml", "kind/rates.yaml"]);
  const { spec } = objectsIn(readFileSync(join(root, written[0]), "utf8")).find((o) => o.kind === "Deployment").spec.template;
  assert.equal(spec.containers[0].env.find((row) => row.name === "RATES_URL").value, "http://rates.rates.svc.cluster.local:8080");
});

test("the example holds every awkward string a program can be given, and each text in it is written as cluster.toml declares it", async (t) => {
  const { values } = await lowered(t);
  let declared;
  editToml(TOML, (doc) => { declared = bundleIn(doc, "values").external; });
  for (const text of AWKWARD) if (text !== "" && !text.includes("\u0000")) assert.ok(declared.args.includes(text), JSON.stringify(text));
  const container = containerIn(values);
  assert.deepEqual(container.args.args, declared.args.map((arg) => arg.replace("${CLOISTER_CONNECTION_HOST_store}", () => host("store"))));
  assert.deepEqual(variables(container), Object.fromEntries(declared.env.map(({ name, value }) => [name, value.replace("${CLOISTER_CONNECTION_URL_store}", () => uri("store"))])));
});

test("a service runs under an account of its own, with its image by digest, its command, arguments, limits and one port", async (t) => {
  const { store, web } = await lowered(t);
  assert.deepEqual(resourceIn(store, "google_service_account").args, { account_id: "store-cloud-run", display_name: "store" });
  assert.deepEqual(service(store).args, {
    name: "store", location: ref("var.region"), ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY", depends_on: [ref("google_secret_manager_secret_iam_member.store")],
  });
  assert.equal(blockIn(service(store), "template").args.service_account, ref("google_service_account.store.email"));
  const container = containerIn(store);
  // By its digest, with no tag: Cloud Run takes one or the other.
  assert.deepEqual(container.args, { name: "store", image: `us-docker.pkg.dev/example-project/shop/store@${DIGEST}`, args: ["--listen", "0.0.0.0:8080"] });
  assert.deepEqual(blockIn(container, "ports").args, { name: "http1", container_port: 8080 });
  // Cloud Run keeps a CPU for a service with limits all the time unless it is told not to.
  assert.deepEqual(blockIn(container, "resources").args, { cpu_idle: true, limits: { cpu: "1", memory: "512Mi" } });
  assert.deepEqual(variables(container), {
    MODE: "full", PIN: "version 3 of store-pin", RATES_KEY: "version latest of projects/other-project/secrets/rates-key", RATES_URL: `https://${elsewhere("rates", "store_other-project")}`,
  });
  assert.match(headerOf(store), /^Nothing written here:\n {2}- env PORT: Cloud Run sets it itself, to 8080$/m);

  // One that anyone may call, by HTTP/2, called otherwise there.
  assert.deepEqual(service(web).args, {
    name: "shop-web", location: ref("var.region"), ingress: "INGRESS_TRAFFIC_ALL", invoker_iam_disabled: true, depends_on: [ref("google_cloud_run_v2_service_iam_member.web_calls_store")],
  });
  assert.deepEqual(containerIn(web).args.command, ["/web"]);
  assert.deepEqual(blockIn(containerIn(web), "ports").args, { name: "h2c", container_port: 9000 });
  assert.match(headerOf(web), /^Anyone may call it \(expose = "edge"\)\. To let only the accounts that are granted\nroles\/run\.invoker on it call it, remove invoker_iam_disabled\.$/m);

  // An image of Docker Hub's has no registry in its name. A port for nobody else is not served, and MCP is spoken over HTTP/1 too.
  const other = await lowered(t, (doc) => {
    bundleIn(doc, "store").external.image = `example/store:1.4.0@${DIGEST}`;
    bundleIn(doc, "store").ports.push({ name: "admin", port: 8081, appProtocol: "art.http", expose: "none" });
    bundleIn(doc, "web").ports[0].appProtocol = "art.mcp-jsonrpc";
  });
  assert.equal(containerIn(other.store).args.image, `example/store@${DIGEST}`);
  assert.deepEqual(blockIn(containerIn(other.store), "ports").args, { name: "http1", container_port: 8080 });
  assert.equal(blockIn(containerIn(other.web), "ports").args.name, "http1");
});

test("an image runs by the digest the lock pins, without its tag, and one that nothing pins by its tag, as the header says", async (t) => {
  const tagged = (doc) => { bundleIn(doc, "store").external.image = "ghcr.io/example/store:1.4.0"; };
  const { store } = await lowered(t, tagged);
  assert.equal(containerIn(store).args.image, "ghcr.io/example/store:1.4.0");
  assert.match(headerOf(store), /^Its image ghcr\.io\/example\/store:1\.4\.0 is not pinned by digest: it runs whatever its tag names\nwhen it is deployed\. `cloister cluster resolve` pins one that names a registry \(ADR-0083\)\.$/m);

  const root = exampleIn(t, tagged);
  writeFileSync(join(root, "cluster.lock.toml"), `schema = "cloister/lockfile/v2"\n\n[[images]]\nref = "ghcr.io/example/store:1.4.0"\ndigest = "${DIGEST}"\n`);
  const pinned = (await loweredIn(root)).store;
  assert.equal(containerIn(pinned).args.image, `ghcr.io/example/store@${DIGEST}`);
  assert.match(headerOf(pinned), /^Its image runs by the digest cluster\.lock\.toml pins \(ADR-0083\)\.$/m);
});

test("a job is written as one, and has no port, no callers and no cpu_idle", async (t) => {
  const { sweep } = await lowered(t);
  assert.deepEqual(Object.keys(job(sweep).args), ["name", "location", "depends_on"]);
  const container = containerIn(sweep);
  assert.deepEqual(container.args, {
    name: "sweep", image: `us-docker.pkg.dev/example-project/shop/sweep@${DIGEST}`, args: [`--store=${uri("store")}`, `--ledger=https://${predicted("shop-ledger", "sweep")}`],
  });
  assert.deepEqual(container.blocks.map((b) => [b.type, b.args]), [["resources", { limits: { memory: "512Mi" } }]]);
  assert.match(headerOf(sweep), /^Applying this makes the job and does not run it: `gcloud run jobs execute sweep` does\.$/m);
  // PORT is a service's: a job's program may be given one.
  const given = await lowered(t, (doc) => { bundleIn(doc, "sweep").external.env = [{ name: "PORT", value: "9" }]; });
  assert.deepEqual(variables(containerIn(given.sweep)), { PORT: "9" });
});

test("a program is given the address of a service that is made first as Terraform knows it, and any other's as Google says it gives it", async (t) => {
  const { web, prices, stock, sweep } = await lowered(t);
  assert.deepEqual(containerIn(web).args.args, ["--store", `${host("store")}:443`, "--name", 'the "shop"']);
  assert.deepEqual(variables(containerIn(web)), { STORE_URL: `${uri("store")}/v1`, FIRST_PAGE: `${uri("store")}/v1/items?page=1` });
  // Of two that call each other neither can be first.
  assert.deepEqual(variables(containerIn(prices)), { STOCK: `${predicted("stock", "prices")}:443`, RATES: "rates-210987654321.us-central1.run.app" });
  assert.deepEqual(variables(containerIn(stock)), { PRICES: `${predicted("prices", "stock")}:443` });
  // The number of their project is looked up, where an address in the file has it.
  for (const [file, caller, callee] of [[prices, "prices", "stock"], [stock, "stock", "prices"], [sweep, "sweep", "ledger"]]) {
    assert.deepEqual(lookedUp(file), { blocks: [{ labels: ["google_project", caller], note: [`Its number is in the address of "${callee}".`], args: {}, blocks: [] }], numbered: `"${callee}"` });
  }
  const nothing = { blocks: [], numbered: undefined };
  assert.deepEqual(lookedUp(web), nothing);
  const { prices: untold, stock: portAlone } = await lowered(t, (doc) => {
    bundleIn(doc, "prices").external.env = [];
    bundleIn(doc, "stock").external.env[0].value = "${CLOISTER_CONNECTION_PORT_prices}";
  });
  assert.deepEqual([lookedUp(untold), lookedUp(portAlone), variables(containerIn(portAlone))], [nothing, nothing, { PRICES: "443" }]);

  // What stands around an address is the bundle's own, a scheme that has TLS or none that is known among it.
  const texts = await lowered(t, (doc) => bundleIn(doc, "web").external.env.push(
    { name: "PARTS", value: "${CLOISTER_CONNECTION_HOST_store} ${CLOISTER_CONNECTION_PORT_store}" },
    { name: "FEED", value: "wss://${CLOISTER_CONNECTION_HOST_store}/feed" },
    { name: "NEWS", value: "news://${CLOISTER_CONNECTION_HOST_store}" },
  ));
  const { PARTS, FEED, NEWS } = variables(containerIn(texts.web));
  assert.deepEqual({ PARTS, FEED, NEWS }, { PARTS: `${host("store")} 443`, FEED: `wss://${host("store")}/feed`, NEWS: `news://${host("store")}` });

  // A service calls back through another here: store calls prices, and prices calls web.
  const call = (doc, from, to, port) => doc.connections.push({ name: to, from, appProtocol: to === "web" ? "art.http2" : "art.grpc", targets: [{ env: "prod", bundle: to, port }] });
  const back = (doc) => { call(doc, "store", "prices", "rpc"); call(doc, "prices", "web", "web"); };
  const around = await lowered(t, back);
  assert.deepEqual(variables(containerIn(around.web)).STORE_URL, `https://${predicted("store", "web")}/v1`);
  assert.equal(service(around.web).args.depends_on, undefined);
  // What is not on the way round is still made first.
  assert.deepEqual(job(around.sweep).args.depends_on, [ref("google_cloud_run_v2_service_iam_member.sweep_calls_store"), ref("google_cloud_run_v2_service_iam_member.sweep_calls_ledger")]);
  assert.equal(containerIn(around.sweep).args.args[0], `--store=${uri("store")}`);

  // Terraform reads one directory as one module.
  const apart = await lowered(t, (doc) => { placement(doc, "store").manifest = "other/store.tf"; });
  assert.equal(variables(containerIn(apart.web)).STORE_URL, `https://${predicted("store", "web")}/v1`);
  assert.match(headerOf(apart.web), /^ {2}- the service "store", which is "store" there, in the same project and region: make it before you apply this$/m);
  // A call back by way of another module holds up nothing in this one.
  const wayRound = await lowered(t, (doc) => { back(doc); placement(doc, "prices").manifest = "other/prices.tf"; });
  assert.equal(variables(containerIn(wayRound.web)).STORE_URL, `${uri("store")}/v1`);
  // A row that names no file is of no module, the one in the cluster's own directory among them.
  const atTheRoot = await lowered(t, (doc) => { placement(doc, "sweep").manifest = "sweep.tf"; });
  assert.equal(containerIn(atTheRoot.sweep).args.args[1], `--ledger=https://${predicted("shop-ledger", "sweep")}`);
});

test("a program is given the address of a service that cloister does not place by the number of its project, which cluster.toml has or the file looks up", async (t) => {
  const { store } = await lowered(t);
  const project = (label, id, services) => ({ labels: ["google_project", label], note: [`Its number is in the address of ${services}.`], args: { project_id: id }, blocks: [] });
  const right = (id, services) =>
    `the right to read project "${id}", by the Cloud Resource Manager API: its number is in the address of ${services}. Where you have none, name the project by that number in cluster.toml`;
  const rights = (file) => [...headerOf(file).matchAll(/^ {2}- (the right to read project .*)$/gm)].map(([, item]) => item);
  assert.deepEqual([lookedUp(store).blocks, rights(store)], [[project("store_other-project", "other-project", 'the service "rates"')], [right("other-project", 'the service "rates"')]]);

  const { sweep, orders, web } = await lowered(t, (doc) => {
    const call = (from, name, cloudRun, appProtocol = "art.http") => doc.connections.push({ name, from, appProtocol, targets: [{ env: "prod", cloudRun: { region: "us-central1", ...cloudRun } }] });
    // Two services of one project, and one of a project whose ID has a domain in
    // it, by a connection that has a name of its own.
    call("sweep", "rates", { name: "rates", project: "other-project" });
    call("sweep", "quotes", { name: "quotes", project: "other-project", region: "europe-west1" }, "art.grpc");
    call("sweep", "library", { name: "books", project: "example.com:shop" });
    bundleIn(doc, "sweep").external.env = [
      { name: "RATES", connection: "rates", path: "/v1" }, { name: "QUOTES", value: "${CLOISTER_CONNECTION_ADDR_quotes}" }, { name: "BOOKS", value: "${CLOISTER_CONNECTION_HOST_library}" },
    ];
    // One that no text has the host of needs no number.
    call("orders", "rates", { name: "rates", project: "other-project" });
    bundleIn(doc, "orders").external.env.push({ name: "RATES_PORT", value: "${CLOISTER_CONNECTION_PORT_rates}" });
    // And by the number nothing is looked up.
    call("web", "rates", { name: "rates", project: "210987654321" });
    bundleIn(doc, "web").external.env.push({ name: "RATES", connection: "rates" });
  });
  assert.deepEqual(variables(containerIn(sweep)), {
    RATES: `https://${elsewhere("rates", "sweep_other-project")}/v1`, QUOTES: `${elsewhere("quotes", "sweep_other-project", "europe-west1")}:443`, BOOKS: elsewhere("books", "sweep_example_com_shop"),
  });
  const two = 'the services "rates" and "quotes"';
  assert.deepEqual(lookedUp(sweep).blocks.slice(1), [project("sweep_other-project", "other-project", two), project("sweep_example_com_shop", "example.com:shop", 'the service "books"')]);
  assert.deepEqual(rights(sweep), [right("other-project", two), right("example.com:shop", 'the service "books"')]);
  assert.deepEqual([variables(containerIn(orders)).RATES_PORT, lookedUp(orders).blocks, rights(orders)], ["443", [], []]);
  assert.deepEqual([variables(containerIn(web)).RATES, lookedUp(web).blocks, rights(web)], ["https://rates-210987654321.us-central1.run.app", [], []]);
});

test("nothing is granted on a service that cloister does not place, and the header says what its owner grants and what a call of it needs", async (t) => {
  const { store, prices, stock } = await lowered(t);
  const says = (file, caller, label) => {
    assert.ok(headerOf(file).includes(`\n  - from the owner of ${label}: roles/run.invoker on it for google_service_account.${caller}.member, unless anyone may call it\n`), headerOf(file));
    for (const block of file.blocks) assert.doesNotMatch(JSON.stringify([block.labels, block.args.name]), /rates"?$/);
  };
  says(store, "store", 'Cloud Run service "rates" in us-central1 of project "other-project"');
  says(prices, "prices", 'Cloud Run service "rates" in us-central1 of the project whose number is 210987654321');
  const sends = (file) => /^Cloud Run answers 403 .*\n(account's with each call of .*:)\n.*\n(.*)$/m.exec(headerOf(file)).slice(1);
  assert.deepEqual(sends(store), ['account\'s with each call of the service "rates":', "A service that anyone may call asks for none."]);
  assert.deepEqual(sends(prices), ['account\'s with each call of "stock" and the service "rates":', "A service that anyone may call asks for none."]);
  assert.deepEqual(sends(stock), ['account\'s with each call of "prices":', ""]);
  const network = /^cluster\.toml does not say from where the service "rates" may be reached\. One whose ingress is\ninternal takes only what comes by a network that it counts as its own\. So a call of such a one has\nto leave by that network, through a vpc_access with egress = "ALL_TRAFFIC" and a subnetwork of it:\nhttps:\/\/docs\.cloud\.google\.com\/run\/docs\/securing\/ingress$/m;
  const nowhere = /^Nothing here keeps its program from hosts outside, and cluster\.toml does not say that it calls any\nother \(ADR-0078 §10\)\.$/m;
  for (const file of [store, prices]) for (const said of [network, nowhere]) assert.match(headerOf(file), said);
  for (const said of [network, nowhere]) assert.doesNotMatch(headerOf(stock), said);
  // It may be anyone's network, so none is written for it.
  assert.deepEqual(blockIn(service(store), "template").blocks.map((b) => b.type), ["containers"]);
});

test("a bundle may call each one that cluster.toml has it call, and no other", async (t) => {
  const grants = (file) => file.blocks.filter((b) => b.labels[0] === "google_cloud_run_v2_service_iam_member").map((b) => ({ label: b.labels[1], note: b.note, ...b.args }));
  const files = await lowered(t);
  const member = (bundle) => ref(`google_service_account.${bundle}.member`);
  const of = (bundle, field) => ref(`google_cloud_run_v2_service.${bundle}.${field}`);
  assert.deepEqual(grants(files.web), [
    { label: "web_calls_store", note: ['Connection "store": it may call "store".'], name: of("store", "name"), location: of("store", "location"), role: "roles/run.invoker", member: member("web") },
  ]);
  assert.deepEqual(grants(files.store), []);
  assert.deepEqual(grants(files.sweep).map(({ label, name, location }) => [label, name, location]), [
    ["sweep_calls_store", of("store", "name"), of("store", "location")],
    ["sweep_calls_ledger", "shop-ledger", ref("var.region")],
  ]);
  // Neither of two that call each other waits for the other's grant.
  assert.equal(service(files.prices).args.depends_on, undefined);
  assert.deepEqual(grants(files.prices).map(({ label }) => label), ["prices_calls_stock"]);
  assert.match(headerOf(files.store), /Its declared callers: "web", "sweep", and "values"\.$/m);
  // One that calls it in another environment is no caller here.
  const uncalled = await lowered(t, (doc) => {
    doc.connections = doc.connections.filter((c) => c.from !== "stock");
    bundleIn(doc, "stock").external.env = [];
    doc.connections.push({ name: "prices", from: "sweep", appProtocol: "art.grpc", targets: [{ env: "local", bundle: "prices", port: "rpc" }] });
  });
  assert.match(headerOf(uncalled.prices), /Its declared callers: none\.$/m);

  // A call of a service that anyone may call needs no network of the caller's and no token.
  const open = await lowered(t, (doc) => {
    doc.connections = doc.connections.filter((c) => c.from !== "sweep");
    doc.connections.push({ name: "web", from: "sweep", appProtocol: "art.http2", targets: [{ env: "prod", bundle: "web", port: "web" }] });
    bundleIn(doc, "sweep").external.args = ["${CLOISTER_CONNECTION_URL_web}"];
  });
  assert.deepEqual(grants(open.sweep).map(({ label, note }) => [label, note]), [["sweep_calls_web", ['Connection "web": it may call "web", as anyone may while the invoker check there is off.']]]);
  assert.deepEqual(blockIn(job(open.sweep), "template", "template").blocks.map((b) => b.type), ["containers"]);
  assert.doesNotMatch(headerOf(open.sweep), /ID token|subnetwork/);
});

test("a bundle that calls a service inside the project's network sends all by it, and is told what its program and that network need", async (t) => {
  const { web, store, orders, sweep } = await lowered(t);
  const access = blockIn(service(web), "template", "vpc_access");
  assert.deepEqual([access.note, access.args, blockIn(access, "network_interfaces").args], [['"store" answers only what comes by the project\'s network.'], { egress: "ALL_TRAFFIC" }, { subnetwork: ref("var.subnetwork") }]);
  assert.deepEqual(blockIn(service(store), "template").blocks.map((b) => b.type), ["containers"]);
  assert.match(headerOf(web), /^Cloud Run answers 403 to a call that carries no ID token, so its program sends one of this\naccount's with each call of "store":\nhttps:\/\/docs\.cloud\.google\.com\/run\/docs\/authenticating\/service-to-service$/m);
  assert.match(headerOf(sweep), /^account's with each call of "store" and "ledger":$/m);
  assert.match(headerOf(web), /^It calls hosts outside \(outside = "any"\), and all that it sends leaves by that subnetwork, so its\nnetwork needs a way out, such as a Cloud NAT gateway\.$/m);
  for (const file of [orders, sweep]) assert.match(headerOf(file), /^Nothing here keeps its program from hosts outside, and cluster\.toml does not say that it calls any\n\(ADR-0078 §10\)\.$/m);
  for (const file of [web, sweep]) assert.match(headerOf(file), /^ {2}- var\.subnetwork: a subnetwork of that region with Private Google Access$/m);
  assert.doesNotMatch(headerOf(store), /var\.subnetwork/);
});

test("a program dials a database at the address that the module has for it, by the network that has it", async (t) => {
  const there = ref(addressOfDatabase("example-project:us-central1:orders"));
  const way = (file) => {
    const access = blockIn(file.blocks.some((b) => b.labels[0] === "google_cloud_run_v2_job") ? blockIn(job(file), "template", "template") : blockIn(service(file), "template"), "vpc_access");
    return [access.note, access.args.egress, blockIn(access, "network_interfaces").args];
  };
  const INSIDE = { subnetwork: ref("var.subnetwork") };
  const provide = (file) => [...headerOf(file).matchAll(/^ {2}- ((?:var\.subnetwork|local\.).*)$/gm)].map(([, item]) => item);
  const { orders } = await lowered(t);
  assert.deepEqual(containerIn(orders).args.args, ["--database", `postgres://orders@${there}:5432/orders`]);
  assert.deepEqual(variables(containerIn(orders)), { DB_HOST: there, DB_PORT: "5432", DB_PASSWORD: "version 2 of orders-db-password" });
  assert.deepEqual(way(orders), [['It dials Cloud SQL instance "example-project:us-central1:orders" at a private address.'], "PRIVATE_RANGES_ONLY", INSIDE]);
  assert.deepEqual(provide(orders), [
    'var.subnetwork: a subnetwork of that region, in the network that has a private address for Cloud SQL instance "example-project:us-central1:orders"',
    'local.cloud_sql_hosts["example-project:us-central1:orders"]: that instance\'s address there, or a name for it',
  ]);
  // Nothing is granted on a database, which knows its users by itself.
  assert.deepEqual(orders.blocks.map((b) => b.labels[0]), ["google_service_account", "google_secret_manager_secret_iam_member", "google_cloud_run_v2_service"]);

  const dials = (doc, from, name, instance, appProtocol = "art.postgres", port = 5432) => doc.connections.push({ name, from, appProtocol, targets: [{ env: "prod", cloudSql: { instance, port } }] });
  const { orders: two, sweep, store, web } = await lowered(t, (doc) => {
    // Two databases, one of a project whose ID has a colon.
    dials(doc, "orders", "ledger", "example.com:shop:us-central1:ledger", "art.mysql", 3306);
    bundleIn(doc, "orders").external.env[0].value = "${CLOISTER_CONNECTION_ADDR_ledger}, http://${CLOISTER_CONNECTION_HOST_orders-db}";
    // One beside services that are reached from inside, for a job.
    dials(doc, "sweep", "orders-db", "example-project:us-central1:orders");
    bundleIn(doc, "sweep").external.args.push("${CLOISTER_CONNECTION_HOST_orders-db}");
    // One that no text here has the address of: a secret holds it, or nothing says how the program is given it.
    dials(doc, "store", "orders-db", "example-project:us-central1:orders");
    bundleIn(doc, "store").external.env.push({ name: "DSN", value: "postgres://store:${CLOISTER_CONNECTION_PORT_orders-db}@${CLOISTER_CONNECTION_HOST_orders-db}/orders" });
    placement(doc, "store").secrets.push({ variable: "DSN", secret: "store-dsn", secretKey: "1" });
    dials(doc, "web", "orders-db", "example-project:us-central1:orders");
    bundleIn(doc, "web").external.env.push({ name: "DB_PORT", value: "${CLOISTER_CONNECTION_PORT_orders-db}" });
  });
  assert.equal(variables(containerIn(two)).DB_HOST, `${ref(addressOfDatabase("example.com:shop:us-central1:ledger"))}:3306, http://${there}`);
  const both = 'Cloud SQL instance "example-project:us-central1:orders" and Cloud SQL instance "example.com:shop:us-central1:ledger"';
  assert.deepEqual(way(two), [[`It dials ${both} at a private address.`], "PRIVATE_RANGES_ONLY", INSIDE]);
  assert.deepEqual(provide(two), [
    `var.subnetwork: a subnetwork of that region, in the network that has a private address for ${both}`,
    'local.cloud_sql_hosts["example-project:us-central1:orders"]: that instance\'s address there, or a name for it',
    'local.cloud_sql_hosts["example.com:shop:us-central1:ledger"]: that instance\'s address there, or a name for it',
  ]);
  assert.equal(containerIn(sweep).args.args.at(-1), there);
  assert.deepEqual(way(sweep), [
    ['"store" and "ledger" answer only what comes by the project\'s network.', 'It dials Cloud SQL instance "example-project:us-central1:orders" at a private address.'], "ALL_TRAFFIC", INSIDE,
  ]);
  assert.equal(provide(sweep)[0],
    'var.subnetwork: a subnetwork of that region with Private Google Access, in the network that has a private address for Cloud SQL instance "example-project:us-central1:orders"');
  for (const file of [store, web]) assert.deepEqual([way(file).slice(1), provide(file).length], [[file === store ? "PRIVATE_RANGES_ONLY" : "ALL_TRAFFIC", INSIDE], 1]);
  assert.match(headerOf(store), /^ {2}- env DSN: version 1 of secret "store-dsn" in Secret Manager\. .* its text names the address of connection "orders-db": write the address for this placement into it$/m);
  assert.equal(variables(containerIn(web)).DB_PORT, "5432");
});

test("its account may read each secret it is given, once, before it starts, and the file holds no value of one", async (t) => {
  const { store, web } = await lowered(t, (doc) => {
    const own = bundleIn(doc, "store").external;
    own.env.push({ name: "PIN_AGAIN", secret: "store", secretKey: "pin" }, { name: "PEER", value: "https://${CLOISTER_CONNECTION_HOST_prices}/x" });
    doc.connections.push({ name: "prices", from: "store", appProtocol: "art.grpc", targets: [{ env: "prod", bundle: "prices", port: "rpc" }] });
    // What cluster.toml says for every environment is a secret in this one.
    placement(doc, "store").secrets.push({ variable: "PIN_AGAIN", secret: "store-pin", secretKey: "4" }, { variable: "PEER", secret: "peer" });
  });
  assert.deepEqual(resourceIn(store, "google_secret_manager_secret_iam_member").args, {
    for_each: ref('toset(["store-pin", "projects/other-project/secrets/rates-key", "peer"])'), secret_id: ref("each.value"), role: "roles/secretmanager.secretAccessor",
    member: ref("google_service_account.store.member"),
  });
  assert.ok(service(store).args.depends_on.includes(ref("google_secret_manager_secret_iam_member.store")));
  assert.equal(variables(containerIn(store)).PEER, "version latest of peer");
  assert.match(headerOf(store), /^ {2}- env PIN: version 3 of secret "store-pin" in Secret Manager\. Its value is not in cluster\.toml$/m);
  assert.match(headerOf(store), /^ {2}- env PEER: the latest version of secret "peer" in Secret Manager, read when an instance starts\. Its value is not in cluster\.toml\. cluster\.toml says its text names the address of connection "prices": write the address for this placement into it$/m);
  assert.equal(web.blocks.some((b) => b.labels[0].startsWith("google_secret")), false);
});

test("its resources have the bundle's own name, and the service, its account and its container what the placement row calls them", async (t) => {
  const files = await lowered(t, (doc) => {
    Object.assign(placement(doc, "store"), { name: "the-one-and-only-store-of-the-shop", container: "app" });
    // A digit begins no name in this language, nor a service's there.
    bundleIn(doc, "stock").name = "3rd-stock";
    Object.assign(placement(doc, "3rd-stock"), { name: "stock" });
    doc.connections.find((c) => c.from === "stock").from = "3rd-stock";
    target(doc, "prices", "stock").bundle = "3rd-stock";
    doc.connections.find((c) => c.from === "prices" && c.name === "stock").targets = [target(doc, "prices", "stock")];
  });
  assert.deepEqual(resourceIn(files.store, "google_service_account", "store").args, { account_id: "the-one-and-only-stor-77747ad4", display_name: "the-one-and-only-store-of-the-shop" });
  assert.equal(service(files.store).args.name, "the-one-and-only-store-of-the-shop");
  assert.equal(containerIn(files.store).args.name, "app");
  assert.deepEqual(variables(containerIn(files.stock)), { PRICES: `${predicted("prices", "_3rd-stock")}:443` });
  assert.deepEqual(files.stock.blocks.map((b) => b.labels), [["google_project", "_3rd-stock"], ["google_service_account", "_3rd-stock"], ["google_cloud_run_v2_service", "_3rd-stock"], ["google_cloud_run_v2_service_iam_member", "_3rd-stock_calls_prices"]]);
  assert.equal(resourceIn(files.prices, "google_cloud_run_v2_service_iam_member", "prices_calls_3rd-stock").args.name, ref("google_cloud_run_v2_service._3rd-stock.name"));
});

test("an account has its workload's name where Google takes that, and no bundle that runs elsewhere takes one from it", async (t) => {
  const files = await lowered(t, (doc) => {
    placement(doc, "store").name = "s".repeat(30);
    placement(doc, "stock").name = "k".repeat(31);
    // Nobody calls a job by an address, and Google's pages give its name no length.
    placement(doc, "sweep").name = "j".repeat(50);
    placement(doc, "web").name = "spare-cloud-run";
    doc.bundles.push({ name: "spare", kind: "external", tier: "cluster", external: { image: `example/spare@${DIGEST}` }, placements: [{ env: "local", kind: "kubernetes", manifest: "kind/spare.yaml" }] });
  });
  const account = (file) => resourceIn(file, "google_service_account").args.account_id;
  assert.equal(account(files.store), "s".repeat(30));
  assert.match(account(files.stock), /^k{21}-[0-9a-f]{8}$/);
  assert.equal(job(files.sweep).args.name, "j".repeat(50));
  assert.equal(account(files.web), "spare-cloud-run");
});

test("the variables that Cloud Run sets are the ones `inspect` knows as the platform's", () => {
  const platform = (type) => GOOGLE.types[type].report.bundle.env.platform;
  assert.deepEqual(SET_BY_CLOUD_RUN, { service: platform("google_cloud_run_v2_service"), job: platform("google_cloud_run_v2_job") });
});

test("the same cluster.toml is lowered for a kind cluster, and only the addresses differ: each text, each limit and the image are the same", async (t) => {
  const root = exampleIn(t);
  const { written } = await lowerDir({ root, env: "local" });
  assert.deepEqual(written, ["store", "web", "prices", "stock", "ledger", "rates", "orders", "postgres", "sweep"].map((name) => `kind/${name}.yaml`));
  const there = await lowered(t);
  for (const name of ["store", "web", "prices", "stock", "orders", "sweep"]) {
    const pod = objectsIn(readFileSync(join(root, `kind/${name}.yaml`), "utf8")).find((o) => o.spec?.template).spec.template.spec.containers[0];
    const cloud = containerIn(there[name]);
    const masked = (text) => kubeletExpand(text, () => assert.fail(`${text} names a variable`))
      .replace(/http:\/\/([a-z]+)\.\1\.svc\.cluster\.local:\d+/, "<$1's URL>").replace(/([a-z]+)\.\1\.svc\.cluster\.local(:\d+)?/, (_all, a, port) => `<${a}'s ${port ? "address" : "host"}>`);
    const maskedCloud = (text) => text.replace(/⟨google_cloud_run_v2_service\.([a-z]+)\.uri⟩|https:\/\/(?:shop-)?([a-z]+)-⟨data\.google_project\.[a-z]+\.number⟩\.⟨var\.region⟩\.run\.app/, (_all, a, b) => `<${a ?? b}'s URL>`)
      .replace(/⟨trimprefix\(google_cloud_run_v2_service\.([a-z]+)\.uri, "https:\/\/"\)⟩:443|([a-z]+)-⟨data\.google_project\.[a-z]+\.number⟩\.⟨var\.region⟩\.run\.app:443/, (_all, a, b) => `<${a ?? b}'s address>`)
      .replace(/⟨local\.cloud_sql_hosts\["example-project:us-central1:orders"\]⟩(:5432)?/, (_all, port) => `<postgres's ${port ? "address" : "host"}>`)
      .replace(/(https:\/\/)?rates-(?:210987654321|⟨data\.google_project\.store_other-project\.number⟩)\.us-central1\.run\.app/, (_all, scheme) => `<rates's ${scheme ? "URL" : "host"}>`);
    assert.deepEqual((cloud.args.args ?? []).map(maskedCloud), (pod.args ?? []).map(masked), name);
    assert.deepEqual(cloud.args.command, pod.command, name);
    const sent = variables(cloud);
    for (const row of pod.env ?? []) {
      // A secret goes by the name each placement gives it, and PORT is Cloud Run's to set.
      if (row.valueFrom) assert.match(sent[row.name], /^version \S+ of /, row.name);
      else if (row.name !== "PORT") assert.equal(maskedCloud(sent[row.name]), masked(row.value), `${name} ${row.name}`);
    }
    assert.equal(pod.image.replace(/:[^:/@]+@/, "@"), cloud.args.image, name);
    assert.deepEqual(cloud.blocks.find((b) => b.type === "resources")?.args.limits, pod.resources?.limits, name);
  }
});

// A need that a placement cannot provide is refused by name, never dropped
// (ADR-0078). So each field a bundle may declare has a row here: where the file
// has it, where its header speaks of it, or how it is refused.
test("every field that a bundle may declare is written, said in the header, or refused", async (t) => {
  const shown = (edit, at) => async () => assert.match((await text(edit)), at);
  const refused = (edit, message) => () => assert.rejects(lowered(t, edit), { message });
  const text = async (edit) => {
    const root = exampleIn(t, edit);
    await lowerDir({ root, env: "prod" });
    return readFileSync(join(root, "cloud-run/store.tf"), "utf8");
  };
  const of = (name) => (change) => (doc) => change(bundleIn(doc, name).external);
  const store = of("store");
  // Placed on Cloud Run alone.
  const values = of("values");
  const same = (change) => async () => assert.equal(await text(store(change)), await text());
  const fields = {
    image: shown(store((own) => { own.image = `ghcr.io/example/other@${DIGEST}`; }), /^ {6}image = "ghcr\.io\/example\/other@sha256:/m),
    entryPoint: shown(store((own) => { own.entryPoint = "/bin/other"; }), /^ {6}command = \["\/bin\/other"\]$/m),
    args: shown(store((own) => { own.args = ["--other"]; }), /^ {6}args {2}= \["--other"\]$/m),
    env: shown(store((own) => { own.env[0].value = "other"; }), /^ {8}value = "other"$/m),
    limits: shown(store((own) => { own.limits.cpu = "250m"; }), /^ {10}cpu {4}= "250m"$/m),
    runs: shown((doc) => {
      const own = bundleIn(doc, "store");
      own.external.runs = "job";
      without(own, "ports");
      without(placement(doc, "store"), "ports");
      without(placement(doc, "store", "local"), "ports");
      own.external.args = [];
      own.external.env = own.external.env.filter(({ name }) => name !== "PORT");
      doc.connections = doc.connections.filter((c) => c.name !== "store");
      for (const name of ["web", "sweep", "values"]) Object.assign(bundleIn(doc, name).external, { args: ["--alone"], env: [] });
      doc.connections = doc.connections.filter((c) => c.from !== "sweep");
    }, /^resource "google_cloud_run_v2_job" "store" \{$/m),
    outside: async () => {
      const open = /^# Nothing here keeps its program from hosts outside, and cluster\.toml does not say that it calls any\n# other \(ADR-0078 §10\)\.$/m;
      assert.match(await text(), open);
      assert.doesNotMatch(await text(store((own) => { own.outside = "any"; })), open);
    },
    needsRoot: shown(store((own) => { own.needsRoot = true; }), /^# It needs root \(needsRoot\), and it starts as the user that its image names: one that names another\n# user than root does not have it there \(ADR-0078 §11\)\.$/m),
    state: refused(values((own) => { own.state = "values"; }), /: bundle "values" declares state = "values", and its "cloudRun" placement for env "prod" does not give it one: /),
    workspace: refused(values((own) => { own.workspace = "read"; }), /: bundle "values" declares workspace = "read", and its "cloudRun" placement for env "prod" does not give it one: /),
    // How a process that cloister starts is isolated, which is of no placement that is handed on.
    executionMode: same((own) => { own.executionMode = "microvm"; }),
    executionModeRationale: same((own) => { own.executionMode = "process"; own.executionModeRationale = "It waits for a guest (cloister-ca2582)."; }),
    // Retired: nothing declares one.
    ipcSocket: refused(values((own) => { own.ipcSocket = "/run/a.sock"; }), /: cluster\.toml sets ipcSocket, which is retired: /),
    httpPort: refused(values((own) => { own.httpPort = 8080; }), /: cluster\.toml sets httpPort, which is retired: /),
  };
  assert.deepEqual(Object.keys(fields).sort(), Object.keys(CLUSTER_SCHEMA.$defs.ExternalBundle.properties).sort());
  for (const [field, holds] of Object.entries(fields)) await t.test(field, holds);
});

const refusals = [
  ["a program that is a Worker, whose workerd dials by plain HTTP",
    (doc) => {
      bundleIn(doc, "store").workerdServiceName = "store";
      bundleIn(doc, "store").external.env = [];
      without(placement(doc, "store"), "secrets");
    },
    'bundle "store" names the Worker "store", and a workerd dials its peers by plain HTTP, which no Cloud Run service answers. Nothing lowers one there yet'],
  ["an image that is in no registry",
    (doc) => { bundleIn(doc, "store").external.image = "store:1"; },
    'bundle "store" runs the local build "store:1", which names no registry, and Cloud Run pulls each image from one. Push it, and name it there as the bundle\'s image'],
  ["a service's name of more than 49 characters",
    (doc) => { placement(doc, "web").name = "w".repeat(50); },
    `bundle "web" is called "${"w".repeat(50)}" in env "prod", and Cloud Run takes no service of that name: it is 50 characters (at most 49). Its placement row's \`name\` says what it is called there`],
  ["a name that begins with a digit",
    (doc) => { placement(doc, "sweep").name = "1-sweep"; },
    'bundle "sweep" is called "1-sweep" in env "prod", and Cloud Run takes no job of that name: it starts with "1", not a letter. Its placement row\'s `name` says what it is called there'],
  ["two bundles that would run as one account",
    (doc) => { placement(doc, "web").name = "stock-cloud-run"; },
    'bundle "web" is called "stock-cloud-run" in env "prod" and bundle "stock" "stock", and both would run as the service account "stock-cloud-run". Each has an account of its own: give one of the two placement rows another `name`'],
  ["a container that is called what no container can be",
    (doc) => { placement(doc, "store").container = "the store"; },
    /^bundle "store": its placement row for env "prod" calls its container "the store", and Cloud Run takes a DNS label: it /],
  ["two ports",
    (doc) => { bundleIn(doc, "store").ports.push({ name: "admin", port: 8081, appProtocol: "art.http", expose: "cluster" }); },
    'bundle "store" exposes 2 ports, and a Cloud Run service serves exactly one'],
  ["no port",
    (doc) => { for (const of of [bundleIn(doc, "web"), placement(doc, "web")]) without(of, "ports"); },
    'bundle "web" exposes 0 ports, and a Cloud Run service serves exactly one'],
  ["a port whose protocol is not HTTP",
    (doc) => { bundleIn(doc, "web").ports[0].appProtocol = "art.postgres"; },
    'bundle "web" port "web" speaks "art.postgres", which Cloud Run has no wire for: a service serves HTTP only'],
  ["a port with no row that says it is reached on 443",
    (doc) => { without(placement(doc, "web"), "ports"); },
    'bundle "web" port "web" is dialled on 9000 in cluster.toml, but a Cloud Run service is reached on port 443. Add a [[bundles.placements.ports]] row to its placement for env "prod" with name = "web" and port = 443: the bundle\'s port stays what the workload listens on'],
  ["a callee's port with no such row, when nothing is written of the callee",
    (doc) => { without(placement(doc, "ledger"), "ports"); },
    'bundle "ledger" port "http" is dialled on 8080 in cluster.toml, but a Cloud Run service is reached on port 443. Add a [[bundles.placements.ports]] row to its placement for env "prod" with name = "http" and port = 443: the bundle\'s port stays what the workload listens on'],
  ["a callee that is placed otherwise",
    (doc) => { Object.assign(placement(doc, "ledger"), { kind: "kubernetes", manifest: "ledger.yaml" }); without(placement(doc, "ledger"), "ports"); },
    'bundle "sweep": connection "ledger" reaches "ledger", which is placed "kubernetes" for env "prod". An address across placements needs LLO\'s broker, which nothing lowers yet'],
  ["the address of a connection that has no target there",
    (doc) => { const c = doc.connections.find(({ from }) => from === "web"); c.targets = c.targets.filter(({ env }) => env !== "prod"); },
    'bundle "web" args[1]: connection "store" has no target for env "prod"'],
  ["an empty argument",
    (doc) => bundleIn(doc, "store").external.args.push(""),
    'bundle "store" args[2] is empty, and Terraform\'s provider for Google leaves out an argument that is'],
  ["an argument that Terraform would change",
    (doc) => bundleIn(doc, "store").external.args.push("e\u0301"),
    'bundle "store" args[2] is not in Unicode\'s composed form (NFC), and Terraform would change it to that'],
  ["a value that Terraform would change, beside an address",
    (doc) => { bundleIn(doc, "web").external.env[1].value = "${CLOISTER_CONNECTION_URL_store}/e\u0301"; },
    'bundle "web" env "FIRST_PAGE" is not in Unicode\'s composed form (NFC), and Terraform would change it to that'],
  ["a path that Terraform would change",
    (doc) => { bundleIn(doc, "web").external.env[0].path = "/e\u0301"; },
    'bundle "web" env "STORE_URL" is not in Unicode\'s composed form (NFC), and Terraform would change it to that'],
  ["an entry point that Terraform would change",
    (doc) => { bundleIn(doc, "web").external.entryPoint = "/e\u0301"; },
    'bundle "web" entryPoint is not in Unicode\'s composed form (NFC), and Terraform would change it to that'],
  ["a URL with a scheme of its own that has no TLS",
    (doc) => bundleIn(doc, "web").external.args.push("http://${CLOISTER_CONNECTION_ADDR_store}/v1"),
    'bundle "web" args[4] dials connection "store" by http, which has no TLS, and a Cloud Run service is reached by https alone. Write ${CLOISTER_CONNECTION_URL_store} in place of the scheme and the address: it is the whole URL, with each placement\'s own scheme'],
  ["the same scheme in capitals",
    (doc) => bundleIn(doc, "web").external.args.push("HTTP://${CLOISTER_CONNECTION_ADDR_store}/v1"),
    'bundle "web" args[4] dials connection "store" by http, which has no TLS, and a Cloud Run service is reached by https alone. Write ${CLOISTER_CONNECTION_URL_store} in place of the scheme and the address: it is the whole URL, with each placement\'s own scheme'],
  ["a WebSocket's, with a user in it",
    (doc) => bundleIn(doc, "web").external.env.push({ name: "FEED", value: "from ws://me@${CLOISTER_CONNECTION_HOST_store}/feed" }),
    'bundle "web" env "FEED" dials connection "store" by ws, which has no TLS, and a Cloud Run service is reached by https alone'],
  ["a service's variable that Cloud Run sets",
    (doc) => bundleIn(doc, "store").external.env.push({ name: "K_SERVICE", value: "store" }),
    'bundle "store" env "K_SERVICE": Cloud Run sets that variable itself, and takes it from no workload'],
  ["a job's variable that Cloud Run sets",
    (doc) => { bundleIn(doc, "sweep").external.env = [{ name: "CLOUD_RUN_TASK_INDEX", value: "0" }]; },
    'bundle "sweep" env "CLOUD_RUN_TASK_INDEX": Cloud Run sets that variable itself, and takes it from no workload'],
  ["a PORT that is not the port",
    (doc) => { bundleIn(doc, "store").external.env[1].value = "9090"; },
    'bundle "store" env "PORT": Cloud Run sets that variable itself, and takes it from no workload. It is 8080 there, where the bundle listens, and cluster.toml gives it another value'],
  ["a PORT that is a secret",
    (doc) => { bundleIn(doc, "store").external.env[1] = { name: "PORT", secret: "port" }; },
    'bundle "store" env "PORT": Cloud Run sets that variable itself, and takes it from no workload. It is 8080 there, where the bundle listens, and cluster.toml gives it another value'],
  ["a secret that Secret Manager could not have, which no row names for this env",
    (doc) => { placement(doc, "store").secrets.shift(); },
    'bundle "store" env "PIN": secret "store" version "pin" cannot name a secret of Secret Manager and a version of it, which is a number or latest. If it goes by another name or version in env "prod", a [[bundles.placements.secrets]] row says so'],
  ["a secret's name that is none there, in a row for this env",
    (doc) => { placement(doc, "store").secrets[0].secret = "store.pin"; },
    'bundle "store" env "PIN": secret "store.pin" version "3" cannot name a secret of Secret Manager and a version of it, which is a number or latest'],
  ["a secret's version that is none there",
    (doc) => { placement(doc, "store").secrets[0].secretKey = "0"; },
    'bundle "store" env "PIN": secret "store-pin" version "0" cannot name a secret of Secret Manager and a version of it, which is a number or latest'],
];
for (const [what, edit, message] of refusals) {
  test(`refused by name on Cloud Run: ${what}`, async (t) => {
    const root = exampleIn(t, edit);
    await assert.rejects(lowerDir({ root, env: "prod" }), { message });
    assert.deepEqual(readdirSync(root), ["cluster.toml"], "a refusal writes nothing");
  });
}

/** What `cloister cluster lower` prints for `env` in `root`, and its exit status. */
async function lower(root, env) {
  const said = [];
  const say = (line) => said.push(line);
  return { status: await main(["lower", "--dir", root, "--env", env], { log: say, errLog: say, env: {} }), said };
}

test("a placement row on Cloud Run names a Terraform file, or none", async (t) => {
  const root = exampleIn(t, (doc) => { placement(doc, "store").manifest = "cloud-run/store.yaml"; });
  await assert.rejects(lowerDir({ root, env: "prod" }), {
    message: `${join(root, "cluster.toml")}: bundle "store" placement env "prod": manifest "cloud-run/store.yaml" does not end in ".tf". What \`cluster lower\` writes for a bundle placed on Cloud Run is Terraform (ADR-0070 §2)`,
  });
  const none = exampleIn(t, (doc) => { for (const row of doc.bundles.flatMap((b) => b.placements)) if (row.env === "prod") without(row, "manifest"); });
  assert.deepEqual(await lower(none, "prod"), {
    status: 2,
    said: [
      'cloister cluster lower: no placement row for env "prod" names a manifest, so there is none to write. On Cloud Run a bundle that your own configuration describes needs none, and `cloister inspect` holds its plan to cluster.toml. ' +
        'To have one written from cluster.toml, add `manifest = "store.tf"` to that row of "store"',
    ],
  });
});

test("a file that is there is kept, and the others refer to the service it makes", async (t) => {
  const own = 'resource "google_cloud_run_v2_service" "ledger" {\n}\n';
  const root = exampleIn(t, (doc) => { placement(doc, "ledger").manifest = "cloud-run/ours.tf"; });
  mkdirSync(join(root, "cloud-run"));
  writeFileSync(join(root, "cloud-run/ours.tf"), own);
  const { kept, undescribed } = await lowerDir({ root, env: "prod" });
  assert.deepEqual({ kept, undescribed }, { kept: ["cloud-run/ours.tf"], undescribed: [] });
  assert.equal(readFileSync(join(root, "cloud-run/ours.tf"), "utf8"), own);
  const sweep = readTerraform(readFileSync(join(root, "cloud-run/sweep.tf"), "utf8"));
  assert.equal(containerIn(sweep).args.args[1], `--ledger=${uri("ledger")}`);
  assert.equal(resourceIn(sweep, "google_cloud_run_v2_service_iam_member", "sweep_calls_ledger").args.name, ref("google_cloud_run_v2_service.ledger.name"));
  assert.deepEqual(lookedUp(sweep), { blocks: [], numbered: undefined });
  assert.doesNotMatch(headerOf(sweep), /make it before/);
});

test("nothing is written through a link that leads to no file", async (t) => {
  const root = exampleIn(t);
  const elsewhere = join(testDirectory(t, "emit-cloud-run-elsewhere-"), "store.tf");
  mkdirSync(join(root, "cloud-run"));
  symlinkSync(elsewhere, join(root, "cloud-run/store.tf"));
  await assert.rejects(lowerDir({ root, env: "prod" }), { code: "EEXIST" });
  assert.equal(existsSync(elsewhere), false);
});

test("the command says what it wrote and kept, whose own configuration describes the rest, and what to do next", async (t) => {
  const root = exampleIn(t);
  const none = 'cloister cluster lower: wrote none for "ledger", whose placement row names no manifest: your own configuration describes it';
  const next = [
    "  next: give the module what each .tf file's header asks for, plan it, and hold the plan to cluster.toml:",
    `    cloister inspect --terraform <plan.json> --dir ${root} --env prod`,
  ];
  const files = ["store", "web", "prices", "stock", "orders", "sweep", "values"].map((name) => join(root, `cloud-run/${name}.tf`));
  const says = (did) => ({ status: 0, said: [...files.map(did), none, ...next] });
  assert.deepEqual(await lower(root, "prod"), says((file) => `cloister cluster lower: wrote ${file}`));
  assert.deepEqual(await lower(root, "prod"), says((file) => `cloister cluster lower: kept ${file} (it exists; a manifest is never overwritten)`));
  const { status, said } = await lower(root, "local");
  assert.deepEqual({ status, next: said.filter((line) => line.startsWith("  ")) }, { status: 0, next: [`  next: cloister cluster k8s --dir ${root} --env local --out <dir>`] });
});
